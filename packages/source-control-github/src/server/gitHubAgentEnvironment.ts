import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import {
  type HostAccountChoice,
  hostAccountsFor,
  parseGitRemoteHost,
  readSourceControlHostSettings,
} from "@t3tools/source-control-core/shared/definition";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import * as GitHubClient from "../shared/definition.ts";
import * as GitHubCredentials from "./GitHubCredentials.ts";
import {
  gitHubApiHostForRemote,
  parseFetchRemotes,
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

const choosesLogin = ({ account, owners = {}, repositories = {} }: HostAccountChoice) =>
  account !== undefined || Object.keys(owners).length > 0 || Object.keys(repositories).length > 0;

/**
 * `GH_TOKEN` so an agent's `gh` acts as the account T3 Code uses in `cwd`: the checkout's own
 * account first (never overridden by a rule), else the `gh` login Settings chose. Only on
 * github.com and GHE.com, which gh sends `GH_TOKEN` to. A saved token is never handed over. A
 * checkout account that is signed out or cannot be read stops `gh` rather than act as another.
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

  /** The host and repository `gh` would act on in `cwd`: GH_REPO, then the remotes. */
  const targetOf = Effect.fnUntraced(function* (cwd: string) {
    const defaultHost = (environment.GH_HOST ?? "github.com").toLowerCase();
    const override = environment.GH_REPO?.trim();
    const fromEnvironment = override ? parseGitHubRepositorySelector(override, defaultHost) : null;
    if (fromEnvironment !== null) return { host: fromEnvironment.host, locator: fromEnvironment };
    const [remotes, resolved] = yield* Effect.all(
      [
        gitRead(cwd, ["remote", "-v"]),
        gitRead(cwd, ["config", "--get-regexp", "^remote\\..*\\.gh-resolved$"]),
      ],
      { concurrency: 2 },
    );
    const target = resolveGitHubRepository({ remotes, resolved, hostHint: undefined, defaultHost });
    if (target.locator !== null) return target;
    // An Enterprise Server is not recognised by name, so the default host stands in for it above.
    // A name without a dot is an SSH alias, which can lead to any host.
    const urls = parseFetchRemotes(remotes).map((remote) => remote.url);
    const enterprise = urls.some((url) => gitHubApiHostForRemote(url) !== null)
      ? undefined
      : urls.map((url) => parseGitRemoteHost(url)?.host).find((host) => host?.includes("."));
    return { host: enterprise ?? target.host, locator: null };
  });

  return Effect.fn("GitHubAgentEnvironment.forCheckout")(function* (cwd: string) {
    // Resolved before Settings are read: the checkout's own account applies without any choice
    // there, and unreadable Settings must not hand the agent gh's default login instead.
    const projectAccount = yield* projectAccounts.resolve(cwd).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("Stopped gh for an agent: the project's account is unreadable.", error),
      ),
      Effect.option,
    );
    if (Option.isNone(projectAccount) || projectAccount.value !== null) {
      const { host } = yield* targetOf(cwd);
      if (!GitHubCredentials.isGitHubDotCom(host)) return NONE;
      if (Option.isNone(projectAccount) || projectAccount.value === null) return BLOCKED;
      const credential = yield* credentials.forProjectAccount(host, projectAccount.value).pipe(
        Effect.tapError((error) =>
          Effect.logWarning("Stopped gh for an agent: the project's account is unusable.", error),
        ),
        Effect.option,
      );
      return Option.isSome(credential)
        ? {
            GH_TOKEN: Redacted.make(Redacted.value(credential.value.token), {
              label: `${host}/${projectAccount.value}`,
            }),
          }
        : BLOCKED;
    }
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
    const { locator } = yield* targetOf(cwd);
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
