import { useAtomValue } from "@effect/atom-react";
import { formatT3FlowDurationMs, formatT3FlowMicroUsd } from "@t3tools/client-runtime/state/t3Flow";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import { AlertCircleIcon, PlusIcon, WorkflowIcon } from "lucide-react";
import { useState } from "react";

import { isDesktopLocalConnectionTarget } from "~/connection/desktopLocal";
import { isElectron } from "~/env";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useEnvironmentQuery } from "~/state/query";
import { t3FlowEnvironment, useT3FlowEnvironments } from "~/state/t3Flow";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { RefreshIcon } from "../ui/refresh-icon";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset } from "../ui/sidebar";
import { Spinner } from "../ui/spinner";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import type { FlowsSearch, FlowsTab } from "./flowsSearch.logic";
import { T3FlowAttentionPanel } from "./T3FlowAttentionPanel";
import { T3FlowCooldownsPanel } from "./T3FlowCooldownsPanel";
import {
  daemonStatusPresentation,
  formatTimestamp,
  runStatusPresentation,
} from "./t3FlowPresentation";
import { T3FlowRunDetail } from "./T3FlowRunDetail";
import { T3FlowSelectorCompareView } from "./T3FlowSelectorCompareView";
import { T3FlowStartRunDialog } from "./T3FlowStartRunDialog";

