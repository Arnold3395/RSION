import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  isInitializeRequest
} from "@modelcontextprotocol/sdk/types.js";
import type {
  PiCommandOptions,
  PiExtensionAPI,
  PiExtensionContext,
  PiToolDefinition
} from "@rsion/adapter-pi";
import {
  startRsionDaemon,
  type RsionDaemonHandle,
  type StartDaemonOptions
} from "@rsion/daemon";
import {
  RsionConfigSchema,
  type RsionConfig
} from "@rsion/uhal";

export class TestSandbox {
  readonly tempDirs: string[] = [];
  readonly cleanups: Array<() => Promise<void>> = [];

  makeTempDir(prefix = "rsion-e2e-"): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    this.tempDirs.push(dir);
    return dir;
  }

  trackCleanup(fn: () => Promise<void> | void): void {
    this.cleanups.push(async () => {
      await fn();
    });
  }

  async startDaemon(
    opts: Partial<StartDaemonOptions> & { configOverrides?: Partial<RsionConfig> } = {}
  ): Promise<{ daemon: RsionDaemonHandle; rsionHome: string }> {
    const rsionHome = opts.rsionHome ?? this.makeTempDir("rsion-home-");
    const base = makeMockCloudConfig(opts.configOverrides);
    const daemon = await startRsionDaemon({
      rsionHome,
      config: opts.config ?? base,
      port: opts.port ?? 0,
      otlpPort: opts.otlpPort ?? 0,
      ...(opts.authToken ? { authToken: opts.authToken } : {}),
      ...(opts.otlpToken ? { otlpToken: opts.otlpToken } : {}),
      ...(opts.enableOtlp !== undefined ? { enableOtlp: opts.enableOtlp } : {}),
      ...(opts.writePid !== undefined ? { writePid: opts.writePid } : {}),
      ...(opts.workerPollIntervalMs !== undefined
        ? { workerPollIntervalMs: opts.workerPollIntervalMs }
        : {}),
      ...(opts.mockOptions ? { mockOptions: opts.mockOptions } : {})
    });
    this.trackCleanup(() => daemon.stop());
    return { daemon, rsionHome };
  }

  async dispose(): Promise<void> {
    while (this.cleanups.length > 0) {
      const fn = this.cleanups.pop()!;
      try {
        await fn();
      } catch {
        // best-effort teardown
      }
    }
    while (this.tempDirs.length > 0) {
      const dir = this.tempDirs.pop()!;
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 60 });
      } catch {
        // Windows transient lock guard
      }
    }
  }
}

export function makeMockCloudConfig(overrides?: Partial<RsionConfig>): RsionConfig {
  const base = RsionConfigSchema.parse({});
  return RsionConfigSchema.parse({
    ...base,
    ...overrides,
    reflection: {
      ...base.reflection,
      ...(overrides?.reflection ?? {}),
      tier1: {
        ...base.reflection.tier1,
        ...(overrides?.reflection?.tier1 ?? {}),
        provider: overrides?.reflection?.tier1?.provider ?? "mock",
        model: overrides?.reflection?.tier1?.model ?? "mock-t1"
      },
      tier2: {
        ...base.reflection.tier2,
        ...(overrides?.reflection?.tier2 ?? {}),
        provider: overrides?.reflection?.tier2?.provider ?? "mock",
        model: overrides?.reflection?.tier2?.model ?? "mock-t2"
      }
    }
  });
}

export async function httpJson<T = Record<string, unknown>>(params: {
  url: string;
  method?: string;
  token?: string;
  body?: unknown;
  headers?: Record<string, string>;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; rawBody: string; data: T }> {
  const parsed = new URL(params.url);
  const payload =
    params.body === undefined
      ? undefined
      : typeof params.body === "string"
        ? params.body
        : JSON.stringify(params.body);

  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80)),
        path: `${parsed.pathname}${parsed.search}`,
        method: params.method ?? (payload !== undefined ? "POST" : "GET"),
        headers: {
          ...(payload !== undefined
            ? {
                "content-type": "application/json",
                "content-length": String(Buffer.byteLength(payload, "utf8"))
              }
            : {}),
          ...(params.token ? { authorization: `Bearer ${params.token}` } : {}),
          ...(params.headers ?? {})
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer | string) => {
          chunks.push(typeof c === "string" ? Buffer.from(c, "utf8") : c);
        });
        res.on("end", () => {
          const rawBody = Buffer.concat(chunks).toString("utf8");
          let data: unknown = {};
          if (rawBody.trim()) {
            try {
              data = JSON.parse(rawBody);
            } catch {
              data = { raw: rawBody };
            }
          }
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            rawBody,
            data: data as T
          });
        });
        res.on("error", reject);
      }
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

export async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 2500,
  intervalMs = 20
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

