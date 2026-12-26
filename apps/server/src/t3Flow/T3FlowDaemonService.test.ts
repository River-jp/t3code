// oxlint-disable effecttsgo/node-builtin-import -- Loopback HTTP fixture server and real t3-flow daemon verification.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type {
  T3FlowDaemonStatus,
  T3FlowGlobalStreamEvent,
  T3FlowRunStreamEvent,
} from "@t3tools/contracts/t3Flow";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as PlatformError from "effect/PlatformError";

import * as ServerConfig from "../config.ts";
import * as SpawnWorker from "../process/SpawnWorker.ts";
import * as T3FlowDaemonService from "./T3FlowDaemonService.ts";

const BASE_HOST_ENV: NodeJS.ProcessEnv = { ...process.env };
const BASE_PATH_ENV = process.env.PATH;

interface FakeHttpServerFixture {
  readonly port: number;
  readonly requests: Array<{
    readonly method: string | undefined;
    readonly url: string | undefined;
    readonly host: string | undefined;
    readonly authorization: string | undefined;
  }>;
  readonly pushGlobalSse: (chunk: string) => void;
  readonly closeGlobalSse: () => void;
  readonly setGlobalSseStatus: (status: number) => void;
  readonly pushRunSse: (runId: string, chunk: string) => void;
  readonly closeRunSse: (runId: string) => void;
  readonly setExpectedToken: (token: string) => void;
}

const withFakeLoopbackDaemonServer = (options?: {
  readonly artifactText?: string;
  readonly artifactByteLength?: number;
  readonly selectorVariantCount?: number;
  readonly selectorPatchSize?: number;
  readonly initialRunEvents?: ReadonlyArray<{ readonly seq: number; readonly type?: string }>;
  readonly onGlobalSseRequest?: (attempt: number) => void;
  readonly onGlobalSseErrorClosed?: (attempt: number) => void;
}) =>
  Effect.acquireRelease(
    Effect.callback<
      { readonly server: NodeHttp.Server; readonly fixture: FakeHttpServerFixture },
      never
    >((resume) => {
      let expectedToken = "";
      let globalSseStatus = 200;
      let globalSseRequestCount = 0;
      const globalClients = new Set<NodeHttp.ServerResponse>();
      const runClients = new Map<string, Set<NodeHttp.ServerResponse>>();
      const requests: FakeHttpServerFixture["requests"] = [];

      const server = NodeHttp.createServer((req, res) => {
        requests.push({
          method: req.method,
          url: req.url,
          host: req.headers.host,
          authorization: req.headers.authorization,
        });
        if (expectedToken.length > 0 && req.headers.authorization !== `Bearer ${expectedToken}`) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
        const rawUrl = req.url ?? "/";
        const urlPath = rawUrl.split("?")[0] ?? "/";

        if (urlPath === "/api/health") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              protocolVersion: "0.4.0",
              mode: "daemon",
              readOnly: false,
              activeRunIds: ["run_12345678"],
              queuedRunIds: [],
              capabilities: {
                canStartRuns: true,
                canMutate: true,
                canLiveApprove: true,
              },
            }),
          );
          return;
        }

        if (urlPath === "/api/runs") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ runs: [] }));
          return;
        }

        if (urlPath === "/api/attention") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              items: [],
              runErrors: [],
              activeRunIds: [],
              queuedRunIds: [],
            }),
          );
          return;
        }

        if (urlPath === "/api/events") {
          globalSseRequestCount += 1;
          const currentAttempt = globalSseRequestCount;
          options?.onGlobalSseRequest?.(currentAttempt);
          if (globalSseStatus !== 200) {
            res.writeHead(globalSseStatus, {
              "content-type": "application/json",
              connection: "close",
            });
            res.end(JSON.stringify({ error: "temporarily_unavailable" }));
            req.socket.once("close", () => {
              options?.onGlobalSseErrorClosed?.(currentAttempt);
            });
            return;
          }
          res.writeHead(200, {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-store",
          });
          res.write(
            `event: snapshot\ndata: ${JSON.stringify({
              activeRunIds: [],
              queuedRunIds: [],
              pendingApprovalCount: 0,
              runErrorCount: 0,
            })}\n\n`,
          );
          globalClients.add(res);
          req.on("close", () => {
            globalClients.delete(res);
          });
          return;
        }

        const artifactMatch = /^\/api\/runs\/([^/]+)\/artifacts\/([^/]+)$/.exec(urlPath);
        if (artifactMatch) {
          const text = options?.artifactText ?? "hello";
          const byteLength = options?.artifactByteLength ?? Buffer.byteLength(text, "utf8");
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              artifact: {
                id: decodeURIComponent(artifactMatch[2]!),
                runId: decodeURIComponent(artifactMatch[1]!),
                nodeId: "node_1",
                attemptNo: 1,
                kind: "summary",
                contentText: text,
                contentSha256: "a".repeat(64),
                byteLength,
                truncated: false,
                createdAt: 1_700_000_000_000,
              },
            }),
          );
          return;
        }

        const compareMatch = /^\/api\/runs\/([^/]+)\/nodes\/([^/]+)\/compare$/.exec(urlPath);
        if (compareMatch) {
          const runId = decodeURIComponent(compareMatch[1]!);
          const nodeId = decodeURIComponent(compareMatch[2]!);
          const count = options?.selectorVariantCount ?? 2;
          const patchSize = options?.selectorPatchSize ?? 16;
          const makeNode = (id: string, kind: "selector" | "task") => ({
            runId,
            id,
            parentNodeId: null,
            nodeKind: kind,
            state: "ACCEPTED",
            stateVersion: 1,
            providerId: "claude",
            modelId: "claude-sonnet-4",
            baseSha: "1".repeat(40),
            acceptedSha: "2".repeat(40),
            candidateSha: null,
            candidateOrigin: null,
            worktreePath: null,
            worktreeGitDir: null,
            worktreeAdminId: null,
            worktreeManagedPaths: [],
            branchName: null,
            allowedPaths: [],
            allocatedResources: {},
            conflictState: null,
            conflictPinSha: null,
            attempt: 1,
            maxRetries: 1,
            lastErrorFp: null,
            consecutiveErrorFpCount: 0,
            retryMode: null,
            cancelRequested: false,
            stopReason: null,
            budgetLimitMicroUsd: null,
            spentMicroUsd: 0,
            timeoutMs: null,
            activeWallMs: 0,
            resumePolicy: null,
            createdAt: 1_700_000_000_000,
            updatedAt: 1_700_000_000_000,
          });
          const variants = Array.from({ length: count }, (_, idx) => ({
            node: makeNode(`var_${idx}`, "task"),
            title: `Variant ${idx}`,
            latestAttempt: null,
            artifacts: [],
            diff: {
              available: true,
              baseSha: "1".repeat(40),
              targetSha: "2".repeat(40),
              files: [],
              patch: "x".repeat(patchSize),
              truncated: false,
              totalBytes: patchSize,
            },
          }));
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              runId,
              selectorNode: makeNode(nodeId, "selector"),
              pendingApproval: null,
              allVariantsSettled: true,
              winnerNodeId: "var_0",
              variants,
            }),
          );
          return;
        }

        const runEventsMatch = /^\/api\/runs\/([^/]+)\/events$/.exec(urlPath);
        if (runEventsMatch) {
          const runId = decodeURIComponent(runEventsMatch[1]!);
          const parsedUrl = new URL(rawUrl, "http://127.0.0.1");
          const afterSeqParam = Number(parsedUrl.searchParams.get("afterSeq") ?? "0");
          const afterSeq = Number.isFinite(afterSeqParam) ? afterSeqParam : 0;
          res.writeHead(200, {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-store",
          });
          let set = runClients.get(runId);
          if (!set) {
            set = new Set();
            runClients.set(runId, set);
          }
          set.add(res);
          for (const ev of options?.initialRunEvents ?? []) {
            if (ev.seq <= afterSeq) continue;
            res.write(
              `id: ${ev.seq}\nevent: ${ev.type ?? "node.state.changed"}\ndata: ${JSON.stringify({
                v: 1,
                seq: ev.seq,
                runId,
                nodeId: "n1",
                attemptNo: 1,
                ts: 1_700_000_000_000 + ev.seq,
                type: ev.type ?? "node.state.changed",
                payload: {
                  fromState: "PENDING",
                  toState: "RUNNING",
                  stateVersion: 1,
                  reason: "go",
                },
              })}\n\n`,
            );
          }
          req.on("close", () => {
            set?.delete(res);
          });
          return;
        }

        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not_found" }));
      });

      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        resume(
          Effect.succeed({
            server,
            fixture: {
              port,
              requests,
              pushGlobalSse: (chunk) => {
                for (const res of globalClients) {
                  res.write(chunk);
                }
              },
              closeGlobalSse: () => {
                for (const res of globalClients) {
                  res.end();
                }
              },
              setGlobalSseStatus: (status) => {
                globalSseStatus = status;
              },
              pushRunSse: (runId, chunk) => {
                for (const res of runClients.get(runId) ?? []) {
                  res.write(chunk);
                }
              },
              closeRunSse: (runId) => {
                for (const res of runClients.get(runId) ?? []) {
                  res.end();
                }
              },
              setExpectedToken: (token) => {
                expectedToken = token;
              },
            },
          }),
        );
      });
    }),
    ({ server }) =>
      Effect.callback<void>((resume) => {
        server.closeAllConnections();
        server.close(() => resume(Effect.void));
      }),
  ).pipe(Effect.map(({ fixture }) => fixture));

