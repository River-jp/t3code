import { expect, it } from "@effect/vitest";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import type { SourceControlAgentWorkspace } from "@t3tools/source-control-core/server/driver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as AgentSourceControlEnvironment from "./AgentSourceControlEnvironment.ts";
import { SourceControlDrivers } from "./builtInDrivers.ts";

const identity = (provider: string, canonicalKey: string): RepositoryIdentity => ({
  canonicalKey,
  provider: SourceControlProviderKind.make(provider),
  locator: { source: "git-remote", remoteName: "origin", remoteUrl: "git@work:acme/web.git" },
});

it.effect(
  "asks each host about all of a thread's checkouts, by the host they are keyed under",
  () => {
    const identities: Record<string, RepositoryIdentity> = {
      "/ws/web": identity("github", "github.com/acme/web"),
      "/ws/api": identity("github", "ghe.example.test/acme/api"),
      "/ws/lib": identity("gitlab", "gitlab.com/acme/lib"),
    };
    const asked: Array<SourceControlAgentWorkspace> = [];
    return Effect.gen(function* () {
      const environments = yield* AgentSourceControlEnvironment.AgentSourceControlEnvironment;
      const environment = yield* environments.forThread({
        cwd: "/ws",
        folders: ["/ws/web", "/ws/api", "/ws/lib", "/ws/notes"],
      });
      expect(asked).toEqual([
        {
          cwd: "/ws",
          checkouts: [
            { cwd: "/ws/web", host: "github.com" },
            { cwd: "/ws/api", host: "ghe.example.test" },
          ],
        },
      ]);
      expect(Redacted.value(environment.GH_TOKEN!)).toBe("token");
      expect(yield* environments.forThread({ cwd: "/ws", folders: [] })).toEqual({});
    }).pipe(
      Effect.provide(
        AgentSourceControlEnvironment.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
                resolve: (cwd) => Effect.succeed(identities[cwd] ?? null),
              }),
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
  },
);
