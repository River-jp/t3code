import {
  type T3FlowDaemonStatus,
  T3FlowError,
  type T3FlowRunDetailResult,
  type T3FlowStoredEvent,
} from "@t3tools/contracts/t3Flow";
import { describe, expect, it } from "vite-plus/test";

import {
  computeT3FlowDagLayout,
  formatT3FlowDurationMs,
  formatT3FlowMicroUsd,
  INITIAL_T3_FLOW_GLOBAL_STREAM_STATE,
  INITIAL_T3_FLOW_RUN_EVENTS_STATE,
  isT3FlowStaleApprovalError,
  MAX_T3_FLOW_RUN_EVENT_BUFFER,
  reduceT3FlowGlobalStreamEvent,
  reduceT3FlowRunStreamEvent,
  requiresT3FlowApprovalConfirmation,
} from "./t3Flow.ts";

type DagNode = T3FlowRunDetailResult["nodes"][number];
type DagEdge = T3FlowRunDetailResult["edges"][number];

const makeNode = (id: string, nodeKind: DagNode["nodeKind"] = "task"): DagNode => ({
  runId: "run_1",
  id,
  parentNodeId: null,
  nodeKind,
  state: "PENDING",
  stateVersion: 1,
  providerId: null,
  modelId: null,
  baseSha: null,
  acceptedSha: null,
  candidateSha: null,
  candidateOrigin: null,
  worktreePath: null,
  worktreeGitDir: null,
  worktreeAdminId: null,
  worktreeManagedPaths: [],
  branchName: null,
  allowedPaths: [],
  allocatedResources: {},
  conflictState: null,
  conflictPinSha: null,
  attempt: 0,
  maxRetries: 1,
  lastErrorFp: null,
  consecutiveErrorFpCount: 0,
  retryMode: null,
  cancelRequested: false,
  stopReason: null,
  budgetLimitMicroUsd: null,
  spentMicroUsd: 0,
  timeoutMs: null,
  activeWallMs: 0,
  resumePolicy: null,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
});

const makeEdge = (
  fromNodeId: string,
  toNodeId: string,
  edgeType: DagEdge["edgeType"] = "hard_dep",
): DagEdge => ({
  runId: "run_1",
  fromNodeId,
  toNodeId,
  edgeType,
});

const makeDaemonStatus = (
  state: T3FlowDaemonStatus["state"],
  unavailableReason: T3FlowDaemonStatus["unavailableReason"] = null,
): T3FlowDaemonStatus => ({
  state,
  available: state !== "unavailable",
  running: state === "running",
  protocolVersion: state === "running" ? "0.4.0" : null,
  activeRunIds: [],
  queuedRunIds: [],
  capabilities: null,
  unavailableReason,
  retryAfterMs: null,
});

const makeStoredEvent = (seq: number, type = "node.state.changed"): T3FlowStoredEvent => ({
  v: 1,
  seq,
  runId: "run_1",
  nodeId: "n1",
  attemptNo: 1,
  ts: 1_700_000_000_000 + seq,
  type,
  payload: {},
});

