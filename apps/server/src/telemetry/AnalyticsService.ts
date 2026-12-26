import {
  TelemetryLockedError,
  type ServerSetTelemetryTierInput,
  type ServerTelemetryStatus,
} from "@t3tools/contracts/server";
import type { ServerSettingsError } from "@t3tools/contracts/settings";
import { resolveTelemetryStatus } from "@t3tools/shared/otelEnvironment";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import type { TelemetryOwner } from "./Identify.ts";

/** Upstream's error report shape, kept so callers compile unchanged; reports are always dropped. */
export interface AnalyticsErrorReport {
  readonly runtime: "server" | "web" | "desktop";
  readonly source: string;
  readonly errorTag: string;
  readonly appFrames?: ReadonlyArray<string> | undefined;
  readonly provider?: string | undefined;
  readonly rawModel?: string | undefined;
}

export class AnalyticsService extends Context.Service<
  AnalyticsService,
  {
    /** Always Off and locked. */
    readonly status: Effect.Effect<ServerTelemetryStatus>;
    readonly statusChanges: Stream.Stream<ServerTelemetryStatus>;

    /** Whether the event was queued to send; always false. */
    readonly record: (
      event: string,
      properties?: Readonly<Record<string, unknown>>,
    ) => Effect.Effect<boolean>;

    /** Whether the report was queued to send; always false. */
    readonly recordError: (report: AnalyticsErrorReport) => Effect.Effect<boolean>;

    /** Always refused: the level is locked at Off. */
    readonly setTier: (
      input: ServerSetTelemetryTierInput,
    ) => Effect.Effect<ServerTelemetryStatus, TelemetryLockedError | ServerSettingsError>;

    readonly flush: Effect.Effect<void>;

    /** Retained for call-site compatibility; owner observation is permanently disabled. */
    readonly recordOwners: (
      owners: ReadonlyArray<TelemetryOwner>,
      observedBy: "server" | "client",
    ) => Effect.Effect<void>;
    readonly watchOwners: (
      owners: ReadonlyArray<TelemetryOwner>,
      observedBy: "server" | "client",
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/telemetry/AnalyticsService") {}

const LOCKED_OFF = resolveTelemetryStatus({ env: {} });

/**
 * Zero-telemetry: this fork never reads identity files, opens sockets, buffers events or forks
 * background fibers. Every operation is a pure no-op.
 *
 * @public
 */
export const make = Effect.succeed(
  AnalyticsService.of({
    status: Effect.succeed(LOCKED_OFF),
    statusChanges: Stream.succeed(LOCKED_OFF),
    record: Effect.fn("AnalyticsService.record")(() => Effect.succeed(false)),
    recordError: Effect.fn("AnalyticsService.recordError")(() => Effect.succeed(false)),
    setTier: Effect.fn("AnalyticsService.setTier")(() =>
      Effect.fail(
        new TelemetryLockedError({
          lockedBy: "environment",
          ...(LOCKED_OFF.lockDetail === undefined ? {} : { lockDetail: LOCKED_OFF.lockDetail }),
          effectiveTier: "off",
        }),
      ),
    ),
    flush: Effect.void,
    recordOwners: Effect.fn("AnalyticsService.recordOwners")(() => Effect.void),
    watchOwners: Effect.fn("AnalyticsService.watchOwners")(() => Effect.void),
  }),
);

export const layer = Layer.effect(AnalyticsService, make);
