import * as Schema from "effect/Schema";

import { NonNegativeInt, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

const T3FlowDaemonState = Schema.Literals([
  "unavailable",
  "stopped",
  "starting",
  "running",
  "backoff",
]);
export type T3FlowDaemonState = typeof T3FlowDaemonState.Type;

const T3FlowDaemonUnavailableReason = Schema.Literals([
  "cli_not_found",
  "node_version",
  "locked_by_other_instance",
  "start_failed",
  "ready_timeout",
  "protocol_mismatch",
  "crashed",
]);
export type T3FlowDaemonUnavailableReason = typeof T3FlowDaemonUnavailableReason.Type;

const T3FlowDaemonCapabilities = Schema.Struct({
  canStartRuns: Schema.Boolean,
  canMutate: Schema.Boolean,
  canLiveApprove: Schema.Boolean,
});
export type T3FlowDaemonCapabilities = typeof T3FlowDaemonCapabilities.Type;

export const T3FlowDaemonStatus = Schema.Struct({
  state: T3FlowDaemonState,
  available: Schema.Boolean,
  running: Schema.Boolean,
  protocolVersion: Schema.NullOr(Schema.String),
  activeRunIds: Schema.Array(Schema.String),
  queuedRunIds: Schema.Array(Schema.String),
  capabilities: Schema.NullOr(T3FlowDaemonCapabilities),
  unavailableReason: Schema.NullOr(T3FlowDaemonUnavailableReason),
  retryAfterMs: Schema.NullOr(Schema.Int),
});
export type T3FlowDaemonStatus = typeof T3FlowDaemonStatus.Type;

const T3FlowErrorCode = Schema.Literals([
  "unavailable",
  "bad_request",
  "not_found",
  "conflict",
  "too_many_active_runs",
  "too_many_streams",
  "diff_too_large",
  "daemon_error",
  "protocol_mismatch",
]);
export type T3FlowErrorCode = typeof T3FlowErrorCode.Type;

export class T3FlowError extends Schema.TaggedError<T3FlowError>()("T3FlowError", {
  code: T3FlowErrorCode,
  statusCode: Schema.optionalKey(Schema.Int),
  daemonCode: Schema.optionalKey(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    const parts = [`t3-flow request failed (${this.code})`];
    if (this.statusCode !== undefined) parts.push(`HTTP ${this.statusCode}`);
    if (this.daemonCode !== undefined) parts.push(`daemon=${this.daemonCode}`);
    return parts.join(": ");
  }
}

const JsonObject = Schema.Record(Schema.String, Schema.Json);

const PersistedRunStatus = Schema.Literals([
  "RUNNING",
  "PAUSED",
  "COMPLETED",
  "FAILED",
  "CANCELLED",
]);

const EffectiveRunStatus = Schema.Literals([
  "RUNNING",
  "PAUSED",
  "WAITING_HUMAN",
  "COMPLETED",
  "FAILED",
  "CANCELLED",
]);

const NodeKind = Schema.Literals(["task", "selector", "conflict_resolver", "review"]);

const NodeState = Schema.Literals([
  "PENDING",
  "SYNTHESIZING_BASE",
  "RESOLVING_CONFLICT",
  "PREPARING_WT",
  "RUNNING",
  "SNAPSHOTTING",
  "GATE_CHECKING",
  "ACCEPTING",
  "RETRY_PENDING",
  "WAITING_HUMAN",
  "ACCEPTED",
  "STALE",
  "CANCELLED",
]);

const EdgeType = Schema.Literals(["hard_dep", "variant_of"]);
const ApprovalKind = Schema.Literals([
  "gate_approval",
  "conflict",
  "circuit_breaker",
  "decision",
  "failure",
]);
const ApprovalStatus = Schema.Literals(["PENDING", "RESOLVED", "EXPIRED"]);
const RiskLevel = Schema.Literals(["low", "medium", "high"]);
const RetryMode = Schema.Literals(["in_place", "clean"]);
const AttemptRetryMode = Schema.Literals(["initial", "in_place", "clean"]);
const AttemptStatus = Schema.Literals([
  "RUNNING",
  "COMPLETED",
  "FAILED",
  "QUOTA_LIMITED",
  "BUDGET_EXCEEDED",
  "TIMED_OUT",
  "CANCELLED",
  "CRASHED",
]);
const QuotaErrorKind = Schema.Literals(["rate_limit", "quota_exhausted", "auth"]);
const ProviderErrorKind = Schema.Literals([
  "rate_limit",
  "quota_exhausted",
  "auth",
  "overloaded",
  "transient_network",
  "context_limit",
  "invalid_request",
  "cli_crash",
  "unknown",
]);
const CostSource = Schema.Literals(["reported", "estimated", "unknown"]);
const BillingMode = Schema.Literals(["api", "subscription", "unknown"]);
const GitIntentKind = Schema.Literals([
  "synthesize_base",
  "conflict_pin",
  "delete_conflict_pin",
  "create_worktree",
  "remove_worktree",
  "snapshot_attempt",
  "accept_squash",
  "select_winner",
  "smart_rebase",
  "finalize_run",
]);
const GitIntentStatus = Schema.Literals(["pending", "done", "aborted"]);
const TerminalRequest = Schema.Literals(["cancel", "fail"]);
const CandidateOrigin = Schema.Literals(["squash", "smart_rebase"]);
const StaleOrigin = Schema.Literals(["reopened", "upstream"]);
const AuxRunPurpose = Schema.Literals(["review", "conflict_resolver", "risk_triage"]);
const AuxWorktreePurpose = Schema.Literals(["review", "conflict_tier2", "conflict_tier3_manual"]);
const AuxWorktreeStatus = Schema.Literals(["creating", "active", "released"]);
const WorkflowNodeKind = Schema.Literals(["task", "selector"]);
const QuiescenceKind = Schema.Literals([
  "not_quiescent",
  "ready_to_finalize",
  "stalled_incomplete",
]);

const RunRecord = Schema.Struct({
  id: Schema.String,
  runId8: Schema.String,
  instanceId: Schema.String,
  commonGitDir: Schema.String,
  repoPath: Schema.String,
  workflowId: Schema.String,
  targetBranch: Schema.String,
  baseSha: Schema.String,
  finalSha: Schema.NullOr(Schema.String),
  status: PersistedRunStatus,
  stopReason: Schema.NullOr(Schema.String),
  budgetLimitMicroUsd: NonNegativeInt,
  spentMicroUsd: NonNegativeInt,
  maxWallMs: Schema.NullOr(PositiveInt),
  activeWallMs: NonNegativeInt,
  stateVersion: NonNegativeInt,
  terminalRequest: Schema.NullOr(TerminalRequest),
  terminalRequestReason: Schema.NullOr(Schema.String),
  workflowSnapshot: Schema.optionalKey(Schema.NullOr(JsonObject)),
  workflowSourceBlobOid: Schema.optionalKey(Schema.NullOr(Schema.String)),
  createdAt: PositiveInt,
  updatedAt: PositiveInt,
});

const NodeRecord = Schema.Struct({
  runId: Schema.String,
  id: Schema.String,
  parentNodeId: Schema.NullOr(Schema.String),
  nodeKind: NodeKind,
  state: NodeState,
  stateVersion: NonNegativeInt,
  providerId: Schema.NullOr(Schema.String),
  modelId: Schema.NullOr(Schema.String),
  baseSha: Schema.NullOr(Schema.String),
  acceptedSha: Schema.NullOr(Schema.String),
  candidateSha: Schema.NullOr(Schema.String),
  candidateOrigin: Schema.NullOr(CandidateOrigin),
  candidateMetadata: Schema.optionalKey(Schema.NullOr(JsonObject)),
  worktreePath: Schema.NullOr(Schema.String),
  worktreeGitDir: Schema.NullOr(Schema.String),
  worktreeAdminId: Schema.NullOr(Schema.String),
  worktreeManagedPaths: Schema.Array(Schema.String),
  worktreeSparseExcludePaths: Schema.optionalKey(Schema.Array(Schema.String)),
  branchName: Schema.NullOr(Schema.String),
  allowedPaths: Schema.Array(Schema.String),
  allocatedResources: JsonObject,
  conflictState: Schema.NullOr(JsonObject),
  conflictPinSha: Schema.NullOr(Schema.String),
  attempt: NonNegativeInt,
  maxRetries: NonNegativeInt,
  lastErrorFp: Schema.NullOr(Schema.String),
  consecutiveErrorFpCount: NonNegativeInt,
  retryMode: Schema.NullOr(RetryMode),
  cancelRequested: Schema.Boolean,
  stopReason: Schema.NullOr(Schema.String),
  budgetLimitMicroUsd: Schema.NullOr(NonNegativeInt),
  spentMicroUsd: NonNegativeInt,
  timeoutMs: Schema.NullOr(PositiveInt),
  activeWallMs: NonNegativeInt,
  resumePolicy: Schema.NullOr(JsonObject),
  spec: Schema.optionalKey(Schema.NullOr(JsonObject)),
  generation: Schema.optionalKey(PositiveInt),
  staleOrigin: Schema.optionalKey(Schema.NullOr(StaleOrigin)),
  fanoutFrozen: Schema.optionalKey(Schema.Boolean),
  acceptedArtifacts: Schema.optionalKey(Schema.NullOr(JsonObject)),
  createdAt: PositiveInt,
  updatedAt: PositiveInt,
});

const NodeEdgeRecord = Schema.Struct({
  runId: Schema.String,
  fromNodeId: Schema.String,
  toNodeId: Schema.String,
  edgeType: EdgeType,
});

const NodeAttemptRecord = Schema.Struct({
  runId: Schema.String,
  nodeId: Schema.String,
  attemptNo: PositiveInt,
  retryMode: AttemptRetryMode,
  status: AttemptStatus,
  providerId: Schema.String,
  providerVersion: Schema.NullOr(Schema.String),
  providerSessionId: Schema.NullOr(Schema.String),
  modelId: Schema.String,
  startSha: Schema.String,
  endSha: Schema.NullOr(Schema.String),
  errorFingerprint: Schema.NullOr(Schema.String),
  errorKind: Schema.NullOr(ProviderErrorKind),
  gateReport: Schema.NullOr(JsonObject),
  stopReason: Schema.NullOr(Schema.String),
  tokensIn: NonNegativeInt,
  cachedTokensIn: NonNegativeInt,
  tokensOut: NonNegativeInt,
  costMicroUsd: NonNegativeInt,
  costSource: CostSource,
  billingMode: BillingMode,
  startedAt: PositiveInt,
  finishedAt: Schema.NullOr(PositiveInt),
  generation: Schema.optionalKey(PositiveInt),
  endedByDecision: Schema.optionalKey(Schema.Boolean),
  consumedArtifacts: Schema.optionalKey(Schema.NullOr(JsonObject)),
});

const AuxRunRecord = Schema.Struct({
  id: Schema.String,
  runId: Schema.String,
  nodeId: Schema.String,
  subjectAttemptNo: Schema.NullOr(PositiveInt),
  generation: PositiveInt,
  seq: PositiveInt,
  purpose: AuxRunPurpose,
  status: AttemptStatus,
  providerId: Schema.String,
  providerVersion: Schema.NullOr(Schema.String),
  providerSessionId: Schema.NullOr(Schema.String),
  modelId: Schema.String,
  errorKind: Schema.NullOr(ProviderErrorKind),
  report: Schema.NullOr(JsonObject),
  stopReason: Schema.NullOr(Schema.String),
  tokensIn: NonNegativeInt,
  cachedTokensIn: NonNegativeInt,
  tokensOut: NonNegativeInt,
  costMicroUsd: NonNegativeInt,
  costSource: CostSource,
  billingMode: BillingMode,
  startedAt: PositiveInt,
  finishedAt: Schema.NullOr(PositiveInt),
});

const AuxWorktreeRecord = Schema.Struct({
  id: Schema.String,
  runId: Schema.String,
  nodeId: Schema.String,
  purpose: AuxWorktreePurpose,
  status: AuxWorktreeStatus,
  nodeSlug: Schema.String,
  baseSha: Schema.String,
  worktreePath: Schema.NullOr(Schema.String),
  worktreeGitDir: Schema.NullOr(Schema.String),
  worktreeAdminId: Schema.NullOr(Schema.String),
  allocatedResources: JsonObject,
  sparseExcludePaths: Schema.optionalKey(Schema.Array(Schema.String)),
  createdAt: PositiveInt,
  updatedAt: PositiveInt,
  releasedAt: Schema.NullOr(PositiveInt),
});

const StagedFanoutSubtaskRecord = Schema.Struct({
  runId: Schema.String,
  parentNodeId: Schema.String,
  attemptNo: PositiveInt,
  childSeq: PositiveInt,
  childNodeId: Schema.String,
  title: Schema.String,
  prompt: Schema.String,
  allowedPaths: Schema.Array(Schema.String),
  dependsOn: Schema.Array(Schema.String),
  spec: JsonObject,
  spawnRequested: Schema.Boolean,
  createdAt: PositiveInt,
});

const ApprovalOption = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  description: Schema.optionalKey(Schema.String),
});