function T3FlowRunsList({
  environmentId,
  daemonRunning,
  onSelectRun,
}: {
  readonly environmentId: EnvironmentId;
  readonly daemonRunning: boolean;
  readonly onSelectRun: (runId: string) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const runsQuery = useEnvironmentQuery(
    daemonRunning ? t3FlowEnvironment.listRuns({ environmentId, input: {} }) : null,
    messages,
  );

  if (!daemonRunning) {
    return (
      <Empty size="compact">
        <EmptyMedia variant="icon">
          <WorkflowIcon />
        </EmptyMedia>
        <EmptyHeader>
          <EmptyTitle>
            <T>Daemon is not running</T>
          </EmptyTitle>
          <EmptyDescription>
            <T>Start or reconnect the t3-flow daemon to view workflow runs.</T>
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }

  if (runsQuery.data === null && runsQuery.isPending) {
    return (
      <div className="flex items-center justify-center py-12">
        <Spinner size="md" />
      </div>
    );
  }

  if (runsQuery.data === null && runsQuery.error) {
    return (
      <Alert variant="error">
        <AlertCircleIcon />
        <AlertTitle>
          <T>Could not load runs</T>
        </AlertTitle>
        <AlertDescription>{runsQuery.error}</AlertDescription>
        <AlertAction>
          <Button size="xs" variant="outline" onClick={runsQuery.refresh}>
            <T>Retry</T>
          </Button>
        </AlertAction>
      </Alert>
    );
  }

  const runs = runsQuery.data?.runs ?? [];
  if (runs.length === 0) {
    return (
      <Empty size="compact">
        <EmptyMedia variant="icon">
          <WorkflowIcon />
        </EmptyMedia>
        <EmptyHeader>
          <EmptyTitle>
            <T>No workflow runs yet</T>
          </EmptyTitle>
          <EmptyDescription>
            <T>Start a new run from a repository with a .t3-flow workflow definition.</T>
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      {runs.map((run) => {
        const statusInfo = runStatusPresentation(run.effectiveStatus, messages);
        return (
          <div
            key={run.id}
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-card p-3.5 transition-colors hover:border-foreground/30"
          >
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold text-foreground">{run.workflowId}</span>
                <Badge size="sm" variant={statusInfo.variant}>
                  {statusInfo.label}
                </Badge>
                <Badge size="sm" variant="outline">
                  <span className="font-mono">{run.id}</span>
                </Badge>
                {run.pendingApprovalCount > 0 ? (
                  <Badge size="sm" variant="warning">
                    {gt`${plural(
                      { count: run.pendingApprovalCount },
                      {
                        one: part`${{ count: run.pendingApprovalCount }} approval`,
                        other: part`${{ count: run.pendingApprovalCount }} approvals`,
                      },
                    )}`}
                  </Badge>
                ) : null}
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                <span className="truncate font-mono">{run.repoPath}</span>
                <span>
                  <T>Branch:</T> <code className="font-mono">{run.targetBranch}</code>
                </span>
                <span className="font-mono">
                  {formatT3FlowMicroUsd(run.spentMicroUsd)} /{" "}
                  {formatT3FlowMicroUsd(run.budgetLimitMicroUsd)}
                </span>
                <span>{formatT3FlowDurationMs(run.activeWallMs)}</span>
                <span>{formatTimestamp(run.updatedAt)}</span>
              </div>
            </div>

            <Button size="sm" variant="outline" onClick={() => onSelectRun(run.id)}>
              <T>Inspect</T>
            </Button>
          </div>
        );
      })}
    </div>
  );
}

function FlowsEnvironmentContent({
  environment,
  environments,
  search,
  updateSearch,
}: {
  readonly environment: ReturnType<typeof useT3FlowEnvironments>[number];
  readonly environments: ReturnType<typeof useT3FlowEnvironments>;
  readonly search: FlowsSearch;
  readonly updateSearch: (patch: Partial<FlowsSearch>) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [startDialogOpen, setStartDialogOpen] = useState(false);

  const environmentId = environment.environmentId;
  // Active stream ({ startDaemon: true }) mounts ONLY on /flows (B1).
  const activeDaemonStatus = useAtomValue(t3FlowEnvironment.activeDaemonStatus(environmentId));
  const daemonRunning = activeDaemonStatus?.state === "running";
  const canStartRun = useAtomValue(t3FlowEnvironment.startRun.permissionAtom(environmentId));

  const attentionQuery = useEnvironmentQuery(
    daemonRunning
      ? t3FlowEnvironment.attention({ environmentId, input: { startDaemon: true } })
      : null,
    messages,
  );
  const attentionCount =
    (attentionQuery.data?.items.length ?? 0) + (attentionQuery.data?.runErrors.length ?? 0);

  const activeTab: FlowsTab = search.tab ?? (attentionCount > 0 ? "attention" : "runs");
  const daemonInfo = daemonStatusPresentation(activeDaemonStatus, messages);
  const isLoopbackBrowserHost =
    typeof window !== "undefined" &&
    (window.location.hostname === "localhost" ||
      window.location.hostname === "127.0.0.1" ||
      window.location.hostname === "::1" ||
      window.location.hostname === "[::1]");
  const isLocalEnvironment =
    isDesktopLocalConnectionTarget(environment.entry.target) ||
    (environment.entry.target._tag === "PrimaryConnectionTarget" &&
      (isElectron || isLoopbackBrowserHost));
  const availableEditors = environment.serverConfig?.availableEditors ?? [];

  const handleRefresh = () => {
    appAtomRegistry.refresh(t3FlowEnvironment.status({ environmentId, input: {} }));
    if (daemonRunning) {
      appAtomRegistry.refresh(
        t3FlowEnvironment.attention({ environmentId, input: { startDaemon: true } }),
      );
      appAtomRegistry.refresh(t3FlowEnvironment.listRuns({ environmentId, input: {} }));
      appAtomRegistry.refresh(
        t3FlowEnvironment.listCooldowns({ environmentId, input: { includeExpired: false } }),
      );
      if (search.runId) {
        appAtomRegistry.refresh(
          t3FlowEnvironment.getRun({ environmentId, input: { runId: search.runId } }),
        );
      }
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <WorkspacePageHeader electron={isElectron} className="bg-background">
        <WorkspaceBreadcrumb ariaLabel={gt`Flows breadcrumb`}>
          <WorkspaceBreadcrumbItem current>
            <h1 className="truncate">
              <T>Flows</T>
            </h1>
          </WorkspaceBreadcrumbItem>
        </WorkspaceBreadcrumb>
        <div className="min-w-0 flex-1" />
        <div
          className="flex flex-wrap items-center gap-2 [-webkit-app-region:no-drag]"
          data-workspace-titlebar-controls
        >
          {environments.length > 1 ? (
            <Select
              value={environmentId}
              onValueChange={(nextEnv) => {
                if (nextEnv) {
                  updateSearch({
                    env: nextEnv as EnvironmentId,
                    runId: undefined,
                    nodeId: undefined,
                    compareNodeId: undefined,
                  });
                }
              }}
            >
              <SelectTrigger size="compact" aria-label={gt`Environment`}>
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                {environments.map((env) => (
                  <SelectItem key={env.environmentId} value={env.environmentId}>
                    {env.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : null}

          <Badge size="sm" variant={daemonInfo.variant}>
            {daemonInfo.label}
          </Badge>

          <Tooltip>
            <TooltipTrigger
              render={
                <span>
                  <Button
                    size="sm"
                    variant="default"
                    disabled={!canStartRun || !daemonRunning}
                    onClick={() => setStartDialogOpen(true)}
                  >
                    <PlusIcon className="size-3.5" />
                    <T>New Run</T>
                  </Button>
                </span>
              }
            />
            {!canStartRun ? (
              <TooltipPopup side="bottom">
                <T>Operate permission is required to start new runs.</T>
              </TooltipPopup>
            ) : !daemonRunning ? (
              <TooltipPopup side="bottom">
                <T>Waiting for t3-flow daemon to become ready.</T>
              </TooltipPopup>
            ) : null}
          </Tooltip>

          <Button
            size="icon-sm"
            variant="outline"
            aria-label={gt`Refresh flows`}
            onClick={handleRefresh}
          >
            <RefreshIcon size="sm" />
          </Button>
        </div>
      </WorkspacePageHeader>

      <div className="topbar-scroll-fade scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
        <WorkspacePageContainer width="expanded" className="min-h-full gap-4">
          {activeDaemonStatus?.state === "unavailable" ||
          activeDaemonStatus?.state === "backoff" ? (
            <Alert variant={activeDaemonStatus.state === "unavailable" ? "error" : "warning"}>
              <AlertCircleIcon />
              <AlertTitle>{daemonInfo.label}</AlertTitle>
              <AlertDescription>
                {daemonInfo.reasonText ?? (
                  <T>Install t3-flow on this environment and ensure it is on PATH.</T>
                )}
                {activeDaemonStatus.retryAfterMs !== null ? (
                  <span>
                    {" "}
                    <T>
                      Retrying in{" "}
                      <Var>{formatT3FlowDurationMs(activeDaemonStatus.retryAfterMs)}</Var>.
                    </T>
                  </span>
                ) : null}
              </AlertDescription>
            </Alert>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <ToggleGroup
              value={[activeTab]}
              onValueChange={(next) => {
                const nextTab = next[0] as FlowsTab | undefined;
                if (nextTab) {
                  updateSearch({
                    tab: nextTab,
                    ...(nextTab !== "runs"
                      ? { runId: undefined, nodeId: undefined, compareNodeId: undefined }
                      : {}),
                  });
                }
              }}
            >
              <ToggleGroupItem value="attention">
                <T>Attention</T>
                {attentionCount > 0 ? (
                  <Badge size="sm" variant="warning">
                    {attentionCount}
                  </Badge>
                ) : null}
              </ToggleGroupItem>
              <ToggleGroupItem value="runs">
                <T>Runs</T>
              </ToggleGroupItem>
              <ToggleGroupItem value="cooldowns">
                <T>Cooldowns</T>
              </ToggleGroupItem>
            </ToggleGroup>
          </div>

          {activeTab === "attention" ? (
            <T3FlowAttentionPanel
              environmentId={environmentId}
              isLocalEnvironment={isLocalEnvironment}
              availableEditors={availableEditors}
              daemonRunning={daemonRunning}
              onInspectRun={(runId, nodeId) =>
                updateSearch({
                  tab: "runs",
                  runId,
                  nodeId,
                  compareNodeId: undefined,
                })
              }
              onCompareVariants={(runId, nodeId) =>
                updateSearch({
                  tab: "runs",
                  runId,
                  nodeId: undefined,
                  compareNodeId: nodeId,
                })
              }
            />
          ) : activeTab === "cooldowns" ? (
            <T3FlowCooldownsPanel environmentId={environmentId} daemonRunning={daemonRunning} />
          ) : search.runId ? (
            <T3FlowRunDetail
              environmentId={environmentId}
              runId={search.runId}
              selectedNodeId={search.nodeId}
              isLocalEnvironment={isLocalEnvironment}
              availableEditors={availableEditors}
              onBack={() =>
                updateSearch({
                  tab: "runs",
                  runId: undefined,
                  nodeId: undefined,
                  compareNodeId: undefined,
                })
              }
              onSelectNode={(nodeId) => updateSearch({ nodeId })}
              onCompareSelector={(compareNodeId) => updateSearch({ compareNodeId })}
              onOpenAttention={() =>
                updateSearch({
                  tab: "attention",
                  runId: undefined,
                  nodeId: undefined,
                  compareNodeId: undefined,
                })
              }
            />
          ) : (
            <T3FlowRunsList
              environmentId={environmentId}
              daemonRunning={daemonRunning}
              onSelectRun={(runId) =>
                updateSearch({
                  tab: "runs",
                  runId,
                  nodeId: undefined,
                  compareNodeId: undefined,
                })
              }
            />
          )}
        </WorkspacePageContainer>
      </div>

      <T3FlowStartRunDialog
        open={startDialogOpen}
        onOpenChange={setStartDialogOpen}
        environmentId={environmentId}
        onStarted={(runId) =>
          updateSearch({
            env: environmentId,
            tab: "runs",
            runId,
            nodeId: undefined,
            compareNodeId: undefined,
          })
        }
      />

      {search.runId ? (
        <T3FlowSelectorCompareView
          environmentId={environmentId}
          runId={search.runId}
          nodeId={search.compareNodeId}
          onClose={() => updateSearch({ compareNodeId: undefined })}
        />
      ) : null}
    </div>
  );
}

export function FlowsPage() {
  const gt = useGT();
  const navigate = useNavigate({ from: "/flows" });
  const search = useSearch({ from: "/_chat/flows" });
  const environments = useT3FlowEnvironments();
  const selectedEnvironment =
    environments.find((environment) => environment.environmentId === search.env) ??
    environments[0] ??
    null;

  const updateSearch = (patch: Partial<FlowsSearch>) => {
    void navigate({
      search: (previous) => ({
        ...previous,
        ...patch,
      }),
    });
  };

  if (selectedEnvironment === null) {
    return (
      <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
        <WorkspacePageHeader electron={isElectron} className="bg-background">
          <WorkspaceBreadcrumb ariaLabel={gt`Flows breadcrumb`}>
            <WorkspaceBreadcrumbItem current>
              <h1 className="truncate">
                <T>Flows</T>
              </h1>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
        </WorkspacePageHeader>
        <div className="flex min-h-0 flex-1 items-center justify-center p-6">
          <Empty size="compact">
            <EmptyMedia variant="icon">
              <WorkflowIcon />
            </EmptyMedia>
            <EmptyHeader>
              <EmptyTitle>
                <T>Flows unavailable</T>
              </EmptyTitle>
              <EmptyDescription>
                <T>
                  Connect an environment that supports t3-flow orchestration and grants read
                  permission.
                </T>
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        </div>
      </SidebarInset>
    );
  }

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <FlowsEnvironmentContent
        key={selectedEnvironment.environmentId}
        environment={selectedEnvironment}
        environments={environments}
        search={search}
        updateSearch={updateSearch}
      />
    </SidebarInset>
  );
}
