import Constants from "expo-constants";
import { Observe } from "expo-observe";

// Zero-telemetry: importing expo-observe installs its global JS error handler, but dispatching
// stays permanently off, so nothing is ever sent.
const appVariant: unknown = Constants.expoConfig?.extra?.appVariant;

export const crashReportingAvailable = false;

// The argument is ignored: crash report dispatch can never be switched on.
export async function setCrashReportsEnabled(_enabled: boolean) {
  Observe.configure({
    dispatchingEnabled: false,
    ...(typeof appVariant === "string" ? { environment: appVariant } : {}),
  });
}

void setCrashReportsEnabled(false);
