import type {
  SourceControlAppAccess,
  SourceControlGitHubAccountChoice,
  SourceControlProviderKind,
  SourceControlRepositoryError,
  SourceControlSignInError,
  SourceControlSignInPrompt,
  SourceControlSignInResult,
} from "@t3tools/contracts/sourceControl";
import type * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientError from "effect/http/HttpClientError";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";
import type * as Scope from "effect/Scope";
import type * as FeatureFlags from "@t3tools/shared/FeatureFlags";

import type { SourceControlDefinition } from "../shared/definition.ts";

import type { SourceControlProviderDiscoverySpec } from "./discovery.ts";
import type { IssueTrackerApi } from "./IssueTracker.ts";
import type { PullRequestProviderApi } from "./PullRequestProvider.ts";
import type * as SourceControlHost from "./SourceControlHost.ts";
import type * as SourceControlProvider from "./SourceControlProvider.ts";
import type * as SourceControlRateLimit from "./SourceControlRateLimit.ts";

export interface SourceControlMediaRequest {
  /** A `fetchUrl` this host's definition returned from `mediaUrl`. */
  readonly url: string;
  /** Request headers to forward, such as `range`. */
  readonly headers: Readonly<Record<string, string>>;
  /** `owner/name` of the change request the media is in, else of the checkout it was shown in. */
  readonly repository?: string;
  /** The checkout the media was shown in, whose own account the fetch runs as. */
  readonly cwd?: string;
}

/** Where an agent works, as one source control host sees it. */
export interface SourceControlAgentWorkspace {
  /** The folder the agent starts in. It need not be a checkout itself. */
  readonly cwd: string;
  /** The folders among `cwd` and the thread's others that are, or may be, the host's checkouts. */
  readonly checkouts: ReadonlyArray<SourceControlAgentCheckout>;
  /** False when the thread's folders could not be listed, so `checkouts` may miss some. */
  readonly complete: boolean;
}

export interface SourceControlAgentCheckout {
  readonly cwd: string;
  /** The host the repository is keyed under. Null when nothing names one, as without a remote. */
  readonly host: string | null;
  /** False when the repository could not be read, so it may be on any host. */
  readonly readable: boolean;
}

/** The server side of a definition's `credentials.appSignIn`. */
export interface SourceControlSignIn {
  /** Replaces any sign-in already pending for `host`; the driver finishes it on its own. */
  readonly start: (
    host: string,
  ) => Effect.Effect<SourceControlSignInPrompt, SourceControlSignInError>;
  /** The outcome of the latest sign-in `start` began for `host`, waiting for it if pending. */
  readonly wait: (
    host: string,
  ) => Effect.Effect<SourceControlSignInResult, SourceControlSignInError>;
  /** Ends the sign-in pending for `host`; its `wait` fails as cancelled. */
  readonly cancel: (host: string) => Effect.Effect<void>;
  /** Whether the sign-in reaches `owner/name`, so clients can suggest installing the app there. */
  readonly access: (
    host: string,
    repository: string,
  ) => Effect.Effect<SourceControlAppAccess["status"]>;
}

/** Git settings that make one clone authenticate as a chosen account, kept off argv and the user's config. */
export interface SourceControlCloneAccountAccess {
  /** Fails unless the account is signed in on its host. */
  readonly require: (
    account: SourceControlGitHubAccountChoice,
  ) => Effect.Effect<void, SourceControlRepositoryError>;
  /**
   * `gitConfig` entries are applied through `GIT_CONFIG_*`; `env` carries the credential.
   * Fails unless `cloneUrl` is a plain HTTPS URL on the account's host.
   */
  readonly cloneEnv: (input: {
    readonly cloneUrl: string;
    readonly account: SourceControlGitHubAccountChoice;
  }) => Effect.Effect<
    {
      readonly gitConfig: ReadonlyArray<readonly [key: string, value: string]>;
      /** An `undefined` value removes the variable from git's environment. */
      readonly env: Readonly<Record<string, string | undefined>>;
    },
    SourceControlRepositoryError
  >;
  /** Fails when a repository selector names a host other than the account's. */
  readonly requireSelectorOnHost: (
    repository: string,
    account: SourceControlGitHubAccountChoice,
  ) => Effect.Effect<void, SourceControlRepositoryError>;
}

export interface SourceControlDriverInstance {
  readonly sourceControl: SourceControlProvider.SourceControlProvider["Service"];
  readonly discovery: SourceControlProviderDiscoverySpec;
  /** Null for a host whose pull requests this build cannot read. */
  readonly pullRequests: PullRequestProviderApi | null;
  /** Absent for a host whose issues this build cannot read. */
  readonly issues?: IssueTrackerApi;
  /**
   * Fetches media the definition's `mediaUrl` claimed, with the credential the host serves it
   * to. Null when the server cannot fetch it, such as without a credential for its host or on a
   * redirect loop; the client is then sent to the URL itself.
   */
  readonly fetchMedia?: (
    request: SourceControlMediaRequest,
  ) => Effect.Effect<
    HttpClientResponse.HttpClientResponse | null,
    HttpClientError.HttpClientError,
    Scope.Scope
  >;
  readonly signIn?: SourceControlSignIn;
  /** Present when lookups and clones can run as a chosen signed-in account. */
  readonly cloneAccount?: SourceControlCloneAccountAccess;
  /** Drops credentials held for `host`, as when the account a checkout reads as changes. */
  readonly invalidateCredentials?: (host: string) => Effect.Effect<void>;
  /** Whether the server's account on `host` starred `repository` (`owner/name`). */
  readonly isRepositoryStarred?: (host: string, repository: string) => Effect.Effect<boolean>;
  /** Stars `repository` as the server's account on `host`; false when the forge refused. */
  readonly starRepository?: (host: string, repository: string) => Effect.Effect<boolean>;
  /**
   * Variables an agent gets, so the host's CLI acts as the account chosen for the checkouts it
   * works in. Empty when nothing was chosen.
   */
  readonly agentEnvironment?: (
    workspace: SourceControlAgentWorkspace,
  ) => Effect.Effect<Readonly<Record<string, Redacted.Redacted<string>>>>;
}

/** What the server gives every driver. A driver builds anything else it needs itself. */
export type SourceControlDriverServices =
  | SourceControlHost.SourceControlHost
  | SourceControlRateLimit.SourceControlRateLimit
  | HttpClient.HttpClient
  | FileSystem.FileSystem
  | Digest.Digest
  | FeatureFlags.FeatureFlags;

export interface SourceControlDriver {
  readonly kind: SourceControlProviderKind;
  readonly definition: SourceControlDefinition;
  /**
   * Run once per server, in a scope that lasts as long as the server. State a host shares across
   * everything that talks to it, such as GitHub's quota reserve and rate-limit pause, lives in
   * what this builds, so building it twice would split that state.
   */
  readonly make: Effect.Effect<
    SourceControlDriverInstance,
    never,
    SourceControlDriverServices | Scope.Scope
  >;
}

export const defineSourceControlDriver = (driver: SourceControlDriver): SourceControlDriver =>
  driver;

/**
 * `make` over a host's own `services`, built into the caller's scope so they live as long as the
 * instance that holds them.
 */
export const withOwnServices = <A, R, ROut, RIn>(
  make: Effect.Effect<A, never, R>,
  services: Layer.Layer<ROut, never, RIn>,
): Effect.Effect<A, never, Exclude<R, ROut> | RIn | Scope.Scope> =>
  Layer.build(services).pipe(Effect.flatMap((context) => make.pipe(Effect.provide(context))));