const ApprovalResolution = Schema.Struct({
  optionId: Schema.String,
  note: Schema.optionalKey(Schema.String),
  actor: Schema.optionalKey(Schema.String),
});

const ApprovalRecord = Schema.Struct({
  id: Schema.String,
  runId: Schema.String,
  nodeId: Schema.NullOr(Schema.String),
  kind: ApprovalKind,
  riskLevel: RiskLevel,
  summaryMd: Schema.String,
  options: Schema.Array(ApprovalOption),
  status: ApprovalStatus,
  resolution: Schema.NullOr(ApprovalResolution),
  createdAt: PositiveInt,
  resolvedAt: Schema.NullOr(PositiveInt),
});

const GitIntentRecord = Schema.Struct({
  id: Schema.String,
  runId: Schema.String,
  nodeId: Schema.NullOr(Schema.String),
  kind: GitIntentKind,
  status: GitIntentStatus,
  expectedStateVersion: NonNegativeInt,
  payload: JsonObject,
  createdAt: PositiveInt,
  updatedAt: PositiveInt,
});

const ArtifactRecord = Schema.Struct({
  id: Schema.String,
  runId: Schema.String,
  nodeId: Schema.NullOr(Schema.String),
  attemptNo: Schema.NullOr(PositiveInt),
  kind: Schema.String,
  contentText: Schema.String,
  contentSha256: Schema.String,
  byteLength: NonNegativeInt,
  truncated: Schema.Boolean,
  createdAt: PositiveInt,
});

