// oxlint-disable effecttsgo/node-builtin-import -- Loopback-only HTTP/SSE transport uses a dedicated non-proxy agent so the Bearer token never leaves 127.0.0.1 even under NODE_USE_ENV_PROXY.
import * as NodeHttp from "node:http";

import {
  T3FlowArtifactResult,
  T3FlowAttentionResult,
  type T3FlowCancelNodeInput,
  T3FlowCancelNodeResult,
  type T3FlowCancelRunInput,
  T3FlowCancelRunResult,
  type T3FlowClearCooldownsInput,
  T3FlowClearCooldownsResult,
  T3FlowCooldownListResult,
  T3FlowError,
  type T3FlowErrorCode,
  type T3FlowGetArtifactInput,
  type T3FlowGetAttentionInput,
  type T3FlowGetNodeDiffInput,
  type T3FlowGetNodeInput,
  type T3FlowGetRunInput,
  type T3FlowGetSelectorCompareInput,
  type T3FlowListCooldownsInput,
  type T3FlowListRunsInput,
  T3FlowListRunsResult,
  type T3FlowListWorkflowsInput,
  T3FlowNodeDetailResult,
  T3FlowNodeDiffResult,
  type T3FlowPauseRunInput,
  type T3FlowReopenNodeInput,
  T3FlowReopenNodeResult,
  type T3FlowResolveApprovalInput,
  T3FlowResolveApprovalResult,
  type T3FlowResumeRunInput,
  T3FlowResumeRunResult,
  T3FlowRunDetailResult,
  T3FlowRunMutationResult,
  T3FlowSelectorCompareResult,
  type T3FlowStartRunInput,
  T3FlowStartRunResult,
  type T3FlowUnpauseRunInput,
  T3FlowWorkflowListResult,
} from "@t3tools/contracts/t3Flow";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

const MAX_WS_ARTIFACT_BYTES = 256 * 1024;
const MAX_SELECTOR_VARIANTS = 12;
const MAX_SELECTOR_TOTAL_DIFF_BYTES = 256 * 1024;
const MAX_UNARY_RESPONSE_BYTES = 10 * 1024 * 1024;
const MAX_SSE_FRAME_BYTES = 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 16 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_MUTATION_TIMEOUT_MS = 60_000;

// NODE_USE_ENV_PROXY would route the Bearer token through HTTP_PROXY for any agent built without an
// explicit `proxyEnv` (Node docs); `proxyEnv: {}` opts out so the loopback daemon is never proxied.
// keepAlive stays off so per-request and long-lived SSE sockets close with their request.
const daemonLoopbackAgent = new NodeHttp.Agent({ keepAlive: false, proxyEnv: {} });

export interface DaemonEndpoint {
  readonly port: number;
  readonly token: Redacted.Redacted<string>;
}

export interface SseFrame {
  readonly eventType: string;
  readonly id: string | null;
  readonly data: string;
}

const encodeUnknownJson = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const DaemonHealthPayload = Schema.Struct({
  ok: Schema.Literal(true),
  protocolVersion: Schema.String,
  mode: Schema.Literals(["read_only", "standalone", "embedded", "daemon"]),
  readOnly: Schema.Boolean,
  activeRunIds: Schema.Array(Schema.String),
  queuedRunIds: Schema.Array(Schema.String),
  capabilities: Schema.Struct({
    canStartRuns: Schema.Boolean,
    canMutate: Schema.Boolean,
    canLiveApprove: Schema.Boolean,
  }),
});