interface SpawnRecord {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>> | undefined;
  readonly tokenDeferred: Deferred.Deferred<string>;
  readonly stdinEofDeferred: Deferred.Deferred<void>;
  readonly exitDeferred: Deferred.Deferred<ChildProcessSpawner.ExitCode>;
  readonly killedDeferred: Deferred.Deferred<void>;
  readonly pushStdout: (text: string) => void;
  readonly pushStderr: (text: string) => void;
  readonly finishExit: (code: number) => void;
}

const makeFakeSpawner = (
  onSpawn: (record: SpawnRecord, attemptIndex: number) => Effect.Effect<void>,
  options?: { readonly autoExitOnStdinEof?: boolean },
) => {
  let attempts = 0;
  const records: SpawnRecord[] = [];
  const autoExit = options?.autoExitOnStdinEof ?? true;

  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (command._tag !== "StandardCommand") {
        return yield* Effect.die("unexpected piped command");
      }
      attempts += 1;
      const attemptIndex = attempts;
      const tokenDeferred = yield* Deferred.make<string>();
      const stdinEofDeferred = yield* Deferred.make<void>();
      const exitDeferred = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const killedDeferred = yield* Deferred.make<void>();

      let stdoutController: ((chunk: Uint8Array) => void) | undefined;
      let stdoutEnd: (() => void) | undefined;
      let stderrController: ((chunk: Uint8Array) => void) | undefined;
      const pendingStdout: string[] = [];

      const stdout = Stream.callback<Uint8Array, PlatformError.PlatformError>((queue) =>
        Effect.sync(() => {
          for (const item of pendingStdout.splice(0)) {
            Queue.offerUnsafe(queue, new TextEncoder().encode(item));
          }
          stdoutController = (chunk) => Queue.offerUnsafe(queue, chunk);
          stdoutEnd = () => Queue.endUnsafe(queue);
        }),
      );

      const stderr = Stream.callback<Uint8Array, PlatformError.PlatformError>((queue) =>
        Effect.sync(() => {
          stderrController = (chunk) => Queue.offerUnsafe(queue, chunk);
        }),
      );

      let stdinBuffer = "";
      let tokenReceived = false;
      const stdin = Sink.forEach<Uint8Array, void, never, never>((chunk) =>
        Effect.sync(() => {
          stdinBuffer += new TextDecoder().decode(chunk);
          const nl = stdinBuffer.indexOf("\n");
          if (nl !== -1 && !tokenReceived) {
            tokenReceived = true;
            Deferred.doneUnsafe(tokenDeferred, Exit.succeed(stdinBuffer.slice(0, nl).trim()));
          }
        }),
      ).pipe(
        Sink.mapEffect(() => Deferred.succeed(stdinEofDeferred, undefined).pipe(Effect.asVoid)),
      );

      const record: SpawnRecord = {
        command: command.command,
        args: command.args.map((a) => String(a)),
        env: command.options.env as Readonly<Record<string, string | undefined>> | undefined,
        tokenDeferred,
        stdinEofDeferred,
        exitDeferred,
        killedDeferred,
        pushStdout: (text) => {
          if (stdoutController) {
            stdoutController(new TextEncoder().encode(text));
          } else {
            pendingStdout.push(text);
          }
        },
        pushStderr: (text) => {
          stderrController?.(new TextEncoder().encode(text));
        },
        finishExit: (code) => {
          stdoutEnd?.();
          Deferred.doneUnsafe(exitDeferred, Exit.succeed(ChildProcessSpawner.ExitCode(code)));
        },
      };
      records.push(record);

      // Register spawner kill finalizer first (simulates NodeChildProcessSpawner acquireRelease).
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          const done = yield* Deferred.isDone(exitDeferred);
          if (!done) {
            yield* Deferred.succeed(killedDeferred, undefined).pipe(Effect.ignore);
            record.finishExit(1);
          }
        }),
      );

      if (autoExit) {
        yield* Effect.forkDetach(
          Deferred.await(stdinEofDeferred).pipe(
            Effect.andThen(Effect.sync(() => record.finishExit(0))),
          ),
        );
      }

      yield* Effect.forkDetach(onSpawn(record, attemptIndex));

      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(10_000 + attemptIndex),
        exitCode: Deferred.await(exitDeferred),
        exitStatus: Deferred.await(exitDeferred).pipe(
          Effect.map((code) => ({ _tag: "Exited" as const, code })),
        ),
        isRunning: Deferred.isDone(exitDeferred).pipe(Effect.map((d) => !d)),
        kill: () =>
          Effect.sync(() => {
            Deferred.doneUnsafe(killedDeferred, Exit.void);
            record.finishExit(1);
          }),
        stdin,
        stdout,
        stderr,
        all: stdout,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
    }),
  );

  return { spawner, records };
};

const makeServiceTestLayer = (options: {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly cliPath?: string | undefined;
  readonly configOverrides?: Partial<T3FlowDaemonService.T3FlowDaemonConfigValue>;
  readonly env?: NodeJS.ProcessEnv;
}) =>
  T3FlowDaemonService.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3flow-service-test-" }),
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, options.spawner),
        Layer.succeed(HostProcess.Environment, options.env ?? { PATH: BASE_PATH_ENV }),
        Layer.succeed(T3FlowDaemonService.T3FlowDaemonConfig, {
          readyTimeoutMs: 60_000,
          gracefulShutdownMs: 12_000,
          readyTimeoutBackoffMs: 10_000,
          crashBackoffMs: 1_000,
          lockRetryDelaysMs: [2_000, 4_000, 6_000],
          lockExhaustedCooldownMs: 30_000,
          sseReconnectDelayMs: 1_000,
          ...(options.cliPath === undefined ? {} : { cliPath: options.cliPath }),
          ...options.configOverrides,
        }),
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

const writeFakeCliFile = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3flow-cli-" });
  const cliPath = `${dir}/cli.js`;
  yield* fs.writeFileString(cliPath, "// fake cli\n");
  return cliPath;
}).pipe(Effect.provide(NodeServices.layer));

it.effect("reports node_version, cli_not_found, and stopped without spawning", () =>
  Effect.gen(function* () {
    const cliPath = yield* writeFakeCliFile;
    const { spawner, records } = makeFakeSpawner(() => Effect.void);

    // 1. Old Node version
    yield* Effect.gen(function* () {
      const svc = yield* T3FlowDaemonService.T3FlowDaemonService;
      const st = yield* svc.status;
      assert.equal(st.state, "unavailable");
      assert.equal(st.available, false);
      assert.equal(st.unavailableReason, "node_version");
    }).pipe(
      Effect.provide(
        makeServiceTestLayer({
          spawner,
          cliPath,
          configOverrides: { nodeVersion: "22.0.0" },
        }),
      ),
    );

    // 2. Missing CLI path
    yield* Effect.gen(function* () {
      const svc = yield* T3FlowDaemonService.T3FlowDaemonService;
      const st = yield* svc.status;
      assert.equal(st.state, "unavailable");
      assert.equal(st.available, false);
      assert.equal(st.unavailableReason, "cli_not_found");
    }).pipe(
      Effect.provide(
        makeServiceTestLayer({
          spawner,
          cliPath: `${cliPath}.missing.js`,
        }),
      ),
    );

    // 3. Windows .cmd/.bat shim in T3_FLOW_CLI_PATH -> cli_not_found without spawning
    const cmdCliPath = yield* Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3flow-cmd-" });
      const file = `${dir}/t3-flow.cmd`;
      yield* fs.writeFileString(file, "@echo off\r\n");
      return file;
    }).pipe(Effect.provide(NodeServices.layer));
    yield* Effect.gen(function* () {
      const svc = yield* T3FlowDaemonService.T3FlowDaemonService;
      const st = yield* svc.status;
      assert.equal(st.state, "unavailable");
      assert.equal(st.available, false);
      assert.equal(st.unavailableReason, "cli_not_found");
    }).pipe(
      Effect.provide(
        makeServiceTestLayer({
          spawner,
          env: { PATH: BASE_PATH_ENV, T3_FLOW_CLI_PATH: cmdCliPath },
        }),
      ),
    );

    // 4. Valid CLI, non-spawning stopped
    yield* Effect.gen(function* () {
      const svc = yield* T3FlowDaemonService.T3FlowDaemonService;
      const st = yield* svc.status;
      assert.equal(st.state, "stopped");
      assert.equal(st.available, true);
      assert.equal(st.running, false);
    }).pipe(Effect.provide(makeServiceTestLayer({ spawner, cliPath })));

    assert.equal(records.length, 0);
  }),
);

