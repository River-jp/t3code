import { describe, expect, it } from "@effect/vitest";
import { GitCommandError } from "@t3tools/contracts/git";
import type * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as ProjectGitHubAccount from "./ProjectGitHubAccount.ts";

type Git = SourceControlHost.SourceControlHost["Service"]["git"];

const gitFailure = () =>
  new GitCommandError({
    operation: "test",
    cwd: "/repo",
    command: "git",
    detail: "boom",
    exitCode: 128,
  });

function harness(options: {
  readonly probe: Effect.Effect<SourceControlHost.WorkTreeProbe, GitCommandError>;
  readonly value?: Effect.Effect<string | null, GitCommandError>;
}) {
  const probes = Ref.makeUnsafe(0);
  const reads = Ref.makeUnsafe(0);
  const git: Partial<Git> = {
    probeWorkTree: () => Ref.update(probes, (n) => n + 1).pipe(Effect.andThen(options.probe)),
    readLocalConfigValue: () =>
      Ref.update(reads, (n) => n + 1).pipe(Effect.andThen(options.value ?? Effect.succeed(null))),
  };
  return {
    probes,
    reads,
    layer: ProjectGitHubAccount.layer.pipe(Layer.provide(TestSourceControlHost.layer({ git }))),
  };
}

const repository = Effect.succeed({ _tag: "Repository", atRoot: true } as const);

