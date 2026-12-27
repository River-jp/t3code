import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as GitHubAppSignIn from "./GitHubAppSignIn.ts";
import * as GitHubCredentials from "./GitHubCredentials.ts";
import * as GitHubQuota from "./GitHubQuota.ts";
import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import { ProjectGitHubAccount, type ProjectGitHubAccountState } from "./ProjectGitHubAccount.ts";

const resolvedAs = (account: string | null): ProjectGitHubAccountState => ({
  _tag: "Resolved",
  account,
});

const credentialOf = (host: string, token: string) => ({
  host,
  token: Redacted.make(token),
  source: "gh" as const,
  fingerprint: `${host}:${token}`,
});

const withAccount = (state: ProjectGitHubAccountState) =>
  Effect.provideService(ProjectGitHubAccount, state);

function stubbedHarness(options: { readonly saved?: string; readonly app?: string } = {}) {
  const calls: Array<string> = [];
  const credentials = Layer.succeed(
    GitHubCredentials.GitHubCredentials,
    GitHubCredentials.GitHubCredentials.of({
      get: (host) =>
        Effect.sync(() => {
          calls.push("get");
          return credentialOf(host, "host-token");
        }),
      saved: (host) =>
        Effect.sync(() => {
          calls.push("saved");
          return options.saved === undefined
            ? Option.none()
            : Option.some({ ...credentialOf(host, options.saved), source: "settings" as const });
        }),
      forProjectAccount: (host, account) =>
        Effect.sync(() => {
          calls.push(`project:${account}`);
          return credentialOf(host, `token-for-${account}`);
        }),
      fingerprint: (host, token) => Effect.succeed(`${host}:${token}`),
      invalidate: () => Effect.void,
    }),
  );
  const appSignIn = Layer.mock(GitHubAppSignIn.GitHubAppSignIn)({
    enabled: options.app !== undefined,
    token: () =>
      Effect.sync(() => {
        calls.push("app");
        return options.app === undefined ? Option.none() : Option.some(options.app);
      }),
    invalidate: () => Effect.void,
  });
  const layer = GitHubRequestPolicy.layer.pipe(
    Layer.provide(Layer.mergeAll(credentials, appSignIn)),
    Layer.provide(GitHubQuota.layer),
    Layer.provide(SourceControlRateLimit.layer),
  );
  return { layer, calls };
}

