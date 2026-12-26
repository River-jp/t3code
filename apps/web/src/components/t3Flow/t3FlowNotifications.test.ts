import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { T3FlowAttentionResult } from "@t3tools/contracts/t3Flow";
import * as AsyncResult from "effect/reactivity/AsyncResult";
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

  describe("attention tracker", () => {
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
    const success = (approvalIds: string[]) =>
      AsyncResult.success(makeAttention(approvalIds), { timestamp: 1_700_000_000_000 });

    it("keeps only the first snapshot silent and announces approvals first seen in a resync", () => {
      const tracker = createT3FlowAttentionTracker();
      expect(tracker.process(success(["appr_1"]))).toEqual({ staleKeys: [], newEntries: [] });

      // A resync/reconnect snapshot is a normal diff: known keys stay quiet, new ones are announced,
      // vanished ones are pruned.
      expect(tracker.process(success(["appr_1"]))).toEqual({ staleKeys: [], newEntries: [] });
      const update = tracker.process(success(["appr_2", "appr_3"]));
      expect(update?.staleKeys).toEqual(["approval:appr_1"]);
      expect(update?.newEntries.map((entry) => entry.key)).toEqual([
        "approval:appr_2",
        "approval:appr_3",
      ]);
    });

    it("does not re-baseline or re-announce across a detach and reattach", () => {
      const tracker = createT3FlowAttentionTracker();
      tracker.process(success(["appr_1"]));
      expect(tracker.process(success(["appr_1", "appr_2"]))?.newEntries).toHaveLength(1);

      // Detached: the daemon stopped or the connection dropped; the tracker is kept as-is. Transient
      // loading results are ignored, then the fresh snapshot is diffed against what was seen.
      expect(tracker.process(AsyncResult.waiting(success(["appr_1", "appr_2"])))).toBeNull();
      expect(tracker.process(success(["appr_1", "appr_2", "appr_3"]))).toEqual({
        staleKeys: [],
        newEntries: [expect.objectContaining({ key: "approval:appr_3" })],
      });
      expect(tracker.process(success(["appr_3"]))).toEqual({
        staleKeys: ["approval:appr_1", "approval:appr_2"],
        newEntries: [],
      });
    });
  });
});