const decodeHealthPayload = Schema.decodeEffect(Schema.fromJsonString(DaemonHealthPayload));
const decodeWorkflowListResult = Schema.decodeEffect(
  Schema.fromJsonString(T3FlowWorkflowListResult),
);
const decodeListRunsResult = Schema.decodeEffect(Schema.fromJsonString(T3FlowListRunsResult));
const decodeRunDetailResult = Schema.decodeEffect(Schema.fromJsonString(T3FlowRunDetailResult));
const decodeNodeDetailResult = Schema.decodeEffect(Schema.fromJsonString(T3FlowNodeDetailResult));
const decodeNodeDiffResult = Schema.decodeEffect(Schema.fromJsonString(T3FlowNodeDiffResult));
const decodeSelectorCompareResult = Schema.decodeEffect(
  Schema.fromJsonString(T3FlowSelectorCompareResult),
);
const decodeArtifactResult = Schema.decodeEffect(Schema.fromJsonString(T3FlowArtifactResult));
const decodeAttentionResult = Schema.decodeEffect(Schema.fromJsonString(T3FlowAttentionResult));
const decodeCooldownListResult = Schema.decodeEffect(
  Schema.fromJsonString(T3FlowCooldownListResult),
);
const decodeStartRunResult = Schema.decodeEffect(Schema.fromJsonString(T3FlowStartRunResult));
const decodeResumeRunResult = Schema.decodeEffect(Schema.fromJsonString(T3FlowResumeRunResult));
const decodeRunMutationResult = Schema.decodeEffect(Schema.fromJsonString(T3FlowRunMutationResult));
const decodeCancelRunResult = Schema.decodeEffect(Schema.fromJsonString(T3FlowCancelRunResult));
const decodeCancelNodeResult = Schema.decodeEffect(Schema.fromJsonString(T3FlowCancelNodeResult));
const decodeReopenNodeResult = Schema.decodeEffect(Schema.fromJsonString(T3FlowReopenNodeResult));
const decodeResolveApprovalResult = Schema.decodeEffect(
  Schema.fromJsonString(T3FlowResolveApprovalResult),
);
const decodeClearCooldownsResult = Schema.decodeEffect(
  Schema.fromJsonString(T3FlowClearCooldownsResult),
);

function validateLoopbackPort(port: number): number {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new T3FlowError({ code: "unavailable" });
  }
  return port;
}

function extractDaemonCode(rawBody: string): string | undefined {
  if (rawBody.length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(rawBody);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const code = Reflect.get(parsed, "error");
      if (typeof code === "string" && code.length > 0) {
        return code.slice(0, 64);
      }
    }
  } catch {
    // Non-JSON error bodies still map cleanly by HTTP status code.
  }
  return undefined;
}

function mapHttpStatusToErrorCode(
  statusCode: number,
  daemonCode: string | undefined,
): T3FlowErrorCode {
  switch (statusCode) {
    case 400:
      return "bad_request";
    case 404:
      return "not_found";
    case 409:
      return "conflict";
    case 413:
      return "diff_too_large";
    case 429:
      return "too_many_active_runs";
    case 503:
      return daemonCode === "too_many_streams" ? "too_many_streams" : "unavailable";
    default:
      return "daemon_error";
  }
}

function truncateUtf8(
  text: string,
  maxBytes: number,
): { readonly text: string; readonly truncated: boolean } {
  if (maxBytes <= 0) {
    return { text: "", truncated: text.length > 0 };
  }
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return { text, truncated: false };
  }
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    let mid = Math.ceil((lo + hi) / 2);
    // Avoid splitting a UTF-16 surrogate pair at the slice boundary.
    if (mid > lo && mid < text.length) {
      const code = text.charCodeAt(mid - 1);
      if (code >= 0xd800 && code <= 0xdbff) {
        mid -= 1;
      }
    }
    if (mid <= lo) {
      break;
    }
    if (Buffer.byteLength(text.slice(0, mid), "utf8") <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return { text: text.slice(0, lo), truncated: true };
}

