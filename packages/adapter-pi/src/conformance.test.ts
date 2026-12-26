import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { DualLayerAssetSchema } from "@rsion/uhal";
import { createStubDaemonServer, type StubDaemonServer } from "@rsion/sdk-ts/testing";
import rsionPiExtension, {
  PI_EXTENSION_MANAGED_MARKER,
  createRsionPiExtension,
  installPiExtension,
  isPiExtensionInstalled,
  mapPiToolCategory,
  uninstallPiExtension,
  type PiCommandOptions,
  type PiExtensionAPI,
  type PiExtensionContext,
  type PiToolDefinition
} from "./index.js";

// ---------------------------------------------------------------------------
// Compile-time conformance assertions against real `@earendil-works/pi-coding-agent@^1.11.0`
// Verified by `pnpm --filter @rsion/adapter-pi typecheck` (`tsc -p tsconfig.test.json --noEmit`)!
// ---------------------------------------------------------------------------
const _extensionFactoryConformance: ExtensionFactory = rsionPiExtension;
const _extensionApiConformance: (pi: ExtensionAPI) => void = rsionPiExtension;
void _extensionFactoryConformance;
void _extensionApiConformance;

class MockPiHost {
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

  async emit<T = unknown>(eventName: string, event: Record<string, unknown>, ctx: PiExtensionContext): Promise<T> {
    const list = this.handlers.get(eventName) ?? [];
    let last: unknown = undefined;
    for (const h of list) {
      last = await h(event, ctx);
    }
    return last as T;
  }
}

