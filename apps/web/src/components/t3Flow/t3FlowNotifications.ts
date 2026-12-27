import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { T3FlowAttentionResult } from "@t3tools/contracts/t3Flow";
import type { AnyRouter } from "@tanstack/react-router";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { getMessages, msg } from "gt-react";
import { CircleAlertIcon, ShieldQuestionIcon } from "lucide-react";
import { createElement } from "react";

import { getClientSettings, subscribeClientSettings } from "~/hooks/useSettings";
import { environmentSummaries } from "~/state/presentation";
import { t3FlowCapableEnvironmentIdsAtom, t3FlowEnvironment } from "~/state/t3Flow";
import {
  hasDesktopNotifications,
  hasNotificationSound,
  playNotificationSound,
} from "~/threadNotifications";
import type { MessageResolver } from "~/i18n/messages";
import { toastManager } from "../ui/toast";

const TAG_HASH_OFFSET_BASIS = 0xcbf29ce484222325n;
const TAG_HASH_PRIME = 0x100000001b3n;
const TAG_HASH_MASK = 0xffffffffffffffffn;

/** Windows-safe short notification tag (<= 64 chars). */
export function t3FlowNotificationTag(environmentId: EnvironmentId, key: string): string {
  const input = `${environmentId}:${key}`;
  let hash = TAG_HASH_OFFSET_BASIS;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= BigInt(input.charCodeAt(index));
    hash = (hash * TAG_HASH_PRIME) & TAG_HASH_MASK;
  }
  return `f_${hash.toString(16).padStart(16, "0")}`;
}

export interface T3FlowNotificationCallbacks {
  readonly trackFlowNotification: (
    environmentId: EnvironmentId,
    tagKey: string,
    notification: Notification,
  ) => void;
  readonly untrackFlowNotification: (tag: string) => void;
  readonly isViewingFlowRun: (environmentId: EnvironmentId, runId: string) => boolean;
}

type ToastId = ReturnType<typeof toastManager.add>;

interface AttentionSnapshotEntry {
  readonly key: string;
  readonly kind: "approval" | "runError";
  readonly runId: string;
  readonly nodeId: string | null;
  /** Resolved when shown: the catalog of the language on screen loads asynchronously. */
  readonly title: string;
  readonly body: string;
}

export function extractT3FlowAttentionEntries(
  attention: T3FlowAttentionResult,
): ReadonlyArray<AttentionSnapshotEntry> {
  const entries: AttentionSnapshotEntry[] = [];
  for (const item of attention.items) {
    const title = msg("Flow approval needed");
    const nodeLabel = item.nodeTitle ?? item.nodeId;
    const body = nodeLabel ? `${item.workflowId} · ${nodeLabel}` : item.workflowId;
    entries.push({
      key: `approval:${item.approval.id}`,
      kind: "approval",
      runId: item.runId,
      nodeId: item.nodeId,
      title,
      body,
    });
  }
  for (const runError of attention.runErrors) {
    entries.push({
      key: `runError:${runError.runId}:${runError.error.at}`,
      kind: "runError",
      runId: runError.runId,
      nodeId: null,
      title: msg("Flow run error"),
      body: `${runError.workflowId}: ${runError.error.message}`,
    });
  }
  return entries;
}

export interface T3FlowAttentionTrackerUpdate {
  readonly staleKeys: ReadonlyArray<string>;
  readonly newEntries: ReadonlyArray<AttentionSnapshotEntry>;
}

/**
 * Only the first snapshot is a silent baseline. Every later snapshot (including one fetched after a
 * resync or reconnect) is authoritative: unseen keys are announced, vanished keys are pruned.
 * Approval ids are persistent daemon ids, so a key announced once is never announced again.
 */
export function createT3FlowAttentionTracker() {
  let hasBaseline = false;
  const seenKeys = new Set<string>();
  const activeKeys = new Set<string>();

  return {
    /** Whether the latest snapshot still holds the key. */
    isActive: (key: string): boolean => activeKeys.has(key),
    reset(): ReadonlyArray<string> {
      hasBaseline = false;
      seenKeys.clear();
      const cleared = Array.from(activeKeys);
      activeKeys.clear();
      return cleared;
    },
    process(
      result: AsyncResult.AsyncResult<T3FlowAttentionResult, unknown>,
    ): T3FlowAttentionTrackerUpdate | null {
      if (result._tag !== "Success" || result.waiting) {
        return null;
      }

      const entries = extractT3FlowAttentionEntries(result.value);
      const currentKeys = new Set(entries.map((entry) => entry.key));

      const staleKeys: string[] = [];
      for (const key of activeKeys) {
        if (!currentKeys.has(key)) {
          staleKeys.push(key);
          activeKeys.delete(key);
        }
      }

      const newEntries: AttentionSnapshotEntry[] = [];
      for (const entry of entries) {
        activeKeys.add(entry.key);
        if (!seenKeys.has(entry.key)) {
          seenKeys.add(entry.key);
          if (hasBaseline) {
            newEntries.push(entry);
          }
        }
      }
      hasBaseline = true;
      return { staleKeys, newEntries };
    },
  };
}

