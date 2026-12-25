import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  isInitializeRequest,
  type CallToolResult,
  type Tool
} from "@modelcontextprotocol/sdk/types.js";
import {
  RsionClient,
  formatGuardBlockText,
  formatRescueText
} from "@rsion/sdk-ts";
import { redactObject, redactText } from "@rsion/security";
import {
  DEFAULT_PORTS,
  MCP_PROXY_L1_CAPABILITY,
  RSION_VERSION,
  computeErrorSignature,
  estimateTokens,
  generateId,
  normalizeCanonicalAction,
  type CanonicalEvent,
  type DualLayerAsset,
  type DynamicToolPublishDirective,
  type ObservationTransformDirective,
  type ProceduralSkillCore,
  type ScopeResolveInput
} from "@rsion/uhal";
import {
  detectMcpToolStatus,
  extractDomOrStateHash,
  extractHttpStatus,
  extractMcpOutputText,
  inferMcpActionCategory
} from "./category.js";
import { loadMcpGatewayConfig } from "./config.js";
import {
  McpGatewayConfigSchema,
  type McpConnectedSessionHandle,
  type McpGatewayConfig,
  type McpGatewayOptions,
  type McpHttpServerHandle,
  type McpHttpTransportOptions,
  type McpProxyGateway
} from "./types.js";
import { UpstreamManager } from "./upstream.js";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const MAX_HTTP_BODY_BYTES = 4 * 1024 * 1024;

function assertLoopbackHost(host: string): string {
  const normalized = host.trim().toLowerCase();
  if (!LOOPBACK_HOSTS.has(normalized)) {
    throw new Error(
      `RSION MCP HTTP gateway MUST bind to loopback only (got "${host}"); refusing non-loopback bind`
    );
  }
  return host.trim();
}

