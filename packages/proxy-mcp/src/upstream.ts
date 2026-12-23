import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { RSION_VERSION } from "@rsion/uhal";
import type {
  InjectedUpstreamSpec,
  NamespaceMode,
  UpstreamServerConfig,
  UpstreamToolRoute
} from "./types.js";

const RESERVED_RSION_TOOLS = new Set(["rsion_list_skills", "rsion_get_skill"]);

interface ConnectedUpstream {
  name: string;
  client: Client;
  ownsClient: boolean;
  tools: Tool[];
}

function isReservedRsionToolName(name: string): boolean {
  return RESERVED_RSION_TOOLS.has(name) || name.startsWith("rsion_tool_");
}

function createTransportFromConfig(
  cfg: UpstreamServerConfig,
  logger: (msg: string) => void
): Transport {
  switch (cfg.transport) {
    case "stdio": {
      const transport = new StdioClientTransport({
        command: cfg.command,
        args: cfg.args,
        ...(cfg.env ? { env: cfg.env } : {}),
        ...(cfg.cwd ? { cwd: cfg.cwd } : {}),
        // Pipe child stderr and forward strictly to gateway stderr so stdout stays pure JSON-RPC
        stderr: "pipe"
      });
      if (transport.stderr) {
        transport.stderr.on("data", (chunk: Buffer | string) => {
          const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
          for (const line of text.split(/\r?\n/)) {
            if (line.trim()) {
              logger(`[upstream:${cfg.name}] ${line}`);
            }
          }
        });
      }
      return transport;
    }
    case "streamable-http": {
      return new StreamableHTTPClientTransport(
        new URL(cfg.url),
        cfg.headers ? { requestInit: { headers: cfg.headers } } : undefined
      );
    }
    case "sse": {
      return new SSEClientTransport(
        new URL(cfg.url),
        cfg.headers ? { requestInit: { headers: cfg.headers } } : undefined
      );
    }
  }
}

async function listAllToolsFromClient(client: Client): Promise<Tool[]> {
  const all: Tool[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const res = await client.listTools(cursor ? { cursor } : undefined);
    if (Array.isArray(res.tools)) {
      all.push(...res.tools);
    }
    cursor = res.nextCursor;
    pages += 1;
  } while (cursor && pages < 50);
  return all;
}

/**
 * Manages connections to multiple upstream MCP servers (`stdio`, `streamable-http`, `sse`,
 * or injected test clients/transports) and builds a collision-safe tool routing table.
 */
export class UpstreamManager {
  private readonly configs: UpstreamServerConfig[];
  private readonly injected: InjectedUpstreamSpec[];
  private readonly namespaceMode: NamespaceMode;
  private readonly strictConnect: boolean;
  private readonly logger: (msg: string) => void;
  private readonly connected = new Map<string, ConnectedUpstream>();
  private readonly routes = new Map<string, UpstreamToolRoute>();

  constructor(options: {
    configs: UpstreamServerConfig[];
    injected?: InjectedUpstreamSpec[];
    namespaceMode: NamespaceMode;
    strictConnect: boolean;
    logger: (msg: string) => void;
  }) {
    this.configs = options.configs;
    this.injected = options.injected ?? [];
    this.namespaceMode = options.namespaceMode;
    this.strictConnect = options.strictConnect;
    this.logger = options.logger;
  }

  async connectAll(): Promise<void> {
    // 1. Connect configured upstreams
    for (const cfg of this.configs) {
      if (!cfg.enabled) continue;
      try {
        const client = new Client(
          { name: "rsion-proxy-mcp", version: RSION_VERSION },
          { capabilities: {} }
        );
        const transport = createTransportFromConfig(cfg, this.logger);
        await client.connect(transport);
        const tools = await listAllToolsFromClient(client);
        this.connected.set(cfg.name, {
          name: cfg.name,
          client,
          ownsClient: true,
          tools
        });
      } catch (err) {
        const msg = `Failed to connect upstream MCP server "${cfg.name}": ${err instanceof Error ? err.message : String(err)}`;
        this.logger(msg);
        if (this.strictConnect) {
          throw new Error(msg);
        }
      }
    }

    // 2. Connect injected upstreams (pre-connected Client or custom Transport)
    for (const spec of this.injected) {
      try {
        let client: Client;
        let ownsClient: boolean;
        if (spec.client) {
          client = spec.client;
          ownsClient = false;
        } else if (spec.transport) {
          client = new Client(
            { name: "rsion-proxy-mcp", version: RSION_VERSION },
            { capabilities: {} }
          );
          await client.connect(spec.transport);
          ownsClient = true;
        } else {
          continue;
        }
        const tools = await listAllToolsFromClient(client);
        this.connected.set(spec.name, {
          name: spec.name,
          client,
          ownsClient,
          tools
        });
      } catch (err) {
        const msg = `Failed to connect injected upstream MCP server "${spec.name}": ${err instanceof Error ? err.message : String(err)}`;
        this.logger(msg);
        if (this.strictConnect) {
          throw new Error(msg);
        }
      }
    }

    this.rebuildRoutes();
  }