interface WatchedFlowEnvironment {
  readonly stop: () => void;
}

export function startT3FlowNotifications(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
  callbacks: T3FlowNotificationCallbacks,
): () => void {
  const watched = new Map<EnvironmentId, WatchedFlowEnvironment>();
  const openToasts = new Map<
    string,
    {
      readonly environmentId: EnvironmentId;
      readonly runId: string;
      readonly toastIds: Array<ToastId>;
    }
  >();

  const forgetToast = (compositeKey: string, toastId: ToastId) => {
    const existing = openToasts.get(compositeKey);
    if (!existing) return;
    const remaining = existing.toastIds.filter((id) => id !== toastId);
    if (remaining.length === 0) {
      openToasts.delete(compositeKey);
    } else {
      openToasts.set(compositeKey, { ...existing, toastIds: remaining });
    }
  };

  const closeToasts = (
    predicate: (entry: {
      readonly compositeKey: string;
      readonly environmentId: EnvironmentId;
      readonly runId: string;
    }) => boolean,
  ) => {
    for (const [compositeKey, entry] of openToasts) {
      if (!predicate({ compositeKey, environmentId: entry.environmentId, runId: entry.runId })) {
        continue;
      }
      for (const toastId of entry.toastIds) {
        toastManager.close(toastId);
      }
      openToasts.delete(compositeKey);
    }
  };

  const closeOpenedFlowRunToasts = () => {
    closeToasts((entry) => callbacks.isViewingFlowRun(entry.environmentId, entry.runId));
  };

  const presentEntry = (
    environmentId: EnvironmentId,
    entry: AttentionSnapshotEntry,
    m: MessageResolver,
  ) => {
    const { notificationMode: mode, inAppNotificationsEnabled } = getClientSettings();
    const navigateToFlows = () => {
      void router.navigate({
        to: "/flows",
        search: {
          env: environmentId,
          tab: "attention",
          runId: entry.runId,
          ...(entry.nodeId ? { nodeId: entry.nodeId } : {}),
        },
      });
    };

    if (hasNotificationSound(mode)) {
      void playNotificationSound("input", () =>
        hasNotificationSound(getClientSettings().notificationMode),
      );
    }

    if (
      inAppNotificationsEnabled &&
      document.visibilityState === "visible" &&
      document.hasFocus() &&
      !callbacks.isViewingFlowRun(environmentId, entry.runId)
    ) {
      const compositeKey = `${environmentId}:${entry.key}`;
      const toastId: ToastId = toastManager.add({
        onRemove: () => forgetToast(compositeKey, toastId),
        type: entry.kind === "runError" ? "error" : "warning",
        title: m(entry.title),
        description: entry.body,
        data: {
          hideCopyButton: true,
          leadingIcon:
            entry.kind === "runError"
              ? createElement(CircleAlertIcon, {
                  "aria-hidden": true,
                  className: "size-4 text-destructive-foreground",
                })
              : createElement(ShieldQuestionIcon, {
                  "aria-hidden": true,
                  className: "size-4 text-warning-foreground",
                }),
        },
        actionProps: {
          children: m(msg("Open flows")),
          onClick: () => {
            toastManager.close(toastId);
            navigateToFlows();
          },
        },
      });
      const existing = openToasts.get(compositeKey);
      openToasts.set(compositeKey, {
        environmentId,
        runId: entry.runId,
        toastIds: [...(existing?.toastIds ?? []), toastId],
      });
      return;
    }

    if (
      !hasDesktopNotifications(mode) ||
      (document.visibilityState === "visible" && document.hasFocus()) ||
      typeof Notification === "undefined" ||
      Notification.permission !== "granted"
    ) {
      return;
    }

    const tag = t3FlowNotificationTag(environmentId, entry.key);
    try {
      const notification = new Notification(m(entry.title), {
        body: entry.body,
        tag,
        silent: true,
      });
      callbacks.trackFlowNotification(environmentId, entry.key, notification);
      notification.addEventListener("click", () => {
        notification.close();
        window.focus();
        void window.desktopBridge?.revealWindow().catch(() => undefined);
        navigateToFlows();
      });
    } catch {
      // Some browsers expose Notification but reject desktop presentation.
    }
  };

  const trackers = new Map<EnvironmentId, ReturnType<typeof createT3FlowAttentionTracker>>();

  // Seen keys outlive a dropped connection or a stopped daemon; only a removed environment, disabled
  // notifications or teardown forget them, so reconnecting neither re-baselines nor re-announces.
  const forgetEnvironment = (environmentId: EnvironmentId) => {
    const tracker = trackers.get(environmentId);
    if (!tracker) return;
    trackers.delete(environmentId);
    for (const key of tracker.reset()) {
      callbacks.untrackFlowNotification(t3FlowNotificationTag(environmentId, key));
    }
    closeToasts((toast) => toast.environmentId === environmentId);
  };

  const watchEnvironment = (environmentId: EnvironmentId): WatchedFlowEnvironment => {
    let stopPassive: (() => void) | null = null;
    let stopAttention: (() => void) | null = null;

    let tracker = trackers.get(environmentId);
    if (!tracker) {
      tracker = createT3FlowAttentionTracker();
      trackers.set(environmentId, tracker);
    }
    const attentionTracker = tracker;

    const detachAttention = () => {
      stopAttention?.();
      stopAttention = null;
    };

    const attachAttention = () => {
      if (stopAttention !== null) return;

      stopAttention = registry.subscribe(
        t3FlowEnvironment.passiveAttention({ environmentId, input: {} }),
        (result) => {
          const update = attentionTracker.process(result);
          if (!update) return;

          for (const key of update.staleKeys) {
            callbacks.untrackFlowNotification(t3FlowNotificationTag(environmentId, key));
            const compositeKey = `${environmentId}:${key}`;
            closeToasts((toast) => toast.compositeKey === compositeKey);
          }

          if (update.newEntries.length === 0) return;
          void getMessages().then((m) => {
            // Notifications may have been turned off, or the request answered, while loading.
            if (trackers.get(environmentId) !== attentionTracker) return;
            for (const entry of update.newEntries) {
              if (attentionTracker.isActive(entry.key)) presentEntry(environmentId, entry, m);
            }
          });
        },
        { immediate: true },
      );
    };

    const attachPassive = () => {
      if (stopPassive !== null) return;

      const unsubDaemon = registry.subscribe(
        t3FlowEnvironment.passiveDaemonStatus(environmentId),
        (daemonStatus) => {
          if (daemonStatus?.state === "running") {
            attachAttention();
          } else {
            detachAttention();
          }
        },
        { immediate: true },
      );

      stopPassive = () => {
        unsubDaemon();
        detachAttention();
      };
    };

    const detachPassive = () => {
      stopPassive?.();
      stopPassive = null;
    };

    const unsubStatus = registry.subscribe(
      t3FlowEnvironment.status({ environmentId, input: {} }),
      (result) => {
        const available = result._tag === "Success" && result.value.available === true;
        if (available) {
          attachPassive();
        } else {
          detachPassive();
        }
      },
      { immediate: true },
    );

    return {
      stop: () => {
        unsubStatus();
        detachPassive();
      },
    };
  };

  const syncEnvironments = () => {
    const { notificationMode, inAppNotificationsEnabled } = getClientSettings();
    const enabled = notificationMode !== "off" || inAppNotificationsEnabled;
    if (!enabled) {
      closeToasts(() => true);
    }
    const capableIds = enabled ? registry.get(t3FlowCapableEnvironmentIdsAtom) : [];
    const activeIds = new Set(capableIds);
    const knownIds = new Set(enabled ? registry.get(environmentSummaries.environmentIdsAtom) : []);

    for (const [environmentId, entry] of watched) {
      if (activeIds.has(environmentId)) continue;
      entry.stop();
      watched.delete(environmentId);
    }
    for (const environmentId of trackers.keys()) {
      if (!knownIds.has(environmentId)) forgetEnvironment(environmentId);
    }
    for (const environmentId of capableIds) {
      if (!watched.has(environmentId)) {
        watched.set(environmentId, watchEnvironment(environmentId));
      }
    }
  };

  const unsubSettings = subscribeClientSettings(syncEnvironments);
  const unsubCapable = registry.subscribe(t3FlowCapableEnvironmentIdsAtom, syncEnvironments);
  const unsubKnown = registry.subscribe(environmentSummaries.environmentIdsAtom, syncEnvironments);
  const unsubRoute = router.subscribe("onResolved", closeOpenedFlowRunToasts);
  syncEnvironments();

  return () => {
    unsubSettings();
    unsubCapable();
    unsubKnown();
    unsubRoute();
    for (const entry of watched.values()) {
      entry.stop();
    }
    watched.clear();
    for (const environmentId of Array.from(trackers.keys())) {
      forgetEnvironment(environmentId);
    }
    closeToasts(() => true);
  };
}
