import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  CLAUDE_L3_CAPABILITY,
  DualLayerAssetSchema,
  RsionConfigSchema,
  computeErrorSignature,
  type RsionConfig
} from "@rsion/uhal";
import { afterEach, describe, expect, it } from "vitest";
import { startRsionDaemon, type RsionDaemonHandle } from "./index.js";

const tempDirs: string[] = [];
const activeDaemons: RsionDaemonHandle[] = [];

function makeTempDir(prefix = "rsion-daemon-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTestConfig(): RsionConfig {
  const base = RsionConfigSchema.parse({});
  return RsionConfigSchema.parse({
    ...base,
    reflection: {
      ...base.reflection,
      tier1: { ...base.reflection.tier1, provider: "mock", model: "mock-t1" },
      tier2: { ...base.reflection.tier2, provider: "mock", model: "mock-t2" }
    }
  });
}

async function httpJson<T = Record<string, unknown>>(params: {
  url: string;
  method?: string;
  token?: string;
  body?: unknown;
  headers?: Record<string, string>;
}): Promise<{ status: number; data: T }> {
  const parsed = new URL(params.url);
  const payload = params.body !== undefined ? JSON.stringify(params.body) : undefined;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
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
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          resolve({
            status: res.statusCode ?? 0,
            data: (raw ? JSON.parse(raw) : {}) as T
          });
        });
      }
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

