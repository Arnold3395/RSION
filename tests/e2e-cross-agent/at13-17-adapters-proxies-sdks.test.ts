import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { parse as parseToml } from "smol-toml";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  buildCodexHookCommand,
  installCodexHooks
} from "@rsion/adapter-codex";
import {
  createRsionPiExtension,
  installPiExtension,
  isPiExtensionInstalled
} from "@rsion/adapter-pi";
import { syncWorkspaceProjection } from "@rsion/projector";
import {
  countAnthropicCacheBreakpoints,
  createLlmProxyServer
} from "@rsion/proxy-llm";
import { createMcpProxyGateway } from "@rsion/proxy-mcp";
import { resolveProjectScope } from "@rsion/scope";
import {
  RsionClient,
  RsionToolBlockedError,
  createRsionMiddleware
} from "@rsion/sdk-ts";
import {
  DualLayerAssetSchema,
  computeErrorSignature,
  type PolicyKey
} from "@rsion/uhal";
import {
  MockPiHost,
  TestSandbox,
  createMockSqlMcpUpstream,
  createMockUpstreamLlmServer,
  httpJson,
  spawnAsync,
  waitForCondition,
  writeMockStdioPlaywrightServer
} from "./helpers.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");

function makePlaybookL0(
  projectId: string,
  id: string,
  statement: string,
  priority = 80
) {
  const now = Date.now();
  return DualLayerAssetSchema.parse({
    assetId: id,
    projectId,
    assetType: "playbook_delta",
    slug: id,
    nicheBucket: "playbook:commands",
    status: "proven",
    version: 1,
    policyKey: { projectId, authContext: "local_dev", sensitivityTier: "internal" },
    portableCore: {
      kind: "playbook_delta",
      entryKind: "empirical_invariant",
      section: "commands",
      statement,
      rationale: "Verified empirically",
      priority,
      tokenEstimate: 20,
      verifiedEvidenceRef: {
        episodeId: "ep_seed",
        verifierId: "cli_code_git",
        outcome: "verified_pass"
      }
    },
    confidence: 0.95,
    createdAt: now,
    updatedAt: now
  });
}

