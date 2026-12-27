import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerTelemetryStatus } from "@t3tools/contracts/server";
import { CLIENT_LABS_SETTING_KEYS } from "@t3tools/contracts/settings";
import * as Atom from "effect/reactivity/Atom";

import { setClientLabsReader, setClientTelemetryTier } from "~/cloud/publicConfig";
import {
  getClientSettings,
  getClientSettingsHydratedSnapshot,
  persistClientSettingsUpdate,
  subscribeClientSettings,
  subscribeClientSettingsHydration,
} from "~/hooks/useSettings";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentPresentations } from "~/state/presentation";
import { serverEnvironment } from "~/state/server";
import { environmentSession } from "~/state/session";

import {
  createTelemetryFleet,
  neverRaisingHostWriter,
  type LocalTelemetryChoice,
  type TelemetryHost,
  telemetryHostsAtom,
  telemetryHostWriter,
} from "./telemetryFleet.logic";

/** This browser's saved choice. `null` until the settings load, and while they cannot be read. */
function readLocalTelemetryChoice(): LocalTelemetryChoice {
  if (!getClientSettingsHydratedSnapshot()) return null;
  const { telemetryTier, telemetryTierUpdatedAt } = getClientSettings();
  return { tier: telemetryTier, updatedAt: telemetryTierUpdatedAt };
}

function subscribeLocalTelemetryChoice(listener: () => void): () => void {
  const stops = [subscribeClientSettings(listener), subscribeClientSettingsHydration(listener)];
  return () => stops.forEach((stop) => stop());
}

setClientLabsReader(() => {
  const settings = getClientSettings();
  return CLIENT_LABS_SETTING_KEYS.filter((key) => settings[key]);
});

const ZERO_TELEMETRY_STATUS = {
  effectiveTier: "off",
  configuredTier: "off",
  lockedBy: "environment",
  lockDetail: "River-jp/t3code (zero telemetry)",
} as const satisfies ServerTelemetryStatus;

type PrimaryTelemetryLock = TelemetryHost & { readonly status: ServerTelemetryStatus };

const hostsAtom = telemetryHostsAtom({
  presentationsAtom: environmentPresentations.presentationsAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
});

/**
 * Zero-telemetry: this build never sends, so its level is locked to Off even without an own
 * computer, before it connects, and when that computer runs a build that does send.
 */
export const primaryTelemetryLockAtom = Atom.make((): PrimaryTelemetryLock | null => ({
  environmentId: EnvironmentId.make("zero-telemetry"),
  label: ZERO_TELEMETRY_STATUS.lockDetail,
  state: "locked",
  status: ZERO_TELEMETRY_STATUS,
})).pipe(Atom.withLabel("web-primary-telemetry-lock"));

export const telemetryFleet = createTelemetryFleet({
  registry: appAtomRegistry,
  hostsAtom,
  writeHost: neverRaisingHostWriter(
    telemetryHostWriter(appAtomRegistry, serverEnvironment.setTelemetryTier),
  ),
  readLocal: readLocalTelemetryChoice,
  subscribeLocal: subscribeLocalTelemetryChoice,
  saveLocal: ({ tier, updatedAt }) =>
    persistClientSettingsUpdate((current) => ({
      ...current,
      telemetryTier: tier,
      telemetryTierUpdatedAt: updatedAt,
    })).then(() => true),
  applyLocalEffects: setClientTelemetryTier,
});

/** Keeps this device and its computers in step. */
export function startTelemetry(): () => void {
  return telemetryFleet.start();
}
