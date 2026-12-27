import { assert, it } from "@effect/vitest";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { VcsProcessSpawnError } from "@t3tools/contracts/vcs";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import { ProjectGitHubAccountResolver } from "@t3tools/source-control-github/server/ProjectGitHubAccount";
import { fakeSourceControlDriverInstance } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as IssueService from "../issue/IssueService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as SourceControlBuiltInDrivers from "./builtInDrivers.ts";
import * as ProjectGitHubAccountService from "./ProjectGitHubAccountService.ts";

function project(id: string, root: string, provider = "github"): OrchestrationProjectShell {
  return {
    id: id as ProjectId,
    title: id,
    workspaceRoot: root,
    repositoryIdentity: {
      canonicalKey: "github.com/acme/web",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://github.com/acme/web.git",
      },
      provider: SourceControlProviderKind.make(provider),
      displayName: "acme/web",
    },
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-07-01T00:00:00Z",
    updatedAt: "2026-07-01T00:00:00Z",
  };
}

const authStatus = JSON.stringify({
  hosts: {
    "github.com": [
      {
        state: "success",
        active: true,
        host: "github.com",
        login: "octocat",
        tokenSource: "keyring",
      },
      {
        state: "success",
        active: false,
        host: "github.com",
        login: "hubot",
        tokenSource: "keyring",
      },
      {
        state: "success",
        active: false,
        host: "github.com",
        login: "envuser",
        tokenSource: "GH_TOKEN",
      },
      { state: "error", active: false, host: "github.com", login: "stale", tokenSource: "keyring" },
    ],
    "ghe.example.test": [
      {
        state: "success",
        active: true,
        host: "ghe.example.test",
        login: "corp",
        tokenSource: "keyring",
      },
    ],
  },
});

function harness(options: {
  readonly projects?: ReadonlyArray<OrchestrationProjectShell>;
  readonly saved?: string | null;
  readonly probe?: SourceControlHost.WorkTreeProbe;
  readonly scratch?: boolean;
  readonly identity?: OrchestrationProjectShell["repositoryIdentity"];
  readonly authStatus?: string;
  readonly remotes?: ReadonlyArray<string> | "fails";
}) {
  const projects = options.projects ?? [project("p1", "/w/p1")];
  const events: Array<string> = [];
  let saved = options.saved ?? null;
  const host = TestSourceControlHost.layer({
    git: {
      probeWorkTree: () =>
        Effect.succeed(options.probe ?? ({ _tag: "Repository", atRoot: true } as const)),
      remotes: () =>
        options.remotes === "fails"
          ? Effect.fail(
              new VcsProcessSpawnError({
                operation: "listRemotes",
                command: "git",
                cwd: "/w/p1",
                cause: "git is not available",
              }),
            )
          : Effect.succeed(
              Effect.succeed({
                remotes: (options.remotes ?? ["origin"]).map((name, index) => ({
                  name,
                  url: `https://github.com/acme/${name}.git`,
                  pushUrl: Option.none(),
                  isPrimary: index === 0,
                })),
                freshness: {
                  source: "live-local" as const,
                  observedAt: DateTime.makeUnsafe(0),
                  expiresAt: Option.none(),
                },
              }),
            ),
      readLocalConfigValue: () => Effect.sync(() => saved),
      writeLocalConfigValue: (input) =>
        Effect.sync(() => {
          saved = input.value;
          events.push(`write ${input.value}`);
        }),
      unsetLocalConfigValue: () =>
        Effect.sync(() => {
          saved = null;
          events.push("unset");
        }),
    },
    process: {
      run: (input) =>
        Effect.sync(() => {
          events.push(`run ${input.command} ${input.args.join(" ")}`);
          return TestSourceControlHost.processOutput(options.authStatus ?? authStatus);
        }),
    },
  });
  const layer = ProjectGitHubAccountService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        host,
        Layer.mock(ProjectService.ProjectService)({
          getShell: (projectId) =>
            Effect.succeed(Option.fromNullishOr(projects.find((entry) => entry.id === projectId))),
          listShells: () => Effect.succeed(projects),
        }),
        Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
          resolve: () => Effect.succeed(options.identity ?? null),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          isScratchProject: () => Effect.succeed(options.scratch === true),
          namedProjectsRoot: "/w",
        }),
        Layer.succeed(
          ProjectGitHubAccountResolver,
          ProjectGitHubAccountResolver.of({
            resolve: Effect.fn("resolve")(() => Effect.succeed(saved)),
            invalidateAll: Effect.sync(() => {
              events.push("resolver.invalidateAll");
            }),
          }),
        ),
        Layer.succeed(
          SourceControlBuiltInDrivers.SourceControlDrivers,
          SourceControlBuiltInDrivers.fromInstances([
            {
              ...fakeSourceControlDriverInstance("github"),
              invalidateCredentials: (invalidated) =>
                Effect.sync(() => {
                  events.push(`credentials.invalidate ${invalidated}`);
                }),
            },
          ]),
        ),
        Layer.mock(PullRequestService.PullRequestService)({
          pollsChecks: () => false,
          invalidate: (input, invalidateOptions) =>
            Effect.sync(() => {
              events.push(
                `pullRequests.invalidate ${JSON.stringify(input)} notify=${invalidateOptions?.notifyReaders === true}`,
              );
            }),
          refreshAfterTurn: (projectId) =>
            Effect.sync(() => {
              events.push(`pullRequests.refresh ${projectId}`);
            }),
        }),
        Layer.mock(IssueService.IssueService)({
          invalidate: Effect.sync(() => {
            events.push("issues.invalidate");
          }),
        }),
      ),
    ),
  );
  return { layer, events, saved: () => saved };
}

