import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { formatT3FlowDurationMs, formatT3FlowMicroUsd } from "@t3tools/client-runtime/state/t3Flow";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EditorId } from "@t3tools/contracts/editor";
import type { T3FlowRunDetailResult } from "@t3tools/contracts/t3Flow";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { AlertCircleIcon, BanIcon, CheckIcon, CopyIcon, RotateCcwIcon } from "lucide-react";
import { useState } from "react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useEnvironmentQuery } from "~/state/query";
import { t3FlowEnvironment } from "~/state/t3Flow";
import { useAtomCommand } from "~/state/use-atom-command";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { ScrollArea } from "../ui/scroll-area";
import { Sheet, SheetDescription, SheetHeader, SheetPopup, SheetTitle } from "../ui/sheet";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { T3FlowApprovalActions } from "./T3FlowApprovalActions";
import {
  formatShortSha,
  formatTimestamp,
  nodeKindPresentation,
  nodeStatePresentation,
} from "./t3FlowPresentation";

type InspectorSubTab = "attempts" | "diff" | "artifacts" | "fanout";

function ShaChip({ label, sha }: { readonly label: string; readonly sha: string | null }) {
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: {
      target: "git-sha",
      unavailableMessage: msg("Clipboard API is unavailable while copying commit SHA."),
      failureMessage: msg("Failed to copy commit SHA to the clipboard."),
    },
  });

  if (!sha) {
    return (
      <span className="inline-flex items-center gap-1 rounded border bg-muted/30 px-2 py-0.5 text-xs text-muted-foreground">
        <span>{label}:</span>
        <span className="font-mono">-</span>
      </span>
    );
  }

  return (
    <Button size="xs" variant="outline" onClick={() => copyToClipboard(sha)}>
      <span className="text-muted-foreground">{label}:</span>
      <span className="font-mono">{formatShortSha(sha)}</span>
      {isCopied ? <CheckIcon className="size-3 text-success" /> : <CopyIcon className="size-3" />}
    </Button>
  );
}

