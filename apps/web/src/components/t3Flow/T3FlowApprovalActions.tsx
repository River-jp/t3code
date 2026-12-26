import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  isT3FlowStaleApprovalError,
  requiresT3FlowApprovalConfirmation,
} from "@t3tools/client-runtime/state/t3Flow";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EditorId } from "@t3tools/contracts/editor";
import type { T3FlowRunDetailResult } from "@t3tools/contracts/t3Flow";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { CheckIcon, CopyIcon, ExternalLinkIcon } from "lucide-react";
import { useState } from "react";

import { openInEditorMenuLabel } from "~/editorLabels";
import { useOpenInPreferredEditor, usePreferredEditor } from "~/editorPreferences";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { t3FlowEnvironment } from "~/state/t3Flow";
import { useAtomCommand } from "~/state/use-atom-command";
import ChatMarkdown from "../ChatMarkdown";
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
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { riskLevelPresentation } from "./t3FlowPresentation";

type ApprovalRecord = T3FlowRunDetailResult["approvals"][number];
type ApprovalOption = ApprovalRecord["options"][number];

export function T3FlowApprovalActions({
  environmentId,
  runId,
  approval,
  conflictWorktreePath,
  isLocalEnvironment,
  availableEditors,
  repoPath,
  onResolved,
}: {
  readonly environmentId: EnvironmentId;
  readonly runId: string;
  readonly approval: ApprovalRecord;
  readonly conflictWorktreePath: string | null;
  readonly isLocalEnvironment: boolean;
  readonly availableEditors: readonly EditorId[];
  readonly repoPath?: string | undefined;
  readonly onResolved?: (() => void) | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const canOperate = useAtomValue(t3FlowEnvironment.resolveApproval.permissionAtom(environmentId));
  const resolveApproval = useAtomCommand(t3FlowEnvironment.resolveApproval, {
    reportFailure: false,
  });
  const [preferredEditor] = usePreferredEditor(availableEditors);
  const openInPreferredEditor = useOpenInPreferredEditor(environmentId, availableEditors, repoPath);
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: {
      target: "conflict-worktree-path",
      unavailableMessage: msg("Clipboard API is unavailable while copying path."),
      failureMessage: msg("Failed to copy path to the clipboard."),
    },
  });

  const [note, setNote] = useState("");
  const [acknowledgeUnstagedConflicts, setAcknowledgeUnstagedConflicts] = useState(false);
  const [submittingOptionId, setSubmittingOptionId] = useState<string | null>(null);
  const [confirmOption, setConfirmOption] = useState<ApprovalOption | null>(null);

  const canOpenEditor = isLocalEnvironment && canOperate && availableEditors.length > 0;
  const risk = riskLevelPresentation(approval.riskLevel, messages);
  const checkboxId = `t3flow-conflict-ack-${approval.id}`;

  const submitResolution = async (optionId: string) => {
    setSubmittingOptionId(optionId);
    const trimmedNote = note.trim();
    const result = await resolveApproval({
      environmentId,
      input: {
        runId,
        approvalId: approval.id,
        optionId,
        ...(trimmedNote ? { note: trimmedNote } : {}),
        ...(approval.kind === "conflict" && acknowledgeUnstagedConflicts
          ? { acknowledgeUnstagedConflicts: true }
          : {}),
      },
    });
    setSubmittingOptionId(null);

    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      if (isT3FlowStaleApprovalError(error)) {
        toastManager.add({
          type: "warning",
          title: gt`Approval conflict`,
          description: gt`This approval could not be applied. It may already be resolved, or a prerequisite (such as acknowledging unstaged conflicts or allowing early selection) is required.`,
        });
        setConfirmOption(null);
        t3FlowEnvironment.refreshRun(appAtomRegistry, environmentId, runId);
        onResolved?.();
        return;
      }
      toastManager.add({
        type: "error",
        title: gt`Could not resolve approval`,
        description: thrownErrorMessage(error, messages) ?? gt`The approval request failed.`,
      });
      return;
    }

    setConfirmOption(null);
    setNote("");
    setAcknowledgeUnstagedConflicts(false);
    onResolved?.();
  };

  const handleOptionClick = (option: ApprovalOption) => {
    if (!canOperate || submittingOptionId !== null) return;
    if (requiresT3FlowApprovalConfirmation(approval, option.id)) {
      setConfirmOption(option);
      return;
    }
    void submitResolution(option.id);
  };

  const handleOpenInEditor = async () => {
    if (!conflictWorktreePath) return;
    const result = await openInPreferredEditor(conflictWorktreePath);
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not open worktree in editor`,
        description: thrownErrorMessage(error, messages) ?? gt`Failed to launch editor.`,
      });
    }
  };

  return (
    <div className="flex flex-col gap-3">
      {approval.summaryMd ? (
        <div className="rounded-lg border bg-muted/30 p-3 text-sm">
          <ChatMarkdown
            text={approval.summaryMd}
            cwd={conflictWorktreePath ?? repoPath}
            environmentId={environmentId}
          />
        </div>
      ) : null}

      {conflictWorktreePath !== null ? (
        <div className="flex flex-col gap-2 rounded-lg border border-warning/30 bg-warning-surface p-3 text-xs">
          <div className="font-medium text-warning-foreground">
            <T>Manual conflict worktree</T>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <code className="min-w-0 flex-1 break-all rounded bg-background/80 px-2 py-1 font-mono text-xs text-foreground">
              {conflictWorktreePath}
            </code>
            <Button
              size="xs"
              variant="outline"
              onClick={() => copyToClipboard(conflictWorktreePath)}
            >
              {isCopied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
              {isCopied ? <T>Copied</T> : <T>Copy path</T>}
            </Button>
            {canOpenEditor ? (
              <Button size="xs" variant="default" onClick={() => void handleOpenInEditor()}>
                <ExternalLinkIcon className="size-3.5" />
                <span>{openInEditorMenuLabel(preferredEditor, messages)}</span>
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {approval.kind === "conflict" ? (
        <label htmlFor={checkboxId} className="flex cursor-pointer items-center gap-2 text-xs">
          <Checkbox
            id={checkboxId}
            checked={acknowledgeUnstagedConflicts}
            onCheckedChange={(checked) => setAcknowledgeUnstagedConflicts(checked === true)}
          />
          <span className="text-foreground">
            <T>Acknowledge unstaged conflict resolution in this worktree</T>
          </span>
        </label>
      ) : null}

      <Textarea
        aria-label={gt`Resolution note`}
        placeholder={gt`Optional note for the resolution log...`}
        rows={2}
        value={note}
        disabled={!canOperate || submittingOptionId !== null}
        onChange={(event) => setNote(event.target.value)}
      />

      <div className="flex flex-wrap items-center gap-2">
        {approval.options.map((option) => (
          <Button
            key={option.id}
            size="sm"
            variant={
              option.id === "cancel" || option.id === "fail_run" ? "destructive-outline" : "outline"
            }
            disabled={!canOperate || submittingOptionId !== null}
            onClick={() => handleOptionClick(option)}
          >
            <span>{option.label}</span>
          </Button>
        ))}
      </div>

      {approval.options.some((option) => option.description) ? (
        <ul className="flex flex-col gap-1 text-xs text-muted-foreground">
          {approval.options
            .filter((option) => option.description)
            .map((option) => (
              <li key={option.id}>
                <span className="font-medium text-foreground">{option.label}:</span>{" "}
                <span>{option.description}</span>
              </li>
            ))}
        </ul>
      ) : null}

      {!canOperate ? (
        <p className="text-xs text-muted-foreground">
          <T>Operate permission is required to resolve approvals on this environment.</T>
        </p>
      ) : null}

      <AlertDialog
        open={confirmOption !== null}
        onOpenChange={(open) => {
          if (!open && submittingOptionId === null) {
            setConfirmOption(null);
          }
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <div className="flex items-center gap-2">
              <AlertDialogTitle>
                <T>Confirm approval decision</T>
              </AlertDialogTitle>
              <Badge size="sm" variant={risk.variant}>
                {risk.label}
              </Badge>
            </div>
            <AlertDialogDescription>
              {confirmOption ? (
                <div className="flex flex-col gap-2">
                  <p>
                    <T>
                      Apply decision{" "}
                      <strong className="text-foreground">
                        <Var>{confirmOption.label}</Var>
                      </strong>
                      ?
                    </T>
                  </p>
                  {confirmOption.description ? (
                    <p className="text-xs text-muted-foreground">{confirmOption.description}</p>
                  ) : null}
                  {note.trim() ? (
                    <div className="rounded-md border bg-muted/40 p-2 text-xs text-foreground">
                      {note.trim()}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose
              render={<Button variant="outline" disabled={submittingOptionId !== null} />}
            >
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant={
                approval.riskLevel === "high" ||
                confirmOption?.id === "cancel" ||
                confirmOption?.id === "fail_run"
                  ? "destructive"
                  : "default"
              }
              disabled={!canOperate || submittingOptionId !== null || confirmOption === null}
              onClick={() => {
                if (confirmOption) {
                  void submitResolution(confirmOption.id);
                }
              }}
            >
              {submittingOptionId !== null ? <T>Submitting...</T> : <T>Confirm</T>}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
}
