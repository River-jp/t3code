import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EditorId } from "@t3tools/contracts/editor";
import { T, useGT, useMessages } from "gt-react";
import { AlertCircleIcon, CheckCircle2Icon, LayersIcon } from "lucide-react";

import { useEnvironmentQuery } from "~/state/query";
import { t3FlowEnvironment } from "~/state/t3Flow";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Spinner } from "../ui/spinner";
import { T3FlowApprovalActions } from "./T3FlowApprovalActions";
import {
  approvalKindLabel,
  formatTimestamp,
  riskLevelPresentation,
  runStatusPresentation,
} from "./t3FlowPresentation";

export function T3FlowAttentionPanel({
  environmentId,
  isLocalEnvironment,
  availableEditors,
  daemonRunning,
  onInspectRun,
  onCompareVariants,
}: {
  readonly environmentId: EnvironmentId;
  readonly isLocalEnvironment: boolean;
  readonly availableEditors: readonly EditorId[];
  readonly daemonRunning: boolean;
  readonly onInspectRun: (runId: string, nodeId?: string) => void;
  readonly onCompareVariants: (runId: string, nodeId: string) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const attentionQuery = useEnvironmentQuery(
    daemonRunning
      ? t3FlowEnvironment.attention({ environmentId, input: { startDaemon: true } })
      : null,
    messages,
  );

  if (!daemonRunning) {
    return (
      <Empty size="compact">
        <EmptyMedia variant="icon">
          <AlertCircleIcon />
        </EmptyMedia>
        <EmptyHeader>
          <EmptyTitle>
            <T>Daemon is not running</T>
          </EmptyTitle>
          <EmptyDescription>
            <T>Start or reconnect the t3-flow daemon to view pending approvals and run errors.</T>
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }

  if (attentionQuery.data === null && attentionQuery.isPending) {
    return (
      <div className="flex items-center justify-center py-12">
        <Spinner size="md" />
      </div>
    );
  }

  if (attentionQuery.data === null && attentionQuery.error) {
    return (
      <Alert variant="error">
        <AlertCircleIcon />
        <AlertTitle>
          <T>Could not load attention queue</T>
        </AlertTitle>
        <AlertDescription>{attentionQuery.error}</AlertDescription>
        <AlertAction>
          <Button size="xs" variant="outline" onClick={attentionQuery.refresh}>
            <T>Retry</T>
          </Button>
        </AlertAction>
      </Alert>
    );
  }

  const items = attentionQuery.data?.items ?? [];
  const runErrors = attentionQuery.data?.runErrors ?? [];

  if (items.length === 0 && runErrors.length === 0) {
    return (
      <Empty size="compact">
        <EmptyMedia variant="icon">
          <CheckCircle2Icon />
        </EmptyMedia>
        <EmptyHeader>
          <EmptyTitle>
            <T>All caught up</T>
          </EmptyTitle>
          <EmptyDescription>
            <T>No pending approvals or fatal run errors require your attention.</T>
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      {runErrors.map((runError) => {
        const statusInfo = runStatusPresentation(runError.runEffectiveStatus, messages);
        return (
          <Alert key={`${runError.runId}:${runError.error.at}`} variant="error">
            <AlertCircleIcon />
            <AlertTitle>
              <div className="flex flex-wrap items-center gap-2">
                <span>{runError.workflowId}</span>
                <Badge size="sm" variant={statusInfo.variant}>
                  {statusInfo.label}
                </Badge>
                <Badge size="sm" variant="outline">
                  <span className="font-mono">{runError.runId}</span>
                </Badge>
                <span className="text-xs font-normal text-muted-foreground">
                  {formatTimestamp(runError.error.at)}
                </span>
              </div>
            </AlertTitle>
            <AlertDescription>
              <p className="font-mono text-xs break-words">{runError.error.message}</p>
            </AlertDescription>
            <AlertAction>
              <Button size="xs" variant="outline" onClick={() => onInspectRun(runError.runId)}>
                <T>Inspect Run</T>
              </Button>
            </AlertAction>
          </Alert>
        );
      })}

      {items.map((item) => {
        const risk = riskLevelPresentation(item.approval.riskLevel, messages);
        const runStatus = runStatusPresentation(item.runEffectiveStatus, messages);
        const showCompare =
          item.nodeId !== null &&
          (item.nodeKind === "selector" || item.selectorVariantIds.length > 0);
        return (
          <section
            key={item.approval.id}
            className="flex flex-col gap-3 rounded-xl border bg-card p-4 shadow-xs"
          >
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <Badge size="sm" variant={risk.variant}>
                  {risk.label}
                </Badge>
                <Badge size="sm" variant="secondary">
                  {approvalKindLabel(item.approval.kind, messages)}
                </Badge>
                <Badge size="sm" variant={runStatus.variant}>
                  {runStatus.label}
                </Badge>
                <span className="text-sm font-medium text-foreground">{item.workflowId}</span>
                <Badge size="sm" variant="outline">
                  <span className="font-mono">{item.runId}</span>
                </Badge>
                {item.nodeId ? (
                  <Badge size="sm" variant="outline">
                    {item.nodeTitle ?? item.nodeId}
                  </Badge>
                ) : null}
              </div>

              <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                {showCompare && item.nodeId ? (
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => onCompareVariants(item.runId, item.nodeId!)}
                  >
                    <LayersIcon className="size-3.5" />
                    <T>Compare Variants</T>
                  </Button>
                ) : null}
                <Button
                  size="xs"
                  variant="outline"
                  aria-label={gt`Inspect run ${{ runId: item.runId }}`}
                  onClick={() => onInspectRun(item.runId, item.nodeId ?? undefined)}
                >
                  <T>Inspect Run</T>
                </Button>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
              <span className="truncate">{item.repoPath}</span>
              <span>
                <T>Branch:</T> <code className="font-mono">{item.targetBranch}</code>
              </span>
              <span>{formatTimestamp(item.approval.createdAt)}</span>
            </div>

            <T3FlowApprovalActions
              environmentId={environmentId}
              runId={item.runId}
              approval={item.approval}
              conflictWorktreePath={item.conflictWorktreePath}
              isLocalEnvironment={isLocalEnvironment}
              availableEditors={availableEditors}
              repoPath={item.repoPath}
            />
          </section>
        );
      })}
    </div>
  );
}
