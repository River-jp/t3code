import {
  ProjectGitHubAccountError,
  type ProjectGitHubAccountInput,
  type ProjectGitHubAccountResult,
  type ProjectGitHubAccountSetInput,
  type ProjectId,
} from "@t3tools/contracts";
import {
  defaultGitHubHost,
  GH_PROCESS_CONCURRENCY,
} from "@t3tools/source-control-github/server/GitHubCredentials";
import { parseGitHubAuthStatus } from "@t3tools/source-control-github/server/gitHubAuthStatus";
import {
  GITHUB_LOGIN_PATTERN,
  PROJECT_GITHUB_ACCOUNT_CONFIG_KEY,
  ProjectGitHubAccountResolver,
} from "@t3tools/source-control-github/server/ProjectGitHubAccount";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as IssueService from "../issue/IssueService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as SourceControlBuiltInDrivers from "./builtInDrivers.ts";
import { sourceControlDefinitions } from "./sourceControlDefinitions.ts";

const GITHUB_KIND = "github";
const NO_CHOICE: ProjectGitHubAccountResult = {
  host: null,
  hasRemote: true,
  account: null,
  accountSignedIn: true,
  candidates: [],
};

/** Which GitHub account a project's checkout reads and writes as, kept in its local git config. */
export class ProjectGitHubAccountService extends Context.Service<
  ProjectGitHubAccountService,
  {
    readonly get: (
      input: ProjectGitHubAccountInput,
    ) => Effect.Effect<ProjectGitHubAccountResult, ProjectGitHubAccountError>;
    readonly set: (
      input: ProjectGitHubAccountSetInput,
    ) => Effect.Effect<ProjectGitHubAccountResult, ProjectGitHubAccountError>;
  }
>()("t3/sourceControl/ProjectGitHubAccountService") {}

