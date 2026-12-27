import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";

import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { SourceControlDrivers } from "./builtInDrivers.ts";
import { sourceControlDefinitions } from "./sourceControlDefinitions.ts";

/** What the forges of a thread's checkouts add to the environment of the agents working there. */
export class AgentSourceControlEnvironment extends Context.Service<
  AgentSourceControlEnvironment,
  {
    /**
     * `folders` are the thread's folders besides `cwd`, as a multi-repository project has. Null
     * when they could not be listed.
     */
    readonly forThread: (input: {
      readonly cwd: string;
      readonly folders: ReadonlyArray<string> | null;
    }) => Effect.Effect<Readonly<Record<string, Redacted.Redacted<string>>>>;
  }
>()("t3/sourceControl/AgentSourceControlEnvironment") {}

const IDENTITY_CONCURRENCY = 4;

/**
 * Asked about folders no host claims: a checkout keeps the GitHub account chosen for it without a
 * remote, behind an SSH alias, and when Git does not answer.
 */
const UNPLACED_KIND = SourceControlProviderKind.make("github");

/** Whose checkout a folder is, and on which host. An SSH alias hides the kind but not the key. */
const placeOf = (identity: RepositoryIdentity | null) => {
  if (identity === null) return { kind: null, host: null };
  const host = sourceControlDefinitions.changeRequestHost(identity, identity.provider) ?? null;
  const known =
    identity.provider === undefined || identity.provider === "unknown" ? null : identity.provider;
  const kind =
    known ??
    (host === null ? null : (sourceControlDefinitions.findByPublicHost(host)?.kind ?? null));
  return { kind, host: kind === null ? null : host };
};
const NONE: Readonly<Record<string, Redacted.Redacted<string>>> = {};
const none = AgentSourceControlEnvironment.of({
  forThread: Effect.fn("AgentSourceControlEnvironment.none")(function* () {
    return yield* Effect.succeed(NONE);
  }),
});

// Runtimes without source control, such as the CLI's, build the orchestration runtime too, so
// both services are optional here rather than requirements every such runtime must satisfy.
export const layer = Layer.effect(
  AgentSourceControlEnvironment,
  Effect.gen(function* () {
    const identities = yield* Effect.serviceOption(
      RepositoryIdentityResolver.RepositoryIdentityResolver,
    );
    const drivers = yield* Effect.serviceOption(SourceControlDrivers);
    if (Option.isNone(identities) || Option.isNone(drivers)) {
      return none;
    }
    return AgentSourceControlEnvironment.of({
      forThread: Effect.fn("AgentSourceControlEnvironment.forThread")(function* ({ cwd, folders }) {
        const found = yield* Effect.forEach(
          new Set([cwd, ...(folders ?? [])]),
          (folder) =>
            identities.value.resolve(folder).pipe(
              Effect.map((identity) => ({ cwd: folder, ...placeOf(identity), readable: true })),
              Effect.orElseSucceed(() => ({
                cwd: folder,
                kind: null,
                host: null,
                readable: false,
              })),
            ),
          { concurrency: IDENTITY_CONCURRENCY },
        );
        const environments = yield* Effect.forEach(
          new Set([UNPLACED_KIND, ...found.flatMap(({ kind }) => (kind === null ? [] : [kind]))]),
          Effect.fnUntraced(function* (kind) {
            const driver = yield* drivers.value.get(kind);
            if (driver?.agentEnvironment === undefined) return NONE;
            return yield* driver.agentEnvironment({
              cwd,
              complete: folders !== null,
              checkouts: found
                .filter((checkout) => (checkout.kind ?? UNPLACED_KIND) === kind)
                .map(({ cwd, host, readable }) => ({ cwd, host, readable })),
            });
          }),
        );
        return Object.assign({}, ...environments) as typeof NONE;
      }),
    });
  }),
);

/** For runtimes without source control, such as tests and the CLI. */
export const layerNone = Layer.succeed(AgentSourceControlEnvironment, none);
