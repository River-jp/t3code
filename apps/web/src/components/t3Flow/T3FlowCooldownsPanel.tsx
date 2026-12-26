import { useAtomValue } from "@effect/atom-react";
import { secondTick } from "@t3tools/client-runtime/clock";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { formatT3FlowDurationMs } from "@t3tools/client-runtime/state/t3Flow";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { T3FlowCooldownListResult } from "@t3tools/contracts/t3Flow";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import { AlertCircleIcon, ClockIcon, Trash2Icon } from "lucide-react";
import { useState, useSyncExternalStore } from "react";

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
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Spinner } from "../ui/spinner";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import { toastManager } from "../ui/toast";
import { formatTimestamp } from "./t3FlowPresentation";

type CooldownRecord = T3FlowCooldownListResult["cooldowns"][number];

type ClearTarget =
  | { readonly kind: "all" }
  | { readonly kind: "single"; readonly cooldown: CooldownRecord };

export function T3FlowCooldownsPanel({
  environmentId,
  daemonRunning,
}: {
  readonly environmentId: EnvironmentId;
  readonly daemonRunning: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [includeExpired, setIncludeExpired] = useState(false);
  const [confirmTarget, setConfirmTarget] = useState<ClearTarget | null>(null);
  const [isClearing, setIsClearing] = useState(false);

  const nowMs = useSyncExternalStore(
    secondTick.subscribe,
    secondTick.getSnapshot,
    secondTick.getSnapshot,
  );
  const canClear = useAtomValue(t3FlowEnvironment.clearCooldowns.permissionAtom(environmentId));
  const clearCooldowns = useAtomCommand(t3FlowEnvironment.clearCooldowns, {
    reportFailure: false,
  });

  const cooldownsQuery = useEnvironmentQuery(
    daemonRunning
      ? t3FlowEnvironment.listCooldowns({
          environmentId,
          input: { includeExpired },
        })
      : null,
    messages,
  );

  const cooldowns = cooldownsQuery.data?.cooldowns ?? [];

  const handleConfirmClear = async () => {
    if (!confirmTarget || !canClear) return;
    setIsClearing(true);
    const input =
      confirmTarget.kind === "all"
        ? { all: true }
        : {
            providerId: confirmTarget.cooldown.providerId,
            profileId: confirmTarget.cooldown.profileId,
            modelId: confirmTarget.cooldown.modelId,
          };
    const result = await clearCooldowns({ environmentId, input });
    setIsClearing(false);

    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not clear cooldowns`,
        description: thrownErrorMessage(error, messages) ?? gt`The cooldown request failed.`,
      });
      return;
    }

    toastManager.add({
      type: "success",
      title: gt`${plural(
        { count: result.value.cleared },
        {
          one: part`Cleared ${{ count: result.value.cleared }} cooldown`,
          other: part`Cleared ${{ count: result.value.cleared }} cooldowns`,
        },
      )}`,
    });
    setConfirmTarget(null);
  };

  if (!daemonRunning) {
    return (
      <Empty size="compact">
        <EmptyMedia variant="icon">
          <ClockIcon />
        </EmptyMedia>
        <EmptyHeader>
          <EmptyTitle>
            <T>Daemon is not running</T>
          </EmptyTitle>
          <EmptyDescription>
            <T>Start or reconnect the t3-flow daemon to inspect provider cooldowns.</T>
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <label className="flex cursor-pointer items-center gap-2 text-sm">
          <Checkbox
            checked={includeExpired}
            onCheckedChange={(checked) => setIncludeExpired(checked === true)}
          />
          <span>
            <T>Show expired cooldowns</T>
          </span>
        </label>

        <Button
          size="sm"
          variant="destructive-outline"
          disabled={!canClear || cooldowns.length === 0 || isClearing}
          onClick={() => setConfirmTarget({ kind: "all" })}
        >
          <Trash2Icon className="size-3.5" />
          <T>Clear All</T>
        </Button>
      </div>

      {cooldownsQuery.data === null && cooldownsQuery.isPending ? (
        <div className="flex items-center justify-center py-12">
          <Spinner size="md" />
        </div>
      ) : cooldownsQuery.data === null && cooldownsQuery.error ? (
        <Alert variant="error">
          <AlertCircleIcon />
          <AlertTitle>
            <T>Could not load cooldowns</T>
          </AlertTitle>
          <AlertDescription>{cooldownsQuery.error}</AlertDescription>
          <AlertAction>
            <Button size="xs" variant="outline" onClick={cooldownsQuery.refresh}>
              <T>Retry</T>
            </Button>
          </AlertAction>
        </Alert>
      ) : cooldowns.length === 0 ? (
        <Empty size="compact">
          <EmptyMedia variant="icon">
            <ClockIcon />
          </EmptyMedia>
          <EmptyHeader>
            <EmptyTitle>
              <T>No cooldowns</T>
            </EmptyTitle>
            <EmptyDescription>
              <T>All providers and models are currently eligible for scheduling.</T>
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <div className="rounded-xl border bg-card">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>
                  <T>Provider</T>
                </TableHead>
                <TableHead>
                  <T>Profile</T>
                </TableHead>
                <TableHead>
                  <T>Model</T>
                </TableHead>
                <TableHead>
                  <T>Kind</T>
                </TableHead>
                <TableHead>
                  <T>Remaining</T>
                </TableHead>
                <TableHead>
                  <T>Reason</T>
                </TableHead>
                <TableHead className="text-right">
                  <T>Actions</T>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {cooldowns.map((cooldown) => {
                const remainingMs = cooldown.expiresAt - nowMs;
                const expired = remainingMs <= 0;
                return (
                  <TableRow
                    key={`${cooldown.providerId}:${cooldown.authBucket}:${cooldown.profileId}:${cooldown.modelId}`}
                  >
                    <TableCell>
                      <span className="font-medium">{cooldown.providerId}</span>
                    </TableCell>
                    <TableCell>
                      <span className="font-mono">{cooldown.profileId || "-"}</span>
                    </TableCell>
                    <TableCell>
                      <span className="font-mono">{cooldown.modelId || "-"}</span>
                    </TableCell>
                    <TableCell>
                      <Badge size="sm" variant={cooldown.kind === "auth" ? "error" : "warning"}>
                        {cooldown.kind}
                      </Badge>
                    </TableCell>
                    <TableCell>
                      <div className="flex flex-col">
                        <span>
                          {expired ? (
                            <span className="text-muted-foreground">
                              <T>Expired</T>
                            </span>
                          ) : (
                            formatT3FlowDurationMs(remainingMs)
                          )}
                        </span>
                        <span className="text-xs text-muted-foreground">
                          {formatTimestamp(cooldown.expiresAt)}
                        </span>
                      </div>
                    </TableCell>
                    <TableCell>
                      <span className="block max-w-xs whitespace-normal text-muted-foreground">
                        {cooldown.reason ?? "-"}
                      </span>
                    </TableCell>
                    <TableCell className="text-right">
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={!canClear || isClearing}
                        onClick={() => setConfirmTarget({ kind: "single", cooldown })}
                      >
                        <T>Clear</T>
                      </Button>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}

      <AlertDialog
        open={confirmTarget !== null}
        onOpenChange={(open) => {
          if (!open && !isClearing) setConfirmTarget(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirmTarget?.kind === "all" ? (
                <T>Clear all provider cooldowns?</T>
              ) : (
                <T>Clear provider cooldown?</T>
              )}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirmTarget?.kind === "all" ? (
                <T>
                  This removes all active provider and model cooldowns so they can be scheduled
                  immediately.
                </T>
              ) : confirmTarget ? (
                <T>
                  Clear cooldown for{" "}
                  <span className="font-mono text-foreground">
                    <Var>{confirmTarget.cooldown.providerId}</Var> /{" "}
                    <Var>{confirmTarget.cooldown.modelId || "*"}</Var>
                  </span>
                  ?
                </T>
              ) : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" disabled={isClearing} />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={!canClear || isClearing}
              onClick={() => void handleConfirmClear()}
            >
              {isClearing ? <T>Clearing...</T> : <T>Clear</T>}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
}
