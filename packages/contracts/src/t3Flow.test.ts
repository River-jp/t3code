import { describe, expect, it } from "vite-plus/test";
import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { AuthOrchestrationOperateScope } from "./auth.ts";
import { CLIENT_GUARDED_RPC_SCOPES } from "./clientRpcPermissions.ts";
import { WS_METHODS, WsRpcGroup } from "./rpc.ts";
import {
  isT3FlowGlobalInvalidationEventType,
  T3FlowError,
  T3FlowGetAttentionInput,
  T3FlowResolveApprovalInput,
  T3FlowSubscribeEventsInput,
} from "./t3Flow.ts";

const decodeGetAttentionInput = Schema.decodeUnknownSync(T3FlowGetAttentionInput);
const decodeResolveApprovalInput = Schema.decodeUnknownSync(T3FlowResolveApprovalInput);
const decodeSubscribeEventsInput = Schema.decodeUnknownSync(T3FlowSubscribeEventsInput);

const T3_FLOW_MUTATIONS = [
  WS_METHODS.t3FlowStartRun,
  WS_METHODS.t3FlowResumeRun,
  WS_METHODS.t3FlowPauseRun,
  WS_METHODS.t3FlowUnpauseRun,
  WS_METHODS.t3FlowCancelRun,
  WS_METHODS.t3FlowCancelNode,
  WS_METHODS.t3FlowReopenNode,
  WS_METHODS.t3FlowResolveApproval,
  WS_METHODS.t3FlowClearCooldowns,
] as const;

const T3_FLOW_READS = [
  WS_METHODS.t3FlowStatus,
  WS_METHODS.t3FlowListWorkflows,
  WS_METHODS.t3FlowListRuns,
  WS_METHODS.t3FlowGetRun,
  WS_METHODS.t3FlowGetNode,
  WS_METHODS.t3FlowGetNodeDiff,
  WS_METHODS.t3FlowGetSelectorCompare,
  WS_METHODS.t3FlowGetArtifact,
  WS_METHODS.t3FlowGetAttention,
  WS_METHODS.t3FlowListCooldowns,
  WS_METHODS.t3FlowSubscribeEvents,
  WS_METHODS.t3FlowSubscribeRunEvents,
] as const;

describe("t3Flow contracts", () => {
  it("registers all 21 t3Flow RPCs with JSON-serializable exit schemas", () => {
    for (const method of [...T3_FLOW_READS, ...T3_FLOW_MUTATIONS]) {
      const rpc = WsRpcGroup.requests.get(method);
      expect(rpc).toBeDefined();
      expect(() => Schema.toCodecJson(Rpc.exitSchema(rpc!))).not.toThrow();
    }
  });

  it("guards only the 9 mutating t3Flow RPCs in CLIENT_GUARDED_RPC_SCOPES", () => {
    for (const method of T3_FLOW_MUTATIONS) {
      expect(CLIENT_GUARDED_RPC_SCOPES[method]).toBe(AuthOrchestrationOperateScope);
    }
    for (const method of T3_FLOW_READS) {
      expect(Object.hasOwn(CLIENT_GUARDED_RPC_SCOPES, method)).toBe(false);
    }
  });

  it("formats T3FlowError.message without leaking cause text", () => {
    const err = new T3FlowError({
      code: "conflict",
      statusCode: 409,
      daemonCode: "run_paused",
      cause: new Error("TOP_SECRET_INTERNAL_CAUSE"),
    });
    expect(err.message).toBe("t3-flow request failed (conflict): HTTP 409: daemon=run_paused");
    expect(err.message).not.toContain("TOP_SECRET_INTERNAL_CAUSE");
  });

  it("excludes actor from T3FlowResolveApprovalInput and strips client-spoofed actor", () => {
    expect("actor" in T3FlowResolveApprovalInput.fields).toBe(false);
    const decoded = decodeResolveApprovalInput({
      runId: "run_1",
      approvalId: "app_1",
      optionId: "approve",
      actor: "spoofed-admin",
    });
    expect("actor" in decoded).toBe(false);
    expect(decoded).toEqual({
      runId: "run_1",
      approvalId: "app_1",
      optionId: "approve",
    });
  });

  it("decodes T3FlowSubscribeEventsInput in passive and active modes", () => {
    expect(decodeSubscribeEventsInput({})).toEqual({});
    expect(decodeSubscribeEventsInput({ startDaemon: true })).toEqual({ startDaemon: true });
    expect(decodeSubscribeEventsInput({ startDaemon: false })).toEqual({ startDaemon: false });
  });

  it("decodes T3FlowGetAttentionInput with optional startDaemon flag", () => {
    expect(decodeGetAttentionInput({})).toEqual({});
    expect(decodeGetAttentionInput({ startDaemon: true, limit: 25 })).toEqual({
      startDaemon: true,
      limit: 25,
    });
    expect(decodeGetAttentionInput({ startDaemon: false })).toEqual({ startDaemon: false });
  });

  it("matches only structural invalidation event types in isT3FlowGlobalInvalidationEventType", () => {
    const structuralTypes = [
      "run.status.changed",
      "node.state.changed",
      "node.created",
      "edge.added",
      "human.approval.requested",
      "human.approval.resolved",
      "artifact.written",
      "gate.result",
      "gate.review.completed",
      "conflict.tier_resolved",
      "provider.quota_error",
      "recovery.action",
    ] as const;

    for (const eventType of structuralTypes) {
      expect(isT3FlowGlobalInvalidationEventType(eventType)).toBe(true);
    }

    for (const nonStructuralType of [
      "agent.message.delta",
      "agent.tool.call",
      "agent.diff.updated",
      "provider.usage.reported",
    ]) {
      expect(isT3FlowGlobalInvalidationEventType(nonStructuralType)).toBe(false);
    }
  });
});
