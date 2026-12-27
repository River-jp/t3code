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
    /** `folders` are the thread's checkouts besides `cwd`, as a multi-repository project has. */
    readonly forThread: (input: {
      readonly cwd: string;
      readonly folders: ReadonlyArray<string>;
    }) => Effect.Effect<Readonly<Record<string, Redacted.Redacted<string>>>>;
  }
>()("t3/sourceControl/AgentSourceControlEnvironment") {}

const IDENTITY_CONCURRENCY = 4;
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
        // A checkout whose repository cannot be read gets nothing from its forge.
        const found = yield* Effect.forEach(
          new Set([cwd, ...folders]),
          (folder) =>
            identities.value.resolve(folder).pipe(
              Effect.orElseSucceed(() => null),
              Effect.map((identity) =>
                identity?.provider === undefined
                  ? []
                  : [
                      {
                        provider: identity.provider,
                        cwd: folder,
                        host: sourceControlDefinitions.changeRequestHost(
                          identity,
                          identity.provider,
                        ),
                      },
                    ],
              ),
            ),
          { concurrency: IDENTITY_CONCURRENCY },
        );
        const checkouts = found.flat();
        const environments = yield* Effect.forEach(
          new Set(checkouts.map((checkout) => checkout.provider)),
          Effect.fnUntraced(function* (provider) {
            const driver = yield* drivers.value.get(provider);
            if (driver?.agentEnvironment === undefined) return NONE;
            return yield* driver.agentEnvironment({
              cwd,
              checkouts: checkouts
                .filter((checkout) => checkout.provider === provider)
                .map((checkout) => ({ cwd: checkout.cwd, host: checkout.host })),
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
