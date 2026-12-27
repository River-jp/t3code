import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as AnalyticsService from "./AnalyticsService.ts";

// Assigning to a requirement-free layer type fails typecheck if the layer ever needs
// HttpClient, ServerConfig, FileSystem or any other service again.
const zeroRequirementLayer: Layer.Layer<AnalyticsService.AnalyticsService, never, never> =
  AnalyticsService.layer;

const telemetryEnabledEnv = ConfigProvider.layer(
  ConfigProvider.fromEnv({
    env: {
      T3CODE_TELEMETRY_ENABLED: "true",
      T3CODE_TELEMETRY_KEY: "phc_test_key",
      T3CODE_TELEMETRY_HOST: "https://example.invalid",
    },
  }),
);

const telemetryEnabledLayer = zeroRequirementLayer.pipe(Layer.provideMerge(telemetryEnabledEnv));

it.effect("record, recordOwners and flush complete without any provided dependency", () =>
  Effect.gen(function* () {
    const analytics = yield* AnalyticsService.AnalyticsService;

    // Telemetry env vars are set above; no HttpClient, FileSystem or config is provided, so any
    // attempt to use one would fail this effect instead of completing.
    const results = [
      yield* analytics.record("test.event", { index: 1 }),
      yield* analytics.record("test.event", undefined),
      yield* analytics.recordError({ runtime: "server", source: "test", errorTag: "Error" }),
      yield* analytics.recordOwners([{ source: "connect", ownerId: "a".repeat(64) }], "server"),
      yield* analytics.recordOwners([{ source: "device", ownerId: "b".repeat(64) }], "client"),
      yield* analytics.flush,
    ];
    assert.deepStrictEqual(results, [false, false, false, undefined, undefined, undefined]);
  }).pipe(Effect.provide(telemetryEnabledLayer)),
);

it.effect("stays locked at Off and refuses a raise", () =>
  Effect.gen(function* () {
    const analytics = yield* AnalyticsService.AnalyticsService;
    const status = yield* analytics.status;
    assert.strictEqual(status.effectiveTier, "off");
    assert.strictEqual(status.lockedBy, "environment");

    const refused = yield* analytics.setTier({ tier: "full", raise: true }).pipe(Effect.flip);
    assert.strictEqual(refused._tag, "TelemetryLockedError");
    assert.strictEqual((yield* analytics.status).effectiveTier, "off");
  }).pipe(Effect.provide(telemetryEnabledLayer)),
);
