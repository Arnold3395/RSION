import { createLlmProxyServer, formatProxyEnvLines } from "@rsion/proxy-llm";
import { createMcpProxyGateway } from "@rsion/proxy-mcp";
import { loadRsionConfig } from "@rsion/storage";
import {
  getBoolFlag,
  getNumberFlag,
  getStringFlag,
  type ParsedCliArgs
} from "../args.js";
import { createCliClient, type ResolvedCliContext } from "../context.js";

function waitForShutdownSignal(): Promise<void> {
  return new Promise<void>((resolve) => {
    const onSignal = () => {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      resolve();
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
  });
}

/**
 * `rsion proxy [--port 19420] [--project <id>] [--json]`
 * Launches the L1 Transparent LLM API Proxy (OpenAI / Anthropic / Gemini) and prints exact
 * copy-paste `OPENAI_BASE_URL`, `ANTHROPIC_BASE_URL`, `GOOGLE_GEMINI_BASE_URL`, and Codex lines.
 */
export async function runProxyCommand(
  args: ParsedCliArgs,
  ctx: ResolvedCliContext
): Promise<number> {
  const cfg = loadRsionConfig(ctx.rsionHome);
  const port = getNumberFlag(args.flags, "port") ?? cfg.proxy.llmPort;
  const projectId = getStringFlag(args.flags, "project");
  const asJson = getBoolFlag(args.flags, "json");

  const client = createCliClient(ctx);
  const server = await createLlmProxyServer({
    host: "127.0.0.1",
    port,
    upstreams: cfg.proxy.upstreams,
    allowUpstreamHeaderOverride: cfg.security.allowProxyUpstreamHeaderOverride,
    ...(projectId ? { defaultProjectId: projectId } : {}),
    client,
    fastPathTimeoutMs: cfg.daemon.fastPathTimeoutMs
  });

  const envLines = formatProxyEnvLines(server.url);

  if (asJson) {
    ctx.json({
      ok: true,
      url: server.url,
      port: server.port,
      envLines
    });
  } else {
    ctx.out(`RSION Transparent LLM API Proxy listening on ${server.url}`);
    ctx.out("Copy-paste client BASE_URL environment variables:");
    ctx.out(`  OPENAI_BASE_URL=${envLines["OPENAI_BASE_URL"]}`);
    ctx.out(`  ANTHROPIC_BASE_URL=${envLines["ANTHROPIC_BASE_URL"]}`);
    ctx.out(`  GOOGLE_GEMINI_BASE_URL=${envLines["GOOGLE_GEMINI_BASE_URL"]}`);
    ctx.out(`  # Codex (~/.codex/config.toml): ${envLines["CODEX_OPENAI_BASE_URL"]}`);
    ctx.out("Press Ctrl+C to stop.");
  }

  await waitForShutdownSignal();
  await server.close();
  client.close();
  return 0;
}

/**
 * `rsion mcp-gateway [--config <path>] [--transport stdio|http] [--stdio] [--http] [--port 19422] [--project <id>]`
 * Launches the L1 Universal MCP Proxy Gateway.
 */
export async function runMcpGatewayCommand(
  args: ParsedCliArgs,
  ctx: ResolvedCliContext
): Promise<number> {
  const cfg = loadRsionConfig(ctx.rsionHome);
  const configPath = getStringFlag(args.flags, "config");
  const projectId = getStringFlag(args.flags, "project");
  const port = getNumberFlag(args.flags, "port") ?? cfg.proxy.mcpHttpPort;

  const transportFlag = getStringFlag(args.flags, "transport")?.toLowerCase();
  const isHttp =
    getBoolFlag(args.flags, "http") ||
    transportFlag === "http" ||
    transportFlag === "streamable-http";
  const isStdio = getBoolFlag(args.flags, "stdio") || !isHttp;

  const client = createCliClient(ctx);
  const gateway = createMcpProxyGateway({
    ...(configPath ? { configPath } : { loadDefaultConfig: true }),
    rsionHome: ctx.rsionHome,
    scopeInput: {
      ...(projectId ? { explicitProjectId: projectId } : {}),
      cwd: ctx.cwd
    },
    client,
    fastPathTimeoutMs: cfg.daemon.fastPathTimeoutMs,
    logger: (msg) => ctx.err(`[rsion-mcp-gateway] ${msg}`)
  });

  await gateway.connect();

  if (isStdio) {
    // Diagnostics MUST go strictly to stderr on stdio transport!
    ctx.err(
      `[rsion-mcp-gateway] stdio transport ready (upstreams: ${gateway.getConnectedUpstreams().join(", ") || "none"})`
    );
    await gateway.startStdio();
    await waitForShutdownSignal();
    await gateway.close();
    client.close();
    return 0;
  }

  const httpHandle = await gateway.startHttp({ host: "127.0.0.1", port });
  if (getBoolFlag(args.flags, "json")) {
    ctx.json({
      ok: true,
      transport: "http",
      endpointUrl: httpHandle.endpointUrl,
      upstreams: gateway.getConnectedUpstreams()
    });
  } else {
    ctx.out(`RSION Universal MCP Proxy Gateway listening on ${httpHandle.endpointUrl}`);
    ctx.out(`  Connected upstreams: ${gateway.getConnectedUpstreams().join(", ") || "none"}`);
    ctx.out("Press Ctrl+C to stop.");
  }

  await waitForShutdownSignal();
  await gateway.close();
  client.close();
  return 0;
}
