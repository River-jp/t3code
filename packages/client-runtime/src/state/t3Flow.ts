import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  isT3FlowGlobalInvalidationEventType,
  type T3FlowDaemonStatus,
  T3FlowError,
  type T3FlowGlobalStreamEvent,
  type T3FlowRunDetailResult,
  type T3FlowRunStreamEvent,
  type T3FlowStoredEvent,
} from "@t3tools/contracts/t3Flow";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { subscribe, subscribeDynamicWithInput } from "../rpc/client.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  followStreamInEnvironment,
} from "./runtime.ts";

const isT3FlowError = Schema.is(T3FlowError);

export const MAX_T3_FLOW_RUN_EVENT_BUFFER = 300;

export interface T3FlowDagNodePlacement {
  readonly node: T3FlowRunDetailResult["nodes"][number];
  readonly layer: number;
  readonly order: number;
  readonly variantOfSelectorId: string | null;
}

export interface T3FlowDagLayer {
  readonly index: number;
  readonly nodes: ReadonlyArray<T3FlowDagNodePlacement>;
}

export interface T3FlowDagLayout {
  readonly layers: ReadonlyArray<T3FlowDagLayer>;
  readonly placementsById: ReadonlyMap<string, T3FlowDagNodePlacement>;
  readonly edges: ReadonlyArray<{
    readonly fromNodeId: string;
    readonly toNodeId: string;
    readonly edgeType: "hard_dep" | "variant_of";
  }>;
}

const compareNodeIds = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function computeT3FlowDagLayout(
  nodes: T3FlowRunDetailResult["nodes"],
  edges: T3FlowRunDetailResult["edges"],
): T3FlowDagLayout {
  const nodeById = new Map<string, T3FlowRunDetailResult["nodes"][number]>();
  for (const node of nodes) {
    nodeById.set(node.id, node);
  }

  const layoutEdges: Array<{
    readonly fromNodeId: string;
    readonly toNodeId: string;
    readonly edgeType: "hard_dep" | "variant_of";
  }> = [];
  const outgoing = new Map<string, string[]>();
  const incoming = new Map<string, string[]>();
  const inDegree = new Map<string, number>();
  const variantOfSelectorById = new Map<string, string>();

  for (const node of nodes) {
    outgoing.set(node.id, []);
    incoming.set(node.id, []);
    inDegree.set(node.id, 0);
  }

  for (const edge of edges) {
    if (!nodeById.has(edge.fromNodeId) || !nodeById.has(edge.toNodeId)) {
      continue;
    }
    layoutEdges.push({
      fromNodeId: edge.fromNodeId,
      toNodeId: edge.toNodeId,
      edgeType: edge.edgeType,
    });
    outgoing.get(edge.fromNodeId)!.push(edge.toNodeId);
    incoming.get(edge.toNodeId)!.push(edge.fromNodeId);
    inDegree.set(edge.toNodeId, (inDegree.get(edge.toNodeId) ?? 0) + 1);
    if (edge.edgeType === "variant_of" && !variantOfSelectorById.has(edge.fromNodeId)) {
      variantOfSelectorById.set(edge.fromNodeId, edge.toNodeId);
    }
  }

  const queue = nodes
    .filter((node) => (inDegree.get(node.id) ?? 0) === 0)
    .map((node) => node.id)
    .sort(compareNodeIds);

  const topoOrder: string[] = [];
  const layerById = new Map<string, number>();

  while (queue.length > 0) {
    const id = queue.shift()!;
    topoOrder.push(id);
    let layer = 0;
    for (const predId of incoming.get(id) ?? []) {
      layer = Math.max(layer, (layerById.get(predId) ?? 0) + 1);
    }
    layerById.set(id, layer);

    for (const nextId of outgoing.get(id) ?? []) {
      const nextDegree = (inDegree.get(nextId) ?? 0) - 1;
      inDegree.set(nextId, nextDegree);
      if (nextDegree === 0) {
        queue.push(nextId);
      }
    }
  }

  // Pull variant_of branches into the layer immediately preceding their selector node.
  for (let i = topoOrder.length - 1; i >= 0; i -= 1) {
    const id = topoOrder[i]!;
    const selectorId = variantOfSelectorById.get(id);
    if (selectorId === undefined || !layerById.has(selectorId)) continue;
    const outgoingLayers = (outgoing.get(id) ?? [])
      .map((targetId) => layerById.get(targetId))
      .filter((targetLayer): targetLayer is number => targetLayer !== undefined);
    if (outgoingLayers.length === 0) continue;
    const alignedLayer = Math.min(...outgoingLayers) - 1;
    const currentLayer = layerById.get(id) ?? 0;
    if (alignedLayer > currentLayer) {
      layerById.set(id, alignedLayer);
    }
  }

  // Cycle-safe fallback: place any unreachable cyclic nodes into a trailing layer.
  let maxAssignedLayer = -1;
  for (const assigned of layerById.values()) {
    if (assigned > maxAssignedLayer) {
      maxAssignedLayer = assigned;
    }
  }
  const trailingLayer = maxAssignedLayer + 1;
  for (const node of nodes) {
    if (!layerById.has(node.id)) {
      layerById.set(node.id, trailingLayer);
    }
  }

  const rawLayers = new Map<number, Array<T3FlowRunDetailResult["nodes"][number]>>();
  for (const node of nodes) {
    const rawLayer = layerById.get(node.id) ?? 0;
    let bucket = rawLayers.get(rawLayer);
    if (bucket === undefined) {
      bucket = [];
      rawLayers.set(rawLayer, bucket);
    }
    bucket.push(node);
  }

  const sortedLayerIndices = Array.from(rawLayers.keys()).sort((a, b) => a - b);
  const layers: T3FlowDagLayer[] = [];
  const placementsById = new Map<string, T3FlowDagNodePlacement>();

  for (const [compactIndex, rawLayerIndex] of sortedLayerIndices.entries()) {
    const bucket = rawLayers.get(rawLayerIndex)!;
    bucket.sort((a, b) => {
      const aSel = variantOfSelectorById.get(a.id) ?? null;
      const bSel = variantOfSelectorById.get(b.id) ?? null;
      if (aSel !== bSel) {
        if (aSel === null) return 1;
        if (bSel === null) return -1;
        return compareNodeIds(aSel, bSel);
      }
      return compareNodeIds(a.id, b.id);
    });

    const placements: T3FlowDagNodePlacement[] = bucket.map((node, order) => {
      const placement: T3FlowDagNodePlacement = {
        node,
        layer: compactIndex,
        order,
        variantOfSelectorId: variantOfSelectorById.get(node.id) ?? null,
      };
      placementsById.set(node.id, placement);
      return placement;
    });

    layers.push({
      index: compactIndex,
      nodes: placements,
    });
  }

  return {
    layers,
    placementsById,
    edges: layoutEdges,
  };
}

