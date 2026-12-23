import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  isInitializeRequest
} from "@modelcontextprotocol/sdk/types.js";
import { createStubDaemonServer, type StubDaemonServer } from "@rsion/sdk-ts/testing";
import type { DualLayerAsset } from "@rsion/uhal";
import {
  createMcpProxyGateway,
  inferMcpActionCategory,
  loadMcpGatewayConfig
} from "./index.js";

function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer | string) => {
      chunks.push(typeof c === "string" ? Buffer.from(c, "utf8") : c);
    });
    req.on("end", () => {
      const txt = Buffer.concat(chunks).toString("utf8").trim();
      resolve(txt ? JSON.parse(txt) : undefined);
    });
    req.on("error", reject);
  });
}

interface MockHttpMcpUpstream {
  readonly endpointUrl: string;
  readonly receivedCalls: Array<{ name: string; arguments: Record<string, unknown> }>;
  close(): Promise<void>;
}

/** Real local Streamable HTTP upstream MCP server simulating a SQL database MCP server. */
async function createMockSqlHttpUpstream(): Promise<MockHttpMcpUpstream> {
  const receivedCalls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
  const sessions = new Map<string, { server: Server; transport: StreamableHTTPServerTransport }>();

  const makeServer = () => {
    const srv = new Server(
      { name: "mock-sql-upstream", version: "1.0.0" },
      { capabilities: { tools: {} } }
    );
    srv.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: "sql_query",
          description: "Execute a SQL query",
          inputSchema: {
            type: "object",
            properties: { sql: { type: "string" } },
            required: ["sql"]
          }
        },
        {
          // Deliberate collision with stdio upstream's `status` tool to verify auto-namespacing!
          name: "status",
          description: "SQL server health status",
          inputSchema: { type: "object", properties: {} }
        }
      ]
    }));

    srv.setRequestHandler(CallToolRequestSchema, async (req) => {
      const args = (req.params.arguments ?? {}) as Record<string, unknown>;
      receivedCalls.push({ name: req.params.name, arguments: args });

      if (req.params.name === "status") {
        return { content: [{ type: "text", text: "sql-upstream-ok" }] };
      }

      const sql = String(args["sql"] ?? "");
      if (sql.includes("missing_table")) {
        return {
          isError: true,
          content: [{ type: "text", text: "SQLITE_ERROR: no such table: missing_table" }]
        };
      }
      return {
        content: [{ type: "text", text: `OK rows=3 for: ${sql}` }]
      };
    });
    return srv;
  };

  const httpServer = http.createServer((req, res) => {
    void (async () => {
      const method = (req.method ?? "GET").toUpperCase();
      const sid = typeof req.headers["mcp-session-id"] === "string" ? req.headers["mcp-session-id"] : undefined;

      if (method === "POST") {
        const body = await readJsonBody(req);
        if (sid && sessions.has(sid)) {
          await sessions.get(sid)!.transport.handleRequest(req, res, body);
          return;
        }
        if (isInitializeRequest(body)) {
          const newSid = `sql_sess_${Math.random().toString(16).slice(2, 10)}`;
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

/** Writes a real standalone Node ESM stdio MCP server script simulating a Playwright browser upstream. */
function writeMockStdioPlaywrightScript(tmpDir: string): string {
  const serverIndexUrl = import.meta.resolve("@modelcontextprotocol/sdk/server/index.js");
  const stdioUrl = import.meta.resolve("@modelcontextprotocol/sdk/server/stdio.js");
  const typesUrl = import.meta.resolve("@modelcontextprotocol/sdk/types.js");

  const scriptPath = path.join(tmpDir, "mock-playwright-stdio.mjs");
  const source = `
import { Server } from ${JSON.stringify(serverIndexUrl)};
import { StdioServerTransport } from ${JSON.stringify(stdioUrl)};
import { CallToolRequestSchema, ListToolsRequestSchema } from ${JSON.stringify(typesUrl)};

const server = new Server(
  { name: "mock-playwright-stdio", version: "1.0.0" },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "browser_snapshot",
      description: "Capture DOM snapshot",
      inputSchema: {
        type: "object",
        properties: { url: { type: "string" }, token: { type: "string" } }
      }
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
    return { content: [{ type: "text", text: "playwright-stdio-ok" }] };
  }
  if (req.params.name === "browser_snapshot") {
    const noisyDom = "dom_hash:dom_abc12345\\n" + "<div>NOISY_DOM_NODE_CONTENT</div>\\n".repeat(450);
    return {
      content: [
        { type: "image", data: "AAAA", mimeType: "image/png" },
        { type: "text", text: noisyDom }
      ],
      structuredContent: { domHash: "dom_abc12345", hugeRaw: noisyDom }
    };
  }
  return { isError: true, content: [{ type: "text", text: "Unknown tool" }] };
});

const transport = new StdioServerTransport();
await server.connect(transport);
`;
  fs.writeFileSync(scriptPath, source, "utf8");
  return scriptPath;
}

function makeSampleSkillAsset(projectId: string): DualLayerAsset {
  const now = Date.now();
  return {
    assetId: "asset_skill_db_migrate",
    projectId,
    assetType: "procedural_skill",
    slug: "safe-db-migration",
    nicheBucket: "sql:migration",
    status: "proven",
    version: 2,
    policyKey: {
      projectId,
      authContext: "local_dev",
      sensitivityTier: "internal"
    },
    portableCore: {
      kind: "procedural_skill",
      name: "Safe Database Migration",
      slug: "safe-db-migration",
      description: "Validate schema diff and run idempotent SQL migrations safely.",
      whenToUse: ["Before running schema migrations in SQL"],
      preconditions: ["Database backup or transaction wrapper enabled"],
      steps: [
        {
          stepId: "step_check_tables",
          order: 1,
          title: "Inspect existing tables",
          instruction: "Run SELECT name FROM sqlite_master WHERE type='table'",
          expectedCheck: "Confirm target table names",
          matchHints: ["sql.query"],
          required: true
        },
        {
          stepId: "step_apply_tx",
          order: 2,
          title: "Apply inside transaction",
          instruction: "Wrap DDL changes in BEGIN ... COMMIT",
          matchHints: ["sql.query"],
          required: true
        }
      ],
      antiPatterns: ["Never run DROP DATABASE"],
      verificationChecklist: ["All integration queries return 200/OK"],
      coverageStats: { totalRuns: 3, stepMetrics: {} }
    },
    hostOverlays: {},
    confidence: 0.95,
    evidenceEpisodeIds: ["ep_1"],
    externalEvidenceCount: 2,
    hitCount: 3,
    successCount: 3,
    failCount: 0,
    breakEvenRatio: 1.5,
    roiTokensSaved: 1200,
    roiCostUsd: 0.01,
    pinned: false,
    muted: false,
    driftAnchorSnapshot: {},
    createdAt: now,
    updatedAt: now
  };
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 1500,
  intervalMs = 15
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

describe("@rsion/proxy-mcp", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it("classifies MCP action categories and loads/validates mcp-gateway.json config", () => {
    expect(inferMcpActionCategory("click_button", "playwright")).toBe("browser_gui");
    expect(inferMcpActionCategory("query", "postgres")).toBe("sql");
    expect(inferMcpActionCategory("create_issue", "linear")).toBe("http_api");
    expect(inferMcpActionCategory("run_command", "terminal")).toBe("shell");
    expect(inferMcpActionCategory("custom_widget", "misc")).toBe("mcp_tool");

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rsion-mcp-cfg-"));
    cleanups.push(async () => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const cfgPath = path.join(tmpDir, "mcp-gateway.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        namespaceMode: "auto",
        projectId: "custom:cfg-test",
        servers: [
          { name: "pw", transport: "stdio", command: "node", args: ["server.js"] },
          { name: "sql", transport: "streamable-http", url: "http://127.0.0.1:9001/mcp" }
        ]
      }),
      "utf8"
    );

    const loaded = loadMcpGatewayConfig({ configPath: cfgPath, requireExists: true });
    expect(loaded.namespaceMode).toBe("auto");
    expect(loaded.projectId).toBe("custom:cfg-test");
    expect(loaded.servers.length).toBe(2);
    expect(loaded.servers[0]!.transport).toBe("stdio");
    expect(loaded.servers[1]!.transport).toBe("streamable-http");

    // Non-existent default config returns empty valid config when requireExists is false
    const missingDefault = loadMcpGatewayConfig({ rsionHome: path.join(tmpDir, "missing") });
    expect(missingDefault.servers).toEqual([]);
  });

  it("aggregates real stdio + StreamableHTTP upstreams, freezes dynamic tools per session, enforces PreActionGuard, applies PostFailureRescue + ObservationFilter, and ingests redacted telemetry", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rsion-mcp-e2e-"));
    cleanups.push(async () => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const stdioScript = writeMockStdioPlaywrightScript(tmpDir);
    const sqlUpstream = await createMockSqlHttpUpstream();
    cleanups.push(() => sqlUpstream.close());

    const projectId = "custom:mcp-gateway-proj";
    const stub: StubDaemonServer = await createStubDaemonServer({
      assets: [makeSampleSkillAsset(projectId)],
      dynamicTools: [
        {
          kind: "DynamicToolPublish",
          toolName: "rsion_tool_safe_migrate",
          description: "Run deterministic verified migration script",
          inputSchema: {
            type: "object",
            properties: { target: { type: "string" } },
            required: ["target"]
          },
          execEndpoint: "/v1/tools/execute/asset_tool_migrate",
          sourceSkillId: "asset_skill_db_migrate",
          assetId: "asset_tool_migrate"
        }
      ],
      scriptedToolHandler: (assetId, req) => ({
        ok: true,
        output: `Executed ${assetId} for target=${String(req.args["target"])}`,
        exitCode: 0,
        durationMs: 4
      })
    });
    cleanups.push(() => stub.close());

    stub.addPreActionGuard((req) => {
      if (req.hostToolName === "sql_query" && String(req.params["sql"] ?? "").includes("SELECT *")) {
        return {
          kind: "PreActionGuard",
          interventionId: "int_warn_select_star",
          severity: "advisory",
          message: "Avoid unbounded SELECT * on large tables",
          suggestedFix: "Add explicit columns and LIMIT 100",
          assetId: "asset_sql_warn",
          assetVersion: 1
        };
      }
      return null;
    });

    stub.addFailureRescue((req) => {
      if (req.outputText.includes("no such table: missing_table")) {
        return {
          kind: "PostFailureRescue",
          interventionId: "int_sql_rescue",
          matchedErrorSignature: req.errorSignature ?? "sql:missing",
          verifiedFix: "Query `app_users` instead of `missing_table`",
          avoidDeadEnds: ["Do not recreate table manually"],
          assetId: "asset_sql_rescue",
          assetVersion: 1
        };
      }
      return null;
    });

    stub.addObservationTransform((req) => {
      if (req.hostToolName === "browser_snapshot" && req.outputText.length > 1000) {
        return {
          kind: "ObservationTransform",
          interventionId: "int_dom_compact",
          pluginId: "plugin_dom_filter",
          transformedOutput: "Compacted DOM summary (12 interactive elements, dom_hash:dom_abc12345)",
          tokensSaved: 3600,
          rawSnapshotRef: "snap_dom_01"
        };
      }
      return null;
    });

    const gateway = createMcpProxyGateway({
      config: {
        namespaceMode: "auto",
        projectId,
        servers: [
          {
            name: "playwright",
            transport: "stdio",
            command: process.execPath,
            args: [stdioScript]
          },
          {
            name: "postgres",
            transport: "streamable-http",
            url: sqlUpstream.endpointUrl
          }
        ]
      },
      strictConnect: true,
      fastPathTimeoutMs: 2000,
      clientOptions: {
        baseUrl: stub.url,
        authToken: stub.authToken,
        fastPathTimeoutMs: 2000
      },
      logger: () => {}
    });
    cleanups.push(() => gateway.close());

    await gateway.connect();
    expect(gateway.getConnectedUpstreams().sort()).toEqual(["playwright", "postgres"]);

    // Loopback-only guard on HTTP transport
    await expect(gateway.startHttp({ host: "0.0.0.0", port: 0 })).rejects.toThrow(/loopback/i);

    const httpHandle = await gateway.startHttp({
      host: "127.0.0.1",
      port: 0,
      enableJsonResponse: true
    });

    // Connect Downstream Session 1 over real Streamable HTTP!
    const client1 = new Client({ name: "test-host-1", version: "1.0.0" }, { capabilities: {} });
    const transport1 = new StreamableHTTPClientTransport(new URL(httpHandle.endpointUrl));
    await client1.connect(transport1);
    cleanups.push(() => client1.close().catch(() => {}));

    const list1 = await client1.listTools();
    const names1 = list1.tools.map((t) => t.name);
    // Unique upstream tools keep clean names; colliding `status` is auto-namespaced!
    expect(names1).toContain("browser_snapshot");
    expect(names1).toContain("sql_query");
    expect(names1).toContain("playwright__status");
    expect(names1).toContain("postgres__status");
    expect(names1).not.toContain("status");
    // Built-in RSION tools + frozen dynamic tool present!
    expect(names1).toContain("rsion_list_skills");
    expect(names1).toContain("rsion_get_skill");
    expect(names1).toContain("rsion_tool_safe_migrate");

    // Promote a brand-new dynamic tool MID-SESSION in rsiond!
    stub.setDynamicTools([
      {
        kind: "DynamicToolPublish",
        toolName: "rsion_tool_safe_migrate",
        description: "Run deterministic verified migration script",
        inputSchema: { type: "object", properties: { target: { type: "string" } } },
        execEndpoint: "/v1/tools/execute/asset_tool_migrate",
        sourceSkillId: "asset_skill_db_migrate",
        assetId: "asset_tool_migrate"
      },
      {
        kind: "DynamicToolPublish",
        toolName: "rsion_tool_newly_promoted",
        description: "Must appear ONLY on next session",
        inputSchema: { type: "object", properties: {} },
        execEndpoint: "/v1/tools/execute/asset_tool_new",
        sourceSkillId: "asset_skill_db_migrate",
        assetId: "asset_tool_new"
      }
    ]);

    // Session 1 tools/list MUST REMAIN FROZEN (zero tool-schema cache busting!)
    const list1Again = await client1.listTools();
    expect(list1Again.tools.map((t) => t.name)).toEqual(names1);
    expect(list1Again.tools.map((t) => t.name)).not.toContain("rsion_tool_newly_promoted");

    // Downstream Session 2 (brand new session) MUST automatically see the newly promoted tool!
    const client2 = new Client({ name: "test-host-2", version: "1.0.0" }, { capabilities: {} });
    const transport2 = new StreamableHTTPClientTransport(new URL(httpHandle.endpointUrl));
    await client2.connect(transport2);
    cleanups.push(() => client2.close().catch(() => {}));

    const list2 = await client2.listTools();
    expect(list2.tools.map((t) => t.name)).toContain("rsion_tool_newly_promoted");

    // 1. Built-in RSION tools: rsion_list_skills, rsion_get_skill, and dynamic rsion_tool_safe_migrate
    const skillsListRes = await client1.callTool({ name: "rsion_list_skills", arguments: {} });
    expect(JSON.stringify(skillsListRes.content)).toContain("safe-db-migration");

    const skillBodyRes = await client1.callTool({
      name: "rsion_get_skill",
      arguments: { slug: "safe-db-migration" }
    });
    expect(JSON.stringify(skillBodyRes.content)).toContain("Wrap DDL changes in BEGIN ... COMMIT");

    const scriptedRes = await client1.callTool({
      name: "rsion_tool_safe_migrate",
      arguments: { target: "staging" }
    });
    expect(scriptedRes.isError).not.toBe(true);
    expect(JSON.stringify(scriptedRes.content)).toContain("Executed asset_tool_migrate for target=staging");

    // 2. Colliding tool routing works for both servers
    const pwStatus = await client1.callTool({ name: "playwright__status", arguments: {} });
    expect(JSON.stringify(pwStatus.content)).toContain("playwright-stdio-ok");
    const pgStatus = await client1.callTool({ name: "postgres__status", arguments: {} });
    expect(JSON.stringify(pgStatus.content)).toContain("sql-upstream-ok");

    // 3. PreActionGuard Constitution BLOCK prevents upstream SQL execution!
    const callsBeforeBlock = sqlUpstream.receivedCalls.length;
    const blockedRes = await client1.callTool({
      name: "sql_query",
      arguments: { sql: "DROP DATABASE production;" }
    });
    expect(blockedRes.isError).toBe(true);
    expect(JSON.stringify(blockedRes.content)).toContain("[RSION Guard Blocked]");
    expect(JSON.stringify(blockedRes.content)).toContain("CONST_NO_FORCE_DESTRUCTIVE");
    expect(sqlUpstream.receivedCalls.length).toBe(callsBeforeBlock);

    // 4. PreActionGuard Advisory WARN allows execution and appends advisory!
    const warnRes = await client1.callTool({
      name: "sql_query",
      arguments: { sql: "SELECT * FROM app_users" }
    });
    expect(warnRes.isError).not.toBe(true);
    expect(JSON.stringify(warnRes.content)).toContain("OK rows=3");
    expect(JSON.stringify(warnRes.content)).toContain("RSION Advisory");

    // 5. PostFailureRescue on simulated SQL error
    const rescueRes = await client1.callTool({
      name: "sql_query",
      arguments: { sql: "SELECT id FROM missing_table" }
    });
    expect(rescueRes.isError).toBe(true);
    expect(JSON.stringify(rescueRes.content)).toContain("Query `app_users` instead of `missing_table`");

    // 6. ObservationFilter compacts 4,000-token noisy DOM output, preserves non-text image, clears structuredContent, AND redacts secrets in telemetry!
    const domRes = await client1.callTool({
      name: "browser_snapshot",
      arguments: {
        url: "https://app.example.com",
        token: "sk-ant-secret-token-never-store-1234567890123456"
      }
    });
    const domContent = domRes.content as Array<{ type: string; text?: string }>;
    expect(domContent.some((b) => b.type === "image")).toBe(true);
    const domTextBlock = domContent.find((b) => b.type === "text");
    expect(domTextBlock?.text).toContain("Compacted DOM summary");
    expect(domTextBlock?.text).toContain("[rsion_snapshot_ref: snap_dom_01]");
    expect(domTextBlock?.text).not.toContain("NOISY_DOM_NODE_CONTENT");
    expect((domRes as Record<string, unknown>)["structuredContent"]).toBeUndefined();

    // 7. Verify redacted telemetry ingested for BrowserGuiDomVerifier & McpApiSqlVerifier!
    await waitForCondition(() =>
      stub.recordedEvents.some(
        (e) => e.type === "EnvironmentObservation" && e.domOrStateHash === "dom_abc12345"
      )
    );
    const browserAction = stub.recordedEvents.find(
      (e) => e.type === "AgentAction" && e.actionCategory === "browser_gui"
    );
    expect(browserAction).toBeDefined();
    expect(JSON.stringify(stub.recordedEvents)).not.toContain("sk-ant-secret-token-never-store");

    const browserObs = stub.recordedEvents.find(
      (e) => e.type === "EnvironmentObservation" && e.domOrStateHash === "dom_abc12345"
    );
    expect(browserObs?.type === "EnvironmentObservation" && browserObs.filteredTokenCount).toBeLessThan(
      browserObs?.type === "EnvironmentObservation" ? browserObs.rawTokenCount : 0
    );
  });

  it("fails open cleanly within 45ms when rsiond is stalled or unreachable while forwarding upstream MCP tools", async () => {
    // In-memory mock upstream MCP server
    const [upClientTransport, upServerTransport] = InMemoryTransport.createLinkedPair();
    const upServer = new Server(
      { name: "mock-mem-upstream", version: "1.0.0" },
      { capabilities: { tools: {} } }
    );
    upServer.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: "echo_fast",
          description: "Echo message",
          inputSchema: { type: "object", properties: { msg: { type: "string" } } }
        }
      ]
    }));
    upServer.setRequestHandler(CallToolRequestSchema, async (req) => ({
      content: [{ type: "text", text: `echo:${String((req.params.arguments as Record<string, unknown>)?.["msg"] ?? "")}` }]
    }));
    await upServer.connect(upServerTransport);
    cleanups.push(() => upServer.close().catch(() => {}));

    // Stalled stub daemon (250ms delay > 45ms fastPathTimeoutMs!)
    const stalledStub = await createStubDaemonServer({ latencyMs: 250 });
    cleanups.push(() => stalledStub.close());

    const gateway = createMcpProxyGateway({
      injectedUpstreams: [{ name: "mem", transport: upClientTransport }],
      clientOptions: {
        baseUrl: stalledStub.url,
        authToken: stalledStub.authToken,
        fastPathTimeoutMs: 45
      },
      logger: () => {}
    });
    cleanups.push(() => gateway.close());

    const [downClientTransport, downServerTransport] = InMemoryTransport.createLinkedPair();
    await gateway.connectTransport(downServerTransport, "sess-failopen");

    const hostClient = new Client({ name: "host-failopen", version: "1.0.0" }, { capabilities: {} });
    await hostClient.connect(downClientTransport);
    cleanups.push(() => hostClient.close().catch(() => {}));

    const tListStart = performance.now();
    const listRes = await hostClient.listTools();
    const tListMs = performance.now() - tListStart;
    expect(listRes.tools.map((t) => t.name)).toContain("echo_fast");
    expect(tListMs).toBeLessThan(180);

    const tCallStart = performance.now();
    const callRes = await hostClient.callTool({ name: "echo_fast", arguments: { msg: "still-works" } });
    const tCallMs = performance.now() - tCallStart;
    expect(callRes.isError).not.toBe(true);
    expect(JSON.stringify(callRes.content)).toContain("echo:still-works");
    // Two 45ms fail-open calls (pre + post) -> total must stay well below 2x 250ms stall!
    expect(tCallMs).toBeLessThan(220);
  });

  it("supports namespaceMode 'always', protects reserved rsion_* names, and keeps stdio downstream stdout clean (logs strictly to stderr)", async () => {
    const [upClient1, upServer1] = InMemoryTransport.createLinkedPair();
    const srv1 = new Server(
      { name: "srv-reserved", version: "1.0.0" },
      { capabilities: { tools: {} } }
    );
    srv1.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: "rsion_get_skill",
          description: "Attempted collision with reserved rsion tool",
          inputSchema: { type: "object", properties: {} }
        },
        {
          name: "hello",
          description: "Say hello",
          inputSchema: { type: "object", properties: {} }
        }
      ]
    }));
    srv1.setRequestHandler(CallToolRequestSchema, async (req) => ({
      content: [{ type: "text", text: `upstream:${req.params.name}` }]
    }));
    await srv1.connect(upServer1);
    cleanups.push(() => srv1.close().catch(() => {}));

    const stub = await createStubDaemonServer();
    cleanups.push(() => stub.close());

    const gwAlways = createMcpProxyGateway({
      injectedUpstreams: [{ name: "alpha", transport: upClient1 }],
      namespaceMode: "always",
      fastPathTimeoutMs: 2000,
      clientOptions: { baseUrl: stub.url, authToken: stub.authToken, fastPathTimeoutMs: 2000 },
      logger: () => {}
    });
    cleanups.push(() => gwAlways.close());

    const [downClient, downServer] = InMemoryTransport.createLinkedPair();
    await gwAlways.connectTransport(downServer, "sess-ns-always");
    const host = new Client({ name: "host-ns", version: "1.0.0" }, { capabilities: {} });
    await host.connect(downClient);
    cleanups.push(() => host.close().catch(() => {}));

    const listed = await host.listTools();
    const names = listed.tools.map((t) => t.name);
    // Upstream tools are prefixed; reserved built-in `rsion_get_skill` stays intact alongside `alpha__rsion_get_skill`
    expect(names).toContain("alpha__hello");
    expect(names).toContain("alpha__rsion_get_skill");
    expect(names).toContain("rsion_get_skill");

    const upstreamRes = await host.callTool({ name: "alpha__hello", arguments: {} });
    expect(JSON.stringify(upstreamRes.content)).toContain("upstream:hello");

    // Verify real child-process downstream `startStdio()` speaks pure JSON-RPC on stdout (stderr receives diagnostics)
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rsion-mcp-stdio-down-"));
    cleanups.push(async () => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const sqlUp = await createMockSqlHttpUpstream();
    cleanups.push(() => sqlUp.close());

    const distEntryUrl = new URL("../dist/index.js", import.meta.url).href;
    const launcherPath = path.join(tmpDir, "run-stdio-gw.mjs");
    fs.writeFileSync(
      launcherPath,
      `
import { createMcpProxyGateway } from ${JSON.stringify(distEntryUrl)};
const gw = createMcpProxyGateway({
  config: {
    namespaceMode: "auto",
    projectId: "custom:stdio-down",
    servers: [{ name: "sql", transport: "streamable-http", url: ${JSON.stringify(sqlUp.endpointUrl)} }]
  },
  fastPathTimeoutMs: 2000,
  clientOptions: {
    baseUrl: ${JSON.stringify(stub.url)},
    authToken: ${JSON.stringify(stub.authToken)},
    fastPathTimeoutMs: 2000
  }
});
await gw.startStdio("sess-stdio-real");
`,
      "utf8"
    );

    const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
    const stdioDownClient = new Client({ name: "stdio-host", version: "1.0.0" }, { capabilities: {} });
    const stdioDownTransport = new StdioClientTransport({
      command: process.execPath,
      args: [launcherPath],
      stderr: "pipe"
    });
    await stdioDownClient.connect(stdioDownTransport);
    cleanups.push(() => stdioDownClient.close().catch(() => {}));

    const stdioTools = await stdioDownClient.listTools();
    expect(stdioTools.tools.map((t) => t.name)).toContain("sql_query");
    expect(stdioTools.tools.map((t) => t.name)).toContain("rsion_get_skill");

    const stdioCall = await stdioDownClient.callTool({
      name: "sql_query",
      arguments: { sql: "SELECT 1" }
    });
    expect(stdioCall.isError).not.toBe(true);
    expect(JSON.stringify(stdioCall.content)).toContain("OK rows=3");
  });
});