describe("ProjectGitHubAccountResolver", () => {
  it.effect("fails with 'missing' when the path does not exist", () => {
    const { layer } = harness({ probe: Effect.succeed({ _tag: "Missing" }) });
    return Effect.gen(function* () {
      const resolver = yield* ProjectGitHubAccount.ProjectGitHubAccountResolver;
      const error = yield* resolver.resolve("/gone").pipe(Effect.flip);
      expect(error.reason).toBe("missing");
    }).pipe(Effect.provide(layer));
  });

  it.effect("returns null outside a work tree", () => {
    const { layer, reads } = harness({ probe: Effect.succeed({ _tag: "NotRepository" }) });
    return Effect.gen(function* () {
      const resolver = yield* ProjectGitHubAccount.ProjectGitHubAccountResolver;
      expect(yield* resolver.resolve("/plain")).toBeNull();
      expect(yield* Ref.get(reads)).toBe(0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with 'git-failed' when git cannot probe or read", () =>
    Effect.gen(function* () {
      for (const source of [
        harness({ probe: Effect.fail(gitFailure()) }),
        harness({ probe: repository, value: Effect.fail(gitFailure()) }),
      ]) {
        const error = yield* Effect.gen(function* () {
          const resolver = yield* ProjectGitHubAccount.ProjectGitHubAccountResolver;
          return yield* resolver.resolve("/repo").pipe(Effect.flip);
        }).pipe(Effect.provide(source.layer));
        expect(error.reason).toBe("git-failed");
      }
    }),
  );

  it.effect.each(["-bad", "_bad", "a b", "", "a".repeat(101)])(
    "fails with 'invalid-value' for %j",
    (value) => {
      const { layer } = harness({ probe: repository, value: Effect.succeed(value) });
      return Effect.gen(function* () {
        const resolver = yield* ProjectGitHubAccount.ProjectGitHubAccountResolver;
        const error = yield* resolver.resolve("/repo").pipe(Effect.flip);
        expect(error.reason).toBe("invalid-value");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect.each(["mona-cat_octo", "a_b", "a".repeat(100)])(
    "accepts the Enterprise Managed User login %j",
    (value) => {
      const { layer } = harness({ probe: repository, value: Effect.succeed(value) });
      return Effect.gen(function* () {
        const resolver = yield* ProjectGitHubAccount.ProjectGitHubAccountResolver;
        expect(yield* resolver.resolve("/repo")).toBe(value);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("returns a valid login and null for an unset key", () =>
    Effect.gen(function* () {
      const valid = harness({ probe: repository, value: Effect.succeed("octo-cat1") });
      const unset = harness({ probe: repository });
      const read = (source: typeof valid) =>
        Effect.gen(function* () {
          const resolver = yield* ProjectGitHubAccount.ProjectGitHubAccountResolver;
          return yield* resolver.resolve("/repo");
        }).pipe(Effect.provide(source.layer));
      expect(yield* read(valid)).toBe("octo-cat1");
      expect(yield* read(unset)).toBeNull();
    }),
  );

  it.effect("caches a success for the TTL and reads again after invalidateAll", () => {
    const { layer, reads } = harness({ probe: repository, value: Effect.succeed("octocat") });
    return Effect.gen(function* () {
      const resolver = yield* ProjectGitHubAccount.ProjectGitHubAccountResolver;
      yield* resolver.resolve("/repo");
      yield* resolver.resolve("/repo");
      expect(yield* Ref.get(reads)).toBe(1);

      yield* resolver.invalidateAll;
      yield* resolver.resolve("/repo");
      expect(yield* Ref.get(reads)).toBe(2);

      yield* TestClock.adjust("31 seconds");
      yield* resolver.resolve("/repo");
      expect(yield* Ref.get(reads)).toBe(3);
    }).pipe(Effect.provide(layer));
  });

  it.effect("does not cache a failure", () => {
    const { layer, probes } = harness({ probe: Effect.fail(gitFailure()) });
    return Effect.gen(function* () {
      const resolver = yield* ProjectGitHubAccount.ProjectGitHubAccountResolver;
      yield* Effect.flip(resolver.resolve("/repo"));
      yield* Effect.flip(resolver.resolve("/repo"));
      expect(yield* Ref.get(probes)).toBe(2);
    }).pipe(Effect.provide(layer));
  });
});

describe("withProjectGitHubAccount", () => {
  const read = Effect.service(ProjectGitHubAccount.ProjectGitHubAccount);

  it.effect("resolves the account for the cwd while it runs", () => {
    const { layer } = harness({ probe: repository, value: Effect.succeed("octocat") });
    return Effect.gen(function* () {
      const inside = yield* read.pipe(ProjectGitHubAccount.withProjectGitHubAccount("/repo"));
      expect(inside).toEqual({ _tag: "Resolved", account: "octocat" });
    }).pipe(Effect.provide(layer));
  });

  it.effect("keeps an account an outer scope already resolved", () => {
    const { layer, probes, reads } = harness({
      probe: repository,
      value: Effect.succeed("other"),
    });
    return Effect.gen(function* () {
      const inside = yield* read.pipe(
        ProjectGitHubAccount.withProjectGitHubAccount("/repo"),
        Effect.provideService(ProjectGitHubAccount.ProjectGitHubAccount, {
          _tag: "Resolved",
          account: "x",
        }),
      );
      expect(inside).toEqual({ _tag: "Resolved", account: "x" });
      expect(yield* Ref.get(probes)).toBe(0);
      expect(yield* Ref.get(reads)).toBe(0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails closed when the account cannot be read", () => {
    const { layer } = harness({ probe: Effect.succeed({ _tag: "Missing" }) });
    return Effect.gen(function* () {
      const error = yield* Effect.void.pipe(
        ProjectGitHubAccount.withProjectGitHubAccount("/gone"),
        Effect.flip,
      );
      expect(error.reason).toBe("missing");
    }).pipe(Effect.provide(layer));
  });

  it.effect("withHostLevelGitHubAccount resets to the host-level account", () =>
    Effect.gen(function* () {
      const inside = yield* read.pipe(
        ProjectGitHubAccount.withHostLevelGitHubAccount,
        Effect.provideService(ProjectGitHubAccount.ProjectGitHubAccount, {
          _tag: "Resolved",
          account: "x",
        }),
      );
      expect(inside).toEqual({ _tag: "Resolved", account: null });
      expect(ProjectGitHubAccount.effectiveAccount({ _tag: "Unset" })).toBeNull();
    }),
  );
});