function defaultStderrLogger(message: string): void {
  process.stderr.write(`[rsion-proxy-mcp] ${message}\n`);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function normalizeToolInputSchema(schema: Record<string, unknown>): Tool["inputSchema"] {
  const props = isRecord(schema["properties"])
    ? (schema["properties"] as Record<string, object>)
    : {};
  const required = Array.isArray(schema["required"])
    ? schema["required"].filter((r): r is string => typeof r === "string")
    : undefined;

  return {
    type: "object",
    properties: props,
    ...(required && required.length > 0 ? { required } : {})
  };
}

function formatTransformedOutput(transform: ObservationTransformDirective): string {
  if (transform.rawSnapshotRef) {
    return `${transform.transformedOutput}\n[rsion_snapshot_ref: ${transform.rawSnapshotRef}]`;
  }
  return transform.transformedOutput;
}

function renderSkillMarkdown(asset: DualLayerAsset, core: ProceduralSkillCore): string {
  const lines: string[] = [
    `# ${core.name} (\`${asset.slug}\`, v${asset.version}, status: ${asset.status})`,
    "",
    core.description,
    "",
    "## When to Use",
    ...core.whenToUse.map((w) => `- ${w}`)
  ];

  if (core.preconditions.length > 0) {
    lines.push("", "## Preconditions", ...core.preconditions.map((p) => `- ${p}`));
  }

  lines.push("", "## Steps");
  const sortedSteps = [...core.steps].sort((a, b) => a.order - b.order);
  for (const step of sortedSteps) {
    lines.push(`${step.order}. **${step.title}** (\`${step.stepId}\`): ${step.instruction}`);
    if (step.expectedCheck) {
      lines.push(`   - Check: ${step.expectedCheck}`);
    }
  }

  if (core.antiPatterns.length > 0) {
    lines.push("", "## Anti-Patterns", ...core.antiPatterns.map((a) => `- ${a}`));
  }

  lines.push(
    "",
    "## Verification Checklist",
    ...core.verificationChecklist.map((v) => `- ${v}`)
  );

  return lines.join("\n");
}

const BUILTIN_RSION_TOOLS: readonly Tool[] = Object.freeze<Tool[]>([
  {
    name: "rsion_list_skills",
    description:
      "List available RSION verified procedural skills learned for this project (with slugs and descriptions).",
    inputSchema: {
      type: "object",
      properties: {
        q: {
          type: "string",
          description: "Optional search query to filter matching skills."
        }
      }
    }
  },
  {
    name: "rsion_get_skill",
    description:
      "Fetch the full step-by-step instructions, preconditions, and verification checklist for an RSION procedural skill.",
    inputSchema: {
      type: "object",
      properties: {
        slug: {
          type: "string",
          description: "Skill slug (e.g. 'fix-windows-eperm')."
        },
        assetId: {
          type: "string",
          description: "Optional exact RSION asset ID."
        }
      }
    }
  }
]);

interface McpSessionState {
  readonly sessionId: string;
  projectId?: string;
  turnCounter: number;
  frozenToolsList?: Tool[];
  frozenDynamicTools: Map<string, DynamicToolPublishDirective>;
  sessionStartPromise?: Promise<void>;
}

function readHttpJsonBody(req: http.IncomingMessage, maxBytes: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += buf.byteLength;
      if (total > maxBytes) {
        reject(Object.assign(new Error("Payload Too Large"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(Object.assign(new Error("Invalid JSON body"), { statusCode: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: http.ServerResponse, statusCode: number, body: unknown): void {
  if (res.headersSent) return;
  const buf = Buffer.from(JSON.stringify(body), "utf8");
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(buf.byteLength)
  });
  res.end(buf);
}

/**
 * Creates the RSION L1 Universal MCP Proxy Gateway (TECH_SPEC §11.6 & AT-15).
 *
 * - Aggregates upstream MCP servers over `stdio`, `streamable-http`, and `sse` (or injected test clients)
 * - Freezes dynamic `rsion_tool_*` + `rsion_list_skills` + `rsion_get_skill` per session on first `tools/list`
 *   (NEVER mutates mid-session or emits `notifications/tools/list_changed`, preserving upstream tool-schema caches!)
 * - Wraps `tools/call` with `PreActionGuard`, `PostFailureRescue`, `ObservationFilter`, and async redacted telemetry
 * - Strict 45ms fail-open to `rsiond` and strict `stderr`-only diagnostics for `stdio` safety
 */
export function createMcpProxyGateway(options: McpGatewayOptions = {}): McpProxyGateway {
  const logger = options.logger ?? defaultStderrLogger;

  // Resolve configuration (explicit configPath / default ~/.rsion/mcp-gateway.json / inline config)
  let baseCfg: McpGatewayConfig;
  if (options.configPath) {
    baseCfg = loadMcpGatewayConfig({
      configPath: options.configPath,
      ...(options.rsionHome ? { rsionHome: options.rsionHome } : {}),
      requireExists: true
    });
  } else if (options.loadDefaultConfig) {
    baseCfg = loadMcpGatewayConfig({
      ...(options.rsionHome ? { rsionHome: options.rsionHome } : {}),
      requireExists: false
    });
  } else {
    baseCfg = McpGatewayConfigSchema.parse({});
  }

  const mergedCfg: McpGatewayConfig = McpGatewayConfigSchema.parse({
    namespaceMode: options.namespaceMode ?? options.config?.namespaceMode ?? baseCfg.namespaceMode,
    ...(options.config?.projectId ?? baseCfg.projectId
      ? { projectId: options.config?.projectId ?? baseCfg.projectId }
      : {}),
    ...(options.config?.cwd ?? baseCfg.cwd ? { cwd: options.config?.cwd ?? baseCfg.cwd } : {}),
    servers: options.config?.servers ?? baseCfg.servers
  });

  const fastPathTimeoutMs = options.fastPathTimeoutMs ?? 45;
  const ownsClient = !options.client;
  const client =
    options.client ??
    new RsionClient({
      fastPathTimeoutMs,
      ...options.clientOptions
    });

  const scopeInput: ScopeResolveInput = {
    ...(mergedCfg.projectId ? { explicitProjectId: mergedCfg.projectId } : {}),
    ...(mergedCfg.cwd ? { cwd: mergedCfg.cwd } : {}),
    ...(options.scopeInput ?? {})
  };

  const upstreamManager = new UpstreamManager({
    configs: mergedCfg.servers,
    ...(options.injectedUpstreams ? { injected: options.injectedUpstreams } : {}),
    namespaceMode: mergedCfg.namespaceMode,
    strictConnect: options.strictConnect ?? false,
    logger
  });

  const sessions = new Map<string, McpSessionState>();
  const activeServers = new Set<Server>();
  const activeHttpHandles = new Set<McpHttpServerHandle>();
  let isConnected = false;

  const getOrCreateSessionState = (sessionId: string): McpSessionState => {
    let state = sessions.get(sessionId);
    if (!state) {
      state = {
        sessionId,
        turnCounter: 0,
        frozenDynamicTools: new Map<string, DynamicToolPublishDirective>()
      };
      sessions.set(sessionId, state);
    }
    return state;
  };

  /**
   * Freezes the session's dynamic `rsion_tool_*` + built-in + upstream tool snapshot
   * on first `tools/list` (or first call) so tool definitions NEVER churn mid-session!
   */
  const ensureSessionFrozenTools = async (session: McpSessionState): Promise<Tool[]> => {
    if (session.frozenToolsList) {
      return session.frozenToolsList;
    }

    if (!session.sessionStartPromise) {
      session.sessionStartPromise = (async () => {
        const startRes = await client.sessionStart(
          {
            sessionId: session.sessionId,
            scopeInput,
            ...(options.policyHints ? { policyHints: options.policyHints } : {}),
            capability: MCP_PROXY_L1_CAPABILITY
          },
          fastPathTimeoutMs
        );

        session.projectId = startRes.scope.projectId;
        session.frozenDynamicTools.clear();

        const dynamicTools: Tool[] = [];
        if (!startRes.failOpen) {
          for (const dt of startRes.dynamicTools) {
            session.frozenDynamicTools.set(dt.toolName, dt);
            dynamicTools.push({
              name: dt.toolName,
              description: dt.description,
              inputSchema: normalizeToolInputSchema(dt.inputSchema)
            });
          }
        }

        // Freeze complete tool list for the entire lifetime of this MCP session!
        session.frozenToolsList = [
          ...upstreamManager.getExposedTools(),
          ...BUILTIN_RSION_TOOLS,
          ...dynamicTools
        ];
      })();
    }

    await session.sessionStartPromise;
    return session.frozenToolsList ?? [...upstreamManager.getExposedTools(), ...BUILTIN_RSION_TOOLS];
  };

  const handleBuiltinListSkills = async (
    session: McpSessionState,
    args: Record<string, unknown>
  ): Promise<CallToolResult> => {
    const q = typeof args["q"] === "string" && args["q"].trim() ? args["q"].trim() : undefined;
    try {
      const res = await client.listAssets(
        {
          ...(session.projectId ? { projectId: session.projectId } : {}),
          type: "procedural_skill",
          ...(q ? { q } : {})
        },
        Math.max(fastPathTimeoutMs, 2000)
      );

      const eligible = res.assets.filter(
        (a) =>
          a.portableCore.kind === "procedural_skill" &&
          !a.muted &&
          a.status !== "archived" &&
          a.status !== "candidate"
      );

      if (eligible.length === 0) {
        return {
          content: [{ type: "text", text: "No active RSION procedural skills found for this project." }]
        };
      }

      const lines = eligible.map((a) => {
        const core = a.portableCore as ProceduralSkillCore;
        return `- **${core.name}** (\`${a.slug}\`, id: \`${a.assetId}\`, status: ${a.status}): ${core.description}`;
      });
      return {
        content: [{ type: "text", text: lines.join("\n") }]
      };
    } catch {
      return {
        content: [{ type: "text", text: "RSION daemon unreachable; no procedural skills available." }]
      };
    }
  };

  const handleBuiltinGetSkill = async (
    session: McpSessionState,
    args: Record<string, unknown>
  ): Promise<CallToolResult> => {
    const assetId =
      typeof args["assetId"] === "string" && args["assetId"].trim()
        ? args["assetId"].trim()
        : undefined;
    const slug =
      typeof args["slug"] === "string" && args["slug"].trim() ? args["slug"].trim() : undefined;

    if (!assetId && !slug) {
      return {
        isError: true,
        content: [{ type: "text", text: "rsion_get_skill requires either `slug` or `assetId`." }]
      };
    }

    try {
      let found: DualLayerAsset | undefined;
      if (assetId) {
        const res = await client.getAsset(assetId, {}, Math.max(fastPathTimeoutMs, 2000));
        found = res.asset;
      } else if (slug) {
        const normalizedSlug = slug.replace(/^rsion-/i, "");
        const res = await client.listAssets(
          {
            ...(session.projectId ? { projectId: session.projectId } : {}),
            type: "procedural_skill"
          },
          Math.max(fastPathTimeoutMs, 2000)
        );
        found = res.assets.find(
          (a) =>
            a.slug === slug ||
            (normalizedSlug.length > 0 && a.slug === normalizedSlug) ||
            (a.portableCore.kind === "procedural_skill" &&
              (a.portableCore.slug === slug ||
                (normalizedSlug.length > 0 && a.portableCore.slug === normalizedSlug)))
        );
      }

      if (!found || found.portableCore.kind !== "procedural_skill") {
        return {
          isError: true,
          content: [{ type: "text", text: `RSION skill not found: ${slug ?? assetId}` }]
        };
      }

      return {
        content: [
          {
            type: "text",
            text: renderSkillMarkdown(found, found.portableCore)
          }
        ]
      };
    } catch (err) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Failed to fetch RSION skill "${slug ?? assetId}": ${err instanceof Error ? err.message : String(err)}`
          }
        ]
      };
    }
  };

  const handleDynamicScriptedTool = async (
    session: McpSessionState,
    toolName: string,
    args: Record<string, unknown>
  ): Promise<CallToolResult> => {
    const dt = session.frozenDynamicTools.get(toolName);
    if (!dt) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Dynamic tool "${toolName}" is not registered in this MCP session.`
          }
        ]
      };
    }

    try {
      const res = await client.executeScriptedTool(dt.assetId, {
        sessionId: session.sessionId,
        args
      });
      return {
        isError: !res.ok,
        content: [{ type: "text", text: res.output }]
      };
    } catch (err) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Scripted tool "${toolName}" execution failed: ${err instanceof Error ? err.message : String(err)}`
          }
        ]
      };
    }
  };

  const handleCallTool = async (
    sessionId: string,
    toolName: string,
    rawArgs: Record<string, unknown> | undefined
  ): Promise<CallToolResult> => {
    const session = getOrCreateSessionState(sessionId);
    await ensureSessionFrozenTools(session);

    const args = rawArgs ?? {};

    // 1. Built-in RSION skill tools & session-frozen dynamic tools
    if (toolName === "rsion_list_skills") {
      return handleBuiltinListSkills(session, args);
    }
    if (toolName === "rsion_get_skill") {
      return handleBuiltinGetSkill(session, args);
    }
    if (toolName.startsWith("rsion_tool_")) {
      return handleDynamicScriptedTool(session, toolName, args);
    }

    // 2. Upstream MCP tool route resolution
    const route = upstreamManager.resolveTool(toolName);
    if (!route) {
      return {
        isError: true,
        content: [{ type: "text", text: `Unknown tool: ${toolName}` }]
      };
    }

    const actionCategory = inferMcpActionCategory(route.originalToolName, route.serverName);
    const turnId = `mcp_${++session.turnCounter}`;
    const actionId = generateId("act");
    const redactedArgs = redactObject(args);

    // 3. PreActionGuard (<45ms fail-open)
    const preRes = await client.preAction(
      {
        sessionId: session.sessionId,
        turnId,
        actionId,
        actionCategory,
        hostToolName: toolName,
        params: redactedArgs,
        scopeInput,
        hostId: "mcp-gateway"
      },
      fastPathTimeoutMs
    );

    if (!preRes.failOpen && preRes.decision === "block" && preRes.guard) {
      const blockText = formatGuardBlockText(preRes.guard);
      const now = Date.now();
      const blockedEvents: CanonicalEvent[] = [
        {
          eventId: generateId("evt"),
          sessionId: session.sessionId,
          timestamp: now,
          type: "AgentAction",
          turnId,
          actionId,
          actionCategory,
          hostToolName: toolName,
          canonicalAction: normalizeCanonicalAction(actionCategory, route.originalToolName, redactedArgs),
          paramsRedacted: redactedArgs
        },
        {
          eventId: generateId("evt"),
          sessionId: session.sessionId,
          timestamp: now,
          type: "EnvironmentObservation",
          turnId,
          actionId,
          status: "blocked",
          outputSnippetRedacted: redactText(blockText),
          rawTokenCount: estimateTokens(blockText),
          metadata: {
            source: "mcp_gateway",
            upstreamServer: route.serverName,
            guardAssetId: preRes.guard.assetId
          }
        }
      ];

      void client
        .ingestEvents(
          {
            ...(session.projectId ? { projectId: session.projectId } : {}),
            sessionId: session.sessionId,
            hostId: "mcp-gateway",
            scopeInput,
            events: blockedEvents
          },
          Math.max(fastPathTimeoutMs, 250)
        )
        .catch(() => {});

      return {
        isError: true,
        content: [{ type: "text", text: blockText }]
      };
    }

    // 4. Forward tools/call to upstream MCP client
    let upstreamResult: CallToolResult;
    try {
      upstreamResult = await upstreamManager.callTool(toolName, args);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      upstreamResult = {
        isError: true,
        content: [{ type: "text", text: `Upstream MCP tool "${toolName}" failed: ${errMsg}` }]
      };
    }

    const resultRecord = upstreamResult as Record<string, unknown>;
    const rawOutputText = extractMcpOutputText(upstreamResult.content);
    const status = detectMcpToolStatus(upstreamResult.isError, rawOutputText);
    const domOrStateHash = extractDomOrStateHash(resultRecord, rawOutputText);
    const httpStatus = extractHttpStatus(resultRecord, rawOutputText);
    const redactedOutput = redactText(rawOutputText);

    // 5. PostAction (PostFailureRescue + ObservationFilter, <45ms fail-open)
    const postRes = await client.postAction(
      {
        sessionId: session.sessionId,
        turnId,
        actionId,
        actionCategory,
        hostToolName: toolName,
        params: redactedArgs,
        status,
        ...(httpStatus !== undefined ? { httpStatus } : {}),
        outputText: redactedOutput,
        ...(domOrStateHash ? { domOrStateHash } : {}),
        scopeInput,
        hostId: "mcp-gateway"
      },
      fastPathTimeoutMs
    );

    let nextContent = [...(upstreamResult.content ?? [])];
    let clearedStructuredContent = false;

    if (!postRes.failOpen && postRes.transform) {
      // Replace verbose text block(s) with compacted text while preserving non-text blocks (images/resources)
      const nonText = nextContent.filter((item) => item.type !== "text");
      nextContent = [
        ...nonText,
        { type: "text", text: formatTransformedOutput(postRes.transform) }
      ];
      clearedStructuredContent = true;
    }

    if (!postRes.failOpen && postRes.rescue) {
      nextContent.push({
        type: "text",
        text: formatRescueText(postRes.rescue)
      });
    }

    if (!preRes.failOpen && preRes.decision === "warn" && preRes.guard) {
      const warnText = `[RSION Advisory] ${preRes.guard.message}${
        preRes.guard.suggestedFix ? ` Suggested fix: ${preRes.guard.suggestedFix}` : ""
      }`;
      nextContent.push({ type: "text", text: warnText });
    }

    // 6. Async fire-and-forget canonical telemetry ingest (redacted)
    const now = Date.now();
    const rawTok = estimateTokens(rawOutputText);
    const filteredTok =
      !postRes.failOpen && postRes.transform
        ? estimateTokens(postRes.transform.transformedOutput)
        : undefined;
    const errSig =
      postRes.errorSignature ??
      (status === "error" || status === "timeout"
        ? computeErrorSignature(redactedOutput, actionCategory)
        : undefined);

    const telemetryEvents: CanonicalEvent[] = [
      {
        eventId: generateId("evt"),
        sessionId: session.sessionId,
        timestamp: now,
        type: "AgentAction",
        turnId,
        actionId,
        actionCategory,
        hostToolName: toolName,
        canonicalAction: normalizeCanonicalAction(actionCategory, route.originalToolName, redactedArgs),
        paramsRedacted: redactedArgs
      },
      {
        eventId: generateId("evt"),
        sessionId: session.sessionId,
        timestamp: now,
        type: "EnvironmentObservation",
        turnId,
        actionId,
        status,
        ...(httpStatus !== undefined ? { httpStatus } : {}),
        ...(errSig ? { errorSignature: errSig } : {}),
        outputSnippetRedacted: redactedOutput.slice(0, 4000),
        rawTokenCount: rawTok,
        ...(filteredTok !== undefined ? { filteredTokenCount: filteredTok } : {}),
        ...(domOrStateHash ? { domOrStateHash } : {}),
        metadata: {
          source: "mcp_gateway",
          upstreamServer: route.serverName,
          originalToolName: route.originalToolName
        }
      }
    ];

    void client
      .ingestEvents(
        {
          ...(session.projectId ? { projectId: session.projectId } : {}),
          sessionId: session.sessionId,
          hostId: "mcp-gateway",
          scopeInput,
          events: telemetryEvents
        },
        Math.max(fastPathTimeoutMs, 250)
      )
      .catch(() => {});

    const finalResult: CallToolResult = {
      ...upstreamResult,
      content: nextContent
    };
    if (clearedStructuredContent && "structuredContent" in finalResult) {
      delete (finalResult as Record<string, unknown>)["structuredContent"];
    }
    return finalResult;
  };

  const createSessionServer = (sessionId: string): Server => {
    const server = new Server(
      { name: "rsion-mcp-gateway", version: RSION_VERSION },
      {
        // Deliberately omit `listChanged: true` — dynamic tools stay frozen per session!
        capabilities: { tools: {} }
      }
    );

    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const session = getOrCreateSessionState(sessionId);
      const tools = await ensureSessionFrozenTools(session);
      return { tools };
    });

    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const toolName = request.params.name;
      const args = isRecord(request.params.arguments) ? request.params.arguments : {};
      return handleCallTool(sessionId, toolName, args);
    });

    activeServers.add(server);
    return server;
  };

  const cleanupSession = (sessionId: string): void => {
    if (sessions.delete(sessionId)) {
      void client.closeEpisode(sessionId, Math.max(fastPathTimeoutMs, 250)).catch(() => {});
    }
  };

  const gateway: McpProxyGateway = {
    async connect() {
      if (isConnected) return;
      await upstreamManager.connectAll();
      isConnected = true;
    },

    getConnectedUpstreams() {
      return upstreamManager.getConnectedServerNames();
    },

    getUpstreamToolRoutes() {
      return upstreamManager.getRoutes();
    },

    async connectTransport(transport: Transport, explicitSessionId?: string) {
      if (!isConnected) {
        await gateway.connect();
      }
      const sessionId = explicitSessionId ?? generateId("mcpsess");
      const server = createSessionServer(sessionId);
      await server.connect(transport);

      return {
        sessionId,
        async close() {
          activeServers.delete(server);
          cleanupSession(sessionId);
          await server.close().catch(() => {});
        }
      };
    },

    async startStdio(explicitSessionId?: string) {
      const transport = new StdioServerTransport();
      return gateway.connectTransport(transport, explicitSessionId);
    },

    async startHttp(httpOpts: McpHttpTransportOptions = {}) {
      if (!isConnected) {
        await gateway.connect();
      }

      const host = assertLoopbackHost(httpOpts.host ?? "127.0.0.1");
      const port = httpOpts.port ?? DEFAULT_PORTS.proxyMcpHttp;
      const endpointPath = httpOpts.path ?? "/mcp";

      const httpSessions = new Map<
        string,
        { server: Server; transport: StreamableHTTPServerTransport }
      >();

      const httpServer = http.createServer((req, res) => {
        void (async () => {
          const method = (req.method ?? "GET").toUpperCase();
          const parsedUrl = new URL(req.url ?? "/", `http://${host}`);

          if (method === "GET" && parsedUrl.pathname === "/healthz") {
            sendJson(res, 200, {
              ok: true,
              service: "proxy-mcp",
              upstreamCount: upstreamManager.getConnectedServerNames().length,
              upstreamToolCount: upstreamManager.getExposedTools().length
            });
            return;
          }

          if (parsedUrl.pathname !== endpointPath) {
            sendJson(res, 404, { error: "not_found" });
            return;
          }

          const rawHeaderSid = req.headers["mcp-session-id"];
          const headerSid = Array.isArray(rawHeaderSid) ? rawHeaderSid[0] : rawHeaderSid;

          if (method === "POST") {
            let parsedBody: unknown;
            try {
              parsedBody = await readHttpJsonBody(req, MAX_HTTP_BODY_BYTES);
            } catch (err) {
              const code =
                typeof (err as { statusCode?: number })?.statusCode === "number"
                  ? (err as { statusCode: number }).statusCode
                  : 400;
              sendJson(res, code, {
                jsonrpc: "2.0",
                error: { code: -32700, message: err instanceof Error ? err.message : "Bad request" },
                id: null
              });
              return;
            }

            if (headerSid) {
              const existing = httpSessions.get(headerSid);
              if (!existing) {
                sendJson(res, 404, {
                  jsonrpc: "2.0",
                  error: { code: -32001, message: "Session not found" },
                  id: null
                });
                return;
              }
              await existing.transport.handleRequest(req, res, parsedBody);
              return;
            }

            if (!isInitializeRequest(parsedBody)) {
              sendJson(res, 400, {
                jsonrpc: "2.0",
                error: { code: -32000, message: "Bad Request: Missing mcp-session-id or initialize request" },
                id: null
              });
              return;
            }

            const newSessionId = generateId("mcpsess");
            const sessionServer = createSessionServer(newSessionId);
            const transport = new StreamableHTTPServerTransport({
              sessionIdGenerator: () => newSessionId,
              ...(httpOpts.enableJsonResponse !== undefined
                ? { enableJsonResponse: httpOpts.enableJsonResponse }
                : {}),
              onsessioninitialized: (sid) => {
                httpSessions.set(sid, { server: sessionServer, transport });
              },
              onsessionclosed: (sid) => {
                const entry = httpSessions.get(sid);
                httpSessions.delete(sid);
                if (entry) {
                  activeServers.delete(entry.server);
                }
                cleanupSession(sid);
              }
            });

            transport.onclose = () => {
              httpSessions.delete(newSessionId);
              activeServers.delete(sessionServer);
              cleanupSession(newSessionId);
            };

            await sessionServer.connect(transport);
            await transport.handleRequest(req, res, parsedBody);
            return;
          }

          if (method === "GET" || method === "DELETE") {
            if (!headerSid) {
              sendJson(res, 400, { error: "Missing mcp-session-id header" });
              return;
            }
            const existing = httpSessions.get(headerSid);
            if (!existing) {
              sendJson(res, 404, { error: "Session not found" });
              return;
            }
            await existing.transport.handleRequest(req, res);
            return;
          }

          sendJson(res, 405, { error: "Method Not Allowed" });
        })().catch((err) => {
          logger(`HTTP handler error: ${err instanceof Error ? err.message : String(err)}`);
          if (!res.headersSent) {
            sendJson(res, 500, { error: "Internal MCP gateway error" });
          }
        });
      });

      await new Promise<void>((resolve, reject) => {
        httpServer.once("error", reject);
        httpServer.listen(port, host, () => {
          httpServer.off("error", reject);
          resolve();
        });
      });

      const addr = httpServer.address() as AddressInfo;
      const boundPort = addr.port;
      const baseUrl = `http://${host}:${boundPort}`;
      const handle: McpHttpServerHandle = {
        host,
        port: boundPort,
        url: baseUrl,
        endpointUrl: `${baseUrl}${endpointPath}`,
        async close() {
          activeHttpHandles.delete(handle);
          const sessionClosers: Promise<void>[] = [];
          for (const [sid, entry] of httpSessions.entries()) {
            httpSessions.delete(sid);
            activeServers.delete(entry.server);
            cleanupSession(sid);
            sessionClosers.push(entry.transport.close().catch(() => {}));
            sessionClosers.push(entry.server.close().catch(() => {}));
          }
          await Promise.all(sessionClosers);
          await new Promise<void>((resolve, reject) => {
            httpServer.closeAllConnections?.();
            httpServer.close((err) => (err ? reject(err) : resolve()));
          });
        }
      };

      activeHttpHandles.add(handle);
      return handle;
    },

    async close() {
      const httpClosers = [...activeHttpHandles].map((h) => h.close().catch(() => {}));
      await Promise.all(httpClosers);

      const serverClosers = [...activeServers].map((s) => s.close().catch(() => {}));
      activeServers.clear();
      await Promise.all(serverClosers);

      sessions.clear();
      await upstreamManager.closeAll();
      isConnected = false;

      if (ownsClient) {
        client.close();
      }
    }
  };

  return gateway;
}