const ArtifactMetadata = Schema.Struct({
  id: Schema.String,
  runId: Schema.String,
  nodeId: Schema.NullOr(Schema.String),
  kind: Schema.String,
  attemptNo: Schema.NullOr(PositiveInt),
  contentSha256: Schema.String,
  byteLength: NonNegativeInt,
  truncated: Schema.Boolean,
  createdAt: PositiveInt,
});

const ProviderCooldownRecord = Schema.Struct({
  providerId: Schema.String,
  authBucket: Schema.String,
  profileId: Schema.String,
  modelId: Schema.String,
  kind: QuotaErrorKind,
  expiresAt: PositiveInt,
  rawRetryAfterSec: Schema.NullOr(NonNegativeInt),
  reason: Schema.NullOr(Schema.String),
  updatedAt: PositiveInt,
});

const DaemonRunError = Schema.Struct({
  message: Schema.String,
  at: PositiveInt,
});

const QuiescenceReport = Schema.Struct({
  kind: QuiescenceKind,
  schedulableNodeIds: Schema.Array(Schema.String),
  activeNodeIds: Schema.Array(Schema.String),
  retryPendingNodeIds: Schema.Array(Schema.String),
  unsettledNodeIds: Schema.Array(Schema.String),
  unacceptedSinkIds: Schema.Array(Schema.String),
  pendingIntentCount: NonNegativeInt,
  pendingApprovalCount: NonNegativeInt,
});