function NodeDiffTab({
  environmentId,
  runId,
  nodeId,
}: {
  readonly environmentId: EnvironmentId;
  readonly runId: string;
  readonly nodeId: string;
}) {
  const messages = useMessages();
  const diffQuery = useEnvironmentQuery(
    t3FlowEnvironment.getNodeDiff({ environmentId, input: { runId, nodeId } }),
    messages,
  );

  if (diffQuery.data === null && diffQuery.isPending) {
    return (
      <div className="flex items-center justify-center py-8">
        <Spinner size="md" />
      </div>
    );
  }

  if (diffQuery.data === null && diffQuery.error) {
    return (
      <Alert variant="error">
        <AlertCircleIcon />
        <AlertTitle>
          <T>Could not load diff</T>
        </AlertTitle>
        <AlertDescription>{diffQuery.error}</AlertDescription>
        <AlertAction>
          <Button size="xs" variant="outline" onClick={diffQuery.refresh}>
            <T>Retry</T>
          </Button>
        </AlertAction>
      </Alert>
    );
  }

  const diff = diffQuery.data;
  if (!diff || !diff.available) {
    return (
      <p className="rounded-lg border bg-muted/20 p-3 text-xs text-muted-foreground">
        <T>No git diff is available for this node yet.</T>
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      {diff.truncated ? (
        <Alert variant="warning">
          <AlertCircleIcon />
          <AlertTitle>
            <T>Diff truncated</T>
          </AlertTitle>
          <AlertDescription>
            <T>
              Total diff size is <Var>{diff.totalBytes}</Var> bytes; displaying truncated patch.
            </T>
          </AlertDescription>
        </Alert>
      ) : null}

      {diff.files.length > 0 ? (
        <div className="flex flex-col gap-1 rounded-lg border bg-card p-2.5 text-xs">
          {diff.files.map((file) => (
            <div key={file.path} className="flex items-center justify-between gap-2">
              <span className="min-w-0 truncate font-mono text-foreground">{file.path}</span>
              <span className="shrink-0 font-mono">
                {file.binary ? (
                  <Badge size="sm" variant="secondary">
                    <T>Binary</T>
                  </Badge>
                ) : (
                  <>
                    <span className="text-success-foreground">+{file.added ?? 0}</span>{" "}
                    <span className="text-destructive-foreground">-{file.deleted ?? 0}</span>
                  </>
                )}
              </span>
            </div>
          ))}
        </div>
      ) : null}

      <pre className="max-h-96 overflow-auto rounded-lg border bg-muted/30 p-3 font-mono text-xs whitespace-pre text-foreground">
        {diff.patch || ""}
      </pre>
    </div>
  );
}

function NodeArtifactsTab({
  environmentId,
  runId,
  artifacts,
}: {
  readonly environmentId: EnvironmentId;
  readonly runId: string;
  readonly artifacts: ReadonlyArray<{
    readonly id: string;
    readonly kind: string;
    readonly attemptNo: number | null;
    readonly byteLength: number;
    readonly truncated: boolean;
    readonly createdAt: number;
  }>;
}) {
  const messages = useMessages();
  const [selectedArtifactId, setSelectedArtifactId] = useState<string | null>(null);
  const artifactQuery = useEnvironmentQuery(
    selectedArtifactId
      ? t3FlowEnvironment.getArtifact({
          environmentId,
          input: { runId, artifactId: selectedArtifactId },
        })
      : null,
    messages,
  );

  if (artifacts.length === 0) {
    return (
      <p className="rounded-lg border bg-muted/20 p-3 text-xs text-muted-foreground">
        <T>No artifacts recorded for this node.</T>
      </p>
    );
  }

  const loaded = artifactQuery.data?.artifact ?? null;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1.5">
        {artifacts.map((art) => (
          <div
            key={art.id}
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-card p-2.5 text-xs"
          >
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <Badge size="sm" variant="outline">
                <span className="font-mono">{art.kind}</span>
              </Badge>
              {art.attemptNo !== null ? (
                <span className="font-mono text-muted-foreground">
                  <T>
                    attempt #<Var>{art.attemptNo}</Var>
                  </T>
                </span>
              ) : null}
              <span className="font-mono text-muted-foreground">{art.byteLength} B</span>
              {art.truncated ? (
                <Badge size="sm" variant="warning">
                  <T>Truncated</T>
                </Badge>
              ) : null}
              <span className="text-muted-foreground">{formatTimestamp(art.createdAt)}</span>
            </div>
            <Button
              size="xs"
              variant={selectedArtifactId === art.id ? "secondary" : "outline"}
              onClick={() => setSelectedArtifactId(art.id)}
            >
              <T>View</T>
            </Button>
          </div>
        ))}
      </div>

      {selectedArtifactId ? (
        artifactQuery.isPending && !loaded ? (
          <div className="flex items-center justify-center py-6">
            <Spinner size="sm" />
          </div>
        ) : artifactQuery.error ? (
          <Alert variant="error">
            <AlertCircleIcon />
            <AlertTitle>
              <T>Could not load artifact</T>
            </AlertTitle>
            <AlertDescription>{artifactQuery.error}</AlertDescription>
          </Alert>
        ) : loaded ? (
          <div className="flex flex-col gap-2">
            {loaded.truncated ? (
              <Alert variant="warning">
                <AlertCircleIcon />
                <AlertTitle>
                  <T>Artifact content truncated at 256 KiB</T>
                </AlertTitle>
                <AlertDescription>
                  <T>
                    Full artifact size is <Var>{loaded.byteLength}</Var> bytes.
                  </T>
                </AlertDescription>
              </Alert>
            ) : null}
            <pre className="max-h-96 overflow-auto rounded-lg border bg-muted/30 p-3 font-mono text-xs whitespace-pre-wrap break-words text-foreground">
              {loaded.contentText}
            </pre>
          </div>
        ) : null
      ) : null}
    </div>
  );
}

