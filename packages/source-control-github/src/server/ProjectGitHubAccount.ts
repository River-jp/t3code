import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const PROJECT_GITHUB_ACCOUNT_CONFIG_KEY = "t3code.githubAccount";
// Enterprise Managed User logins are `<handle>_<shortcode>`, so `_` is allowed after the first character.
export const GITHUB_LOGIN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;

const RESOLVED_TTL = Duration.seconds(30);

export type ProjectGitHubAccountState =
  | { readonly _tag: "Unset" }
  | { readonly _tag: "Resolved"; readonly account: string | null };

export const ProjectGitHubAccount = Context.Reference<ProjectGitHubAccountState>(
  "@t3tools/source-control-github/server/ProjectGitHubAccount",
  { defaultValue: () => ({ _tag: "Unset" }) },
);

export function effectiveAccount(state: ProjectGitHubAccountState): string | null {
  return state._tag === "Resolved" ? state.account : null;
}

export class ProjectGitHubAccountUnreadableError extends Schema.TaggedError<ProjectGitHubAccountUnreadableError>()(
  "ProjectGitHubAccountUnreadableError",
  {
    cwd: Schema.String,
    reason: Schema.Literals(["missing", "git-failed", "invalid-value"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "missing":
        return `The GitHub account for ${this.cwd} cannot be read because the folder is missing.`;
      case "invalid-value":
        return `The GitHub account saved for ${this.cwd} is not a valid login. Pick one again in Settings → Projects.`;
      case "git-failed":
        return `The GitHub account for ${this.cwd} could not be read from its git config.`;
    }
  }
}

export const isProjectGitHubAccountUnreadableError = Schema.is(ProjectGitHubAccountUnreadableError);

export class ProjectGitHubAccountResolver extends Context.Service<
  ProjectGitHubAccountResolver,
  {
    readonly resolve: (
      cwd: string,
    ) => Effect.Effect<string | null, ProjectGitHubAccountUnreadableError>;
    readonly invalidateAll: Effect.Effect<void>;
  }
>()("@t3tools/source-control-github/server/ProjectGitHubAccount/ProjectGitHubAccountResolver") {}

export const make = Effect.gen(function* () {
  const { git } = yield* SourceControlHost.SourceControlHost;

  const lookup = Effect.fn("ProjectGitHubAccountResolver.lookup")(function* (cwd: string) {
    const gitFailed = (cause: unknown) =>
      new ProjectGitHubAccountUnreadableError({ cwd, reason: "git-failed", cause });
    const probe = yield* git.probeWorkTree(cwd).pipe(Effect.mapError(gitFailed));
    if (probe._tag === "Missing") {
      return yield* new ProjectGitHubAccountUnreadableError({ cwd, reason: "missing" });
    }
    if (probe._tag === "NotRepository") return null;
    const value = yield* git
      .readLocalConfigValue(cwd, PROJECT_GITHUB_ACCOUNT_CONFIG_KEY)
      .pipe(Effect.mapError(gitFailed));
    if (value === null) return null;
    if (!GITHUB_LOGIN_PATTERN.test(value)) {
      return yield* new ProjectGitHubAccountUnreadableError({ cwd, reason: "invalid-value" });
    }
    return value;
  });

  const cache = yield* Cache.makeWith(lookup, {
    capacity: 256,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? RESOLVED_TTL : Duration.zero),
  });

  return ProjectGitHubAccountResolver.of({
    resolve: Effect.fn("ProjectGitHubAccountResolver.resolve")(function* (cwd) {
      return yield* Cache.get(cache, cwd);
    }),
    invalidateAll: Cache.invalidateAll(cache),
  });
});

export const layer = Layer.effect(ProjectGitHubAccountResolver, make);

// The server builds one resolver for its own readers; a driver built under it must share that cache,
// or invalidating one would leave the other serving the old account.
export const layerInheritingServer = Layer.effect(
  ProjectGitHubAccountResolver,
  Effect.serviceOption(ProjectGitHubAccountResolver).pipe(
    Effect.flatMap((inherited) =>
      Option.isSome(inherited) ? Effect.succeed(inherited.value) : make,
    ),
  ),
);

export const withProjectGitHubAccount =
  (cwd: string) =>
  <A, E, R>(self: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const state = yield* ProjectGitHubAccount;
      if (state._tag === "Resolved") return yield* self;
      const resolver = yield* ProjectGitHubAccountResolver;
      const account = yield* resolver.resolve(cwd);
      return yield* Effect.provideService(self, ProjectGitHubAccount, {
        _tag: "Resolved",
        account,
      });
    });

export const withHostLevelGitHubAccount = <A, E, R>(self: Effect.Effect<A, E, R>) =>
  Effect.provideService(self, ProjectGitHubAccount, { _tag: "Resolved", account: null });

export const makeProjectScope = Effect.gen(function* () {
  const resolver = yield* ProjectGitHubAccountResolver;
  return (cwd: string) =>
    <A, E, R>(self: Effect.Effect<A, E, R>) =>
      withProjectGitHubAccount(cwd)(self).pipe(
        Effect.provideService(ProjectGitHubAccountResolver, resolver),
      );
});