const RunningAttemptRef = Schema.Struct({
  nodeId: Schema.String,
  attemptNo: PositiveInt,
});

const RequestTerminationResult = Schema.Union([
  Schema.Struct({
    outcome: Schema.Literal("terminated"),
    status: Schema.Literals(["CANCELLED", "FAILED"]),
    runningAttemptsToStop: Schema.Array(RunningAttemptRef),
    runningAuxRunIdsToStop: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
  Schema.Struct({
    outcome: Schema.Literal("draining"),
    pendingIntentIds: Schema.Array(Schema.String),
    runningAttemptsToStop: Schema.Array(RunningAttemptRef),
    runningAuxRunIdsToStop: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
]);

const CancelResult = Schema.Struct({
  cancelledNodeIds: Schema.Array(Schema.String),
  cancelRequestedNodeIds: Schema.Array(Schema.String),
  expiredApprovalIds: Schema.Array(Schema.String),
  resetSelectorIds: Schema.Array(Schema.String),
  runningAttemptsToStop: Schema.Array(RunningAttemptRef),
  runningAuxRunIdsToStop: Schema.optionalKey(Schema.Array(Schema.String)),
});

const ReopenResult = Schema.Struct({
  staleNodeIds: Schema.Array(Schema.String),
  resetSelectorIds: Schema.Array(Schema.String),
  expiredApprovalIds: Schema.Array(Schema.String),
  runningAttemptsToStop: Schema.Array(RunningAttemptRef),
  runningAuxRunIdsToStop: Schema.optionalKey(Schema.Array(Schema.String)),
});

const DiffFile = Schema.Struct({
  path: Schema.String,
  binary: Schema.Boolean,
  added: Schema.NullOr(NonNegativeInt),
  deleted: Schema.NullOr(NonNegativeInt),
});

const NodeDiffPayload = Schema.Struct({
  available: Schema.Boolean,
  baseSha: Schema.NullOr(Schema.String),
  targetSha: Schema.NullOr(Schema.String),
  files: Schema.Array(DiffFile),
  patch: Schema.String,
  truncated: Schema.Boolean,
  totalBytes: NonNegativeInt,
});

export const T3FlowStoredEvent = Schema.Struct({
  v: Schema.Literal(1),
  seq: PositiveInt,
  runId: Schema.String,
  nodeId: Schema.NullOr(Schema.String),
  attemptNo: Schema.NullOr(PositiveInt),
  ts: PositiveInt,
  type: Schema.String,
  payload: JsonObject,
});
export type T3FlowStoredEvent = typeof T3FlowStoredEvent.Type;

export const T3FlowGlobalStreamEvent = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("daemon.status"),
    status: T3FlowDaemonStatus,
  }),
  Schema.Struct({
    kind: Schema.Literal("snapshot"),
    activeRunIds: Schema.Array(Schema.String),
    queuedRunIds: Schema.Array(Schema.String),
    pendingApprovalCount: NonNegativeInt,
    runErrorCount: NonNegativeInt,
  }),
  Schema.Struct({
    kind: Schema.Literal("run.changed"),
    runId: Schema.String,
    seq: PositiveInt,
    eventType: Schema.String,
    nodeId: Schema.NullOr(Schema.String),
    ts: PositiveInt,
  }),
  Schema.Struct({
    kind: Schema.Literal("daemon.run.active"),
    runId: Schema.String,
    active: Schema.Boolean,
    queued: Schema.Boolean,
    ts: PositiveInt,
  }),
  Schema.Struct({
    kind: Schema.Literal("daemon.run.failed"),
    runId: Schema.String,
    ts: PositiveInt,
  }),
  Schema.Struct({
    kind: Schema.Literal("resync"),
    reason: Schema.String,
    ts: PositiveInt,
  }),
]);
export type T3FlowGlobalStreamEvent = typeof T3FlowGlobalStreamEvent.Type;