function NodeInspectorContent({
  environmentId,
  runId,
  nodeId,
  repoPath,
  auxWorktrees,
  isLocalEnvironment,
  availableEditors,
  onCompareSelector,
}: {
  readonly environmentId: EnvironmentId;
  readonly runId: string;
  readonly nodeId: string;
  readonly repoPath: string;
  readonly auxWorktrees: T3FlowRunDetailResult["auxWorktrees"];
  readonly isLocalEnvironment: boolean;
  readonly availableEditors: readonly EditorId[];
  readonly onCompareSelector: (nodeId: string) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [subTab, setSubTab] = useState<InspectorSubTab>("attempts");
  const [confirmAction, setConfirmAction] = useState<"cancel" | "reopen" | null>(null);
  const [isMutating, setIsMutating] = useState(false);

  const nodeQuery = useEnvironmentQuery(
    t3FlowEnvironment.getNode({ environmentId, input: { runId, nodeId } }),
    messages,
  );
  const canCancel = useAtomValue(t3FlowEnvironment.cancelNode.permissionAtom(environmentId));
  const canReopen = useAtomValue(t3FlowEnvironment.reopenNode.permissionAtom(environmentId));
  const cancelNode = useAtomCommand(t3FlowEnvironment.cancelNode, { reportFailure: false });
  const reopenNode = useAtomCommand(t3FlowEnvironment.reopenNode, { reportFailure: false });

  if (nodeQuery.data === null && nodeQuery.isPending) {
    return (
      <div className="flex items-center justify-center py-12">
        <Spinner size="md" />
      </div>
    );
  }

  if (nodeQuery.data === null && nodeQuery.error) {
    return (
      <div className="p-6">
        <Alert variant="error">
          <AlertCircleIcon />
          <AlertTitle>
            <T>Could not load node</T>
          </AlertTitle>
          <AlertDescription>{nodeQuery.error}</AlertDescription>
          <AlertAction>
            <Button size="xs" variant="outline" onClick={nodeQuery.refresh}>
              <T>Retry</T>
            </Button>
          </AlertAction>
        </Alert>
      </div>
    );
  }

  const detail = nodeQuery.data;
  if (!detail) return null;

  const { node, attempts, auxRuns, artifacts, stagedFanoutPlans, pendingApproval } = detail;
  const stateInfo = nodeStatePresentation(node.state, messages);
  const kindInfo = nodeKindPresentation(node.nodeKind, messages);
  const manualAuxWorktree = auxWorktrees.find(
    (wt) =>
      wt.nodeId === node.id &&
      wt.purpose === "conflict_tier3_manual" &&
      wt.status !== "released" &&
      wt.worktreePath !== null,
  );
  const conflictWorktreePath = manualAuxWorktree?.worktreePath ?? null;
  const title =
    node.spec && typeof node.spec === "object" && typeof node.spec.title === "string"
      ? node.spec.title
      : node.id;

  const handleConfirmMutation = async () => {
    if (!confirmAction) return;
    setIsMutating(true);
    const result =
      confirmAction === "cancel"
        ? await cancelNode({ environmentId, input: { runId, nodeId } })
        : await reopenNode({ environmentId, input: { runId, nodeId } });
    setIsMutating(false);

    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: confirmAction === "cancel" ? gt`Could not cancel node` : gt`Could not reopen node`,
        description: thrownErrorMessage(error, messages) ?? gt`The node request failed.`,
      });
      return;
    }

    setConfirmAction(null);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <SheetHeader>
        <div className="flex flex-wrap items-center gap-2 pr-8">
          <SheetTitle>
            <span className="truncate">{title}</span>
          </SheetTitle>
          <Badge size="sm" variant={stateInfo.variant}>
            {stateInfo.label}
          </Badge>
          <Badge size="sm" variant="secondary">
            {kindInfo.label}
          </Badge>
        </div>
        <SheetDescription>
          <span className="font-mono text-xs">
            {node.id}
            {node.providerId
              ? ` · ${node.providerId}${node.modelId ? `/${node.modelId}` : ""}`
              : ""}
          </span>
        </SheetDescription>
      </SheetHeader>

      <ScrollArea className="min-h-0 flex-1">
        <div className="flex flex-col gap-4 px-6 pb-6">
          <div className="flex flex-wrap items-center gap-2">
            <ShaChip label={gt`Base`} sha={node.baseSha} />
            <ShaChip label={gt`Candidate`} sha={node.candidateSha} />
            <ShaChip label={gt`Accepted`} sha={node.acceptedSha} />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="xs"
              variant="destructive-outline"
              disabled={
                !canCancel || node.state === "CANCELLED" || node.state === "ACCEPTED" || isMutating
              }
              onClick={() => setConfirmAction("cancel")}
            >
              <BanIcon className="size-3.5" />
              <T>Cancel Node</T>
            </Button>
            <Button
              size="xs"
              variant="outline"
              disabled={!canReopen || node.state === "PENDING" || isMutating}
              onClick={() => setConfirmAction("reopen")}
            >
              <RotateCcwIcon className="size-3.5" />
              <T>Reopen Node</T>
            </Button>
            {node.nodeKind === "selector" ? (
              <Button size="xs" variant="default" onClick={() => onCompareSelector(node.id)}>
                <T>Compare Variants</T>
              </Button>
            ) : null}
          </div>

          {node.stopReason ? (
            <Alert variant="warning">
              <AlertCircleIcon />
              <AlertTitle>
                <T>Stop reason</T>
              </AlertTitle>
              <AlertDescription>
                <span className="font-mono text-xs">{node.stopReason}</span>
              </AlertDescription>
            </Alert>
          ) : null}

          {node.allowedPaths.length > 0 ? (
            <div className="flex flex-col gap-1">
              <span className="text-xs font-medium text-muted-foreground">
                <T>Allowed paths</T>
              </span>
              <div className="flex flex-wrap gap-1">
                {node.allowedPaths.map((path) => (
                  <Badge key={path} size="sm" variant="outline">
                    <span className="font-mono">{path}</span>
                  </Badge>
                ))}
              </div>
            </div>
          ) : null}

          {pendingApproval ? (
            <div className="flex flex-col gap-2 rounded-xl border border-warning/40 bg-card p-3">
              <div className="text-xs font-semibold text-warning-foreground">
                <T>Pending approval</T>
              </div>
              <T3FlowApprovalActions
                environmentId={environmentId}
                runId={runId}
                approval={pendingApproval}
                conflictWorktreePath={conflictWorktreePath}
                isLocalEnvironment={isLocalEnvironment}
                availableEditors={availableEditors}
                repoPath={repoPath}
              />
            </div>
          ) : null}

          <ToggleGroup
            value={[subTab]}
            onValueChange={(next) => {
              const first = next[0] as InspectorSubTab | undefined;
              if (first) setSubTab(first);
            }}
          >
            <ToggleGroupItem value="attempts">
              <T>Attempts</T>
            </ToggleGroupItem>
            <ToggleGroupItem value="diff">
              <T>Diff</T>
            </ToggleGroupItem>
            <ToggleGroupItem value="artifacts">
              <T>Artifacts</T>
            </ToggleGroupItem>
            {stagedFanoutPlans.length > 0 ? (
              <ToggleGroupItem value="fanout">
                <T>Fan-Out Plans</T>
              </ToggleGroupItem>
            ) : null}
          </ToggleGroup>

          {subTab === "attempts" ? (
            <div className="flex flex-col gap-3">
              {attempts.length === 0 ? (
                <p className="rounded-lg border bg-muted/20 p-3 text-xs text-muted-foreground">
                  <T>No attempts recorded yet.</T>
                </p>
              ) : (
                attempts.map((attempt) => (
                  <div
                    key={attempt.attemptNo}
                    className="flex flex-col gap-2 rounded-lg border bg-card p-3 text-xs"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono font-semibold">#{attempt.attemptNo}</span>
                        <Badge size="sm" variant="outline">
                          {attempt.status}
                        </Badge>
                        <Badge size="sm" variant="secondary">
                          {attempt.retryMode}
                        </Badge>
                        {attempt.errorKind ? (
                          <Badge size="sm" variant="error">
                            {attempt.errorKind}
                          </Badge>
                        ) : null}
                      </div>
                      <span className="font-mono text-muted-foreground">
                        {formatT3FlowMicroUsd(attempt.costMicroUsd)}
                      </span>
                    </div>
                    <div className="flex flex-wrap gap-x-3 gap-y-1 font-mono text-muted-foreground">
                      <span>
                        {attempt.providerId}/{attempt.modelId}
                      </span>
                      <span>
                        <T>
                          in <Var>{attempt.tokensIn}</Var> (cached{" "}
                          <Var>{attempt.cachedTokensIn}</Var>) / out <Var>{attempt.tokensOut}</Var>
                        </T>
                      </span>
                      {attempt.finishedAt ? (
                        <span>
                          {formatT3FlowDurationMs(attempt.finishedAt - attempt.startedAt)}
                        </span>
                      ) : null}
                    </div>
                    {attempt.stopReason ? (
                      <div className="text-muted-foreground">{attempt.stopReason}</div>
                    ) : null}
                    {attempt.gateReport ? (
                      <pre className="max-h-48 overflow-auto rounded bg-muted/40 p-2 font-mono text-2xs text-foreground">
                        {JSON.stringify(attempt.gateReport, null, 2)}
                      </pre>
                    ) : null}
                  </div>
                ))
              )}

              {auxRuns.length > 0 ? (
                <div className="flex flex-col gap-2">
                  <h4 className="text-xs font-semibold text-muted-foreground">
                    <T>Auxiliary runs</T>
                  </h4>
                  {auxRuns.map((aux) => (
                    <div
                      key={aux.id}
                      className="flex flex-col gap-1.5 rounded-lg border bg-muted/20 p-2.5 text-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5">
                          <Badge size="sm" variant="secondary">
                            {aux.purpose}
                          </Badge>
                          <Badge size="sm" variant="outline">
                            {aux.status}
                          </Badge>
                          <span className="font-mono text-muted-foreground">
                            {aux.providerId}/{aux.modelId}
                          </span>
                        </div>
                        <span className="font-mono text-muted-foreground">
                          {formatT3FlowMicroUsd(aux.costMicroUsd)}
                        </span>
                      </div>
                      {aux.report ? (
                        <pre className="max-h-40 overflow-auto rounded bg-muted/40 p-2 font-mono text-2xs text-foreground">
                          {JSON.stringify(aux.report, null, 2)}
                        </pre>
                      ) : null}
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}

          {subTab === "diff" ? (
            <NodeDiffTab environmentId={environmentId} runId={runId} nodeId={nodeId} />
          ) : null}

          {subTab === "artifacts" ? (
            <NodeArtifactsTab environmentId={environmentId} runId={runId} artifacts={artifacts} />
          ) : null}

          {subTab === "fanout" ? (
            <div className="flex flex-col gap-2">
              {stagedFanoutPlans.map((plan) => (
                <div
                  key={`${plan.attemptNo}:${plan.childSeq}`}
                  className="flex flex-col gap-1.5 rounded-lg border bg-card p-3 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-foreground">{plan.title}</span>
                    <div className="flex items-center gap-1.5">
                      <Badge size="sm" variant="outline">
                        <span className="font-mono">{plan.childNodeId}</span>
                      </Badge>
                      <Badge size="sm" variant={plan.spawnRequested ? "success" : "secondary"}>
                        {plan.spawnRequested ? <T>Spawned</T> : <T>Staged</T>}
                      </Badge>
                    </div>
                  </div>
                  <p className="text-muted-foreground">{plan.prompt}</p>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      </ScrollArea>

      <AlertDialog
        open={confirmAction !== null}
        onOpenChange={(open) => {
          if (!open && !isMutating) setConfirmAction(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirmAction === "cancel" ? <T>Cancel node?</T> : <T>Reopen node?</T>}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirmAction === "cancel" ? (
                <T>
                  Cancel node{" "}
                  <code className="font-mono">
                    <Var>{node.id}</Var>
                  </code>{" "}
                  and stop any running attempts?
                </T>
              ) : (
                <T>
                  Reopen node{" "}
                  <code className="font-mono">
                    <Var>{node.id}</Var>
                  </code>
                  ? Downstream accepted nodes may become stale.
                </T>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" disabled={isMutating} />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant={confirmAction === "cancel" ? "destructive" : "default"}
              disabled={isMutating}
              onClick={() => void handleConfirmMutation()}
            >
              {isMutating ? <T>Working...</T> : <T>Confirm</T>}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
}

export function T3FlowNodeInspector({
  environmentId,
  runId,
  nodeId,
  repoPath,
  auxWorktrees,
  isLocalEnvironment,
  availableEditors,
  onClose,
  onCompareSelector,
}: {
  readonly environmentId: EnvironmentId;
  readonly runId: string;
  readonly nodeId: string | undefined;
  readonly repoPath: string;
  readonly auxWorktrees: T3FlowRunDetailResult["auxWorktrees"];
  readonly isLocalEnvironment: boolean;
  readonly availableEditors: readonly EditorId[];
  readonly onClose: () => void;
  readonly onCompareSelector: (nodeId: string) => void;
}) {
  return (
    <Sheet
      open={nodeId !== undefined}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <SheetPopup side="right" className="max-w-2xl">
        {nodeId !== undefined ? (
          <NodeInspectorContent
            environmentId={environmentId}
            runId={runId}
            nodeId={nodeId}
            repoPath={repoPath}
            auxWorktrees={auxWorktrees}
            isLocalEnvironment={isLocalEnvironment}
            availableEditors={availableEditors}
            onCompareSelector={onCompareSelector}
          />
        ) : null}
      </SheetPopup>
    </Sheet>
  );
}
