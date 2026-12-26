import type { T3FlowDaemonStatus, T3FlowRunDetailResult } from "@t3tools/contracts/t3Flow";
import { msg, type Msg } from "gt-react";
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

type MessageText = string | Msg;

const NODE_STATE_PRESENTATION: Record<
  NodeState,
  { readonly label: MessageText; readonly variant: BadgeVariant }
> = {
  PENDING: { label: msg({ context: "t3-flow node state" })`Pending`, variant: "secondary" },
  SYNTHESIZING_BASE: {
    label: msg({ context: "t3-flow node state" })`Synthesizing base`,
    variant: "info",
  },
  RESOLVING_CONFLICT: {
    label: msg({ context: "t3-flow node state" })`Resolving conflict`,
    variant: "warning",
  },
  PREPARING_WT: {
    label: msg({ context: "t3-flow node state" })`Preparing worktree`,
    variant: "info",
  },
  RUNNING: { label: msg({ context: "t3-flow node state" })`Running`, variant: "info" },
  SNAPSHOTTING: {
    label: msg({ context: "t3-flow node state" })`Snapshotting`,
    variant: "info",
  },
  GATE_CHECKING: {
    label: msg({ context: "t3-flow node state" })`Checking gates`,
    variant: "info",
  },
  ACCEPTING: { label: msg({ context: "t3-flow node state" })`Accepting`, variant: "info" },
  RETRY_PENDING: {
    label: msg({ context: "t3-flow node state" })`Retry pending`,
    variant: "warning",
  },
  WAITING_HUMAN: {
    label: msg({ context: "t3-flow node state" })`Waiting for review`,
    variant: "warning",
  },
  ACCEPTED: { label: msg({ context: "t3-flow node state" })`Accepted`, variant: "success" },
  STALE: { label: msg({ context: "t3-flow node state" })`Stale`, variant: "outline" },
  CANCELLED: { label: msg({ context: "t3-flow node state" })`Cancelled`, variant: "error" },
};

const RUN_STATUS_PRESENTATION: Record<
  EffectiveRunStatus,
  { readonly label: MessageText; readonly variant: BadgeVariant }
> = {
  RUNNING: { label: msg({ context: "t3-flow run status" })`Running`, variant: "info" },
  PAUSED: { label: msg({ context: "t3-flow run status" })`Paused`, variant: "secondary" },
  WAITING_HUMAN: {
    label: msg({ context: "t3-flow run status" })`Waiting for review`,
    variant: "warning",
  },
  COMPLETED: { label: msg({ context: "t3-flow run status" })`Completed`, variant: "success" },
  FAILED: { label: msg({ context: "t3-flow run status" })`Failed`, variant: "error" },
  CANCELLED: { label: msg({ context: "t3-flow run status" })`Cancelled`, variant: "error" },
};

const RISK_LEVEL_PRESENTATION: Record<
  ApprovalRecord["riskLevel"],
  { readonly label: MessageText; readonly variant: BadgeVariant }
> = {
  low: { label: msg({ context: "t3-flow approval risk" })`Low risk`, variant: "secondary" },
  medium: { label: msg({ context: "t3-flow approval risk" })`Medium risk`, variant: "warning" },
  high: { label: msg({ context: "t3-flow approval risk" })`High risk`, variant: "error" },
};

const APPROVAL_KIND_LABELS: Record<ApprovalRecord["kind"], MessageText> = {
  gate_approval: msg({ context: "t3-flow approval kind" })`Gate approval`,
  conflict: msg({ context: "t3-flow approval kind" })`Merge conflict`,
  circuit_breaker: msg({ context: "t3-flow approval kind" })`Circuit breaker`,
  decision: msg({ context: "t3-flow approval kind" })`Decision`,
  failure: msg({ context: "t3-flow approval kind" })`Failure recovery`,
};

const NODE_KIND_PRESENTATION: Record<
  NodeKind,
  { readonly label: MessageText; readonly Icon: LucideIcon }
> = {
  task: { label: msg({ context: "t3-flow node kind" })`Task`, Icon: CheckCircle2Icon },
  selector: { label: msg({ context: "t3-flow node kind" })`Selector`, Icon: LayersIcon },
  conflict_resolver: {
    label: msg({ context: "t3-flow node kind" })`Conflict resolver`,
    Icon: WrenchIcon,
  },
  review: { label: msg({ context: "t3-flow node kind" })`Review`, Icon: ShieldCheckIcon },
};

const DAEMON_STATE_PRESENTATION: Record<
  T3FlowDaemonStatus["state"],
  { readonly label: MessageText; readonly variant: BadgeVariant }
> = {
  running: {
    label: msg({ context: "t3-flow daemon status" })`Daemon running`,
    variant: "success",
  },
  starting: {
    label: msg({ context: "t3-flow daemon status" })`Daemon starting`,
    variant: "info",
  },
  stopped: {
    label: msg({ context: "t3-flow daemon status" })`Daemon stopped`,
    variant: "secondary",
  },
  backoff: {
    label: msg({ context: "t3-flow daemon status" })`Daemon restarting`,
    variant: "warning",
  },
  unavailable: {
    label: msg({ context: "t3-flow daemon status" })`Daemon unavailable`,
    variant: "error",
  },
};

const DAEMON_UNAVAILABLE_REASONS: Record<
  NonNullable<T3FlowDaemonStatus["unavailableReason"]>,
  MessageText
> = {
  cli_not_found: msg("The t3-flow CLI could not be found on this environment."),
  node_version: msg("Node.js version does not meet the t3-flow daemon requirement."),
  locked_by_other_instance: msg("The t3-flow daemon is locked by another running instance."),
  start_failed: msg("The t3-flow daemon failed to start."),
  ready_timeout: msg("The t3-flow daemon timed out before becoming ready."),
  protocol_mismatch: msg("The t3-flow daemon protocol version does not match this server."),
  crashed: msg("The t3-flow daemon exited unexpectedly."),
};

const QUIESCENCE_LABELS: Record<T3FlowRunDetailResult["quiescence"]["kind"], MessageText> = {
  not_quiescent: msg({ context: "t3-flow quiescence" })`Active`,
  ready_to_finalize: msg({ context: "t3-flow quiescence" })`Ready to finalize`,
  stalled_incomplete: msg({ context: "t3-flow quiescence" })`Stalled`,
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
      label: resolve(msg({ context: "t3-flow daemon status" })`Connecting`),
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
