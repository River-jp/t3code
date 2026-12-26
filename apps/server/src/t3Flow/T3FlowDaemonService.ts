import {
  isT3FlowGlobalInvalidationEventType,
  type T3FlowArtifactResult,
  type T3FlowAttentionResult,
  type T3FlowCancelNodeInput,
  type T3FlowCancelNodeResult,
  type T3FlowCancelRunInput,
  type T3FlowCancelRunResult,
  type T3FlowClearCooldownsInput,
  type T3FlowClearCooldownsResult,
  type T3FlowCooldownListResult,
  type T3FlowDaemonStatus,
  type T3FlowDaemonUnavailableReason,
  T3FlowError,
  type T3FlowGetArtifactInput,
  type T3FlowGetAttentionInput,
  type T3FlowGetNodeDiffInput,
  type T3FlowGetNodeInput,
  type T3FlowGetRunInput,
  type T3FlowGetSelectorCompareInput,
  type T3FlowGlobalStreamEvent,
  type T3FlowListCooldownsInput,
  type T3FlowListRunsInput,
  type T3FlowListRunsResult,
  type T3FlowListWorkflowsInput,
  type T3FlowNodeDetailResult,
  type T3FlowNodeDiffResult,
  type T3FlowPauseRunInput,
  type T3FlowReopenNodeInput,
  type T3FlowReopenNodeResult,
  type T3FlowResolveApprovalInput,
  type T3FlowResolveApprovalResult,
  type T3FlowResumeRunInput,
  type T3FlowResumeRunResult,
  type T3FlowRunDetailResult,
  type T3FlowRunMutationResult,
  type T3FlowRunStreamEvent,
  type T3FlowSelectorCompareResult,
  type T3FlowStartRunInput,
  type T3FlowStartRunResult,
  T3FlowStoredEvent,
  type T3FlowSubscribeEventsInput,
  type T3FlowSubscribeRunEventsInput,
  type T3FlowUnpauseRunInput,
  type T3FlowWorkflowListResult,
} from "@t3tools/contracts/t3Flow";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as RcMap from "effect/RcMap";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import {
  buildT3FlowChildEnv,
  resolveT3FlowCli,
  resolveT3FlowDaemonPaths,
  type T3FlowCliOverrides,
  type T3FlowCliResolution,
} from "./T3FlowCliResolver.ts";
import * as T3FlowDaemonClient from "./T3FlowDaemonClient.ts";

const SUPPORTED_PROTOCOL_PREFIX = "0.4.";
const MAX_READY_LINE_BYTES = 64 * 1024;
const MAX_STDERR_RING_BYTES = 4 * 1024;
const MAX_GLOBAL_SUBSCRIBER_QUEUE = 256;
const MAX_RUN_RING_BUFFER = 200;
const MAX_CONCURRENT_RUN_STREAMS = 8;
const TOKEN_RANDOM_BYTES = 32;
const MAX_BACKOFF_MS = 60_000;
const STABLE_RUN_RESET_MS = 30_000;

const computeExponentialBackoffMs = (baseMs: number, priorFailures: number): number =>
  Math.min(MAX_BACKOFF_MS, baseMs * 2 ** Math.min(priorFailures, 6));

export interface T3FlowDaemonConfigValue extends T3FlowCliOverrides {
  readonly readyTimeoutMs: number;
  readonly gracefulShutdownMs: number;
  readonly readyTimeoutBackoffMs: number;
  readonly crashBackoffMs: number;
  readonly lockRetryDelaysMs: readonly number[];
  readonly lockExhaustedCooldownMs: number;
  readonly sseReconnectDelayMs: number;
}

export class T3FlowDaemonConfig extends Context.Reference<T3FlowDaemonConfigValue>(
  "t3/t3Flow/T3FlowDaemonConfig",
  {
    defaultValue: () => ({
      readyTimeoutMs: 60_000,
      gracefulShutdownMs: 12_000,
      readyTimeoutBackoffMs: 10_000,
      crashBackoffMs: 1_000,
      lockRetryDelaysMs: [2_000, 4_000, 6_000],
      lockExhaustedCooldownMs: 30_000,
      sseReconnectDelayMs: 1_000,
    }),
  },
) {}

export class T3FlowDaemonService extends Context.Service<
  T3FlowDaemonService,
  {
    readonly status: Effect.Effect<T3FlowDaemonStatus, T3FlowError>;
    readonly listWorkflows: (
      input: T3FlowListWorkflowsInput,
    ) => Effect.Effect<T3FlowWorkflowListResult, T3FlowError>;
    readonly listRuns: (
      input: T3FlowListRunsInput,
    ) => Effect.Effect<T3FlowListRunsResult, T3FlowError>;
    readonly getRun: (
      input: T3FlowGetRunInput,
    ) => Effect.Effect<T3FlowRunDetailResult, T3FlowError>;
    readonly getNode: (
      input: T3FlowGetNodeInput,
    ) => Effect.Effect<T3FlowNodeDetailResult, T3FlowError>;
    readonly getNodeDiff: (
      input: T3FlowGetNodeDiffInput,
    ) => Effect.Effect<T3FlowNodeDiffResult, T3FlowError>;
    readonly getSelectorCompare: (
      input: T3FlowGetSelectorCompareInput,
    ) => Effect.Effect<T3FlowSelectorCompareResult, T3FlowError>;
    readonly getArtifact: (
      input: T3FlowGetArtifactInput,
    ) => Effect.Effect<T3FlowArtifactResult, T3FlowError>;
    readonly getAttention: (
      input: T3FlowGetAttentionInput,
    ) => Effect.Effect<T3FlowAttentionResult, T3FlowError>;
    readonly listCooldowns: (
      input: T3FlowListCooldownsInput,
    ) => Effect.Effect<T3FlowCooldownListResult, T3FlowError>;
    readonly subscribeEvents: (
      input: T3FlowSubscribeEventsInput,
    ) => Stream.Stream<T3FlowGlobalStreamEvent, T3FlowError>;
    readonly subscribeRunEvents: (
      input: T3FlowSubscribeRunEventsInput,
    ) => Stream.Stream<T3FlowRunStreamEvent, T3FlowError>;
    readonly startRun: (
      input: T3FlowStartRunInput,
    ) => Effect.Effect<T3FlowStartRunResult, T3FlowError>;
    readonly resumeRun: (
      input: T3FlowResumeRunInput,
    ) => Effect.Effect<T3FlowResumeRunResult, T3FlowError>;
    readonly pauseRun: (
      input: T3FlowPauseRunInput,
    ) => Effect.Effect<T3FlowRunMutationResult, T3FlowError>;
    readonly unpauseRun: (
      input: T3FlowUnpauseRunInput,
    ) => Effect.Effect<T3FlowRunMutationResult, T3FlowError>;
    readonly cancelRun: (
      input: T3FlowCancelRunInput,
    ) => Effect.Effect<T3FlowCancelRunResult, T3FlowError>;
    readonly cancelNode: (
      input: T3FlowCancelNodeInput,
    ) => Effect.Effect<T3FlowCancelNodeResult, T3FlowError>;
    readonly reopenNode: (
      input: T3FlowReopenNodeInput,
    ) => Effect.Effect<T3FlowReopenNodeResult, T3FlowError>;
    readonly resolveApproval: (
      input: T3FlowResolveApprovalInput,
      options?: { readonly actor?: string | undefined },
    ) => Effect.Effect<T3FlowResolveApprovalResult, T3FlowError>;
    readonly clearCooldowns: (
      input: T3FlowClearCooldownsInput,
    ) => Effect.Effect<T3FlowClearCooldownsResult, T3FlowError>;
  }
