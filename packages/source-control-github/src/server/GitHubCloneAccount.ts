import {
  type SourceControlGitHubAccountChoice,
  SourceControlProviderKind,
  SourceControlRepositoryError,
} from "@t3tools/contracts/sourceControl";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { SourceControlCloneAccountAccess } from "@t3tools/source-control-core/server/driver";
import { normalizeHost } from "@t3tools/source-control-core/server/pullRequestUtils";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

import { readGitHubAccountCandidates } from "./GitHubAccountCandidates.ts";
import { GitHubCredentials, isGitHubHost } from "./GitHubCredentials.ts";
import { parseGitHubRepositorySelector } from "./gitHubRepositoryResolution.ts";
import { GITHUB_LOGIN_PATTERN } from "./ProjectGitHubAccount.ts";

const GITHUB = SourceControlProviderKind.make("github");

// Answers only the `get` request, from the environment, so the token never reaches argv.
const CREDENTIAL_HELPER =
  '!f() { test "$1" = get || exit 0; echo username=x-access-token; echo "password=$T3CODE_CLONE_TOKEN"; }; f';
const TOKEN_ENV = "T3CODE_CLONE_TOKEN";

const fail = (detail: string, cause?: unknown) =>
  new SourceControlRepositoryError({
    provider: GITHUB,
    operation: "cloneRepository",
    detail,
    ...(cause === undefined ? {} : { cause }),
  });

const httpsOnly = (host: string) =>
  fail(`A GitHub account can only be used for HTTPS clones from ${host}.`);

/** Plain `https://<host>/…` with no userinfo or query, so the account's token can only go to that host. */
function isAccountCloneUrl(cloneUrl: string, host: string): boolean {
  if (!/^https:\/\//i.test(cloneUrl) || /[\\\s]/.test(cloneUrl)) return false;
  // Git and the URL parser can read the host differently; both must see the account's.
  const authority = cloneUrl.slice("https://".length).split(/[/?#]/, 1)[0]!.toLowerCase();
  if (authority !== host) return false;
  const url = URL.parse(cloneUrl);
  return (
    url !== null &&
    url.protocol === "https:" &&
    url.username === "" &&
    url.password === "" &&
    url.search === "" &&
    url.hash === "" &&
    url.host.toLowerCase() === host
  );
}

/** Windows env keys ignore case, so every inherited spelling is unset. */
const unsetCurlVerbose = (
  inherited: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Record<string, string | undefined> => ({
  GIT_CURL_VERBOSE: undefined,
  ...Object.fromEntries(
    Object.keys(inherited)
      .filter((name) => platform === "win32" && name.toUpperCase() === "GIT_CURL_VERBOSE")
      .map((name) => [name, undefined]),
  ),
});

/** @public */
export const make = Effect.gen(function* () {
  const credentials = yield* GitHubCredentials;
  const sourceControlHost = yield* SourceControlHost.SourceControlHost;
  const workingDirectory = yield* HostProcess.WorkingDirectory;
  const hostEnvironment = yield* HostProcess.Environment;
  const hostPlatform = yield* HostProcess.Platform;

  const accountHost = (account: SourceControlGitHubAccountChoice) => {
    const host = normalizeHost(account.host);
    return isGitHubHost(host) && GITHUB_LOGIN_PATTERN.test(account.login)
      ? Effect.succeed(host)
      : Effect.fail(fail("That is not a GitHub account on a known host."));
  };

  return {
    require: Effect.fn("GitHubCloneAccount.require")(function* (account) {
      const host = yield* accountHost(account);
      const candidates = yield* readGitHubAccountCandidates(
        sourceControlHost.process,
        workingDirectory,
        host,
      );
      if (!candidates.some((candidate) => candidate.account === account.login)) {
        return yield* fail(
          `The GitHub account ${account.login} is not signed in to ${host} on this server: run \`gh auth login --hostname ${host}\` for that account.`,
        );
      }
    }),
    requireSelectorOnHost: Effect.fn("GitHubCloneAccount.requireSelectorOnHost")(
      function* (repository, account) {
        const host = yield* accountHost(account);
        const locator = parseGitHubRepositorySelector(repository, host);
        if (locator !== null && locator.host !== host) {
          return yield* fail(`That repository is not on ${host}, the host of the chosen account.`);
        }
      },
    ),
    cloneEnv: Effect.fn("GitHubCloneAccount.cloneEnv")(function* ({ cloneUrl, account }) {
      const host = yield* accountHost(account);
      if (!isAccountCloneUrl(cloneUrl, host)) return yield* httpsOnly(host);
      const credential = yield* credentials
        .forProjectAccount(host, account.login)
        .pipe(Effect.mapError((error) => fail(error.message)));
      const key = `credential.https://${host}.helper`;
      return {
        // The empty entries drop what is inherited for this host, so another account's helper or a
        // global Authorization header cannot answer first.
        gitConfig: [
          [`http.https://${host}/.extraHeader`, ""],
          [key, ""],
          [key, CREDENTIAL_HELPER],
          // The longest insteadOf prefix wins, so this keeps a global https→SSH rewrite from applying.
          [`url.${cloneUrl}.insteadOf`, cloneUrl],
        ] as const,
        env: {
          [TOKEN_ENV]: Redacted.value(credential.token),
          GIT_TRACE_REDACT: "1",
          GIT_TRACE_CURL: "",
          // A global `url.*.insteadOf` could otherwise turn the https URL into SSH and use a key.
          GIT_ALLOW_PROTOCOL: "https",
          // Git traces whenever this exists, even empty, so it must be removed from the child env.
          ...unsetCurlVerbose(hostEnvironment, hostPlatform),
          GIT_CONFIG_PARAMETERS: "",
        },
      };
    }),
  } satisfies SourceControlCloneAccountAccess;
});
