// @effect-diagnostics nodeBuiltinImport:off -- Tests construct file:// URLs with NodeURL.pathToFileURL for packaged ASAR module URL simulation.
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { resolveBundledT3FlowResourcesDir, resolveT3FlowCli } from "./T3FlowCliResolver.ts";

const makeBundledFixture = Effect.fn("test.makeBundledT3FlowFixture")(function* (options?: {
  readonly includeCli?: boolean;
  readonly includeJobrun?: boolean;
  readonly asarName?: "server.asar" | "app.asar";
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3flow-resolver-test-" });
  const resourcesDir = path.join(root, "resources");
  const asarName = options?.asarName ?? "server.asar";
  const modulePath = path.join(resourcesDir, asarName, "apps", "server", "dist", "server-abc.mjs");
  const moduleUrl = NodeURL.pathToFileURL(modulePath).href;

  const cliPath = path.join(resourcesDir, "t3-flow", "t3-flow.mjs");
  const jobrunPath = path.join(resourcesDir, "t3-flow", "native", "win32-x64", "t3-jobrun.exe");
  yield* fs.makeDirectory(path.dirname(jobrunPath), { recursive: true });
  if (options?.includeCli ?? true) {
    yield* fs.writeFileString(cliPath, "// bundled t3-flow\n");
  }
  if (options?.includeJobrun ?? true) {
    yield* fs.writeFileString(jobrunPath, "MZ");
  }

  return { root, resourcesDir, moduleUrl, cliPath, jobrunPath } as const;
});

const baseTestLayer = Layer.mergeAll(
  NodeServices.layer,
  ServerConfig.layerTest(process.cwd(), { prefix: "t3flow-resolver-cfg-" }).pipe(
    Layer.provide(NodeServices.layer),
  ),
);

it.layer(baseTestLayer)("T3FlowCliResolver", (it) => {
  it("extracts resources dir from app.asar and server.asar module URLs and rejects others", () => {
    const serverAsarUrl = NodeURL.pathToFileURL(
      NodeURL.fileURLToPath(import.meta.url).replace(
        /[\\/]apps[\\/]server[\\/].+$/,
        "/resources/server.asar/apps/server/dist/server-abc.mjs",
      ),
    ).href;
    assert.isDefined(resolveBundledT3FlowResourcesDir(serverAsarUrl));
    assert.match(resolveBundledT3FlowResourcesDir(serverAsarUrl) ?? "", /[\\/]resources$/i);

    const appAsarUrl = serverAsarUrl.replace("server.asar", "app.asar");
    assert.equal(
      resolveBundledT3FlowResourcesDir(appAsarUrl),
      resolveBundledT3FlowResourcesDir(serverAsarUrl),
    );

    assert.isUndefined(resolveBundledT3FlowResourcesDir("not-a-valid-url"));
    assert.isUndefined(resolveBundledT3FlowResourcesDir(import.meta.url));
    assert.isUndefined(
      resolveBundledT3FlowResourcesDir(
        NodeURL.pathToFileURL(
          NodeURL.fileURLToPath(import.meta.url).replace(
            /[\\/]apps[\\/]server[\\/].+$/,
            "/extracted/apps/server/dist/server-abc.mjs",
          ),
        ).href,
      ),
    );
  });

  it.effect("resolves bundled t3-flow from server.asar and app.asar on win32 x64 Electron", () =>
    Effect.scoped(
      Effect.gen(function* () {
        for (const asarName of ["server.asar", "app.asar"] as const) {
          const fixture = yield* makeBundledFixture({ asarName });
          const resolution = yield* resolveT3FlowCli({
            moduleUrl: fixture.moduleUrl,
            platform: "win32",
            arch: "x64",
            isElectron: true,
          });
          assert.deepStrictEqual(resolution, {
            ok: true,
            source: "bundled",
            cliPath: fixture.cliPath,
            command: process.execPath,
            argsPrefix: [fixture.cliPath],
            needsElectronRunAsNode: true,
          });
        }
      }),
    ),
  );

  it.effect(
    "explicit T3_FLOW_CLI_PATH overrides bundled and fails closed when invalid, missing, or .cmd",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const fixture = yield* makeBundledFixture();
          const explicitCli = path.join(fixture.root, "custom-cli.mjs");
          const cmdShim = path.join(fixture.root, "t3-flow.cmd");
          yield* fs.writeFileString(explicitCli, "// explicit\n");
          yield* fs.writeFileString(cmdShim, "@echo off\r\n");

          const explicitOk = yield* resolveT3FlowCli({
            moduleUrl: fixture.moduleUrl,
            platform: "win32",
            arch: "x64",
            isElectron: true,
          }).pipe(
            Effect.provideService(HostProcess.Environment, {
              T3_FLOW_CLI_PATH: explicitCli,
            }),
          );
          assert.deepStrictEqual(explicitOk, {
            ok: true,
            source: "explicit",
            cliPath: explicitCli,
            command: process.execPath,
            argsPrefix: [explicitCli],
            needsElectronRunAsNode: true,
          });

          const emptyOverrideFallsThrough = yield* resolveT3FlowCli({
            cliPath: "",
            moduleUrl: fixture.moduleUrl,
            platform: "win32",
            arch: "x64",
            isElectron: true,
          }).pipe(
            Effect.provideService(HostProcess.Environment, {
              T3_FLOW_CLI_PATH: explicitCli,
            }),
          );
          assert.equal(emptyOverrideFallsThrough.ok, true);
          if (emptyOverrideFallsThrough.ok) {
            assert.equal(emptyOverrideFallsThrough.source, "bundled");
          }

          for (const badOverride of [
            path.join(fixture.root, "missing.mjs"),
            "relative/t3-flow.mjs",
            cmdShim,
          ]) {
            const failed = yield* resolveT3FlowCli({
              moduleUrl: fixture.moduleUrl,
              platform: "win32",
              arch: "x64",
              isElectron: true,
            }).pipe(
              Effect.provideService(HostProcess.Environment, {
                T3_FLOW_CLI_PATH: badOverride,
              }),
            );
            assert.deepStrictEqual(failed, { ok: false, reason: "cli_not_found" });
          }
        }),
      ),
  );

  it.effect("refuses bundled t3-flow when t3-jobrun.exe is missing", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeBundledFixture({ includeJobrun: false });
        const resolution = yield* resolveT3FlowCli({
          moduleUrl: fixture.moduleUrl,
          platform: "win32",
          arch: "x64",
          isElectron: true,
        });
        assert.deepStrictEqual(resolution, { ok: false, reason: "cli_not_found" });
      }),
    ),
  );

  it.effect("refuses bundled t3-flow outside win32/x64/Electron or outside ASAR dist path", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fixture = yield* makeBundledFixture();
        const nonAsarUrl = NodeURL.pathToFileURL(
          path.join(fixture.resourcesDir, "extracted", "apps", "server", "dist", "server-abc.mjs"),
        ).href;

        const rejectedCases = [
          {
            platform: "darwin" as const,
            arch: "x64" as const,
            isElectron: true,
            moduleUrl: fixture.moduleUrl,
          },
          {
            platform: "linux" as const,
            arch: "x64" as const,
            isElectron: true,
            moduleUrl: fixture.moduleUrl,
          },
          {
            platform: "win32" as const,
            arch: "arm64" as const,
            isElectron: true,
            moduleUrl: fixture.moduleUrl,
          },
          {
            platform: "win32" as const,
            arch: "x64" as const,
            isElectron: false,
            moduleUrl: fixture.moduleUrl,
          },
          {
            platform: "win32" as const,
            arch: "x64" as const,
            isElectron: true,
            moduleUrl: nonAsarUrl,
          },
        ];

        for (const testCase of rejectedCases) {
          const resolution = yield* resolveT3FlowCli(testCase);
          assert.deepStrictEqual(resolution, { ok: false, reason: "cli_not_found" });
        }
      }),
    ),
  );

  it.effect("resolves dev sibling checkout with source dev-sibling when devUrl is set", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const baseConfig = yield* ServerConfig.ServerConfig;
        const siblingCli = path.resolve(
          NodeURL.fileURLToPath(import.meta.url),
          "../../../../../../t3-flow/dist/cli.js",
        );
        const siblingExists = yield* fs.stat(siblingCli).pipe(
          Effect.map((s) => s.type === "File"),
          Effect.orElseSucceed(() => false),
        );
        if (!siblingExists) return;

        const resolution = yield* resolveT3FlowCli({
          platform: "linux",
          arch: "x64",
          isElectron: false,
        }).pipe(
          Effect.provideService(
            ServerConfig.ServerConfig,
            ServerConfig.make({ ...baseConfig, devUrl: new URL("http://127.0.0.1:5173") }),
          ),
        );
        assert.deepStrictEqual(resolution, {
          ok: true,
          source: "dev-sibling",
          cliPath: siblingCli,
          command: process.execPath,
          argsPrefix: [siblingCli],
          needsElectronRunAsNode: true,
        });
      }),
    ),
  );
});