  private rebuildRoutes(): void {
    this.routes.clear();

    // Count how many upstream servers expose each raw tool name (for `namespaceMode: "auto"`)
    const nameOccurrences = new Map<string, number>();
    for (const upstream of this.connected.values()) {
      for (const tool of upstream.tools) {
        nameOccurrences.set(tool.name, (nameOccurrences.get(tool.name) ?? 0) + 1);
      }
    }

    for (const upstream of this.connected.values()) {
      for (const tool of upstream.tools) {
        const hasCollision =
          (nameOccurrences.get(tool.name) ?? 0) > 1 || isReservedRsionToolName(tool.name);

        let exposedName: string;
        if (this.namespaceMode === "always") {
          exposedName = `${upstream.name}__${tool.name}`;
        } else if (this.namespaceMode === "auto") {
          exposedName = hasCollision ? `${upstream.name}__${tool.name}` : tool.name;
        } else {
          // "none": keep raw name unless colliding with reserved RSION tool names or already taken
          if (isReservedRsionToolName(tool.name) || this.routes.has(tool.name)) {
            exposedName = `${upstream.name}__${tool.name}`;
          } else {
            exposedName = tool.name;
          }
        }

        const exposedTool: Tool = {
          ...tool,
          name: exposedName,
          description: tool.description
            ? `[${upstream.name}] ${tool.description}`
            : `[${upstream.name}] ${tool.name}`
        };

        this.routes.set(exposedName, {
          exposedName,
          serverName: upstream.name,
          originalToolName: tool.name,
          tool: exposedTool
        });
      }
    }
  }

  getConnectedServerNames(): string[] {
    return [...this.connected.keys()];
  }

  getRoutes(): UpstreamToolRoute[] {
    return [...this.routes.values()];
  }

  getExposedTools(): Tool[] {
    return [...this.routes.values()].map((r) => r.tool);
  }

  resolveTool(exposedName: string): UpstreamToolRoute | undefined {
    return this.routes.get(exposedName);
  }

  async callTool(
    exposedName: string,
    args: Record<string, unknown>
  ): Promise<CallToolResult> {
    const route = this.routes.get(exposedName);
    if (!route) {
      return {
        isError: true,
        content: [{ type: "text", text: `Unknown MCP tool: ${exposedName}` }]
      };
    }

    const upstream = this.connected.get(route.serverName);
    if (!upstream) {
      return {
        isError: true,
        content: [{ type: "text", text: `Upstream MCP server "${route.serverName}" is not connected` }]
      };
    }

    const res = await upstream.client.callTool({
      name: route.originalToolName,
      arguments: args
    });

    // Normalize both modern `CallToolResult` (`content` array) and legacy `toolResult` responses
    const record = res as Record<string, unknown>;
    if (Array.isArray(record["content"])) {
      return res as CallToolResult;
    }
    return {
      isError: record["isError"] === true,
      content: [
        {
          type: "text",
          text:
            typeof record["toolResult"] === "string"
              ? record["toolResult"]
              : JSON.stringify(record["toolResult"] ?? record)
        }
      ]
    };
  }

  async closeAll(): Promise<void> {
    const closePromises: Promise<void>[] = [];
    for (const upstream of this.connected.values()) {
      if (upstream.ownsClient) {
        closePromises.push(
          upstream.client.close().catch(() => {
            // Ignore shutdown errors on upstream transports
          })
        );
      }
    }
    await Promise.all(closePromises);
    this.connected.clear();
    this.routes.clear();
  }
}
