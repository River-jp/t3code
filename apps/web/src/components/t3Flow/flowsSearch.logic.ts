import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

export type FlowsTab = "attention" | "runs" | "cooldowns";

export interface FlowsSearch {
  readonly env?: EnvironmentId | undefined;
  readonly tab?: FlowsTab | undefined;
  readonly runId?: string | undefined;
  readonly nodeId?: string | undefined;
  readonly compareNodeId?: string | undefined;
}

const bounded = (value: unknown): string | undefined => {
  const text = typeof value === "number" ? String(value) : value;
  return typeof text === "string" && text.trim() ? text.trim().slice(0, 200) : undefined;
};

export const flowsSearchFromUrl = (raw: Record<string, unknown>): FlowsSearch => ({
  env: bounded(raw.env) as EnvironmentId | undefined,
  tab:
    raw.tab === "attention" || raw.tab === "runs" || raw.tab === "cooldowns" ? raw.tab : undefined,
  runId: bounded(raw.runId),
  nodeId: bounded(raw.nodeId),
  compareNodeId: bounded(raw.compareNodeId),
});