const make = Effect.gen(function* () {
  const projects = yield* ProjectService.ProjectService;
  const repositoryIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const sourceControlHost = yield* SourceControlHost.SourceControlHost;
  const accounts = yield* ProjectGitHubAccountResolver;
  const drivers = yield* SourceControlBuiltInDrivers.SourceControlDrivers;
  const pullRequests = yield* PullRequestService.PullRequestService;
  const issues = yield* IssueService.IssueService;
  const environment = yield* HostProcess.Environment;
  const { git } = sourceControlHost;

  const fail =
    (operation: "get" | "set", reason: ProjectGitHubAccountError["reason"], detail: string) =>
    (cause?: unknown) =>
      new ProjectGitHubAccountError({ operation, reason, detail, cause });

  const readCandidates = (cwd: string, host: string) =>
    sourceControlHost.process
      .run({
        operation: "ProjectGitHubAccount.candidates",
        command: "gh",
        args: ["auth", "status", "--json", "hosts"],
        cwd,
        env: { GH_PROMPT_DISABLED: "1" },
        allowNonZeroExit: true,
        timeoutMs: 10_000,
        concurrency: GH_PROCESS_CONCURRENCY,
      })
      .pipe(
        Effect.map((output) =>
          parseGitHubAuthStatus(output.stdout)
            .accounts.filter(
              (account) =>
                account.authenticated &&
                account.environmentVariable === null &&
                account.host === host,
            )
            .map(({ account, active }) => ({ account, active })),
        ),
        // Without gh there is no account to pick, which reads the same as one login.
        Effect.orElseSucceed(() => []),
      );

  const inspect = Effect.fn("ProjectGitHubAccount.inspect")(function* (
    operation: "get" | "set",
    projectId: ProjectId,
  ) {
    const shell = yield* projects.getShell(projectId).pipe(
      Effect.mapError(fail(operation, "failed", "The project could not be read.")),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(fail(operation, "project-not-found", "The project does not exist.")()),
          onSome: Effect.succeed,
        }),
      ),
    );
    const cwd = shell.workspaceRoot;
    const noChoice = { cwd, host: null, canonicalKey: undefined, hasRemote: true } as const;
    if (yield* folders.isScratchProject(projectId)) return noChoice;
    const probe = yield* git
      .probeWorkTree(cwd)
      .pipe(
        Effect.mapError(
          fail(operation, "unreadable", "The project's folder could not be checked."),
        ),
      );
    if (probe._tag !== "Repository" || !probe.atRoot) return noChoice;
    // A repository with no remote yet still lets the account be chosen, on the host a first publish uses.
    const remoteCount = yield* git.remotes(cwd).pipe(
      Effect.flatten,
      Effect.map((listed) => listed.remotes.length),
      Effect.option,
    );
    if (Option.isNone(remoteCount)) return noChoice;
    if (remoteCount.value === 0) {
      return {
        cwd,
        host: defaultGitHubHost(environment),
        canonicalKey: undefined,
        hasRemote: false,
      } as const;
    }
    const identity =
      shell.repositoryIdentity ??
      (yield* repositoryIdentities.resolve(cwd).pipe(Effect.orElseSucceed(() => null)));
    if (identity == null || identity.provider !== GITHUB_KIND) return noChoice;
    const host = sourceControlDefinitions.changeRequestHost(identity, identity.provider);
    return { cwd, host, canonicalKey: identity.canonicalKey, hasRemote: true } as const;
  });

  const read = Effect.fn("ProjectGitHubAccount.read")(function* (
    operation: "get" | "set",
    projectId: ProjectId,
  ) {
    const found = yield* inspect(operation, projectId);
    if (found.host === null) return { result: NO_CHOICE, found };
    // The raw value, so a malformed one still shows and can be replaced or cleared.
    const saved = yield* git
      .readLocalConfigValue(found.cwd, PROJECT_GITHUB_ACCOUNT_CONFIG_KEY)
      .pipe(
        Effect.mapError(
          fail(operation, "unreadable", "The project's saved GitHub account could not be read."),
        ),
      );
    const candidates = yield* readCandidates(found.cwd, found.host);
    const account = saved === null || saved === "" ? null : saved;
    return {
      result: {
        host: found.host,
        hasRemote: found.hasRemote,
        account,
        accountSignedIn:
          account === null ||
          (GITHUB_LOGIN_PATTERN.test(account) &&
            candidates.some((candidate) => candidate.account === account)),
        candidates,
      } satisfies ProjectGitHubAccountResult,
      found,
    };
  });

  const get: ProjectGitHubAccountService["Service"]["get"] = Effect.fn("ProjectGitHubAccount.get")(
    function* (input) {
      return (yield* read("get", input.projectId)).result;
    },
  );

  const invalidateAfterChange = Effect.fn("ProjectGitHubAccount.invalidate")(function* (
    projectId: ProjectId,
    host: string,
    canonicalKey: string | undefined,
  ) {
    yield* accounts.invalidateAll;
    for (const { driver, instance } of drivers) {
      if (driver.kind === GITHUB_KIND) yield* instance.invalidateCredentials?.(host) ?? Effect.void;
    }
    yield* pullRequests.invalidate({}, { notifyReaders: true });
    yield* issues.invalidate;
    // Every checkout of the repository reads the same pull requests, whichever account each follows.
    const sharing =
      canonicalKey === undefined
        ? []
        : yield* projects.listShells().pipe(
            Effect.map((shells) =>
              shells
                .filter((shell) => shell.repositoryIdentity?.canonicalKey === canonicalKey)
                .map((shell) => shell.id),
            ),
            Effect.orElseSucceed(() => []),
          );
    yield* Effect.forEach(
      new Set([projectId, ...sharing]),
      (id) => pullRequests.refreshAfterTurn(id),
      {
        discard: true,
      },
    );
  });

  const set: ProjectGitHubAccountService["Service"]["set"] = Effect.fn("ProjectGitHubAccount.set")(
    function* (input) {
      if (input.account !== null && !GITHUB_LOGIN_PATTERN.test(input.account)) {
        return yield* fail("set", "invalid-value", "That is not a GitHub login.")();
      }
      const { result, found } = yield* read("set", input.projectId);
      if (found.host === null) {
        return yield* fail(
          "set",
          "no-account-choice",
          "This project has no GitHub account to choose.",
        )();
      }
      const { host, canonicalKey } = found;
      if (
        input.account !== null &&
        !result.candidates.some((candidate) => candidate.account === input.account)
      ) {
        return yield* fail(
          "set",
          "not-a-candidate",
          "That account is not signed in to GitHub on this server.",
        )();
      }
      yield* (
        input.account === null
          ? git.unsetLocalConfigValue({ cwd: found.cwd, key: PROJECT_GITHUB_ACCOUNT_CONFIG_KEY })
          : git.writeLocalConfigValue({
              cwd: found.cwd,
              key: PROJECT_GITHUB_ACCOUNT_CONFIG_KEY,
              value: input.account,
            })
      ).pipe(
        Effect.mapError(fail("set", "failed", "The project's GitHub account could not be saved.")),
      );
      yield* invalidateAfterChange(input.projectId, host, canonicalKey);
      return (yield* read("set", input.projectId)).result;
    },
  );

  return ProjectGitHubAccountService.of({ get, set });
});

export const layer = Layer.effect(ProjectGitHubAccountService, make);
