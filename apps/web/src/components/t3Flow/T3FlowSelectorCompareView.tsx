import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  formatT3FlowMicroUsd,
  isT3FlowStaleApprovalError,
} from "@t3tools/client-runtime/state/t3Flow";
import type { EnvironmentId, T3FlowSelectorCompareResult } from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import { AlertCircleIcon, AwardIcon, CheckCircle2Icon } from "lucide-react";
import { useState } from "react";

import { m } from "~/i18n/messages";
import { appAtomRegistry } from "~/rpc/atomRegistry";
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
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { nodeStatePresentation } from "./t3FlowPresentation";

type VariantComparison = T3FlowSelectorCompareResult["variants"][number];

function VariantCard({
  environmentId,
  runId,
  variant,
  isWinner,
  canSelectWinner,
  onSelectWinner,
}: {
  readonly environmentId: EnvironmentId;
  readonly runId: string;
  readonly variant: VariantComparison;
  readonly isWinner: boolean;
  readonly canSelectWinner: boolean;
  readonly onSelectWinner: () => void;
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

  const stateInfo = nodeStatePresentation(variant.node.state, messages);
  const attempt = variant.latestAttempt;
  const loadedArtifact = artifactQuery.data?.artifact ?? null;

  return (
    <div className="flex min-w-0 flex-col gap-3 rounded-xl border bg-card p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold text-foreground">
              {variant.title ?? variant.node.id}
            </span>
            <Badge size="sm" variant={stateInfo.variant}>
              {stateInfo.label}
            </Badge>
            {isWinner ? (
              <Badge size="sm" variant="success">
                <AwardIcon className="size-3" />
                <T>Winner</T>
              </Badge>
            ) : null}
          </div>
          <div className="font-mono text-xs text-muted-foreground">
            {variant.node.id}
            {attempt ? ` · ${attempt.providerId}/${attempt.modelId}` : ""}
          </div>
        </div>

        <Button
          size="sm"
          variant={isWinner ? "secondary" : "default"}
          disabled={!canSelectWinner}
          onClick={onSelectWinner}
        >
          <T>Select Winner</T>
        </Button>
      </div>

      {attempt ? (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted/20 px-2.5 py-1.5 text-xs">
          <Badge size="sm" variant="outline">
            {attempt.status}
          </Badge>
          <span className="font-mono">{formatT3FlowMicroUsd(attempt.costMicroUsd)}</span>
          <span className="font-mono text-muted-foreground">
            in:{attempt.tokensIn} / out:{attempt.tokensOut}
          </span>
        </div>
      ) : null}

      {attempt?.gateReport ? (
        <pre className="max-h-32 overflow-auto rounded bg-muted/40 p-2 font-mono text-2xs text-foreground">
          {JSON.stringify(attempt.gateReport, null, 2)}
        </pre>
      ) : null}

      {variant.artifacts.length > 0 ? (
        <div className="flex flex-col gap-1.5">
          <span className="text-xs font-medium text-muted-foreground">
            <T>Artifacts</T>
          </span>
          <div className="flex flex-wrap gap-1.5">
            {variant.artifacts.map((art) => (
              <Button
                key={art.id}
                size="xs"
                variant={selectedArtifactId === art.id ? "secondary" : "outline"}
                onClick={() => setSelectedArtifactId((prev) => (prev === art.id ? null : art.id))}
              >
                <span className="font-mono">{art.kind}</span>
              </Button>
            ))}
          </div>
          {selectedArtifactId ? (
            artifactQuery.isPending && !loadedArtifact ? (
              <Spinner size="xs" />
            ) : loadedArtifact ? (
              <pre className="max-h-40 overflow-auto rounded bg-muted/40 p-2 font-mono text-2xs whitespace-pre-wrap break-words text-foreground">
                {loadedArtifact.contentText}
              </pre>
            ) : null
          ) : null}
        </div>
      ) : null}

      <div className="flex flex-col gap-1.5">
        <span className="text-xs font-medium text-muted-foreground">
          <T>Diff</T>
        </span>
        {!variant.diff.available ? (
          <p className="text-xs text-muted-foreground">
            <T>No diff available.</T>
          </p>
        ) : (
          <>
            {variant.diff.truncated ? (
              <p className="text-xs text-warning-foreground">
                <T>
                  Patch truncated (total <Var>{variant.diff.totalBytes}</Var> bytes).
                </T>
              </p>
            ) : null}
            {variant.diff.files.length > 0 ? (
              <div className="flex flex-col gap-1 rounded border bg-muted/20 p-2 text-xs">
                {variant.diff.files.map((file) => (
                  <div key={file.path} className="flex items-center justify-between gap-2">
                    <span className="min-w-0 truncate font-mono">{file.path}</span>
                    <span className="shrink-0 font-mono">
                      <span className="text-success-foreground">+{file.added ?? 0}</span>{" "}
                      <span className="text-destructive-foreground">-{file.deleted ?? 0}</span>
                    </span>
                  </div>
                ))}
              </div>
            ) : null}
            <pre className="max-h-64 overflow-auto rounded-lg border bg-muted/30 p-2.5 font-mono text-2xs whitespace-pre text-foreground">
              {variant.diff.patch}
            </pre>
          </>
        )}
      </div>
    </div>
  );
}

function SelectorCompareContent({
  environmentId,
  runId,
  nodeId,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly runId: string;
  readonly nodeId: string;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [allowEarlySelect, setAllowEarlySelect] = useState(false);
  const [confirmVariant, setConfirmVariant] = useState<VariantComparison | null>(null);
  const [note, setNote] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);

  const canOperate = useAtomValue(t3FlowEnvironment.resolveApproval.permissionAtom(environmentId));
  const resolveApproval = useAtomCommand(t3FlowEnvironment.resolveApproval, {
    reportFailure: false,
  });

  const compareQuery = useEnvironmentQuery(
    t3FlowEnvironment.getSelectorCompare({ environmentId, input: { runId, nodeId } }),
    messages,
  );

  if (compareQuery.data === null && compareQuery.isPending) {
    return (
      <div className="flex items-center justify-center py-12">
        <Spinner size="md" />
      </div>
    );
  }

  if (compareQuery.data === null && compareQuery.error) {
    return (
      <Alert variant="error">
        <AlertCircleIcon />
        <AlertTitle>
          <T>Could not load variant comparison</T>
        </AlertTitle>
        <AlertDescription>{compareQuery.error}</AlertDescription>
        <AlertAction>
          <Button size="xs" variant="outline" onClick={compareQuery.refresh}>
            <T>Retry</T>
          </Button>
        </AlertAction>
      </Alert>
    );
  }

  const compare = compareQuery.data;
  if (!compare) return null;

  const pendingApproval = compare.pendingApproval;
  const selectableOptionIds = new Set(pendingApproval?.options.map((opt) => opt.id) ?? []);

  const handleConfirmWinner = async () => {
    if (!confirmVariant || !canOperate) return;
    if (!pendingApproval) {
      setConfirmVariant(null);
      compareQuery.refresh();
      toastManager.add({
        type: "info",
        title: gt("This approval was already resolved"),
      });
      return;
    }
    setIsSubmitting(true);
    const trimmedNote = note.trim();
    const result = await resolveApproval({
      environmentId,
      input: {
        runId,
        approvalId: pendingApproval.id,
        optionId: confirmVariant.node.id,
        ...(trimmedNote ? { note: trimmedNote } : {}),
        ...(!compare.allVariantsSettled && allowEarlySelect ? { allowEarlySelect: true } : {}),
      },
    });
    setIsSubmitting(false);

    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      if (isT3FlowStaleApprovalError(error)) {
        toastManager.add({
          type: "warning",
          title: gt("Approval conflict"),
          description: gt(
            "This approval could not be applied. It may already be resolved, or a prerequisite (such as acknowledging unstaged conflicts or allowing early selection) is required.",
          ),
        });
        setConfirmVariant(null);
        t3FlowEnvironment.refreshRun(appAtomRegistry, environmentId, runId);
        compareQuery.refresh();
        return;
      }
      toastManager.add({
        type: "error",
        title: gt("Could not select winner"),
        description: thrownErrorMessage(error, m) ?? gt("Failed to resolve selector."),
      });
      return;
    }

    setConfirmVariant(null);
    setNote("");
    onClose();
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        {compare.winnerNodeId ? (
          <Badge size="sm" variant="success">
            <AwardIcon className="size-3" />
            <T>
              Selected winner: <Var>{compare.winnerNodeId}</Var>
            </T>
          </Badge>
        ) : null}
      </div>

      {compare.allVariantsSettled ? (
        <Alert variant="success">
          <CheckCircle2Icon />
          <AlertTitle>
            <T>All variants settled</T>
          </AlertTitle>
          <AlertDescription>
            <T>All candidate branches have finished and are ready for comparison.</T>
          </AlertDescription>
        </Alert>
      ) : (
        <Alert variant="warning">
          <AlertCircleIcon />
          <AlertTitle>
            <T>Variants still in progress</T>
          </AlertTitle>
          <AlertDescription>
            <T>Some variants have not settled yet.</T>
            {pendingApproval !== null ? (
              <label className="flex cursor-pointer items-center gap-2 pt-1 text-xs text-foreground">
                <Checkbox
                  checked={allowEarlySelect}
                  onCheckedChange={(checked) => setAllowEarlySelect(checked === true)}
                />
                <span>
                  <T>Allow early selection before all variants settle</T>
                </span>
              </label>
            ) : null}
          </AlertDescription>
        </Alert>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {compare.variants.map((variant) => {
          const canSelect =
            canOperate &&
            pendingApproval !== null &&
            selectableOptionIds.has(variant.node.id) &&
            (compare.allVariantsSettled || allowEarlySelect);
          return (
            <VariantCard
              key={variant.node.id}
              environmentId={environmentId}
              runId={runId}
              variant={variant}
              isWinner={compare.winnerNodeId === variant.node.id}
              canSelectWinner={canSelect}
              onSelectWinner={() => setConfirmVariant(variant)}
            />
          );
        })}
      </div>

      <AlertDialog
        open={confirmVariant !== null}
        onOpenChange={(open) => {
          if (!open && !isSubmitting) setConfirmVariant(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>Confirm winner selection</T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirmVariant ? (
                <div className="flex flex-col gap-3">
                  <p>
                    <T>
                      Select{" "}
                      <strong className="text-foreground">
                        <Var>{confirmVariant.title ?? confirmVariant.node.id}</Var>
                      </strong>{" "}
                      as the winning implementation for this selector?
                    </T>
                  </p>
                  <Textarea
                    aria-label={gt("Selection note")}
                    placeholder={gt("Optional note...")}
                    rows={2}
                    value={note}
                    disabled={isSubmitting}
                    onChange={(event) => setNote(event.target.value)}
                  />
                </div>
              ) : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" disabled={isSubmitting} />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="default"
              disabled={!canOperate || isSubmitting || confirmVariant === null}
              onClick={() => void handleConfirmWinner()}
            >
              {isSubmitting ? <T>Selecting...</T> : <T>Confirm Winner</T>}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
}

export function T3FlowSelectorCompareView({
  environmentId,
  runId,
  nodeId,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly runId: string;
  readonly nodeId: string | undefined;
  readonly onClose: () => void;
}) {
  return (
    <Dialog
      open={nodeId !== undefined}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-5xl">
        <DialogHeader>
          <DialogTitle>
            <T>Compare selector variants</T>
          </DialogTitle>
          <DialogDescription>
            {nodeId ? <span className="font-mono text-xs">{nodeId}</span> : null}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {nodeId !== undefined ? (
            <SelectorCompareContent
              environmentId={environmentId}
              runId={runId}
              nodeId={nodeId}
              onClose={onClose}
            />
          ) : null}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