export function requiresT3FlowApprovalConfirmation(
  approval: { readonly kind: string; readonly riskLevel: string },
  optionId: string,
): boolean {
  return (
    approval.riskLevel === "high" ||
    approval.kind === "decision" ||
    optionId === "cancel" ||
    optionId === "fail_run" ||
    optionId.startsWith("reopen:")
  );
}

export function formatT3FlowMicroUsd(microUsd: number): string {
  if (!Number.isFinite(microUsd) || microUsd <= 0) {
    return "$0.00";
  }
  const usd = microUsd / 1_000_000;
  return microUsd < 10_000 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`;
}

export function formatT3FlowDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) {
    return "0ms";
  }
  if (ms < 1_000) {
    return `${Math.round(ms)}ms`;
  }
  const totalSeconds = Math.floor(ms / 1_000);
  if (totalSeconds < 60) {
    return `${(ms / 1_000).toFixed(1)}s`;
  }
  const totalMinutes = Math.floor(totalSeconds / 60);
  const remSeconds = totalSeconds % 60;
  if (totalMinutes < 60) {
    return `${totalMinutes}m ${String(remSeconds).padStart(2, "0")}s`;
  }
  const totalHours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  return `${totalHours}h ${String(remMinutes).padStart(2, "0")}m`;
}

export function isT3FlowStaleApprovalError(error: unknown): boolean {
  return isT3FlowError(error) && error.code === "conflict";
}

export interface T3FlowGlobalStreamState {
  readonly daemonStatus: T3FlowDaemonStatus | null;
  readonly globalVersion: number;
  readonly resyncVersion: number;
  readonly runVersions: ReadonlyMap<string, number>;
  readonly lastEventAt: number | null;
}

export const INITIAL_T3_FLOW_GLOBAL_STREAM_STATE: T3FlowGlobalStreamState = {
  daemonStatus: null,
  globalVersion: 0,
  resyncVersion: 0,
  runVersions: new Map(),
  lastEventAt: null,
};

export function reduceT3FlowGlobalStreamEvent(
  prev: T3FlowGlobalStreamState,
  event: T3FlowGlobalStreamEvent,
): T3FlowGlobalStreamState {
  switch (event.kind) {
    case "daemon.status": {
      const changed =
        prev.daemonStatus?.state !== event.status.state ||
        prev.daemonStatus?.unavailableReason !== event.status.unavailableReason;
      return {
        ...prev,
        daemonStatus: event.status,
        globalVersion: changed ? prev.globalVersion + 1 : prev.globalVersion,
      };
    }
    case "snapshot":
      return {
        ...prev,
        globalVersion: prev.globalVersion + 1,
      };
    case "resync":
      return {
        ...prev,
        globalVersion: prev.globalVersion + 1,
        resyncVersion: prev.resyncVersion + 1,
        lastEventAt: event.ts,
      };
    case "daemon.run.active":
    case "daemon.run.failed": {
      const nextRunVersions = new Map(prev.runVersions);
      nextRunVersions.set(event.runId, (nextRunVersions.get(event.runId) ?? 0) + 1);
      return {
        ...prev,
        globalVersion: prev.globalVersion + 1,
        runVersions: nextRunVersions,
        lastEventAt: event.ts,
      };
    }
    case "run.changed": {
      if (!isT3FlowGlobalInvalidationEventType(event.eventType)) {
        return prev;
      }
      const nextRunVersions = new Map(prev.runVersions);
      nextRunVersions.set(event.runId, (nextRunVersions.get(event.runId) ?? 0) + 1);
      return {
        ...prev,
        globalVersion: prev.globalVersion + 1,
        runVersions: nextRunVersions,
        lastEventAt: event.ts,
      };
    }
  }
}

export interface T3FlowRunEventsState {
  readonly status: "live" | "too_many_streams" | "ended";
  readonly events: ReadonlyArray<T3FlowStoredEvent>;
  readonly lastSeq: number;
  readonly resyncCount: number;
  readonly truncatedBuffer: boolean;
}

export const INITIAL_T3_FLOW_RUN_EVENTS_STATE: T3FlowRunEventsState = {
  status: "live",
  events: [],
  lastSeq: 0,
  resyncCount: 0,
  truncatedBuffer: false,
};

export function reduceT3FlowRunStreamEvent(
  prev: T3FlowRunEventsState,
  streamEvent: T3FlowRunStreamEvent,
): T3FlowRunEventsState {
  if (streamEvent.kind === "resync") {
    return {
      status: "live",
      events: [],
      lastSeq: streamEvent.lastSentSeq ?? prev.lastSeq,
      resyncCount: prev.resyncCount + 1,
      truncatedBuffer: false,
    };
  }
  const stored = streamEvent.event;
  if (stored.seq <= prev.lastSeq || prev.events.some((ev) => ev.seq === stored.seq)) {
    return prev;
  }
  const combined = [...prev.events, stored];
  const overflow = combined.length > MAX_T3_FLOW_RUN_EVENT_BUFFER;
  const nextEvents = overflow ? combined.slice(-MAX_T3_FLOW_RUN_EVENT_BUFFER) : combined;
  return {
    status: "live",
    events: nextEvents,
    lastSeq: stored.seq,
    resyncCount: prev.resyncCount,
    truncatedBuffer: prev.truncatedBuffer || overflow,
  };
}

export interface T3FlowRunEventsTarget {
  readonly environmentId: EnvironmentId;
  readonly runId: string;
}

export function createT3FlowEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const localGlobalRevision = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(0).pipe(Atom.withLabel(`environment-data:t3-flow:local-global:${environmentId}`)),
  );
  const localRunRevision = Atom.family((key: string) =>
    Atom.make(0).pipe(Atom.withLabel(`environment-data:t3-flow:local-run:${key}`)),
  );

  const makeGlobalStreamFamily = (startDaemon: boolean, scopeLabel: "passive" | "active") =>
    Atom.family((environmentId: EnvironmentId) =>
      runtime
        .atom(() => {
          let latestState = INITIAL_T3_FLOW_GLOBAL_STREAM_STATE;
          return followStreamInEnvironment(
            environmentId,
            Stream.suspend(() =>
              subscribe(WS_METHODS.t3FlowSubscribeEvents, { startDaemon }).pipe(
                Stream.scan(
                  () => latestState,
                  (prev, ev) => {
                    const next = reduceT3FlowGlobalStreamEvent(prev, ev);
                    latestState = next;
                    return next;
                  },
                ),
                Stream.drop(1),
                Stream.groupedWithin(64, Duration.millis(startDaemon ? 200 : 500)),
                Stream.map((chunk) => chunk[chunk.length - 1] ?? latestState),
              ),
            ),
          );
        })
        .pipe(
          Atom.setIdleTTL(0),
          Atom.withLabel(`environment-data:t3-flow:${scopeLabel}-events:${environmentId}`),
        ),
    );

  const passiveEvents = makeGlobalStreamFamily(false, "passive");
  const activeEvents = makeGlobalStreamFamily(true, "active");

  const passiveDaemonStatus = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get): T3FlowDaemonStatus | null =>
        AsyncResult.getOrElse(get(passiveEvents(environmentId)), () => null)?.daemonStatus ?? null,
    ).pipe(Atom.withLabel(`environment-data:t3-flow:passive-daemon-status:${environmentId}`)),
  );

  const activeDaemonStatus = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get): T3FlowDaemonStatus | null =>
        AsyncResult.getOrElse(get(activeEvents(environmentId)), () => null)?.daemonStatus ?? null,
    ).pipe(Atom.withLabel(`environment-data:t3-flow:active-daemon-status:${environmentId}`)),
  );

  const passiveGlobalVersion = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get) =>
        (
          AsyncResult.getOrElse(
            get(passiveEvents(environmentId)),
            () => INITIAL_T3_FLOW_GLOBAL_STREAM_STATE,
          ) ?? INITIAL_T3_FLOW_GLOBAL_STREAM_STATE
        ).globalVersion + get(localGlobalRevision(environmentId)),
    ).pipe(Atom.withLabel(`environment-data:t3-flow:passive-global-version:${environmentId}`)),
  );

  const passiveResyncVersion = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get) =>
        (
          AsyncResult.getOrElse(
            get(passiveEvents(environmentId)),
            () => INITIAL_T3_FLOW_GLOBAL_STREAM_STATE,
          ) ?? INITIAL_T3_FLOW_GLOBAL_STREAM_STATE
        ).resyncVersion,
    ).pipe(Atom.withLabel(`environment-data:t3-flow:passive-resync-version:${environmentId}`)),
  );

  const activeGlobalVersion = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get) =>
        (
          AsyncResult.getOrElse(
            get(activeEvents(environmentId)),
            () => INITIAL_T3_FLOW_GLOBAL_STREAM_STATE,
          ) ?? INITIAL_T3_FLOW_GLOBAL_STREAM_STATE
        ).globalVersion + get(localGlobalRevision(environmentId)),
    ).pipe(Atom.withLabel(`environment-data:t3-flow:active-global-version:${environmentId}`)),
  );

  const activeRunVersionFamily = Atom.family((key: string) => {
    const [rawEnvironmentId, runId] = JSON.parse(key) as [string, string];
    const environmentId = EnvironmentId.make(rawEnvironmentId);
    return Atom.make((get) => {
      const state =
        AsyncResult.getOrElse(
          get(activeEvents(environmentId)),
          () => INITIAL_T3_FLOW_GLOBAL_STREAM_STATE,
        ) ?? INITIAL_T3_FLOW_GLOBAL_STREAM_STATE;
      const localRunBump = get(localRunRevision(key));
      return `${state.resyncVersion}:${(state.runVersions.get(runId) ?? 0) + localRunBump}`;
    }).pipe(Atom.withLabel(`environment-data:t3-flow:active-run-version:${key}`));
  });

  const activeRunVersion = (environmentId: EnvironmentId, runId: string) =>
    activeRunVersionFamily(JSON.stringify([environmentId, runId]));

  const status = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:t3-flow:status",
    tag: WS_METHODS.t3FlowStatus,
    staleTimeMs: 5_000,
  });

  const passiveAttention = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:t3-flow:passive-attention",
    tag: WS_METHODS.t3FlowGetAttention,
    staleTimeMs: 2_000,
    refreshTrigger: ({ environmentId }) => passiveGlobalVersion(environmentId),
  });

  const attention = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:t3-flow:attention",
    tag: WS_METHODS.t3FlowGetAttention,
    staleTimeMs: 2_000,
    refreshTrigger: ({ environmentId }) => activeGlobalVersion(environmentId),
  });

  const listWorkflows = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:t3-flow:list-workflows",
    tag: WS_METHODS.t3FlowListWorkflows,
    staleTimeMs: 10_000,
  });

  const listRuns = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:t3-flow:list-runs",
    tag: WS_METHODS.t3FlowListRuns,
    staleTimeMs: 2_000,
    refreshTrigger: ({ environmentId }) => activeGlobalVersion(environmentId),
  });

  const getRun = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:t3-flow:get-run",
    tag: WS_METHODS.t3FlowGetRun,
    staleTimeMs: 1_000,
    refreshTrigger: ({ environmentId, input }) => activeRunVersion(environmentId, input.runId),
  });

  const getNode = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:t3-flow:get-node",
    tag: WS_METHODS.t3FlowGetNode,
    staleTimeMs: 1_000,
    refreshTrigger: ({ environmentId, input }) => activeRunVersion(environmentId, input.runId),
  });

  const getNodeDiff = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:t3-flow:get-node-diff",
    tag: WS_METHODS.t3FlowGetNodeDiff,
    staleTimeMs: 5_000,
    idleTtlMs: 30_000,
    refreshTrigger: ({ environmentId, input }) => activeRunVersion(environmentId, input.runId),
  });

  const getSelectorCompare = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:t3-flow:get-selector-compare",
    tag: WS_METHODS.t3FlowGetSelectorCompare,
    staleTimeMs: 2_000,
    idleTtlMs: 30_000,
    refreshTrigger: ({ environmentId, input }) => activeRunVersion(environmentId, input.runId),
  });

  const getArtifact = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:t3-flow:get-artifact",
    tag: WS_METHODS.t3FlowGetArtifact,
    staleTimeMs: 60_000,
    idleTtlMs: 30_000,
  });

  const listCooldowns = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:t3-flow:list-cooldowns",
    tag: WS_METHODS.t3FlowListCooldowns,
    staleTimeMs: 5_000,
    refreshTrigger: ({ environmentId }) => activeGlobalVersion(environmentId),
  });

  const runEventsFamily = Atom.family((key: string) => {
    const [rawEnvironmentId, runId] = JSON.parse(key) as [string, string];
    const environmentId = EnvironmentId.make(rawEnvironmentId);
    return runtime
      .atom(({ registry }) => {
        const holder = { lastSeq: 0 };
        let latestState = INITIAL_T3_FLOW_RUN_EVENTS_STATE;
        return followStreamInEnvironment(
          environmentId,
          Stream.suspend(() =>
            subscribeDynamicWithInput(WS_METHODS.t3FlowSubscribeRunEvents, () =>
              Effect.sync(() => ({
                runId,
                ...(holder.lastSeq > 0 ? { afterSeq: holder.lastSeq } : {}),
              })),
            ).pipe(
              Stream.map(([, ev]) => ev),
              Stream.tap((ev) =>
                ev.kind === "resync"
                  ? Effect.sync(() => {
                      registry.refresh(getRun({ environmentId, input: { runId } }));
                    })
                  : Effect.void,
              ),
              Stream.scan(
                () => latestState,
                (prev, ev) => {
                  const next = reduceT3FlowRunStreamEvent(prev, ev);
                  latestState = next;
                  holder.lastSeq = next.lastSeq;
                  return next;
                },
              ),
              Stream.drop(1),
              Stream.groupedWithin(64, Duration.millis(100)),
              Stream.map((chunk) => chunk[chunk.length - 1] ?? latestState),
              Stream.concat(
                Stream.suspend(() => Stream.succeed({ ...latestState, status: "ended" as const })),
              ),
              Stream.catchIf(
                (error): error is T3FlowError =>
                  isT3FlowError(error) && error.code === "too_many_streams",
                () => Stream.succeed({ ...latestState, status: "too_many_streams" as const }),
              ),
            ),
          ),
        );
      })
      .pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-data:t3-flow:run-events:${key}`));
  });

  const runEvents = (target: T3FlowRunEventsTarget) =>
    runEventsFamily(JSON.stringify([target.environmentId, target.runId]));

  const bumpGlobal = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) => {
    registry.update(localGlobalRevision(environmentId), (n) => n + 1);
  };

  const bumpRun = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    runId: string,
  ) => {
    registry.update(localRunRevision(JSON.stringify([environmentId, runId])), (n) => n + 1);
  };

  const refreshRun = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    runId: string,
  ): void => {
    bumpGlobal(registry, environmentId);
    bumpRun(registry, environmentId, runId);
  };

  const refreshRunScope = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    runId: string,
    includeStatus = false,
  ) =>
    Effect.sync(() => {
      if (includeStatus) {
        registry.refresh(status({ environmentId, input: {} }));
      }
      refreshRun(registry, environmentId, runId);
    });

  return {
    passiveEvents,
    activeEvents,
    passiveDaemonStatus,
    activeDaemonStatus,
    passiveGlobalVersion,
    passiveResyncVersion,
    activeGlobalVersion,
    activeRunVersion,
    refreshRun,
    status,
    passiveAttention,
    attention,
    listWorkflows,
    listRuns,
    getRun,
    getNode,
    getNodeDiff,
    getSelectorCompare,
    getArtifact,
    listCooldowns,
    runEvents,
    startRun: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:t3-flow:start-run",
      tag: WS_METHODS.t3FlowStartRun,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([
            environmentId,
            input.repoPath,
            input.workflowName,
            input.targetBranch ?? null,
          ]),
      },
      onSuccess: ({ environmentId }, registry, result) =>
        refreshRunScope(registry, environmentId, result.run.id, true),
    }),
    resumeRun: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:t3-flow:resume-run",
      tag: WS_METHODS.t3FlowResumeRun,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.runId]),
      },
      onSuccess: ({ environmentId, input }, registry) =>
        refreshRunScope(registry, environmentId, input.runId, true),
    }),
    pauseRun: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:t3-flow:pause-run",
      tag: WS_METHODS.t3FlowPauseRun,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.runId]),
      },
      onSuccess: ({ environmentId, input }, registry) =>
        refreshRunScope(registry, environmentId, input.runId, true),
    }),
    unpauseRun: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:t3-flow:unpause-run",
      tag: WS_METHODS.t3FlowUnpauseRun,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.runId]),
      },
      onSuccess: ({ environmentId, input }, registry) =>
        refreshRunScope(registry, environmentId, input.runId, true),
    }),
    cancelRun: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:t3-flow:cancel-run",
      tag: WS_METHODS.t3FlowCancelRun,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.runId]),
      },
      onSuccess: ({ environmentId, input }, registry) =>
        refreshRunScope(registry, environmentId, input.runId, true),
    }),
    cancelNode: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:t3-flow:cancel-node",
      tag: WS_METHODS.t3FlowCancelNode,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.runId, input.nodeId]),
      },
      onSuccess: ({ environmentId, input }, registry) =>
        refreshRunScope(registry, environmentId, input.runId),
    }),
    reopenNode: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:t3-flow:reopen-node",
      tag: WS_METHODS.t3FlowReopenNode,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.runId, input.nodeId]),
      },
      onSuccess: ({ environmentId, input }, registry) =>
        refreshRunScope(registry, environmentId, input.runId),
    }),
    resolveApproval: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:t3-flow:resolve-approval",
      tag: WS_METHODS.t3FlowResolveApproval,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.runId, input.approvalId]),
      },
      onSuccess: ({ environmentId, input }, registry) =>
        refreshRunScope(registry, environmentId, input.runId, true),
    }),
    clearCooldowns: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:t3-flow:clear-cooldowns",
      tag: WS_METHODS.t3FlowClearCooldowns,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([
            environmentId,
            input.all ?? false,
            input.providerId ?? null,
            input.profileId ?? null,
            input.modelId ?? null,
          ]),
      },
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          bumpGlobal(registry, environmentId);
        }),
    }),
  };
}
