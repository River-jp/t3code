import { describe, expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, ServerSettingsError } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as GitHubAgentEnvironment from "./gitHubAgentEnvironment.ts";
import * as GitHubCredentials from "./GitHubCredentials.ts";
import * as ProjectGitHubAccount from "./ProjectGitHubAccount.ts";
import { layerFixed } from "./ProjectGitHubAccount.testing.ts";

const forCheckout = (input: {
  readonly remote: string;
  readonly hosts: Record<
    string,
    { readonly account?: string; readonly owners?: Record<string, string> }
  >;
  readonly credential: Omit<GitHubCredentials.GitHubCredential, "host" | "fingerprint">;
  /** The checkout's own account: a login, none, or one git cannot read. */
  readonly project?: string | null | "unreadable";
  /** What `forProjectAccount` yields; absent means the account is not signed in. */
  readonly projectCredential?: Omit<GitHubCredentials.GitHubCredential, "host" | "fingerprint">;
  readonly settingsUnreadable?: boolean;
}) =>
  Effect.gen(function* () {
    const host = yield* SourceControlHost.SourceControlHost;
    const make = yield* GitHubAgentEnvironment.make.pipe(
      Effect.provideService(
        SourceControlHost.SourceControlHost,
        input.settingsUnreadable === true
          ? {
              ...host,
              settings: {
                ...host.settings,
                get: Effect.fail(
                  new ServerSettingsError({
                    settingsPath: "/settings.json",
                    operation: "read-file",
                    cause: "unreadable",
                  }),
                ),
              },
            }
          : host,
      ),
    );
    const environment = yield* make("/repo");
    return Object.fromEntries(
      Object.entries(environment).map(([name, value]) => [
        name,
        { token: Redacted.value(value), account: value.label },
      ]),
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        TestSourceControlHost.layer({
          settings: applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
            sourceControlHosts: {
              github: {
                hosts: Object.fromEntries(
                  Object.entries(input.hosts).map(([host, choice]) => [
                    host,
                    { enabled: true, ...choice },
                  ]),
                ),
              },
            },
          }),
          process: {
            run: (run) =>
              Effect.succeed({
                exitCode: ChildProcessSpawner.ExitCode(0),
                stdout: run.args[0] === "remote" ? `origin\t${input.remote} (fetch)\n` : "",
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              }),
          },
        }),
        Layer.succeed(
          GitHubCredentials.GitHubCredentials,
          GitHubCredentials.GitHubCredentials.of({
            get: (host) => Effect.succeed({ host, fingerprint: "fp", ...input.credential }),
            forProjectAccount: (host, account) =>
              input.projectCredential === undefined
                ? Effect.fail(new GitHubCredentials.GitHubNotSignedInError({ host, account }))
                : Effect.succeed({ host, fingerprint: "fp", ...input.projectCredential }),
            saved: () => Effect.succeedNone,
            fingerprint: () => Effect.succeed("fp"),
            invalidate: () => Effect.void,
          }),
        ),
        input.project === "unreadable"
          ? Layer.succeed(
              ProjectGitHubAccount.ProjectGitHubAccountResolver,
              ProjectGitHubAccount.ProjectGitHubAccountResolver.of({
                resolve: (cwd) =>
                  Effect.fail(
                    new ProjectGitHubAccount.ProjectGitHubAccountUnreadableError({
                      cwd,
                      reason: "git-failed",
                    }),
                  ),
                invalidateAll: Effect.void,
              }),
            )
          : layerFixed(input.project ?? null),
      ),
    ),
    Effect.provideService(HostProcess.Environment, {}),
  );