const T3_FLOW_GLOBAL_INVALIDATION_EVENT_TYPES = [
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

const GLOBAL_INVALIDATION_EVENT_TYPE_SET: ReadonlySet<string> = new Set(
  T3_FLOW_GLOBAL_INVALIDATION_EVENT_TYPES,
);

export function isT3FlowGlobalInvalidationEventType(eventType: string): boolean {
  return GLOBAL_INVALIDATION_EVENT_TYPE_SET.has(eventType);
}

/** After a `resync` event, clients refetch authoritative state and dedupe any subsequent stream events by `seq`. */
export const T3FlowRunStreamEvent = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("event"),
    event: T3FlowStoredEvent,
  }),
  Schema.Struct({
    kind: Schema.Literal("resync"),
    reason: Schema.String,
    lastSentSeq: Schema.NullOr(Schema.Int),
  }),
]);
export type T3FlowRunStreamEvent = typeof T3FlowRunStreamEvent.Type;

export const T3FlowStatusInput = Schema.Struct({});
export type T3FlowStatusInput = typeof T3FlowStatusInput.Type;

export const T3FlowListWorkflowsInput = Schema.Struct({
  repoPath: TrimmedNonEmptyString,
  commit: Schema.optionalKey(TrimmedNonEmptyString),
});
export type T3FlowListWorkflowsInput = typeof T3FlowListWorkflowsInput.Type;

const WorkflowSummaryNode = Schema.Struct({
  id: Schema.String,
  kind: WorkflowNodeKind,
  title: Schema.NullOr(Schema.String),
  dependsOn: Schema.Array(Schema.String),
  variants: Schema.Array(Schema.String),
  provider: Schema.NullOr(Schema.String),
});

const WorkflowListItem = Schema.Struct({
  name: Schema.String,
  path: Schema.String,
  format: Schema.Literals(["ts", "json"]),
  sourceBlobOid: Schema.NullOr(Schema.String),
  valid: Schema.Boolean,
  id: Schema.NullOr(Schema.String),
  description: Schema.NullOr(Schema.String),
  nodeCount: NonNegativeInt,
  nodes: Schema.Array(WorkflowSummaryNode),
  errors: Schema.Array(Schema.String),
});

export const T3FlowWorkflowListResult = Schema.Struct({
  repoPath: Schema.String,
  commonGitDir: Schema.String,
  commitSha: Schema.String,
  workflows: Schema.Array(WorkflowListItem),
});
export type T3FlowWorkflowListResult = typeof T3FlowWorkflowListResult.Type;