const requestJson = Effect.fn("T3FlowClient.request")(function* <A, R = never>(
  target: DaemonEndpoint,
  options: {
    readonly method: "GET" | "POST";
    readonly path: string;
    readonly body?: unknown;
    readonly decode: (rawText: string) => Effect.Effect<A, Schema.SchemaError, R>;
    readonly timeoutMs?: number;
  },
): Effect.fn.Return<A, T3FlowError, R> {
  const port = yield* Effect.try({
    try: () => validateLoopbackPort(target.port),
    catch: (cause) => new T3FlowError({ code: "unavailable", cause }),
  });
  const bodyBuffer =
    options.method === "POST"
      ? Buffer.from(
          yield* encodeUnknownJson(options.body ?? {}).pipe(
            Effect.mapError((cause) => new T3FlowError({ code: "bad_request", cause })),
          ),
          "utf8",
        )
      : undefined;
  const timeoutMs =
    options.timeoutMs ??
    (options.method === "POST" ? DEFAULT_MUTATION_TIMEOUT_MS : DEFAULT_REQUEST_TIMEOUT_MS);

  const { statusCode, rawText } = yield* Effect.callback<
    { readonly statusCode: number; readonly rawText: string },
    T3FlowError
  >((resume) => {
    let settled = false;
    let timedOut = false;
    const fail = (error: T3FlowError): void => {
      if (settled) return;
      settled = true;
      resume(Effect.fail(error));
    };
    const failTransportError = (cause: unknown): void => {
      if (timedOut && options.method === "POST") {
        fail(new T3FlowError({ code: "daemon_error", daemonCode: "request_timeout", cause }));
        return;
      }
      fail(new T3FlowError({ code: "unavailable", cause }));
    };

    const headers: Record<string, string> = {
      host: `127.0.0.1:${port}`,
      authorization: `Bearer ${Redacted.value(target.token)}`,
      accept: "application/json",
    };
    if (bodyBuffer !== undefined) {
      headers["content-type"] = "application/json";
      headers["content-encoding"] = "identity";
      headers["content-length"] = String(bodyBuffer.byteLength);
    }

    const req = NodeHttp.request(
      {
        agent: daemonLoopbackAgent,
        host: "127.0.0.1",
        port,
        path: options.path,
        method: options.method,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        const status = res.statusCode ?? 500;
        const cap = status >= 200 && status < 300 ? MAX_UNARY_RESPONSE_BYTES : MAX_ERROR_BODY_BYTES;

        res.on("data", (chunk: Buffer) => {
          if (settled) return;
          totalBytes += chunk.byteLength;
          if (totalBytes > cap) {
            res.destroy();
            req.destroy();
            fail(
              new T3FlowError({
                code: status >= 200 && status < 300 ? "diff_too_large" : "daemon_error",
                statusCode: status,
              }),
            );
            return;
          }
          chunks.push(chunk);
        });

        res.on("end", () => {
          if (settled) return;
          settled = true;
          resume(
            Effect.succeed({
              statusCode: status,
              rawText: Buffer.concat(chunks).toString("utf8"),
            }),
          );
        });

        res.on("error", (cause) => {
          failTransportError(cause);
        });
      },
    );

    req.setTimeout(timeoutMs, () => {
      timedOut = true;
      req.destroy(new Error(`t3-flow HTTP request timed out after ${timeoutMs}ms`));
    });
    req.on("error", (cause) => {
      failTransportError(cause);
    });
    if (bodyBuffer !== undefined) {
      req.write(bodyBuffer);
    }
    req.end();

    return Effect.sync(() => {
      settled = true;
      req.destroy();
    });
  });

  if (statusCode < 200 || statusCode >= 300) {
    const daemonCode = extractDaemonCode(rawText);
    return yield* new T3FlowError({
      code: mapHttpStatusToErrorCode(statusCode, daemonCode),
      statusCode,
      ...(daemonCode === undefined ? {} : { daemonCode }),
    });
  }

  return yield* options
    .decode(rawText)
    .pipe(Effect.mapError((cause) => new T3FlowError({ code: "daemon_error", statusCode, cause })));
});