const call = <A, E>(
  layer: Layer.Layer<ProjectGitHubAccountService.ProjectGitHubAccountService>,
  use: (
    service: ProjectGitHubAccountService.ProjectGitHubAccountService["Service"],
  ) => Effect.Effect<A, E>,
) =>
  ProjectGitHubAccountService.ProjectGitHubAccountService.pipe(
    Effect.flatMap(use),
    Effect.provide(layer),
  );

const p1 = "p1" as ProjectId;

it.effect("offers only the signed-in logins that gh itself holds for the project's host", () => {
  const { layer, events } = harness({ saved: "hubot" });
  return call(layer, (service) => service.get({ projectId: p1 })).pipe(
    Effect.map((result) => {
      assert.deepStrictEqual(result, {
        host: "github.com",
        hasRemote: true,
        account: "hubot",
        accountSignedIn: true,
        candidates: [
          { account: "octocat", active: true },
          { account: "hubot", active: false },
        ],
      });
      assert.deepStrictEqual(events, ["run gh auth status --json hosts"]);
    }),
  );
});

it.effect("shows a saved account gh no longer holds as signed out", () => {
  const { layer } = harness({ saved: "gone" });
  return call(layer, (service) => service.get({ projectId: p1 })).pipe(
    Effect.map((result) => {
      assert.strictEqual(result.account, "gone");
      assert.isFalse(result.accountSignedIn);
    }),
  );
});

it.effect("still shows a malformed saved value so it can be replaced", () => {
  const { layer } = harness({ saved: "not a login" });
  return call(layer, (service) => service.get({ projectId: p1 })).pipe(
    Effect.map((result) => {
      assert.strictEqual(result.account, "not a login");
      assert.isFalse(result.accountSignedIn);
    }),
  );
});

it.effect.each([
  {
    name: "a folder that is not the repository's root",
    options: { probe: { _tag: "Repository", atRoot: false } as const },
  },
  {
    name: "a folder that is not a work tree",
    options: { probe: { _tag: "NotRepository" } as const },
  },
  { name: "a scratch project", options: { scratch: true } },
  {
    name: "a repository on another forge",
    options: { projects: [project("p1", "/w/p1", "gitlab")] },
  },
])("offers no choice for $name", ({ options }) => {
  const { layer, events } = harness(options);
  return call(layer, (service) => service.get({ projectId: p1 })).pipe(
    Effect.map((result) => {
      assert.deepStrictEqual(result, {
        host: null,
        hasRemote: true,
        account: null,
        accountSignedIn: true,
        candidates: [],
      });
      assert.deepStrictEqual(events, []);
    }),
  );
});

it.effect("offers the default host for a repository that has no remote yet", () => {
  const { layer } = harness({
    remotes: [],
    projects: [{ ...project("p1", "/w/p1"), repositoryIdentity: null }],
  });
  return call(layer, (service) => service.get({ projectId: p1 })).pipe(
    Effect.map((result) => {
      assert.deepStrictEqual(result, {
        host: "github.com",
        hasRemote: false,
        account: null,
        accountSignedIn: true,
        candidates: [
          { account: "octocat", active: true },
          { account: "hubot", active: false },
        ],
      });
    }),
  );
});

it.effect("offers GH_HOST as the host of a repository that has no remote yet", () => {
  const { layer } = harness({ remotes: [] });
  return call(layer, (service) => service.get({ projectId: p1 })).pipe(
    Effect.provideService(HostProcess.Environment, { GH_HOST: " GHE.Example.Test " }),
    Effect.map((result) => assert.strictEqual(result.host, "ghe.example.test")),
  );
});

it.effect("offers no choice when the remotes cannot be listed", () => {
  const { layer } = harness({ remotes: "fails" });
  return call(layer, (service) => service.get({ projectId: p1 })).pipe(
    Effect.map((result) => {
      assert.isNull(result.host);
      assert.deepStrictEqual(result.candidates, []);
    }),
  );
});

