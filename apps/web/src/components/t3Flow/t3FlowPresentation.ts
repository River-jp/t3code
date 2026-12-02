import type { T3FlowDaemonStatus, T3FlowRunDetailResult } from "@t3tools/contracts";
import { msg } from "gt-react";
import {
  CheckCircle2Icon,
  LayersIcon,
  ShieldCheckIcon,
  WrenchIcon,
  type LucideIcon,
} from "lucide-react";

import type { MessageResolver } from "~/i18n/messages";

type BadgeVariant =
  | "default"
  | "secondary"
  | "destructive"
  | "error"
  | "info"
  | "outline"
  | "success"
  | "warning";

type NodeRecord = T3FlowRunDetailResult["nodes"][number];
type NodeState = NodeRecord["state"];
type NodeKind = NodeRecord["nodeKind"];
type EffectiveRunStatus = T3FlowRunDetailResult["effectiveStatus"];
type ApprovalRecord = T3FlowRunDetailResult["approvals"][number];

const NODE_STATE_PRESENTATION: Record<
  NodeState,
  { readonly label: string; readonly variant: BadgeVariant }
> = {
  PENDING: { label: msg("Pending", { $context: "t3-flow node state" }), variant: "secondary" },
  SYNTHESIZING_BASE: {
    label: msg("Synthesizing base", { $context: "t3-flow node state" }),
    variant: "info",
  },
  RESOLVING_CONFLICT: {
    label: msg("Resolving conflict", { $context: "t3-flow node state" }),
    variant: "warning",
  },
  PREPARING_WT: {
    label: msg("Preparing worktree", { $context: "t3-flow node state" }),
    variant: "info",
  },
  RUNNING: { label: msg("Running", { $context: "t3-flow node state" }), variant: "info" },
  SNAPSHOTTING: {
    label: msg("Snapshotting", { $context: "t3-flow node state" }),
    variant: "info",
  },
  GATE_CHECKING: {
    label: msg("Checking gates", { $context: "t3-flow node state" }),
    variant: "info",
  },
  ACCEPTING: { label: msg("Accepting", { $context: "t3-flow node state" }), variant: "info" },
  RETRY_PENDING: {
    label: msg("Retry pending", { $context: "t3-flow node state" }),
    variant: "warning",
  },
  WAITING_HUMAN: {
    label: msg("Waiting for review", { $context: "t3-flow node state" }),
    variant: "warning",
  },
  ACCEPTED: { label: msg("Accepted", { $context: "t3-flow node state" }), variant: "success" },
  STALE: { label: msg("Stale", { $context: "t3-flow node state" }), variant: "outline" },
  CANCELLED: { label: msg("Cancelled", { $context: "t3-flow node state" }), variant: "error" },
};

const RUN_STATUS_PRESENTATION: Record<
  EffectiveRunStatus,
  { readonly label: string; readonly variant: BadgeVariant }
> = {
  RUNNING: { label: msg("Running", { $context: "t3-flow run status" }), variant: "info" },
  PAUSED: { label: msg("Paused", { $context: "t3-flow run status" }), variant: "secondary" },
  WAITING_HUMAN: {
    label: msg("Waiting for review", { $context: "t3-flow run status" }),
    variant: "warning",
  },
  COMPLETED: { label: msg("Completed", { $context: "t3-flow run status" }), variant: "success" },
  FAILED: { label: msg("Failed", { $context: "t3-flow run status" }), variant: "error" },
  CANCELLED: { label: msg("Cancelled", { $context: "t3-flow run status" }), variant: "error" },
};

const RISK_LEVEL_PRESENTATION: Record<
  ApprovalRecord["riskLevel"],
  { readonly label: string; readonly variant: BadgeVariant }
> = {
  low: { label: msg("Low risk", { $context: "t3-flow approval risk" }), variant: "secondary" },
  medium: { label: msg("Medium risk", { $context: "t3-flow approval risk" }), variant: "warning" },
  high: { label: msg("High risk", { $context: "t3-flow approval risk" }), variant: "error" },
};

const APPROVAL_KIND_LABELS: Record<ApprovalRecord["kind"], string> = {
  gate_approval: msg("Gate approval", { $context: "t3-flow approval kind" }),
  conflict: msg("Merge conflict", { $context: "t3-flow approval kind" }),
  circuit_breaker: msg("Circuit breaker", { $context: "t3-flow approval kind" }),
  decision: msg("Decision", { $context: "t3-flow approval kind" }),
  failure: msg("Failure recovery", { $context: "t3-flow approval kind" }),
};

