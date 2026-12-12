import { SourceControlProviderKind } from "@t3tools/contracts";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import { ChildProcessSpawner } from "effect/process";

import {
  GitCommandError,
  SourceControlProviderError,
  type SourceControlCloneRepositoryInput,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as GitHubCloneAccount from "@t3tools/source-control-github/server/GitHubCloneAccount";
import {
  GitHubCredentials,
  GitHubNotSignedInError,
} from "@t3tools/source-control-github/server/GitHubCredentials";
import {
  ProjectGitHubAccount,
  ProjectGitHubAccountResolver,
  type ProjectGitHubAccountState,
} from "@t3tools/source-control-github/server/ProjectGitHubAccount";
import { fakeSourceControlDriverInstance } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Redacted from "effect/Redacted";
import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import type * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";
import * as SourceControlBuiltInDrivers from "./builtInDrivers.ts";
import * as SourceControlProviderRegistry from "./SourceControlProviderRegistry.ts";
import * as SourceControlRepositoryService from "./SourceControlRepositoryService.ts";

const CLONE_URLS = {
  nameWithOwner: "octocat/t3code",
  url: "https://github.com/octocat/t3code",
  sshUrl: "git@github.com:octocat/t3code.git",
};

function makeProvider(
  overrides: Partial<SourceControlProvider.SourceControlProvider["Service"]> = {},
): SourceControlProvider.SourceControlProvider["Service"] {
  const unsupported = (operation: string) =>
    Effect.die(`unexpected provider operation ${operation}`) as Effect.Effect<
      never,
      SourceControlProviderError
    >;

  return {
    kind: SourceControlProviderKind.make("github"),
    listChangeRequests: () => unsupported("listChangeRequests"),
    getChangeRequest: () => unsupported("getChangeRequest"),
    createChangeRequest: () => unsupported("createChangeRequest"),
    getRepositoryCloneUrls: () => Effect.succeed(CLONE_URLS),
    createRepository: () => Effect.succeed(CLONE_URLS),
    getDefaultBranch: () => Effect.succeed(null),
    checkoutChangeRequest: () => unsupported("checkoutChangeRequest"),
    ...overrides,
  };
}

function processOutput(): GitVcsDriver.ExecuteGitResult {
  return {
    exitCode: ChildProcessSpawner.ExitCode(0),
    stdout: "",
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
  };
}

const ACCOUNT_TOKEN = "gho_account-token-never-in-argv";

interface GitHubAccountFixture {
  /** `gh auth status` logins on github.com. */
  readonly signedIn: ReadonlyArray<{ readonly login: string; readonly environmentVariable?: true }>;
  /** Logins whose token `gh` would not hand over. */
  readonly withoutToken?: ReadonlyArray<string>;
}

function githubAccountDrivers(fixture: GitHubAccountFixture | undefined) {
  if (fixture === undefined) {
    return Layer.succeed(
      SourceControlBuiltInDrivers.SourceControlDrivers,
      SourceControlBuiltInDrivers.fromInstances([]),
    );
  }
  const authStatus = JSON.stringify({
    hosts: {
      "github.com": fixture.signedIn.map((entry, index) => ({
        state: "success",
        active: index === 0,
        host: "github.com",
        login: entry.login,
        tokenSource: entry.environmentVariable === true ? "GH_TOKEN" : "keyring",
      })),
    },
  });
  const dependencies = Layer.mergeAll(
    TestSourceControlHost.layer({
      process: {
        run: () => Effect.succeed(TestSourceControlHost.processOutput(authStatus)),
      },
    }),
    Layer.mock(GitHubCredentials)({
      forProjectAccount: (host, account) =>
        fixture.withoutToken?.includes(account) === true
          ? Effect.fail(new GitHubNotSignedInError({ host, account, scope: "project" }))
          : Effect.succeed({
              host,
              token: Redacted.make(ACCOUNT_TOKEN),
              source: "gh" as const,
              fingerprint: `${host}:fingerprint`,
            }),
    }),
  );
  return Layer.effect(
    SourceControlBuiltInDrivers.SourceControlDrivers,
    GitHubCloneAccount.make.pipe(
      Effect.map((cloneAccount) =>
        SourceControlBuiltInDrivers.fromInstances([
          { ...fakeSourceControlDriverInstance("github"), cloneAccount },
        ]),
      ),
      Effect.provide(dependencies),
    ),
  );
}

function layer(input: {
  readonly provider?: SourceControlProvider.SourceControlProvider["Service"];
  readonly git?: Partial<GitVcsDriver.GitVcsDriver["Service"]>;
  readonly fileSystem?: FileSystem.FileSystem;
  readonly githubAccounts?: GitHubAccountFixture;
  readonly accountResolver?: ProjectGitHubAccountResolver["Service"];
}) {
  const layerService = SourceControlRepositoryService.layer.pipe(
    Layer.provide(githubAccountDrivers(input.githubAccounts)),
    Layer.provide(
      Layer.succeed(
        ProjectGitHubAccountResolver,
        input.accountResolver ??
          ProjectGitHubAccountResolver.of({
            resolve: () => Effect.succeed(null),
            invalidateAll: Effect.void,
          }),
      ),
    ),
    Layer.provide(
      Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
        resolveLink: () => Effect.undefined,
        get: () => Effect.succeed(input.provider ?? makeProvider()),
      }),
    ),
    Layer.provide(
      Layer.mock(GitVcsDriver.GitVcsDriver)({
        execute: () => Effect.succeed(processOutput()),
        invalidateRefs: () => Effect.void,
        writeLocalConfigValue: () => Effect.void,
        ensureRemote: () => Effect.succeed("origin"),
        pushCurrentBranch: () =>
          Effect.succeed({
            status: "pushed" as const,
            branch: "feature/remote-v1",
            upstreamBranch: "origin/feature/remote-v1",
            setUpstream: true,
          }),
        ...input.git,
      }),
    ),
    Layer.provide(
      ServerConfig.layerTest(
        process.cwd(),
        input.fileSystem ? "/tmp/t3-source-control-repos" : { prefix: "t3-source-control-repos-" },
      ),
    ),
  );

  return input.fileSystem
    ? layerService.pipe(
        Layer.provide(Layer.succeed(FileSystem.FileSystem, input.fileSystem)),
        Layer.provideMerge(NodePath.layer),
      )
    : layerService.pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
}

