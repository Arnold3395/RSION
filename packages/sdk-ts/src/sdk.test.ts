import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DualLayerAssetSchema,
  PI_L4_CAPABILITY,
  SDK_L4_CAPABILITY,
  computeProxyMessageFingerprint
} from "@rsion/uhal";
import { assertNoAutoApprovalOutput } from "@rsion/security";
import {
  RsionClient,
  RsionHttpError,
  RsionToolBlockedError,
  createRsionMiddleware,
  discoverDaemonBaseUrl,
  ensureNativeWindowsHookBinary,
  findWindowsCscPath,
  readAuthToken,
  readDaemonPidInfo,
  resolveNativeWindowsHookBinary
} from "./index.js";
import { createStubDaemonServer, type StubDaemonServer } from "./testing.js";

const openStubs: StubDaemonServer[] = [];
const openClients: RsionClient[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `rsion-sdk-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openClients.length > 0) {
    openClients.pop()!.close();
  }
  while (openStubs.length > 0) {
    await openStubs.pop()!.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      // ignore Windows cleanup hiccups
    }
  }
});

describe("@rsion/sdk-ts — Discovery & Auth", () => {
  it("discovers RSION_HOME, .auth_token, and rsiond.pid active port in priority order", async () => {
    const home = makeTempDir("home");
    const stub = await createStubDaemonServer();
    openStubs.push(stub);

    fs.writeFileSync(path.join(home, ".auth_token"), `${stub.authToken}\n`, "utf8");
    fs.writeFileSync(
      path.join(home, "rsiond.pid"),
      JSON.stringify({ pid: process.pid, port: stub.port, otlpPort: 43180, startedAt: Date.now() }),
      "utf8"
    );

    expect(readAuthToken(home, {})).toBe(stub.authToken);
    expect(readDaemonPidInfo(home, {})?.port).toBe(stub.port);
    expect(discoverDaemonBaseUrl({ rsionHome: home, env: {} })).toBe(`http://127.0.0.1:${stub.port}`);
    expect(
      discoverDaemonBaseUrl({
        rsionHome: home,
        env: { RSION_DAEMON_URL: "http://127.0.0.1:29999/" }
      })
    ).toBe("http://127.0.0.1:29999");

    // Client auto-discovers port + bearer token from rsionHome
    const client = new RsionClient({ rsionHome: home, env: {}, fastPathTimeoutMs: 2000 });
    openClients.push(client);

    const health = await client.healthz();
    expect(health.ok).toBe(true);
    expect(health.version).toBe("0.1.0");

    const st = await client.status();
    expect(st.ok).toBe(true);
    expect(st.paused).toBe(false);
  });

  it("enforces Bearer auth on /v1/* routes while allowing unauthenticated /healthz", async () => {
    const stub = await createStubDaemonServer();
    openStubs.push(stub);

    const badClient = new RsionClient({
      baseUrl: stub.url,
      authToken: "wrong-token",
      fastPathTimeoutMs: 2000
    });
    openClients.push(badClient);

    expect((await badClient.healthz()).ok).toBe(true);
    await expect(badClient.status()).rejects.toMatchObject({
      name: "RsionHttpError",
      statusCode: 401
    } satisfies Partial<RsionHttpError>);
  });
});

