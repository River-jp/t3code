import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerSetTelemetryTierInput } from "@t3tools/contracts/server";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { primaryTelemetryLockAtom } from "./telemetryFleet";
import { neverRaisingHostWriter } from "./telemetryFleet.logic";

describe("web telemetry level is permanently locked to Off", () => {
  it("is locked without an own computer to report a lock", () => {
    expect(appAtomRegistry.get(primaryTelemetryLockAtom)).toMatchObject({
      state: "locked",
      status: { effectiveTier: "off", lockedBy: "environment" },
    });
  });

  it("lowers another computer but never raises it", async () => {
    const written: Array<ServerSetTelemetryTierInput> = [];
    const write = neverRaisingHostWriter((_environmentId, input) => {
      written.push(input);
      return Promise.resolve(input.tier);
    });
    const id = EnvironmentId.make("remote");
    const updatedAt = "2026-12-27T00:00:00.000Z";
    await expect(write(id, { tier: "full", updatedAt, raise: true })).resolves.toBeUndefined();
    expect(written).toEqual([]);
    await expect(write(id, { tier: "off", updatedAt })).resolves.toBe("off");
    expect(written).toEqual([{ tier: "off", updatedAt }]);
  });
});