export const T3FlowListRunsInput = Schema.Struct({
  repoPath: Schema.optionalKey(TrimmedNonEmptyString),
  status: Schema.optionalKey(PersistedRunStatus),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
});
export type T3FlowListRunsInput = typeof T3FlowListRunsInput.Type;

const RunSummaryItem = Schema.Struct({
  ...RunRecord.fields,
  effectiveStatus: EffectiveRunStatus,
  pendingApprovalCount: NonNegativeInt,
  nodeCounts: Schema.Record(Schema.String, NonNegativeInt),
});

export const T3FlowListRunsResult = Schema.Struct({
  runs: Schema.Array(RunSummaryItem),
});
export type T3FlowListRunsResult = typeof T3FlowListRunsResult.Type;

export const T3FlowGetRunInput = Schema.Struct({
  runId: TrimmedNonEmptyString,
});
export type T3FlowGetRunInput = typeof T3FlowGetRunInput.Type;

export const T3FlowRunDetailResult = Schema.Struct({
  run: RunRecord,
  effectiveStatus: EffectiveRunStatus,
  isActive: Schema.Boolean,
  isQueued: Schema.Boolean,
  lastError: Schema.NullOr(DaemonRunError),
  quiescence: QuiescenceReport,
  nodes: Schema.Array(NodeRecord),
  edges: Schema.Array(NodeEdgeRecord),
  approvals: Schema.Array(ApprovalRecord),
  pendingIntents: Schema.Array(GitIntentRecord),
  auxWorktrees: Schema.Array(AuxWorktreeRecord),
  finalBranchRef: Schema.NullOr(Schema.String),
});
export type T3FlowRunDetailResult = typeof T3FlowRunDetailResult.Type;

export const T3FlowGetNodeInput = Schema.Struct({
  runId: TrimmedNonEmptyString,
  nodeId: TrimmedNonEmptyString,
});
export type T3FlowGetNodeInput = typeof T3FlowGetNodeInput.Type;

export const T3FlowNodeDetailResult = Schema.Struct({
  node: NodeRecord,
  attempts: Schema.Array(NodeAttemptRecord),
  auxRuns: Schema.Array(AuxRunRecord),
  artifacts: Schema.Array(ArtifactMetadata),
  stagedFanoutPlans: Schema.Array(StagedFanoutSubtaskRecord),
  pendingApproval: Schema.NullOr(ApprovalRecord),
});
export type T3FlowNodeDetailResult = typeof T3FlowNodeDetailResult.Type;

export const T3FlowGetNodeDiffInput = Schema.Struct({
  runId: TrimmedNonEmptyString,
  nodeId: TrimmedNonEmptyString,
});
export type T3FlowGetNodeDiffInput = typeof T3FlowGetNodeDiffInput.Type;

export const T3FlowNodeDiffResult = NodeDiffPayload;
export type T3FlowNodeDiffResult = typeof T3FlowNodeDiffResult.Type;

export const T3FlowGetSelectorCompareInput = Schema.Struct({
  runId: TrimmedNonEmptyString,
  nodeId: TrimmedNonEmptyString,
});
export type T3FlowGetSelectorCompareInput = typeof T3FlowGetSelectorCompareInput.Type;

const SelectorVariantComparison = Schema.Struct({
  node: NodeRecord,
  title: Schema.NullOr(Schema.String),
  latestAttempt: Schema.NullOr(NodeAttemptRecord),
  artifacts: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      kind: Schema.String,
      attemptNo: Schema.NullOr(PositiveInt),
      contentSha256: Schema.String,
      byteLength: NonNegativeInt,
      truncated: Schema.Boolean,
      createdAt: PositiveInt,
    }),
  ),
  diff: NodeDiffPayload,
});

export const T3FlowSelectorCompareResult = Schema.Struct({
  runId: Schema.String,
  selectorNode: NodeRecord,
  pendingApproval: Schema.NullOr(ApprovalRecord),
  allVariantsSettled: Schema.Boolean,
  winnerNodeId: Schema.NullOr(Schema.String),
  variants: Schema.Array(SelectorVariantComparison),
});
export type T3FlowSelectorCompareResult = typeof T3FlowSelectorCompareResult.Type;

export const T3FlowGetArtifactInput = Schema.Struct({
  runId: TrimmedNonEmptyString,
  artifactId: TrimmedNonEmptyString,
});
export type T3FlowGetArtifactInput = typeof T3FlowGetArtifactInput.Type;

export const T3FlowArtifactResult = Schema.Struct({
  artifact: ArtifactRecord,
});
export type T3FlowArtifactResult = typeof T3FlowArtifactResult.Type;