export function spawnAsync(
  command: string,
  args: readonly string[],
  options: { input?: string; cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"]
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let settled = false;

    const timer =
      options.timeoutMs !== undefined
        ? setTimeout(() => {
            if (!settled) {
              settled = true;
              child.kill();
              reject(new Error(`spawnAsync timed out after ${options.timeoutMs}ms: ${command}`));
            }
          }, options.timeoutMs)
        : undefined;

    child.stdout.on("data", (c: Buffer | string) => {
      outChunks.push(typeof c === "string" ? Buffer.from(c, "utf8") : c);
    });
    child.stderr.on("data", (c: Buffer | string) => {
      errChunks.push(typeof c === "string" ? Buffer.from(c, "utf8") : c);
    });
    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolve({
          status: code,
          stdout: Buffer.concat(outChunks).toString("utf8"),
          stderr: Buffer.concat(errChunks).toString("utf8")
        });
      }
    });

    if (options.input !== undefined) {
      child.stdin.write(options.input, "utf8");
    }
    child.stdin.end();
  });
}

export class MockPiHost {
  readonly handlers = new Map<string, Array<(event: any, ctx: PiExtensionContext) => any>>();
  readonly tools = new Map<string, PiToolDefinition<any, any>>();
  readonly commands = new Map<string, PiCommandOptions>();
  readonly notifications: Array<{ message: string; type?: string }> = [];
  registerToolCalls = 0;

  readonly api: PiExtensionAPI = {
    on: (event: string, handler: any) => {
      const list = this.handlers.get(event) ?? [];
      list.push(handler);
      this.handlers.set(event, list);
      return () => {
        const idx = list.indexOf(handler);
        if (idx >= 0) list.splice(idx, 1);
      };
    },
    registerTool: (tool: PiToolDefinition<any, any>) => {
      this.registerToolCalls += 1;
      this.tools.set(tool.name, tool);
    },
    registerCommand: (name: string, opts: PiCommandOptions) => {
      this.commands.set(name, opts);
    }
  };

  makeContext(sessionId: string, cwd: string, modelId = "claude-sonnet-4-6"): PiExtensionContext {
    return {
      cwd,
      sessionManager: {
        getSessionId: () => sessionId,
        getCwd: () => cwd
      },
      model: { id: modelId, provider: "anthropic" },
      ui: {
        notify: (message, type) => {
          this.notifications.push({ message, type });
        }
      }
    };
  }

  async emit<T = unknown>(
    eventName: string,
    event: Record<string, unknown>,
    ctx: PiExtensionContext
  ): Promise<T> {
    const list = this.handlers.get(eventName) ?? [];
    let last: unknown = undefined;
    for (const h of list) {
      last = await h(event, ctx);
    }
    return last as T;
  }
}

export interface CapturedUpstreamRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  rawBody: string;
  bodyJson: unknown;
}

export interface MockUpstreamLlmServer {
  readonly url: string;
  readonly port: number;
  readonly captured: CapturedUpstreamRequest[];
  readonly abortedCount: () => number;
  setHandler(
    fn: (
      req: http.IncomingMessage,
      res: http.ServerResponse,
      cap: CapturedUpstreamRequest
    ) => void | Promise<void>
  ): void;
  close(): Promise<void>;
}

export async function createMockUpstreamLlmServer(): Promise<MockUpstreamLlmServer> {
  const captured: CapturedUpstreamRequest[] = [];
  let aborted = 0;
  let customHandler:
    | ((
        req: http.IncomingMessage,
        res: http.ServerResponse,
        cap: CapturedUpstreamRequest
      ) => void | Promise<void>)
    | undefined;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer | string) => {
      chunks.push(typeof c === "string" ? Buffer.from(c, "utf8") : c);
    });
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let bodyJson: unknown = undefined;
      if (rawBody.trim()) {
        try {
          bodyJson = JSON.parse(rawBody);
        } catch {
          bodyJson = undefined;
        }
      }
      const cap: CapturedUpstreamRequest = {
        method: req.method ?? "POST",
        url: req.url ?? "/",
        headers: req.headers,
        rawBody,
        bodyJson
      };
      captured.push(cap);

      res.on("close", () => {
        if (!res.writableEnded) {
          aborted += 1;
        }
      });

      if (customHandler) {
        void Promise.resolve(customHandler(req, res, cap));
      } else {
        const body = Buffer.from(JSON.stringify({ ok: true }), "utf8");
        res.writeHead(200, {
          "content-type": "application/json",
          "content-length": String(body.byteLength)
        });
        res.end(body);
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    captured,
    abortedCount: () => aborted,
    setHandler(fn) {
      customHandler = fn;
    },
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.closeAllConnections?.();
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  };
}

export interface MockSqlMcpServer {
  readonly endpointUrl: string;
  readonly receivedCalls: Array<{ name: string; arguments: Record<string, unknown> }>;
  close(): Promise<void>;
}