it.effect(
  "single-flight lazy start survives request scope, injects zero-telemetry env, and calls loopback HTTP",
  () =>
    Effect.gen(function* () {
      const cliPath = yield* writeFakeCliFile;
      const httpFixture = yield* withFakeLoopbackDaemonServer();
      const { spawner, records } = makeFakeSpawner((record) =>
        Effect.gen(function* () {
          const token = yield* Deferred.await(record.tokenDeferred);
          httpFixture.setExpectedToken(token);
          record.pushStdout(
            `${JSON.stringify({
              type: "ready",
              ok: true,
              protocolVersion: "0.4.0",
              baseUrl: `http://127.0.0.1:${httpFixture.port}`,
              port: httpFixture.port,
              pid: 12345,
            })}\n`,
          );
        }),
      );

      const layer = makeServiceTestLayer({
        spawner,
        cliPath,
        env: { PATH: BASE_PATH_ENV, DO_NOT_TRACK: "0" },
      });

      yield* Effect.gen(function* () {
        const svc = yield* T3FlowDaemonService.T3FlowDaemonService;
        const [r1, r2] = yield* Effect.all(
          [Effect.scoped(svc.listRuns({})), Effect.scoped(svc.listRuns({}))],
          { concurrency: 2 },
        );
        assert.deepEqual(r1.runs, []);
        assert.deepEqual(r2.runs, []);
        assert.equal(records.length, 1);

        const spawn = records[0]!;
        assert.equal(spawn.command, process.execPath);
        assert.include(spawn.args, cliPath);
        assert.include(spawn.args, "--token-stdin");
        assert.include(spawn.args, "--exit-on-stdin-eof");
        assert.include(spawn.args, "--json-ready");
        assert.equal(spawn.env?.ELECTRON_RUN_AS_NODE, "1");
        assert.equal(spawn.env?.DO_NOT_TRACK, "1");
        assert.equal(spawn.env?.OTEL_SDK_DISABLED, "true");

        // Child remains alive after caller scopes closed.
        const st = yield* svc.status;
        assert.equal(st.state, "running");
        assert.deepEqual(st.activeRunIds, ["run_12345678"]);
        assert.equal(
          httpFixture.requests.some((req) => req.url === "/api/health"),
          true,
        );
      }).pipe(Effect.provide(layer));

      // When service scope closes, stdin EOF was sent cleanly.
      assert.equal(yield* Deferred.isDone(records[0]!.stdinEofDeferred), true);
    }),
);

it.effect("enters ready_timeout backoff after 60s and recovers after backoff expires", () =>
  Effect.gen(function* () {
    const cliPath = yield* writeFakeCliFile;
    const httpFixture = yield* withFakeLoopbackDaemonServer();
    const attempt1WaitingReady = yield* Deferred.make<void>();
    const { spawner, records } = makeFakeSpawner((record, attempt) =>
      Effect.gen(function* () {
        const token = yield* Deferred.await(record.tokenDeferred);
        if (attempt === 1) {
          yield* Deferred.succeed(attempt1WaitingReady, undefined);
          return;
        }
        httpFixture.setExpectedToken(token);
        record.pushStdout(
          `${JSON.stringify({
            type: "ready",
            ok: true,
            protocolVersion: "0.4.0",
            baseUrl: `http://127.0.0.1:${httpFixture.port}`,
            port: httpFixture.port,
            pid: 12346,
          })}\n`,
        );
      }),
    );

    yield* Effect.gen(function* () {
      const svc = yield* T3FlowDaemonService.T3FlowDaemonService;
      const fiber = yield* svc.listRuns({}).pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.await(attempt1WaitingReady);
      yield* TestClock.adjust("60 seconds");
      const err = yield* Fiber.join(fiber);
      assert.equal(err.code, "unavailable");

      const backoffStatus = yield* svc.status;
      assert.equal(backoffStatus.state, "backoff");
      assert.equal(backoffStatus.unavailableReason, "ready_timeout");

      // During backoff, does not respawn.
      const duringBackoffErr = yield* svc.listRuns({}).pipe(Effect.flip);
      assert.equal(duringBackoffErr.code, "unavailable");
      assert.equal(records.length, 1);

      // Advance past readyTimeoutBackoffMs (10s) -> recovers.
      yield* TestClock.adjust("10 seconds");
      const okRes = yield* svc.listRuns({});
      assert.deepEqual(okRes.runs, []);
      assert.equal(records.length, 2);
    }).pipe(Effect.provide(makeServiceTestLayer({ spawner, cliPath })));
  }),
);

it.effect("escalates lock-held backoff (2s, 4s, 6s, then 30s) and recovers once lock clears", () =>
  Effect.gen(function* () {
    const cliPath = yield* writeFakeCliFile;
    const httpFixture = yield* withFakeLoopbackDaemonServer();
    const { spawner, records } = makeFakeSpawner((record, attempt) =>
      Effect.gen(function* () {
        const token = yield* Deferred.await(record.tokenDeferred);
        if (attempt <= 4) {
          record.pushStdout(
            `${JSON.stringify({
              ok: false,
              error:
                "another t3-flow daemon already owns this --home-dir; use Ctrl+C in its terminal",
            })}\n`,
          );
          record.finishExit(1);
          return;
        }
        httpFixture.setExpectedToken(token);
        record.pushStdout(
          `${JSON.stringify({
            type: "ready",
            ok: true,
            protocolVersion: "0.4.0",
            baseUrl: `http://127.0.0.1:${httpFixture.port}`,
            port: httpFixture.port,
            pid: 12347,
          })}\n`,
        );
      }),
    );

    yield* Effect.gen(function* () {
      const svc = yield* T3FlowDaemonService.T3FlowDaemonService;

      // Failure 1 -> 2000ms
      assert.equal((yield* svc.listRuns({}).pipe(Effect.flip)).code, "unavailable");
      assert.equal((yield* svc.status).retryAfterMs, 2_000);

      // Failure 2 -> 4000ms
      yield* TestClock.adjust("2 seconds");
      assert.equal((yield* svc.listRuns({}).pipe(Effect.flip)).code, "unavailable");
      assert.equal((yield* svc.status).retryAfterMs, 4_000);

      // Failure 3 -> 6000ms
      yield* TestClock.adjust("4 seconds");
      assert.equal((yield* svc.listRuns({}).pipe(Effect.flip)).code, "unavailable");
      assert.equal((yield* svc.status).retryAfterMs, 6_000);

      // Failure 4 -> 30000ms
      yield* TestClock.adjust("6 seconds");
      assert.equal((yield* svc.listRuns({}).pipe(Effect.flip)).code, "unavailable");
      const exhausted = yield* svc.status;
      assert.equal(exhausted.unavailableReason, "locked_by_other_instance");
      assert.equal(exhausted.retryAfterMs, 30_000);

      // After 30s -> succeeds
      yield* TestClock.adjust("30 seconds");
      const ok = yield* svc.listRuns({});
      assert.deepEqual(ok.runs, []);
      assert.equal(records.length, 5);
    }).pipe(Effect.provide(makeServiceTestLayer({ spawner, cliPath })));
  }),
);

it.effect("enforces LIFO graceful shutdown: stdin EOF and 12s grace before spawner kill", () =>
  Effect.gen(function* () {
    const cliPath = yield* writeFakeCliFile;
    const httpFixture = yield* withFakeLoopbackDaemonServer();
    const { spawner, records } = makeFakeSpawner(
      (record) =>
        Effect.gen(function* () {
          const token = yield* Deferred.await(record.tokenDeferred);
          httpFixture.setExpectedToken(token);
          record.pushStdout(
            `${JSON.stringify({
              type: "ready",
              ok: true,
              protocolVersion: "0.4.0",
              baseUrl: `http://127.0.0.1:${httpFixture.port}`,
              port: httpFixture.port,
              pid: 12348,
            })}\n`,
          );
        }),
      { autoExitOnStdinEof: false },
    );

    const scope = yield* Scope.make();
    const ctx = yield* Layer.buildWithScope(makeServiceTestLayer({ spawner, cliPath }), scope);
    const svc = Context.get(ctx, T3FlowDaemonService.T3FlowDaemonService);
    yield* svc.listRuns({});
    assert.isDefined(svc);

    const rec = records[0]!;
    const closeFiber = yield* Scope.close(scope, Exit.void).pipe(Effect.forkChild);
    yield* Deferred.await(rec.stdinEofDeferred);
    // Child has NOT been force-killed yet while inside the 12s grace window.
    assert.equal(yield* Deferred.isDone(rec.killedDeferred), false);

    // Advance 12 seconds -> graceful drain times out -> spawner kill runs.
    yield* TestClock.adjust("12 seconds");
    yield* Fiber.join(closeFiber);
    assert.equal(yield* Deferred.isDone(rec.killedDeferred), true);
  }),
);

it.effect(
  "global subscribeEvents never fails while unavailable and emits invalidation-only events",
  () =>
    Effect.gen(function* () {
      const cliPath = yield* writeFakeCliFile;
      const httpFixture = yield* withFakeLoopbackDaemonServer();
      const { spawner } = makeFakeSpawner((record) =>
        Effect.gen(function* () {
          const token = yield* Deferred.await(record.tokenDeferred);
          httpFixture.setExpectedToken(token);
          record.pushStdout(
            `${JSON.stringify({
              type: "ready",
              ok: true,
              protocolVersion: "0.4.0",
              baseUrl: `http://127.0.0.1:${httpFixture.port}`,
              port: httpFixture.port,
              pid: 12349,
            })}\n`,
          );
        }),
      );

      // 1. Unavailable CLI: still emits status + resync without failing.
      const unavailableEvents = yield* Effect.gen(function* () {
        const svc = yield* T3FlowDaemonService.T3FlowDaemonService;
        return yield* svc
          .subscribeEvents({ startDaemon: true })
          .pipe(Stream.take(2), Stream.runCollect);
      }).pipe(Effect.provide(makeServiceTestLayer({ spawner, cliPath: `${cliPath}.absent.js` })));
      const unavailableArr = Array.from(unavailableEvents);
      assert.equal(unavailableArr[0]?.kind, "daemon.status");
      if (unavailableArr[0]?.kind === "daemon.status") {
        assert.equal(unavailableArr[0].status.state, "unavailable");
      }
      assert.equal(unavailableArr[1]?.kind, "resync");

      // 2. Live global SSE filtering: token-level delta is dropped, structural event -> run.changed, daemon.run.failed strips error.
      const collected = yield* Effect.gen(function* () {
        const svc = yield* T3FlowDaemonService.T3FlowDaemonService;
        const items: T3FlowGlobalStreamEvent[] = [];
        const gotSnapshot = yield* Deferred.make<void>();
        const done = yield* Deferred.make<void>();

        const fiber = yield* svc.subscribeEvents({ startDaemon: true }).pipe(
          Stream.take(7),
          Stream.runForEach((ev) =>
            Effect.gen(function* () {
              items.push(ev);
              if (ev.kind === "snapshot") {
                yield* Deferred.succeed(gotSnapshot, undefined);
              }
              if (items.length === 7) {
                yield* Deferred.succeed(done, undefined);
              }
            }),
          ),
          Effect.forkChild,
        );

        yield* Deferred.await(gotSnapshot);
        httpFixture.pushGlobalSse(
          `event: agent.message.delta\ndata: ${JSON.stringify({
            kind: "event",
            event: {
              v: 1,
              seq: 41,
              runId: "run_12345678",
              nodeId: "node_a",
              attemptNo: 1,
              ts: 1_700_000_000_041,
              type: "agent.message.delta",
              payload: { provider: "claude", text: "HUGE_PAYLOAD_SHOULD_NOT_PASS" },
            },
          })}\n\n` +
            `event: node.state.changed\ndata: ${JSON.stringify({
              kind: "event",
              event: {
                v: 1,
                seq: 42,
                runId: "run_12345678",
                nodeId: "node_a",
                attemptNo: 1,
                ts: 1_700_000_000_042,
                type: "node.state.changed",
                payload: { fromState: "RUNNING", toState: "ACCEPTED" },
              },
            })}\n\n` +
            `event: daemon\ndata: ${JSON.stringify({
              kind: "daemon.run.failed",
              runId: "run_12345678",
              error: "SENSITIVE_OR_HUGE_ERROR",
              ts: 1_700_000_000_043,
            })}\n\n`,
        );
        yield* Deferred.await(done);
        yield* Fiber.join(fiber);
        return items;
      }).pipe(Effect.provide(makeServiceTestLayer({ spawner, cliPath })));

      assert.equal(
        collected.some((ev) => ev.kind === "run.changed" && ev.eventType === "agent.message.delta"),
        false,
      );
      const runChanged = collected.find((ev) => ev.kind === "run.changed");
      assert.isDefined(runChanged);
      assert.deepEqual(runChanged, {
        kind: "run.changed",
        runId: "run_12345678",
        seq: 42,
        eventType: "node.state.changed",
        nodeId: "node_a",
        ts: 1_700_000_000_042,
      });
      const runFailed = collected.find((ev) => ev.kind === "daemon.run.failed");
      assert.isDefined(runFailed);
      assert.equal("error" in (runFailed as object), false);
    }),
);

it.effect("shares per-run SSE via RcMap, synthesizes lagged resync, and caps at 8 runs", () =>
  Effect.gen(function* () {
    const cliPath = yield* writeFakeCliFile;
    const initialRunEvents = Array.from({ length: 205 }, (_, i) => ({ seq: i + 1 }));
    const httpFixture = yield* withFakeLoopbackDaemonServer({ initialRunEvents });
    const { spawner } = makeFakeSpawner((record) =>
      Effect.gen(function* () {
        const token = yield* Deferred.await(record.tokenDeferred);
        httpFixture.setExpectedToken(token);
        record.pushStdout(
          `${JSON.stringify({
            type: "ready",
            ok: true,
            protocolVersion: "0.4.0",
            baseUrl: `http://127.0.0.1:${httpFixture.port}`,
            port: httpFixture.port,
            pid: 12350,
          })}\n`,
        );
      }),
    );

    yield* Effect.gen(function* () {
      const svc = yield* T3FlowDaemonService.T3FlowDaemonService;

      // Subscriber 1 on run_share gets all 205 initial events; only 1 upstream SSE opened.
      const sub1Items: T3FlowRunStreamEvent[] = [];
      const sub1Loaded = yield* Deferred.make<void>();
      const sub1Fiber = yield* svc.subscribeRunEvents({ runId: "run_share" }).pipe(
        Stream.take(206),
        Stream.runForEach((ev) =>
          Effect.gen(function* () {
            sub1Items.push(ev);
            if (sub1Items.length === 205) {
              yield* Deferred.succeed(sub1Loaded, undefined);
            }
          }),
        ),
        Effect.forkChild,
      );
      yield* Deferred.await(sub1Loaded);

      // Late subscriber 2 requesting afterSeq=2 predates the 200-event ring buffer -> resync(lagged).
      const sub2First = yield* svc
        .subscribeRunEvents({ runId: "run_share", afterSeq: 2 })
        .pipe(Stream.take(1), Stream.runCollect);
      assert.deepEqual(Array.from(sub2First), [
        { kind: "resync", reason: "lagged", lastSentSeq: 2 },
      ]);

      // Upstream lagged frame maps to resync(lagged, lastSentSeq).
      httpFixture.pushRunSse(
        "run_share",
        `event: lagged\ndata: ${JSON.stringify({ lastSentSeq: 205 })}\n\n`,
      );
      yield* Fiber.join(sub1Fiber);
      assert.deepEqual(sub1Items.at(-1), {
        kind: "resync",
        reason: "lagged",
        lastSentSeq: 205,
      });

      const runShareRequests = httpFixture.requests.filter((r) =>
        r.url?.startsWith("/api/runs/run_share/events"),
      );
      assert.equal(runShareRequests.length, 1);

      // Slow subscriber whose 256-item queue overflows receives a lagged resync with its deliveredSeq (1).
      const slowGotFirst = yield* Deferred.make<void>();
      const releaseSlow = yield* Deferred.make<void>();
      const fastSubscribed = yield* Deferred.make<void>();
      const slowItems: T3FlowRunStreamEvent[] = [];
      const slowFiber = yield* svc.subscribeRunEvents({ runId: "run_slow" }).pipe(
        Stream.takeUntil((ev) => ev.kind === "resync" && ev.reason === "lagged"),
        Stream.runForEach((ev) =>
          Effect.gen(function* () {
            slowItems.push(ev);
            if (slowItems.length === 1) {
              yield* Deferred.succeed(slowGotFirst, undefined);
              yield* Deferred.await(releaseSlow);
            }
          }),
        ),
        Effect.forkChild,
      );
      yield* Deferred.await(slowGotFirst);

      const fastFiber = yield* svc.subscribeRunEvents({ runId: "run_slow" }).pipe(
        Stream.tap(() => Deferred.succeed(fastSubscribed, undefined)),
        Stream.takeUntil((ev) => ev.kind === "event" && ev.event.seq === 475),
        Stream.runDrain,
        Effect.forkChild,
      );
      yield* Deferred.await(fastSubscribed);

      const burstChunks = Array.from({ length: 270 }, (_, idx) => {
        const seq = 206 + idx;
        return `id: ${seq}\nevent: node.state.changed\ndata: ${JSON.stringify({
          v: 1,
          seq,
          runId: "run_slow",
          nodeId: "n1",
          attemptNo: 1,
          ts: 1_700_000_000_000 + seq,
          type: "node.state.changed",
          payload: { fromState: "PENDING", toState: "RUNNING", stateVersion: 1, reason: "go" },
        })}\n\n`;
      }).join("");
      httpFixture.pushRunSse("run_slow", burstChunks);
      yield* Fiber.join(fastFiber);
      yield* Deferred.succeed(releaseSlow, undefined);
      yield* Fiber.join(slowFiber);
      assert.equal(slowItems[0]?.kind, "event");
      if (slowItems[0]?.kind === "event") {
        assert.equal(slowItems[0].event.seq, 1);
      }
      assert.deepEqual(slowItems.at(-1), {
        kind: "resync",
        reason: "lagged",
        lastSentSeq: 1,
      });

      // Open 8 distinct run streams simultaneously, then 9th fails with too_many_streams.
      const holdScope = yield* Scope.make();
      for (let i = 1; i <= 8; i += 1) {
        const ready = yield* Deferred.make<void>();
        yield* svc.subscribeRunEvents({ runId: `run_cap_${i}` }).pipe(
          Stream.tap(() => Deferred.succeed(ready, undefined)),
          Stream.runDrain,
          Effect.forkIn(holdScope, { startImmediately: true }),
        );
        yield* Deferred.await(ready);
      }
      const err9 = yield* svc
        .subscribeRunEvents({ runId: "run_cap_9" })
        .pipe(Stream.runDrain, Effect.flip);
      assert.equal(err9.code, "too_many_streams");

      yield* Scope.close(holdScope, Exit.void);
    }).pipe(Effect.provide(makeServiceTestLayer({ spawner, cliPath })));
  }),
);

it.effect(
  "filters per-subscriber afterSeq, sets hub base cursor from afterSeq - 200, and resyncs earlier late subscribers",
  () =>
    Effect.gen(function* () {
      const cliPath = yield* writeFakeCliFile;
      const initialRunEvents = Array.from({ length: 305 }, (_, i) => ({ seq: i + 1 }));
      const httpFixture = yield* withFakeLoopbackDaemonServer({ initialRunEvents });
      const { spawner } = makeFakeSpawner((record) =>
        Effect.gen(function* () {
          const token = yield* Deferred.await(record.tokenDeferred);
          httpFixture.setExpectedToken(token);
          record.pushStdout(
            `${JSON.stringify({
              type: "ready",
              ok: true,
              protocolVersion: "0.4.0",
              baseUrl: `http://127.0.0.1:${httpFixture.port}`,
              port: httpFixture.port,
              pid: 12352,
            })}\n`,
          );
        }),
      );

      yield* Effect.gen(function* () {
        const svc = yield* T3FlowDaemonService.T3FlowDaemonService;

        // Keep subscriber 1 open so the shared hub remains active when subscriber 2 joins.
        const sub1Items: T3FlowRunStreamEvent[] = [];
        const sub1Got5 = yield* Deferred.make<void>();
        const sub1Scope = yield* Scope.make();
        yield* svc.subscribeRunEvents({ runId: "run_tail", afterSeq: 300 }).pipe(
          Stream.runForEach((ev) =>
            Effect.gen(function* () {
              sub1Items.push(ev);
              if (sub1Items.length === 5) {
                yield* Deferred.succeed(sub1Got5, undefined);
              }
            }),
          ),
          Effect.forkIn(sub1Scope),
        );
        yield* Deferred.await(sub1Got5);

        assert.equal(sub1Items.length, 5);
        assert.deepEqual(
          sub1Items.map((ev) => (ev.kind === "event" ? ev.event.seq : ev)),
          [301, 302, 303, 304, 305],
        );

        const tailRequests = httpFixture.requests.filter((r) =>
          r.url?.startsWith("/api/runs/run_tail/events"),
        );
        assert.equal(tailRequests.length, 1);
        assert.equal(tailRequests[0]?.url, "/api/runs/run_tail/events?afterSeq=100");

        // Late subscriber requesting afterSeq: 50 (< baseSeq = 100) gets lagged resync immediately.
        const sub2First = yield* svc
          .subscribeRunEvents({ runId: "run_tail", afterSeq: 50 })
          .pipe(Stream.take(1), Stream.runCollect);
        assert.deepEqual(Array.from(sub2First), [
          { kind: "resync", reason: "lagged", lastSentSeq: 50 },
        ]);
        assert.equal(
          httpFixture.requests.filter((r) => r.url?.startsWith("/api/runs/run_tail/events")).length,
          1,
        );

        yield* Scope.close(sub1Scope, Exit.void);
      }).pipe(Effect.provide(makeServiceTestLayer({ spawner, cliPath })));
    }),
);

it.effect(
  "global SSE pump auto-restarts crashed daemon after backoff and uses exponential backoff with single reconnecting per outage",
  () =>
    Effect.gen(function* () {
      const cliPath = yield* writeFakeCliFile;

      // (a) Daemon crashes into Backoff while global subscriber is connected -> auto-restarts after crashBackoffMs.
      {
        const httpFixture = yield* withFakeLoopbackDaemonServer();
        const { spawner, records } = makeFakeSpawner((record) =>
          Effect.gen(function* () {
            const token = yield* Deferred.await(record.tokenDeferred);
            httpFixture.setExpectedToken(token);
            record.pushStdout(
              `${JSON.stringify({
                type: "ready",
                ok: true,
                protocolVersion: "0.4.0",
                baseUrl: `http://127.0.0.1:${httpFixture.port}`,
                port: httpFixture.port,
                pid: 12353,
              })}\n`,
            );
          }),
        );

        yield* Effect.gen(function* () {
          const svc = yield* T3FlowDaemonService.T3FlowDaemonService;
          const gotFirstSnapshot = yield* Deferred.make<void>();
          const gotBackoff = yield* Deferred.make<void>();
          const gotReconnecting = yield* Deferred.make<void>();
          const gotSecondSnapshot = yield* Deferred.make<void>();
          let snapshotCount = 0;

          const subFiber = yield* svc.subscribeEvents({ startDaemon: true }).pipe(
            Stream.runForEach((ev) =>
              Effect.gen(function* () {
                if (ev.kind === "snapshot") {
                  snapshotCount += 1;
                  if (snapshotCount === 1) yield* Deferred.succeed(gotFirstSnapshot, undefined);
                  if (snapshotCount === 2) yield* Deferred.succeed(gotSecondSnapshot, undefined);
                } else if (ev.kind === "daemon.status" && ev.status.state === "backoff") {
                  yield* Deferred.succeed(gotBackoff, undefined);
                } else if (ev.kind === "resync" && ev.reason === "reconnecting") {
                  yield* Deferred.succeed(gotReconnecting, undefined);
                }
              }),
            ),
            Effect.forkChild,
          );

          yield* Deferred.await(gotFirstSnapshot);
          records[0]!.finishExit(1);
          httpFixture.closeGlobalSse();

          yield* Deferred.await(gotBackoff);
          yield* Deferred.await(gotReconnecting);
          yield* TestClock.adjust("1 second");
          yield* Deferred.await(gotSecondSnapshot);

          assert.equal(records.length, 2);
          yield* Fiber.interrupt(subFiber);
        }).pipe(Effect.provide(makeServiceTestLayer({ spawner, cliPath })));
      }

      // (b) Repeated /api/events 503 failures emit resync(reconnecting) only once per outage with exponential backoff.
      {
        const attemptDeferreds = [
          yield* Deferred.make<void>(),
          yield* Deferred.make<void>(),
          yield* Deferred.make<void>(),
          yield* Deferred.make<void>(),
        ] as const;
        const errorClosedDeferreds = [
          yield* Deferred.make<void>(),
          yield* Deferred.make<void>(),
          yield* Deferred.make<void>(),
          yield* Deferred.make<void>(),
        ] as const;
        let globalAttemptCount = 0;
        const httpFixture = yield* withFakeLoopbackDaemonServer({
          onGlobalSseRequest: (attempt) => {
            globalAttemptCount = attempt;
            const d = attemptDeferreds[attempt - 1];
            if (d) {
              Deferred.doneUnsafe(d, Exit.void);
            }
          },
          onGlobalSseErrorClosed: (attempt) => {
            const d = errorClosedDeferreds[attempt - 1];
            if (d) {
              Deferred.doneUnsafe(d, Exit.void);
            }
          },
        });
        const { spawner } = makeFakeSpawner((record) =>
          Effect.gen(function* () {
            const token = yield* Deferred.await(record.tokenDeferred);
            httpFixture.setExpectedToken(token);
            record.pushStdout(
              `${JSON.stringify({
                type: "ready",
                ok: true,
                protocolVersion: "0.4.0",
                baseUrl: `http://127.0.0.1:${httpFixture.port}`,
                port: httpFixture.port,
                pid: 12354,
              })}\n`,
            );
          }),
        );

        yield* Effect.gen(function* () {
          const svc = yield* T3FlowDaemonService.T3FlowDaemonService;
          const gotFirstSnapshot = yield* Deferred.make<void>();
          const gotReconnecting = yield* Deferred.make<void>();
          const gotSecondSnapshot = yield* Deferred.make<void>();
          const received: T3FlowGlobalStreamEvent[] = [];
          let snapshotCount = 0;

          const subFiber = yield* svc.subscribeEvents({ startDaemon: true }).pipe(
            Stream.runForEach((ev) =>
              Effect.gen(function* () {
                received.push(ev);
                if (ev.kind === "snapshot") {
                  snapshotCount += 1;
                  if (snapshotCount === 1) yield* Deferred.succeed(gotFirstSnapshot, undefined);
                  if (snapshotCount === 2) yield* Deferred.succeed(gotSecondSnapshot, undefined);
                } else if (ev.kind === "resync" && ev.reason === "reconnecting") {
                  yield* Deferred.succeed(gotReconnecting, undefined);
                }
              }),
            ),
            Effect.forkChild,
          );

          yield* Deferred.await(attemptDeferreds[0]);
          yield* Deferred.await(gotFirstSnapshot);

          // Trigger 503 outage and drop current /api/events connection.
          httpFixture.setGlobalSseStatus(503);
          httpFixture.closeGlobalSse();
          yield* Deferred.await(gotReconnecting);

          // Backoff #1: 1000ms
          yield* TestClock.adjust("999 millis");
          assert.equal(globalAttemptCount, 1);
          yield* TestClock.adjust("1 millis");
          yield* Deferred.await(attemptDeferreds[1]);
          yield* Deferred.await(errorClosedDeferreds[1]);

          // Backoff #2: 2000ms (proves exponential backoff, not flat 1000ms)
          yield* TestClock.adjust("1999 millis");
          assert.equal(globalAttemptCount, 2);
          yield* TestClock.adjust("1 millis");
          yield* Deferred.await(attemptDeferreds[2]);
          yield* Deferred.await(errorClosedDeferreds[2]);

          // Backoff #3: 4000ms -> restore 200 and recover
          httpFixture.setGlobalSseStatus(200);
          yield* TestClock.adjust("3999 millis");
          assert.equal(globalAttemptCount, 3);
          yield* TestClock.adjust("1 millis");
          yield* Deferred.await(attemptDeferreds[3]);
          yield* Deferred.await(gotSecondSnapshot);

          const reconnectingEvents = received.filter(
            (ev) => ev.kind === "resync" && ev.reason === "reconnecting",
          );
          assert.equal(reconnectingEvents.length, 1);
          yield* Fiber.interrupt(subFiber);
        }).pipe(Effect.provide(makeServiceTestLayer({ spawner, cliPath })));
      }
    }),
);

it.effect(
  "bounds startup failure exponential backoff to 60s and resets to 1s after 30s stable run",
  () =>
    Effect.gen(function* () {
      const cliPath = yield* writeFakeCliFile;
      const httpFixture = yield* withFakeLoopbackDaemonServer();
      const { spawner, records } = makeFakeSpawner((record, attempt) =>
        Effect.gen(function* () {
          const token = yield* Deferred.await(record.tokenDeferred);
          if (attempt <= 8) {
            record.finishExit(1);
            return;
          }
          httpFixture.setExpectedToken(token);
          record.pushStdout(
            `${JSON.stringify({
              type: "ready",
              ok: true,
              protocolVersion: "0.4.0",
              baseUrl: `http://127.0.0.1:${httpFixture.port}`,
              port: httpFixture.port,
              pid: 12355,
            })}\n`,
          );
        }),
      );

      yield* Effect.gen(function* () {
        const svc = yield* T3FlowDaemonService.T3FlowDaemonService;
        const backoffQueue = yield* Queue.unbounded<T3FlowDaemonStatus>();
        const gotFirstSnapshot = yield* Deferred.make<void>();
        const gotReconnecting = yield* Deferred.make<void>();
        const gotSecondSnapshot = yield* Deferred.make<void>();
        let snapshotCount = 0;

        const subFiber = yield* svc.subscribeEvents({ startDaemon: true }).pipe(
          Stream.runForEach((ev) =>
            Effect.gen(function* () {
              if (ev.kind === "daemon.status" && ev.status.state === "backoff") {
                yield* Queue.offer(backoffQueue, ev.status);
              } else if (ev.kind === "snapshot") {
                snapshotCount += 1;
                if (snapshotCount === 1) yield* Deferred.succeed(gotFirstSnapshot, undefined);
                if (snapshotCount === 2) yield* Deferred.succeed(gotSecondSnapshot, undefined);
              } else if (ev.kind === "resync" && ev.reason === "reconnecting") {
                yield* Deferred.succeed(gotReconnecting, undefined);
              }
            }),
          ),
          Effect.forkChild,
        );

        const expectedDelaysMs = [
          1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000,
        ] as const;
        for (const [idx, expectedDelayMs] of expectedDelaysMs.entries()) {
          const status = yield* Queue.take(backoffQueue);
          assert.equal(status.unavailableReason, "start_failed");
          assert.equal(status.retryAfterMs, expectedDelayMs);
          assert.equal(records.length, idx + 1);

          yield* TestClock.adjust(Duration.millis(expectedDelayMs - 1));
          assert.equal(records.length, idx + 1);
          yield* TestClock.adjust(Duration.millis(1));
        }

        // Attempt 9 succeeds and connects global SSE.
        yield* Deferred.await(gotFirstSnapshot);
        assert.equal(records.length, 9);

        // Stay Running >= 30s -> subsequent crash resets backoff back to 1s.
        yield* TestClock.adjust("30 seconds");
        records[8]!.finishExit(1);
        httpFixture.closeGlobalSse();

        const crashBackoff = yield* Queue.take(backoffQueue);
        assert.equal(crashBackoff.unavailableReason, "crashed");
        assert.equal(crashBackoff.retryAfterMs, 1_000);
        yield* Deferred.await(gotReconnecting);

        yield* TestClock.adjust("1 second");
        yield* Deferred.await(gotSecondSnapshot);
        assert.equal(records.length, 10);

        yield* Fiber.interrupt(subFiber);
      }).pipe(Effect.provide(makeServiceTestLayer({ spawner, cliPath })));
    }),
);

it.effect(
  "does not auto-respawn on protocol_mismatch with active subscribeEvents and emits unavailable when CLI disappears during backoff",
  () =>
    Effect.gen(function* () {
      // (a) protocol_mismatch stops auto-respawn even after 60s, while explicit RPC can retry.
      {
        const cliPath = yield* writeFakeCliFile;
        const httpFixture = yield* withFakeLoopbackDaemonServer();
        const { spawner, records } = makeFakeSpawner((record, attempt) =>
          Effect.gen(function* () {
            const token = yield* Deferred.await(record.tokenDeferred);
            if (attempt === 1) {
              record.pushStdout(
                `${JSON.stringify({
                  type: "ready",
                  ok: true,
                  protocolVersion: "0.3.0",
                  baseUrl: `http://127.0.0.1:${httpFixture.port}`,
                  port: httpFixture.port,
                  pid: 12356,
                })}\n`,
              );
              return;
            }
            httpFixture.setExpectedToken(token);
            record.pushStdout(
              `${JSON.stringify({
                type: "ready",
                ok: true,
                protocolVersion: "0.4.0",
                baseUrl: `http://127.0.0.1:${httpFixture.port}`,
                port: httpFixture.port,
                pid: 12357,
              })}\n`,
            );
          }),
        );

        yield* Effect.gen(function* () {
          const svc = yield* T3FlowDaemonService.T3FlowDaemonService;
          const gotProtocolMismatch = yield* Deferred.make<T3FlowDaemonStatus>();

          const subFiber = yield* svc.subscribeEvents({ startDaemon: true }).pipe(
            Stream.runForEach((ev) =>
              Effect.gen(function* () {
                if (
                  ev.kind === "daemon.status" &&
                  ev.status.state === "backoff" &&
                  ev.status.unavailableReason === "protocol_mismatch"
                ) {
                  yield* Deferred.succeed(gotProtocolMismatch, ev.status).pipe(Effect.ignore);
                }
              }),
            ),
            Effect.forkChild,
          );

          const mismatchStatus = yield* Deferred.await(gotProtocolMismatch);
          assert.equal(mismatchStatus.retryAfterMs, 10_000);
          assert.equal(records.length, 1);

          yield* TestClock.adjust("60 seconds");
          assert.equal(records.length, 1);

          // Explicit RPC still triggers a retry once backoff has elapsed.
          const runs = yield* svc.listRuns({});
          assert.deepEqual(runs.runs, []);
          assert.equal(records.length, 2);

          yield* Fiber.interrupt(subFiber);
        }).pipe(Effect.provide(makeServiceTestLayer({ spawner, cliPath })));
      }

      // (b) Backoff -> Stopped on missing CLI emits daemon.status unavailable immediately.
      {
        const cliPath = yield* writeFakeCliFile;
        const { spawner, records } = makeFakeSpawner((record) =>
          Effect.gen(function* () {
            yield* Deferred.await(record.tokenDeferred);
            record.finishExit(1);
          }),
        );

        yield* Effect.gen(function* () {
          const svc = yield* T3FlowDaemonService.T3FlowDaemonService;
          const fs = yield* FileSystem.FileSystem;
          const gotBackoff = yield* Deferred.make<void>();
          const gotUnavailable = yield* Deferred.make<T3FlowDaemonStatus>();

          const subFiber = yield* svc.subscribeEvents({ startDaemon: true }).pipe(
            Stream.runForEach((ev) =>
              Effect.gen(function* () {
                if (ev.kind === "daemon.status" && ev.status.state === "backoff") {
                  yield* Deferred.succeed(gotBackoff, undefined).pipe(Effect.ignore);
                } else if (ev.kind === "daemon.status" && ev.status.state === "unavailable") {
                  yield* Deferred.succeed(gotUnavailable, ev.status).pipe(Effect.ignore);
                }
              }),
            ),
            Effect.forkChild,
          );

          yield* Deferred.await(gotBackoff);
          assert.equal(records.length, 1);
          yield* fs.remove(cliPath);

          yield* TestClock.adjust("1 second");
          const unavailableStatus = yield* Deferred.await(gotUnavailable);
          assert.equal(unavailableStatus.state, "unavailable");
          assert.equal(unavailableStatus.unavailableReason, "cli_not_found");
          assert.equal(records.length, 1);

          yield* Fiber.interrupt(subFiber);
        }).pipe(Effect.provide(makeServiceTestLayer({ spawner, cliPath })));
      }
    }),
);

it.effect("caps artifact contentText and selector compare patches to 256 KiB and 12 variants", () =>
  Effect.gen(function* () {
    const cliPath = yield* writeFakeCliFile;
    const hugeArtifact = "é".repeat(200_000); // 400,000 UTF-8 bytes
    const httpFixture = yield* withFakeLoopbackDaemonServer({
      artifactText: hugeArtifact,
      artifactByteLength: Buffer.byteLength(hugeArtifact, "utf8"),
      selectorVariantCount: 15,
      selectorPatchSize: 40 * 1024, // 12 * 40 KiB = 480 KiB > 256 KiB
    });
    const { spawner } = makeFakeSpawner((record) =>
      Effect.gen(function* () {
        const token = yield* Deferred.await(record.tokenDeferred);
        httpFixture.setExpectedToken(token);
        record.pushStdout(
          `${JSON.stringify({
            type: "ready",
            ok: true,
            protocolVersion: "0.4.0",
            baseUrl: `http://127.0.0.1:${httpFixture.port}`,
            port: httpFixture.port,
            pid: 12351,
          })}\n`,
        );
      }),
    );

    yield* Effect.gen(function* () {
      const svc = yield* T3FlowDaemonService.T3FlowDaemonService;
      const art = yield* svc.getArtifact({ runId: "run_1", artifactId: "art_1" });
      assert.equal(art.artifact.truncated, true);
      assert.equal(art.artifact.byteLength, Buffer.byteLength(hugeArtifact, "utf8"));
      assert.isAtMost(Buffer.byteLength(art.artifact.contentText, "utf8"), 256 * 1024);

      const cmp = yield* svc.getSelectorCompare({ runId: "run_1", nodeId: "sel_1" });
      assert.equal(cmp.variants.length, 12);
      const totalPatchBytes = cmp.variants.reduce(
        (sum, v) => sum + Buffer.byteLength(v.diff.patch, "utf8"),
        0,
      );
      assert.isAtMost(totalPatchBytes, 256 * 1024);
      assert.equal(
        cmp.variants.some((v) => v.diff.truncated),
        true,
      );
    }).pipe(Effect.provide(makeServiceTestLayer({ spawner, cliPath })));
  }),
);

const REAL_T3_FLOW_CLI = NodePath.resolve(
  import.meta.dirname,
  "../../../../../t3-flow/dist/cli.js",
);

it.live.skipIf(!NodeFS.existsSync(REAL_T3_FLOW_CLI))(
  "spawns real t3-flow daemon over stdio, streams live events, and releases daemon.lock.db on shutdown",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3flow-live-test-" });
      const wtBase = NodePath.join(tempRoot, "wt");
      const serverBaseDir = NodePath.join(tempRoot, "server");

      const liveLayer = T3FlowDaemonService.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            ServerConfig.layerTest(tempRoot, serverBaseDir),
            SpawnWorker.layerServer,
            Layer.succeed(HostProcess.Environment, {
              ...BASE_HOST_ENV,
              T3_FLOW_CLI_PATH: REAL_T3_FLOW_CLI,
              T3_FLOW_WT_BASE: wtBase,
            }),
          ),
        ),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );

      const serviceScope = yield* Scope.make();
      const events: T3FlowGlobalStreamEvent[] = [];

      const ctx1 = yield* Layer.buildWithScope(liveLayer, serviceScope);
      const svc1 = Context.get(ctx1, T3FlowDaemonService.T3FlowDaemonService);
      const collected = yield* svc1.subscribeEvents({ startDaemon: true }).pipe(
        Stream.takeUntil((ev) => ev.kind === "snapshot"),
        Stream.runCollect,
      );
      events.push(...collected);

      const health = yield* svc1.status;
      assert.equal(health.state, "running");
      assert.equal(health.running, true);
      assert.equal(health.protocolVersion, "0.4.0");
      assert.equal(health.capabilities?.canStartRuns, true);

      const runsResult = yield* svc1.listRuns({});

      assert.deepEqual(runsResult.runs, []);
      assert.equal(
        events.some((ev) => ev.kind === "daemon.status"),
        true,
      );
      assert.equal(
        events.some((ev) => ev.kind === "resync"),
        true,
      );
      assert.equal(
        events.some((ev) => ev.kind === "snapshot"),
        true,
      );

      // Close service scope -> stdin EOF graceful exit -> daemon.lock.db is released.
      yield* Scope.close(serviceScope, Exit.void);

      // Verify a second daemon instance can immediately acquire the same --home-dir lock.
      const secondScope = yield* Scope.make();
      const ctx2 = yield* Layer.buildWithScope(liveLayer, secondScope);
      const svc2 = Context.get(ctx2, T3FlowDaemonService.T3FlowDaemonService);
      yield* svc2.listRuns({});
      const secondStatus = yield* svc2.status;
      assert.equal(secondStatus.state, "running");
      yield* Scope.close(secondScope, Exit.void);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "passive subscribeEvents does not spawn daemon and receives live invalidations once daemon starts",
  () =>
    Effect.gen(function* () {
      const cliPath = yield* writeFakeCliFile;
      const httpFixture = yield* withFakeLoopbackDaemonServer();
      const { spawner, records } = makeFakeSpawner((record) =>
        Effect.gen(function* () {
          const token = yield* Deferred.await(record.tokenDeferred);
          httpFixture.setExpectedToken(token);
          record.pushStdout(
            `${JSON.stringify({
              type: "ready",
              ok: true,
              protocolVersion: "0.4.0",
              baseUrl: `http://127.0.0.1:${httpFixture.port}`,
              port: httpFixture.port,
              pid: 12360,
            })}\n`,
          );
        }),
      );

      yield* Effect.gen(function* () {
        const svc = yield* T3FlowDaemonService.T3FlowDaemonService;
        const events: T3FlowGlobalStreamEvent[] = [];
        const gotSubscribed = yield* Deferred.make<void>();
        const gotRunning = yield* Deferred.make<void>();
        const gotSnapshot = yield* Deferred.make<void>();
        const gotRunChanged = yield* Deferred.make<void>();

        const subFiber = yield* svc.subscribeEvents({}).pipe(
          Stream.runForEach((ev) =>
            Effect.gen(function* () {
              events.push(ev);
              if (ev.kind === "resync" && ev.reason === "subscribed") {
                yield* Deferred.succeed(gotSubscribed, undefined).pipe(Effect.ignore);
              } else if (ev.kind === "daemon.status" && ev.status.state === "running") {
                yield* Deferred.succeed(gotRunning, undefined).pipe(Effect.ignore);
              } else if (ev.kind === "snapshot") {
                yield* Deferred.succeed(gotSnapshot, undefined).pipe(Effect.ignore);
              } else if (ev.kind === "run.changed") {
                yield* Deferred.succeed(gotRunChanged, undefined).pipe(Effect.ignore);
              }
            }),
          ),
          Effect.forkChild,
        );

        yield* Deferred.await(gotSubscribed);
        assert.equal(records.length, 0);
        assert.equal(events[0]?.kind, "daemon.status");
        if (events[0]?.kind === "daemon.status") {
          assert.equal(events[0].status.state, "stopped");
        }
        assert.equal(events[1]?.kind, "resync");

        // Starting the daemon from another RPC surfaces status + snapshot + structural events to passive subscribers.
        const runs = yield* svc.listRuns({});
        assert.deepEqual(runs.runs, []);
        assert.equal(records.length, 1);

        yield* Deferred.await(gotRunning);
        yield* Deferred.await(gotSnapshot);

        httpFixture.pushGlobalSse(
          `event: node.state.changed\ndata: ${JSON.stringify({
            kind: "event",
            event: {
              v: 1,
              seq: 1,
              runId: "run_passive_1",
              nodeId: "n1",
              attemptNo: 1,
              ts: 1_700_000_000_100,
              type: "node.state.changed",
              payload: { fromState: "PENDING", toState: "RUNNING" },
            },
          })}\n\n`,
        );
        yield* Deferred.await(gotRunChanged);

        assert.equal(
          events.some((ev) => ev.kind === "run.changed" && ev.runId === "run_passive_1"),
          true,
        );
        yield* Fiber.interrupt(subFiber);
      }).pipe(Effect.provide(makeServiceTestLayer({ spawner, cliPath })));
    }),
);

it.effect("passive-only subscribeEvents does not auto-restart a crashed daemon after backoff", () =>
  Effect.gen(function* () {
    const cliPath = yield* writeFakeCliFile;
    const httpFixture = yield* withFakeLoopbackDaemonServer();
    const { spawner, records } = makeFakeSpawner((record) =>
      Effect.gen(function* () {
        const token = yield* Deferred.await(record.tokenDeferred);
        httpFixture.setExpectedToken(token);
        record.pushStdout(
          `${JSON.stringify({
            type: "ready",
            ok: true,
            protocolVersion: "0.4.0",
            baseUrl: `http://127.0.0.1:${httpFixture.port}`,
            port: httpFixture.port,
            pid: 12361,
          })}\n`,
        );
      }),
    );

    yield* Effect.gen(function* () {
      const svc = yield* T3FlowDaemonService.T3FlowDaemonService;
      const gotSnapshot = yield* Deferred.make<void>();
      const gotBackoff = yield* Deferred.make<void>();

      const subFiber = yield* svc.subscribeEvents({}).pipe(
        Stream.runForEach((ev) =>
          Effect.gen(function* () {
            if (ev.kind === "snapshot") {
              yield* Deferred.succeed(gotSnapshot, undefined).pipe(Effect.ignore);
            } else if (ev.kind === "daemon.status" && ev.status.state === "backoff") {
              yield* Deferred.succeed(gotBackoff, undefined).pipe(Effect.ignore);
            }
          }),
        ),
        Effect.forkChild,
      );

      yield* svc.listRuns({});
      assert.equal(records.length, 1);
      yield* Deferred.await(gotSnapshot);

      records[0]!.finishExit(1);
      httpFixture.closeGlobalSse();

      yield* Deferred.await(gotBackoff);
      yield* TestClock.adjust("5 seconds");
      assert.equal(records.length, 1);

      yield* Fiber.interrupt(subFiber);
    }).pipe(Effect.provide(makeServiceTestLayer({ spawner, cliPath })));
  }),
);

it.effect(
  "global SSE server-side filter drops token-level events and forwards structural events",
  () =>
    Effect.gen(function* () {
      const cliPath = yield* writeFakeCliFile;
      const httpFixture = yield* withFakeLoopbackDaemonServer();
      const { spawner } = makeFakeSpawner((record) =>
        Effect.gen(function* () {
          const token = yield* Deferred.await(record.tokenDeferred);
          httpFixture.setExpectedToken(token);
          record.pushStdout(
            `${JSON.stringify({
              type: "ready",
              ok: true,
              protocolVersion: "0.4.0",
              baseUrl: `http://127.0.0.1:${httpFixture.port}`,
              port: httpFixture.port,
              pid: 12362,
            })}\n`,
          );
        }),
      );

      yield* Effect.gen(function* () {
        const svc = yield* T3FlowDaemonService.T3FlowDaemonService;
        const gotSnapshot = yield* Deferred.make<void>();
        const gotTwoRunChanges = yield* Deferred.make<void>();
        const runChanges: Array<Extract<T3FlowGlobalStreamEvent, { kind: "run.changed" }>> = [];

        const subFiber = yield* svc.subscribeEvents({ startDaemon: true }).pipe(
          Stream.runForEach((ev) =>
            Effect.gen(function* () {
              if (ev.kind === "snapshot") {
                yield* Deferred.succeed(gotSnapshot, undefined).pipe(Effect.ignore);
              } else if (ev.kind === "run.changed") {
                runChanges.push(ev);
                if (runChanges.length === 2) {
                  yield* Deferred.succeed(gotTwoRunChanges, undefined).pipe(Effect.ignore);
                }
              }
            }),
          ),
          Effect.forkChild,
        );

        yield* Deferred.await(gotSnapshot);

        const sseFrame = (seq: number, type: string) =>
          `event: ${type}\ndata: ${JSON.stringify({
            kind: "event",
            event: {
              v: 1,
              seq,
              runId: "run_filter_1",
              nodeId: "node_1",
              attemptNo: 1,
              ts: 1_700_000_000_000 + seq,
              type,
              payload: {},
            },
          })}\n\n`;

        httpFixture.pushGlobalSse(
          sseFrame(10, "agent.message.delta") +
            sseFrame(11, "agent.tool.call") +
            sseFrame(12, "node.state.changed") +
            sseFrame(13, "provider.usage.reported") +
            sseFrame(14, "human.approval.requested"),
        );

        yield* Deferred.await(gotTwoRunChanges);
        assert.deepEqual(
          runChanges.map((ev) => ev.eventType),
          ["node.state.changed", "human.approval.requested"],
        );

        yield* Fiber.interrupt(subFiber);
      }).pipe(Effect.provide(makeServiceTestLayer({ spawner, cliPath })));
    }),
);

it.effect(
  "getAttention stays passive unless startDaemon: true (Stopped and expired Backoff) and strips startDaemon from HTTP query",
  () =>
    Effect.gen(function* () {
      const cliPath = yield* writeFakeCliFile;

      // 1. Stopped -> passive getAttention({}) fails with unavailable and does not spawn;
      //    active getAttention({ startDaemon: true }) spawns, succeeds, and omits startDaemon from query.
      {
        const httpFixture = yield* withFakeLoopbackDaemonServer();
        const { spawner, records } = makeFakeSpawner((record) =>
          Effect.gen(function* () {
            const token = yield* Deferred.await(record.tokenDeferred);
            httpFixture.setExpectedToken(token);
            record.pushStdout(
              `${JSON.stringify({
                type: "ready",
                ok: true,
                protocolVersion: "0.4.0",
                baseUrl: `http://127.0.0.1:${httpFixture.port}`,
                port: httpFixture.port,
                pid: 12370,
              })}\n`,
            );
          }),
        );

        yield* Effect.gen(function* () {
          const svc = yield* T3FlowDaemonService.T3FlowDaemonService;

          const passiveErr = yield* svc.getAttention({}).pipe(Effect.flip);
          assert.equal(passiveErr.code, "unavailable");
          assert.equal(records.length, 0);

          const activeRes = yield* svc.getAttention({
            startDaemon: true,
            repoPath: "/repo",
            limit: 25,
          });
          assert.deepEqual(activeRes.items, []);
          assert.equal(records.length, 1);

          const attentionReq = httpFixture.requests.find((r) =>
            r.url?.startsWith("/api/attention"),
          );
          assert.equal(attentionReq?.url, "/api/attention?repoPath=%2Frepo&limit=25");
        }).pipe(Effect.provide(makeServiceTestLayer({ spawner, cliPath })));
      }

      // 2. Expired Backoff -> passive getAttention({}) fails with unavailable without spawning;
      //    active getAttention({ startDaemon: true }) recovers from expired Backoff and succeeds.
      {
        const httpFixture = yield* withFakeLoopbackDaemonServer();
        const { spawner, records } = makeFakeSpawner((record, attempt) =>
          Effect.gen(function* () {
            const token = yield* Deferred.await(record.tokenDeferred);
            if (attempt === 1) {
              record.finishExit(1);
              return;
            }
            httpFixture.setExpectedToken(token);
            record.pushStdout(
              `${JSON.stringify({
                type: "ready",
                ok: true,
                protocolVersion: "0.4.0",
                baseUrl: `http://127.0.0.1:${httpFixture.port}`,
                port: httpFixture.port,
                pid: 12371,
              })}\n`,
            );
          }),
        );

        yield* Effect.gen(function* () {
          const svc = yield* T3FlowDaemonService.T3FlowDaemonService;

          const initialErr = yield* svc.listRuns({}).pipe(Effect.flip);
          assert.equal(initialErr.code, "unavailable");
          assert.equal(records.length, 1);

          const backoffStatus = yield* svc.status;
          assert.equal(backoffStatus.state, "backoff");

          // Expire the 1s crash backoff window completely.
          yield* TestClock.adjust("2 seconds");

          const passiveInExpiredBackoff = yield* svc.getAttention({}).pipe(Effect.flip);
          assert.equal(passiveInExpiredBackoff.code, "unavailable");
          assert.equal(records.length, 1);

          const activeAfterBackoff = yield* svc.getAttention({ startDaemon: true });
          assert.deepEqual(activeAfterBackoff.items, []);
          assert.equal(records.length, 2);
        }).pipe(Effect.provide(makeServiceTestLayer({ spawner, cliPath })));
      }
    }),
);