describe("GitHubRequestPolicy credential choice", () => {
  it.effect.each([{ personal: false }, { personal: true }])(
    "uses the project's account over every other source (personal: $personal)",
    ({ personal }) => {
      const { layer, calls } = stubbedHarness({ saved: "saved-token", app: "app-token" });
      return Effect.gen(function* () {
        const policy = yield* GitHubRequestPolicy.GitHubRequestPolicy;
        const held = yield* policy
          .credential("github.com", { personal })
          .pipe(withAccount(resolvedAs("x")));
        expect(Redacted.value(held.token)).toBe("token-for-x");
        expect(calls).toEqual(["project:x"]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("keeps a pinned credential ahead of the project's account", () => {
    const { layer, calls } = stubbedHarness();
    return Effect.gen(function* () {
      const policy = yield* GitHubRequestPolicy.GitHubRequestPolicy;
      const held = yield* policy.credential("github.com").pipe(
        withAccount(resolvedAs("x")),
        Effect.provideService(GitHubRequestPolicy.PinnedGitHubCredential, {
          host: "github.com",
          token: Redacted.make("pinned"),
          credentialFingerprint: "fp",
        }),
      );
      expect(Redacted.value(held.token)).toBe("pinned");
      expect(calls).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect.each([
    { label: "unset", state: { _tag: "Unset" } as ProjectGitHubAccountState },
    { label: "resolved to null", state: resolvedAs(null) },
  ])("keeps the host-level order when the account is $label", ({ state }) => {
    const { layer, calls } = stubbedHarness({ saved: "saved-token", app: "app-token" });
    return Effect.gen(function* () {
      const policy = yield* GitHubRequestPolicy.GitHubRequestPolicy;
      const held = yield* policy.credential("github.com").pipe(withAccount(state));
      expect(Redacted.value(held.token)).toBe("saved-token");
      expect(calls).toEqual(["saved"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("falls through saved, app, then gh when nothing is set for the project", () => {
    const { layer, calls } = stubbedHarness();
    return Effect.gen(function* () {
      const policy = yield* GitHubRequestPolicy.GitHubRequestPolicy;
      const held = yield* policy.credential("github.com").pipe(withAccount(resolvedAs(null)));
      expect(Redacted.value(held.token)).toBe("host-token");
      expect(calls).toEqual(["saved", "app", "get"]);
    }).pipe(Effect.provide(layer));
  });
});

describe("GitHubRequestPolicy with the real credentials", () => {
  beforeEach(() => {
    for (const name of ["GH_TOKEN", "GITHUB_TOKEN"]) vi.stubEnv(name, "env-token");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function realHarness(hosts: Record<string, { readonly enabled: boolean }>, signedOut: string[]) {
    const calls: Array<ReadonlyArray<string>> = [];
    const run = TestSourceControlHost.layer({
      settings: applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
        sourceControlHosts: { github: { hosts } },
      }),
      process: {
        run: (input) =>
          Effect.sync(() => {
            calls.push(input.args);
            const user = input.args[input.args.indexOf("--user") + 1];
            return TestSourceControlHost.processOutput(
              user !== undefined && signedOut.includes(user) ? "" : `token-for-${user}\n`,
              { exitCode: ChildProcessSpawner.ExitCode(0) },
            );
          }),
      },
    });
    const credentials = GitHubCredentials.layer.pipe(
      Layer.provideMerge(run),
      Layer.provide(NodeCrypto.layer),
      Layer.provide(FileSystem.layerNoop({})),
      Layer.provide(
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) => Effect.die(`Unexpected request to ${request.url}`)),
        ),
      ),
    );
    const layer = GitHubRequestPolicy.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          credentials,
          Layer.mock(GitHubAppSignIn.GitHubAppSignIn)({
            enabled: false,
            token: () => Effect.succeedNone,
            invalidate: () => Effect.void,
          }),
        ),
      ),
      Layer.provide(GitHubQuota.layer),
      Layer.provide(SourceControlRateLimit.layer),
    );
    return { layer, calls };
  }

  it.effect("reports a disabled host before it looks at the project's account", () => {
    const { layer, calls } = realHarness({ "github.com": { enabled: false } }, []);
    return Effect.gen(function* () {
      const policy = yield* GitHubRequestPolicy.GitHubRequestPolicy;
      const error = yield* policy
        .credential("github.com")
        .pipe(withAccount(resolvedAs("x")), Effect.flip);
      expect(error._tag).toBe("GitHubHostDisabledError");
      expect(calls).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "ignores GH_TOKEN and never falls back when the project's account is signed out",
    () => {
      const { layer, calls } = realHarness({}, ["gone"]);
      return Effect.gen(function* () {
        const policy = yield* GitHubRequestPolicy.GitHubRequestPolicy;
        const error = yield* policy
          .credential("github.com")
          .pipe(withAccount(resolvedAs("gone")), Effect.flip);
        expect(error).toMatchObject({ _tag: "GitHubNotSignedInError", scope: "project" });
        expect(calls).toEqual([["auth", "token", "--hostname", "github.com", "--user", "gone"]]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("rejects a host that is not a plain hostname", () => {
    const { layer, calls } = realHarness({}, []);
    return Effect.gen(function* () {
      const policy = yield* GitHubRequestPolicy.GitHubRequestPolicy;
      const error = yield* policy
        .credential("evil.test --user")
        .pipe(withAccount(resolvedAs("x")), Effect.flip);
      expect(error._tag).toBe("GitHubNotSignedInError");
      expect(calls).toEqual([]);
    }).pipe(Effect.provide(layer));
  });
});