export const T3FlowGetAttentionInput = Schema.Struct({
  repoPath: Schema.optionalKey(TrimmedNonEmptyString),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
  startDaemon: Schema.optionalKey(Schema.Boolean),
});
export type T3FlowGetAttentionInput = typeof T3FlowGetAttentionInput.Type;

const AttentionItem = Schema.Struct({
  approval: ApprovalRecord,
  runId: Schema.String,
  workflowId: Schema.String,
  repoPath: Schema.String,
  targetBranch: Schema.String,
  runEffectiveStatus: EffectiveRunStatus,
  isRunActive: Schema.Boolean,
  isRunQueued: Schema.Boolean,
  nodeId: Schema.NullOr(Schema.String),
  nodeTitle: Schema.NullOr(Schema.String),
  nodeKind: Schema.NullOr(NodeKind),
  nodeState: Schema.NullOr(NodeState),
  conflictWorktreePath: Schema.NullOr(Schema.String),
  selectorVariantIds: Schema.Array(Schema.String),
});

const AttentionRunErrorItem = Schema.Struct({
  runId: Schema.String,
  workflowId: Schema.String,
  repoPath: Schema.String,
  targetBranch: Schema.String,
  runEffectiveStatus: EffectiveRunStatus,
  error: DaemonRunError,
});

export const T3FlowAttentionResult = Schema.Struct({
  items: Schema.Array(AttentionItem),
  runErrors: Schema.Array(AttentionRunErrorItem),
  activeRunIds: Schema.Array(Schema.String),
  queuedRunIds: Schema.Array(Schema.String),
});
export type T3FlowAttentionResult = typeof T3FlowAttentionResult.Type;

export const T3FlowListCooldownsInput = Schema.Struct({
  providerId: Schema.optionalKey(TrimmedNonEmptyString),
  profileId: Schema.optionalKey(Schema.String),
  modelId: Schema.optionalKey(Schema.String),
  includeExpired: Schema.optionalKey(Schema.Boolean),
});
export type T3FlowListCooldownsInput = typeof T3FlowListCooldownsInput.Type;

export const T3FlowCooldownListResult = Schema.Struct({
  cooldowns: Schema.Array(ProviderCooldownRecord),
});
export type T3FlowCooldownListResult = typeof T3FlowCooldownListResult.Type;

export const T3FlowSubscribeEventsInput = Schema.Struct({
  startDaemon: Schema.optionalKey(Schema.Boolean),
});
export type T3FlowSubscribeEventsInput = typeof T3FlowSubscribeEventsInput.Type;

export const T3FlowSubscribeRunEventsInput = Schema.Struct({
  runId: TrimmedNonEmptyString,
  afterSeq: Schema.optionalKey(NonNegativeInt),
});
export type T3FlowSubscribeRunEventsInput = typeof T3FlowSubscribeRunEventsInput.Type;

export const T3FlowStartRunInput = Schema.Struct({
  repoPath: TrimmedNonEmptyString,
  workflowName: TrimmedNonEmptyString,
  commit: Schema.optionalKey(TrimmedNonEmptyString),
  targetBranch: Schema.optionalKey(TrimmedNonEmptyString),
  defaultProviderTarget: Schema.optionalKey(TrimmedNonEmptyString),
  defaultReviewerTargets: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  maxCooldownWaitMs: Schema.optionalKey(NonNegativeInt),
  worktreeAddTimeoutMs: Schema.optionalKey(PositiveInt),
  checkoutWorkers: Schema.optionalKey(NonNegativeInt),
  autoStart: Schema.optionalKey(Schema.Boolean),
});
export type T3FlowStartRunInput = typeof T3FlowStartRunInput.Type;

export const T3FlowStartRunResult = Schema.Struct({
  ok: Schema.Literal(true),
  run: RunRecord,
  effectiveStatus: EffectiveRunStatus,
  isActive: Schema.Boolean,
  isQueued: Schema.Boolean,
  nodes: Schema.Array(NodeRecord),
  finalBranchRef: Schema.NullOr(Schema.String),
});
export type T3FlowStartRunResult = typeof T3FlowStartRunResult.Type;

export const T3FlowResumeRunInput = Schema.Struct({
  runId: TrimmedNonEmptyString,
  unpause: Schema.optionalKey(Schema.Boolean),
  defaultProviderTarget: Schema.optionalKey(TrimmedNonEmptyString),
  defaultReviewerTargets: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  maxCooldownWaitMs: Schema.optionalKey(NonNegativeInt),
  reason: Schema.optionalKey(Schema.String),
});
export type T3FlowResumeRunInput = typeof T3FlowResumeRunInput.Type;

