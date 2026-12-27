// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- runs the compiled native bridge against a real node:http server.
// Runs the compiled native/acp-mcp-bridge binary against a real node:http server and checks it
// behaves like AcpMcpStdioBridge.ts (see AcpMcpStdioBridge.test.ts for the JS side of each case).
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeURL from "node:url";

import { afterEach, describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

const CRATE_DIRECTORY = NodeURL.fileURLToPath(
  new URL("../../../../native/acp-mcp-bridge/", import.meta.url),
);
// The native binary is built for, and spawned on, the machine running this file.
// oxlint-disable-next-line t3code/no-global-process-runtime -- real child process, real host
const BINARY_NAME = NodeOS.platform() === "win32" ? "t3-acp-mcp-bridge.exe" : "t3-acp-mcp-bridge";
// oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- module-level, outside any test
const HOST_ENVIRONMENT = Effect.runSync(HostProcess.Environment);
const AUTHORIZATION = "Bearer bridge-test";
const SESSION_ID = "session-42";

function resolveBinary(): string | undefined {
  const override = HOST_ENVIRONMENT.T3_ACP_MCP_BRIDGE_BINARY;
  if (override !== undefined && NodeFS.existsSync(override)) return override;
  const built = NodePath.join(CRATE_DIRECTORY, "target", "release", BINARY_NAME);
  const cargo = NodeChildProcess.spawnSync(
    "cargo",
    [
      "build",
      "--locked",
      "--release",
      "--manifest-path",
      NodePath.join(CRATE_DIRECTORY, "Cargo.toml"),
    ],
    { encoding: "utf8" },
  );
  if (cargo.error === undefined) {
    if (cargo.status !== 0) {
      throw new Error(`cargo build of native/acp-mcp-bridge failed:\n${cargo.stderr}`);
    }
    return built;
  }
  // No Rust toolchain: use a binary that was built earlier, otherwise skip.
  return NodeFS.existsSync(built) ? built : undefined;
}

// Built at collection time: a cold release build can outlast the per-hook timeout.
const binary = resolveBinary();

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface RecordedRequest {
  readonly method: string;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly body: string;
}

interface TestServer {
  readonly port: number;
  readonly endpoint: string;
  readonly requests: Array<RecordedRequest>;
  readonly waitForRequest: (
    predicate: (request: RecordedRequest) => boolean,
  ) => Promise<RecordedRequest>;
}

async function startServer(
  handler: (request: RecordedRequest, response: NodeHttp.ServerResponse, body: unknown) => void,
  host = "127.0.0.1",
): Promise<TestServer> {
  const requests: Array<RecordedRequest> = [];
  const waiters: Array<{
    readonly predicate: (request: RecordedRequest) => boolean;
    readonly resolve: (request: RecordedRequest) => void;
  }> = [];
  const server = NodeHttp.createServer((request, response) => {
    const chunks: Array<Buffer> = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const recorded: RecordedRequest = {
        method: request.method ?? "",
        headers: request.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      requests.push(recorded);
      for (const waiter of waiters.splice(0)) {
        if (waiter.predicate(recorded)) waiter.resolve(recorded);
        else waiters.push(waiter);
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(recorded.body);
      } catch {
        parsed = undefined;
      }
      handler(recorded, response, parsed);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, resolve);
  });
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no server address");
  const hostname = host.includes(":") ? `[${host}]` : host;
  return {
    port: address.port,
    endpoint: `http://${hostname}:${address.port}/mcp`,
    requests,
    waitForRequest: (predicate) => {
      const existing = requests.find(predicate);
      if (existing !== undefined) return Promise.resolve(existing);
      return new Promise((resolve) => waiters.push({ predicate, resolve }));
    },
  };
}

function respondJson(
  response: NodeHttp.ServerResponse,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  response.writeHead(200, { "content-type": "application/json", ...headers });
  response.end(text);
}

function respondAccepted(response: NodeHttp.ServerResponse): void {
  response.writeHead(202);
  response.end();
}

function openEventStream(response: NodeHttp.ServerResponse): void {
  response.writeHead(200, { "content-type": "text/event-stream" });
}

function sseEvent(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

interface Process {
  readonly lines: Array<string>;
  readonly stderr: () => string;
  readonly write: (data: string | Uint8Array) => Promise<void>;
  readonly end: (data?: string) => void;
  readonly waitForLines: (count: number) => Promise<ReadonlyArray<string>>;
  readonly exited: Promise<{ readonly code: number | null; readonly stdout: string }>;
}

function startProcess(args: ReadonlyArray<string>, environment: Record<string, string>): Process {
  if (binary === undefined) throw new Error("native bridge binary is unavailable");
  const base: NodeJS.ProcessEnv = { ...HOST_ENVIRONMENT };
  for (const name of Object.keys(base)) {
    if (name.startsWith("T3_ACP_MCP_")) delete base[name];
  }
  const child = NodeChildProcess.spawn(binary, [...args], {
    env: { ...base, ...environment },
    stdio: ["pipe", "pipe", "pipe"],
  });
  cleanups.push(() => void child.kill());
  const lines: Array<string> = [];
  const waiters: Array<{ readonly count: number; readonly resolve: () => void }> = [];
  let stdout = "";
  let stderr = "";
  let partial = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
    partial += chunk;
    let newline = partial.indexOf("\n");
    while (newline !== -1) {
      lines.push(partial.slice(0, newline));
      partial = partial.slice(newline + 1);
      newline = partial.indexOf("\n");
    }
    for (const waiter of waiters.splice(0)) {
      if (lines.length >= waiter.count) waiter.resolve();
      else waiters.push(waiter);
    }
  });
  // Writing after the child exits (e.g. a usage error) raises EPIPE; the exit code tells the story.
  child.stdin.on("error", () => undefined);
  const exited = new Promise<{ code: number | null; stdout: string }>((resolve) => {
    child.on("close", (code) => resolve({ code, stdout }));
  });
  return {
    lines,
    stderr: () => stderr,
    write: (data) => new Promise((resolve) => child.stdin.write(data, () => resolve())),
    end: (data) => void child.stdin.end(data),
    waitForLines: async (count) => {
      if (lines.length < count) {
        await new Promise<void>((resolve) => waiters.push({ count, resolve }));
      }
      return lines.slice();
    },
    exited,
  };
}