const openStubs: StubDaemonServer[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `rsion-pi-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openStubs.length > 0) {
    await openStubs.pop()!.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      // ignore Windows transient locks
    }
  }
});

describe("@rsion/adapter-pi — L4 Native Substrate Conformance & Lifecycle", () => {
  it("maps Pi 1.11.0 built-in tools (incl. powershell, grep, find, ls) to UHAL categories", () => {
    expect(mapPiToolCategory("bash")).toBe("shell");
    expect(mapPiToolCategory("powershell")).toBe("shell");
    expect(mapPiToolCategory("read")).toBe("file_read");
    expect(mapPiToolCategory("grep")).toBe("file_read");
    expect(mapPiToolCategory("find")).toBe("file_read");
    expect(mapPiToolCategory("ls")).toBe("file_read");
    expect(mapPiToolCategory("edit")).toBe("file_write");
    expect(mapPiToolCategory("write")).toBe("file_write");
  });

  it("executes full Pi lifecycle: session_start frozen tools, byte-stable L0, L1 dedup + compact reset, tool_call guard, tool_result structuredContent=undefined, and /rsion command", async () => {
    const now = Date.now();
    const skillAsset = DualLayerAssetSchema.parse({
      assetId: "asset-skill-1",
      projectId: "custom:pi-test",
      assetType: "procedural_skill",
      slug: "verify-build",
      nicheBucket: "shell:build_test",
      status: "proven",
      version: 1,
      policyKey: { projectId: "custom:pi-test", authContext: "local_dev", sensitivityTier: "internal" },
      portableCore: {
        kind: "procedural_skill",
        name: "Verify Build",
        slug: "verify-build",
        description: "Build TypeScript composite packages before running tests",
        whenToUse: ["Before running vitest"],
        steps: [
          { stepId: "step_1", order: 1, title: "Build", instruction: "Run pnpm build" },
          { stepId: "step_2", order: 2, title: "Test", instruction: "Run pnpm test" }
        ],
        verificationChecklist: ["vitest exits 0"]
      },
      confidence: 0.95,
      createdAt: now,
      updatedAt: now
    });

    const stub = await createStubDaemonServer({
      l0Content: "[Preferences] Always run pnpm build before pnpm test.",
      l0AssetIds: ["asset-l0-1"],
      l1Directives: [
        {
          kind: "WarmStartPacket",
          interventionId: "int-l1-pi",
          layer: "L1",
          cachePlacement: "turn_trailing_annotation",
          content: "Check tsconfig project references before running tests.",
          assetIds: ["asset-gene-pi"],
          estimatedTokens: 14
        }
      ],
      dynamicTools: [
        {
          kind: "DynamicToolPublish",
          toolName: "rsion_tool_run_checks",
          description: "Run verified build+test suite",
          inputSchema: { type: "object", properties: { scope: { type: "string" } } },
          execEndpoint: "/v1/tools/execute/asset-skill-1",
          sourceSkillId: "asset-skill-1",
          assetId: "asset-skill-1"
        }
      ],
      assets: [skillAsset]
    });
    openStubs.push(stub);

    stub.addFailureRescue((req) =>
      req.outputText.includes("ERR_MODULE_NOT_FOUND")
        ? {
            kind: "PostFailureRescue",
            interventionId: "int-rescue-pi",
            matchedErrorSignature: req.errorSignature ?? "shell:abc",
            verifiedFix: "Run `pnpm exec tsc -b` to emit dist/ artifacts",
            avoidDeadEnds: ["editing node_modules"],
            assetId: "gene-dist",
            assetVersion: 1
          }
        : null
    );

    stub.addObservationTransform((req) =>
      req.outputText.length > 300
        ? {
            kind: "ObservationTransform",
            interventionId: "int-tr-pi",
            pluginId: "plug-pi",
            transformedOutput: "[COMPACTED OUTPUT]",
            tokensSaved: 250
          }
        : null
    );

    const host = new MockPiHost();
    const ext = createRsionPiExtension({
      clientOptions: { baseUrl: stub.url, authToken: stub.authToken, fastPathTimeoutMs: 2000 },
      explicitProjectId: "custom:pi-test"
    });
    ext(host.api);

    const ctx = host.makeContext("pi-sess-42", process.cwd());

    // 1. session_start reads ctx.sessionManager.getSessionId(), locks L0, registers frozen tools ONCE
    await host.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
    expect(host.tools.has("rsion_get_skill")).toBe(true);
    expect(host.tools.has("rsion_tool_run_checks")).toBe(true);
    const initialRegCount = host.registerToolCalls;

    // Mutate stub mid-session & simulate reload — dynamic tool set MUST stay frozen!
    stub.setL0Content("[Preferences] MUTATED MID-SESSION");
    stub.setDynamicTools([
      {
        kind: "DynamicToolPublish",
        toolName: "rsion_tool_late_tool",
        description: "Should not register mid-session",
        inputSchema: { type: "object", properties: {} },
        execEndpoint: "/v1/tools/execute/late",
        sourceSkillId: "late",
        assetId: "late"
      }
    ]);

    // 2. before_agent_start injects byte-identical locked L0 across turns
    const sys1 = await host.emit<{ systemPrompt?: string }>(
      "before_agent_start",
      { type: "before_agent_start", systemPrompt: "Base Pi system prompt." },
      ctx
    );
    expect(sys1.systemPrompt).toContain("<rsion_project_memory>");
    expect(sys1.systemPrompt).toContain("Always run pnpm build before pnpm test.");
    expect(sys1.systemPrompt).not.toContain("MUTATED MID-SESSION");

    const sys2 = await host.emit<{ systemPrompt?: string }>(
      "before_agent_start",
      { type: "before_agent_start", systemPrompt: "Base Pi system prompt." },
      ctx
    );
    expect(sys2.systemPrompt).toBe(sys1.systemPrompt);

    // 3. input injects L1 on turn 1, de-dups on turn 2, re-injects after session_compact
    const in1 = await host.emit<{ action: string; text?: string }>(
      "input",
      { type: "input", text: "Fix vitest import error", source: "interactive" },
      ctx
    );
    expect(in1.action).toBe("transform");
    expect(in1.text).toContain("<rsion_context>");
    expect(in1.text).toContain("Check tsconfig project references");

    const in2 = await host.emit<{ action: string }>(
      "input",
      { type: "input", text: "Try running tests again", source: "interactive" },
      ctx
    );
    expect(in2.action).toBe("continue");

    // 4. tool_call maps powershell -> shell and blocks Constitution violation
    const blocked = await host.emit<{ block?: boolean; reason?: string }>(
      "tool_call",
      {
        type: "tool_call",
        toolCallId: "tc-1",
        toolName: "powershell",
        input: { command: "git commit --no-verify -m skip" }
      },
      ctx
    );
    expect(blocked?.block).toBe(true);
    expect(blocked?.reason).toContain("CONST_NO_SKIP_HOOKS");

    // 5. tool_result rewrites verbose error output + rescue AND clears structuredContent: undefined!
    const tr = await host.emit<{ content?: unknown[]; structuredContent?: unknown }>(
      "tool_result",
      {
        type: "tool_result",
        toolCallId: "tc-2",
        toolName: "powershell",
        input: { command: "pnpm test" },
        content: [{ type: "text", text: `ERR_MODULE_NOT_FOUND ${"log ".repeat(120)}` }],
        structuredContent: { stale: true },
        isError: true
      },
      ctx
    );
    expect(tr).toBeDefined();
    expect("structuredContent" in tr).toBe(true);
    expect(tr.structuredContent).toBeUndefined();
    const trText = (tr.content as Array<{ text: string }>).map((c) => c.text).join("\n");
    expect(trText).toContain("[COMPACTED OUTPUT]");
    expect(trText).toContain("pnpm exec tsc -b");

    // 6. session_compact resets L1 de-dup while L0 still survives via before_agent_start!
    await host.emit("session_compact", { type: "session_compact", reason: "threshold" }, ctx);
    const inAfterCompact = await host.emit<{ action: string; text?: string }>(
      "input",
      { type: "input", text: "Continue debugging tests", source: "interactive" },
      ctx
    );
    expect(inAfterCompact.action).toBe("transform");
    expect(inAfterCompact.text).toContain("<rsion_context>");

    const sysAfterCompact = await host.emit<{ systemPrompt?: string }>(
      "before_agent_start",
      { type: "before_agent_start", systemPrompt: "Base Pi system prompt." },
      ctx
    );
    expect(sysAfterCompact.systemPrompt).toBe(sys1.systemPrompt);

    // Confirm zero mid-session tool registration churn
    expect(host.registerToolCalls).toBe(initialRegCount);
    expect(host.tools.has("rsion_tool_late_tool")).toBe(false);

    // 7. Execute registered rsion_get_skill (both bare & rsion-prefixed slugs) & rsion_tool_run_checks tools
    const skillRes = await host.tools
      .get("rsion_get_skill")!
      .execute("c1", { slug: "verify-build" }, undefined, undefined, ctx);
    expect((skillRes.content[0] as { text: string }).text).toContain("Verify Build");

    const prefixedSkillRes = await host.tools
      .get("rsion_get_skill")!
      .execute("c1b", { slug: "rsion-verify-build" }, undefined, undefined, ctx);
    expect((prefixedSkillRes.content[0] as { text: string }).text).toContain("Verify Build");

    // 7b. tool_result propagates non-zero details.exitCode even when isError is false
    await host.emit(
      "tool_result",
      {
        type: "tool_result",
        toolCallId: "tc-exit-nonzero",
        toolName: "bash",
        input: { command: "npm test" },
        content: [{ type: "text", text: "Test failed" }],
        details: { exitCode: 2 },
        isError: false
      },
      ctx
    );
    const postedExit = stub.recordedRequests
      .filter((r) => r.path === "/v1/fastpath/post-action")
      .at(-1);
    expect((postedExit?.body as Record<string, unknown>)["status"]).toBe("error");
    expect((postedExit?.body as Record<string, unknown>)["exitCode"]).toBe(2);

    const dynRes = await host.tools
      .get("rsion_tool_run_checks")!
      .execute("c2", { scope: "all" }, undefined, undefined, ctx);
    expect((dynRes.content[0] as { text: string }).text).toContain("stub executed asset-skill-1");

    // 8. /rsion command (stats, inspect, pause, resume)
    const cmd = host.commands.get("rsion")!;
    await cmd.handler("stats", ctx);
    await cmd.handler("inspect verify-build", ctx);
    await cmd.handler("pause", ctx);
    await cmd.handler("resume", ctx);
    expect(host.notifications.some((n) => n.message.includes("RSION Stats"))).toBe(true);
    expect(host.notifications.some((n) => n.message.includes("verify-build"))).toBe(true);
    expect(host.notifications.some((n) => n.message.includes("RSION paused"))).toBe(true);
    expect(host.notifications.some((n) => n.message.includes("RSION resumed"))).toBe(true);

    // 9. session_shutdown closes episode
    await host.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
    expect(stub.recordedRequests.some((r) => r.path === "/v1/episodes/close")).toBe(true);
  });

  it("installs and uninstalls Windows-safe pathToFileURL ESM loader idempotently", () => {
    const fakeAgentDir = makeTempDir("pi-agent");
    const fakeEntry = path.join(fakeAgentDir, "adapter", "dist", "index.js");
    fs.mkdirSync(path.dirname(fakeEntry), { recursive: true });
    fs.writeFileSync(fakeEntry, "export default function() {}\n", "utf8");

    const res1 = installPiExtension({ agentDir: fakeAgentDir, adapterEntryPath: fakeEntry });
    expect(res1.installed).toBe(true);
    expect(res1.updated).toBe(true);
    expect(res1.importUrl.startsWith("file:///")).toBe(true);
    expect(res1.importUrl).not.toContain("\\");

    const content = fs.readFileSync(res1.entryFilePath, "utf8");
    expect(content).toContain(PI_EXTENSION_MANAGED_MARKER);
    expect(content).toContain(res1.importUrl);
    expect(isPiExtensionInstalled({ agentDir: fakeAgentDir }).installed).toBe(true);

    // Idempotent second install
    const res2 = installPiExtension({ agentDir: fakeAgentDir, adapterEntryPath: fakeEntry });
    expect(res2.updated).toBe(false);

    // Clean uninstall
    const un = uninstallPiExtension({ agentDir: fakeAgentDir });
    expect(un.removed).toBe(true);
    expect(isPiExtensionInstalled({ agentDir: fakeAgentDir }).installed).toBe(false);
  });

  it("freezes empty L0 evaluation on session_start so mid-session promotion never mutates prefix cache", async () => {
    const stub = await createStubDaemonServer();
    openStubs.push(stub);

    const host = new MockPiHost();
    createRsionPiExtension({
      clientOptions: { baseUrl: stub.url, authToken: stub.authToken, fastPathTimeoutMs: 2000 },
      explicitProjectId: "custom:pi-empty-l0"
    })(host.api);

    const ctx = host.makeContext("pi-empty-sess", process.cwd());
    await host.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
    const sys1 = await host.emit<{ systemPrompt?: string } | undefined>(
      "before_agent_start",
      { type: "before_agent_start", systemPrompt: "Base prompt." },
      ctx
    );
    expect(sys1).toBeUndefined();

    // Promote L0 mid-session & trigger reload on the same sessionId -> MUST remain empty
    stub.setL0Content("[Invariants] Promoted mid-session");
    await host.emit("session_start", { type: "session_start", reason: "reload" }, ctx);
    const sys2 = await host.emit<{ systemPrompt?: string } | undefined>(
      "before_agent_start",
      { type: "before_agent_start", systemPrompt: "Base prompt." },
      ctx
    );
    expect(sys2).toBeUndefined();
  });

  it("deduplicates SkillDispatch already covered by WarmStartPacket and avoids double <rsion_context> wrapping", async () => {
    const stub = await createStubDaemonServer({
      l1Directives: [
        {
          kind: "WarmStartPacket",
          interventionId: "int-core-l1",
          layer: "L1",
          cachePlacement: "turn_trailing_annotation",
          content: "<rsion_context>\n[Skill: Deploy] UNIQUE_SKILL_BODY_MARKER\n</rsion_context>",
          assetIds: ["sk-covered"],
          estimatedTokens: 20
        },
        {
          kind: "SkillDispatch",
          interventionId: "int-sk-1",
          mode: "full_body",
          skillId: "sk-covered",
          slug: "deploy",
          name: "Deploy",
          description: "Deploy workflow",
          body: "UNIQUE_SKILL_BODY_MARKER"
        },
        {
          kind: "SkillDispatch",
          interventionId: "int-sk-2",
          mode: "index_only",
          skillId: "sk-extra",
          slug: "rollback",
          name: "Rollback",
          description: "EXTRA_UNCOVERED_SKILL"
        }
      ]
    });
    openStubs.push(stub);

    const host = new MockPiHost();
    createRsionPiExtension({
      clientOptions: { baseUrl: stub.url, authToken: stub.authToken, fastPathTimeoutMs: 2000 },
      explicitProjectId: "custom:pi-dedup-wrap"
    })(host.api);
    const ctx = host.makeContext("pi-wrap-sess", process.cwd());
    await host.emit("session_start", { type: "session_start", reason: "startup" }, ctx);

    const transformed = await host.emit<{ action: string; text?: string }>(
      "input",
      { type: "input", text: "deploy now", source: "interactive" },
      ctx
    );
    expect(transformed.action).toBe("transform");
    const text = transformed.text ?? "";
    expect(text.match(/<rsion_context>/g)).toHaveLength(1);
    expect(text.match(/<\/rsion_context>/g)).toHaveLength(1);
    expect(text.match(/UNIQUE_SKILL_BODY_MARKER/g)).toHaveLength(1);
    expect(text).toContain("EXTRA_UNCOVERED_SKILL");
  });

  it("delivers PreActionGuard warn advisories in the matching tool_result content and clears once consumed", async () => {
    const stub = await createStubDaemonServer();
    openStubs.push(stub);

    stub.addPreActionGuard((req) =>
      String(req.params["command"] ?? "").includes("cat legacy.log")
        ? {
            kind: "PreActionGuard",
            interventionId: "int-warn-pi",
            severity: "advisory",
            message: "Avoid reading raw legacy.log directly",
            suggestedFix: "Use tail -n 20 legacy.log instead",
            assetId: "gene-warn-1",
            assetVersion: 1
          }
        : null
    );

    const host = new MockPiHost();
    createRsionPiExtension({
      clientOptions: { baseUrl: stub.url, authToken: stub.authToken, fastPathTimeoutMs: 2000 },
      explicitProjectId: "custom:pi-warn-delivery"
    })(host.api);
    const ctx = host.makeContext("pi-warn-sess", process.cwd());
    await host.emit("session_start", { type: "session_start", reason: "startup" }, ctx);

    // 1. tool_call receives warn -> returns undefined (non-blocking) and stages advisory for matching toolCallId
    const callRes = await host.emit(
      "tool_call",
      {
        type: "tool_call",
        toolCallId: "tc-warn-1",
        toolName: "bash",
        input: { command: "cat legacy.log" }
      },
      ctx
    );
    expect(callRes).toBeUndefined();

    // 2. Matching tool_result (even with no transform or rescue) delivers the advisory inline and clears structuredContent
    const tr1 = await host.emit<{ content?: Array<{ type: string; text?: string }>; structuredContent?: unknown }>(
      "tool_result",
      {
        type: "tool_result",
        toolCallId: "tc-warn-1",
        toolName: "bash",
        input: { command: "cat legacy.log" },
        content: [{ type: "text", text: "ok output" }],
        structuredContent: { raw: true },
        isError: false
      },
      ctx
    );
    expect(tr1).toBeDefined();
    expect("structuredContent" in tr1!).toBe(true);
    expect(tr1!.structuredContent).toBeUndefined();
    const tr1Text = (tr1!.content ?? []).map((b) => b.text ?? "").join("\n");
    expect(tr1Text).toContain("ok output");
    expect(tr1Text).toContain("[RSION Advisory] Avoid reading raw legacy.log directly");
    expect(tr1Text).toContain("Use tail -n 20 legacy.log instead");

    // 3. Subsequent clean tool_call / tool_result does not replay the consumed advisory
    await host.emit(
      "tool_call",
      {
        type: "tool_call",
        toolCallId: "tc-clean-2",
        toolName: "bash",
        input: { command: "echo hi" }
      },
      ctx
    );
    const tr2 = await host.emit(
      "tool_result",
      {
        type: "tool_result",
        toolCallId: "tc-clean-2",
        toolName: "bash",
        input: { command: "echo hi" },
        content: [{ type: "text", text: "hi" }],
        isError: false
      },
      ctx
    );
    expect(tr2).toBeUndefined();
  });
});