export const openSseStream = Effect.fn("T3FlowClient.openSseStream")(function* (
  target: DaemonEndpoint,
  path: string,
): Effect.fn.Return<Stream.Stream<SseFrame, T3FlowError>, T3FlowError, Scope.Scope> {
  const port = yield* Effect.try({
    try: () => validateLoopbackPort(target.port),
    catch: (cause) => new T3FlowError({ code: "unavailable", cause }),
  });

  const connection = yield* Effect.acquireRelease(
    Effect.callback<
      { readonly req: NodeHttp.ClientRequest; readonly res: NodeHttp.IncomingMessage },
      T3FlowError
    >((resume) => {
      let settled = false;
      const req = NodeHttp.request(
        {
          agent: daemonLoopbackAgent,
          host: "127.0.0.1",
          port,
          path,
          method: "GET",
          headers: {
            host: `127.0.0.1:${port}`,
            authorization: `Bearer ${Redacted.value(target.token)}`,
            accept: "text/event-stream",
            "cache-control": "no-store",
          },
        },
        (res) => {
          const status = res.statusCode ?? 500;
          if (status !== 200) {
            const chunks: Buffer[] = [];
            let bytes = 0;
            res.on("data", (chunk: Buffer) => {
              if (bytes < MAX_ERROR_BODY_BYTES) {
                bytes += chunk.byteLength;
                chunks.push(chunk);
              }
            });
            res.on("end", () => {
              req.setTimeout(0);
              if (settled) return;
              settled = true;
              const rawText = Buffer.concat(chunks).toString("utf8");
              const daemonCode = extractDaemonCode(rawText);
              resume(
                Effect.fail(
                  new T3FlowError({
                    code: mapHttpStatusToErrorCode(status, daemonCode),
                    statusCode: status,
                    ...(daemonCode === undefined ? {} : { daemonCode }),
                  }),
                ),
              );
            });
            res.on("error", (cause) => {
              req.setTimeout(0);
              if (settled) return;
              settled = true;
              resume(Effect.fail(new T3FlowError({ code: "unavailable", cause })));
            });
            return;
          }
          req.setTimeout(0);
          // Pause until Stream.callback attaches data listeners so initial frames are never lost.
          res.pause();
          if (!settled) {
            settled = true;
            resume(Effect.succeed({ req, res }));
          }
        },
      );

      req.setTimeout(DEFAULT_REQUEST_TIMEOUT_MS, () => {
        req.destroy(
          new Error(`t3-flow SSE request timed out after ${DEFAULT_REQUEST_TIMEOUT_MS}ms`),
        );
      });
      req.on("error", (cause) => {
        if (settled) return;
        settled = true;
        resume(Effect.fail(new T3FlowError({ code: "unavailable", cause })));
      });
      req.end();

      return Effect.sync(() => {
        settled = true;
        req.destroy();
      });
    }),
    ({ req, res }) =>
      Effect.sync(() => {
        res.destroy();
        req.destroy();
      }),
  );

  return Stream.callback<SseFrame, T3FlowError>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const decoder = new TextDecoder("utf-8");
        let lineBuf = "";
        let eventType = "message";
        let eventId: string | null = null;
        let dataLines: string[] = [];
        let frameBytes = 0;
        let closed = false;

        const onChunk = (chunk: Buffer): void => {
          if (closed) return;
          const text = decoder.decode(chunk, { stream: true });
          lineBuf += text;
          frameBytes += Buffer.byteLength(text, "utf8");
          if (frameBytes > MAX_SSE_FRAME_BYTES) {
            closed = true;
            connection.res.destroy();
            Queue.failCauseUnsafe(queue, Cause.fail(new T3FlowError({ code: "daemon_error" })));
            return;
          }

          let nlIdx = lineBuf.indexOf("\n");
          while (nlIdx !== -1) {
            const rawLine = lineBuf.slice(0, nlIdx);
            lineBuf = lineBuf.slice(nlIdx + 1);
            const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;

            if (line.length === 0) {
              if (dataLines.length > 0) {
                Queue.offerUnsafe(queue, {
                  eventType,
                  id: eventId,
                  data: dataLines.join("\n"),
                });
              }
              eventType = "message";
              eventId = null;
              dataLines = [];
              frameBytes = Buffer.byteLength(lineBuf, "utf8");
            } else if (!line.startsWith(":")) {
              const colon = line.indexOf(":");
              const field = colon === -1 ? line : line.slice(0, colon);
              let value = colon === -1 ? "" : line.slice(colon + 1);
              if (value.startsWith(" ")) value = value.slice(1);
              if (field === "event") eventType = value;
              else if (field === "id") eventId = value;
              else if (field === "data") dataLines.push(value);
            }
            nlIdx = lineBuf.indexOf("\n");
          }
        };

        const handleData = (chunk: Buffer) => {
          onChunk(chunk);
        };
        const handleEnd = () => {
          if (closed) return;
          closed = true;
          Queue.endUnsafe(queue);
        };
        const handleError = (cause: Error) => {
          if (closed) return;
          closed = true;
          Queue.failCauseUnsafe(queue, Cause.fail(new T3FlowError({ code: "unavailable", cause })));
        };

        connection.res.on("data", handleData);
        connection.res.on("end", handleEnd);
        connection.res.on("close", handleEnd);
        connection.res.on("error", handleError);
        connection.res.resume();

        return () => {
          closed = true;
          connection.res.off("data", handleData);
          connection.res.off("end", handleEnd);
          connection.res.off("close", handleEnd);
          connection.res.off("error", handleError);
          connection.res.destroy();
          connection.req.destroy();
        };
      }),
      (cleanup) => Effect.sync(cleanup),
    ),
  );
});