export const T3FlowResumeRunResult = Schema.Struct({
  ok: Schema.Literal(true),
  run: RunRecord,
  effectiveStatus: EffectiveRunStatus,
  isActive: Schema.Boolean,
  isQueued: Schema.Boolean,
});
export type T3FlowResumeRunResult = typeof T3FlowResumeRunResult.Type;

export const T3FlowPauseRunInput = Schema.Struct({
  runId: TrimmedNonEmptyString,
  reason: Schema.optionalKey(Schema.String),
});
export type T3FlowPauseRunInput = typeof T3FlowPauseRunInput.Type;

export const T3FlowUnpauseRunInput = Schema.Struct({
  runId: TrimmedNonEmptyString,
  reason: Schema.optionalKey(Schema.String),
});
export type T3FlowUnpauseRunInput = typeof T3FlowUnpauseRunInput.Type;

export const T3FlowRunMutationResult = Schema.Struct({
  ok: Schema.Literal(true),
  run: RunRecord,
  effectiveStatus: EffectiveRunStatus,
});
export type T3FlowRunMutationResult = typeof T3FlowRunMutationResult.Type;

export const T3FlowCancelRunInput = Schema.Struct({
  runId: TrimmedNonEmptyString,
  reason: Schema.optionalKey(Schema.String),
});
export type T3FlowCancelRunInput = typeof T3FlowCancelRunInput.Type;

export const T3FlowCancelRunResult = Schema.Struct({
  ok: Schema.Literal(true),
  result: RequestTerminationResult,
  run: RunRecord,
  effectiveStatus: EffectiveRunStatus,
});
export type T3FlowCancelRunResult = typeof T3FlowCancelRunResult.Type;

export const T3FlowCancelNodeInput = Schema.Struct({
  runId: TrimmedNonEmptyString,
  nodeId: TrimmedNonEmptyString,
  reason: Schema.optionalKey(Schema.String),
});
export type T3FlowCancelNodeInput = typeof T3FlowCancelNodeInput.Type;

export const T3FlowCancelNodeResult = Schema.Struct({
  ok: Schema.Literal(true),
  result: CancelResult,
  node: Schema.NullOr(NodeRecord),
  run: RunRecord,
  effectiveStatus: EffectiveRunStatus,
});
export type T3FlowCancelNodeResult = typeof T3FlowCancelNodeResult.Type;

export const T3FlowReopenNodeInput = Schema.Struct({
  runId: TrimmedNonEmptyString,
  nodeId: TrimmedNonEmptyString,
  reason: Schema.optionalKey(Schema.String),
});
export type T3FlowReopenNodeInput = typeof T3FlowReopenNodeInput.Type;

export const T3FlowReopenNodeResult = Schema.Struct({
  ok: Schema.Literal(true),
  result: ReopenResult,
  node: Schema.NullOr(NodeRecord),
  run: RunRecord,
  effectiveStatus: EffectiveRunStatus,
});
export type T3FlowReopenNodeResult = typeof T3FlowReopenNodeResult.Type;

export const T3FlowResolveApprovalInput = Schema.Struct({
  runId: TrimmedNonEmptyString,
  approvalId: TrimmedNonEmptyString,
  optionId: TrimmedNonEmptyString,
  note: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(16_384))),
  allowEarlySelect: Schema.optionalKey(Schema.Boolean),
  acknowledgeUnstagedConflicts: Schema.optionalKey(Schema.Boolean),
});
export type T3FlowResolveApprovalInput = typeof T3FlowResolveApprovalInput.Type;

export const T3FlowResolveApprovalResult = Schema.Struct({
  ok: Schema.Literal(true),
  approval: ApprovalRecord,
  node: Schema.NullOr(NodeRecord),
  run: RunRecord,
  effectiveStatus: EffectiveRunStatus,
});
export type T3FlowResolveApprovalResult = typeof T3FlowResolveApprovalResult.Type;

export const T3FlowClearCooldownsInput = Schema.Struct({
  all: Schema.optionalKey(Schema.Boolean),
  providerId: Schema.optionalKey(TrimmedNonEmptyString),
  profileId: Schema.optionalKey(Schema.String),
  modelId: Schema.optionalKey(Schema.String),
});
export type T3FlowClearCooldownsInput = typeof T3FlowClearCooldownsInput.Type;

export const T3FlowClearCooldownsResult = Schema.Struct({
  ok: Schema.Literal(true),
  cleared: NonNegativeInt,
});
export type T3FlowClearCooldownsResult = typeof T3FlowClearCooldownsResult.Type;