it.effect("offers no choice when a remote exists but its identity cannot be resolved", () => {
  const { layer } = harness({
    projects: [{ ...project("p1", "/w/p1"), repositoryIdentity: null }],
    identity: null,
  });
  return call(layer, (service) => service.get({ projectId: p1 })).pipe(
    Effect.map((result) => assert.isNull(result.host)),
  );
});

it.effect("saves an account for a repository that has no remote yet", () => {
  const { layer, events, saved } = harness({
    remotes: [],
    projects: [{ ...project("p1", "/w/p1"), repositoryIdentity: null }, project("p2", "/w/p2")],
  });
  return call(layer, (service) => service.set({ projectId: p1, account: "hubot" })).pipe(
    Effect.map((result) => {
      assert.strictEqual(saved(), "hubot");
      assert.strictEqual(result.account, "hubot");
      assert.isFalse(result.hasRemote);
      assert.deepStrictEqual(
        events.filter((event) => !event.startsWith("run ")),
        [
          "write hubot",
          "resolver.invalidateAll",
          "credentials.invalidate github.com",
          "pullRequests.invalidate {} notify=true",
          "issues.invalidate",
          "pullRequests.refresh p1",
        ],
      );
    }),
  );
});

it.effect("fails for a project that does not exist", () => {
  const { layer } = harness({});
  return call(layer, (service) => service.get({ projectId: "missing" as ProjectId })).pipe(
    Effect.flip,
    Effect.map((error) => assert.strictEqual(error.reason, "project-not-found")),
  );
});

it.effect.each([
  { account: "not a login", reason: "invalid-value" },
  { account: "stale", reason: "not-a-candidate" },
  { account: "envuser", reason: "not-a-candidate" },
  { account: "stranger", reason: "not-a-candidate" },
])("refuses $account: $reason", ({ account, reason }) => {
  const { layer, events, saved } = harness({});
  return call(layer, (service) => service.set({ projectId: p1, account })).pipe(
    Effect.flip,
    Effect.map((error) => {
      assert.strictEqual(error.reason, reason);
      assert.isNull(saved());
      assert.isFalse(events.some((event) => event.startsWith("write")));
    }),
  );
});

it.effect("saves an Enterprise Managed User login", () => {
  const login = "mona-cat_octo";
  const authStatusWithEmu = JSON.stringify({
    hosts: {
      "github.com": [
        {
          state: "success",
          active: true,
          host: "github.com",
          login,
          tokenSource: "keyring",
        },
      ],
    },
  });
  const { layer, saved } = harness({ authStatus: authStatusWithEmu });
  return call(layer, (service) => service.set({ projectId: p1, account: login })).pipe(
    Effect.map((result) => {
      assert.strictEqual(saved(), login);
      assert.strictEqual(result.account, login);
      assert.isTrue(result.accountSignedIn);
    }),
  );
});

it.effect.each(["-bad", "_bad", ""])("refuses the login %j", (account) => {
  const { layer, saved } = harness({});
  return call(layer, (service) => service.set({ projectId: p1, account })).pipe(
    Effect.flip,
    Effect.map((error) => {
      assert.strictEqual(error.reason, "invalid-value");
      assert.isNull(saved());
    }),
  );
});

it.effect("refuses to choose where the project offers no account", () => {
  const { layer } = harness({ probe: { _tag: "NotRepository" } });
  return call(layer, (service) => service.set({ projectId: p1, account: "octocat" })).pipe(
    Effect.flip,
    Effect.map((error) => assert.strictEqual(error.reason, "no-account-choice")),
  );
});

it.effect("saves a candidate and drops every cache that read as the old account", () => {
  const { layer, events, saved } = harness({
    projects: [
      project("p1", "/w/p1"),
      { ...project("p2", "/w/p2") },
      { ...project("other", "/w/other"), repositoryIdentity: null },
    ],
  });
  return call(layer, (service) => service.set({ projectId: p1, account: "hubot" })).pipe(
    Effect.map((result) => {
      assert.strictEqual(saved(), "hubot");
      assert.strictEqual(result.account, "hubot");
      assert.isTrue(result.accountSignedIn);
      assert.deepStrictEqual(
        events.filter((event) => !event.startsWith("run ")),
        [
          "write hubot",
          "resolver.invalidateAll",
          "credentials.invalidate github.com",
          "pullRequests.invalidate {} notify=true",
          "issues.invalidate",
          "pullRequests.refresh p1",
          "pullRequests.refresh p2",
        ],
      );
    }),
  );
});

it.effect("clears the saved account with null, even when none was saved", () => {
  const { layer, events, saved } = harness({ saved: "hubot" });
  return call(layer, (service) =>
    Effect.gen(function* () {
      yield* service.set({ projectId: p1, account: null });
      assert.isNull(saved());
      yield* service.set({ projectId: p1, account: null });
      assert.strictEqual(events.filter((event) => event === "unset").length, 2);
    }),
  );
});