const lookupFailingWith = (cause: unknown, detail: string) =>
  Effect.gen(function* () {
    const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
    return yield* service
      .lookupRepository({ provider: SourceControlProviderKind.make("bitbucket"), repository: "x" })
      .pipe(Effect.flip);
  }).pipe(
    Effect.provide(
      layer({
        provider: makeProvider({
          getRepositoryCloneUrls: (input) =>
            Effect.fail(
              new SourceControlProviderError({
                provider: SourceControlProviderKind.make("bitbucket"),
                operation: "getRepositoryCloneUrls",
                cwd: input.cwd,
                detail,
                cause,
              }),
            ),
        }),
      }),
    ),
  );

it.effect("keeps a host's raw response text out of a failed repository lookup", () =>
  Effect.gen(function* () {
    const error = yield* lookupFailingWith(
      new Error("upstream"),
      "<html>internal token=abc</html>",
    );
    assert.strictEqual(error.detail, "The source control operation could not be completed.");
  }),
);

it.effect("clones a looked-up repository after creating missing parent directories", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const temporaryDirectory = yield* fs.makeTempDirectoryScoped({
      prefix: "t3-source-control-clone-parent-",
    });
    const parent = path.join(temporaryDirectory, "missing", "nested");
    const destinationPath = path.join(parent, "t3code");
    const cloneCalls: Array<{ cwd: string; args: ReadonlyArray<string> }> = [];

    yield* Effect.gen(function* () {
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      const result = yield* service.cloneRepository({
        provider: SourceControlProviderKind.make("github"),
        repository: "octocat/t3code",
        destinationPath,
        protocol: "https",
      });

      assert.deepStrictEqual(result, {
        cwd: destinationPath,
        remoteUrl: CLONE_URLS.url,
        repository: { provider: SourceControlProviderKind.make("github"), ...CLONE_URLS },
      });
      assert.deepStrictEqual(cloneCalls, [
        {
          cwd: parent,
          args: ["clone", "--progress", "--", CLONE_URLS.url, "t3code"],
        },
      ]);
    }).pipe(
      Effect.provide(
        layer({
          git: {
            execute: (input) =>
              Effect.gen(function* () {
                assert.isTrue(yield* fs.exists(parent).pipe(Effect.orDie));
                cloneCalls.push({ cwd: input.cwd, args: input.args });
                return processOutput();
              }),
          },
        }),
      ),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("reports clone progress from git's stderr and keeps its error text on failure", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.makeTempDirectoryScoped({
      prefix: "t3-source-control-clone-progress-",
    });
    const destinationPath = path.join(parent, "t3code");
    const progress: Array<{ stage: string; percent: number | null; detail: string | null }> = [];

    const stderrLines = [
      "Cloning into 't3code'...",
      "remote: Enumerating objects: 10, done.",
      "Receiving objects:  40% (4/10), 1.00 MiB | 2.00 MiB/s",
      "Receiving objects: 100% (10/10), 2.50 MiB | 2.00 MiB/s, done.",
      "fatal: early EOF",
      "fatal: unable to access 'https://user:s3c@ret@github.com/octocat/t3code.git/': could not resolve host",
    ];
    const error = yield* Effect.gen(function* () {
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      return yield* Effect.flip(
        service.cloneRepository(
          { remoteUrl: CLONE_URLS.sshUrl, destinationPath },
          { onProgress: (line) => Effect.sync(() => void progress.push(line)) },
        ),
      );
    }).pipe(
      Effect.provide(
        layer({
          git: {
            execute: (input) =>
              Effect.gen(function* () {
                for (const line of stderrLines) {
                  yield* input.progress?.onStderrLine?.(line) ?? Effect.void;
                }
                return yield* new GitCommandError({
                  operation: input.operation,
                  command: "git",
                  cwd: input.cwd,
                  detail: "Git command exited with a non-zero status.",
                  exitCode: 128,
                });
              }),
          },
        }),
      ),
    );

    assert.deepStrictEqual(progress, [
      { stage: "counting", percent: null, detail: null },
      { stage: "receiving", percent: 40, detail: "1.00 MiB | 2.00 MiB/s" },
      { stage: "receiving", percent: 100, detail: "2.50 MiB | 2.00 MiB/s" },
    ]);
    assert.strictEqual(
      error.detail,
      "fatal: early EOF fatal: unable to access 'https://github.com/octocat/t3code.git/': could not resolve host",
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

function rejectingSsh(
  urls: Array<string>,
  httpsFails: boolean,
  reason: GitCommandError["reason"] = "authentication_failed",
) {
  return {
    execute: (input: GitVcsDriver.ExecuteGitInput) =>
      Effect.gen(function* () {
        const url = input.args.at(-2)!;
        urls.push(url);
        if (url.startsWith("https://") && !httpsFails) return processOutput();
        yield* (
          input.progress?.onStderrLine?.(
            url.startsWith("https://")
              ? "fatal: could not read Username for 'https://github.com': terminal prompts disabled"
              : "git@github.com: Permission denied (publickey).",
          ) ?? Effect.void
        );
        return yield* new GitCommandError({
          operation: input.operation,
          command: "git",
          cwd: input.cwd,
          reason,
          detail: "Git command exited with a non-zero status.",
        });
      }),
  } satisfies Partial<GitVcsDriver.GitVcsDriver["Service"]>;
}

const cloneInTemporaryDirectory = (
  git: Partial<GitVcsDriver.GitVcsDriver["Service"]>,
  input: Omit<SourceControlCloneRepositoryInput, "destinationPath">,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs
      .makeTempDirectoryScoped({ prefix: "t3-clone-fallback-" })
      .pipe(Effect.orDie);
    return yield* Effect.gen(function* () {
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      return yield* service.cloneRepository({
        ...input,
        destinationPath: path.join(parent, "t3code"),
      });
    }).pipe(Effect.provide(layer({ git }).pipe(Layer.orDie)));
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

it.effect("retries a clone over HTTPS when the SSH login is refused", () =>
  Effect.gen(function* () {
    const urls: Array<string> = [];
    const result = yield* cloneInTemporaryDirectory(rejectingSsh(urls, false), {
      remoteUrl: CLONE_URLS.sshUrl,
    });

    assert.deepStrictEqual(urls, [CLONE_URLS.sshUrl, "https://github.com/octocat/t3code.git"]);
    assert.strictEqual(result.remoteUrl, "https://github.com/octocat/t3code.git");
  }),
);

it.effect.each(["git@ssh.dev.azure.com:v3/Fabrikam/Project1/fab_repo"])(
  "retries Azure SSH URL %s using its HTTPS host and repository path",
  (remoteUrl) =>
    Effect.gen(function* () {
      const urls: Array<string> = [];
      const result = yield* cloneInTemporaryDirectory(rejectingSsh(urls, false), {
        remoteUrl,
      });

      assert.deepStrictEqual(urls, [
        remoteUrl,
        "https://dev.azure.com/Fabrikam/Project1/_git/fab_repo",
      ]);
      assert.strictEqual(result.remoteUrl, "https://dev.azure.com/Fabrikam/Project1/_git/fab_repo");
    }),
);

it.effect.each([["the caller asked for SSH", "ssh", "authentication_failed"]] as const)(
  "does not retry over HTTPS when %s",
  ([, protocol, reason]) =>
    Effect.gen(function* () {
      const urls: Array<string> = [];
      yield* Effect.flip(
        cloneInTemporaryDirectory(rejectingSsh(urls, false, reason), {
          remoteUrl: CLONE_URLS.sshUrl,
          ...(protocol === undefined ? {} : { protocol }),
        }),
      );

      assert.deepStrictEqual(urls, [CLONE_URLS.sshUrl]);
    }),
);

function rejectingHttps(
  calls: Array<{ readonly url: string; readonly env: NodeJS.ProcessEnv | undefined }>,
  sshFails: boolean,
  reason: GitCommandError["reason"] = "authentication_failed",
) {
  return {
    execute: (input: GitVcsDriver.ExecuteGitInput) =>
      Effect.gen(function* () {
        const url = input.args.at(-2)!;
        calls.push({ url, env: input.env });
        if (!url.startsWith("http") && !sshFails) return processOutput();
        yield* (
          input.progress?.onStderrLine?.(
            url.startsWith("http")
              ? "fatal: could not read Username for 'https://github.com': terminal prompts disabled"
              : "git@github.com: Permission denied (publickey).",
          ) ?? Effect.void
        );
        return yield* new GitCommandError({
          operation: input.operation,
          command: "git",
          cwd: input.cwd,
          reason,
          detail: "Git command exited with a non-zero status.",
        });
      }),
  } satisfies Partial<GitVcsDriver.GitVcsDriver["Service"]>;
}

it.effect("retries a GitHub HTTPS clone over SSH when HTTPS authentication is refused", () =>
  Effect.gen(function* () {
    const calls: Array<{ readonly url: string; readonly env: NodeJS.ProcessEnv | undefined }> = [];
    const result = yield* cloneInTemporaryDirectory(rejectingHttps(calls, false), {
      remoteUrl: "https://github.com/octocat/t3code.git",
    });

    assert.deepStrictEqual(
      calls.map((call) => call.url),
      ["https://github.com/octocat/t3code.git", "git@github.com:octocat/t3code.git"],
    );
    assert.strictEqual(calls[1]?.env?.SSH_ASKPASS, "");
    assert.strictEqual(calls[1]?.env?.SSH_ASKPASS_REQUIRE, "never");
    assert.strictEqual(result.remoteUrl, "git@github.com:octocat/t3code.git");
  }),
);

it.effect.each([
  [
    "the caller asked for HTTPS",
    "https://github.com/octocat/t3code.git",
    undefined,
    "https",
    "authentication_failed",
  ],
  [
    "the remote is not GitHub",
    "https://gitlab.com/octocat/t3code.git",
    SourceControlProviderKind.make("github"),
    undefined,
    "authentication_failed",
  ],
] as const)("does not retry over SSH when %s", ([, remoteUrl, provider, protocol, reason]) =>
  Effect.gen(function* () {
    const calls: Array<{ readonly url: string; readonly env: NodeJS.ProcessEnv | undefined }> = [];
    yield* Effect.flip(
      cloneInTemporaryDirectory(rejectingHttps(calls, false, reason), {
        remoteUrl,
        ...(provider === undefined ? {} : { provider }),
        ...(protocol === undefined ? {} : { protocol }),
      }),
    );

    assert.deepStrictEqual(
      calls.map((call) => call.url),
      [remoteUrl],
    );
  }),
);

it.effect.each([
  ["a plain token", "s3cret"],
  ["a token with an apostrophe", "s3'cret"],
  ["a token with a double quote", 's3"cret'],
  ["a host-only token with an at sign", "abc@secret"],
  ["an unquoted token with an apostrophe", "s3'cret", true],
  ["an unquoted token with a double quote", 's3"cret', true],
  ["an unquoted URL with an apostrophe in its path", "path-token", true],
] as const)("keeps %s in the query out of a failed clone's error text", ([, token, unquoted]) =>
  Effect.gen(function* () {
    const remote =
      token === "abc@secret"
        ? "https://github.com"
        : token === "path-token"
          ? "https://github.com/octocat/t3code's.git"
          : "https://github.com/octocat/t3code.git";
    const error = yield* Effect.flip(
      cloneInTemporaryDirectory(
        {
          execute: (input) =>
            Effect.gen(function* () {
              const cloneUrl = input.args.at(-2)!;
              // Git treats @ in a pathless URL's query as userinfo, losing the query delimiter.
              const diagnosticUrl =
                cloneUrl === "https://github.com?access_token=abc@secret"
                  ? "https://secret"
                  : cloneUrl;
              yield* (
                input.progress?.onStderrLine?.(
                  unquoted
                    ? `fatal: ${diagnosticUrl}/info/refs not valid: is this a git repository?`
                    : `fatal: unable to access '${diagnosticUrl}/': Could not resolve host: github.com`,
                ) ?? Effect.void
              );
              return yield* new GitCommandError({
                operation: input.operation,
                command: "git",
                cwd: input.cwd,
                detail: "Git command exited with a non-zero status.",
                exitCode: 128,
              });
            }),
        },
        { remoteUrl: `${remote}?access_token=${token}` },
      ),
    );

    assert.strictEqual(
      error.detail,
      unquoted
        ? `fatal: ${remote} not valid: is this a git repository?`
        : `fatal: unable to access '${remote}${token === "abc@secret" ? "/" : ""}': Could not resolve host: github.com`,
    );
  }),
);

it.effect("strips embedded credentials from the remote URL it reports", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-source-control-redact-" });
    const destinationPath = path.join(parent, "t3code");
    const cloneArgs: Array<ReadonlyArray<string>> = [];
    const result = yield* Effect.gen(function* () {
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      return yield* service.prepareClone({
        remoteUrl: "https://user:s3cret@github.com/octocat/t3code.git",
        destinationPath,
      });
    }).pipe(
      Effect.provide(
        layer({
          git: {
            execute: (input) =>
              Effect.sync(() => {
                cloneArgs.push(input.args);
                return processOutput();
              }),
          },
        }),
      ),
    );
    assert.equal(result.remoteUrl, "https://github.com/octocat/t3code.git");
    assert.equal(result.cloneUrl, "https://user:s3cret@github.com/octocat/t3code.git");
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("discards only a directory git wrote to", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-source-control-discard-" });
    const partial = path.join(parent, "partial");
    yield* fs.makeDirectory(path.join(partial, ".git"), { recursive: true });
    yield* fs.writeFileString(path.join(partial, "README.md"), "half");
    const foreign = path.join(parent, "foreign");
    yield* fs.makeDirectory(foreign);
    yield* fs.writeFileString(path.join(foreign, "notes.txt"), "mine");

    const replaced = path.join(parent, "replaced");
    yield* fs.writeFileString(replaced, "not a directory");

    yield* Effect.gen(function* () {
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      yield* service.discardClone(partial);
      const error = yield* Effect.flip(service.discardClone(foreign));
      assert.include(error.detail, "not from the clone");
      const replacedError = yield* Effect.flip(service.discardClone(replaced));
      assert.include(replacedError.detail, "could not be inspected");
      yield* service.discardClone(path.join(parent, "missing"));
    }).pipe(Effect.provide(layer({})));

    assert.deepStrictEqual(yield* fs.readDirectory(partial), []);
    assert.deepStrictEqual(yield* fs.readDirectory(foreign), ["notes.txt"]);
    assert.strictEqual(yield* fs.readFileString(replaced), "not a directory");
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("redacts query tokens and userinfo containing '@' from reported URLs", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-source-control-redact2-" });
    yield* Effect.gen(function* () {
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      const query = yield* service.prepareClone({
        remoteUrl: "https://github.com/octocat/t3code.git?access_token=s3cret",
        destinationPath: path.join(parent, "a"),
      });
      assert.equal(query.remoteUrl, "https://github.com/octocat/t3code.git");
      const nested = yield* service.prepareClone({
        remoteUrl: "https://user:pa@rt@github.com/octocat/t3code.git",
        destinationPath: path.join(parent, "b"),
      });
      assert.equal(nested.remoteUrl, "https://github.com/octocat/t3code.git");
    }).pipe(Effect.provide(layer({})));
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("preserves destination probe failures instead of treating them as missing paths", () => {
  const fileSystemCause = PlatformError.systemError({
    _tag: "PermissionDenied",
    module: "FileSystem",
    method: "exists",
    pathOrDescriptor: "/restricted/t3code",
  });

  return Effect.gen(function* () {
    const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
    const error = yield* Effect.flip(
      service.cloneRepository({
        remoteUrl: CLONE_URLS.sshUrl,
        destinationPath: "/restricted/t3code",
      }),
    );

    assert.strictEqual(error.provider, "unknown");
    assert.strictEqual(error.operation, "cloneRepository");
    assert.strictEqual(error.cause, fileSystemCause);
  }).pipe(
    Effect.provide(
      layer({
        fileSystem: FileSystem.makeNoop({
          exists: () => Effect.fail(fileSystemCause),
          makeDirectory: () => Effect.void,
        }),
      }),
    ),
  );
});

it.effect("publishes to the remote name returned by ensureRemote", () => {
  const pushCalls: Array<{ cwd: string; remoteName: string | null | undefined }> = [];

  return Effect.gen(function* () {
    const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
    const result = yield* service.publishRepository({
      cwd: "/workspace",
      provider: SourceControlProviderKind.make("github"),
      repository: "octocat/t3code",
      visibility: "private",
      remoteName: "origin",
      protocol: "ssh",
    });

    assert.equal(result.remoteName, "origin-1");
    assert.deepStrictEqual(pushCalls, [{ cwd: "/workspace", remoteName: "origin-1" }]);
  }).pipe(
    Effect.provide(
      layer({
        git: {
          ensureRemote: () => Effect.succeed("origin-1"),
          pushCurrentBranch: (cwd, _fallbackBranch, options) =>
            Effect.sync(() => {
              pushCalls.push({ cwd, remoteName: options?.remoteName });
              return {
                status: "pushed" as const,
                branch: "feature/remote-v1",
                upstreamBranch: `${options?.remoteName ?? "missing"}/feature/remote-v1`,
                setUpstream: true,
              };
            }),
        },
      }),
    ),
  );
});

function failingPush(reason?: GitCommandError["reason"]) {
  return {
    pushCurrentBranch: (cwd: string) =>
      Effect.fail(
        new GitCommandError({
          operation: "GitVcsDriver.pushCurrentBranch.pushWithRequestedRemote",
          command: "git",
          cwd,
          ...(reason === undefined ? {} : { reason }),
          detail: "Git command exited with a non-zero status.",
        }),
      ),
  } satisfies Partial<GitVcsDriver.GitVcsDriver["Service"]>;
}

it.effect("tells the client when publishing is refused over the project's GitHub account", () => {
  const detail = "This repository uses the GitHub account x, but publishing creates it as me.";
  const gitArgs: Array<ReadonlyArray<string>> = [];
  return Effect.gen(function* () {
    const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
    const error = yield* Effect.flip(
      service.publishRepository({
        cwd: "/workspace",
        provider: SourceControlProviderKind.make("github"),
        repository: "me/t3code",
        visibility: "private",
        protocol: "ssh",
      }),
    );

    assert.strictEqual(error.reason, "project-account-conflict");
    assert.strictEqual(error.detail, detail);
    assert.deepStrictEqual(gitArgs, []);
  }).pipe(
    Effect.provide(
      layer({
        git: {
          ensureRemote: (remote) => {
            gitArgs.push([remote.url]);
            return Effect.succeed("origin");
          },
        },
        provider: makeProvider({
          createRepository: (input) =>
            Effect.fail(
              new SourceControlProviderError({
                provider: SourceControlProviderKind.make("github"),
                operation: "createRepository",
                cwd: input.cwd,
                detail,
                reason: "project-account-conflict",
                cause: { userFacingDetail: detail },
              }),
            ),
        }),
      }),
    ),
  );
});

// regression: an auto-selected SSH remote kept failing every later fetch after a refused push
it.effect("switches an auto-selected remote to HTTPS when the SSH push is refused", () => {
  const gitArgs: Array<ReadonlyArray<string>> = [];
  let pushAttempts = 0;
  return Effect.gen(function* () {
    const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
    const result = yield* service.publishRepository({
      cwd: "/workspace",
      provider: SourceControlProviderKind.make("github"),
      repository: "octocat/t3code",
      visibility: "private",
    });

    assert.strictEqual(result.status, "pushed");
    assert.strictEqual(result.remoteUrl, CLONE_URLS.url);
    assert.strictEqual(pushAttempts, 2);
    assert.deepStrictEqual(gitArgs, [
      ["rev-parse", "--verify", "HEAD"],
      ["remote", "set-url", "origin", CLONE_URLS.url],
    ]);
  }).pipe(
    Effect.provide(
      layer({
        git: {
          execute: (input) =>
            Effect.sync(() => {
              gitArgs.push(input.args);
              return processOutput();
            }),
          pushCurrentBranch: (cwd) => {
            pushAttempts += 1;
            return pushAttempts === 1
              ? failingPush("authentication_failed").pushCurrentBranch(cwd)
              : Effect.succeed({
                  status: "pushed" as const,
                  branch: "main",
                  upstreamBranch: "origin/main",
                  setUpstream: true,
                });
          },
        },
      }),
    ),
  );
});

it.effect("publish succeeds with status remote_added when the local repo has no commits", () => {
  let pushCalls = 0;
  return Effect.gen(function* () {
    const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
    const result = yield* service.publishRepository({
      cwd: "/workspace",
      provider: SourceControlProviderKind.make("github"),
      repository: "octocat/t3code",
      visibility: "private",
      remoteName: "origin",
      protocol: "ssh",
    });

    assert.deepStrictEqual(result, {
      repository: { provider: SourceControlProviderKind.make("github"), ...CLONE_URLS },
      remoteName: "origin",
      remoteUrl: CLONE_URLS.sshUrl,
      branch: "main",
      status: "remote_added",
    });
    assert.strictEqual(pushCalls, 0);
  }).pipe(
    Effect.provide(
      layer({
        git: {
          execute: (input) =>
            input.args[0] === "rev-parse"
              ? Effect.fail(
                  new GitCommandError({
                    operation: input.operation,
                    command: "git rev-parse --verify HEAD",
                    cwd: input.cwd,
                    detail: "fatal: Needed a single revision",
                  }),
                )
              : Effect.succeed(processOutput()),
          statusDetails: () =>
            Effect.succeed({
              isRepo: true,
              hasOriginRemote: true,
              isDefaultBranch: true,
              branch: "main",
              upstreamRef: null,
              hasWorkingTreeChanges: false,
              workingTree: { files: [], insertions: 0, deletions: 0 },
              hasUpstream: false,
              aheadCount: 0,
              behindCount: 0,
              aheadOfDefaultCount: 0,
            }),
          pushCurrentBranch: () =>
            Effect.sync(() => {
              pushCalls += 1;
              return {
                status: "pushed" as const,
                branch: "main",
                upstreamBranch: "origin/main",
                setUpstream: true,
              };
            }),
        },
      }),
    ),
  );
});

it.effect("looks a repository up with the host-level GitHub account, not the project's", () => {
  let seen: ProjectGitHubAccountState | undefined;
  return Effect.gen(function* () {
    const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
    yield* service
      .lookupRepository({
        provider: SourceControlProviderKind.make("github"),
        repository: "octocat/t3code",
      })
      .pipe(Effect.provideService(ProjectGitHubAccount, { _tag: "Resolved", account: "x" }));
    assert.deepStrictEqual(seen, { _tag: "Resolved", account: null });
  }).pipe(
    Effect.provide(
      layer({
        provider: makeProvider({
          getRepositoryCloneUrls: () =>
            Effect.service(ProjectGitHubAccount).pipe(
              Effect.tap((state) =>
                Effect.sync(() => {
                  seen = state;
                }),
              ),
              Effect.as(CLONE_URLS),
            ),
        }),
      }),
    ),
  );
});

const GITHUB = SourceControlProviderKind.make("github");
const OCTOCAT = { host: "github.com", login: "octocat" } as const;
const TWO_ACCOUNTS = { signedIn: [{ login: "hubot" }, { login: "octocat" }] } as const;

const environmentOf = (input: GitVcsDriver.ExecuteGitInput) =>
  (input as { env?: NodeJS.ProcessEnv }).env ?? {};

const accountCloneFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-source-control-account-" });
  return { destinationPath: path.join(parent, "t3code") };
});

describe("cloning as a chosen GitHub account", () => {
  const provided = Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer));

  it.effect("looks a repository up as the chosen account on its host", () => {
    let seen: { state: ProjectGitHubAccountState; host: string | undefined } | undefined;
    return Effect.gen(function* () {
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      const info = yield* service.lookupRepository({
        provider: GITHUB,
        repository: "octocat/t3code",
        githubAccount: OCTOCAT,
      });
      assert.strictEqual(info.nameWithOwner, CLONE_URLS.nameWithOwner);
      assert.deepStrictEqual(seen, {
        state: { _tag: "Resolved", account: "octocat" },
        host: "github.com",
      });
    }).pipe(
      Effect.provide(
        layer({
          githubAccounts: TWO_ACCOUNTS,
          provider: makeProvider({
            getRepositoryCloneUrls: (input) =>
              Effect.service(ProjectGitHubAccount).pipe(
                Effect.tap((state) =>
                  Effect.sync(() => {
                    seen = { state, host: input.host };
                  }),
                ),
                Effect.as(CLONE_URLS),
              ),
          }),
        }),
      ),
      provided,
    );
  });

  it.effect(
    "refuses an account that is not a signed-in candidate, without asking the provider",
    () => {
      let lookups = 0;
      return Effect.gen(function* () {
        const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
        for (const githubAccount of [
          { host: "github.com", login: "stranger" },
          { host: "github.com", login: "token-user" },
          { host: "github.com", login: "bad login" },
          { host: "evil.example/x", login: "octocat" },
        ]) {
          const error = yield* service
            .lookupRepository({ provider: GITHUB, repository: "octocat/t3code", githubAccount })
            .pipe(Effect.flip);
          assert.strictEqual(error._tag, "SourceControlRepositoryError");
        }
        assert.strictEqual(lookups, 0);
      }).pipe(
        Effect.provide(
          layer({
            githubAccounts: {
              signedIn: [{ login: "octocat" }, { login: "token-user", environmentVariable: true }],
            },
            provider: makeProvider({
              getRepositoryCloneUrls: () =>
                Effect.sync(() => {
                  lookups += 1;
                  return CLONE_URLS;
                }),
            }),
          }),
        ),
        provided,
      );
    },
  );

  it.effect("refuses an account for a non-GitHub provider and for another host's repository", () =>
    Effect.gen(function* () {
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      const elsewhere = yield* service
        .lookupRepository({
          provider: SourceControlProviderKind.make("gitlab"),
          repository: "octocat/t3code",
          githubAccount: OCTOCAT,
        })
        .pipe(Effect.flip);
      assert.include(elsewhere.detail, "GitHub repository");
      const otherHost = yield* service
        .lookupRepository({
          provider: GITHUB,
          repository: "https://ghe.example.com/octocat/t3code",
          githubAccount: OCTOCAT,
        })
        .pipe(Effect.flip);
      assert.include(otherHost.detail, "github.com");
    }).pipe(
      Effect.provide(
        layer({
          githubAccounts: TWO_ACCOUNTS,
          provider: makeProvider({ getRepositoryCloneUrls: () => Effect.die("must not look up") }),
        }),
      ),
      provided,
    ),
  );

  it.effect("hands git the helper through the environment and the token never through argv", () =>
    Effect.gen(function* () {
      const { destinationPath } = yield* accountCloneFixture;
      const calls: Array<GitVcsDriver.ExecuteGitInput> = [];
      yield* Effect.gen(function* () {
        const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
        yield* service.cloneRepository({
          provider: GITHUB,
          repository: "octocat/t3code",
          destinationPath,
          githubAccount: OCTOCAT,
        });
      }).pipe(
        Effect.provide(
          layer({
            githubAccounts: TWO_ACCOUNTS,
            git: {
              execute: (input) =>
                Effect.sync(() => {
                  calls.push(input);
                  return processOutput();
                }),
            },
          }),
        ),
        Effect.provideService(HostProcess.Environment, {
          GIT_CONFIG_COUNT: "1",
          GIT_CURL_VERBOSE: "1",
          git_curl_verbose: "1",
        }),
        Effect.provideService(HostProcess.Platform, "win32"),
      );
      const [clone] = calls;
      assert.strictEqual(calls.length, 1);
      assert.deepStrictEqual(clone?.args.slice(0, 3), ["clone", "--progress", "--"]);
      assert.isFalse(JSON.stringify(clone?.args).includes(ACCOUNT_TOKEN));
      assert.isFalse(clone?.args.includes("-c"));
      const env = environmentOf(clone!);
      assert.strictEqual(env.T3CODE_CLONE_TOKEN, ACCOUNT_TOKEN);
      assert.strictEqual(env.GIT_TRACE_REDACT, "1");
      assert.strictEqual(env.GIT_ALLOW_PROTOCOL, "https");
      assert.strictEqual(env.GIT_CONFIG_COUNT, "5");
      const cloneUrl = clone!.args[3]!;
      assert.strictEqual(env.GIT_CONFIG_KEY_4, `url.${cloneUrl}.insteadOf`);
      assert.strictEqual(env.GIT_CONFIG_VALUE_4, cloneUrl);
      assert.strictEqual(env.GIT_CONFIG_KEY_1, "http.https://github.com/.extraHeader");
      assert.strictEqual(env.GIT_CONFIG_VALUE_1, "");
      assert.strictEqual(env.GIT_CONFIG_KEY_2, "credential.https://github.com.helper");
      assert.strictEqual(env.GIT_CONFIG_VALUE_2, "");
      assert.strictEqual(env.GIT_CONFIG_KEY_3, "credential.https://github.com.helper");
      assert.include(env.GIT_CONFIG_VALUE_3 ?? "", "$T3CODE_CLONE_TOKEN");
      assert.isFalse((env.GIT_CONFIG_VALUE_3 ?? "").includes(ACCOUNT_TOKEN));
      assert.isFalse(Object.keys(env).includes("GIT_CONFIG_KEY_0"));
      // Git traces whenever the variable exists, so no spelling may reach it with a value.
      for (const name of ["GIT_CURL_VERBOSE", "git_curl_verbose"]) {
        assert.isTrue(name in env);
        assert.isUndefined(env[name]);
      }
      assert.strictEqual(env.GIT_TRACE_CURL, "");
    }).pipe(provided),
  );

  it.effect.each([
    { name: "an SSH URL", remoteUrl: "git@github.com:octocat/t3code.git" },
    { name: "an ssh:// URL", remoteUrl: "ssh://git@github.com/octocat/t3code.git" },
    { name: "plain http", remoteUrl: "http://github.com/octocat/t3code.git" },
    { name: "a git:// URL", remoteUrl: "git://github.com/octocat/t3code.git" },
    { name: "a local path", remoteUrl: "/srv/git/t3code.git" },
    { name: "embedded credentials", remoteUrl: "https://user:pw@github.com/octocat/t3code.git" },
    { name: "a query", remoteUrl: "https://github.com/octocat/t3code.git?x=1" },
    { name: "another host", remoteUrl: "https://gitlab.com/octocat/t3code.git" },
    { name: "a host that only starts like it", remoteUrl: "https://github.com.evil.test/o/r.git" },
    { name: "a backslash host trick", remoteUrl: "https://github.com\\@evil.test/o/r.git" },
  ])("refuses $name with an account before git runs", ({ remoteUrl }) =>
    Effect.gen(function* () {
      const { destinationPath } = yield* accountCloneFixture;
      let executed = 0;
      const error = yield* Effect.gen(function* () {
        const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
        return yield* service
          .cloneRepository({ remoteUrl, destinationPath, githubAccount: OCTOCAT })
          .pipe(Effect.flip);
      }).pipe(
        Effect.provide(
          layer({
            githubAccounts: TWO_ACCOUNTS,
            git: {
              execute: () =>
                Effect.sync(() => {
                  executed += 1;
                  return processOutput();
                }),
            },
          }),
        ),
      );
      assert.include(error.detail, "HTTPS clones from github.com");
      assert.strictEqual(executed, 0);
    }).pipe(provided),
  );

  it.effect("refuses an explicit SSH protocol with an account", () =>
    Effect.gen(function* () {
      const { destinationPath } = yield* accountCloneFixture;
      const error = yield* Effect.gen(function* () {
        const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
        return yield* service
          .prepareClone({
            provider: GITHUB,
            repository: "octocat/t3code",
            protocol: "ssh",
            destinationPath,
            githubAccount: OCTOCAT,
          })
          .pipe(Effect.flip);
      }).pipe(Effect.provide(layer({ githubAccounts: TWO_ACCOUNTS })));
      assert.include(error.detail, "HTTPS clones");
    }).pipe(provided),
  );

  it.effect("fails closed when the account's token cannot be had, and never starts git", () =>
    Effect.gen(function* () {
      const { destinationPath } = yield* accountCloneFixture;
      let executed = 0;
      const error = yield* Effect.gen(function* () {
        const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
        return yield* service
          .cloneRepository({
            remoteUrl: "https://github.com/octocat/t3code.git",
            destinationPath,
            githubAccount: OCTOCAT,
          })
          .pipe(Effect.flip);
      }).pipe(
        Effect.provide(
          layer({
            githubAccounts: { ...TWO_ACCOUNTS, withoutToken: ["octocat"] },
            git: {
              execute: () =>
                Effect.sync(() => {
                  executed += 1;
                  return processOutput();
                }),
            },
          }),
        ),
      );
      assert.include(error.detail, "octocat");
      assert.strictEqual(executed, 0);
    }).pipe(provided),
  );

  it.effect("does not fall back to SSH when HTTPS authentication fails with an account", () =>
    Effect.gen(function* () {
      const { destinationPath } = yield* accountCloneFixture;
      const cloneUrls: Array<string> = [];
      const error = yield* Effect.gen(function* () {
        const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
        return yield* service
          .cloneRepository({
            provider: GITHUB,
            repository: "octocat/t3code",
            destinationPath,
            githubAccount: OCTOCAT,
          })
          .pipe(Effect.flip);
      }).pipe(
        Effect.provide(
          layer({
            githubAccounts: TWO_ACCOUNTS,
            git: {
              execute: (input) => {
                cloneUrls.push(input.args[3] ?? "");
                return Effect.fail(
                  new GitCommandError({
                    operation: input.operation,
                    command: "git clone",
                    cwd: input.cwd,
                    detail: "Authentication failed",
                    reason: "authentication_failed",
                  }),
                );
              },
            },
          }),
        ),
      );
      assert.strictEqual(error._tag, "SourceControlRepositoryError");
      assert.deepStrictEqual(cloneUrls, [CLONE_URLS.url]);
    }).pipe(provided),
  );

  it.effect("saves the account in the clone after git succeeds and drops the cached account", () =>
    Effect.gen(function* () {
      const { destinationPath } = yield* accountCloneFixture;
      const events: Array<string> = [];
      yield* Effect.gen(function* () {
        const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
        yield* service.cloneRepository({
          provider: GITHUB,
          repository: "octocat/t3code",
          destinationPath,
          githubAccount: OCTOCAT,
        });
      }).pipe(
        Effect.provide(
          layer({
            githubAccounts: TWO_ACCOUNTS,
            accountResolver: ProjectGitHubAccountResolver.of({
              resolve: () => Effect.succeed(null),
              invalidateAll: Effect.sync(() => void events.push("resolver.invalidateAll")),
            }),
            git: {
              execute: () => Effect.sync(() => (events.push("git clone"), processOutput())),
              invalidateRefs: () => Effect.sync(() => void events.push("invalidateRefs")),
              writeLocalConfigValue: (input) =>
                Effect.sync(() => {
                  events.push(
                    `config ${input.key}=${input.value} in ${input.cwd === destinationPath}`,
                  );
                }),
            },
          }),
        ),
      );
      assert.deepStrictEqual(events, [
        "git clone",
        "invalidateRefs",
        "config t3code.githubAccount=octocat in true",
        "resolver.invalidateAll",
      ]);
    }).pipe(provided),
  );

  it.effect("fails the clone when the account cannot be saved, after one more try", () =>
    Effect.gen(function* () {
      const { destinationPath } = yield* accountCloneFixture;
      let writes = 0;
      let invalidated = 0;
      const error = yield* Effect.gen(function* () {
        const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
        return yield* service
          .cloneRepository({
            provider: GITHUB,
            repository: "octocat/t3code",
            destinationPath,
            githubAccount: OCTOCAT,
          })
          .pipe(Effect.flip);
      }).pipe(
        Effect.provide(
          layer({
            githubAccounts: TWO_ACCOUNTS,
            accountResolver: ProjectGitHubAccountResolver.of({
              resolve: () => Effect.succeed(null),
              invalidateAll: Effect.sync(() => void (invalidated += 1)),
            }),
            git: {
              writeLocalConfigValue: (input) =>
                Effect.suspend(() => {
                  writes += 1;
                  return Effect.fail(
                    new GitCommandError({
                      operation: "test.writeLocalConfigValue",
                      command: "git config",
                      cwd: input.cwd,
                      detail: "config locked",
                    }),
                  );
                }),
            },
          }),
        ),
      );
      assert.include(error.detail, "GitHub account could not be saved");
      assert.strictEqual(writes, 2);
      assert.strictEqual(invalidated, 0);
    }).pipe(provided),
  );

  it.effect("writes no account into a clone made without one", () =>
    Effect.gen(function* () {
      const { destinationPath } = yield* accountCloneFixture;
      let writes = 0;
      yield* Effect.gen(function* () {
        const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
        yield* service.cloneRepository({
          provider: GITHUB,
          repository: "octocat/t3code",
          destinationPath,
          protocol: "https",
        });
      }).pipe(
        Effect.provide(
          layer({
            git: {
              writeLocalConfigValue: () => Effect.sync(() => void (writes += 1)),
            },
          }),
        ),
      );
      assert.strictEqual(writes, 0);
    }).pipe(provided),
  );
});
