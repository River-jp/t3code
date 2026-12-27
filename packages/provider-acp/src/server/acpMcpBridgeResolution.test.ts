// oxlint-disable effecttsgo/node-builtin-import -- spawns the compiled native bridge and reads fixture files directly.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";

import { ACP_MCP_CALL_LAUNCHER, acpMcpContext, resolveNativeAcpMcpBridgePath } from "./adapter.ts";

// The macOS bundle keeps resources outside the executable's directory.
const layoutFor = (platform: NodeJS.Platform, path: Path.Path) => ({
  binaryName: platform === "win32" ? "t3-acp-mcp-bridge.exe" : "t3-acp-mcp-bridge",
  commandName: platform === "win32" ? "T3 Code.exe" : "t3",
  primaryBridgeDirectory: (executableDirectory: string) =>
    platform === "darwin"
      ? path.resolve(executableDirectory, "..", "Resources", "acp-mcp-bridge")
      : path.join(executableDirectory, "resources", "acp-mcp-bridge"),
});

const withInstall = <A, E, R>(
  use: (install: {
    readonly platform: NodeJS.Platform;
    readonly executableDirectory: string;
    readonly command: string;
    readonly path: Path.Path;
    readonly fileSystem: FileSystem.FileSystem;
    readonly binaryName: string;
    readonly primaryBridgeDirectory: string;
    readonly writeBridge: (directory: string, mode?: number) => Effect.Effect<string>;
    readonly resolve: (
      command: string,
      environment?: NodeJS.ProcessEnv,
    ) => Effect.Effect<string | undefined>;
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const layout = layoutFor(platform, path);
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-acp-bridge-" });
      const executableDirectory = path.join(root, "app", "MacOS");
      yield* fileSystem.makeDirectory(executableDirectory, { recursive: true });
      const writeBridge = (directory: string, mode = 0o755) =>
        Effect.gen(function* () {
          yield* fileSystem.makeDirectory(directory, { recursive: true });
          const file = path.join(directory, layout.binaryName);
          yield* fileSystem.writeFileString(file, "binary", { mode });
          return file;
        }).pipe(Effect.orDie);
      return yield* use({
        platform,
        executableDirectory,
        command: path.join(executableDirectory, layout.commandName),
        path,
        fileSystem,
        binaryName: layout.binaryName,
        primaryBridgeDirectory: layout.primaryBridgeDirectory(executableDirectory),
        writeBridge,
        resolve: (command, environment = {}) =>
          resolveNativeAcpMcpBridgePath({ command, platform, environment }).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.orDie,
          ),
      });
    }),
  );

it.layer(NodeServices.layer)("native ACP MCP bridge resolution", (it) => {
  it.effect("falls back to the Node bridge when nothing ships beside the executable", () =>
    withInstall(({ command, resolve }) =>
      Effect.gen(function* () {
        assert.isUndefined(yield* resolve(command));
        assert.isUndefined(yield* resolve("node"));
      }),
    ),
  );

  it.effect("finds the packaged resources directory and the standalone archive directory", () =>
    withInstall(
      ({ command, executableDirectory, path, primaryBridgeDirectory, writeBridge, resolve }) =>
        Effect.gen(function* () {
          const standalone = yield* writeBridge(path.join(executableDirectory, "acp-mcp-bridge"));
          assert.equal(yield* resolve(command), standalone);
          const packaged = yield* writeBridge(primaryBridgeDirectory);
          assert.equal(yield* resolve(command), packaged);
        }),
    ),
  );

  it.effect("ignores a directory where the binary should be", () =>
    withInstall(({ command, path, fileSystem, binaryName, primaryBridgeDirectory, resolve }) =>
      Effect.gen(function* () {
        yield* fileSystem.makeDirectory(path.join(primaryBridgeDirectory, binaryName), {
          recursive: true,
        });
        assert.isUndefined(yield* resolve(command));
      }),
    ),
  );

  it.effect("requires the executable bit on POSIX", () =>
    withInstall(({ platform, command, primaryBridgeDirectory, writeBridge, resolve }) =>
      Effect.gen(function* () {
        if (platform === "win32") return;
        yield* writeBridge(primaryBridgeDirectory, 0o644);
        assert.isUndefined(yield* resolve(command));
      }),
    ),
  );

  it.effect("honours the explicit path override only for an absolute regular file", () =>
    withInstall(({ command, executableDirectory, path, writeBridge, resolve }) =>
      Effect.gen(function* () {
        const override = yield* writeBridge(path.join(executableDirectory, "override"));
        assert.equal(
          yield* resolve(command, { T3CODE_ACP_MCP_BRIDGE_PATH: `  ${override}  ` }),
          override,
        );
        assert.isUndefined(yield* resolve(command, { T3CODE_ACP_MCP_BRIDGE_PATH: "relative.exe" }));
        assert.isUndefined(
          yield* resolve(command, { T3CODE_ACP_MCP_BRIDGE_PATH: `${override}.missing` }),
        );
      }),
    ),
  );

  it.effect("lets T3CODE_ACP_MCP_BRIDGE switch the native bridge off", () =>
    withInstall(({ command, primaryBridgeDirectory, writeBridge, resolve }) =>
      Effect.gen(function* () {
        const packaged = yield* writeBridge(primaryBridgeDirectory);
        for (const disabled of ["0", "false", "FALSE", " Disabled "]) {
          assert.isUndefined(yield* resolve(command, { T3CODE_ACP_MCP_BRIDGE: disabled }));
          assert.isUndefined(
            yield* resolve(command, {
              T3CODE_ACP_MCP_BRIDGE: disabled,
              T3CODE_ACP_MCP_BRIDGE_PATH: packaged,
            }),
          );
        }
        assert.equal(yield* resolve(command, { T3CODE_ACP_MCP_BRIDGE: "1" }), packaged);
      }),
    ),
  );
});