const encodeQuery = (entries: ReadonlyArray<readonly [string, string | undefined]>): string => {
  const params = new URLSearchParams();
  for (const [key, value] of entries) {
    if (value !== undefined) params.set(key, value);
  }
  const qs = params.toString();
  return qs.length > 0 ? `?${qs}` : "";
};

export const fetchHealth = (target: DaemonEndpoint) =>
  requestJson(target, {
    method: "GET",
    path: "/api/health",
    decode: decodeHealthPayload,
  });

export const listWorkflows = (target: DaemonEndpoint, input: T3FlowListWorkflowsInput) =>
  requestJson(target, {
    method: "GET",
    path: `/api/workflows${encodeQuery([
      ["repoPath", input.repoPath],
      ["commit", input.commit],
    ])}`,
    decode: decodeWorkflowListResult,
  });

export const listRuns = (target: DaemonEndpoint, input: T3FlowListRunsInput) =>
  requestJson(target, {
    method: "GET",
    path: `/api/runs${encodeQuery([
      ["repoPath", input.repoPath],
      ["status", input.status],
      ["limit", input.limit === undefined ? undefined : String(input.limit)],
    ])}`,
    decode: decodeListRunsResult,
  });

export const getRun = (target: DaemonEndpoint, input: T3FlowGetRunInput) =>
  requestJson(target, {
    method: "GET",
    path: `/api/runs/${encodeURIComponent(input.runId)}`,
    decode: decodeRunDetailResult,
  });

export const getNode = (target: DaemonEndpoint, input: T3FlowGetNodeInput) =>
  requestJson(target, {
    method: "GET",
    path: `/api/runs/${encodeURIComponent(input.runId)}/nodes/${encodeURIComponent(input.nodeId)}`,
    decode: decodeNodeDetailResult,
  });

export const getNodeDiff = (target: DaemonEndpoint, input: T3FlowGetNodeDiffInput) =>
  requestJson(target, {
    method: "GET",
    path: `/api/runs/${encodeURIComponent(input.runId)}/nodes/${encodeURIComponent(input.nodeId)}/diff`,
    decode: decodeNodeDiffResult,
  });

export const getSelectorCompare = Effect.fn("T3FlowClient.getSelectorCompare")(function* (
  target: DaemonEndpoint,
  input: T3FlowGetSelectorCompareInput,
) {
  const raw = yield* requestJson(target, {
    method: "GET",
    path: `/api/runs/${encodeURIComponent(input.runId)}/nodes/${encodeURIComponent(input.nodeId)}/compare`,
    decode: decodeSelectorCompareResult,
  });
  let remainingDiffBytes = MAX_SELECTOR_TOTAL_DIFF_BYTES;
  const variants = raw.variants.slice(0, MAX_SELECTOR_VARIANTS).map((variant) => {
    const patchBytes = Buffer.byteLength(variant.diff.patch, "utf8");
    if (patchBytes <= remainingDiffBytes) {
      remainingDiffBytes -= patchBytes;
      return variant;
    }
    const sliced = truncateUtf8(variant.diff.patch, remainingDiffBytes);
    remainingDiffBytes = 0;
    return {
      ...variant,
      diff: {
        ...variant.diff,
        patch: sliced.text,
        truncated: variant.diff.truncated || sliced.truncated,
      },
    };
  });
  return { ...raw, variants };
});

export const getArtifact = Effect.fn("T3FlowClient.getArtifact")(function* (
  target: DaemonEndpoint,
  input: T3FlowGetArtifactInput,
) {
  const raw = yield* requestJson(target, {
    method: "GET",
    path: `/api/runs/${encodeURIComponent(input.runId)}/artifacts/${encodeURIComponent(input.artifactId)}`,
    decode: decodeArtifactResult,
  });
  const sliced = truncateUtf8(raw.artifact.contentText, MAX_WS_ARTIFACT_BYTES);
  if (!sliced.truncated) return raw;
  return {
    artifact: {
      ...raw.artifact,
      contentText: sliced.text,
      truncated: true,
    },
  };
});