describe("@rsion/sdk-ts — Full §10.2 API & createStubDaemonServer()", () => {
  it("supports session-locked L0, frozen dynamic tools, L1 per-session dedup + compact reset, and proxy ledger replay", async () => {
    const stub = await createStubDaemonServer({
      l0Content: "[Preferences] Always use pnpm on Windows.",
      l0AssetIds: ["asset-pref-1"],
      l1Directives: [
        {
          kind: "WarmStartPacket",
          interventionId: "int-l1-1",
          layer: "L1",
          cachePlacement: "turn_trailing_annotation",
          content: "Run tsc -b before vitest",
          assetIds: ["asset-gene-1"],
          estimatedTokens: 12
        }
      ],
      dynamicTools: [
        {
          kind: "DynamicToolPublish",
          toolName: "rsion_tool_smoke_check",
          description: "Run deterministic smoke verification",
          inputSchema: { type: "object", properties: {} },
          execEndpoint: "/v1/tools/execute/asset-tool-1",
          sourceSkillId: "skill-1",
          assetId: "asset-tool-1"
        }
      ]
    });
    openStubs.push(stub);

    const client = new RsionClient({
      baseUrl: stub.url,
      authToken: stub.authToken,
      fastPathTimeoutMs: 2000
    });
    openClients.push(client);

    // 1. Session start locks L0 + freezes dynamic tools
    const start1 = await client.sessionStart({
      sessionId: "sess-1",
      scopeInput: { explicitProjectId: "custom:demo-app" },
      capability: PI_L4_CAPABILITY
    });
    expect(start1.failOpen).toBe(false);
    expect(start1.scope.projectId).toBe("custom:demo-app");
    expect(start1.warmStart?.content).toBe("[Preferences] Always use pnpm on Windows.");
    expect(start1.dynamicTools).toHaveLength(1);

    // Mutate stub's L0 & dynamic tools mid-session -> existing session MUST remain frozen!
    stub.setL0Content("[Preferences] CHANGED MID-SESSION");
    stub.setDynamicTools([]);
    const startRepeat = await client.sessionStart({
      sessionId: "sess-1",
      scopeInput: { explicitProjectId: "custom:demo-app" },
      capability: PI_L4_CAPABILITY
    });
    expect(startRepeat.warmStart?.content).toBe("[Preferences] Always use pnpm on Windows.");
    expect(startRepeat.dynamicTools).toHaveLength(1);

    // 2. Per-session L1 de-dup on /v1/fastpath/intent, cleared by /v1/fastpath/compact
    const intent1 = await client.intent({
      sessionId: "sess-1",
      turnId: "t1",
      text: "run vitest tests",
      dedupPerSession: true
    });
    expect(intent1.directives).toHaveLength(1);
    expect(intent1.steeringSignal).toBe("neutral");

    const intent2 = await client.intent({
      sessionId: "sess-1",
      turnId: "t2",
      text: "still failing, try again",
      dedupPerSession: true
    });
    expect(intent2.directives).toHaveLength(0);
    expect(intent2.steeringSignal).toBe("correction");

    const compactRes = await client.compact("sess-1");
    expect(compactRes.ok).toBe(true);
    expect(compactRes.clearedL1DedupCount).toBe(1);
    expect(compactRes.l0AnchorText).toBe("[Preferences] Always use pnpm on Windows.");

    const intentAfterCompact = await client.intent({
      sessionId: "sess-1",
      turnId: "t3",
      text: "re-run tests after compact",
      dedupPerSession: true
    });
    expect(intentAfterCompact.directives).toHaveLength(1);

    // 3. Proxy Decoration Replay Ledger + single combined /v1/fastpath/proxy-decorate round-trip
    const fp0 = computeProxyMessageFingerprint("openai", "user", 0, "first prompt");
    const decoratedMsg = JSON.stringify({ role: "user", content: "first prompt\n\n<rsion_context>..." });
    const ledgerAck = await client.proxyLedger({
      sessionId: "sess-proxy-1",
      entries: [{ fingerprint: fp0, decoratedJson: decoratedMsg }]
    });
    expect(ledgerAck.accepted).toBe(1);

    const deco1 = await client.proxyDecorate({
      sessionId: "sess-proxy-1",
      provider: "openai",
      scopeInput: { explicitProjectId: "custom:demo-app" },
      historicalFingerprints: [fp0],
      latestUserText: "second turn prompt",
      latestToolResults: []
    });
    expect(deco1.failOpen).toBe(false);
    expect(deco1.l0Locked).toBe("[Preferences] CHANGED MID-SESSION");
    expect(deco1.ledgerReplays[fp0]).toBe(decoratedMsg);
    expect(deco1.l1Context).toContain("Run tsc -b before vitest");

    // Turn 2 on same proxy session -> L1 de-duped while ledger still replays
    const deco2 = await client.proxyDecorate({
      sessionId: "sess-proxy-1",
      provider: "openai",
      scopeInput: { explicitProjectId: "custom:demo-app" },
      historicalFingerprints: [fp0],
      latestUserText: "third turn prompt",
      latestToolResults: []
    });
    expect(deco2.l1Context).toBeUndefined();
    expect(deco2.ledgerReplays[fp0]).toBe(decoratedMsg);

    // 4. Verify exact TECH_SPEC §10.2 paths (zero drift!)
    const paths = stub.recordedRequests.map((r) => r.path);
    expect(paths).toContain("/v1/fastpath/session-start");
    expect(paths).toContain("/v1/fastpath/intent");
    expect(paths).toContain("/v1/fastpath/compact");
    expect(paths).toContain("/v1/proxy/ledger");
    expect(paths).toContain("/v1/fastpath/proxy-decorate");
  });

  it("handles pre-action Constitution blocking, post-action rescue & transform, hooks, events, and governance routes", async () => {
    const stub = await createStubDaemonServer({
      l0Content: "Project memory L0"
    });
    openStubs.push(stub);

    stub.addFailureRescue((req) => {
      if (req.outputText.includes("ERR_PNPM_EPERM")) {
        return {
          kind: "PostFailureRescue",
          interventionId: "int-rescue-1",
          matchedErrorSignature: req.errorSignature ?? "shell:mock",
          verifiedFix: "Close locked file handles and rerun `pnpm install --offline`",
          avoidDeadEnds: ["deleting pnpm-lock.yaml"],
          assetId: "gene-eperm",
          assetVersion: 1
        };
      }
      return null;
    });

    stub.addObservationTransform((req) => {
      if (req.outputText.length > 500) {
        return {
          kind: "ObservationTransform",
          interventionId: "int-tr-1",
          pluginId: "plugin-compact",
          transformedOutput: "[COMPACTED: 3 errors found]",
          tokensSaved: 420
        };
      }
      return null;
    });

    const now = Date.now();
    const seedAsset = DualLayerAssetSchema.parse({
      assetId: "asset-gene-1",
      projectId: "custom:demo",
      assetType: "strategy_gene",
      slug: "pnpm-eperm-fix",
      nicheBucket: "shell:build_test",
      status: "active",
      version: 1,
      policyKey: { projectId: "custom:demo", authContext: "local_dev", sensitivityTier: "internal" },
      portableCore: {
        kind: "strategy_gene",
        title: "Handle pnpm EPERM on Windows",
        summary: "Avoid deleting lockfile when Windows throws EPERM",
        triggerCategories: ["shell"],
        actionPolicy: {
          mode: "advise",
          rule: "Close file locks before reinstalling",
          verifiedFix: "Run pnpm install after closing locks"
        },
        verificationContract: {
          verifierIds: ["cli_code_git"],
          expectedSignal: "exit 0"
        }
      },
      confidence: 0.9,
      createdAt: now,
      updatedAt: now
    });
    stub.addAsset(seedAsset);

    const client = new RsionClient({
      baseUrl: stub.url,
      authToken: stub.authToken,
      fastPathTimeoutMs: 2000
    });
    openClients.push(client);

    // Implicit session upsert on pre-action (no prior session-start) + Constitution block
    const blocked = await client.preAction({
      sessionId: "implicit-sess",
      turnId: "t1",
      actionId: "a1",
      actionCategory: "shell",
      hostToolName: "bash",
      params: { command: "git commit --no-verify -m wip" }
    });
    expect(blocked.decision).toBe("block");
    expect(blocked.guard?.constitutionRuleId).toBe("CONST_NO_SKIP_HOOKS");

    // Post-action rescue + observation transform
    const post = await client.postAction({
      sessionId: "implicit-sess",
      turnId: "t1",
      actionId: "a2",
      actionCategory: "shell",
      hostToolName: "powershell",
      status: "error",
      exitCode: 1,
      outputText: `ERR_PNPM_EPERM ${"noise ".repeat(150)}`
    });
    expect(post.errorSignature).toMatch(/^shell:[a-f0-9]{16}$/);
    expect(post.rescue?.verifiedFix).toContain("pnpm install");
    expect(post.transform?.tokensSaved).toBe(420);

    // Events ingest & episode close
    const ingestRes = await client.ingestEvents({
      sessionId: "implicit-sess",
      events: [
        {
          type: "UserIntentOrSteering",
          sessionId: "implicit-sess",
          turnId: "t1",
          timestamp: now,
          textRedacted: "fix build"
        }
      ]
    });
    expect(ingestRes.accepted).toBe(1);
    expect(stub.recordedEvents).toHaveLength(1);

    const closed = await client.closeEpisode("implicit-sess");
    expect(closed.episodeId).toBeTruthy();

    // Claude & Codex hooks (ZERO permissionDecision: "allow")
    const claudeDeny = await client.invokeHook("claude", "PreToolUse", {
      session_id: "h-1",
      tool_name: "Bash",
      tool_input: { command: "chmod 777 /app" }
    });
    expect(assertNoAutoApprovalOutput(claudeDeny)).toBe(true);
    expect((claudeDeny["hookSpecificOutput"] as Record<string, unknown>)["permissionDecision"]).toBe("deny");

    const codexStart = await client.invokeHook("codex", "SessionStart", {
      session_id: "h-2",
      cwd: process.cwd()
    });
    expect((codexStart["hookSpecificOutput"] as Record<string, unknown>)["additionalContext"]).toBe(
      "Project memory L0"
    );

    // Governance & control routes
    expect((await client.pause()).paused).toBe(true);
    expect((await client.resume()).paused).toBe(false);
    expect((await client.listAssets({ projectId: "custom:demo" })).assets).toHaveLength(1);
    expect((await client.getAsset("asset-gene-1", { revisions: true })).revisions).toHaveLength(1);
    expect((await client.pinAsset("asset-gene-1", true)).asset.pinned).toBe(true);
    expect((await client.muteAsset("asset-gene-1", true)).asset.muted).toBe(true);
    expect((await client.rollbackAsset("asset-gene-1", 1)).asset.version).toBe(2);

    const stats = await client.stats();
    expect(stats.repeatPitfallBlocks).toBeGreaterThanOrEqual(2);
    expect(stats.rescuesDelivered).toBe(1);
    expect(stats.tokensSaved).toBe(420);

    const execRes = await client.executeScriptedTool("asset-tool-1", {
      sessionId: "implicit-sess",
      args: {}
    });
    expect(execRes.ok).toBe(true);

    const flushRes = await client.flushReflection();
    expect(flushRes.processed).toBe(0);

    const purgeRes = await client.purgeProject("custom:demo");
    expect(purgeRes.purgedAssets).toBe(1);
  });

  it("enforces hard 45ms fail-open timeout when daemon stalls or is unreachable", async () => {
    const stub = await createStubDaemonServer({ latencyMs: 180 });
    openStubs.push(stub);

    const client = new RsionClient({
      baseUrl: stub.url,
      authToken: stub.authToken,
      fastPathTimeoutMs: 45
    });
    openClients.push(client);

    const t0 = performance.now();
    const pre = await client.preAction({
      sessionId: "slow-1",
      turnId: "t1",
      actionId: "a1",
      actionCategory: "shell",
      hostToolName: "bash",
      params: { command: "echo hi" }
    });
    const dt = performance.now() - t0;

    expect(pre.failOpen).toBe(true);
    expect(pre.decision).toBe("allow");
    // Must abort well before the 180ms server delay
    expect(dt).toBeLessThan(140);

    const intentRes = await client.intent({
      sessionId: "slow-1",
      turnId: "t1",
      text: "hello",
      dedupPerSession: true
    });
    expect(intentRes.failOpen).toBe(true);
    expect(intentRes.directives).toEqual([]);

    // Unreachable port (closed server) fails open immediately across all fastpath routes
    await stub.close();
    openStubs.pop();

    const startDown = await client.sessionStart({
      sessionId: "down-1",
      scopeInput: { explicitProjectId: "custom:offline" },
      capability: SDK_L4_CAPABILITY
    });
    expect(startDown.failOpen).toBe(true);
    expect(startDown.scope.projectId).toBe("custom:offline");

    const postDown = await client.postAction({
      sessionId: "down-1",
      turnId: "t1",
      actionId: "a1",
      actionCategory: "shell",
      hostToolName: "bash",
      status: "ok",
      outputText: "ok"
    });
    expect(postDown.failOpen).toBe(true);

    const decoDown = await client.proxyDecorate({
      sessionId: "down-1",
      provider: "anthropic",
      scopeInput: { explicitProjectId: "custom:offline" },
      historicalFingerprints: [],
      latestToolResults: []
    });
    expect(decoDown.failOpen).toBe(true);

    const hookDown = await client.invokeHook("claude", "PreToolUse", { tool_name: "Bash" });
    expect(hookDown).toEqual({});

    expect((await client.healthz(200)).ok).toBe(false);
  });
});

