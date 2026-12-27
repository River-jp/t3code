import * as HostProcess from "@t3tools/shared/HostProcess";
import type { SourceControlAgentWorkspace } from "@t3tools/source-control-core/server/driver";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import {
  type HostAccountChoice,
  hostAccountsFor,
  readSourceControlHostSettings,
} from "@t3tools/source-control-core/shared/definition";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import * as GitHubClient from "../shared/definition.ts";
import * as GitHubCredentials from "./GitHubCredentials.ts";
import {
  parseGitHubRepositorySelector,
  resolveGitHubRepository,
} from "./gitHubRepositoryResolution.ts";
import * as ProjectGitHubAccount from "./ProjectGitHubAccount.ts";

const NONE: Readonly<Record<string, Redacted.Redacted<string>>> = {};

/**
 * Stops the agent's `gh` when the checkout's own account cannot be used. Without `GH_TOKEN`, gh
 * would act as its active login, which may be another account. GitHub rejects this value, and it
 * also outranks a token variable the server inherited. It names the reason, as agents can read it.
 */
const BLOCKED: Readonly<Record<string, Redacted.Redacted<string>>> = {
  GH_TOKEN: Redacted.make("t3code-project-github-account-unavailable", {
    label: "project GitHub account unavailable",
  }),
};

const ACCOUNT_READ_CONCURRENCY = 4;

/**
 * Where gh sends requests for a repository keyed under `host`, which can still be an SSH name that
 * leads to github.com or GHE.com. `GH_TOKEN` matters only there, so an unknown host counts as
 * github.com.
 */
const ghHostOf = (host: string | null) => {
  if (host === null || /^(?:[^/]+\.github\.com|github\.com-[a-z0-9_-]+)$/.test(host)) {
    return "github.com";
  }
  return host.replace(/^ssh\.(?=[^.]+\.ghe\.com$)/, "");
};

const choosesLogin = ({ account, owners = {}, repositories = {} }: HostAccountChoice) =>
  account !== undefined || Object.keys(owners).length > 0 || Object.keys(repositories).length > 0;

/**
 * `GH_TOKEN` so an agent's `gh` acts as the checkouts' own account, else as the `gh` login Settings
 * chose; never a saved token. Only for github.com and GHE.com, which gh sends it to. Where that
 * account is unusable, or the checkouts need different ones, `gh` stops.
 */
