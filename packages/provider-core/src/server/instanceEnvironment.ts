import type { ProviderInstanceEnvironment } from "@t3tools/contracts";
import { stripAppImageRuntimeEnv } from "@t3tools/shared/appImageRuntimeEnv";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import { expandHomeVariable } from "./pathExpansion.ts";

/** Forced on every provider CLI T3 Code spawns; neither the host nor an instance can turn these back on. */
export const CHILD_CLI_ZERO_TELEMETRY_ENV = {
  DO_NOT_TRACK: "1",
  OTEL_SDK_DISABLED: "true",
  DISABLE_TELEMETRY: "1",
  DISABLE_ERROR_REPORTING: "1",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: "1",
  CLAUDE_CODE_ENABLE_TELEMETRY: "0",
  CODEX_DISABLE_TELEMETRY: "1",
} as const satisfies Readonly<Record<string, string>>;

/** Returns a copy of `env` with the zero-telemetry values set, replacing any spelling on Windows. */
export const applyChildCliZeroTelemetryEnvironment = (
  env: NodeJS.ProcessEnv,
  windows: boolean,
): NodeJS.ProcessEnv => {
  const next: NodeJS.ProcessEnv = { ...env };
  for (const [name, value] of Object.entries(CHILD_CLI_ZERO_TELEMETRY_ENV)) {
    if (windows) {
      for (const inherited of Object.keys(next)) {
        if (inherited.toUpperCase() === name) delete next[inherited];
      }
    }
    next[name] = value;
  }
  return next;
};

export const mergeProviderInstanceEnvironment = Effect.fn(function* (
  environment: ProviderInstanceEnvironment | undefined,
  baseEnv: NodeJS.ProcessEnv = process.env,
) {
  // Commands the agent runs inherit this env; the AppImage mount's libraries would shadow the system's.
  const hostEnv = stripAppImageRuntimeEnv(baseEnv);
  const windows = (yield* HostProcess.Platform) === "win32";
  if (!environment || environment.length === 0) {
    return applyChildCliZeroTelemetryEnvironment(hostEnv, windows);
  }

  const home = yield* HostProcess.HomeDirectory;
  const next: NodeJS.ProcessEnv = { ...hostEnv };
  for (const variable of environment) {
    // An unresolved secret reference carries no value; the registry resolves it for the provider.
    if (typeof variable.value !== "string") continue;
    // Windows reads names without regard to case, and a child gets the first spelling in sort
    // order. Upper case sorts first, so the configured value wins even where a spawn merges the
    // parent environment back in.
    const name = windows ? variable.name.toUpperCase() : variable.name;
    if (windows) {
      for (const inherited of Object.keys(next)) {
        if (inherited.toUpperCase() === name) delete next[inherited];
      }
    }
    next[name] = expandHomeVariable(name, variable.value, home);
  }
  return applyChildCliZeroTelemetryEnvironment(next, windows);
});