describe("@rsion/sdk-ts — Type 4 Agent Middleware (createRsionMiddleware)", () => {
  it("redacts secrets before daemon calls, preserves L0 prefix, blocks dangerous tools, and enriches tool rescues", async () => {
    const stub = await createStubDaemonServer({
      l0Content: "[Invariants] Always run tsc -b before vitest",
      l1Directives: [
        {
          kind: "SkillDispatch",
          interventionId: "int-sk-1",
          mode: "index_only",
          skillId: "sk-1",
          slug: "fix-ts-build",
          name: "Fix TS Build",
          description: "Diagnose composite TS references"
        }
      ]
    });
    openStubs.push(stub);

    stub.addFailureRescue((req) =>
      req.outputText.includes("ECONNREFUSED")
        ? {
            kind: "PostFailureRescue",
            interventionId: "int-r-2",
            matchedErrorSignature: req.errorSignature ?? "http_api:x",
            verifiedFix: "Start the local API server on port 3000 first",
            avoidDeadEnds: ["disabling TLS"],
            assetId: "gene-conn",
            assetVersion: 1
          }
        : null
    );

    stub.addObservationTransform((req) =>
      req.outputText.length > 200
        ? {
            kind: "ObservationTransform",
            interventionId: "int-t-2",
            pluginId: "plug-trim",
            transformedOutput: "trimmed output",
            tokensSaved: 100
          }
        : null
    );

    const mw = createRsionMiddleware({
      clientOptions: { baseUrl: stub.url, authToken: stub.authToken, fastPathTimeoutMs: 2000 },
      scopeInput: { explicitProjectId: "custom:sdk-app" }
    });

    try {
      const secretKey = "sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456";
      const turn1 = await mw.beforeModelCall({
        systemPrompt: "You are a helpful coding agent.",
        userPrompt: `Deploy using key ${secretKey}`
      });

      // System prompt receives locked L0; userPrompt receives L1 context
      expect(turn1.systemPrompt).toContain("<rsion_project_memory>");
      expect(turn1.systemPrompt).toContain("Always run tsc -b before vitest");
      expect(turn1.userPrompt).toContain("<rsion_context>");
      expect(turn1.userPrompt).toContain("Fix TS Build");

      // Turn 2 preserves exact same L0 prefix & de-dups L1
      const turn2 = await mw.beforeModelCall({
        systemPrompt: "You are a helpful coding agent.",
        userPrompt: "Next step"
      });
      expect(turn2.systemPrompt).toBe(turn1.systemPrompt);
      expect(turn2.l1Context).toBeUndefined();

      // wrapTool blocks Constitution violation
      const safeShell = mw.wrapTool(
        "bash",
        async (args: { command: string }) => `ran ${args.command}`
      );
      await expect(safeShell({ command: "git commit --no-verify -m x" })).rejects.toBeInstanceOf(
        RsionToolBlockedError
      );

      // wrapTool returns error string when onBlock="return_error"
      const softShell = mw.wrapTool(
        "bash",
        async (args: { command: string }) => `ran ${args.command}`,
        { onBlock: "return_error" }
      );
      const blockMsg = await softShell({ command: "chmod 777 /tmp/x" });
      expect(blockMsg).toContain("[RSION Guard Blocked]");

      // wrapTool applies ObservationTransform on verbose string result
      const noisyFetch = mw.wrapTool("http_fetch", async (_args: { url: string }) =>
        "verbose-log-line ".repeat(40)
      );
      const compacted = await noisyFetch({ url: "https://example.com" });
      expect(compacted).toBe("trimmed output");

      // wrapTool enriches thrown error with PostFailureRescue
      const failingApi = mw.wrapTool("http_fetch", async (_args: { token: string }) => {
        throw new Error(`ECONNREFUSED using ${secretKey}`);
      });
      await expect(failingApi({ token: secretKey })).rejects.toThrow(
        /Start the local API server on port 3000 first/
      );

      // Defense-in-depth: ZERO plaintext secrets were ever transmitted to rsiond!
      const allTraffic = JSON.stringify(stub.recordedRequests);
      expect(allTraffic).not.toContain(secretKey);

      const compact = await mw.onCompact();
      expect(compact.ok).toBe(true);
      const closed = await mw.onSessionEnd();
      expect(closed.episodeId).toBeTruthy();
    } finally {
      mw.close();
    }
  });

  it("compiles and reuses native win32 rsion-hook.exe and completes loopback HTTP POST roundtrip", async () => {
    if (process.platform !== "win32") return;

    const cscPath = findWindowsCscPath("win32");
    expect(cscPath).toBeTruthy();

    const home = makeTempDir("native-hook");
    const first = ensureNativeWindowsHookBinary(home, "win32");
    expect(first.available).toBe(true);
    expect(first.compiled).toBe(true);
    expect(first.exePath && fs.existsSync(first.exePath)).toBe(true);
    expect(resolveNativeWindowsHookBinary(home, "win32")).toBe(first.exePath);

    // Second invocation hits SHA256 cache without recompiling
    const second = ensureNativeWindowsHookBinary(home, "win32");
    expect(second.available).toBe(true);
    expect(second.compiled).toBe(false);
    expect(second.exePath).toBe(first.exePath);

    // Real loopback HTTP POST roundtrip using rsiond.pid + .auth_token discovery
    let receivedAuth = "";
    let receivedPath = "";
    let receivedBody = "";
    const server = http.createServer((req, res) => {
      receivedPath = req.url ?? "";
      receivedAuth = String(req.headers.authorization ?? "");
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        receivedBody = Buffer.concat(chunks).toString("utf8");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end('{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask"}}');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as AddressInfo).port;
      fs.writeFileSync(path.join(home, "rsiond.pid"), JSON.stringify({ pid: process.pid, port }), "utf8");
      fs.writeFileSync(path.join(home, ".auth_token"), "tok-native-test", "utf8");

      const out = await new Promise<string>((resolve, reject) => {
        const child = spawn(first.exePath!, ["claude", "PreToolUse"], {
          env: { ...process.env, RSION_HOME: home },
          windowsHide: true
        });
        let stdout = "";
        child.stdout.on("data", (chunk: Buffer | string) => {
          stdout += chunk.toString();
        });
        child.on("error", reject);
        child.on("close", () => resolve(stdout));
        child.stdin.end(
          JSON.stringify({ session_id: "s-nat", tool_name: "Bash", tool_input: { command: "pwd" } })
        );
      });
      expect(JSON.parse(out.trim())).toEqual({
        hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask" }
      });
      expect(receivedPath).toBe("/v1/hooks/claude/PreToolUse");
      expect(receivedAuth).toBe("Bearer tok-native-test");
      expect(JSON.parse(receivedBody)).toMatchObject({ session_id: "s-nat", tool_name: "Bash" });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