const NODE_KIND_PRESENTATION: Record<
  NodeKind,
  { readonly label: string; readonly Icon: LucideIcon }
> = {
  task: { label: msg("Task", { $context: "t3-flow node kind" }), Icon: CheckCircle2Icon },
  selector: { label: msg("Selector", { $context: "t3-flow node kind" }), Icon: LayersIcon },
  conflict_resolver: {
    label: msg("Conflict resolver", { $context: "t3-flow node kind" }),
    Icon: WrenchIcon,
  },
  review: { label: msg("Review", { $context: "t3-flow node kind" }), Icon: ShieldCheckIcon },
};

const DAEMON_STATE_PRESENTATION: Record<
  T3FlowDaemonStatus["state"],
  { readonly label: string; readonly variant: BadgeVariant }
> = {
  running: {
    label: msg("Daemon running", { $context: "t3-flow daemon status" }),
    variant: "success",
  },
  starting: {
    label: msg("Daemon starting", { $context: "t3-flow daemon status" }),
    variant: "info",
  },
  stopped: {
    label: msg("Daemon stopped", { $context: "t3-flow daemon status" }),
    variant: "secondary",
  },
  backoff: {
    label: msg("Daemon restarting", { $context: "t3-flow daemon status" }),
    variant: "warning",
  },
  unavailable: {
    label: msg("Daemon unavailable", { $context: "t3-flow daemon status" }),
    variant: "error",
  },
};

const DAEMON_UNAVAILABLE_REASONS: Record<
  NonNullable<T3FlowDaemonStatus["unavailableReason"]>,
  string
> = {
  cli_not_found: msg("The t3-flow CLI could not be found on this environment."),
  node_version: msg("Node.js version does not meet the t3-flow daemon requirement."),
  locked_by_other_instance: msg("The t3-flow daemon is locked by another running instance."),
  start_failed: msg("The t3-flow daemon failed to start."),
  ready_timeout: msg("The t3-flow daemon timed out before becoming ready."),
  protocol_mismatch: msg("The t3-flow daemon protocol version does not match this server."),
  crashed: msg("The t3-flow daemon exited unexpectedly."),
};

const QUIESCENCE_LABELS: Record<T3FlowRunDetailResult["quiescence"]["kind"], string> = {
  not_quiescent: msg("Active", { $context: "t3-flow quiescence" }),
  ready_to_finalize: msg("Ready to finalize", { $context: "t3-flow quiescence" }),
  stalled_incomplete: msg("Stalled", { $context: "t3-flow quiescence" }),
};

export function nodeStatePresentation(state: NodeState, resolve: MessageResolver) {
  const entry = NODE_STATE_PRESENTATION[state];
  return { label: resolve(entry.label), variant: entry.variant };
}

export function runStatusPresentation(status: EffectiveRunStatus, resolve: MessageResolver) {
  const entry = RUN_STATUS_PRESENTATION[status];
  return { label: resolve(entry.label), variant: entry.variant };
}

export function riskLevelPresentation(
  riskLevel: ApprovalRecord["riskLevel"],
  resolve: MessageResolver,
) {
  const entry = RISK_LEVEL_PRESENTATION[riskLevel];
  return { label: resolve(entry.label), variant: entry.variant };
}

export function approvalKindLabel(kind: ApprovalRecord["kind"], resolve: MessageResolver): string {
  return resolve(APPROVAL_KIND_LABELS[kind]);
}

export function nodeKindPresentation(kind: NodeKind, resolve: MessageResolver) {
  const entry = NODE_KIND_PRESENTATION[kind];
  return { label: resolve(entry.label), Icon: entry.Icon };
}

export function daemonStatusPresentation(
  status: T3FlowDaemonStatus | null,
  resolve: MessageResolver,
) {
  if (!status) {
    return {
      label: resolve(msg("Connecting", { $context: "t3-flow daemon status" })),
      variant: "secondary" as BadgeVariant,
      reasonText: null,
    };
  }
  const entry = DAEMON_STATE_PRESENTATION[status.state];
  return {
    label: resolve(entry.label),
    variant: entry.variant,
    reasonText: status.unavailableReason
      ? resolve(DAEMON_UNAVAILABLE_REASONS[status.unavailableReason])
      : null,
  };
}

export function quiescenceLabel(
  kind: T3FlowRunDetailResult["quiescence"]["kind"],
  resolve: MessageResolver,
): string {
  return resolve(QUIESCENCE_LABELS[kind]);
}

export function formatShortSha(sha: string | null | undefined): string {
  return sha ? sha.slice(0, 8) : "-";
}

export function formatTimestamp(epochMs: number): string {
  return new Date(epochMs).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}