function startBridge(server: TestServer, extraEnvironment: Record<string, string> = {}): Process {
  return startProcess(["acp-mcp-bridge"], {
    T3_ACP_MCP_ENDPOINT: server.endpoint,
    T3_ACP_MCP_AUTHORIZATION: AUTHORIZATION,
    ...extraEnvironment,
  });
}

function startCall(server: TestServer, args: ReadonlyArray<string>): Process {
  return startProcess(["acp-mcp-call", ...args], {
    T3_ACP_MCP_ENDPOINT: server.endpoint,
    T3_ACP_MCP_AUTHORIZATION: AUTHORIZATION,
  });
}

const line = (message: unknown): string => `${JSON.stringify(message)}\n`;
const parseLines = (lines: ReadonlyArray<string>) =>
  lines.map((entry) => JSON.parse(entry) as Record<string, unknown>);

const bridgeIt = (name: string, test: (context: { skip: () => never }) => Promise<void>) =>
  it(name, async (context) => {
    if (binary === undefined) return context.skip();
    await test(context);
  });

describe("native acp-mcp-bridge parity with AcpMcpStdioBridge.ts", () => {
  bridgeIt("reports its version", async () => {
    const version = startProcess(["--version"], {});
    const result = await version.exited;
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("t3-acp-mcp-bridge 0.1.0\n");
    const usage = startProcess(["definitely-not-a-command"], {});
    expect((await usage.exited).code).toBe(2);
  });

  bridgeIt("replays the session id and protocol version and sends a clean header set", async () => {
    const server = await startServer((_request, response, body) => {
      const message = body as { id?: number };
      respondJson(
        response,
        {
          jsonrpc: "2.0",
          id: message.id ?? null,
          result: message.id === 1 ? { protocolVersion: "2025-06-18" } : { ok: true },
        },
        { "mcp-session-id": SESSION_ID },
      );
    });
    const bridge = startBridge(server);
    await bridge.write(line({ jsonrpc: "2.0", id: 1, method: "initialize" }));
    await bridge.write(line({ jsonrpc: "2.0", id: 2, method: "tools/list" }));
    bridge.end();
    await bridge.exited;

    const outputs = parseLines(bridge.lines);
    expect(outputs).toHaveLength(2);
    expect(outputs[0]).toMatchObject({ id: 1 });
    expect(outputs[1]).toMatchObject({ id: 2, result: { ok: true } });
    const [initialize, list] = server.requests;
    expect(initialize?.headers.authorization).toBe(AUTHORIZATION);
    expect(initialize?.headers["mcp-session-id"]).toBeUndefined();
    expect(list?.headers["mcp-session-id"]).toBe(SESSION_ID);
    expect(list?.headers["mcp-protocol-version"]).toBe("2025-06-18");
    expect(list?.headers.host).toBe(`127.0.0.1:${server.port}`);
    expect(list?.headers.origin).toBeUndefined();
    expect(list?.headers.accept).toBe("application/json, text/event-stream");
    expect(list?.headers["accept-encoding"]).toBe("identity");
    expect(list?.headers["content-type"]).toBe("application/json");
    expect(list?.headers.connection).toBe("close");
    expect(list?.headers["t3-tool-exposure"]).toBeUndefined();
    expect(bridge.stderr()).not.toContain(AUTHORIZATION);
  });

  bridgeIt("addresses an IPv6 loopback endpoint with a bracketed Host header", async (context) => {
    let server: TestServer;
    try {
      server = await startServer((_request, response) => {
        respondJson(response, { jsonrpc: "2.0", id: 1, result: {} });
      }, "::1");
    } catch {
      return context.skip();
    }
    const bridge = startBridge(server);
    bridge.end(line({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
    await bridge.exited;
    expect(parseLines(bridge.lines)).toEqual([{ jsonrpc: "2.0", id: 1, result: {} }]);
    expect(server.requests[0]?.headers.host).toBe(`[::1]:${server.port}`);
  });

  bridgeIt(
    "acknowledges notifications silently and synthesizes errors for failed requests",
    async () => {
      const server = await startServer((_request, response, body) => {
        if ((body as { method?: string }).method === "notifications/initialized") {
          respondAccepted(response);
          return;
        }
        response.writeHead(500, { "content-type": "text/plain" });
        response.end("upstream broke");
      });
      const bridge = startBridge(server);
      bridge.write(line({ jsonrpc: "2.0", method: "notifications/initialized" }));
      bridge.write(line({ jsonrpc: "2.0", id: 3, method: "tools/list" }));
      bridge.write(line({ jsonrpc: "2.0", method: "notifications/progress" }));
      bridge.end();
      await bridge.exited;
      expect(parseLines(bridge.lines)).toEqual([
        {
          jsonrpc: "2.0",
          id: 3,
          error: { code: -32603, message: "T3 Code MCP endpoint responded with HTTP 500." },
        },
      ]);
    },
  );

  bridgeIt("answers a request with its id when the endpoint is unreachable", async () => {
    const server = await startServer((_request, response) => respondAccepted(response));
    const closedPort = server.port;
    await cleanups.pop()?.();
    const bridge = startProcess(["acp-mcp-bridge"], {
      T3_ACP_MCP_ENDPOINT: `http://127.0.0.1:${closedPort}/mcp`,
      T3_ACP_MCP_AUTHORIZATION: AUTHORIZATION,
    });
    bridge.write(line({ jsonrpc: "2.0", id: "abc", method: "tools/list" }));
    bridge.write(line({ jsonrpc: "2.0", id: null, method: "tools/list" }));
    bridge.end();
    await bridge.exited;
    const outputs = parseLines(bridge.lines);
    expect(outputs).toHaveLength(2);
    for (const output of outputs) {
      expect(output).toMatchObject({ jsonrpc: "2.0", error: { code: -32603 } });
      expect((output.error as { message: string }).message).toMatch(
        /^T3 Code MCP bridge request failed: /,
      );
    }
    expect(outputs.map((output) => output.id).sort()).toEqual([null, "abc"].sort());
    expect(bridge.stderr()).not.toContain(AUTHORIZATION);
  });

  bridgeIt("rejects non-http endpoints per request instead of crashing", async () => {
    const bridge = startProcess(["acp-mcp-bridge"], {
      T3_ACP_MCP_ENDPOINT: "https://127.0.0.1:1/mcp",
      T3_ACP_MCP_AUTHORIZATION: AUTHORIZATION,
    });
    bridge.write(line({ jsonrpc: "2.0", id: 5, method: "tools/list" }));
    bridge.end();
    const result = await bridge.exited;
    expect(result.code).toBe(0);
    expect(parseLines(bridge.lines)[0]).toMatchObject({ id: 5, error: { code: -32603 } });
  });

  bridgeIt("rejects header injection through the authorization value", async () => {
    const server = await startServer((_request, response) => respondAccepted(response));
    const bridge = startProcess(["acp-mcp-bridge"], {
      T3_ACP_MCP_ENDPOINT: server.endpoint,
      T3_ACP_MCP_AUTHORIZATION: "Bearer x\r\nX-Injected: 1",
    });
    bridge.write(line({ jsonrpc: "2.0", id: 5, method: "tools/list" }));
    bridge.end();
    await bridge.exited;
    expect(server.requests).toHaveLength(0);
    expect(parseLines(bridge.lines)[0]).toMatchObject({ id: 5, error: { code: -32603 } });
  });

  bridgeIt("emits parse errors, ignores primitives and forwards batch arrays", async () => {
    const batch = '[{"jsonrpc":"2.0","id":9,"method":"tools/list"}]';
    const server = await startServer((_request, response) => {
      respondJson(response, [{ jsonrpc: "2.0", id: 9, result: {} }]);
    });
    const bridge = startBridge(server);
    bridge.write(`{not-json}\n42\n"str"\nnull\ntrue\n   \n${batch}\n`);
    bridge.end();
    await bridge.exited;
    expect(parseLines(bridge.lines)).toEqual([
      { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
      { jsonrpc: "2.0", id: 9, result: {} },
    ]);
    expect(server.requests.map((request) => request.body)).toEqual([batch]);
  });

  bridgeIt(
    "splits lines like Stream.splitLines and keeps U+2028/U+2029 inside messages",
    async () => {
      const messages = [
        JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/list" }),
        JSON.stringify({ jsonrpc: "2.0", id: 12, method: "tools/list" }),
        JSON.stringify({
          jsonrpc: "2.0",
          id: 13,
          method: "tools/call",
          params: { name: "echo", arguments: { text: "a\u2028b\u2029c\u{1f30d}" } },
        }),
        JSON.stringify({ jsonrpc: "2.0", id: 14, method: "tools/list" }),
      ];
      const server = await startServer((_request, response, body) => {
        respondJson(response, { jsonrpc: "2.0", id: (body as { id: number }).id, result: {} });
      });
      const bridge = startBridge(server);
      // A BOM first, a lone CR, then CRLF, then a message split inside the emoji's UTF-8 bytes
      // that ends the stream without a newline.
      const tail = Buffer.from(messages[3]!);
      const emoji = Buffer.from(messages[2]!);
      const split = emoji.indexOf(Buffer.from("\u{1f30d}")) + 2;
      await bridge.write(Buffer.from(`\u{feff}${messages[0]}\r${messages[1]}\r\n`));
      await bridge.write(emoji.subarray(0, split));
      await bridge.write(Buffer.concat([emoji.subarray(split), Buffer.from("\n"), tail]));
      bridge.end();
      await bridge.exited;
      expect(server.requests.map((request) => request.body).sort()).toEqual([...messages].sort());
      expect(
        parseLines(bridge.lines)
          .map((output) => output.id as number)
          .sort(),
      ).toEqual([11, 12, 13, 14]);
    },
  );

  bridgeIt("forwards SSE messages before the HTTP response closes", async () => {
    let open: NodeHttp.ServerResponse | undefined;
    const server = await startServer((_request, response) => {
      open = response;
      openEventStream(response);
      response.write(sseEvent({ jsonrpc: "2.0", method: "notifications/progress", params: {} }));
    });
    const bridge = startBridge(server);
    await bridge.write(line({ jsonrpc: "2.0", id: 7, method: "tools/call" }));
    const first = await bridge.waitForLines(1);
    expect(JSON.parse(first[0]!)).toMatchObject({ method: "notifications/progress" });
    open?.write(sseEvent({ jsonrpc: "2.0", id: 7, result: {} }));
    open?.end();
    bridge.end();
    await bridge.exited;
    expect(bridge.lines).toHaveLength(2);
  });

  bridgeIt("decodes SSE events written with CRLF separators and several data lines", async () => {
    const server = await startServer((_request, response) => {
      openEventStream(response);
      response.write(
        'event: message\r\ndata: {"jsonrpc":"2.0",\r\ndata: "id":7,"result":{}}\r\n\r\n',
      );
      response.end(
        ': keep-alive\n\ndata: [{"jsonrpc":"2.0","method":"a"},{"jsonrpc":"2.0","method":"b"}]\n\n',
      );
    });
    const bridge = startBridge(server);
    bridge.end(line({ jsonrpc: "2.0", id: 7, method: "tools/call" }));
    await bridge.exited;
    expect(parseLines(bridge.lines)).toEqual([
      { jsonrpc: "2.0", id: 7, result: {} },
      { jsonrpc: "2.0", method: "a" },
      { jsonrpc: "2.0", method: "b" },
    ]);
  });

  bridgeIt("forwards client responses while an SSE request is still open", async () => {
    let open: NodeHttp.ServerResponse | undefined;
    const server = await startServer((_request, response, body) => {
      const message = body as { id?: unknown; method?: string };
      if (message.method === "tools/call") {
        open = response;
        openEventStream(response);
        response.write(
          sseEvent({
            jsonrpc: "2.0",
            id: "server-request-1",
            method: "elicitation/create",
            params: {},
          }),
        );
        return;
      }
      expect(message).toMatchObject({ id: "server-request-1", result: { action: "accept" } });
      open?.write(sseEvent({ jsonrpc: "2.0", id: 7, result: {} }));
      open?.end();
      respondAccepted(response);
    });
    const bridge = startBridge(server);
    await bridge.write(line({ jsonrpc: "2.0", id: 7, method: "tools/call" }));
    await bridge.waitForLines(1);
    await bridge.write(
      line({ jsonrpc: "2.0", id: "server-request-1", result: { action: "accept" } }),
    );
    bridge.end();
    await bridge.exited;
    expect(parseLines(bridge.lines).map((output) => output.id)).toEqual(["server-request-1", 7]);
  });

  bridgeIt("forwards cancellation while a tool SSE response is still open", async () => {
    let open: NodeHttp.ServerResponse | undefined;
    const methods: Array<string> = [];
    const server = await startServer((_request, response, body) => {
      const method = (body as { method?: string }).method ?? "";
      methods.push(method);
      if (method === "tools/call") {
        open = response;
        openEventStream(response);
        return;
      }
      open?.write(sseEvent({ jsonrpc: "2.0", id: 7, result: {} }));
      open?.end();
      respondAccepted(response);
    });
    const bridge = startBridge(server);
    await bridge.write(line({ jsonrpc: "2.0", id: 7, method: "tools/call" }));
    await server.waitForRequest((request) => request.body.includes("tools/call"));
    await bridge.write(
      line({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 7 } }),
    );
    bridge.end();
    await bridge.exited;
    expect(methods).toEqual(["tools/call", "notifications/cancelled"]);
    expect(JSON.parse(bridge.lines[0]!)).toMatchObject({ id: 7, result: {} });
  });

  bridgeIt("holds requests behind the handshake but never behind a response", async () => {
    // initialize is slow; tools/list sent right behind it must see its session id.
    const server = await startServer((_request, response, body) => {
      const message = body as { id?: number; method?: string };
      if (message.method === "initialize") {
        setTimeout(() => {
          respondJson(
            response,
            { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18" } },
            { "mcp-session-id": SESSION_ID },
          );
        }, 150);
        return;
      }
      respondJson(response, { jsonrpc: "2.0", id: message.id ?? null, result: {} });
    });
    const bridge = startBridge(server);
    await bridge.write(line({ jsonrpc: "2.0", id: 1, method: "initialize" }));
    await bridge.write(line({ jsonrpc: "2.0", id: "client-answer", result: {} }));
    await bridge.write(line({ jsonrpc: "2.0", id: 2, method: "tools/list" }));
    bridge.end();
    await bridge.exited;
    const bodies = server.requests.map((request) => JSON.parse(request.body) as { id: unknown });
    const answer = server.requests[bodies.findIndex((body) => body.id === "client-answer")];
    const list = server.requests[bodies.findIndex((body) => body.id === 2)];
    expect(answer?.headers["mcp-session-id"]).toBeUndefined();
    expect(list?.headers["mcp-session-id"]).toBe(SESSION_ID);
  });

  bridgeIt("forwards t3-tool-exposure only for the two valid modes", async () => {
    const cases: ReadonlyArray<readonly [string | undefined, string | undefined]> = [
      ["deferred", "deferred"],
      [" deferred-proxy \n", "deferred-proxy"],
      ["Deferred", undefined],
      ["bogus", undefined],
      ["", undefined],
      [undefined, undefined],
    ];
    for (const [configured, expected] of cases) {
      const server = await startServer((_request, response) => {
        respondJson(response, { jsonrpc: "2.0", id: 1, result: { tools: [] } });
      });
      const bridge = startBridge(
        server,
        configured === undefined ? {} : { T3_ACP_MCP_TOOL_EXPOSURE: configured },
      );
      bridge.end(line({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
      const result = await bridge.exited;
      expect(result.code).toBe(0);
      expect(server.requests[0]?.headers["t3-tool-exposure"]).toBe(expected);
      expect(bridge.lines).toHaveLength(1);
    }
  });
});

describe("native acp-mcp-call parity with AcpMcpStdioBridge.ts", () => {
  const toolCallServer = (
    onToolCall: (response: NodeHttp.ServerResponse, message: { id: string }) => void,
    extra: (request: RecordedRequest, response: NodeHttp.ServerResponse) => boolean = () => false,
  ) =>
    startServer((request, response, body) => {
      if (extra(request, response)) return;
      if (request.method === "DELETE") {
        response.writeHead(204);
        response.end();
        return;
      }
      const message = body as { id?: string; method?: string };
      if (message.method === "notifications/initialized") {
        respondAccepted(response);
      } else if (message.method === "initialize") {
        respondJson(
          response,
          { jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18" } },
          { "mcp-session-id": SESSION_ID },
        );
      } else {
        onToolCall(response, message as { id: string });
      }
    });

  bridgeIt(
    "runs the MCP handshake, deduplicates structuredContent and ends the session",
    async () => {
      // Raw text keeps key order and the 1.0 spelling through the relay.
      const structured = '{"taskId":"task-1","score":1.0,"status":"failed"}';
      const server = await toolCallServer((response, message) => {
        respondJson(
          response,
          `{"jsonrpc":"2.0","id":${JSON.stringify(message.id)},"result":{"structuredContent":${structured},"content":[{"type":"text","text":${JSON.stringify(structured)}},{"type":"text","text":"The command failed."},{"type":"image","data":"image-data","mimeType":"image/png"}],"isError":true}}`,
        );
      });
      const call = startCall(server, ["task_status", '{"taskId":"task-1"}']);
      const result = await call.exited;
      expect(result.code).toBe(0);
      expect(result.stdout).toBe(
        `{"structuredContent":${structured},"content":[{"type":"text","text":"The command failed."},{"type":"image","data":"image-data","mimeType":"image/png"}],"isError":true}\n`,
      );
      const bodies = server.requests.map((request) =>
        request.method === "DELETE"
          ? "DELETE"
          : (JSON.parse(request.body) as Record<string, unknown>),
      );
      expect(bodies[0]).toEqual({
        jsonrpc: "2.0",
        id: "t3-cli-0",
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "t3-code-acp-cli", version: "0.0.0" },
        },
      });
      expect(bodies[1]).toEqual({ jsonrpc: "2.0", method: "notifications/initialized" });
      expect(bodies[2]).toEqual({
        jsonrpc: "2.0",
        id: "t3-cli-1",
        method: "tools/call",
        params: { name: "task_status", arguments: { taskId: "task-1" } },
      });
      expect(bodies[3]).toBe("DELETE");
      const remove = server.requests[3];
      expect(remove?.headers["mcp-session-id"]).toBe(SESSION_ID);
      expect(remove?.headers["mcp-protocol-version"]).toBe("2025-06-18");
      expect(remove?.headers.authorization).toBe(AUTHORIZATION);
      expect(server.requests[2]?.headers["mcp-session-id"]).toBe(SESSION_ID);
      expect(server.requests[2]?.headers["t3-tool-exposure"]).toBeUndefined();
    },
  );

  bridgeIt("reads the arguments from stdin when given -", async () => {
    const received: Array<unknown> = [];
    const server = await toolCallServer((response, message) => {
      respondJson(response, { jsonrpc: "2.0", id: message.id, result: { content: [] } });
    });
    const call = startCall(server, ["delegate_task", "-"]);
    await call.write('{"task":"say \\"hi\\"",');
    await call.write('"mode":"async"}\r\n');
    call.end();
    const result = await call.exited;
    expect(result.code).toBe(0);
    for (const request of server.requests) {
      if (request.body.includes("tools/call")) received.push(JSON.parse(request.body).params);
    }
    expect(received).toEqual([
      { name: "delegate_task", arguments: { task: 'say "hi"', mode: "async" } },
    ]);
    expect(result.stdout).toBe('{"content":[]}\n');
  });

  bridgeIt(
    "answers a server ping that arrives before the tool result on its SSE stream",
    async () => {
      const server = await toolCallServer(
        (response, message) => {
          openEventStream(response);
          response.write(sseEvent({ jsonrpc: "2.0", id: "server-ping", method: "ping" }));
          response.write(sseEvent({ jsonrpc: "2.0", id: "server-roots", method: "roots/list" }));
          response.end(sseEvent({ jsonrpc: "2.0", id: message.id, result: { content: [] } }));
        },
        (request, response) => {
          if (request.body.includes('"server-ping"') || request.body.includes('"server-roots"')) {
            respondAccepted(response);
            return true;
          }
          return false;
        },
      );
      const call = startCall(server, ["orchestrator_capabilities", "{}"]);
      const result = await call.exited;
      expect(result.code).toBe(0);
      expect(result.stdout).toBe('{"content":[]}\n');
      const replies = server.requests.map((request) => request.body);
      expect(replies).toContain('{"jsonrpc":"2.0","id":"server-ping","result":{}}');
      expect(replies).toContain(
        '{"jsonrpc":"2.0","id":"server-roots","error":{"code":-32601,"message":"Method not found"}}',
      );
    },
  );

  bridgeIt(
    "keeps the server's JSON-RPC error on a failed tool call and still ends the session",
    async () => {
      const rpcError = { code: -32602, message: "Tool 't3_feedback' not found" };
      const server = await toolCallServer((response, message) => {
        respondJson(response, { jsonrpc: "2.0", id: message.id, error: rpcError });
      });
      const call = startCall(server, ["t3_feedback", "{}"]);
      const result = await call.exited;
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(call.stderr()).toBe(`T3 Code MCP tools/call failed: ${JSON.stringify(rpcError)}\n`);
      expect(server.requests.at(-1)?.method).toBe("DELETE");
    },
  );

  bridgeIt("reports HTTP failures and still ends a session the server opened", async () => {
    const server = await startServer((request, response, body) => {
      const message = body as { id?: string; method?: string };
      if (request.method === "DELETE") {
        response.writeHead(204);
        response.end();
      } else if (message.method === "initialize") {
        respondJson(
          response,
          { jsonrpc: "2.0", id: message.id, result: {} },
          { "mcp-session-id": SESSION_ID },
        );
      } else if (message.method === "notifications/initialized") {
        respondAccepted(response);
      } else {
        response.writeHead(500);
        response.end("boom");
      }
    });
    const call = startCall(server, ["t3_feedback", "{}"]);
    const result = await call.exited;
    expect(result.code).toBe(1);
    expect(call.stderr()).toBe("T3 Code MCP endpoint responded with HTTP 500.\n");
    expect(server.requests.at(-1)?.method).toBe("DELETE");
  });

  bridgeIt("validates its arguments before touching the network", async () => {
    const server = await startServer((_request, response) => respondAccepted(response));
    const cases: ReadonlyArray<readonly [ReadonlyArray<string>, string]> = [
      [["tool", "{nope"], "acp-mcp-call arguments must be valid JSON.\n"],
      [["tool", "[1]"], "acp-mcp-call arguments must be a JSON object.\n"],
      [["tool", "null"], "acp-mcp-call arguments must be a JSON object.\n"],
      [
        ["tool"],
        "acp-mcp-call requires <tool> and <arguments-json>, or - to read it from stdin.\n",
      ],
    ];
    for (const [args, message] of cases) {
      const call = startCall(server, args);
      call.end();
      const result = await call.exited;
      expect(result.code).toBe(2);
      expect(call.stderr()).toBe(message);
    }
    const missingEnvironment = startProcess(["acp-mcp-call", "tool", "{}"], {});
    expect((await missingEnvironment.exited).code).toBe(2);
    expect(missingEnvironment.stderr()).toBe(
      "acp-mcp-call requires T3_ACP_MCP_ENDPOINT and T3_ACP_MCP_AUTHORIZATION.\n",
    );
    expect(server.requests).toHaveLength(0);
  });
});
