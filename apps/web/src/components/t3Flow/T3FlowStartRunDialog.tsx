import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import { AlertCircleIcon, PlayIcon } from "lucide-react";
import { useState } from "react";

import { m } from "~/i18n/messages";
import { useProjects } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { t3FlowEnvironment } from "~/state/t3Flow";
import { useAtomCommand } from "~/state/use-atom-command";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";

export function T3FlowStartRunDialog({
  open,
  onOpenChange,
  environmentId,
  onStarted,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly onStarted: (runId: string) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const allProjects = useProjects();
  const envProjects = allProjects.filter((project) => project.environmentId === environmentId);

  const [selectedProjectId, setSelectedProjectId] = useState<string>(
    () => envProjects[0]?.id ?? "",
  );
  const [manualRepoPath, setManualRepoPath] = useState<string>(
    () => envProjects[0]?.workspaceRoot ?? "",
  );
  const [selectedWorkflowName, setSelectedWorkflowName] = useState<string>("");
  const [targetBranch, setTargetBranch] = useState<string>("");
  const [commit, setCommit] = useState<string>("");
  const [defaultProviderTarget, setDefaultProviderTarget] = useState<string>("");
  const [autoStart, setAutoStart] = useState<boolean>(true);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);

  const canStart = useAtomValue(t3FlowEnvironment.startRun.permissionAtom(environmentId));
  const startRun = useAtomCommand(t3FlowEnvironment.startRun, { reportFailure: false });

  const trimmedRepoPath = manualRepoPath.trim();
  const trimmedCommit = commit.trim();

  const workflowsQuery = useEnvironmentQuery(
    open && trimmedRepoPath
      ? t3FlowEnvironment.listWorkflows({
          environmentId,
          input: {
            repoPath: trimmedRepoPath,
            ...(trimmedCommit ? { commit: trimmedCommit } : {}),
          },
        })
      : null,
    messages,
  );

  const workflows = workflowsQuery.data?.workflows ?? [];
  const selectedWorkflow =
    workflows.find((wf) => wf.name === selectedWorkflowName) ??
    workflows.find((wf) => wf.valid) ??
    null;

  const handleProjectChange = (projectId: string | null) => {
    const nextId = projectId ?? "";
    setSelectedProjectId(nextId);
    const project = envProjects.find((p) => p.id === nextId);
    if (project) {
      setManualRepoPath(project.workspaceRoot);
      setSelectedWorkflowName("");
    }
  };

  const handleStart = async () => {
    if (!canStart || !trimmedRepoPath || !selectedWorkflow || !selectedWorkflow.valid) return;
    setIsSubmitting(true);
    const trimmedBranch = targetBranch.trim();
    const trimmedProvider = defaultProviderTarget.trim();
    const result = await startRun({
      environmentId,
      input: {
        repoPath: trimmedRepoPath,
        workflowName: selectedWorkflow.name,
        ...(trimmedCommit ? { commit: trimmedCommit } : {}),
        ...(trimmedBranch ? { targetBranch: trimmedBranch } : {}),
        ...(trimmedProvider ? { defaultProviderTarget: trimmedProvider } : {}),
        autoStart,
      },
    });
    setIsSubmitting(false);

    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not start flow run`,
        description: thrownErrorMessage(error, m) ?? gt`Failed to start run.`,
      });
      return;
    }

    onOpenChange(false);
    onStarted(result.value.run.id);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            <T>Start new flow run</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Choose a repository and workflow from{" "}
              <code className="font-mono">.t3-flow/workflows/</code>.
            </T>
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          <div className="flex flex-col gap-4">
            {envProjects.length > 0 ? (
              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-foreground">
                  <T>Registered project</T>
                </span>
                <Select value={selectedProjectId} onValueChange={handleProjectChange}>
                  <SelectTrigger aria-label={gt`Registered project`}>
                    <SelectValue placeholder={gt`Select a project...`} />
                  </SelectTrigger>
                  <SelectPopup>
                    {envProjects.map((project) => (
                      <SelectItem key={project.id} value={project.id}>
                        {project.title}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            ) : null}

            <div className="flex flex-col gap-1.5">
              <label htmlFor="t3flow-repo-path" className="text-xs font-medium text-foreground">
                <T>Repository path</T>
              </label>
              <Input
                id="t3flow-repo-path"
                font="mono"
                placeholder={gt`/path/to/repository`}
                value={manualRepoPath}
                onChange={(event) => {
                  setManualRepoPath(event.target.value);
                  setSelectedWorkflowName("");
                }}
              />
            </div>

            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-foreground">
                  <T>Discovered workflows</T>
                </span>
                {workflowsQuery.isPending ? <Spinner size="xs" /> : null}
              </div>

              {workflowsQuery.error ? (
                <Alert variant="error">
                  <AlertCircleIcon />
                  <AlertTitle>
                    <T>Could not list workflows</T>
                  </AlertTitle>
                  <AlertDescription>{workflowsQuery.error}</AlertDescription>
                </Alert>
              ) : null}

              {trimmedRepoPath &&
              !workflowsQuery.isPending &&
              workflows.length === 0 &&
              !workflowsQuery.error ? (
                <p className="rounded-lg border bg-muted/30 p-3 text-xs text-muted-foreground">
                  <T>
                    No workflows found under <code className="font-mono">.t3-flow/workflows/</code>.
                  </T>
                </p>
              ) : null}

              {workflows.length > 0 ? (
                <div className="flex flex-col gap-2">
                  {workflows.map((wf) => {
                    const isSelected = selectedWorkflow?.name === wf.name;
                    return (
                      <Button
                        key={wf.name}
                        type="button"
                        variant={isSelected ? "secondary" : "outline"}
                        size="sm-multiline"
                        className="h-auto w-full"
                        onClick={() => setSelectedWorkflowName(wf.name)}
                      >
                        <div className="flex w-full flex-col gap-1.5 py-1 text-left">
                          <div className="flex w-full flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                              <span className="font-medium text-foreground">{wf.name}</span>
                              <Badge size="sm" variant="outline">
                                <span className="font-mono">{wf.format}</span>
                              </Badge>
                              <Badge size="sm" variant={wf.valid ? "success" : "error"}>
                                {wf.valid ? <T>Valid</T> : <T>Invalid</T>}
                              </Badge>
                            </div>
                            <span className="text-xs text-muted-foreground">
                              {gt`${plural(
                                { count: wf.nodeCount },
                                {
                                  one: part`${{ count: wf.nodeCount }} node`,
                                  other: part`${{ count: wf.nodeCount }} nodes`,
                                },
                              )}`}
                            </span>
                          </div>
                          {wf.description ? (
                            <p className="text-xs font-normal text-muted-foreground">
                              {wf.description}
                            </p>
                          ) : null}
                          {wf.nodes.length > 0 ? (
                            <div className="flex flex-wrap gap-1">
                              {wf.nodes.map((node) => (
                                <Badge key={node.id} size="sm" variant="secondary">
                                  {node.title ?? node.id}
                                </Badge>
                              ))}
                            </div>
                          ) : null}
                          {wf.errors.length > 0 ? (
                            <ul className="flex flex-col gap-0.5 text-xs font-normal text-destructive-foreground">
                              {wf.errors.map((err) => (
                                <li key={err}>{err}</li>
                              ))}
                            </ul>
                          ) : null}
                        </div>
                      </Button>
                    );
                  })}
                </div>
              ) : null}
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="t3flow-target-branch"
                  className="text-xs font-medium text-foreground"
                >
                  <T>Target branch (optional)</T>
                </label>
                <Input
                  id="t3flow-target-branch"
                  font="mono"
                  placeholder={gt`main`}
                  value={targetBranch}
                  onChange={(event) => setTargetBranch(event.target.value)}
                />
              </div>

              <div className="flex flex-col gap-1.5">
                <label htmlFor="t3flow-commit" className="text-xs font-medium text-foreground">
                  <T>Commit SHA (optional)</T>
                </label>
                <Input
                  id="t3flow-commit"
                  font="mono"
                  placeholder={gt`HEAD`}
                  value={commit}
                  onChange={(event) => setCommit(event.target.value)}
                />
              </div>
            </div>

            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="t3flow-provider-target"
                className="text-xs font-medium text-foreground"
              >
                <T>Default provider target (optional)</T>
              </label>
              <Input
                id="t3flow-provider-target"
                font="mono"
                placeholder={gt`e.g. claude/claude-sonnet-4-5`}
                value={defaultProviderTarget}
                onChange={(event) => setDefaultProviderTarget(event.target.value)}
              />
            </div>

            <label className="flex cursor-pointer items-center gap-2 text-sm">
              <Checkbox
                checked={autoStart}
                onCheckedChange={(checked) => setAutoStart(checked === true)}
              />
              <span>
                <T>Start executing immediately</T>
              </span>
            </label>
          </div>
        </DialogPanel>

        <DialogFooter>
          <DialogClose render={<Button variant="outline" disabled={isSubmitting} />}>
            <T>Cancel</T>
          </DialogClose>
          <Button
            variant="default"
            disabled={
              !canStart ||
              !trimmedRepoPath ||
              !selectedWorkflow ||
              !selectedWorkflow.valid ||
              isSubmitting
            }
            onClick={() => void handleStart()}
          >
            <PlayIcon className="size-3.5" />
            {isSubmitting ? (
              <T>Starting...</T>
            ) : selectedWorkflow ? (
              <T>
                Start <Var>{selectedWorkflow.name}</Var>
              </T>
            ) : (
              <T>Start Run</T>
            )}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
