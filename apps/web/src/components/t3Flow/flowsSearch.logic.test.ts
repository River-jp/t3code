import { describe, expect, it } from "vite-plus/test";

import { flowsSearchFromUrl } from "./flowsSearch.logic";

describe("flowsSearchFromUrl", () => {
  it("normalizes empty input with explicit own keys", () => {
    const parsed = flowsSearchFromUrl({});
    expect(parsed).toEqual({
      env: undefined,
      tab: undefined,
      runId: undefined,
      nodeId: undefined,
      compareNodeId: undefined,
    });
    expect(Object.keys(parsed)).toEqual(["env", "tab", "runId", "nodeId", "compareNodeId"]);
  });

  it("validates supported tabs and drops unsupported tab values", () => {
    expect(flowsSearchFromUrl({ tab: "attention" }).tab).toBe("attention");
    expect(flowsSearchFromUrl({ tab: "runs" }).tab).toBe("runs");
    expect(flowsSearchFromUrl({ tab: "cooldowns" }).tab).toBe("cooldowns");
    expect(flowsSearchFromUrl({ tab: "unknown" }).tab).toBeUndefined();
  });

  it("coerces numeric values and bounds long strings to 200 characters", () => {
    const longId = "x".repeat(250);
    const parsed = flowsSearchFromUrl({
      env: " env-1 ",
      runId: 42,
      nodeId: longId,
      compareNodeId: "   ",
    });
    expect(parsed.env).toBe("env-1");
    expect(parsed.runId).toBe("42");
    expect(parsed.nodeId).toBe("x".repeat(200));
    expect(parsed.compareNodeId).toBeUndefined();
  });
});