>()("t3/t3Flow/T3FlowDaemonService") {}

interface RunningHandle {
  readonly endpoint: T3FlowDaemonClient.DaemonEndpoint;
  readonly protocolVersion: string;
  readonly child: ChildProcessSpawner.ChildProcessHandle;
  readonly childScope: Scope.Closeable;
  readonly startedAtMs: number;
  readonly priorFailures: number;
}

type SupervisorState =
  | { readonly _tag: "Stopped" }
  | { readonly _tag: "Starting"; readonly deferred: Deferred.Deferred<RunningHandle, T3FlowError> }
  | { readonly _tag: "Running"; readonly handle: RunningHandle }
  | {
      readonly _tag: "Backoff";
      readonly untilMs: number;
      readonly reason: T3FlowDaemonUnavailableReason;
      readonly lockRetries: number;
      readonly consecutiveFailures: number;
    };

type StartupLineEvent =
  | { readonly kind: "line"; readonly line: string }
  | { readonly kind: "eof" }
  | { readonly kind: "too_large" };

const GlobalSnapshotPayloadSchema = Schema.Struct({
  activeRunIds: Schema.Array(Schema.String),
  queuedRunIds: Schema.Array(Schema.String),
  pendingApprovalCount: Schema.Int,
  runErrorCount: Schema.Int,
});

const GlobalDaemonEventPayloadSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("daemon.run.active"),
    runId: Schema.String,
    active: Schema.Boolean,
    queued: Schema.Boolean,
    ts: Schema.Int,
  }),
  Schema.Struct({
    kind: Schema.Literal("daemon.run.failed"),
    runId: Schema.String,
    ts: Schema.Int,
  }),
]);

const GlobalResyncPayloadSchema = Schema.Struct({
  reason: Schema.String,
  ts: Schema.Int,
});

const GlobalWrappedStoredEventSchema = Schema.Struct({
  kind: Schema.Literal("event"),
  event: T3FlowStoredEvent,
});

const RunLaggedPayloadSchema = Schema.Struct({
  lastSentSeq: Schema.NullOr(Schema.Int),
});

const decodeGlobalSnapshot = Schema.decodeUnknownOption(GlobalSnapshotPayloadSchema);
const decodeGlobalDaemonEvent = Schema.decodeUnknownOption(GlobalDaemonEventPayloadSchema);
const decodeGlobalResync = Schema.decodeUnknownOption(GlobalResyncPayloadSchema);
const decodeGlobalWrappedEvent = Schema.decodeUnknownOption(GlobalWrappedStoredEventSchema);
const decodeStoredEvent = Schema.decodeUnknownOption(T3FlowStoredEvent);
const decodeRunLagged = Schema.decodeUnknownOption(RunLaggedPayloadSchema);

function parseJsonOption(raw: string): Option.Option<unknown> {
  try {
    return Option.some(JSON.parse(raw) as unknown);
  } catch {
    return Option.none();
  }
}

function isLockHeldFailure(errorText: string, stderrText: string): boolean {
  const combined = `${errorText}\n${stderrText}`;
  return /DaemonAlreadyRunningError|already owns this --home-dir|database is locked/i.test(
    combined,
  );
}

class BoundedRedactedRing {
  #chunks: string[] = [];
  #bytes = 0;

  push(raw: string, token: Redacted.Redacted<string>): void {
    const tokenValue = Redacted.value(token);
    const redacted = tokenValue.length > 0 ? raw.replaceAll(tokenValue, "[REDACTED]") : raw;
    const byteLen = Buffer.byteLength(redacted, "utf8");
    this.#chunks.push(redacted);
    this.#bytes += byteLen;
    while (this.#bytes > MAX_STDERR_RING_BYTES && this.#chunks.length > 0) {
      const removed = this.#chunks.shift()!;
      this.#bytes -= Buffer.byteLength(removed, "utf8");
    }
  }

  text(): string {
    return this.#chunks.join("");
  }
}

function statusFromSupervisorState(
  state: SupervisorState,
  nowMs: number,
  cliUnavailableReason?: Extract<T3FlowDaemonUnavailableReason, "cli_not_found" | "node_version">,
): T3FlowDaemonStatus {
  switch (state._tag) {
    case "Stopped":
      if (cliUnavailableReason !== undefined) {
        return {
          state: "unavailable",
          available: false,
          running: false,
          protocolVersion: null,
          activeRunIds: [],
          queuedRunIds: [],
          capabilities: null,
          unavailableReason: cliUnavailableReason,
          retryAfterMs: null,
        };
      }
      return {
        state: "stopped",
        available: true,
        running: false,
        protocolVersion: null,
        activeRunIds: [],
        queuedRunIds: [],
        capabilities: null,
        unavailableReason: null,
        retryAfterMs: null,
      };
    case "Starting":
      return {
        state: "starting",
        available: true,
        running: false,
        protocolVersion: null,
        activeRunIds: [],
        queuedRunIds: [],
        capabilities: null,
        unavailableReason: null,
        retryAfterMs: null,
      };
    case "Running":
      return {
        state: "running",
        available: true,
        running: true,
        protocolVersion: state.handle.protocolVersion,
        activeRunIds: [],
        queuedRunIds: [],
        capabilities: null,
        unavailableReason: null,
        retryAfterMs: null,
      };
    case "Backoff":
      return {
        state: "backoff",
        available: true,
        running: false,
        protocolVersion: null,
        activeRunIds: [],
        queuedRunIds: [],
        capabilities: null,
        unavailableReason: state.reason,
        retryAfterMs: Math.max(0, state.untilMs - nowMs),
      };
  }
}