export const make = Effect.gen(function* () {
  const sourceControlHost = yield* SourceControlHost.SourceControlHost;
  const credentials = yield* GitHubCredentials.GitHubCredentials;
  const environment = yield* HostProcess.Environment;
  const projectAccounts = yield* ProjectGitHubAccount.ProjectGitHubAccountResolver;

  const gitRead = (cwd: string, args: ReadonlyArray<string>) =>
    sourceControlHost.process
      .run({
        operation: "GitHubAgentEnvironment.resolveRepository",
        command: "git",
        args,
        cwd,
        allowNonZeroExit: true,
        timeoutMs: 5_000,
      })
      .pipe(
        Effect.map((result) => (result.exitCode === 0 ? result.stdout : "")),
        Effect.orElseSucceed(() => ""),
      );

  /** The repository `gh` would act on in `cwd`: GH_REPO, then the remotes. */
  const repositoryOf = Effect.fnUntraced(function* (cwd: string) {
    const defaultHost = GitHubCredentials.defaultGitHubHost(environment);
    const override = environment.GH_REPO?.trim();
    const fromEnvironment = override ? parseGitHubRepositorySelector(override, defaultHost) : null;
    if (fromEnvironment !== null) return fromEnvironment;
    const [remotes, resolved] = yield* Effect.all(
      [
        gitRead(cwd, ["remote", "-v"]),
        gitRead(cwd, ["config", "--get-regexp", "^remote\\..*\\.gh-resolved$"]),
      ],
      { concurrency: 2 },
    );
    return resolveGitHubRepository({ remotes, resolved, hostHint: undefined, defaultHost }).locator;
  });

  return Effect.fn("GitHubAgentEnvironment.forThread")(function* ({
    cwd,
    checkouts,
    complete,
  }: SourceControlAgentWorkspace) {
    if (!complete) {
      yield* Effect.logWarning(
        "Stopped gh for an agent: the thread's folders, and so their accounts, are unknown.",
      );
      return BLOCKED;
    }
    const override = environment.GH_REPO?.trim();
    const overrideHost = override
      ? parseGitHubRepositorySelector(override, GitHubCredentials.defaultGitHubHost(environment))
          ?.host
      : undefined;
    // Read before Settings: a checkout's own account applies without any choice there, and
    // unreadable Settings must not hand the agent gh's default login instead.
    const accounts = yield* Effect.forEach(
      checkouts
        .map((checkout) => ({
          folder: checkout.cwd,
          host: ghHostOf(overrideHost ?? checkout.host),
          // A folder without a repository or remote has no say until an account is chosen for it.
          optional: checkout.host === null && checkout.readable,
        }))
        .filter(({ host }) => GitHubCredentials.isGitHubDotCom(host)),
      ({ folder, host, optional }) =>
        projectAccounts.resolve(folder).pipe(
          Effect.map((account) =>
            optional && account === null ? [] : [{ host, account, readable: true }],
          ),
          Effect.catch((error) =>
            Effect.logWarning(
              "Stopped gh for an agent: the project's GitHub account is unreadable.",
              error,
            ).pipe(Effect.as([{ host, account: null, readable: false }])),
          ),
        ),
      { concurrency: ACCOUNT_READ_CONCURRENCY },
    ).pipe(Effect.map((read) => read.flat()));
    const chosenAccount = accounts.find(({ account, readable }) => !readable || account !== null);
    if (chosenAccount !== undefined) {
      const { host, account } = chosenAccount;
      // An unreadable account is no account to act as.
      if (account === null) return BLOCKED;
      // A session holds one token, so checkouts that need different accounts get none.
      const agree = accounts.every(
        (other) =>
          other.readable &&
          other.host === host &&
          other.account?.toLowerCase() === account.toLowerCase(),
      );
      if (!agree) {
        yield* Effect.logWarning(
          "Stopped gh for an agent: the project's repositories use different GitHub accounts.",
        );
        return BLOCKED;
      }
      const credential = yield* credentials.forProjectAccount(host, account).pipe(
        Effect.tapError((error) =>
          Effect.logWarning(
            "Stopped gh for an agent: the project's GitHub account is unusable.",
            error,
          ),
        ),
        Effect.option,
      );
      return Option.isSome(credential)
        ? {
            GH_TOKEN: Redacted.make(Redacted.value(credential.value.token), {
              label: `${host}/${account}`,
            }),
          }
        : BLOCKED;
    }
    // A Settings rule names the login for the repository the agent starts in.
    if (!checkouts.some((checkout) => checkout.cwd === cwd && checkout.host !== null)) return NONE;
    const settings = yield* sourceControlHost.settings.get.pipe(Effect.option);
    if (Option.isNone(settings)) return NONE;
    const { hosts } = readSourceControlHostSettings(
      GitHubClient.settings,
      settings.value.sourceControlHosts[GitHubClient.definition.kind],
    );
    // Runs on every turn start: don't look up remotes unless a chosen login could apply.
    const mayApply = Object.entries(hosts).some(
      ([host, choice]) => GitHubCredentials.isGitHubDotCom(host) && choosesLogin(choice),
    );
    if (!mayApply) return NONE;
    const locator = yield* repositoryOf(cwd);
    if (locator === null || !GitHubCredentials.isGitHubDotCom(locator.host)) return NONE;
    const repository = `${locator.owner}/${locator.name}`;
    const chosen = hostAccountsFor(hosts[locator.host], repository);
    if (chosen.length === 0) return NONE;
    const credential = yield* credentials.get(locator.host, repository).pipe(Effect.option);
    return Option.isSome(credential) &&
      credential.value.source === "gh" &&
      credential.value.account !== undefined &&
      chosen.includes(credential.value.account)
      ? {
          GH_TOKEN: Redacted.make(Redacted.value(credential.value.token), {
            label: `${locator.host}/${credential.value.account}`,
          }),
        }
      : NONE;
  });
});
