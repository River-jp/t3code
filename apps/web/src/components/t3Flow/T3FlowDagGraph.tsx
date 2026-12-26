import { computeT3FlowDagLayout, formatT3FlowMicroUsd } from "@t3tools/client-runtime/state/t3Flow";
import type { T3FlowRunDetailResult } from "@t3tools/contracts/t3Flow";
import { T, useGT, useMessages, Var } from "gt-react";
import { LayersIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { nodeKindPresentation, nodeStatePresentation } from "./t3FlowPresentation";

const CARD_WIDTH = 224;
const CARD_HEIGHT = 116;
const COL_GAP = 64;
const ROW_GAP = 20;
const PADDING = 16;

function nodeDisplayTitle(node: T3FlowRunDetailResult["nodes"][number]): string {
  const title = node.spec && typeof node.spec === "object" ? node.spec.title : undefined;
  return typeof title === "string" && title.trim() ? title.trim() : node.id;
}

export function T3FlowDagGraph({
  nodes,
  edges,
  approvals,
  selectedNodeId,
  onSelectNode,
  onCompareSelector,
}: {
  readonly nodes: T3FlowRunDetailResult["nodes"];
  readonly edges: T3FlowRunDetailResult["edges"];
  readonly approvals: T3FlowRunDetailResult["approvals"];
  readonly selectedNodeId: string | undefined;
  readonly onSelectNode: (nodeId: string) => void;
  readonly onCompareSelector: (nodeId: string) => void;
}) {
  const gt = useGT();
  const messages = useMessages();

  if (nodes.length === 0) {
    return (
      <Empty size="compact">
        <EmptyMedia variant="icon">
          <LayersIcon />
        </EmptyMedia>
        <EmptyHeader>
          <EmptyTitle>
            <T>No nodes in this run</T>
          </EmptyTitle>
          <EmptyDescription>
            <T>The workflow graph has not materialized any nodes yet.</T>
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }

  const layout = computeT3FlowDagLayout(nodes, edges);
  const layerCount = Math.max(1, layout.layers.length);
  const maxRows = Math.max(1, ...layout.layers.map((layer) => layer.nodes.length));
  const canvasWidth = PADDING * 2 + layerCount * CARD_WIDTH + Math.max(0, layerCount - 1) * COL_GAP;
  const canvasHeight = PADDING * 2 + maxRows * CARD_HEIGHT + Math.max(0, maxRows - 1) * ROW_GAP;

  const pendingNodeIds = new Set<string>();
  for (const approval of approvals) {
    if (approval.status === "PENDING" && approval.nodeId !== null) {
      pendingNodeIds.add(approval.nodeId);
    }
  }

  return (
    <div className="overflow-x-auto rounded-xl border bg-muted/20 p-2">
      <div
        role="region"
        aria-label={gt`Workflow DAG`}
        className="relative"
        style={{ width: canvasWidth, height: canvasHeight }}
      >
        <svg
          aria-hidden
          width={canvasWidth}
          height={canvasHeight}
          viewBox={`0 0 ${canvasWidth} ${canvasHeight}`}
          className="pointer-events-none absolute inset-0"
        >
          {layout.edges.map((edge) => {
            const from = layout.placementsById.get(edge.fromNodeId);
            const to = layout.placementsById.get(edge.toNodeId);
            if (!from || !to) return null;

            const x1 = PADDING + from.layer * (CARD_WIDTH + COL_GAP) + CARD_WIDTH;
            const y1 = PADDING + from.order * (CARD_HEIGHT + ROW_GAP) + CARD_HEIGHT / 2;
            const x2 = PADDING + to.layer * (CARD_WIDTH + COL_GAP);
            const y2 = PADDING + to.order * (CARD_HEIGHT + ROW_GAP) + CARD_HEIGHT / 2;
            const isForward = x2 > x1;
            const dx = isForward ? Math.max(24, (x2 - x1) * 0.5) : 36;
            const d = isForward
              ? `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`
              : `M ${x1} ${y1} C ${x1 + dx} ${y1 - 36}, ${x2 - dx} ${y2 - 36}, ${x2} ${y2}`;

            return (
              <path
                key={`${edge.fromNodeId}:${edge.toNodeId}:${edge.edgeType}`}
                d={d}
                fill="none"
                stroke="currentColor"
                strokeWidth={2}
                strokeDasharray={edge.edgeType === "variant_of" ? "6 4" : undefined}
                className={edge.edgeType === "variant_of" ? "text-primary/60" : "text-border"}
              />
            );
          })}
        </svg>

        {layout.layers.flatMap((layer) =>
          layer.nodes.map((placement) => {
            const { node } = placement;
            const x = PADDING + placement.layer * (CARD_WIDTH + COL_GAP);
            const y = PADDING + placement.order * (CARD_HEIGHT + ROW_GAP);
            const isSelected = selectedNodeId === node.id;
            const hasPending = pendingNodeIds.has(node.id);
            const stateInfo = nodeStatePresentation(node.state, messages);
            const kindInfo = nodeKindPresentation(node.nodeKind, messages);
            const KindIcon = kindInfo.Icon;
            const title = nodeDisplayTitle(node);

            return (
              <div
                key={node.id}
                style={{ left: x, top: y, width: CARD_WIDTH, height: CARD_HEIGHT }}
                className={cn(
                  "absolute flex flex-col justify-between rounded-xl border bg-card p-2.5 shadow-xs transition-colors",
                  isSelected
                    ? "border-primary bg-accent/25 ring-2 ring-inset ring-primary/35"
                    : "hover:border-foreground/30",
                )}
              >
                <button
                  type="button"
                  aria-pressed={isSelected}
                  onClick={() => onSelectNode(node.id)}
                  className="flex min-h-0 min-w-0 flex-1 cursor-pointer flex-col justify-between rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <div className="flex w-full items-start justify-between gap-1.5">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        {hasPending ? (
                          <span
                            aria-label={gt`Pending approval`}
                            className="size-2 shrink-0 rounded-full bg-warning motion-safe:animate-pulse"
                          />
                        ) : null}
                        <span className="truncate text-xs font-semibold text-foreground">
                          {title}
                        </span>
                      </div>
                      {title !== node.id ? (
                        <div className="truncate font-mono text-2xs text-muted-foreground">
                          {node.id}
                        </div>
                      ) : null}
                    </div>
                    <Badge size="sm" variant={stateInfo.variant}>
                      {stateInfo.label}
                    </Badge>
                  </div>

                  <div className="flex w-full flex-wrap items-center justify-between gap-1 pt-1 text-2xs text-muted-foreground">
                    <span className="inline-flex min-w-0 items-center gap-1">
                      <KindIcon className="size-3 shrink-0" />
                      <span className="truncate">{kindInfo.label}</span>
                      {node.providerId ? (
                        <span className="truncate font-mono">
                          · {node.providerId}
                          {node.modelId ? `/${node.modelId}` : ""}
                        </span>
                      ) : null}
                    </span>
                    <span className="shrink-0 font-mono">
                      <T>
                        #<Var>{node.attempt}</Var>
                      </T>{" "}
                      · {formatT3FlowMicroUsd(node.spentMicroUsd)}
                    </span>
                  </div>
                </button>

                {node.nodeKind === "selector" ? (
                  <div className="flex items-center justify-end pt-1">
                    <Button
                      size="micro"
                      variant="outline"
                      onClick={() => onCompareSelector(node.id)}
                    >
                      <T>Compare</T>
                    </Button>
                  </div>
                ) : null}
              </div>
            );
          }),
        )}
      </div>
    </div>
  );
}
