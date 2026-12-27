import { useAtomValue } from "@effect/atom-react";
import {
  INITIAL_T3_FLOW_RUN_EVENTS_STATE,
  MAX_T3_FLOW_RUN_EVENT_BUFFER,
} from "@t3tools/client-runtime/state/t3Flow";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { part, plural, T, useGT, Var } from "gt-react";
import { AlertCircleIcon } from "lucide-react";
import { useState } from "react";

import { t3FlowEnvironment } from "~/state/t3Flow";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { formatTimestamp } from "./t3FlowPresentation";

function T3FlowRunEventLogBody({
  environmentId,
  runId,
}: {
  readonly environmentId: EnvironmentId;
  readonly runId: string;
}) {
  const gt = useGT();
  const [typeFilter, setTypeFilter] = useState("");
  const result = useAtomValue(t3FlowEnvironment.runEvents({ environmentId, runId }));
  const state = AsyncResult.getOrElse(result, () => INITIAL_T3_FLOW_RUN_EVENTS_STATE);
  const needle = typeFilter.trim().toLowerCase();
  const filteredEvents = needle
    ? state.events.filter(
        (ev) =>
          ev.type.toLowerCase().includes(needle) ||
          (ev.nodeId?.toLowerCase().includes(needle) ?? false),
      )
    : state.events;
  const newestFirst = [...filteredEvents].reverse();

  return (
    <div className="flex flex-col gap-3 pt-2">
      {state.status === "too_many_streams" ? (
        <Alert variant="warning">
          <AlertCircleIcon />
          <AlertTitle>
            <T>Live event stream limit reached</T>
          </AlertTitle>
          <AlertDescription>
            <T>
              Too many active event streams are open on this daemon (max 8). Close another live log
              to stream this run.
            </T>
          </AlertDescription>
        </Alert>
      ) : null}

      {state.resyncCount > 0 ? (
        <Alert variant="info">
          <AlertCircleIcon />
          <AlertTitle>
            <T>
              Stream resynchronized (<Var>{state.resyncCount}</Var>)
            </T>
          </AlertTitle>
          <AlertDescription>
            <T>Events were resynced after a stream lag or reconnect.</T>
          </AlertDescription>
        </Alert>
      ) : null}

      {state.truncatedBuffer ? (
        <p className="text-xs text-muted-foreground">
          <T>
            Showing the latest <Var>{MAX_T3_FLOW_RUN_EVENT_BUFFER}</Var> buffered events.
          </T>
        </p>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <Input
          size="compact"
          className="max-w-xs"
          aria-label={gt`Filter events`}
          placeholder={gt`Filter by event type or node ID...`}
          value={typeFilter}
          onChange={(event) => setTypeFilter(event.target.value)}
        />
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          {result.waiting && state.events.length === 0 ? <Spinner size="xs" /> : null}
          <Badge size="sm" variant={state.status === "live" ? "info" : "secondary"}>
            {state.status}
          </Badge>
          <span>
            {gt`${plural(
              { count: filteredEvents.length },
              {
                one: part`${{ count: filteredEvents.length }} event`,
                other: part`${{ count: filteredEvents.length }} events`,
              },
            )}`}
          </span>
        </div>
      </div>

      {newestFirst.length === 0 ? (
        <p className="rounded-lg border bg-muted/20 p-3 text-xs text-muted-foreground">
          {state.events.length === 0 ? (
            <T>Waiting for run events...</T>
          ) : (
            <T>No events match this filter.</T>
          )}
        </p>
      ) : (
        <div className="max-h-80 overflow-y-auto rounded-lg border bg-card">
          <div className="flex flex-col divide-y">
            {newestFirst.map((ev) => (
              <div key={ev.seq} className="flex flex-col gap-1 p-2.5 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-muted-foreground">#{ev.seq}</span>
                  <Badge size="sm" variant="outline">
                    <span className="font-mono">{ev.type}</span>
                  </Badge>
                  {ev.nodeId ? (
                    <Badge size="sm" variant="secondary">
                      <span className="font-mono">{ev.nodeId}</span>
                    </Badge>
                  ) : null}
                  {ev.attemptNo !== null ? (
                    <span className="font-mono text-muted-foreground">
                      <T>
                        attempt <Var>{ev.attemptNo}</Var>
                      </T>
                    </span>
                  ) : null}
                  <span className="ml-auto text-muted-foreground">{formatTimestamp(ev.ts)}</span>
                </div>
                <pre className="overflow-x-auto rounded bg-muted/40 p-1.5 font-mono text-2xs text-foreground">
                  {JSON.stringify(ev.payload)}
                </pre>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

export function T3FlowRunEventLog({
  environmentId,
  runId,
}: {
  readonly environmentId: EnvironmentId;
  readonly runId: string;
}) {
  const [expanded, setExpanded] = useState(false);

  return (
    <section className="rounded-xl border bg-card p-3">
      <Collapsible open={expanded} onOpenChange={setExpanded}>
        <CollapsibleTrigger
          render={<CollapsibleSectionHeader expanded={expanded} tone="emphasized" />}
        >
          <T>Live Run Event Log</T>
        </CollapsibleTrigger>
        <CollapsiblePanel>
          {expanded ? <T3FlowRunEventLogBody environmentId={environmentId} runId={runId} /> : null}
        </CollapsiblePanel>
      </Collapsible>
    </section>
  );
}