export const getAttention = (target: DaemonEndpoint, input: T3FlowGetAttentionInput) =>
  requestJson(target, {
    method: "GET",
    path: `/api/attention${encodeQuery([
      ["repoPath", input.repoPath],
      ["limit", input.limit === undefined ? undefined : String(input.limit)],
    ])}`,
    decode: decodeAttentionResult,
  });

export const listCooldowns = (target: DaemonEndpoint, input: T3FlowListCooldownsInput) =>
  requestJson(target, {
    method: "GET",
    path: `/api/cooldowns${encodeQuery([
      ["providerId", input.providerId],
      ["profileId", input.profileId],
      ["modelId", input.modelId],
      [
        "includeExpired",
        input.includeExpired === undefined ? undefined : String(input.includeExpired),
      ],
    ])}`,
    decode: decodeCooldownListResult,
  });

export const startRun = (target: DaemonEndpoint, input: T3FlowStartRunInput) =>
  requestJson(target, {
    method: "POST",
    path: "/api/runs",
    body: input,
    decode: decodeStartRunResult,
  });

export const resumeRun = (target: DaemonEndpoint, { runId, ...body }: T3FlowResumeRunInput) =>
  requestJson(target, {
    method: "POST",
    path: `/api/runs/${encodeURIComponent(runId)}/resume`,
    body,
    decode: decodeResumeRunResult,
  });

export const pauseRun = (target: DaemonEndpoint, { runId, ...body }: T3FlowPauseRunInput) =>
  requestJson(target, {
    method: "POST",
    path: `/api/runs/${encodeURIComponent(runId)}/pause`,
    body,
    decode: decodeRunMutationResult,
  });

export const unpauseRun = (target: DaemonEndpoint, { runId, ...body }: T3FlowUnpauseRunInput) =>
  requestJson(target, {
    method: "POST",
    path: `/api/runs/${encodeURIComponent(runId)}/unpause`,
    body,
    decode: decodeRunMutationResult,
  });

export const cancelRun = (target: DaemonEndpoint, { runId, ...body }: T3FlowCancelRunInput) =>
  requestJson(target, {
    method: "POST",
    path: `/api/runs/${encodeURIComponent(runId)}/cancel`,
    body,
    decode: decodeCancelRunResult,
  });

export const cancelNode = (
  target: DaemonEndpoint,
  { runId, nodeId, ...body }: T3FlowCancelNodeInput,
) =>
  requestJson(target, {
    method: "POST",
    path: `/api/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/cancel`,
    body,
    decode: decodeCancelNodeResult,
  });

export const reopenNode = (
  target: DaemonEndpoint,
  { runId, nodeId, ...body }: T3FlowReopenNodeInput,
) =>
  requestJson(target, {
    method: "POST",
    path: `/api/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/reopen`,
    body,
    decode: decodeReopenNodeResult,
  });

export const resolveApproval = (
  target: DaemonEndpoint,
  {
    runId,
    approvalId,
    optionId,
    note,
    allowEarlySelect,
    acknowledgeUnstagedConflicts,
  }: T3FlowResolveApprovalInput,
  options?: { readonly actor?: string | undefined },
) => {
  const actor = options?.actor?.trim();
  return requestJson(target, {
    method: "POST",
    path: `/api/runs/${encodeURIComponent(runId)}/approvals/${encodeURIComponent(approvalId)}/resolve`,
    body: {
      optionId,
      ...(note === undefined ? {} : { note }),
      ...(actor !== undefined && actor.length > 0 ? { actor: actor.slice(0, 128) } : {}),
      ...(allowEarlySelect === undefined ? {} : { allowEarlySelect }),
      ...(acknowledgeUnstagedConflicts === undefined ? {} : { acknowledgeUnstagedConflicts }),
    },
    decode: decodeResolveApprovalResult,
  });
};

export const clearCooldowns = (target: DaemonEndpoint, input: T3FlowClearCooldownsInput) =>
  requestJson(target, {
    method: "POST",
    path: "/api/cooldowns/clear",
    body: input,
    decode: decodeClearCooldownsResult,
  });