describe("t3Flow state helpers", () => {
  describe("reduceT3FlowGlobalStreamEvent", () => {
    it("bumps globalVersion only on daemon.status state or unavailableReason transitions", () => {
      const s1 = reduceT3FlowGlobalStreamEvent(INITIAL_T3_FLOW_GLOBAL_STREAM_STATE, {
        kind: "daemon.status",
        status: makeDaemonStatus("stopped"),
      });
      expect(s1.globalVersion).toBe(1);
      expect(s1.daemonStatus?.state).toBe("stopped");

      // Same state + unavailableReason is a no-op for globalVersion, but updates daemonStatus.
      const updatedStopped = { ...makeDaemonStatus("stopped"), activeRunIds: ["r1"] };
      const s2 = reduceT3FlowGlobalStreamEvent(s1, {
        kind: "daemon.status",
        status: updatedStopped,
      });
      expect(s2.globalVersion).toBe(1);
      expect(s2.daemonStatus).toBe(updatedStopped);

      const s3 = reduceT3FlowGlobalStreamEvent(s2, {
        kind: "daemon.status",
        status: makeDaemonStatus("backoff", "crashed"),
      });
      expect(s3.globalVersion).toBe(2);

      const s4 = reduceT3FlowGlobalStreamEvent(s3, {
        kind: "daemon.status",
        status: makeDaemonStatus("backoff", "ready_timeout"),
      });
      expect(s4.globalVersion).toBe(3);
    });

    it("ignores non-structural run.changed events and preserves per-run versions across runs", () => {
      const s1 = reduceT3FlowGlobalStreamEvent(INITIAL_T3_FLOW_GLOBAL_STREAM_STATE, {
        kind: "run.changed",
        runId: "run_a",
        seq: 1,
        eventType: "agent.message.delta",
        nodeId: "n1",
        ts: 100,
      });
      expect(s1).toBe(INITIAL_T3_FLOW_GLOBAL_STREAM_STATE);

      const s2 = reduceT3FlowGlobalStreamEvent(s1, {
        kind: "run.changed",
        runId: "run_a",
        seq: 2,
        eventType: "node.state.changed",
        nodeId: "n1",
        ts: 200,
      });
      expect(s2.globalVersion).toBe(1);
      expect(s2.runVersions.get("run_a")).toBe(1);
      expect(s2.lastEventAt).toBe(200);

      const s3 = reduceT3FlowGlobalStreamEvent(s2, {
        kind: "run.changed",
        runId: "run_b",
        seq: 3,
        eventType: "human.approval.requested",
        nodeId: "n2",
        ts: 300,
      });
      expect(s3.globalVersion).toBe(2);
      expect(s3.runVersions.get("run_a")).toBe(1);
      expect(s3.runVersions.get("run_b")).toBe(1);
      expect(s3.lastEventAt).toBe(300);
    });

    it("bumps both globalVersion and resyncVersion on resync and updates runVersions on daemon.run.*", () => {
      const s1 = reduceT3FlowGlobalStreamEvent(INITIAL_T3_FLOW_GLOBAL_STREAM_STATE, {
        kind: "resync",
        reason: "reconnecting",
        ts: 500,
      });
      expect(s1.globalVersion).toBe(1);
      expect(s1.resyncVersion).toBe(1);
      expect(s1.lastEventAt).toBe(500);

      const s2 = reduceT3FlowGlobalStreamEvent(s1, {
        kind: "daemon.run.active",
        runId: "run_a",
        active: true,
        queued: false,
        ts: 600,
      });
      expect(s2.globalVersion).toBe(2);
      expect(s2.resyncVersion).toBe(1);
      expect(s2.runVersions.get("run_a")).toBe(1);

      const s3 = reduceT3FlowGlobalStreamEvent(s2, {
        kind: "daemon.run.failed",
        runId: "run_a",
        ts: 700,
      });
      expect(s3.globalVersion).toBe(3);
      expect(s3.runVersions.get("run_a")).toBe(2);
      expect(s3.lastEventAt).toBe(700);
    });
  });

  describe("reduceT3FlowRunStreamEvent", () => {
    it("deduplicates by seq, caps buffer at 300 entries, and resets on resync", () => {
      let state = INITIAL_T3_FLOW_RUN_EVENTS_STATE;
      state = reduceT3FlowRunStreamEvent(state, { kind: "event", event: makeStoredEvent(1) });
      state = reduceT3FlowRunStreamEvent(state, { kind: "event", event: makeStoredEvent(1) });
      expect(state.events).toHaveLength(1);
      expect(state.lastSeq).toBe(1);
      expect(state.truncatedBuffer).toBe(false);

      for (let seq = 2; seq <= MAX_T3_FLOW_RUN_EVENT_BUFFER + 5; seq += 1) {
        state = reduceT3FlowRunStreamEvent(state, { kind: "event", event: makeStoredEvent(seq) });
      }
      expect(state.events).toHaveLength(MAX_T3_FLOW_RUN_EVENT_BUFFER);
      expect(state.events[0]?.seq).toBe(6);
      expect(state.events.at(-1)?.seq).toBe(MAX_T3_FLOW_RUN_EVENT_BUFFER + 5);
      expect(state.truncatedBuffer).toBe(true);

      state = reduceT3FlowRunStreamEvent(state, {
        kind: "resync",
        reason: "lagged",
        lastSentSeq: 250,
      });
      expect(state).toEqual({
        status: "live",
        events: [],
        lastSeq: 250,
        resyncCount: 1,
        truncatedBuffer: false,
      });
    });
  });

  describe("computeT3FlowDagLayout", () => {
    it("lays out a linear chain in ascending layers", () => {
      const layout = computeT3FlowDagLayout(
        [makeNode("c"), makeNode("a"), makeNode("b")],
        [makeEdge("a", "b"), makeEdge("b", "c")],
      );
      expect(layout.layers.map((l) => l.nodes.map((p) => p.node.id))).toEqual([
        ["a"],
        ["b"],
        ["c"],
      ]);
      expect(layout.placementsById.get("b")?.layer).toBe(1);
      expect(layout.placementsById.get("b")?.order).toBe(0);
    });

    it("lays out a diamond DAG with deterministic sibling ordering", () => {
      const layout = computeT3FlowDagLayout(
        [makeNode("d"), makeNode("c"), makeNode("b"), makeNode("a")],
        [makeEdge("a", "c"), makeEdge("a", "b"), makeEdge("b", "d"), makeEdge("c", "d")],
      );
      expect(layout.layers.map((l) => l.nodes.map((p) => p.node.id))).toEqual([
        ["a"],
        ["b", "c"],
        ["d"],
      ]);
    });

    it("aligns Best-of-N variant_of branches immediately before their selector and groups by selector", () => {
      const layout = computeT3FlowDagLayout(
        [
          makeNode("root"),
          makeNode("prep"),
          makeNode("v_short"),
          makeNode("v_long"),
          makeNode("sel", "selector"),
          makeNode("other_v"),
          makeNode("other_sel", "selector"),
        ],
        [
          makeEdge("root", "prep"),
          makeEdge("root", "v_short"),
          makeEdge("prep", "v_long"),
          makeEdge("v_short", "sel", "variant_of"),
          makeEdge("v_long", "sel", "variant_of"),
          makeEdge("root", "other_v"),
          makeEdge("other_v", "other_sel", "variant_of"),
        ],
      );

      // Longest path: root=0, prep=1, v_long=2, sel=3; v_short moves to layer 2 alongside v_long.
      // other_v moves to layer(other_sel)-1: other_sel is at layer 2 (after root->other_v), so other_v=1.
      expect(layout.placementsById.get("v_short")?.layer).toBe(
        layout.placementsById.get("sel")!.layer - 1,
      );
      expect(layout.placementsById.get("v_long")?.layer).toBe(
        layout.placementsById.get("sel")!.layer - 1,
      );
      expect(layout.placementsById.get("v_short")?.variantOfSelectorId).toBe("sel");
      expect(layout.placementsById.get("v_long")?.variantOfSelectorId).toBe("sel");
      expect(layout.placementsById.get("other_v")?.variantOfSelectorId).toBe("other_sel");
    });

    it("lays out disconnected components deterministically", () => {
      const layout = computeT3FlowDagLayout(
        [makeNode("z"), makeNode("a"), makeNode("b")],
        [makeEdge("a", "b")],
      );
      expect(layout.layers.map((l) => l.nodes.map((p) => p.node.id))).toEqual([["a", "z"], ["b"]]);
    });

    it("handles cycles safely by placing cyclic nodes in a trailing layer sorted by id", () => {
      const layout = computeT3FlowDagLayout(
        [makeNode("root"), makeNode("cyc_b"), makeNode("cyc_a")],
        [makeEdge("root", "cyc_a"), makeEdge("cyc_a", "cyc_b"), makeEdge("cyc_b", "cyc_a")],
      );
      expect(layout.layers.map((l) => l.nodes.map((p) => p.node.id))).toEqual([
        ["root"],
        ["cyc_a", "cyc_b"],
      ]);
    });
  });

  describe("requiresT3FlowApprovalConfirmation", () => {
    it("enforces riskLevel, kind, and optionId policy without inspecting labels", () => {
      expect(
        requiresT3FlowApprovalConfirmation({ kind: "gate_approval", riskLevel: "high" }, "approve"),
      ).toBe(true);
      expect(
        requiresT3FlowApprovalConfirmation({ kind: "decision", riskLevel: "low" }, "pick_v1"),
      ).toBe(true);
      expect(
        requiresT3FlowApprovalConfirmation({ kind: "gate_approval", riskLevel: "low" }, "cancel"),
      ).toBe(true);
      expect(
        requiresT3FlowApprovalConfirmation({ kind: "gate_approval", riskLevel: "low" }, "fail_run"),
      ).toBe(true);
      expect(
        requiresT3FlowApprovalConfirmation(
          { kind: "gate_approval", riskLevel: "low" },
          "reopen:node_1",
        ),
      ).toBe(true);
      expect(
        requiresT3FlowApprovalConfirmation(
          { kind: "gate_approval", riskLevel: "medium" },
          "approve",
        ),
      ).toBe(false);
    });
  });

  describe("formatting and error helpers", () => {
    it("formats micro-USD values cleanly", () => {
      expect(formatT3FlowMicroUsd(0)).toBe("$0.00");
      expect(formatT3FlowMicroUsd(4_200)).toBe("$0.0042");
      expect(formatT3FlowMicroUsd(10_000)).toBe("$0.01");
      expect(formatT3FlowMicroUsd(1_250_000)).toBe("$1.25");
    });

    it("formats durations cleanly", () => {
      expect(formatT3FlowDurationMs(420)).toBe("420ms");
      expect(formatT3FlowDurationMs(12_300)).toBe("12.3s");
      expect(formatT3FlowDurationMs(258_000)).toBe("4m 18s");
      expect(formatT3FlowDurationMs(3_900_000)).toBe("1h 05m");
    });

    it("detects stale approval conflict errors only for T3FlowError(conflict)", () => {
      expect(
        isT3FlowStaleApprovalError(new T3FlowError({ code: "conflict", statusCode: 409 })),
      ).toBe(true);
      expect(
        isT3FlowStaleApprovalError(new T3FlowError({ code: "not_found", statusCode: 404 })),
      ).toBe(false);
      expect(isT3FlowStaleApprovalError(new Error("conflict"))).toBe(false);
      expect(isT3FlowStaleApprovalError({ _tag: "T3FlowError", code: "conflict" })).toBe(false);
    });
  });
});