interface RunSubscriber {
  readonly queue: Queue.Queue<T3FlowRunStreamEvent, T3FlowError | Cause.Done>;
  minSeq: number;
  deliveredSeq: number;
}

interface RunStreamHub {
  readonly attach: (
    afterSeq: number,
  ) => Effect.Effect<Stream.Stream<T3FlowRunStreamEvent, T3FlowError>, never, Scope.Scope>;
}

const make = Effect.gen(function* () {
  const layerScope = yield* Scope.Scope;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const random = yield* SecureRandom.SecureRandom;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const hostEnvironment = yield* HostProcess.Environment;
  const hostPlatform = yield* HostProcess.Platform;
  const hostArchitecture = yield* HostProcess.Architecture;
  const hostHomeDirectory = yield* HostProcess.HomeDirectory;
  const config = yield* T3FlowDaemonConfig;

  const provideEnv = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(ServerConfig.ServerConfig, serverConfig),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
      Effect.provideService(HostProcess.Platform, hostPlatform),
      Effect.provideService(HostProcess.Architecture, hostArchitecture),
      Effect.provideService(HostProcess.HomeDirectory, hostHomeDirectory),
    );

  const stateRef = yield* SynchronizedRef.make<SupervisorState>({ _tag: "Stopped" });
  const daemonStateSignal = yield* PubSub.sliding<void>(4);
  const globalSubscribers = new Set<Queue.Queue<T3FlowGlobalStreamEvent, Cause.Done>>();
  const activeGlobalSubscribers = new Set<Queue.Queue<T3FlowGlobalStreamEvent, Cause.Done>>();
  const runStartHints = new Map<string, Set<{ readonly startSeq: number }>>();
  let serviceClosing = false;
  const isServiceClosing = () => serviceClosing;

  yield* Scope.addFinalizer(
    layerScope,
    Effect.sync(() => {
      serviceClosing = true;
      for (const queue of globalSubscribers) {
        Queue.endUnsafe(queue);
      }
      globalSubscribers.clear();
      activeGlobalSubscribers.clear();
    }),
  );

  const pushGlobalEvent = Effect.fnUntraced(function* (event: T3FlowGlobalStreamEvent) {
    // Fan-out runs on every daemon event; skip per-subscriber spans.
    for (const queue of Array.from(globalSubscribers)) {
      if (Queue.offerUnsafe(queue, event)) continue;
      const ts = yield* Clock.currentTimeMillis;
      yield* Queue.clear(queue);
      Queue.offerUnsafe(queue, { kind: "resync", reason: "lagged", ts: Math.max(1, ts) });
    }
  });

  const emitStatusUpdate = Effect.fn("T3FlowDaemonService.emitStatusUpdate")(function* (
    state: SupervisorState,
    cliUnavailableReason?: Extract<T3FlowDaemonUnavailableReason, "cli_not_found" | "node_version">,
  ) {
    const nowMs = yield* Clock.currentTimeMillis;
    const status = statusFromSupervisorState(state, nowMs, cliUnavailableReason);
    yield* PubSub.publish(daemonStateSignal, undefined);
    yield* pushGlobalEvent({ kind: "daemon.status", status });
  });

  const generateToken = Effect.map(random.randomBytes(TOKEN_RANDOM_BYTES), (bytes) =>
    Redacted.make(`t3fui_${Buffer.from(bytes).toString("base64url")}`),
  );

  const parseReadyLine = (
    line: string,
  ):
    | { readonly ok: true; readonly port: number; readonly protocolVersion: string }
    | {
        readonly ok: false;
        readonly reason: "protocol_mismatch" | "start_failed";
        readonly errorText: string;
      } => {
    const parsedOpt = parseJsonOption(line);
    if (Option.isNone(parsedOpt)) {
      return { ok: false, reason: "start_failed", errorText: line };
    }
    const val = parsedOpt.value;
    if (typeof val !== "object" || val === null || Array.isArray(val)) {
      return { ok: false, reason: "start_failed", errorText: line };
    }
    const okFlag = Reflect.get(val, "ok");
    if (okFlag === true && Reflect.get(val, "type") === "ready") {
      const protocolVersion = Reflect.get(val, "protocolVersion");
      const port = Reflect.get(val, "port");
      const baseUrl = Reflect.get(val, "baseUrl");
      if (
        typeof protocolVersion !== "string" ||
        !protocolVersion.startsWith(SUPPORTED_PROTOCOL_PREFIX)
      ) {
        return {
          ok: false,
          reason: "protocol_mismatch",
          errorText:
            typeof protocolVersion === "string" ? protocolVersion : "invalid protocolVersion",
        };
      }
      if (
        typeof port !== "number" ||
        !Number.isInteger(port) ||
        port < 1 ||
        port > 65_535 ||
        baseUrl !== `http://127.0.0.1:${port}`
      ) {
        return { ok: false, reason: "start_failed", errorText: "invalid daemon ready address" };
      }
      return { ok: true, port, protocolVersion };
    }
    const errField = Reflect.get(val, "error");
    return {
      ok: false,
      reason: "start_failed",
      errorText: typeof errField === "string" ? errField : line,
    };
  };

  const watchUnexpectedExit = (handle: RunningHandle) =>
    handle.child.exitCode.pipe(
      Effect.exit,
      Effect.flatMap(() =>
        Effect.gen(function* () {
          if (serviceClosing) return;
          const transitioned = yield* SynchronizedRef.modifyEffect(stateRef, (current) =>
            Effect.gen(function* () {
              if (current._tag !== "Running" || current.handle !== handle) {
                return [Option.none<SupervisorState>(), current] as const;
              }
              const nowMs = yield* Clock.currentTimeMillis;
              const effectivePrior =
                nowMs - handle.startedAtMs >= STABLE_RUN_RESET_MS ? 0 : handle.priorFailures;
              const delayMs = computeExponentialBackoffMs(config.crashBackoffMs, effectivePrior);
              const next: SupervisorState = {
                _tag: "Backoff",
                untilMs: nowMs + delayMs,
                reason: "crashed",
                lockRetries: 0,
                consecutiveFailures: effectivePrior + 1,
              };
              return [Option.some(next), next] as const;
            }),
          );
          if (Option.isSome(transitioned)) {
            yield* Scope.close(handle.childScope, Exit.void).pipe(Effect.ignore);
            yield* emitStatusUpdate(transitioned.value);
          }
        }),
      ),
      Effect.forkIn(layerScope),
    );

  const runStartAttempt = Effect.fn("T3FlowDaemonService.runStartAttempt")(function* (
    resolution: Extract<T3FlowCliResolution, { ok: true }>,
    startDeferred: Deferred.Deferred<RunningHandle, T3FlowError>,
    priorLockRetries: number,
    priorFailures: number,
  ) {
    const childScope = yield* Scope.fork(layerScope, "sequential");
    let handedOffToRunning = false;

    const failAttempt = Effect.fn("T3FlowDaemonService.failAttempt")(function* (
      reason: T3FlowDaemonUnavailableReason,
      errorCode: "unavailable" | "protocol_mismatch",
      delayMs: number,
      nextLockRetries: number,
      nextConsecutiveFailures: number,
      cause?: unknown,
    ) {
      yield* Scope.close(childScope, Exit.void).pipe(Effect.ignore);
      const nowMs = yield* Clock.currentTimeMillis;
      const nextState: SupervisorState = {
        _tag: "Backoff",
        untilMs: nowMs + delayMs,
        reason,
        lockRetries: nextLockRetries,
        consecutiveFailures: nextConsecutiveFailures,
      };
      yield* SynchronizedRef.set(stateRef, nextState);
      yield* emitStatusUpdate(nextState);
      yield* Deferred.fail(
        startDeferred,
        new T3FlowError({ code: errorCode, ...(cause === undefined ? {} : { cause }) }),
      ).pipe(Effect.ignore);
    });

    yield* Effect.gen(function* () {
      yield* emitStatusUpdate({ _tag: "Starting", deferred: startDeferred });
      const paths = yield* provideEnv(resolveT3FlowDaemonPaths({ wtBase: config.wtBase }));
      const token = yield* generateToken;
      const childEnv = buildT3FlowChildEnv(
        hostEnvironment,
        hostPlatform,
        resolution.needsElectronRunAsNode,
      );
      const args = [
        ...resolution.argsPrefix,
        "daemon",
        "--port",
        "0",
        "--home-dir",
        paths.homeDir,
        "--wt-base",
        paths.wtBase,
        "--token-stdin",
        "--exit-on-stdin-eof",
        "--json-ready",
      ];

      yield* Effect.logInfo("Spawning t3-flow daemon", {
        source: resolution.source,
        cliPath: resolution.cliPath,
      });

      const child = yield* spawner
        .spawn(
          ChildProcess.make(resolution.command, args, {
            env: childEnv,
            shell: false,
            stdin: "pipe",
            stdout: "pipe",
            stderr: "pipe",
          }),
        )
        .pipe(Scope.provide(childScope));

      const readyDeferred = yield* Deferred.make<StartupLineEvent>();
      const stdinEofDeferred = yield* Deferred.make<void>();
      const stderrRing = new BoundedRedactedRing();

      // Keep stdout/stderr drained permanently so Windows 64 KiB pipe buffers never stall.
      const stdoutTextDecoder = new TextDecoder("utf-8");
      let readyResolved = false;
      let readyLineBuf = "";
      yield* child.stdout.pipe(
        Stream.runForEach(
          Effect.fnUntraced(function* (chunk) {
            // Per-chunk stdout drain hot path; no per-chunk span.
            if (readyResolved) return;
            readyLineBuf += stdoutTextDecoder.decode(chunk, { stream: true });
            if (Buffer.byteLength(readyLineBuf, "utf8") > MAX_READY_LINE_BYTES) {
              readyResolved = true;
              readyLineBuf = "";
              yield* Deferred.succeed(readyDeferred, { kind: "too_large" }).pipe(Effect.ignore);
              return;
            }
            const nlIdx = readyLineBuf.indexOf("\n");
            if (nlIdx !== -1) {
              const line = readyLineBuf.slice(0, nlIdx).replace(/\r$/, "");
              readyResolved = true;
              readyLineBuf = "";
              yield* Deferred.succeed(readyDeferred, { kind: "line", line }).pipe(Effect.ignore);
            }
          }),
        ),
        Effect.ensuring(
          Effect.suspend(() => {
            if (readyResolved) return Effect.void;
            readyResolved = true;
            return Deferred.succeed(readyDeferred, { kind: "eof" }).pipe(Effect.ignore);
          }),
        ),
        Effect.ignore,
        Effect.forkIn(childScope),
      );

      const stderrTextDecoder = new TextDecoder("utf-8");
      yield* child.stderr.pipe(
        Stream.runForEach((chunk) =>
          Effect.sync(() => {
            // Per-chunk stderr drain hot path; no per-chunk span.
            stderrRing.push(stderrTextDecoder.decode(chunk, { stream: true }), token);
          }),
        ),
        Effect.ignore,
        Effect.forkIn(childScope),
      );

      const tokenBytes = new TextEncoder().encode(`${Redacted.value(token)}\n`);
      yield* Stream.make(tokenBytes).pipe(
        Stream.concat(Stream.fromEffect(Deferred.await(stdinEofDeferred)).pipe(Stream.drain)),
        Stream.run(child.stdin),
        Effect.ignore,
        Effect.forkIn(childScope),
      );

      // Registered AFTER spawn so LIFO order sends stdin EOF and drains >= 12s before forced kill.
      yield* Scope.addFinalizer(
        childScope,
        Effect.gen(function* () {
          yield* Deferred.succeed(stdinEofDeferred, undefined).pipe(Effect.ignore);
          yield* child.exitCode.pipe(
            Effect.timeoutOption(Duration.millis(config.gracefulShutdownMs)),
            Effect.ignore,
          );
        }),
      );

      const readyResult = yield* Deferred.await(readyDeferred).pipe(
        Effect.timeoutOption(Duration.millis(config.readyTimeoutMs)),
      );

      if (Option.isNone(readyResult)) {
        yield* failAttempt(
          "ready_timeout",
          "unavailable",
          computeExponentialBackoffMs(config.readyTimeoutBackoffMs, priorFailures),
          0,
          priorFailures + 1,
        );
        return;
      }

      const event = readyResult.value;
      if (event.kind !== "line") {
        const locked = isLockHeldFailure("", stderrRing.text());
        if (locked) {
          const delayMs =
            config.lockRetryDelaysMs[priorLockRetries] ?? config.lockExhaustedCooldownMs;
          yield* failAttempt(
            "locked_by_other_instance",
            "unavailable",
            delayMs,
            priorLockRetries + 1,
            0,
          );
        } else {
          yield* failAttempt(
            "start_failed",
            "unavailable",
            computeExponentialBackoffMs(config.crashBackoffMs, priorFailures),
            0,
            priorFailures + 1,
          );
        }
        return;
      }

      const parsed = parseReadyLine(event.line);
      if (!parsed.ok) {
        if (parsed.reason === "protocol_mismatch") {
          yield* failAttempt(
            "protocol_mismatch",
            "protocol_mismatch",
            config.readyTimeoutBackoffMs,
            0,
            priorFailures + 1,
          );
          return;
        }
        if (isLockHeldFailure(parsed.errorText, stderrRing.text())) {
          const delayMs =
            config.lockRetryDelaysMs[priorLockRetries] ?? config.lockExhaustedCooldownMs;
          yield* failAttempt(
            "locked_by_other_instance",
            "unavailable",
            delayMs,
            priorLockRetries + 1,
            0,
          );
          return;
        }
        yield* failAttempt(
          "start_failed",
          "unavailable",
          computeExponentialBackoffMs(config.crashBackoffMs, priorFailures),
          0,
          priorFailures + 1,
        );
        return;
      }

      const startedAtMs = yield* Clock.currentTimeMillis;
      const runningHandle: RunningHandle = {
        endpoint: { port: parsed.port, token },
        protocolVersion: parsed.protocolVersion,
        child,
        childScope,
        startedAtMs,
        priorFailures,
      };
      const nextState: SupervisorState = { _tag: "Running", handle: runningHandle };
      handedOffToRunning = true;
      yield* SynchronizedRef.set(stateRef, nextState);
      yield* watchUnexpectedExit(runningHandle);
      yield* emitStatusUpdate(nextState);
      yield* Deferred.succeed(startDeferred, runningHandle).pipe(Effect.ignore);
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          if (handedOffToRunning) return;
          yield* Scope.close(childScope, Exit.void).pipe(Effect.ignore);
          if (!Cause.hasInterruptsOnly(cause) && !serviceClosing) {
            yield* failAttempt(
              "start_failed",
              "unavailable",
              computeExponentialBackoffMs(config.crashBackoffMs, priorFailures),
              0,
              priorFailures + 1,
              cause,
            );
          } else {
            yield* SynchronizedRef.update(stateRef, (cur): SupervisorState =>
              cur._tag === "Starting" && cur.deferred === startDeferred ? { _tag: "Stopped" } : cur,
            );
            yield* Deferred.fail(
              startDeferred,
              new T3FlowError({ code: "unavailable", cause }),
            ).pipe(Effect.ignore);
          }
        }),
      ),
    );
  }, Effect.forkIn(layerScope));

  const ensureStarted = Effect.fn("T3FlowDaemonService.ensureStarted")(function* () {
    type StartAction =
      | { readonly _tag: "ready"; readonly handle: RunningHandle }
      | { readonly _tag: "await"; readonly deferred: Deferred.Deferred<RunningHandle, T3FlowError> }
      | {
          readonly _tag: "unavailable";
          readonly reason: Extract<T3FlowDaemonUnavailableReason, "cli_not_found" | "node_version">;
          readonly transitionedToStopped: boolean;
        }
      | { readonly _tag: "backoff" };

    const action: StartAction = yield* SynchronizedRef.modifyEffect(
      stateRef,
      (state): Effect.Effect<readonly [StartAction, SupervisorState]> =>
        Effect.gen(function* () {
          switch (state._tag) {
            case "Running":
              return [{ _tag: "ready", handle: state.handle } as const, state] as const;
            case "Starting":
              return [{ _tag: "await", deferred: state.deferred } as const, state] as const;
            case "Backoff": {
              const nowMs = yield* Clock.currentTimeMillis;
              if (nowMs < state.untilMs) {
                return [{ _tag: "backoff" } as const, state] as const;
              }
              const resolution = yield* provideEnv(resolveT3FlowCli(config));
              if (!resolution.ok) {
                return [
                  {
                    _tag: "unavailable",
                    reason: resolution.reason,
                    transitionedToStopped: true,
                  } as const,
                  { _tag: "Stopped" } as const,
                ] as const;
              }
              const deferred = yield* Deferred.make<RunningHandle, T3FlowError>();
              yield* runStartAttempt(
                resolution,
                deferred,
                state.lockRetries,
                state.consecutiveFailures,
              );
              return [
                { _tag: "await", deferred } as const,
                { _tag: "Starting", deferred } as const,
              ] as const;
            }
            case "Stopped": {
              const resolution = yield* provideEnv(resolveT3FlowCli(config));
              if (!resolution.ok) {
                return [
                  {
                    _tag: "unavailable",
                    reason: resolution.reason,
                    transitionedToStopped: false,
                  } as const,
                  state,
                ] as const;
              }
              const deferred = yield* Deferred.make<RunningHandle, T3FlowError>();
              yield* runStartAttempt(resolution, deferred, 0, 0);
              return [
                { _tag: "await", deferred } as const,
                { _tag: "Starting", deferred } as const,
              ] as const;
            }
          }
        }),
    );

    switch (action._tag) {
      case "ready":
        return action.handle;
      case "await":
        return yield* Deferred.await(action.deferred);
      case "unavailable":
        if (action.transitionedToStopped) {
          yield* emitStatusUpdate({ _tag: "Stopped" }, action.reason);
        }
        return yield* new T3FlowError({ code: "unavailable" });
      case "backoff":
        return yield* new T3FlowError({ code: "unavailable" });
    }
  });

  const getCachedStatus = Effect.gen(function* () {
    const state = yield* SynchronizedRef.get(stateRef);
    const nowMs = yield* Clock.currentTimeMillis;
    if (state._tag === "Stopped") {
      const resolution = yield* provideEnv(resolveT3FlowCli(config));
      return statusFromSupervisorState(state, nowMs, resolution.ok ? undefined : resolution.reason);
    }
    return statusFromSupervisorState(state, nowMs);
  });

  const maybeTriggerLazyStart = Effect.gen(function* () {
    const state = yield* SynchronizedRef.get(stateRef);
    if (state._tag === "Stopped") {
      const resolution = yield* provideEnv(resolveT3FlowCli(config));
      if (!resolution.ok) return;
      yield* ensureStarted().pipe(Effect.ignore, Effect.forkIn(layerScope));
      return;
    }
    if (state._tag === "Backoff") {
      const nowMs = yield* Clock.currentTimeMillis;
      if (nowMs >= state.untilMs) {
        yield* ensureStarted().pipe(Effect.ignore, Effect.forkIn(layerScope));
      }
    }
  });

  const globalSseRcMap = yield* RcMap.make({
    lookup: Effect.fn("T3FlowDaemonService.globalSseLookup")(function* () {
      const pumpScope = yield* Scope.Scope;
      yield* Effect.gen(function* () {
        const sub = yield* PubSub.subscribe(daemonStateSignal);
        let consecutiveFailures = 0;
        let emittedReconnecting = false;
        while (!isServiceClosing()) {
          yield* PubSub.takeUpTo(sub, 16);
          const state = yield* SynchronizedRef.get(stateRef);
          if (state._tag === "Backoff") {
            if (state.reason === "protocol_mismatch") {
              yield* PubSub.take(sub);
              continue;
            }
            const nowMs = yield* Clock.currentTimeMillis;
            const waitMs = Math.max(0, state.untilMs - nowMs);
            if (waitMs > 0) {
              yield* PubSub.take(sub).pipe(Effect.timeoutOption(Duration.millis(waitMs)));
              continue;
            }
            if (activeGlobalSubscribers.size > 0 && !isServiceClosing()) {
              yield* maybeTriggerLazyStart;
              const afterState = yield* SynchronizedRef.get(stateRef);
              if (afterState._tag === "Running") {
                continue;
              }
            }
            yield* PubSub.take(sub);
            continue;
          }
          if (state._tag !== "Running") {
            yield* PubSub.take(sub);
            continue;
          }
          const endpoint = state.handle.endpoint;
          yield* Effect.scoped(
            Effect.gen(function* () {
              const frameStream = yield* T3FlowDaemonClient.openSseStream(endpoint, "/api/events");
              yield* frameStream.pipe(
                Stream.runForEach(
                  Effect.fnUntraced(function* (frame) {
                    consecutiveFailures = 0;
                    emittedReconnecting = false;
                    // Per-SSE-frame fan-out; invalidation-only global stream never forwards raw payloads.
                    const parsedOpt = parseJsonOption(frame.data);
                    if (Option.isNone(parsedOpt)) return;
                    const parsed = parsedOpt.value;
                    if (frame.eventType === "snapshot") {
                      const snap = decodeGlobalSnapshot(parsed);
                      if (Option.isSome(snap)) {
                        yield* pushGlobalEvent({ kind: "snapshot", ...snap.value });
                      }
                      return;
                    }
                    if (frame.eventType === "daemon") {
                      const daemonEv = decodeGlobalDaemonEvent(parsed);
                      if (Option.isSome(daemonEv)) {
                        yield* pushGlobalEvent(daemonEv.value);
                      }
                      return;
                    }
                    if (frame.eventType === "resync") {
                      const resync = decodeGlobalResync(parsed);
                      if (Option.isSome(resync)) {
                        yield* pushGlobalEvent({ kind: "resync", ...resync.value });
                      }
                      return;
                    }
                    const wrapped = decodeGlobalWrappedEvent(parsed);
                    if (Option.isSome(wrapped)) {
                      const ev = wrapped.value.event;
                      if (!isT3FlowGlobalInvalidationEventType(ev.type)) return;
                      yield* pushGlobalEvent({
                        kind: "run.changed",
                        runId: ev.runId,
                        seq: ev.seq,
                        eventType: ev.type,
                        nodeId: ev.nodeId,
                        ts: ev.ts,
                      });
                    }
                  }),
                ),
              );
            }),
          ).pipe(Effect.ignore);
          if (isServiceClosing()) break;
          if (!emittedReconnecting) {
            emittedReconnecting = true;
            const ts = yield* Clock.currentTimeMillis;
            yield* pushGlobalEvent({
              kind: "resync",
              reason: "reconnecting",
              ts: Math.max(1, ts),
            });
          }
          const delayMs = Math.min(
            30_000,
            config.sseReconnectDelayMs * 2 ** Math.min(consecutiveFailures, 5),
          );
          consecutiveFailures += 1;
          yield* PubSub.take(sub).pipe(Effect.timeoutOption(Duration.millis(delayMs)));
        }
      }).pipe(Effect.ignore, Effect.forkIn(pumpScope));
      return undefined;
    }),
  });

  const runSseRcMap = yield* RcMap.make({
    capacity: MAX_CONCURRENT_RUN_STREAMS,
    lookup: Effect.fn("T3FlowDaemonService.runSseLookup")(function* (runId: string) {
      const hubScope = yield* Scope.Scope;
      const handle = yield* ensureStarted();
      const hints = runStartHints.get(runId);
      const baseSeq =
        hints && hints.size > 0 ? Math.min(...Array.from(hints, (h) => h.startSeq)) : 0;
      const upstream = yield* T3FlowDaemonClient.openSseStream(
        handle.endpoint,
        `/api/runs/${encodeURIComponent(runId)}/events?afterSeq=${baseSeq}`,
      ).pipe(Scope.provide(hubScope));

      const subscribers = new Set<RunSubscriber>();
      const ringBuffer: Array<T3FlowStoredEvent> = [];
      let hasEvicted = false;
      let streamEnded = false;
      let startedPumping = false;

      const broadcast = Effect.fnUntraced(function* (item: T3FlowRunStreamEvent) {
        // Fan-out runs on every per-run SSE frame; skip per-subscriber spans.
        for (const sub of Array.from(subscribers)) {
          if (item.kind === "event" && item.event.seq <= sub.minSeq) {
            continue;
          }
          if (Queue.offerUnsafe(sub.queue, item)) {
            if (item.kind === "event") {
              sub.minSeq = item.event.seq;
            }
            continue;
          }
          yield* Queue.clear(sub.queue);
          Queue.offerUnsafe(sub.queue, {
            kind: "resync",
            reason: "lagged",
            lastSentSeq: sub.deliveredSeq,
          });
          if (item.kind === "event") {
            sub.minSeq = item.event.seq;
          }
        }
      });

      const ensurePumping = Effect.sync(() => {
        if (startedPumping) return false;
        startedPumping = true;
        return true;
      }).pipe(
        Effect.flatMap((shouldStart) => {
          if (!shouldStart) return Effect.void;
          return upstream.pipe(
            Stream.runForEach(
              Effect.fnUntraced(function* (frame) {
                // Per-SSE-frame fan-out to per-run subscribers.
                const parsedOpt = parseJsonOption(frame.data);
                if (Option.isNone(parsedOpt)) return;
                if (frame.eventType === "lagged") {
                  const lagged = decodeRunLagged(parsedOpt.value);
                  yield* broadcast({
                    kind: "resync",
                    reason: "lagged",
                    lastSentSeq: Option.isSome(lagged) ? lagged.value.lastSentSeq : null,
                  });
                  return;
                }
                const evOpt = decodeStoredEvent(parsedOpt.value);
                if (Option.isNone(evOpt)) return;
                const ev = evOpt.value;
                ringBuffer.push(ev);
                if (ringBuffer.length > MAX_RUN_RING_BUFFER) {
                  ringBuffer.shift();
                  hasEvicted = true;
                }
                yield* broadcast({ kind: "event", event: ev });
              }),
            ),
            Effect.catch((error) =>
              Effect.sync(() => {
                streamEnded = true;
                for (const sub of Array.from(subscribers)) {
                  Queue.failCauseUnsafe(sub.queue, Cause.fail(error));
                }
              }),
            ),
            Effect.ensuring(
              Effect.gen(function* () {
                streamEnded = true;
                for (const sub of Array.from(subscribers)) {
                  Queue.endUnsafe(sub.queue);
                }
                yield* RcMap.invalidate(runSseRcMap, runId).pipe(Effect.ignore);
              }),
            ),
            Effect.forkIn(hubScope, { startImmediately: true }),
            Effect.asVoid,
          );
        }),
      );

      const attach: RunStreamHub["attach"] = Effect.fn("T3FlowDaemonService.runSseAttach")(
        function* (afterSeq) {
          const queue = yield* Queue.bounded<T3FlowRunStreamEvent, T3FlowError | Cause.Done>(256);
          const sub: RunSubscriber = {
            queue,
            minSeq: afterSeq,
            deliveredSeq: afterSeq,
          };
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              subscribers.add(sub);
              const earliestSeq = ringBuffer[0]?.seq;
              if (
                afterSeq < baseSeq ||
                (hasEvicted && earliestSeq !== undefined && afterSeq < earliestSeq - 1)
              ) {
                Queue.offerUnsafe(sub.queue, {
                  kind: "resync",
                  reason: "lagged",
                  lastSentSeq: afterSeq,
                });
                sub.minSeq = Math.max(afterSeq, ringBuffer.at(-1)?.seq ?? baseSeq);
              } else {
                for (const ev of ringBuffer) {
                  if (
                    ev.seq > sub.minSeq &&
                    Queue.offerUnsafe(sub.queue, { kind: "event", event: ev })
                  ) {
                    sub.minSeq = ev.seq;
                  }
                }
              }
              if (streamEnded) {
                Queue.endUnsafe(sub.queue);
              }
            }),
            () =>
              Effect.sync(() => {
                subscribers.delete(sub);
              }),
          );
          yield* ensurePumping;
          return Stream.fromQueue(sub.queue).pipe(
            Stream.tap((ev) =>
              Effect.sync(() => {
                if (ev.kind === "event" && ev.event.seq > sub.deliveredSeq) {
                  sub.deliveredSeq = ev.event.seq;
                }
              }),
            ),
          );
        },
      );

      return { attach } satisfies RunStreamHub;
    }),
  });

  const withDaemon = <A>(
    fn: (endpoint: T3FlowDaemonClient.DaemonEndpoint) => Effect.Effect<A, T3FlowError>,
  ): Effect.Effect<A, T3FlowError> =>
    ensureStarted().pipe(Effect.flatMap((handle) => fn(handle.endpoint)));

  const withRunningDaemon = <A>(
    fn: (endpoint: T3FlowDaemonClient.DaemonEndpoint) => Effect.Effect<A, T3FlowError>,
  ): Effect.Effect<A, T3FlowError> =>
    SynchronizedRef.get(stateRef).pipe(
      Effect.flatMap((state) =>
        state._tag === "Running"
          ? fn(state.handle.endpoint)
          : Effect.fail(new T3FlowError({ code: "unavailable" })),
      ),
    );

  const status = Effect.gen(function* () {
    const state = yield* SynchronizedRef.get(stateRef);
    if (state._tag === "Running") {
      return yield* T3FlowDaemonClient.fetchHealth(state.handle.endpoint).pipe(
        Effect.map((health): T3FlowDaemonStatus => ({
          state: "running",
          available: true,
          running: true,
          protocolVersion: health.protocolVersion,
          activeRunIds: health.activeRunIds,
          queuedRunIds: health.queuedRunIds,
          capabilities: health.capabilities,
          unavailableReason: null,
          retryAfterMs: null,
        })),
        Effect.catch(() => getCachedStatus),
      );
    }
    return yield* getCachedStatus;
  }).pipe(Effect.withSpan("T3FlowDaemonService.status"));

  const subscribeEvents = (
    input: T3FlowSubscribeEventsInput,
  ): Stream.Stream<T3FlowGlobalStreamEvent, T3FlowError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const isActiveSubscriber = input.startDaemon === true;
        const queue = yield* Queue.bounded<T3FlowGlobalStreamEvent, Cause.Done>(
          MAX_GLOBAL_SUBSCRIBER_QUEUE,
        );
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            globalSubscribers.add(queue);
            if (isActiveSubscriber) {
              activeGlobalSubscribers.add(queue);
            }
          }),
          () =>
            Effect.sync(() => {
              globalSubscribers.delete(queue);
              if (isActiveSubscriber) {
                activeGlobalSubscribers.delete(queue);
              }
            }),
        );
        const currentStatus = yield* getCachedStatus;
        const ts = yield* Clock.currentTimeMillis;
        Queue.offerUnsafe(queue, { kind: "daemon.status", status: currentStatus });
        Queue.offerUnsafe(queue, { kind: "resync", reason: "subscribed", ts: Math.max(1, ts) });
        if (isActiveSubscriber) {
          yield* maybeTriggerLazyStart;
        }
        yield* RcMap.get(globalSseRcMap, "global");
        return Stream.fromQueue(queue);
      }),
    );

  const subscribeRunEvents = (
    input: T3FlowSubscribeRunEventsInput,
  ): Stream.Stream<T3FlowRunStreamEvent, T3FlowError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const requestedAfterSeq = input.afterSeq ?? 0;
        const hint = { startSeq: Math.max(0, requestedAfterSeq - MAX_RUN_RING_BUFFER) };
        let hintSet = runStartHints.get(input.runId);
        if (!hintSet) {
          hintSet = new Set();
          runStartHints.set(input.runId, hintSet);
        }
        hintSet.add(hint);
        const hub = yield* RcMap.get(runSseRcMap, input.runId).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              hintSet.delete(hint);
              if (hintSet.size === 0 && runStartHints.get(input.runId) === hintSet) {
                runStartHints.delete(input.runId);
              }
            }),
          ),
          Effect.catchTags({
            ExceededCapacityError: (cause) =>
              Effect.fail(new T3FlowError({ code: "too_many_streams", cause })),
          }),
        );
        return yield* hub.attach(requestedAfterSeq);
      }),
    );

  return T3FlowDaemonService.of({
    status,
    listWorkflows: Effect.fn("T3FlowDaemonService.listWorkflows")((input) =>
      withDaemon((endpoint) => T3FlowDaemonClient.listWorkflows(endpoint, input)),
    ),
    listRuns: Effect.fn("T3FlowDaemonService.listRuns")((input) =>
      withDaemon((endpoint) => T3FlowDaemonClient.listRuns(endpoint, input)),
    ),
    getRun: Effect.fn("T3FlowDaemonService.getRun")((input) =>
      withDaemon((endpoint) => T3FlowDaemonClient.getRun(endpoint, input)),
    ),
    getNode: Effect.fn("T3FlowDaemonService.getNode")((input) =>
      withDaemon((endpoint) => T3FlowDaemonClient.getNode(endpoint, input)),
    ),
    getNodeDiff: Effect.fn("T3FlowDaemonService.getNodeDiff")((input) =>
      withDaemon((endpoint) => T3FlowDaemonClient.getNodeDiff(endpoint, input)),
    ),
    getSelectorCompare: Effect.fn("T3FlowDaemonService.getSelectorCompare")((input) =>
      withDaemon((endpoint) => T3FlowDaemonClient.getSelectorCompare(endpoint, input)),
    ),
    getArtifact: Effect.fn("T3FlowDaemonService.getArtifact")((input) =>
      withDaemon((endpoint) => T3FlowDaemonClient.getArtifact(endpoint, input)),
    ),
    getAttention: Effect.fn("T3FlowDaemonService.getAttention")((input) =>
      input.startDaemon === true
        ? withDaemon((endpoint) => T3FlowDaemonClient.getAttention(endpoint, input))
        : withRunningDaemon((endpoint) => T3FlowDaemonClient.getAttention(endpoint, input)),
    ),
    listCooldowns: Effect.fn("T3FlowDaemonService.listCooldowns")((input) =>
      withDaemon((endpoint) => T3FlowDaemonClient.listCooldowns(endpoint, input)),
    ),
    subscribeEvents,
    subscribeRunEvents,
    startRun: Effect.fn("T3FlowDaemonService.startRun")((input) =>
      withDaemon((endpoint) => T3FlowDaemonClient.startRun(endpoint, input)),
    ),
    resumeRun: Effect.fn("T3FlowDaemonService.resumeRun")((input) =>
      withDaemon((endpoint) => T3FlowDaemonClient.resumeRun(endpoint, input)),
    ),
    pauseRun: Effect.fn("T3FlowDaemonService.pauseRun")((input) =>
      withDaemon((endpoint) => T3FlowDaemonClient.pauseRun(endpoint, input)),
    ),
    unpauseRun: Effect.fn("T3FlowDaemonService.unpauseRun")((input) =>
      withDaemon((endpoint) => T3FlowDaemonClient.unpauseRun(endpoint, input)),
    ),
    cancelRun: Effect.fn("T3FlowDaemonService.cancelRun")((input) =>
      withDaemon((endpoint) => T3FlowDaemonClient.cancelRun(endpoint, input)),
    ),
    cancelNode: Effect.fn("T3FlowDaemonService.cancelNode")((input) =>
      withDaemon((endpoint) => T3FlowDaemonClient.cancelNode(endpoint, input)),
    ),
    reopenNode: Effect.fn("T3FlowDaemonService.reopenNode")((input) =>
      withDaemon((endpoint) => T3FlowDaemonClient.reopenNode(endpoint, input)),
    ),
    resolveApproval: Effect.fn("T3FlowDaemonService.resolveApproval")((input, options) =>
      withDaemon((endpoint) => T3FlowDaemonClient.resolveApproval(endpoint, input, options)),
    ),
    clearCooldowns: Effect.fn("T3FlowDaemonService.clearCooldowns")((input) =>
      withDaemon((endpoint) => T3FlowDaemonClient.clearCooldowns(endpoint, input)),
    ),
  });
});

export const layer = Layer.effect(T3FlowDaemonService, make);
