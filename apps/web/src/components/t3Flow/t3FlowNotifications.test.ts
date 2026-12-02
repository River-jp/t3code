import { EnvironmentId, type T3FlowAttentionResult } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import {
  createT3FlowAttentionTracker,
  extractT3FlowAttentionEntries,
  t3FlowNotificationTag,
} from "./t3FlowNotifications";

describe("t3FlowNotifications helpers", () => {
  it("produces short deterministic Windows-safe notification tags", () => {
    const envId = EnvironmentId.make("very-long-environment-identifier-0123456789abcdef");
    const tag1 = t3FlowNotificationTag(envId, "approval:appr_very_long_identifier_1234567890");
    const tag2 = t3FlowNotificationTag(envId, "approval:appr_very_long_identifier_1234567890");
    const tag3 = t3FlowNotificationTag(envId, "approval:appr_other");

    expect(tag1).toBe(tag2);
    expect(tag1).not.toBe(tag3);
    expect(tag1).toMatch(/^f_[0-9a-f]{16}$/);
    expect(tag1.length).toBeLessThanOrEqual(64);
  });

  it("extracts approval and runError entries from attention results", () => {
    const attention: T3FlowAttentionResult = {
      items: [
        {
          approval: {
            id: "appr_1",
            runId: "run_1",
            nodeId: "node_a",
            kind: "gate_approval",
            riskLevel: "high",
            summaryMd: "Approve?",
            options: [{ id: "approve", label: "Approve" }],
            status: "PENDING",
            resolution: null,
            createdAt: 1_700_000_000_000,
            resolvedAt: null,
          },
          runId: "run_1",
          workflowId: "wf-main",
          repoPath: "/repo",
          targetBranch: "main",
          runEffectiveStatus: "WAITING_HUMAN",
          isRunActive: false,
          isRunQueued: false,
          nodeId: "node_a",
          nodeTitle: "Build step",
          nodeKind: "task",
          nodeState: "WAITING_HUMAN",
          conflictWorktreePath: null,
          selectorVariantIds: [],
        },
      ],
      runErrors: [
        {
          runId: "run_2",
          workflowId: "wf-other",
          repoPath: "/repo",
          targetBranch: "main",
          runEffectiveStatus: "FAILED",
          error: { message: "Daemon crashed", at: 1_700_000_000_500 },
        },
      ],
      activeRunIds: [],
      queuedRunIds: [],
    };

    const entries = extractT3FlowAttentionEntries(attention);
    expect(entries).toEqual([
      {
        key: "approval:appr_1",
        kind: "approval",
        runId: "run_1",
        nodeId: "node_a",
        title: "Flow approval needed",
        body: "wf-main · Build step",
      },
      {
        key: "runError:run_2:1700000000500",
        kind: "runError",
        runId: "run_2",
        nodeId: null,
        title: "Flow run error",
        body: "wf-other: Daemon crashed",
      },
    ]);
  });

  it("handles same-millisecond post-resync baseline by AsyncResult identity", () => {
    const tracker = createT3FlowAttentionTracker();
    const makeAttention = (approvalIds: string[]): T3FlowAttentionResult => ({
      items: approvalIds.map((id) => ({
        approval: {
          id,
          runId: "run_1",
          nodeId: "node_a",
          kind: "gate_approval",
          riskLevel: "medium",
          summaryMd: "Approve?",
          options: [{ id: "approve", label: "Approve" }],
          status: "PENDING",
          resolution: null,
          createdAt: 1_700_000_000_000,
          resolvedAt: null,
        },
        runId: "run_1",
        workflowId: "wf-main",
        repoPath: "/repo",
        targetBranch: "main",
        runEffectiveStatus: "WAITING_HUMAN",
        isRunActive: false,
        isRunQueued: false,
        nodeId: "node_a",
        nodeTitle: "Build step",
        nodeKind: "task",
        nodeState: "WAITING_HUMAN",
        conflictWorktreePath: null,
        selectorVariantIds: [],
      })),
      runErrors: [],
      activeRunIds: [],
      queuedRunIds: [],
    });

    const r1 = AsyncResult.success(makeAttention(["appr_1"]), { timestamp: 1_700_000_000_000 });
    expect(tracker.process(r1)).toEqual({ staleKeys: [], newEntries: [] });

    // Resync occurs: stale emission of exact same r1 is ignored, while a fresh AsyncResult
    // created at the exact same millisecond timestamp resets the baseline cleanly.
    tracker.markResync();
    expect(tracker.process(r1)).toBeNull();

    const r2SameMs = AsyncResult.success(makeAttention(["appr_2"]), {
      timestamp: 1_700_000_000_000,
    });
    expect(tracker.process(r2SameMs)).toEqual({
      staleKeys: ["approval:appr_1"],
      newEntries: [],
    });

    // Subsequent emission after baseline notifies only truly new entries.
    const r3 = AsyncResult.success(makeAttention(["appr_2", "appr_3"]), {
      timestamp: 1_700_000_000_000,
    });
    const update = tracker.process(r3);
    expect(update?.staleKeys).toEqual([]);
    expect(update?.newEntries.map((entry) => entry.key)).toEqual(["approval:appr_3"]);
  });
});