describe("GitHubAgentEnvironment", () => {
  it.effect("hands an agent the login Settings chose for the checkout's repository", () =>
    Effect.gen(function* () {
      const work = { token: Redacted.make("work-token"), source: "gh" as const, account: "work" };
      const owners = { "github.com": { owners: { acme: "work" } } };
      expect(
        yield* forCheckout({
          remote: "https://github.com/acme/web.git",
          hosts: owners,
          credential: work,
        }),
      ).toEqual({ GH_TOKEN: { token: "work-token", account: "github.com/work" } });
      // Nothing chosen leaves the agent's own gh login alone.
      expect(
        yield* forCheckout({
          remote: "https://github.com/acme/web.git",
          hosts: {},
          credential: work,
        }),
      ).toEqual({});
      // A chosen login gh no longer holds fell back to the active one, which gh uses anyway.
      expect(
        yield* forCheckout({
          remote: "https://github.com/acme/web.git",
          hosts: owners,
          credential: { ...work, account: "personal" },
        }),
      ).toEqual({});
      // A saved token outranks the choice for T3 Code and is never handed to an agent.
      expect(
        yield* forCheckout({
          remote: "https://github.com/acme/web.git",
          hosts: owners,
          credential: { token: Redacted.make("saved"), source: "settings" },
        }),
      ).toEqual({});
      // gh would send GH_TOKEN to any github.com-like host; an Enterprise Server keeps its own.
      expect(
        yield* forCheckout({
          remote: "https://ghe.example.test/acme/web.git",
          hosts: { "ghe.example.test": { owners: { acme: "work" } } },
          credential: work,
        }),
      ).toEqual({});
    }),
  );

  it.effect("hands an agent the checkout's own account ahead of any Settings rule", () =>
    Effect.gen(function* () {
      const work = { token: Redacted.make("work-token"), source: "gh" as const, account: "work" };
      const personal = {
        token: Redacted.make("personal-token"),
        source: "gh" as const,
        account: "personal",
      };
      const remote = "https://github.com/acme/web.git";
      const owners = { "github.com": { owners: { acme: "work" } } };
      // The rule picks work, the checkout picks personal: the agent acts as the server does.
      expect(
        yield* forCheckout({
          remote,
          hosts: owners,
          credential: work,
          project: "personal",
          projectCredential: personal,
        }),
      ).toEqual({ GH_TOKEN: { token: "personal-token", account: "github.com/personal" } });
      // No rule is needed for the checkout account to apply.
      expect(
        yield* forCheckout({
          remote,
          hosts: {},
          credential: work,
          project: "personal",
          projectCredential: personal,
        }),
      ).toEqual({ GH_TOKEN: { token: "personal-token", account: "github.com/personal" } });
      // Nor are readable Settings: without them gh would act as its own default login.
      expect(
        yield* forCheckout({
          remote,
          hosts: owners,
          credential: work,
          project: "personal",
          projectCredential: personal,
          settingsUnreadable: true,
        }),
      ).toEqual({ GH_TOKEN: { token: "personal-token", account: "github.com/personal" } });
      // The same limit to github.com and GHE.com holds for a checkout account.
      expect(
        yield* forCheckout({
          remote: "https://ghe.example.test/acme/web.git",
          hosts: {},
          credential: work,
          project: "personal",
          projectCredential: personal,
        }),
      ).toEqual({});
    }),
  );

  it.effect("stops an agent's gh when the checkout's own account cannot be used", () =>
    Effect.gen(function* () {
      const work = { token: Redacted.make("work-token"), source: "gh" as const, account: "work" };
      const remote = "https://github.com/acme/web.git";
      const hosts = { "github.com": { owners: { acme: "work" } } };
      const blocked = {
        GH_TOKEN: {
          token: "t3code-project-github-account-unavailable",
          account: "project GitHub account unavailable",
        },
      };
      // A usable account applies wherever gh would act on github.com, also without a remote host.
      expect(
        yield* forCheckout({
          remote: "/srv/web.git",
          hosts,
          credential: work,
          project: "personal",
          projectCredential: {
            token: Redacted.make("personal-token"),
            source: "gh",
            account: "personal",
          },
        }),
      ).toEqual({ GH_TOKEN: { token: "personal-token", account: "github.com/personal" } });
      // Signed out of gh, or unreadable: neither the rule's token nor gh's active login applies.
      for (const project of ["personal", "unreadable"]) {
        expect(yield* forCheckout({ remote, hosts, credential: work, project })).toEqual(blocked);
        expect(yield* forCheckout({ remote, hosts: {}, credential: work, project })).toEqual(
          blocked,
        );
        // gh falls back to github.com where no remote names a host.
        expect(
          yield* forCheckout({ remote: "/srv/web.git", hosts, credential: work, project }),
        ).toEqual(blocked);
        expect(
          yield* forCheckout({
            remote: "https://ghe.example.test/acme/web.git",
            hosts: {},
            credential: work,
            project,
          }),
        ).toEqual({});
      }
    }),
  );
});