afterEach(async () => {
  while (activeDaemons.length > 0) {
    const d = activeDaemons.pop()!;
    await d.stop();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("@rsion/daemon (rsiond)", () => {
  it("enforces strict auth isolation (/healthz unauth, .auth_token for /v1/*, .otlp_token ONLY for OTLP)", async () => {
    const home = makeTempDir();
    const daemon = await startRsionDaemon({
      rsionHome: home,
      config: makeTestConfig(),
      port: 0,
      otlpPort: 0
    });
    activeDaemons.push(daemon);

    expect(fs.existsSync(daemon.tokens.authTokenPath)).toBe(true);
    expect(fs.existsSync(daemon.tokens.otlpTokenPath)).toBe(true);
    expect(fs.existsSync(daemon.tokens.curlAuthPath)).toBe(true);
    expect(daemon.tokens.authToken).not.toBe(daemon.tokens.otlpToken);

    // 1. /healthz unauthenticated
    const hz = await httpJson<{ ok: boolean; version: string; pid: number }>({
      url: `${daemon.baseUrl}/healthz`
    });
    expect(hz.status).toBe(200);
    expect(hz.data.ok).toBe(true);

    // 2. /v1/status rejects missing token AND rejects .otlp_token
    expect((await httpJson({ url: `${daemon.baseUrl}/v1/status` })).status).toBe(401);
    expect(
      (await httpJson({ url: `${daemon.baseUrl}/v1/status`, token: daemon.tokens.otlpToken }))
        .status
    ).toBe(401);
    const st = await httpJson<{ ok: boolean; paused: boolean }>({
      url: `${daemon.baseUrl}/v1/status`,
      token: daemon.tokens.authToken
    });
    expect(st.status).toBe(200);
    expect(st.data.ok).toBe(true);

    // 3. OTLP /v1/logs rejects missing token AND rejects master .auth_token, accepts .otlp_token!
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
                    { key: "conversation.id", value: { stringValue: "codex-otel-sess-1" } },
                    { key: "model", value: { stringValue: "gpt-5.4" } },
                    { key: "input_token_count", value: { intValue: "1200" } },
                    { key: "cached_token_count", value: { intValue: "800" } },
                    { key: "output_token_count", value: { intValue: "250" } }
                  ]
                },
                {
                  timeUnixNano: String(Date.now() * 1_000_000),
                  attributes: [
                    { key: "event.name", value: { stringValue: "codex.user_prompt" } },
                    { key: "conversation.id", value: { stringValue: "codex-otel-sess-1" } },
                    {
                      key: "prompt",
                      value: { stringValue: "Connect using sk-proj-SecretOtelLeak1234567890abcdef" }
                    }
                  ]
                }
              ]
            }
          ]
        }
      ]
    };

    expect(
      (await httpJson({ url: `${daemon.otlpBaseUrl}/v1/logs`, body: otlpPayload })).status
    ).toBe(401);
    expect(
      (
        await httpJson({
          url: `${daemon.otlpBaseUrl}/v1/logs`,
          token: daemon.tokens.authToken,
          body: otlpPayload
        })
      ).status
    ).toBe(401);

    const otlpOk = await httpJson<{ ingestedEvents: number; ingestedMetrics: number }>({
      url: `${daemon.otlpBaseUrl}/v1/logs`,
      token: daemon.tokens.otlpToken,
      body: otlpPayload
    });
    expect(otlpOk.status).toBe(200);
    expect(otlpOk.data.ingestedMetrics).toBe(1);

    // Drain write buffer and verify secret was redacted + episode token metrics recorded
    await daemon.writeBuffer.drain(1000);
    const ep = daemon.store.getActiveEpisodeForSession("codex-otel-sess-1");
    expect(ep).toBeDefined();
    expect(ep!.rawTokens).toBe(1450);
    expect(ep!.cachedTokens).toBe(800);
    const evs = daemon.store.getEpisodeEvents(ep!.episodeId);
    expect(JSON.stringify(evs)).not.toContain("SecretOtelLeak1234567890abcdef");
  });

  it("wires Claude->Worker Consolidation->invalidate_project->Codex rescue, governance routes, and ScriptedTool exec", async () => {
    const home = makeTempDir();
    const workspace = makeTempDir("rsion-ws-");
    const daemon = await startRsionDaemon({
      rsionHome: home,
      config: makeTestConfig(),
      port: 0,
      otlpPort: 0
    });
    activeDaemons.push(daemon);

    const tok = daemon.tokens.authToken;

    // 1. Claude Code hook flow: SessionStart -> failing Bash -> fixed Bash -> Stop
    const hStart = await httpJson({
      url: `${daemon.baseUrl}/v1/hooks/claude/SessionStart`,
      token: tok,
      body: { session_id: "claude-s1", cwd: workspace, source: "startup" }
    });
    expect(hStart.status).toBe(200);

    const errText = "ERR_MODULE_NOT_FOUND: Cannot find package dist/index.js";
    const expectedSig = computeErrorSignature(errText, "shell");

    await httpJson({
      url: `${daemon.baseUrl}/v1/hooks/claude/PreToolUse`,
      token: tok,
      body: {
        session_id: "claude-s1",
        cwd: workspace,
        tool_use_id: "tu_fail_1",
        tool_name: "Bash",
        tool_input: { command: "vitest run" }
      }
    });
    await httpJson({
      url: `${daemon.baseUrl}/v1/hooks/claude/PostToolUseFailure`,
      token: tok,
      body: {
        session_id: "claude-s1",
        cwd: workspace,
        tool_use_id: "tu_fail_1",
        tool_name: "Bash",
        tool_input: { command: "vitest run" },
        error: errText
      }
    });
    await httpJson({
      url: `${daemon.baseUrl}/v1/hooks/claude/PreToolUse`,
      token: tok,
      body: {
        session_id: "claude-s1",
        cwd: workspace,
        tool_use_id: "tu_pass_2",
        tool_name: "Bash",
        tool_input: { command: "pnpm exec tsc -b && vitest run" }
      }
    });
    await httpJson({
      url: `${daemon.baseUrl}/v1/hooks/claude/PostToolUse`,
      token: tok,
      body: {
        session_id: "claude-s1",
        cwd: workspace,
        tool_use_id: "tu_pass_2",
        tool_name: "Bash",
        tool_input: { command: "pnpm exec tsc -b && vitest run" },
        tool_response: { stdout: "Test Files 1 passed (1)\nTests 8 passed (8)", exit_code: 0 }
      }
    });
    await httpJson({
      url: `${daemon.baseUrl}/v1/hooks/claude/Stop`,
      token: tok,
      body: { session_id: "claude-s1", cwd: workspace }
    });

    // 2. Drain real node:worker_threads Consolidation Worker -> distills StrategyGene & invalidates main hot index!
    // Note: `Stop` already kicks the worker thread, so it may finish before or during `/v1/reflect/flush`.
    const flushRes = await httpJson<{ processed: number; results: Array<{ admittedAssetIds: string[] }> }>({
      url: `${daemon.baseUrl}/v1/reflect/flush`,
      token: tok,
      body: {}
    });
    expect(flushRes.status).toBe(200);
    const doneJobs = daemon.store.db
      .prepare("SELECT state FROM reflection_jobs WHERE state = 'done'")
      .all();
    expect(doneJobs.length).toBeGreaterThanOrEqual(1);

    // 3. Switch to Codex CLI on same workspace -> immediate PostFailureRescue hit on identical error signature!
    await httpJson({
      url: `${daemon.baseUrl}/v1/hooks/codex/SessionStart`,
      token: tok,
      body: { session_id: "codex-s1", cwd: workspace }
    });
    const codexRescue = await httpJson<{
      hookSpecificOutput?: { hookEventName: string; additionalContext?: string };
    }>({
      url: `${daemon.baseUrl}/v1/hooks/codex/PostToolUse`,
      token: tok,
      body: {
        session_id: "codex-s1",
        cwd: workspace,
        tool_name: "bash",
        tool_input: { command: "vitest run" },
        exit_code: 1,
        output: errText
      }
    });
    expect(codexRescue.status).toBe(200);
    expect(codexRescue.data.hookSpecificOutput?.additionalContext).toContain("<rsion_rescue>");
    expect(codexRescue.data.hookSpecificOutput?.additionalContext).toContain("pnpm exec tsc -b && vitest run");
    expect(expectedSig).toMatch(/^shell:/);

    // 4. Governance routes: projects, assets, pin/unpin, mute/unmute, diff, rollback, stats, pause/resume
    const projectsRes = await httpJson<{ projects: Array<{ projectId: string }> }>({
      url: `${daemon.baseUrl}/v1/projects`,
      token: tok
    });
    expect(projectsRes.data.projects.length).toBeGreaterThanOrEqual(1);
    const projectId = projectsRes.data.projects[0]!.projectId;

    const assetsRes = await httpJson<{ assets: Array<{ assetId: string; slug: string; version: number }> }>({
      url: `${daemon.baseUrl}/v1/assets?projectId=${encodeURIComponent(projectId)}`,
      token: tok
    });
    expect(assetsRes.data.assets.length).toBeGreaterThanOrEqual(1);
    const firstAsset = assetsRes.data.assets[0]!;

    const pinRes = await httpJson<{ ok: boolean; asset: { pinned: boolean } }>({
      url: `${daemon.baseUrl}/v1/assets/${encodeURIComponent(firstAsset.assetId)}/pin`,
      token: tok,
      body: { pinned: true }
    });
    expect(pinRes.status).toBe(200);
    expect(pinRes.data.asset.pinned).toBe(true);

    const muteRes = await httpJson<{ ok: boolean; asset: { muted: boolean } }>({
      url: `${daemon.baseUrl}/v1/assets/${encodeURIComponent(firstAsset.assetId)}/mute`,
      token: tok,
      body: { muted: true }
    });
    expect(muteRes.data.asset.muted).toBe(true);

    const unmuteRes = await httpJson<{ ok: boolean; asset: { muted: boolean } }>({
      url: `${daemon.baseUrl}/v1/assets/${encodeURIComponent(firstAsset.assetId)}/unmute`,
      token: tok,
      body: {}
    });
    expect(unmuteRes.data.asset.muted).toBe(false);

    const rbRes = await httpJson<{ ok: boolean; asset: { version: number } }>({
      url: `${daemon.baseUrl}/v1/assets/${encodeURIComponent(firstAsset.assetId)}/rollback`,
      token: tok,
      body: { targetVersion: 1 }
    });
    expect(rbRes.status).toBe(200);
    expect(rbRes.data.asset.version).toBe(firstAsset.version + 1);

    const diffRes = await httpJson<{ fromVersion: number; toVersion: number }>({
      url: `${daemon.baseUrl}/v1/assets/${encodeURIComponent(firstAsset.assetId)}/diff?from=1&to=${rbRes.data.asset.version}`,
      token: tok
    });
    expect(diffRes.status).toBe(200);
    expect(diffRes.data.fromVersion).toBe(1);

    // Pause / Resume
    expect((await httpJson({ url: `${daemon.baseUrl}/v1/pause`, token: tok, body: {} })).status).toBe(200);
    expect((await httpJson({ url: `${daemon.baseUrl}/v1/resume`, token: tok, body: {} })).status).toBe(200);

    // Stats & ScriptedTool execution
    const statsRes = await httpJson<{ totalSessions: number; rescuesDelivered: number }>({
      url: `${daemon.baseUrl}/v1/stats?projectId=${encodeURIComponent(projectId)}`,
      token: tok
    });
    expect(statsRes.status).toBe(200);
    expect(statsRes.data.totalSessions).toBeGreaterThanOrEqual(2);

    const now = Date.now();
    daemon.store.upsertAsset(
      DualLayerAssetSchema.parse({
        assetId: "tool-node-ver",
        projectId,
        assetType: "procedural_skill",
        slug: "check-node-ver",
        nicheBucket: "skill:env",
        status: "scripted_tool",
        version: 1,
        policyKey: { projectId, authContext: "local_dev", sensitivityTier: "internal" },
        portableCore: {
          kind: "procedural_skill",
          name: "Check Node Version",
          slug: "check-node-ver",
          description: "Returns active Node.js runtime version safely",
          whenToUse: ["When verifying Node runtime version"],
          steps: [
            { stepId: "step_1", order: 1, title: "Check", instruction: "Run node --version" },
            { stepId: "step_2", order: 2, title: "Report", instruction: "Report major version" }
          ],
          verificationChecklist: ["Version prints v22+"],
          scriptedToolSpec: {
            toolName: "rsion_tool_node_version",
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
      { changeReason: "seed_tool" }
    );
    daemon.engine.invalidateProject(projectId);

    const toolRes = await httpJson<{ ok: boolean; output: string }>({
      url: `${daemon.baseUrl}/v1/tools/execute/tool-node-ver`,
      token: tok,
      body: { sessionId: "codex-s1", args: {} }
    });
    expect(toolRes.status).toBe(200);
    expect(toolRes.data.ok).toBe(true);
    expect(toolRes.data.output).toMatch(/^v\d+\./);

    // Proxy decorate + ledger + compact
    const decRes = await httpJson<{ sessionId: string; failOpen: boolean }>({
      url: `${daemon.baseUrl}/v1/fastpath/proxy-decorate`,
      token: tok,
      body: {
        sessionId: "proxy-s1",
        provider: "openai",
        scopeInput: { cwd: workspace },
        latestUserText: "vitest build error"
      }
    });
    expect(decRes.status).toBe(200);
    expect(decRes.data.failOpen).toBe(false);

    const ledRes = await httpJson<{ accepted: number }>({
      url: `${daemon.baseUrl}/v1/proxy/ledger`,
      token: tok,
      body: {
        sessionId: "proxy-s1",
        entries: [{ fingerprint: "fp-1", decoratedJson: '{"role":"user","content":"hi"}' }]
      }
    });
    expect(ledRes.status).toBe(202);
    expect(ledRes.data.accepted).toBe(1);

    const cmpRes = await httpJson<{ ok: boolean }>({
      url: `${daemon.baseUrl}/v1/fastpath/compact`,
      token: tok,
      body: { sessionId: "claude-s1" }
    });
    expect(cmpRes.status).toBe(200);
    expect(cmpRes.data.ok).toBe(true);

    // Purge requires confirm: true; rejects missing confirm with 400
    const badPurge = await httpJson({
      url: `${daemon.baseUrl}/v1/projects/${encodeURIComponent(projectId)}/purge`,
      token: tok,
      method: "DELETE",
      body: {}
    });
    expect(badPurge.status).toBe(400);

    // Purge project cleanly
    const purgeRes = await httpJson<{ ok: boolean; purgedAssets: number }>({
      url: `${daemon.baseUrl}/v1/projects/${encodeURIComponent(projectId)}/purge`,
      token: tok,
      method: "DELETE",
      body: { confirm: true }
    });
    expect(purgeRes.status).toBe(200);
    expect(purgeRes.data.purgedAssets).toBeGreaterThanOrEqual(2);
  });

  it("enforces Zero Auto-Approval & Safety Constitution on hooks and handles /v1/events/ingest + /v1/episodes/close + /v1/shutdown", async () => {
    const home = makeTempDir();
    const workspace = makeTempDir("rsion-sec-ws-");
    const daemon = await startRsionDaemon({
      rsionHome: home,
      config: makeTestConfig(),
      port: 0,
      otlpPort: 0
    });
    activeDaemons.push(daemon);
    const tok = daemon.tokens.authToken;

    // 1. Safe PreToolUse NEVER emits permissionDecision: "allow" (Zero Auto-Approval invariant)
    const claudeSafe = await httpJson<{ hookSpecificOutput?: { permissionDecision?: string } }>({
      url: `${daemon.baseUrl}/v1/hooks/claude/PreToolUse`,
      token: tok,
      body: {
        session_id: "sec-c1",
        cwd: workspace,
        tool_use_id: "tu_safe",
        tool_name: "Bash",
        tool_input: { command: "pnpm test" }
      }
    });
    expect(claudeSafe.status).toBe(200);
    expect(claudeSafe.data.hookSpecificOutput?.permissionDecision).not.toBe("allow");

    // 2. Destructive command triggers Immutable Safety Constitution deny on BOTH Claude and Codex hooks
    const claudeDanger = await httpJson<{
      hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
    }>({
      url: `${daemon.baseUrl}/v1/hooks/claude/PreToolUse`,
      token: tok,
      body: {
        session_id: "sec-c1",
        cwd: workspace,
        tool_use_id: "tu_danger",
        tool_name: "Bash",
        tool_input: { command: "rm -rf /" }
      }
    });
    expect(claudeDanger.status).toBe(200);
    expect(claudeDanger.data.hookSpecificOutput?.permissionDecision).toBe("deny");

    const codexDanger = await httpJson<{
      hookSpecificOutput?: { permissionDecision?: string };
      decision?: string;
    }>({
      url: `${daemon.baseUrl}/v1/hooks/codex/PreToolUse`,
      token: tok,
      body: {
        session_id: "sec-x1",
        cwd: workspace,
        tool_name: "bash",
        tool_input: { command: "rm -rf /" }
      }
    });
    expect(codexDanger.status).toBe(200);
    expect(JSON.stringify(codexDanger.data)).not.toContain('"allow"');
    expect(
      codexDanger.data.hookSpecificOutput?.permissionDecision === "deny" ||
        codexDanger.data.decision === "block"
    ).toBe(true);

    // 3. Direct /v1/events/ingest + /v1/episodes/close idempotency
    const ingRes = await httpJson<{ accepted: number }>({
      url: `${daemon.baseUrl}/v1/events/ingest`,
      token: tok,
      body: {
        sessionId: "direct-sess-1",
        projectId: "custom:direct-test",
        hostId: "custom-sdk",
        events: [
          {
            type: "UserIntentOrSteering",
            sessionId: "direct-sess-1",
            turnId: "t1",
            timestamp: Date.now(),
            textRedacted: "hello",
            steeringSignal: "neutral"
          }
        ]
      }
    });
    expect(ingRes.status).toBe(202);
    expect(ingRes.data.accepted).toBe(1);

    const close1 = await httpJson<{ episodeId: string; queued: boolean; reflectionState: string }>({
      url: `${daemon.baseUrl}/v1/episodes/close`,
      token: tok,
      body: { sessionId: "direct-sess-1" }
    });
    expect(close1.status).toBe(200);
    expect(close1.data.queued).toBe(false);
    expect(close1.data.reflectionState).toBe("skipped_low_friction");

    const close2 = await httpJson<{ episodeId: string; queued: boolean }>({
      url: `${daemon.baseUrl}/v1/episodes/close`,
      token: tok,
      body: { sessionId: "direct-sess-1", episodeId: close1.data.episodeId }
    });
    expect(close2.status).toBe(200);
    expect(close2.data.episodeId).toBe(close1.data.episodeId);

    // 4. /v1/shutdown returns 200 and gracefully stops the daemon
    const sdRes = await httpJson<{ ok: boolean; stopping: boolean }>({
      url: `${daemon.baseUrl}/v1/shutdown`,
      token: tok,
      body: {}
    });
    expect(sdRes.status).toBe(200);
    expect(sdRes.data.stopping).toBe(true);
    // Allow graceful shutdown to finish before afterEach cleanup
    await new Promise((r) => setTimeout(r, 250));
  });

  it("maintains server-side Fast Path P99 < 50ms, 0 surfaced errors, and 0 dropped writes under concurrent worker consolidation load (AT-10 precursor)", async () => {
    const home = makeTempDir();
    const daemon = await startRsionDaemon({
      rsionHome: home,
      config: makeTestConfig(),
      port: 0,
      otlpPort: 0,
      mockOptions: { simulatedDelayMs: 15 }
    });
    activeDaemons.push(daemon);

    const tok = daemon.tokens.authToken;
    const projectId = "custom:load-test-proj";
    const now = Date.now();
    daemon.store.upsertProject({ projectId, resolverType: "explicit_tag", driftAnchors: {} });

    // Seed 200 active assets to make FTS5 + hot index realistic
    for (let i = 0; i < 200; i++) {
      daemon.store.upsertAsset(
        DualLayerAssetSchema.parse({
          assetId: `load-gene-${i}`,
          projectId,
          assetType: "strategy_gene",
          slug: `load-gene-${i}`,
          nicheBucket: `shell:niche-${i % 30}`,
          status: "active",
          version: 1,
          policyKey: { projectId, authContext: "local_dev", sensitivityTier: "internal" },
          portableCore: {
            kind: "strategy_gene",
            title: `Avoid build failure variant ${i} with vitest and pnpm`,
            summary: `Verified workaround for build failure variant ${i} in monorepo`,
            triggerCategories: ["shell"],
            triggerKeywords: ["vitest", "pnpm", `variant_${i}`],
            errorSignatures: [`shell:load00000000${String(i).padStart(4, "0")}`],
            actionPolicy: {
              mode: "advise",
              rule: `Apply fix ${i}`,
              verifiedFix: `Run pnpm build for variant ${i}`
            },
            verificationContract: { verifierIds: ["cli_code_git"], expectedSignal: "exit code 0" }
          },
          confidence: 0.85,
          createdAt: now,
          updatedAt: now
        }),
        { changeReason: "seed_load", maxActiveAssetsPerNiche: 50 }
      );
    }
    daemon.engine.invalidateProject(projectId);

    // Start main Fast Path session
    const sessStart = await httpJson({
      url: `${daemon.baseUrl}/v1/fastpath/session-start`,
      token: tok,
      body: {
        sessionId: "load-sess-1",
        scopeInput: { explicitProjectId: projectId },
        capability: CLAUDE_L3_CAPABILITY
      }
    });
    expect(sessStart.status).toBe(200);

    // Queue 4 consolidation jobs so the real worker_threads Worker actively reads & writes SQLite concurrently!
    for (let k = 0; k < 4; k++) {
      const sid = `worker-bg-sess-${k}`;
      const { episode } = daemon.store.ensureImplicitSession({
        sessionId: sid,
        projectId,
        hostId: "claude-code"
      });
      daemon.store.appendEvents(episode.episodeId, projectId, [
        {
          type: "AgentAction",
          sessionId: sid,
          turnId: "t-1",
          actionId: "a-1",
          timestamp: now + k,
          actionCategory: "shell",
          hostToolName: "Bash",
          canonicalAction: "shell.exec:vitest",
          paramsRedacted: { command: `vitest run suite_${k}` }
        },
        {
          type: "EnvironmentObservation",
          sessionId: sid,
          turnId: "t-1",
          actionId: "a-1",
          timestamp: now + k + 1,
          status: "error",
          exitCode: 1,
          errorSignature: `shell:bgerr0000000000${k}`,
          outputSnippetRedacted: `Failed suite ${k}`,
          rawTokenCount: 40
        },
        {
          type: "AgentAction",
          sessionId: sid,
          turnId: "t-2",
          actionId: "a-2",
          timestamp: now + k + 2,
          actionCategory: "shell",
          hostToolName: "Bash",
          canonicalAction: "shell.exec:pnpm",
          paramsRedacted: { command: `pnpm build && vitest run suite_${k}` }
        },
        {
          type: "EnvironmentObservation",
          sessionId: sid,
          turnId: "t-2",
          actionId: "a-2",
          timestamp: now + k + 3,
          status: "ok",
          exitCode: 0,
          outputSnippetRedacted: "Test Files 1 passed (1)\nTests 5 passed (5)",
          rawTokenCount: 25
        }
      ]);
      daemon.store.enqueueReflectionJob({ episodeId: episode.episodeId, projectId });
    }

    // Kick worker AND start flush concurrently while hammering Fast Path endpoints!
    const flushPromise = httpJson<{ processed: number }>({
      url: `${daemon.baseUrl}/v1/reflect/flush`,
      token: tok,
      body: { projectId }
    });

    const serverLatenciesMs: number[] = [];
    let errors = 0;
    const totalRequests = 90;

    for (let i = 0; i < totalRequests; i++) {
      const mod = i % 3;
      if (mod === 0) {
        const r = await httpJson<{ elapsedMs: number; failOpen: boolean }>({
          url: `${daemon.baseUrl}/v1/fastpath/intent`,
          token: tok,
          body: {
            sessionId: "load-sess-1",
            turnId: `t-${i}`,
            text: `fix vitest pnpm variant_${i % 200}`,
            dedupPerSession: false
          }
        });
        if (r.status !== 200 || r.data.failOpen) errors++;
        serverLatenciesMs.push(r.data.elapsedMs);
      } else if (mod === 1) {
        const r = await httpJson<{ elapsedMs: number; failOpen: boolean }>({
          url: `${daemon.baseUrl}/v1/fastpath/pre-action`,
          token: tok,
          body: {
            sessionId: "load-sess-1",
            turnId: `t-${i}`,
            actionId: `act-${i}`,
            actionCategory: "shell",
            hostToolName: "Bash",
            params: { command: "pnpm test" }
          }
        });
        if (r.status !== 200 || r.data.failOpen) errors++;
        serverLatenciesMs.push(r.data.elapsedMs);
      } else {
        const r = await httpJson<{ elapsedMs: number; failOpen: boolean }>({
          url: `${daemon.baseUrl}/v1/fastpath/post-action`,
          token: tok,
          body: {
            sessionId: "load-sess-1",
            turnId: `t-${i}`,
            actionId: `act-${i - 1}`,
            actionCategory: "shell",
            hostToolName: "Bash",
            status: "ok",
            exitCode: 0,
            outputText: "all green"
          }
        });
        if (r.status !== 200 || r.data.failOpen) errors++;
        serverLatenciesMs.push(r.data.elapsedMs);
      }
    }

    const flushOut = await flushPromise;
    expect(flushOut.status).toBe(200);
    expect(flushOut.data.processed).toBe(4);

    await daemon.writeBuffer.drain(2000);
    const bufStats = daemon.writeBuffer.getStats();
    expect(bufStats.dropped).toBe(0);
    expect(bufStats.queued).toBe(0);
    expect(errors).toBe(0);

    serverLatenciesMs.sort((a, b) => a - b);
    const p99Idx = Math.min(serverLatenciesMs.length - 1, Math.floor(serverLatenciesMs.length * 0.99));
    const p99 = serverLatenciesMs[p99Idx]!;
    expect(p99).toBeLessThan(50);
  });

  it("supports POST /v1/reflect/prune, periodic worker negative-transfer pruning every 3 jobs, and flush timeoutMs override", async () => {
    const home = makeTempDir();
    const daemon = await startRsionDaemon({
      rsionHome: home,
      config: makeTestConfig(),
      port: 0,
      otlpPort: 0
    });
    activeDaemons.push(daemon);

    const tok = daemon.tokens.authToken;
    const projectId = "custom:prune-test-proj";
    const now = Date.now();
    daemon.store.upsertProject({ projectId, resolverType: "explicit_tag", driftAnchors: {} });

    const makeGene = (assetId: string, negativeTransferCount: number) =>
      DualLayerAssetSchema.parse({
        assetId,
        projectId,
        assetType: "strategy_gene",
        slug: assetId,
        nicheBucket: `shell:${assetId}`,
        status: "active",
        version: 1,
        policyKey: { projectId, authContext: "local_dev", sensitivityTier: "internal" },
        portableCore: {
          kind: "strategy_gene",
          title: `Gene ${assetId}`,
          summary: `Summary for ${assetId}`,
          triggerCategories: ["shell"],
          triggerKeywords: ["prune", assetId],
          errorSignatures: [`shell:${assetId}00000000`],
          actionPolicy: {
            mode: "advise",
            rule: "Avoid failing step rule",
            verifiedFix: "Run verified fix command"
          },
          verificationContract: { verifierIds: ["cli_code_git"], expectedSignal: "exit 0" }
        },
        confidence: 0.85,
        negativeTransferCount,
        createdAt: now,
        updatedAt: now
      });

    daemon.store.upsertAsset(makeGene("neg-manual", 2), { changeReason: "seed_neg_manual" });
    daemon.store.upsertAsset(makeGene("neg-healthy", 0), { changeReason: "seed_healthy" });

    // Missing projectId returns 400
    const badPrune = await httpJson({
      url: `${daemon.baseUrl}/v1/reflect/prune`,
      token: tok,
      body: {}
    });
    expect(badPrune.status).toBe(400);

    // Explicit POST /v1/reflect/prune demotes active -> suspect and leaves healthy asset active
    const manualPrune = await httpJson<{
      projectId: string;
      demotedIds: string[];
      archivedIds: string[];
      evaluatedCount: number;
    }>({
      url: `${daemon.baseUrl}/v1/reflect/prune`,
      token: tok,
      body: { projectId }
    });
    expect(manualPrune.status).toBe(200);
    expect(manualPrune.data.demotedIds).toEqual(["neg-manual"]);
    expect(daemon.store.getAsset("neg-manual")?.status).toBe("suspect");
    expect(daemon.store.getAsset("neg-healthy")?.status).toBe("active");

    // Seed another negative-transfer asset and run 3 consolidation jobs to verify periodic every-3-jobs pruning
    daemon.store.upsertAsset(makeGene("neg-periodic", 2), { changeReason: "seed_neg_periodic" });
    for (let i = 0; i < 3; i++) {
      const sid = `prune-job-sess-${i}`;
      const { episode } = daemon.store.ensureImplicitSession({
        sessionId: sid,
        projectId,
        hostId: "claude-code"
      });
      daemon.store.appendEvents(episode.episodeId, projectId, [
        {
          type: "AgentAction",
          sessionId: sid,
          turnId: "t-1",
          actionId: "a-1",
          timestamp: now + i,
          actionCategory: "shell",
          hostToolName: "Bash",
          canonicalAction: "shell.exec:echo",
          paramsRedacted: { command: "echo ok" }
        },
        {
          type: "EnvironmentObservation",
          sessionId: sid,
          turnId: "t-1",
          actionId: "a-1",
          timestamp: now + i + 1,
          status: "ok",
          exitCode: 0,
          outputSnippetRedacted: "ok",
          rawTokenCount: 5
        }
      ]);
      daemon.store.enqueueReflectionJob({ episodeId: episode.episodeId, projectId });
    }

    const flushRes = await httpJson<{ processed: number; results: Array<{ prunedAssetIds?: string[] }> }>({
      url: `${daemon.baseUrl}/v1/reflect/flush`,
      token: tok,
      body: { projectId, timeoutMs: 60_000 }
    });
    expect(flushRes.status).toBe(200);
    expect(flushRes.data.processed).toBe(3);
    expect(daemon.store.getAsset("neg-periodic")?.status).toBe("suspect");
    expect(daemon.store.getAsset("neg-manual")?.status).toBe("archived");
  });
});