const session = (endpoint: string) =>
  ({
    threadId: "thread-1",
    endpoint,
    authorizationHeader: "Bearer bridge-test",
  }) as McpProviderSession.McpProviderSessionConfig;
const self = { command: "/opt/t3/node", entrypoint: "/opt/t3/bin.mjs" };
const native = "/opt/t3/resources/acp-mcp-bridge/t3-acp-mcp-bridge";

it("launches the native bridge for plain http endpoints", () => {
  const endpoint = " HTTP://127.0.0.1:43123/mcp";
  const context = acpMcpContext(
    session(endpoint),
    self,
    false,
    "proxy",
    "C:\\state\\acp-mcp-call.cmd",
    native,
  );
  assert.deepEqual(context.servers[0], {
    name: "t3-code",
    command: native,
    args: ["acp-mcp-bridge"],
    env: [
      { name: "T3_ACP_MCP_ENDPOINT", value: endpoint },
      { name: "T3_ACP_MCP_AUTHORIZATION", value: "Bearer bridge-test" },
      { name: "T3_ACP_MCP_TOOL_EXPOSURE", value: "deferred-proxy" },
    ],
  });
  assert.deepEqual(context.processEnvironment, {
    T3CODE_THREAD_ID: "thread-1",
    T3_ACP_MCP_ENDPOINT: endpoint,
    T3_ACP_MCP_AUTHORIZATION: "Bearer bridge-test",
    T3_ACP_MCP_NODE: "/opt/t3/node",
    T3_ACP_MCP_ENTRYPOINT: "/opt/t3/bin.mjs",
    T3_ACP_MCP_CALL: "C:\\state\\acp-mcp-call.cmd",
    T3_ACP_MCP_BRIDGE: native,
  });
});

it("keeps the Node bridge for https endpoints or when no native bridge exists", () => {
  const cases = [
    {
      endpoint: "https://example.test/mcp",
      nativeBridgePath: native,
    },
    {
      endpoint: "http://127.0.0.1:43123/mcp",
      nativeBridgePath: undefined,
    },
  ];
  for (const { endpoint, nativeBridgePath } of cases) {
    const context = acpMcpContext(
      session(endpoint),
      self,
      false,
      undefined,
      undefined,
      nativeBridgePath,
    );
    assert.deepEqual(context.servers[0], {
      name: "t3-code",
      command: "/opt/t3/node",
      args: ["/opt/t3/bin.mjs", "acp-mcp-bridge"],
      env: [
        { name: "ELECTRON_RUN_AS_NODE", value: "1" },
        { name: "T3_ACP_MCP_ENDPOINT", value: endpoint },
        { name: "T3_ACP_MCP_AUTHORIZATION", value: "Bearer bridge-test" },
      ],
    });
    assert.notProperty(context.processEnvironment ?? {}, "T3_ACP_MCP_BRIDGE");
  }
});

// cmd.exe expands `%errorlevel%` and `%*` inside a parenthesized block before the block runs, so the
// launcher is exercised for real: the exit code must survive and an unquoted `)` must not end a block.
const hostNode = process.execPath;
// oxlint-disable-next-line t3code/no-global-process-runtime -- real cmd.exe on the host
const launcherTest = it.skipIf(NodeOS.platform() !== "win32");

const runLauncher = (environmentFor: (directory: string) => Record<string, string | undefined>) => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-acp-launcher-"));
  try {
    const launcher = NodePath.join(directory, "acp-mcp-call.cmd");
    NodeFS.writeFileSync(launcher, ACP_MCP_CALL_LAUNCHER);
    // `/s` strips the outer quotes; verbatim arguments keep `)` and `(` untouched.
    const commandLine = `""${launcher}" test-tool a)b - (x)"`;
    const result = NodeChildProcess.spawnSync("cmd.exe", ["/d", "/s", "/c", commandLine], {
      encoding: "utf8",
      windowsVerbatimArguments: true,
      env: { ...process.env, T3_ACP_MCP_BRIDGE: undefined, ...environmentFor(directory) },
    });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
};

launcherTest(
  "the Windows launcher forwards the Node entrypoint's exit code and raw arguments",
  () => {
    const result = runLauncher((directory) => {
      const entry = NodePath.join(directory, "entry.js");
      NodeFS.writeFileSync(
        entry,
        "process.stdout.write(JSON.stringify(process.argv.slice(2)));process.exit(7);",
      );
      return { T3_ACP_MCP_NODE: hostNode, T3_ACP_MCP_ENTRYPOINT: entry };
    });
    assert.equal(result.status, 7, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), ["acp-mcp-call", "test-tool", "a)b", "-", "(x)"]);
  },
);

launcherTest("the Windows launcher forwards the native bridge's non-zero exit code", () => {
  // Node has no `acp-mcp-call` module, so it exits non-zero; the old block form reported 0.
  const result = runLauncher(() => ({ T3_ACP_MCP_BRIDGE: hostNode }));
  assert.isNotNull(result.status);
  assert.notEqual(result.status, 0, result.stdout);
});
