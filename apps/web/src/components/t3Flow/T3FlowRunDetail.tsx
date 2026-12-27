import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { formatT3FlowDurationMs, formatT3FlowMicroUsd } from "@t3tools/client-runtime/state/t3Flow";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EditorId } from "@t3tools/contracts/editor";
import { msg, part, plural, T, useGT, useMessages, Var } from "gt-react";
import {
  AlertCircleIcon,
  ArrowLeftIcon,
  BanIcon,
  CheckIcon,
  CopyIcon,
  GitBranchIcon,
  PauseIcon,
  PlayIcon,
} from "lucide-react";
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
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { T3FlowDagGraph } from "./T3FlowDagGraph";
import { T3FlowNodeInspector } from "./T3FlowNodeInspector";
import { T3FlowRunEventLog } from "./T3FlowRunEventLog";
import {
  approvalKindLabel,
  formatShortSha,
  formatTimestamp,
  quiescenceLabel,
  runStatusPresentation,
} from "./t3FlowPresentation";

export function T3FlowRunDetail({
  environmentId,
  runId,
  selectedNodeId,
  isLocalEnvironment,
  availableEditors,
  onBack,
  onSelectNode,
  onCompareSelector,
  onOpenAttention,
}: {
  readonly environmentId: EnvironmentId;
  readonly runId: string;
  readonly selectedNodeId: string | undefined;
  readonly isLocalEnvironment: boolean;
  readonly availableEditors: readonly EditorId[];
  readonly onBack: () => void;
  readonly onSelectNode: (nodeId: string | undefined) => void;
  readonly onCompareSelector: (nodeId: string) => void;
  readonly onOpenAttention: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [confirmCancelOpen, setConfirmCancelOpen] = useState(false);
  const [isMutating, setIsMutating] = useState(false);

  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: {
      target: "final-branch-ref",
      unavailableMessage: msg("Clipboard API is unavailable while copying branch ref."),
      failureMessage: msg("Failed to copy branch ref to the clipboard."),
    },
  });

  const runQuery = useEnvironmentQuery(
    t3FlowEnvironment.getRun({ environmentId, input: { runId } }),
    messages,
  );
  const canPause = useAtomValue(t3FlowEnvironment.pauseRun.permissionAtom(environmentId));
  const canUnpause = useAtomValue(t3FlowEnvironment.unpauseRun.permissionAtom(environmentId));
  const canResume = useAtomValue(t3FlowEnvironment.resumeRun.permissionAtom(environmentId));
  const canCancel = useAtomValue(t3FlowEnvironment.cancelRun.permissionAtom(environmentId));

  const pauseRun = useAtomCommand(t3FlowEnvironment.pauseRun, { reportFailure: false });
  const unpauseRun = useAtomCommand(t3FlowEnvironment.unpauseRun, { reportFailure: false });
  const resumeRun = useAtomCommand(t3FlowEnvironment.resumeRun, { reportFailure: false });
  const cancelRun = useAtomCommand(t3FlowEnvironment.cancelRun, { reportFailure: false });

  if (runQuery.data === null && runQuery.isPending) {
    return (
      <div className="flex items-center justify-center py-12">
        <Spinner size="md" />
      </div>
    );
  }

  if (runQuery.data === null && runQuery.error) {
    return (
      <div className="flex flex-col gap-3">
        <Button size="sm" variant="ghost" className="self-start" onClick={onBack}>
          <ArrowLeftIcon className="size-3.5" />
          <T>Back to runs</T>
        </Button>
        <Alert variant="error">
          <AlertCircleIcon />
          <AlertTitle>
            <T>Could not load run</T>
          </AlertTitle>
          <AlertDescription>{runQuery.error}</AlertDescription>
          <AlertAction>
            <Button size="xs" variant="outline" onClick={runQuery.refresh}>
              <T>Retry</T>
            </Button>
          </AlertAction>
        </Alert>
      </div>
    );
  }

  const detail = runQuery.data;
  if (!detail) return null;

  const {
    run,
    effectiveStatus,
    isActive,
    isQueued,
    lastError,
    quiescence,
    nodes,
    edges,
    approvals,
    auxWorktrees,
    finalBranchRef,
  } = detail;
  const statusInfo = runStatusPresentation(effectiveStatus, messages);
  const pendingApprovals = approvals.filter((approval) => approval.status === "PENDING");

  const runLifecycleAction = async (action: "pause" | "unpause" | "resume" | "cancel") => {
    setIsMutating(true);
    const result =
      action === "pause"
        ? await pauseRun({ environmentId, input: { runId } })
        : action === "unpause"
          ? await unpauseRun({ environmentId, input: { runId } })
          : action === "resume"
            ? await resumeRun({
                environmentId,
                input: { runId, ...(run.status === "PAUSED" ? { unpause: true } : {}) },
              })
            : await cancelRun({ environmentId, input: { runId } });
    setIsMutating(false);

    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Run action failed`,
        description: thrownErrorMessage(error, messages) ?? gt`The run command failed.`,
      });
      return;
    }

    if (action === "cancel") {
      setConfirmCancelOpen(false);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button size="sm" variant="ghost" onClick={onBack}>
          <ArrowLeftIcon className="size-3.5" />
          <T>Back to runs</T>
        </Button>

        <div className="flex flex-wrap items-center gap-2">
          {run.status === "RUNNING" ? (
            <Button
              size="sm"
              variant="outline"
              disabled={!canPause || isMutating}
              onClick={() => void runLifecycleAction("pause")}
            >
              <PauseIcon className="size-3.5" />
              <T>Pause</T>
            </Button>
          ) : null}

          {run.status === "PAUSED" ? (
            <Button
              size="sm"
              variant="outline"
              disabled={!canUnpause || isMutating}
              onClick={() => void runLifecycleAction("unpause")}
            >
              <PlayIcon className="size-3.5" />
              <T>Unpause</T>
            </Button>
          ) : null}

          {!isActive && !isQueued && (run.status === "RUNNING" || run.status === "PAUSED") ? (
            <Button
              size="sm"
              variant="default"
              disabled={!canResume || isMutating}
              onClick={() => void runLifecycleAction("resume")}
            >
              <PlayIcon className="size-3.5" />
              <T>Resume</T>
            </Button>
          ) : null}

          {run.status === "RUNNING" || run.status === "PAUSED" ? (
            <Button
              size="sm"
              variant="destructive-outline"
              disabled={!canCancel || isMutating}
              onClick={() => setConfirmCancelOpen(true)}
            >
              <BanIcon className="size-3.5" />
              <T>Cancel Run</T>
            </Button>
          ) : null}
        </div>
      </div>

      <section className="flex flex-col gap-3 rounded-xl border bg-card p-4">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-base font-semibold text-foreground">{run.workflowId}</h2>
          <Badge size="sm" variant={statusInfo.variant}>
            {statusInfo.label}
          </Badge>
          {(run.status === "RUNNING" || run.status === "PAUSED") &&
          (quiescence.kind !== "not_quiescent" || isActive) ? (
            <Badge size="sm" variant="secondary">
              {quiescenceLabel(quiescence.kind, messages)}
            </Badge>
          ) : null}
          <Badge size="sm" variant="outline">
            <span className="font-mono">{run.id}</span>
          </Badge>
          {isQueued ? (
            <Badge size="sm" variant="info">
              <T>Queued</T>
            </Badge>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted-foreground">
          <span className="truncate font-mono">{run.repoPath}</span>
          <span className="inline-flex items-center gap-1">
            <GitBranchIcon className="size-3.5" />
            <T>Target branch:</T>{" "}
            <code className="font-mono text-foreground">{run.targetBranch}</code>
            <span className="text-muted-foreground">({formatShortSha(run.baseSha)})</span>
          </span>
          <Badge size="sm" variant="outline">
            <T>User branch untouched</T>
          </Badge>
        </div>

        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs">
          {finalBranchRef ? (
            <div className="flex items-center gap-1.5">
              <span className="text-muted-foreground">
                <T>Final ref:</T>
              </span>
              <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-foreground">
                {finalBranchRef}
              </code>
              <Button size="xs" variant="outline" onClick={() => copyToClipboard(finalBranchRef)}>
                {isCopied ? (
                  <CheckIcon className="size-3 text-success" />
                ) : (
                  <CopyIcon className="size-3" />
                )}
                {isCopied ? <T>Copied</T> : <T>Copy</T>}
              </Button>
            </div>
          ) : null}

          <span className="font-mono text-muted-foreground">
            <T>Budget:</T> {formatT3FlowMicroUsd(run.spentMicroUsd)} /{" "}
            {formatT3FlowMicroUsd(run.budgetLimitMicroUsd)}
          </span>
          <span className="font-mono text-muted-foreground">
            <T>Wall time:</T> {formatT3FlowDurationMs(run.activeWallMs)}
          </span>
          <span className="text-muted-foreground">
            <T>Updated:</T> {formatTimestamp(run.updatedAt)}
          </span>
        </div>
      </section>

      {lastError ? (
        <Alert variant="error">
          <AlertCircleIcon />
          <AlertTitle>
            <T>Last daemon run error</T>
          </AlertTitle>
          <AlertDescription>
            <span className="font-mono text-xs">{lastError.message}</span>
            <span className="text-xs text-muted-foreground">{formatTimestamp(lastError.at)}</span>
          </AlertDescription>
        </Alert>
      ) : null}

      {pendingApprovals.length > 0 ? (
        <Alert variant="warning">
          <AlertCircleIcon />
          <AlertTitle>
            {gt`${plural(
              { count: pendingApprovals.length },
              {
                one: part`${{ count: pendingApprovals.length }} pending approval`,
                other: part`${{ count: pendingApprovals.length }} pending approvals`,
              },
            )}`}
          </AlertTitle>
          <AlertDescription>
            <div className="flex flex-wrap gap-1.5 pt-1">
              {pendingApprovals.map((approval) => (
                <Button
                  key={approval.id}
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    if (approval.nodeId) {
                      onSelectNode(approval.nodeId);
                    } else {
                      onOpenAttention();
                    }
                  }}
                >
                  <span>{approvalKindLabel(approval.kind, messages)}</span>
                  {approval.nodeId ? <span className="font-mono">({approval.nodeId})</span> : null}
                </Button>
              ))}
            </div>
          </AlertDescription>
        </Alert>
      ) : null}

      <T3FlowDagGraph
        nodes={nodes}
        edges={edges}
        approvals={approvals}
        selectedNodeId={selectedNodeId}
        onSelectNode={(nodeId) => onSelectNode(nodeId)}
        onCompareSelector={onCompareSelector}
      />

      <T3FlowRunEventLog environmentId={environmentId} runId={runId} />

      <T3FlowNodeInspector
        environmentId={environmentId}
        runId={runId}
        nodeId={selectedNodeId}
        repoPath={run.repoPath}
        auxWorktrees={auxWorktrees}
        isLocalEnvironment={isLocalEnvironment}
        availableEditors={availableEditors}
        onClose={() => onSelectNode(undefined)}
        onCompareSelector={onCompareSelector}
      />

      <AlertDialog
        open={confirmCancelOpen}
        onOpenChange={(open) => {
          if (!open && !isMutating) setConfirmCancelOpen(false);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>Cancel flow run?</T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>
                Stop all running attempts for{" "}
                <code className="font-mono">
                  <Var>{run.id}</Var>
                </code>{" "}
                and mark this run as cancelled?
              </T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" disabled={isMutating} />}>
              <T>Keep Running</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={!canCancel || isMutating}
              onClick={() => void runLifecycleAction("cancel")}
            >
              {isMutating ? <T>Cancelling...</T> : <T>Cancel Run</T>}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
}
