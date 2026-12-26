import { useAtomValue } from "@effect/atom-react";
import { createT3FlowEnvironmentAtoms } from "@t3tools/client-runtime/state/t3Flow";
import { selectEnvironmentQueryData } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentAtomList, environmentIdsKey } from "./environmentAtomList";
import { useEnvironments } from "./environments";
import { environmentPresentations, environmentSummaries } from "./presentation";
import { environmentSession, sessionHasScope, useEnvironmentsWithScope } from "./session";

export const t3FlowEnvironment = createT3FlowEnvironmentAtoms(connectionAtomRuntime);

export const t3FlowCapableEnvironmentIdsAtom = Atom.make((get) => {
  const connectedIds = get(environmentSummaries.connectedEnvironmentIdsAtom);
  const serverConfigs = get(environmentPresentations.serverConfigsAtom);
  return connectedIds.filter((environmentId) => {
    if (serverConfigs.get(environmentId)?.environment.capabilities.t3Flow !== true) {
      return false;
    }
    return sessionHasScope(
      get(environmentSession.sessionStateAtom(environmentId)),
      AuthOrchestrationReadScope,
    );
  });
}).pipe(Atom.withLabel("web-t3-flow:capable-environment-ids"));

const t3FlowStatusesAtom = environmentAtomList("web-t3-flow:statuses", (environmentId) =>
  t3FlowEnvironment.status({ environmentId, input: {} }),
);

const t3FlowAvailableFamily = Atom.family((idsKey: string) => {
  const statusesAtom = t3FlowStatusesAtom(idsKey);
  return Atom.make((get) =>
    get(statusesAtom).some((result) => selectEnvironmentQueryData(result)?.available === true),
  ).pipe(Atom.withLabel(`web-t3-flow:available:${idsKey}`));
});

const t3FlowPendingAttentionCountFamily = Atom.family((idsKey: string) => {
  const ids = idsKey === "" ? [] : (idsKey.split("\n") as EnvironmentId[]);
  return Atom.make((get) => {
    let total = 0;
    for (const environmentId of ids) {
      const statusData = selectEnvironmentQueryData(
        get(t3FlowEnvironment.status({ environmentId, input: {} })),
      );
      if (statusData?.available !== true) {
        continue;
      }
      const daemonStatus = get(t3FlowEnvironment.passiveDaemonStatus(environmentId));
      if (daemonStatus?.state !== "running") {
        continue;
      }
      const attentionData = selectEnvironmentQueryData(
        get(t3FlowEnvironment.passiveAttention({ environmentId, input: {} })),
      );
      if (attentionData) {
        total += attentionData.items.length + attentionData.runErrors.length;
      }
    }
    return total;
  }).pipe(Atom.withLabel(`web-t3-flow:pending-attention-count:${idsKey}`));
});

export function useT3FlowEnvironments() {
  const { environments } = useEnvironments();
  const capable = environments.filter(
    (environment) =>
      environment.connection.phase === "connected" &&
      environment.serverConfig?.environment.capabilities.t3Flow === true,
  );
  const readableIds = useEnvironmentsWithScope(capable, AuthOrchestrationReadScope);
  return capable.filter(
    (environment) => readableIds instanceof Set && readableIds.has(environment.environmentId),
  );
}

export function useT3FlowAvailable(): boolean {
  const environments = useT3FlowEnvironments();
  const idsKey = environmentIdsKey(environments.map((environment) => environment.environmentId));
  return useAtomValue(t3FlowAvailableFamily(idsKey)) === true;
}

export function useT3FlowPendingAttentionCount(): number {
  const environments = useT3FlowEnvironments();
  const idsKey = environmentIdsKey(environments.map((environment) => environment.environmentId));
  const count = useAtomValue(t3FlowPendingAttentionCountFamily(idsKey));
  return typeof count === "number" ? count : 0;
}