describe("E2E Acceptance Suite: AT-13 .. AT-17 (Codex+OTLP, Proxy-LLM Cache Proof, Proxy-MCP, Pi L4, TS & Python SDKs)", () => {
  const sandbox = new TestSandbox();

  afterEach(async () => {
    await sandbox.dispose();
  });

  it("AT-13: Codex CLI Hooks (hooks=true, smol-toml, PS5.1 curl.exe stdin/exit-0) + OTLP /v1/logs (.otlp_token isolation) + Worktree Projection", async () => {
    const { daemon, rsionHome } = await sandbox.startDaemon();
    const codexDir = sandbox.makeTempDir("rsion-at13-codex-");
    const repoDir = sandbox.makeTempDir("rsion-at13-repo-");
    const wtParent = sandbox.makeTempDir("rsion-at13-wt-");
    const wtDir = path.join(wtParent, "wt-branch");

    // 1. Install Codex hooks & verify smol-toml round-trip + [features] hooks=true + ingest-only .otlp_token
    const installed = installCodexHooks({
      codexDir,
      rsionHome,
      daemonPort: daemon.port,
      otlpPort: daemon.otlpPort,
      transport: "curl"
    });
    const tomlRaw = fs.readFileSync(installed.configTomlPath, "utf8");
    const parsedToml = parseToml(tomlRaw) as Record<string, unknown>;
    const features = parsedToml["features"] as Record<string, unknown>;
    expect(features["hooks"]).toBe(true);
    expect(features["codex_hooks"]).toBeUndefined();
    expect(tomlRaw).toContain(`http://127.0.0.1:${daemon.otlpPort}/v1/logs`);
    expect(tomlRaw).toContain(daemon.tokens.otlpToken);
    expect(tomlRaw).not.toContain(daemon.tokens.authToken);

    // Token isolation: .otlp_token rejected with 401 on control port 19421!
    const otlpOnControl = await httpJson({
      url: `${daemon.baseUrl}/v1/status`,
      token: daemon.tokens.otlpToken
    });
    expect(otlpOnControl.status).toBe(401);

    // 2. Empirically execute Windows PowerShell 5.1 hook wrapper with piped stdin against REAL rsiond!
    if (process.platform === "win32") {
      const psCmd = buildCodexHookCommand("PreToolUse", {
        transport: "curl",
        daemonPort: daemon.port,
        rsionHome,
        platform: "win32"
      });
      expect(psCmd).toContain("curl.exe");
      expect(psCmd).toContain("--max-time 0.045");
      expect(psCmd).toContain("'@-'");
      expect(psCmd).toContain("exit 0");

      const stdinJson = JSON.stringify({
        session_id: "at13-ps-sess",
        cwd: repoDir,
        tool_name: "bash",
        tool_input: { command: "git commit --no-verify -m bad" }
      });
      // Relax curl max-time strictly for this functional test so 24-fork parallel Vitest CPU contention never flakes it
      const functionalPsCmd = psCmd.replace("--max-time 0.045", "--max-time 2");
      const psRun = await spawnAsync(
        "powershell.exe",
        ["-NoProfile", "-Command", functionalPsCmd],
        {
          input: stdinJson,
          timeoutMs: 10_000
        }
      );
      expect(psRun.status).toBe(0);
      expect(psRun.stdout).toContain('"permissionDecision":"deny"');
    }

    // 3. POST Codex OTLP /v1/logs fixture with secret -> token/cache metrics stored & secret redacted!
    const otlpPayload = {
      resourceLogs: [
        {
          scopeLogs: [
            {
              logRecords: [
                {
                  timeUnixNano: String(Date.now() * 1_000_000),
                  attributes: [
                    { key: "event.name", value: { stringValue: "codex.sse_event" } },
                    { key: "conversation.id", value: { stringValue: "at13-otel-conv" } },
                    { key: "model", value: { stringValue: "gpt-5.4" } },
                    { key: "input_token_count", value: { intValue: "2000" } },
                    { key: "cached_token_count", value: { intValue: "1500" } },
                    { key: "output_token_count", value: { intValue: "300" } }
                  ]
                },
                {
                  timeUnixNano: String(Date.now() * 1_000_000),
                  attributes: [
                    { key: "event.name", value: { stringValue: "codex.user_prompt" } },
                    { key: "conversation.id", value: { stringValue: "at13-otel-conv" } },
                    {
                      key: "prompt",
                      value: { stringValue: "Deploy with key sk-proj-CodexOtlpSecret9876543210abcdef" }
                    }
                  ]
                },
                {
                  timeUnixNano: String(Date.now() * 1_000_000),
                  attributes: [
                    { key: "event.name", value: { stringValue: "codex.tool_result" } },
                    { key: "conversation.id", value: { stringValue: "at13-otel-conv" } },
                    { key: "call_id", value: { stringValue: "call_otlp_1" } },
                    { key: "tool_name", value: { stringValue: "shell" } },
                    { key: "success", value: { boolValue: true } },
                    { key: "output", value: { stringValue: "Tests passed ok" } }
                  ]
                }
              ]
            }
          ]
        }
      ]
    };

    const otlpRes = await httpJson<{ ingestedMetrics: number; ingestedEvents: number }>({
      url: `${daemon.otlpBaseUrl}/v1/logs`,
      token: daemon.tokens.otlpToken,
      body: otlpPayload
    });
    expect(otlpRes.status).toBe(200);
    expect(otlpRes.data.ingestedMetrics).toBe(1);

    await daemon.writeBuffer.drain(2000);
    const ep = daemon.store.getActiveEpisodeForSession("at13-otel-conv");
    expect(ep?.cachedTokens).toBe(1500);
    expect(ep?.rawTokens).toBe(2300);
    const evs = daemon.store.getEpisodeEvents(ep!.episodeId);
    expect(JSON.stringify(evs)).not.toContain("CodexOtlpSecret9876543210abcdef");

    // 4. Real Git worktree projection: AGENTS.md user text preserved byte-for-byte + <commonGitDir>/info/exclude updated + .gitignore untouched!
    execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, stdio: "ignore" });
    const gitignorePath = path.join(repoDir, ".gitignore");
    const origGitignore = "dist/\n";
    fs.writeFileSync(gitignorePath, origGitignore, "utf8");
    const agentsHeader = "# My Custom Team Guidelines\nDo NOT alter this paragraph.\n";
    fs.writeFileSync(path.join(repoDir, "AGENTS.md"), agentsHeader, "utf8");
    execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["worktree", "add", "-b", "feat/at13-wt", wtDir], { cwd: repoDir, stdio: "ignore" });

    const wtScope = resolveProjectScope({ cwd: wtDir }, { collectDriftAnchors: false });
    const l0Asset = makePlaybookL0(wtScope.projectId, "at13-l0", "Use pnpm --filter for targeted builds");
    const origWtAgents = fs.readFileSync(path.join(wtDir, "AGENTS.md"), "utf8");
    const origWtGitignore = fs.readFileSync(path.join(wtDir, ".gitignore"), "utf8");
    syncWorkspaceProjection({
      projectId: wtScope.projectId,
      workspaceRoot: wtDir,
      assets: [l0Asset],
      enableAgentsMd: true,
      createAgentsMdIfMissing: false
    });

    const wtAgents = fs.readFileSync(path.join(wtDir, "AGENTS.md"), "utf8");
    expect(wtAgents.startsWith(origWtAgents.trimEnd())).toBe(true);
    expect(wtAgents).toContain("<!-- RSION:START");
    expect(wtAgents).toContain("Use pnpm --filter for targeted builds");
    expect(fs.readFileSync(path.join(wtDir, ".gitignore"), "utf8")).toBe(origWtGitignore);
    // Common git dir's info/exclude (inside repoDir/.git/info/exclude!) received RSION entries!
    const commonExclude = fs.readFileSync(path.join(repoDir, ".git", "info", "exclude"), "utf8");
    expect(commonExclude).toContain(".agents/skills/rsion-*/");
  }, 45_000);

  it("AT-14: Transparent LLM Proxy (OpenAI Chat & Responses, Anthropic /v1/messages <=4 breakpoints & tool_result L1 skip, Gemini) against REAL rsiond — 3-turn full-prefix byte-equality + SQLite ledger replay + SSE TTFB & abort", async () => {
    const { daemon } = await sandbox.startDaemon();
    const upstream = await createMockUpstreamLlmServer();
    sandbox.trackCleanup(() => upstream.close());

    const projectId = "custom:at14-proxy-cache";
    const now = Date.now();
    const pk: PolicyKey = { projectId, authContext: "local_dev", sensitivityTier: "internal" };
    daemon.store.upsertProject({ projectId, resolverType: "explicit_tag", driftAnchors: {} });

    // Seed real L0 invariant, L1 + Rescue StrategyGene, AND declarative ObservationFilter in real SQLite!
    daemon.store.upsertAsset(
      makePlaybookL0(projectId, "at14-l0-v1", "AT14_LOCKED_L0_INVARIANT_V1", 90),
      { changeReason: "seed_l0" }
    );

    const errHeadline = "Error: EPERM_AT14_LOCKED_FILE while compiling dist";
    const hugeNoisyError = `${errHeadline}\n${Array.from({ length: 260 }, (_, i) => `VERBOSE_BUILD_NOISE_LINE_${i}`).join("\n")}`;
    const errSig = computeErrorSignature(errHeadline, "shell");
    const geminiErrSig = computeErrorSignature(JSON.stringify({ error: hugeNoisyError }), "shell");
    daemon.store.upsertAsset(
      DualLayerAssetSchema.parse({
        assetId: "at14-gene-1",
        projectId,
        assetType: "strategy_gene",
        slug: "at14-eperm-build-fix",
        nicheBucket: "shell:build",
        status: "proven",
        version: 1,
        policyKey: pk,
        portableCore: {
          kind: "strategy_gene",
          title: "Fix EPERM_AT14_LOCKED_FILE build error",
          summary: "Clear dist lock and rebuild cleanly with pnpm build",
          triggerCategories: ["shell"],
          triggerKeywords: ["build", "vitest", "eperm", "compile"],
          errorSignatures: [errSig, geminiErrSig],
          actionPolicy: {
            mode: "advise",
            rule: "Run pnpm clean before rebuilding on EPERM",
            verifiedFix: "pnpm clean && pnpm build"
          },
          verificationContract: { verifierIds: ["cli_code_git"], expectedSignal: "exit 0" }
        },
        confidence: 0.96,
        createdAt: now,
        updatedAt: now
      }),
      { changeReason: "seed_gene" }
    );

    daemon.store.upsertAsset(
      DualLayerAssetSchema.parse({
        assetId: "at14-obs-filter",
        projectId,
        assetType: "runtime_plugin",
        slug: "at14-strip-noise",
        nicheBucket: "plugin:obs",
        status: "active",
        version: 1,
        policyKey: pk,
        portableCore: {
          kind: "runtime_plugin",
          pluginKind: "observation_filter",
          title: "Drop noisy verbose compiler lines",
          description: "Strips VERBOSE_BUILD_NOISE lines from huge tool output",
          targetActionCategories: ["shell", "sql", "other", "mcp_tool"],
          matchRule: { minOutputTokens: 200 },
          filterPipeline: [
            { op: "drop_lines_matching", pattern: "VERBOSE_BUILD_NOISE" },
            { op: "truncate_max_tokens", maxTokens: 150 }
          ]
        },
        confidence: 0.95,
        createdAt: now,
        updatedAt: now
      }),
      { changeReason: "seed_filter" }
    );
    daemon.engine.invalidateProject(projectId);

    const proxy = await createLlmProxyServer({
      host: "127.0.0.1",
      port: 0,
      upstreams: {
        openai: `${upstream.url}/v1`,
        anthropic: upstream.url,
        gemini: upstream.url
      },
      fastPathTimeoutMs: 2000,
      clientOptions: {
        baseUrl: daemon.baseUrl,
        authToken: daemon.tokens.authToken,
        fastPathTimeoutMs: 2000
      }
    });
    sandbox.trackCleanup(() => proxy.close());

    // ---- 1. OpenAI Chat 3-Turn Streaming + Mid-Session L0 Mutation + Real SQLite Ledger Replay ----
    upstream.setHandler((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.flushHeaders();
      res.write(`data: ${JSON.stringify({ model: "gpt-4o", choices: [{ delta: { content: "Checking..." } }] })}\n\n`);
      res.write(
        `data: ${JSON.stringify({
          model: "gpt-4o",
          choices: [],
          usage: { prompt_tokens: 900, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 720 } }
        })}\n\n`
      );
      res.write("data: [DONE]\n\n");
      res.end();
    });

    const oaiHeaders = {
      "x-rsion-project": projectId,
      "x-rsion-session": "at14-oai-3turn",
      "accept-encoding": "gzip, br"
    };

    // Turn 1: NO system message (tests original-index fingerprinting before L0 insertion!)
    const t1 = await httpJson({
      url: `${proxy.url}/v1/openai/chat/completions`,
      headers: oaiHeaders,
      body: { model: "gpt-4o", stream: true, messages: [{ role: "user", content: "Fix vitest build compile error" }] }
    });
    expect(t1.status).toBe(200);
    const cap1 = upstream.captured[0]!;
    expect(cap1.headers["accept-encoding"]).toBe("identity");
    expect(Number(cap1.headers["content-length"])).toBe(Buffer.byteLength(cap1.rawBody, "utf8"));
    const fwd1 = cap1.bodyJson as { messages: Array<{ role: string; content: unknown }> };
    expect(fwd1.messages[0]!.role).toBe("system");
    expect(String(fwd1.messages[0]!.content)).toContain("AT14_LOCKED_L0_INVARIANT_V1");
    // Single `<rsion_context>` wrapper (no double-wrapping with real `@rsion/core`!)
    const u1Text = String(fwd1.messages[1]!.content);
    expect(u1Text.match(/<rsion_context>/g)?.length).toBe(1);

    // Insert a BRAND-NEW higher-priority L0 asset mid-session + invalidate hot index!
    daemon.store.upsertAsset(
      makePlaybookL0(projectId, "at14-l0-v2-mid", "MID_SESSION_L0_MUST_NOT_APPEAR_IN_LOCKED_SESSION", 100),
      { changeReason: "mid_session_l0" }
    );
    daemon.engine.invalidateProject(projectId);

    // Turn 2: Client resends UNDECORATED Turn 1 user + assistant tool_call + noisy failing tool output
    const t2 = await httpJson({
      url: `${proxy.url}/v1/openai/chat/completions`,
      headers: oaiHeaders,
      body: {
        model: "gpt-4o",
        stream: true,
        messages: [
          { role: "user", content: "Fix vitest build compile error" },
          {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "call_1", type: "function", function: { name: "bash", arguments: '{"command":"pnpm build"}' } }]
          },
          { role: "tool", tool_call_id: "call_1", content: hugeNoisyError }
        ]
      }
    });
    expect(t2.status).toBe(200);
    const fwd2 = upstream.captured[1]!.bodyJson as { messages: Array<{ role: string; content: unknown }> };
    // FULL-PREFIX BYTE-EQUALITY: Turn 2 messages[0..1] === Turn 1 messages[0..1]
    expect(JSON.stringify(fwd2.messages.slice(0, 2))).toBe(JSON.stringify(fwd1.messages));
    expect(String(fwd2.messages[0]!.content)).not.toContain("MID_SESSION_L0_MUST_NOT_APPEAR");
    // Tool output compacted by real ObservationFilter AND rescued by real PostFailureRescue!
    const tool2Text = String(fwd2.messages[3]!.content);
    expect(tool2Text).not.toContain("VERBOSE_BUILD_NOISE_LINE_150");
    expect(tool2Text).toContain("<rsion_rescue>");
    expect(tool2Text).toContain("pnpm clean && pnpm build");

    // Persist to REAL SQLite `proxy_decorations` and wipe local LRU cache to prove DB-backed ledger replay!
    await waitForCondition(async () => {
      await daemon.writeBuffer.drain(500);
      const row = daemon.store.db
        .prepare("SELECT COUNT(*) AS cnt FROM proxy_decorations WHERE session_id = ?")
        .get("at14-oai-3turn") as { cnt: number };
      return row.cnt >= 2;
    });
    proxy.clearLocalLedger();

    // Turn 3: Client resends UNDECORATED history + giant raw Turn 2 tool output + new user turn
    const t3 = await httpJson({
      url: `${proxy.url}/v1/openai/chat/completions`,
      headers: oaiHeaders,
      body: {
        model: "gpt-4o",
        stream: true,
        messages: [
          { role: "user", content: "Fix vitest build compile error" },
          {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "call_1", type: "function", function: { name: "bash", arguments: '{"command":"pnpm build"}' } }]
          },
          { role: "tool", tool_call_id: "call_1", content: hugeNoisyError },
          { role: "assistant", content: "Cleaning and rebuilding." },
          { role: "user", content: "Re-run vitest build compile check" }
        ]
      }
    });
    expect(t3.status).toBe(200);
    const fwd3 = upstream.captured[2]!.bodyJson as { messages: Array<{ role: string; content: unknown }> };
    // FULL-PREFIX BYTE-EQUALITY: Turn 3 messages[0..3] === Turn 2 messages[0..3] (from real SQLite ledger!)
    expect(JSON.stringify(fwd3.messages.slice(0, 4))).toBe(JSON.stringify(fwd2.messages));
    // Filtered tool output stayed filtered on Turn 3!
    expect(String(fwd3.messages[3]!.content)).not.toContain("VERBOSE_BUILD_NOISE_LINE_150");
    // Per-session L1 de-dup suppressed repeat injection on Turn 3!
    expect(String(fwd3.messages[5]!.content)).toBe("Re-run vitest build compile check");

    // Verify usage telemetry ingested into REAL rsion.db!
    await waitForCondition(async () => {
      await daemon.writeBuffer.drain(500);
      const ep = daemon.store.getActiveEpisodeForSession("at14-oai-3turn");
      if (!ep) return false;
      const evs = daemon.store.getEpisodeEvents(ep.episodeId);
      return evs.some((e) => e.type === "EnvironmentObservation" && e.metadata?.["cachedTokens"] === 720);
    });

    // ---- 2. OpenAI Responses API (/v1/openai/responses) ----
    upstream.setHandler((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "resp_at14_1", model: "gpt-5.4", usage: { input_tokens: 400, output_tokens: 20 } }));
    });
    const rResp = await httpJson({
      url: `${proxy.url}/v1/openai/responses`,
      headers: { "x-rsion-project": projectId, "x-rsion-session": "at14-responses" },
      body: { model: "gpt-5.4", instructions: "Base", input: "Fix vitest build" }
    });
    expect(rResp.status).toBe(200);
    const fwdResp = upstream.captured[upstream.captured.length - 1]!.bodyJson as {
      instructions: string;
      input: Array<{ role: string; content: Array<{ type: string; text: string }> }>;
    };
    expect(fwdResp.instructions).toContain("AT14_LOCKED_L0_INVARIANT_V1");
    expect(Array.isArray(fwdResp.input)).toBe(true);

    // ---- 3. Anthropic Messages (/v1/anthropic/v1/messages): NO /v1/v1/, <=4 breakpoints, tool_result-only L1 skip ----
    const anthHeaders = {
      "x-rsion-project": projectId,
      "x-rsion-session": "at14-anth-3turn",
      "x-api-key": "sk-ant-test-key",
      "anthropic-version": "2023-06-01"
    };
    const anthT1 = {
      model: "claude-sonnet-4-6",
      tools: [{ name: "Bash", input_schema: { type: "object" }, cache_control: { type: "ephemeral" } }],
      system: [{ type: "text", text: "You are Claude.", cache_control: { type: "ephemeral" } }],
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Ctx", cache_control: { type: "ephemeral" } },
            { type: "text", text: "Fix vitest build compile error", cache_control: { type: "ephemeral" } }
          ]
        }
      ]
    };
    await httpJson({ url: `${proxy.url}/v1/anthropic/v1/messages`, headers: anthHeaders, body: anthT1 });
    const anthCap1 = upstream.captured[upstream.captured.length - 1]!;
    expect(anthCap1.url).toBe("/v1/messages"); // NEVER /v1/v1/messages!
    const anthFwd1 = anthCap1.bodyJson as Record<string, unknown>;
    expect(countAnthropicCacheBreakpoints(anthFwd1)).toBe(4);

    // Turn 2: tool_result-only user turn SKIPS L1 while decorating tool_result
    const anthT2 = {
      ...anthT1,
      messages: [
        anthT1.messages[0],
        { role: "assistant", content: [{ type: "tool_use", id: "tu_a1", name: "Bash", input: { command: "pnpm build" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_a1", is_error: true, content: hugeNoisyError }] }
      ]
    };
    await httpJson({ url: `${proxy.url}/v1/anthropic/v1/messages`, headers: anthHeaders, body: anthT2 });
    const anthFwd2 = upstream.captured[upstream.captured.length - 1]!.bodyJson as {
      messages: Array<{ role: string; content: Array<Record<string, unknown>> }>;
    };
    expect(countAnthropicCacheBreakpoints(anthFwd2 as unknown as Record<string, unknown>)).toBe(4);
    expect(JSON.stringify(anthFwd2.messages.slice(0, 1))).toBe(JSON.stringify((anthFwd1["messages"] as unknown[])));
    expect(JSON.stringify(anthFwd2.messages[2]!.content)).not.toContain("<rsion_context>");
    expect(JSON.stringify(anthFwd2.messages[2]!.content)).toContain("<rsion_rescue>");

    // ---- 4. Gemini (/v1/gemini/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse) ----
    const gemPath = "/v1/gemini/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse";
    const gemHeaders = { "x-rsion-project": projectId, "x-rsion-session": "at14-gem-2turn" };
    await httpJson({
      url: `${proxy.url}${gemPath}`,
      headers: gemHeaders,
      body: {
        systemInstruction: { parts: [{ text: "Gemini base" }] },
        contents: [{ role: "user", parts: [{ text: "Fix vitest build compile error" }] }]
      }
    });
    const gemFwd1 = upstream.captured[upstream.captured.length - 1]!.bodyJson as {
      systemInstruction: { parts: Array<{ text: string }> };
      contents: unknown[];
    };
    expect(gemFwd1.systemInstruction.parts[1]!.text).toContain("AT14_LOCKED_L0_INVARIANT_V1");

    await httpJson({
      url: `${proxy.url}${gemPath}`,
      headers: gemHeaders,
      body: {
        systemInstruction: { parts: [{ text: "Gemini base" }] },
        contents: [
          { role: "user", parts: [{ text: "Fix vitest build compile error" }] },
          { role: "model", parts: [{ functionCall: { name: "bash", args: { command: "pnpm build" } } }] },
          {
            role: "user",
            parts: [{ functionResponse: { name: "bash", response: { error: hugeNoisyError } } }]
          }
        ]
      }
    });
    const gemFwd2 = upstream.captured[upstream.captured.length - 1]!.bodyJson as {
      contents: Array<{ parts: Array<Record<string, unknown>> }>;
    };
    expect(JSON.stringify(gemFwd2.contents.slice(0, 1))).toBe(JSON.stringify(gemFwd1.contents));
    expect(typeof (gemFwd2.contents[2]!.parts[0]!["functionResponse"] as Record<string, unknown>)["response"]).toBe("object");
    expect(String(gemFwd2.contents[2]!.parts[1]!["text"])).toContain("<rsion_rescue>");

    // ---- 5. Zero-buffering SSE TTFB & downstream abort propagation ----
    upstream.setHandler((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.flushHeaders();
      res.write('data: {"chunk":1}\n\n');
      const timer = setTimeout(() => {
        if (!res.destroyed && !res.writableEnded) {
          res.write('data: {"chunk":2}\n\n');
          res.end();
        }
      }, 150);
      res.on("close", () => clearTimeout(timer));
    });

    const abortsBefore = upstream.abortedCount();
    const ttfbStart = performance.now();
    let ttfbMs = 999;
    await new Promise<void>((resolve) => {
      const u = new URL(`${proxy.url}/v1/openai/chat/completions`);
      const bodyBuf = Buffer.from(
        JSON.stringify({ model: "gpt-4o", stream: true, messages: [{ role: "user", content: "abort stream" }] }),
        "utf8"
      );
      const req = http.request(
        {
          hostname: u.hostname,
          port: u.port,
          path: u.pathname,
          method: "POST",
          headers: { "content-type": "application/json", "content-length": String(bodyBuf.byteLength) }
        },
        (res) => {
          res.once("data", () => {
            ttfbMs = performance.now() - ttfbStart;
            req.destroy();
            resolve();
          });
        }
      );
      req.on("error", () => resolve());
      req.end(bodyBuf);
    });
    expect(ttfbMs).toBeLessThan(100);
    await waitForCondition(() => upstream.abortedCount() > abortsBefore, 1000);
    expect(upstream.abortedCount()).toBeGreaterThan(abortsBefore);
  }, 45_000);

  it("AT-15: Universal MCP Proxy Gateway (stdio Playwright + StreamableHTTP SQL) against REAL rsiond — frozen dynamic tools, ScriptedTool exec, Guard, Rescue, ObservationFilter", async () => {
    const { daemon } = await sandbox.startDaemon();
    const tmpDir = sandbox.makeTempDir("rsion-at15-mcp-");
    const stdioScript = writeMockStdioPlaywrightServer(tmpDir);
    const sqlUpstream = await createMockSqlMcpUpstream();
    sandbox.trackCleanup(() => sqlUpstream.close());

    const projectId = "custom:at15-mcp";
    const now = Date.now();
    const pk: PolicyKey = { projectId, authContext: "local_dev", sensitivityTier: "internal" };
    daemon.store.upsertProject({ projectId, resolverType: "explicit_tag", driftAnchors: {} });

    // Seed real ScriptedTool (`node --version`), SQL rescue gene, and DOM ObservationFilter into REAL rsion.db!
    daemon.store.upsertAsset(
      DualLayerAssetSchema.parse({
        assetId: "at15-tool-1",
        projectId,
        assetType: "procedural_skill",
        slug: "check-runtime-node",
        nicheBucket: "skill:runtime",
        status: "scripted_tool",
        version: 1,
        policyKey: pk,
        portableCore: {
          kind: "procedural_skill",
          name: "Check Node Runtime",
          slug: "check-runtime-node",
          description: "Returns active Node version deterministically",
          whenToUse: ["Verify Node version"],
          steps: [
            { stepId: "step_1", order: 1, title: "Check", instruction: "Run node --version" },
            { stepId: "step_2", order: 2, title: "Verify", instruction: "Confirm >= v22" }
          ],
          verificationChecklist: ["Prints v22+"],
          scriptedToolSpec: {
            toolName: "rsion_tool_check_node",
            description: "Print Node runtime version",
            inputSchema: { type: "object", properties: {} },
            runnerType: "argv_command",
            argvTemplate: ["node", "--version"],
            timeoutMs: 5000
          }
        },
        confidence: 0.99,
        createdAt: now,
        updatedAt: now
      }),
      { changeReason: "seed_tool_1" }
    );

    daemon.store.upsertAsset(
      DualLayerAssetSchema.parse({
        assetId: "at15-sql-rescue",
        projectId,
        assetType: "strategy_gene",
        slug: "fix-missing-users-table",
        nicheBucket: "sql:schema",
        status: "proven",
        version: 1,
        policyKey: pk,
        portableCore: {
          kind: "strategy_gene",
          title: "Query app_users instead of missing_users",
          summary: "Schema uses app_users table name",
          triggerCategories: ["sql"],
          errorSignatures: [computeErrorSignature("SQLITE_ERROR: no such table: missing_users", "sql")],
          actionPolicy: {
            mode: "advise",
            rule: "Use table app_users",
            verifiedFix: "SELECT * FROM app_users"
          },
          verificationContract: { verifierIds: ["mcp_api_sql"], expectedSignal: "OK rows" }
        },
        confidence: 0.95,
        createdAt: now,
        updatedAt: now
      }),
      { changeReason: "seed_sql_rescue" }
    );

    daemon.store.upsertAsset(
      DualLayerAssetSchema.parse({
        assetId: "at15-dom-filter",
        projectId,
        assetType: "runtime_plugin",
        slug: "compact-dom-noise",
        nicheBucket: "plugin:dom",
        status: "active",
        version: 1,
        policyKey: pk,
        portableCore: {
          kind: "runtime_plugin",
          pluginKind: "observation_filter",
          title: "Compact verbose Playwright DOM snapshots",
          description: "Drops wrapper div noise lines keeping buttons and hash",
          targetActionCategories: ["browser_gui"],
          matchRule: { minOutputTokens: 200 },
          filterPipeline: [
            { op: "drop_lines_matching", pattern: "VERBOSE_DOM_WRAPPER_DIV_NOISE_ELEMENT_" }
          ]
        },
        confidence: 0.95,
        createdAt: now,
        updatedAt: now
      }),
      { changeReason: "seed_dom_filter" }
    );
    daemon.engine.invalidateProject(projectId);

    const gateway = createMcpProxyGateway({
      config: {
        namespaceMode: "auto",
        projectId,
        servers: [
          { name: "playwright", transport: "stdio", command: process.execPath, args: [stdioScript] },
          { name: "postgres", transport: "streamable-http", url: sqlUpstream.endpointUrl }
        ]
      },
      strictConnect: true,
      fastPathTimeoutMs: 2000,
      clientOptions: {
        baseUrl: daemon.baseUrl,
        authToken: daemon.tokens.authToken,
        fastPathTimeoutMs: 2000
      },
      logger: () => {}
    });
    sandbox.trackCleanup(() => gateway.close());
    await gateway.connect();

    const httpHandle = await gateway.startHttp({ host: "127.0.0.1", port: 0, enableJsonResponse: true });

    // Session 1 connects over real StreamableHTTP
    const c1 = new Client({ name: "at15-host-1", version: "1.0.0" }, { capabilities: {} });
    await c1.connect(new StreamableHTTPClientTransport(new URL(httpHandle.endpointUrl)));
    sandbox.trackCleanup(() => c1.close().catch(() => {}));

    const l1 = await c1.listTools();
    const names1 = l1.tools.map((t) => t.name);
    expect(names1).toContain("browser_snapshot");
    expect(names1).toContain("sql_query");
    expect(names1).toContain("playwright__status");
    expect(names1).toContain("postgres__status");
    expect(names1).toContain("rsion_get_skill");
    expect(names1).toContain("rsion_tool_check_node");

    // Promote a 2nd scripted_tool MID-SESSION in real daemon!
    daemon.store.upsertAsset(
      DualLayerAssetSchema.parse({
        assetId: "at15-tool-2",
        projectId,
        assetType: "procedural_skill",
        slug: "second-promoted-tool",
        nicheBucket: "skill:runtime",
        status: "scripted_tool",
        version: 1,
        policyKey: pk,
        portableCore: {
          kind: "procedural_skill",
          name: "Second Tool",
          slug: "second-promoted-tool",
          description: "Promoted mid-session",
          whenToUse: ["Next session only"],
          steps: [
            { stepId: "step_1", order: 1, title: "S1", instruction: "Run step one" },
            { stepId: "step_2", order: 2, title: "S2", instruction: "Run step two" }
          ],
          verificationChecklist: ["ok"],
          scriptedToolSpec: {
            toolName: "rsion_tool_second_promoted",
            description: "Promoted mid-session tool",
            inputSchema: { type: "object", properties: {} },
            runnerType: "argv_command",
            argvTemplate: ["node", "--version"],
            timeoutMs: 5000
          }
        },
        confidence: 0.99,
        createdAt: now + 1,
        updatedAt: now + 1
      }),
      { changeReason: "mid_session_promote" }
    );
    daemon.engine.invalidateProject(projectId);

    // Session 1 stays 100% FROZEN; Session 2 sees the newly promoted tool!
    const l1Again = await c1.listTools();
    expect(l1Again.tools.map((t) => t.name)).toEqual(names1);
    expect(l1Again.tools.map((t) => t.name)).not.toContain("rsion_tool_second_promoted");

    const c2 = new Client({ name: "at15-host-2", version: "1.0.0" }, { capabilities: {} });
    await c2.connect(new StreamableHTTPClientTransport(new URL(httpHandle.endpointUrl)));
    sandbox.trackCleanup(() => c2.close().catch(() => {}));
    const l2 = await c2.listTools();
    expect(l2.tools.map((t) => t.name)).toContain("rsion_tool_second_promoted");

    // Execute real ScriptedTool (`node --version`) via MCP gateway!
    const execRes = await c1.callTool({ name: "rsion_tool_check_node", arguments: {} });
    expect(execRes.isError).not.toBe(true);
    expect(JSON.stringify(execRes.content)).toMatch(/v\d+\.\d+/);

    // PreActionGuard blocks destructive SQL before upstream is called!
    const callsBefore = sqlUpstream.receivedCalls.length;
    const blocked = await c1.callTool({ name: "sql_query", arguments: { sql: "DROP DATABASE prod;" } });
    expect(blocked.isError).toBe(true);
    expect(JSON.stringify(blocked.content)).toContain("CONST_NO_FORCE_DESTRUCTIVE");
    expect(sqlUpstream.receivedCalls.length).toBe(callsBefore);

    // PostFailureRescue on simulated SQL error
    const rescued = await c1.callTool({ name: "sql_query", arguments: { sql: "SELECT * FROM missing_users" } });
    expect(rescued.isError).toBe(true);
    expect(JSON.stringify(rescued.content)).toContain("SELECT * FROM app_users");

    // ObservationFilter compacts noisy Playwright DOM output, preserves PNG image, clears structuredContent, persists telemetry!
    const domRes = await c1.callTool({ name: "browser_snapshot", arguments: { url: "https://shop.example.com" } });
    const domContent = domRes.content as Array<{ type: string; text?: string }>;
    expect(domContent.some((b) => b.type === "image")).toBe(true);
    const textBlock = domContent.find((b) => b.type === "text")!.text!;
    expect(textBlock).toContain("BUTTON: Submit Order #0");
    expect(textBlock).not.toContain("VERBOSE_DOM_WRAPPER_DIV_NOISE_ELEMENT_");
    expect(textBlock).toContain("[rsion_snapshot_ref:");
    expect((domRes as Record<string, unknown>)["structuredContent"]).toBeUndefined();

    await waitForCondition(async () => {
      await daemon.writeBuffer.drain(500);
      const rows = daemon.store.db
        .prepare("SELECT payload_json FROM events WHERE type = 'EnvironmentObservation'")
        .all() as Array<{ payload_json: string }>;
      return rows.some((r) => r.payload_json.includes("dom_e2e_9911"));
    });
  }, 45_000);

  it("AT-16: Pi L4 Extension E2E against REAL rsiond — frozen session_start tools, byte-stable L0, de-duped L1 + compact reset, powershell->shell guard, structuredContent=undefined, pathToFileURL installer", async () => {
    const { daemon } = await sandbox.startDaemon();
    const workspace = sandbox.makeTempDir("rsion-at16-ws-");
    const piAgentDir = sandbox.makeTempDir("rsion-at16-pi-");
    const scope = resolveProjectScope({ cwd: workspace }, { collectDriftAnchors: false });
    const projectId = scope.projectId;
    const now = Date.now();
    const pk: PolicyKey = { projectId, authContext: "local_dev", sensitivityTier: "internal" };

    daemon.store.upsertProject({ projectId, resolverType: scope.resolverType, workspaceRoot: workspace, driftAnchors: {} });
    daemon.store.upsertAsset(makePlaybookL0(projectId, "at16-l0", "PI_LOCKED_L0_INVARIANT"), { changeReason: "seed" });
    daemon.store.upsertAsset(
      DualLayerAssetSchema.parse({
        assetId: "at16-gene",
        projectId,
        assetType: "strategy_gene",
        slug: "pi-build-gene",
        nicheBucket: "shell:build",
        status: "proven",
        version: 1,
        policyKey: pk,
        portableCore: {
          kind: "strategy_gene",
          title: "Pi build test gene",
          summary: "Always build before testing in monorepo",
          triggerCategories: ["shell"],
          triggerKeywords: ["monorepo", "vitest", "compile"],
          errorSignatures: [computeErrorSignature("ERR_PI_BUILD_FAIL", "shell")],
          actionPolicy: { mode: "advise", rule: "Build first", verifiedFix: "pnpm build && vitest run" },
          verificationContract: { verifierIds: ["cli_code_git"], expectedSignal: "exit code 0" }
        },
        confidence: 0.95,
        createdAt: now,
        updatedAt: now
      }),
      { changeReason: "seed" }
    );
    daemon.store.upsertAsset(
      DualLayerAssetSchema.parse({
        assetId: "at16-tool",
        projectId,
        assetType: "procedural_skill",
        slug: "pi-node-ver",
        nicheBucket: "skill:env",
        status: "scripted_tool",
        version: 1,
        policyKey: pk,
        portableCore: {
          kind: "procedural_skill",
          name: "Pi Node Version",
          slug: "pi-node-ver",
          description: "Prints Node version",
          whenToUse: ["Check runtime"],
          steps: [
            { stepId: "step_1", order: 1, title: "Check", instruction: "Run node --version" },
            { stepId: "step_2", order: 2, title: "Verify", instruction: "Confirm >=22" }
          ],
          verificationChecklist: ["ok"],
          scriptedToolSpec: {
            toolName: "rsion_tool_pi_ver",
            description: "Print Node version",
            inputSchema: { type: "object", properties: {} },
            runnerType: "argv_command",
            argvTemplate: ["node", "--version"],
            timeoutMs: 5000
          }
        },
        confidence: 0.99,
        createdAt: now,
        updatedAt: now
      }),
      { changeReason: "seed" }
    );
    daemon.engine.invalidateProject(projectId);

    const host = new MockPiHost();
    const ext = createRsionPiExtension({
      clientOptions: { baseUrl: daemon.baseUrl, authToken: daemon.tokens.authToken, fastPathTimeoutMs: 2000 }
    });
    ext(host.api);
    const ctx = host.makeContext("at16-pi-sess", workspace);

    // 1. session_start registers rsion_get_skill + frozen rsion_tool_pi_ver ONCE
    await host.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
    expect(host.tools.has("rsion_get_skill")).toBe(true);
    expect(host.tools.has("rsion_tool_pi_ver")).toBe(true);
    const regCountAtStart = host.registerToolCalls;

    // 2. before_agent_start injects byte-identical locked L0 even if a new L0 asset is inserted mid-session!
    const ba1 = await host.emit<{ systemPrompt?: string }>(
      "before_agent_start",
      { type: "before_agent_start", prompt: "hi", systemPrompt: "Base Pi Sys" },
      ctx
    );
    expect(ba1?.systemPrompt).toContain("PI_LOCKED_L0_INVARIANT");

    daemon.store.upsertAsset(makePlaybookL0(projectId, "at16-l0-mid", "MUST_NOT_BREAK_PI_L0", 100), { changeReason: "mid" });
    daemon.engine.invalidateProject(projectId);
    const ba2 = await host.emit<{ systemPrompt?: string }>(
      "before_agent_start",
      { type: "before_agent_start", prompt: "turn 2", systemPrompt: "Base Pi Sys" },
      ctx
    );
    expect(ba2?.systemPrompt).toBe(ba1?.systemPrompt);
    expect(host.registerToolCalls).toBe(regCountAtStart); // Zero mid-session registerTool calls!

    // 3. input appends single-wrapped L1 on turn 1, de-dups on turn 2, re-enables after session_compact!
    const in1 = await host.emit<{ action: string; text?: string }>(
      "input",
      { type: "input", text: "Fix monorepo vitest compile" },
      ctx
    );
    expect(in1.action).toBe("transform");
    expect(in1.text?.match(/<rsion_context>/g)?.length).toBe(1);

    const in2 = await host.emit<{ action: string }>(
      "input",
      { type: "input", text: "Fix monorepo vitest compile" },
      ctx
    );
    expect(in2.action).toBe("continue");

    await host.emit("session_compact", { type: "session_compact" }, ctx);
    const in3 = await host.emit<{ action: string; text?: string }>(
      "input",
      { type: "input", text: "Fix monorepo vitest compile" },
      ctx
    );
    expect(in3.action).toBe("transform");

    // 4. tool_call maps powershell -> shell & blocks Constitution violation
    const tcBlock = await host.emit<{ block?: boolean; reason?: string }>(
      "tool_call",
      { type: "tool_call", toolCallId: "tc1", toolName: "powershell", input: { command: "git commit --no-verify" } },
      ctx
    );
    expect(tcBlock?.block).toBe(true);

    // 5. tool_result appends rescue AND explicitly clears structuredContent: undefined!
    const tr = await host.emit<{ content?: Array<{ type: string; text?: string }>; structuredContent?: unknown }>(
      "tool_result",
      {
        type: "tool_result",
        toolCallId: "tc2",
        toolName: "powershell",
        input: { command: "vitest run" },
        content: [{ type: "text", text: "ERR_PI_BUILD_FAIL" }],
        isError: true,
        structuredContent: { raw: "stale" }
      },
      ctx
    );
    expect(JSON.stringify(tr?.content)).toContain("pnpm build && vitest run");
    expect("structuredContent" in (tr ?? {})).toBe(true);
    expect(tr?.structuredContent).toBeUndefined();

    // 6. Execute registered rsion_tool_pi_ver + /rsion stats + Windows pathToFileURL installer
    const toolExec = await host.tools.get("rsion_tool_pi_ver")!.execute("call_1", {}, undefined, undefined, ctx);
    expect(JSON.stringify(toolExec.content)).toMatch(/v\d+\.\d+/);

    await host.commands.get("rsion")!.handler("stats", ctx);
    expect(host.notifications.length).toBeGreaterThan(0);

    const inst = installPiExtension({ agentDir: piAgentDir });
    expect(isPiExtensionInstalled({ agentDir: piAgentDir }).installed).toBe(true);
    expect(fs.readFileSync(inst.entryFilePath, "utf8")).toContain("file:///");
  }, 45_000);

  it("AT-17: TypeScript @rsion/sdk-ts Middleware AND Python packages/sdk-py (real python process) against REAL rsiond", async () => {
    const { daemon, rsionHome } = await sandbox.startDaemon({ writePid: true });
    const projectId = "custom:at17-sdks";
    const now = Date.now();
    const pk: PolicyKey = { projectId, authContext: "local_dev", sensitivityTier: "internal" };
    daemon.store.upsertProject({ projectId, resolverType: "explicit_tag", driftAnchors: {} });
    daemon.store.upsertAsset(makePlaybookL0(projectId, "at17-l0", "SDK_SHARED_L0_INVARIANT"), { changeReason: "seed" });
    daemon.store.upsertAsset(
      DualLayerAssetSchema.parse({
        assetId: "at17-rescue",
        projectId,
        assetType: "strategy_gene",
        slug: "sdk-api-retry-fix",
        nicheBucket: "http_api:retry",
        status: "proven",
        version: 1,
        policyKey: pk,
        portableCore: {
          kind: "strategy_gene",
          title: "Retry HTTP 429 with Retry-After header",
          summary: "Back off using Retry-After on HTTP 429",
          triggerCategories: ["http_api"],
          errorSignatures: [computeErrorSignature("HTTP 429 Too Many Requests", "http_api")],
          actionPolicy: { mode: "advise", rule: "Honor Retry-After", verifiedFix: "Sleep Retry-After seconds then retry" },
          verificationContract: { verifierIds: ["mcp_api_sql"], expectedSignal: "HTTP 200" }
        },
        confidence: 0.95,
        createdAt: now,
        updatedAt: now
      }),
      { changeReason: "seed" }
    );
    daemon.engine.invalidateProject(projectId);

    // 1. TypeScript @rsion/sdk-ts Middleware against REAL rsiond
    const tsClient = new RsionClient({
      rsionHome,
      fastPathTimeoutMs: 2000
    });
    sandbox.trackCleanup(() => tsClient.close());

    const mw = createRsionMiddleware({
      client: tsClient,
      sessionId: "at17-ts-sess",
      scopeInput: { explicitProjectId: projectId }
    });
    const startRes = await mw.startSession();
    expect(startRes.failOpen).toBe(false);
    expect(startRes.lockedL0).toContain("SDK_SHARED_L0_INVARIANT");

    const modelRes = await mw.beforeModelCall({
      systemPrompt: "TS Agent",
      userPrompt: "Call API with sk-ant-TsSecretNeverStore0123456789abcdef"
    });
    expect(modelRes.systemPrompt).toContain("SDK_SHARED_L0_INVARIANT");

    const guardedShell = mw.wrapTool(
      "bash",
      async (args: { command: string }) => `ran:${args.command}`,
      { category: "shell" }
    );
    await expect(guardedShell({ command: "git push --force main" })).rejects.toBeInstanceOf(
      RsionToolBlockedError
    );

    const afterErr = await mw.afterToolCall({
      actionId: "ts_a1",
      toolName: "fetch_api",
      actionCategory: "http_api",
      status: "error",
      output: "HTTP 429 Too Many Requests"
    });
    expect(afterErr.rescue?.verifiedFix).toContain("Sleep Retry-After");
    await mw.onSessionEnd();

    // 2. Python packages/sdk-py executed via REAL `python` subprocess against the EXACT SAME real rsiond!
    const sdkPyDir = path.join(REPO_ROOT, "packages", "sdk-py");
    const pyScript = `
import json, os, sys
sys.path.insert(0, ${JSON.stringify(sdkPyDir)})
from rsion_sdk import RsionClient, RsionMiddleware, RsionToolBlockedError

client = RsionClient(rsion_home=${JSON.stringify(rsionHome)}, timeout_ms=2000)
assert client.healthz().get("ok") is True

mw = RsionMiddleware(
    client=client,
    session_id="at17-py-sess",
    scope_input={"explicitProjectId": ${JSON.stringify(projectId)}},
)
start = mw.start_session()
assert start.get("failOpen") is False
assert "SDK_SHARED_L0_INVARIANT" in (start.get("warmStart") or {}).get("content", "")

bm = mw.before_model_call(
    "Help with sk-proj-PySecretNeverStore0123456789abcdef",
    system_prompt="Py Agent",
)
assert "SDK_SHARED_L0_INVARIANT" in bm.system_prompt

@mw.wrap_tool(name="bash", category="shell")
def run_cmd(command):
    return f"ran:{command}"

blocked = False
try:
    run_cmd(command="rm -rf /")
except RsionToolBlockedError:
    blocked = True
assert blocked is True

after = mw.after_tool_call(
    action_id="py_a1",
    tool_name="fetch_api",
    action_category="http_api",
    status="error",
    output="HTTP 429 Too Many Requests",
)
assert after.rescue is not None
assert "Sleep Retry-After" in after.rescue.get("verifiedFix", "")
mw.on_session_end()

# Fail-open check against closed port
offline = RsionClient(base_url="http://127.0.0.1:1", auth_token="unused", timeout_ms=45)
fo = offline.intent(session_id="off", turn_id="t1", text="hi")
assert fo.get("failOpen") is True
print(json.dumps({"pyOk": True}))
`;
    const pyRun = await spawnAsync("python", ["-c", pyScript], {
      timeoutMs: 15_000
    });
    expect(pyRun.status, `python stderr: ${pyRun.stderr}`).toBe(0);
    expect(JSON.parse(pyRun.stdout.trim())).toEqual({ pyOk: true });

    // Confirm neither TS nor Python secrets leaked into real rsion.db!
    await daemon.writeBuffer.drain(2000);
    const evRows = daemon.store.db.prepare("SELECT payload_json FROM events").all() as Array<{
      payload_json: string;
    }>;
    const allEvJson = evRows.map((r) => r.payload_json).join("\n");
    expect(allEvJson).not.toContain("TsSecretNeverStore0123456789abcdef");
    expect(allEvJson).not.toContain("PySecretNeverStore0123456789abcdef");
  }, 45_000);
});