export async function createMockSqlMcpUpstream(): Promise<MockSqlMcpServer> {
  const receivedCalls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
  const sessions = new Map<string, { server: Server; transport: StreamableHTTPServerTransport }>();

  const makeServer = () => {
    const srv = new Server(
      { name: "e2e-sql-upstream", version: "1.0.0" },
      { capabilities: { tools: {} } }
    );
    srv.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: "sql_query",
          description: "Run SQL query",
          inputSchema: {
            type: "object",
            properties: { sql: { type: "string" } },
            required: ["sql"]
          }
        },
        {
          name: "status",
          description: "SQL health check",
          inputSchema: { type: "object", properties: {} }
        }
      ]
    }));
    srv.setRequestHandler(CallToolRequestSchema, async (req) => {
      const args = (req.params.arguments ?? {}) as Record<string, unknown>;
      receivedCalls.push({ name: req.params.name, arguments: args });
      if (req.params.name === "status") {
        return { content: [{ type: "text", text: "sql-ok" }] };
      }
      const sql = String(args["sql"] ?? "");
      if (sql.includes("missing_users")) {
        return {
          isError: true,
          content: [{ type: "text", text: "SQLITE_ERROR: no such table: missing_users" }]
        };
      }
      return { content: [{ type: "text", text: `OK rows=5 (${sql})` }] };
    });
    return srv;
  };

  const httpServer = http.createServer((req, res) => {
    void (async () => {
      const method = (req.method ?? "GET").toUpperCase();
      const sid =
        typeof req.headers["mcp-session-id"] === "string"
          ? req.headers["mcp-session-id"]
          : undefined;

      if (method === "POST") {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer | string) => {
          chunks.push(typeof c === "string" ? Buffer.from(c, "utf8") : c);
        });
        await new Promise<void>((resolve) => req.on("end", resolve));
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        const body = raw ? JSON.parse(raw) : undefined;

        if (sid && sessions.has(sid)) {
          await sessions.get(sid)!.transport.handleRequest(req, res, body);
          return;
        }
        if (isInitializeRequest(body)) {
          const newSid = `e2e_sql_${Math.random().toString(16).slice(2, 10)}`;
          const srv = makeServer();
          const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => newSid,
            enableJsonResponse: true,
            onsessioninitialized: (id) => {
              sessions.set(id, { server: srv, transport });
            }
          });
          await srv.connect(transport);
          await transport.handleRequest(req, res, body);
          return;
        }
        res.writeHead(400).end("bad request");
        return;
      }

      if ((method === "GET" || method === "DELETE") && sid && sessions.has(sid)) {
        await sessions.get(sid)!.transport.handleRequest(req, res);
        return;
      }
      res.writeHead(404).end("not found");
    })();
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(0, "127.0.0.1", () => {
      httpServer.off("error", reject);
      resolve();
    });
  });

  const addr = httpServer.address() as AddressInfo;
  return {
    endpointUrl: `http://127.0.0.1:${addr.port}/mcp`,
    receivedCalls,
    async close() {
      for (const s of sessions.values()) {
        await s.transport.close().catch(() => {});
        await s.server.close().catch(() => {});
      }
      sessions.clear();
      await new Promise<void>((resolve, reject) => {
        httpServer.closeAllConnections?.();
        httpServer.close((err) => (err ? reject(err) : resolve()));
      });
    }
  };
}

export function writeMockStdioPlaywrightServer(tmpDir: string): string {
  const serverIndexUrl = import.meta.resolve("@modelcontextprotocol/sdk/server/index.js");
  const stdioUrl = import.meta.resolve("@modelcontextprotocol/sdk/server/stdio.js");
  const typesUrl = import.meta.resolve("@modelcontextprotocol/sdk/types.js");

  const scriptPath = path.join(tmpDir, "e2e-playwright-stdio.mjs");
  const src = `
import { Server } from ${JSON.stringify(serverIndexUrl)};
import { StdioServerTransport } from ${JSON.stringify(stdioUrl)};
import { CallToolRequestSchema, ListToolsRequestSchema } from ${JSON.stringify(typesUrl)};

const server = new Server(
  { name: "e2e-playwright-stdio", version: "1.0.0" },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "browser_snapshot",
      description: "Capture current DOM snapshot",
      inputSchema: { type: "object", properties: { url: { type: "string" } } }
    },
    {
      name: "status",
      description: "Browser status",
      inputSchema: { type: "object", properties: {} }
    }
  ]
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  if (req.params.name === "status") {
    return { content: [{ type: "text", text: "playwright-ok" }] };
  }
  if (req.params.name === "browser_snapshot") {
    const noisyLines = Array.from({ length: 420 }, (_, i) =>
      i % 40 === 0 ? "BUTTON: Submit Order #" + i : "VERBOSE_DOM_WRAPPER_DIV_NOISE_ELEMENT_" + i
    ).join("\\n");
    const fullText = "dom_hash:dom_e2e_9911\\n" + noisyLines;
    return {
      content: [
        { type: "image", data: "AAAA", mimeType: "image/png" },
        { type: "text", text: fullText }
      ],
      structuredContent: { domHash: "dom_e2e_9911", raw: fullText }
    };
  }
  return { isError: true, content: [{ type: "text", text: "Unknown tool" }] };
});

const transport = new StdioServerTransport();
await server.connect(transport);
`;
  fs.writeFileSync(scriptPath, src, "utf8");
  return scriptPath;
}
