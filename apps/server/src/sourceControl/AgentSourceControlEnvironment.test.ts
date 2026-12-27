import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { SourceControlAgentWorkspace } from "@t3tools/source-control-core/server/driver";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as AgentSourceControlEnvironment from "./AgentSourceControlEnvironment.ts";
import { SourceControlDrivers } from "./builtInDrivers.ts";

const answer = (stdout: string, code = 0) => ({
  stdout,
  stderr: "",
  code: ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

/** Stands in for `HostName` lines in ~/.ssh/config. An alias missing here makes `ssh -G` fail. */
const SSH_HOST_NAMES: Readonly<Record<string, string>> = {
  "work.gh": "github.com",
  work: "github.com",
  "github.com-work": "ssh.github.com",
  forge: "gitlab.com",
};

/** Real repositories and identities; only ssh and a folder whose Git never answers are stand-ins. */
const askedAbout = (remotes: Readonly<Record<string, string | null>>, listed = true) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const runner = yield* ProcessRunner.ProcessRunner;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agent-forge-test-" });
    for (const [name, remote] of Object.entries(remotes)) {
      const folder = path.join(root, name);
      yield* fileSystem.makeDirectory(folder);
      yield* runner.run({ command: "git", args: ["-C", folder, "init"] });
      if (remote !== null) {
        yield* runner.run({
          command: "git",
          args: ["-C", folder, "remote", "add", "origin", remote],
        });
      }
    }
    const identities = yield* RepositoryIdentityResolver.make().pipe(
      Effect.provideService(ProcessRunner.ProcessRunner, {
        run: (input) => {
          if (input.command === "ssh") {
            const hostName = SSH_HOST_NAMES[(input.args.at(-1) ?? "").replace(/^.*@/, "")];
            return Effect.succeed(
              hostName === undefined ? answer("", 255) : answer(`hostname ${hostName}\n`),
            );
          }
          return input.args.some((arg) => arg.endsWith("stuck"))
            ? Effect.succeed({ ...answer("", 1), timedOut: true })
            : runner.run(input);
        },
      }),
    );
    const asked: Array<SourceControlAgentWorkspace> = [];
    const environment = yield* Effect.flatMap(
      AgentSourceControlEnvironment.AgentSourceControlEnvironment,
      (environments) =>
        environments.forThread({
          cwd: root,
          folders: listed ? Object.keys(remotes).map((name) => path.join(root, name)) : null,
        }),
    ).pipe(
      Effect.provide(
        AgentSourceControlEnvironment.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, identities),
              Layer.succeed(SourceControlDrivers, {
                kinds: [],
                loaded: () => [],
                get: (kind) =>
                  Effect.succeed(
                    kind === "github"
                      ? ({
                          agentEnvironment: (workspace: SourceControlAgentWorkspace) =>
                            Effect.sync(() => {
                              asked.push(workspace);
                              return { GH_TOKEN: Redacted.make("token") };
                            }),
                        } as never)
                      : null,
                  ),
              }),
            ),
          ),
        ),
      ),
    );
    expect(Redacted.value(environment.GH_TOKEN!)).toBe("token");
    expect(asked).toHaveLength(1);
    expect(asked[0]!.cwd).toBe(root);
    return {
      complete: asked[0]!.complete,
      checkouts: Object.fromEntries(
        asked[0]!.checkouts.map(({ cwd, host, readable }) => [
          path.relative(root, cwd) || ".",
          readable ? host : "unreadable",
        ]),
      ),
    };
  });

const layer = ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer));

it.layer(layer)("AgentSourceControlEnvironment", (it) => {
  it.effect("asks GitHub about its checkouts by the host an SSH alias leads to", () =>
    Effect.gen(function* () {
      expect(
        yield* askedAbout({
          web: "https://github.com/acme/web.git",
          dotted: "git@work.gh:acme/web.git",
          plain: "git@work:acme/web.git",
          port443: "git@github.com-work:acme/web.git",
          noSsh: "git@github.com-other:acme/web.git",
          enterprise: "https://github.example.test/acme/api.git",
          gitlab: "https://gitlab.com/acme/lib.git",
          gitlabAlias: "git@forge:acme/lib.git",
        }),
      ).toEqual({
        complete: true,
        checkouts: {
          // The thread's own folder is no repository.
          ".": null,
          web: "github.com",
          dotted: "github.com",
          plain: "github.com",
          // The GitHub driver knows these aliases by their name.
          port443: "github.com-work",
          noSsh: "github.com-other",
          enterprise: "github.example.test",
        },
      });
    }),
  );

  it.effect("tells a checkout nothing names from one Git did not answer for", () =>
    Effect.gen(function* () {
      expect(
        yield* askedAbout({
          noRemote: null,
          unknownAlias: "git@elsewhere:acme/web.git",
          stuck: "https://github.com/acme/web.git",
        }),
      ).toEqual({
        complete: true,
        checkouts: { ".": null, noRemote: null, unknownAlias: null, stuck: "unreadable" },
      });
      expect(yield* askedAbout({}, false)).toEqual({ complete: false, checkouts: { ".": null } });
    }),
  );
});
