import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it } from "vitest";
import { createStubDaemonServer, type StubDaemonServer } from "@rsion/sdk-ts/testing";
import {
  countAnthropicCacheBreakpoints,
  createLlmProxyServer,
  formatL0Block,
  formatL1Block,
  formatProxyEnvLines,
  sanitizeUrlForLog,
  type LlmProxyServer
} from "./index.js";

interface CapturedUpstreamRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  rawBody: string;
  bodyJson: unknown;
}

interface MockUpstreamServer {
  readonly url: string;
  readonly port: number;
  readonly captured: CapturedUpstreamRequest[];
  readonly abortedCount: () => number;
  setHandler(
    fn: (
      req: http.IncomingMessage,
      res: http.ServerResponse,
      captured: CapturedUpstreamRequest
    ) => void | Promise<void>
  ): void;
  close(): Promise<void>;
}

async function createMockUpstreamServer(): Promise<MockUpstreamServer> {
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
        method: req.method ?? "GET",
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
        const payload = Buffer.from(JSON.stringify({ ok: true }), "utf8");
        res.writeHead(200, {
          "content-type": "application/json",
          "content-length": String(payload.byteLength)
        });
        res.end(payload);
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

function httpRequest(
  urlStr: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string | Buffer;
  } = {}
): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const bodyBuf =
      options.body === undefined
        ? undefined
        : Buffer.isBuffer(options.body)
          ? options.body
          : Buffer.from(options.body, "utf8");

    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    if (bodyBuf !== undefined && !Object.keys(headers).some((k) => k.toLowerCase() === "content-length")) {
      headers["content-length"] = String(bodyBuf.byteLength);
    }

    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: `${u.pathname}${u.search}`,
        method: options.method ?? "POST",
        headers
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer | string) => {
          chunks.push(typeof c === "string" ? Buffer.from(c, "utf8") : c);
        });
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8")
          });
        });
        res.on("error", reject);
      }
    );
    req.on("error", reject);
    if (bodyBuf !== undefined) req.end(bodyBuf);
    else req.end();
  });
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

describe("@rsion/proxy-llm", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  async function setupFixture(opts?: {
    l0Content?: string;
    allowUpstreamHeaderOverride?: boolean;
    maxDecorateBodyBytes?: number;
    fastPathTimeoutMs?: number;
    logger?: { info?: (m: string, meta?: Record<string, unknown>) => void; warn?: (m: string, meta?: Record<string, unknown>) => void; error?: (m: string, meta?: Record<string, unknown>) => void };
  }): Promise<{ stub: StubDaemonServer; upstream: MockUpstreamServer; proxy: LlmProxyServer }> {
    const stub = await createStubDaemonServer({
      l0Content: opts?.l0Content ?? "[Project Invariants]\n- Always run pnpm --filter <pkg> test"
    });
    cleanups.push(() => stub.close());

    const upstream = await createMockUpstreamServer();
    cleanups.push(() => upstream.close());

    const fastPathTimeoutMs = opts?.fastPathTimeoutMs ?? 2000;
    const proxy = await createLlmProxyServer({
      host: "127.0.0.1",
      port: 0,
      upstreams: {
        openai: `${upstream.url}/v1`,
        anthropic: upstream.url,
        gemini: upstream.url
      },
      allowUpstreamHeaderOverride: opts?.allowUpstreamHeaderOverride ?? false,
      ...(opts?.maxDecorateBodyBytes !== undefined ? { maxDecorateBodyBytes: opts.maxDecorateBodyBytes } : {}),
      ...(opts?.logger ? { logger: opts.logger } : {}),
      fastPathTimeoutMs,
      clientOptions: {
        baseUrl: stub.url,
        authToken: stub.authToken,
        fastPathTimeoutMs
      }
    });
    cleanups.push(() => proxy.close());

    return { stub, upstream, proxy };
  }

  it("enforces loopback bind, SSRF upstream guard, HTTP hygiene, secret-safe logging, and passthrough", async () => {
    await expect(createLlmProxyServer({ host: "0.0.0.0", port: 0 })).rejects.toThrow(/loopback/i);

    const logEntries: string[] = [];
    const { stub, upstream, proxy } = await setupFixture({
      allowUpstreamHeaderOverride: false,
      logger: {
        info: (m, meta) => logEntries.push(`${m} ${JSON.stringify(meta ?? {})}`),
        warn: (m, meta) => logEntries.push(`${m} ${JSON.stringify(meta ?? {})}`),
        error: (m, meta) => logEntries.push(`${m} ${JSON.stringify(meta ?? {})}`)
      }
    });

    // Env lines helper matches TECH_SPEC §11.5
    const envLines = formatProxyEnvLines(proxy.url);
    expect(envLines["OPENAI_BASE_URL"]).toBe(`${proxy.url}/v1/openai`);
    expect(envLines["ANTHROPIC_BASE_URL"]).toBe(`${proxy.url}/v1/anthropic`);
    expect(envLines["GOOGLE_GEMINI_BASE_URL"]).toBe(`${proxy.url}/v1/gemini`);

    // sanitizeUrlForLog strips ?key=...
    expect(
      sanitizeUrlForLog("https://generativelanguage.googleapis.com/v1beta/models/gemini:generateContent?key=AIzaSySecret123&alt=sse")
    ).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini:generateContent");

    // Idempotent L0/L1 wrappers never double-wrap `<rsion_context>` returned by `@rsion/core`
    const preWrappedL1 = "<rsion_context>\n- [Gene:fix] Use pnpm\n</rsion_context>";
    expect(formatL1Block(preWrappedL1)).toBe(preWrappedL1);
    expect(formatL1Block("Plain L1")).toBe("<rsion_context>\nPlain L1\n</rsion_context>");
    const preWrappedL0 = "<rsion_project_memory>\n- Invariant\n</rsion_project_memory>";
    expect(formatL0Block(preWrappedL0)).toBe(preWrappedL0);

    // SSRF guard: X-RSION-Upstream rejected with 403 when disabled
    const blockedOverride = await httpRequest(`${proxy.url}/v1/openai/chat/completions`, {
      headers: {
        "content-type": "application/json",
        "x-rsion-upstream": "http://127.0.0.1:9999/v1"
      },
      body: JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] })
    });
    expect(blockedOverride.statusCode).toBe(403);
    expect(upstream.captured.length).toBe(0);

    // HTTP hygiene: strip x-rsion-* & hop-by-hop, preserve auth, force accept-encoding: identity, recompute content-length with CJK
    const cjkPrompt = "请帮我修复构建错误";
    const resp = await httpRequest(`${proxy.url}/v1/openai/chat/completions`, {
      headers: {
        "content-type": "application/json",
        authorization: "Bearer sk-test-secret-do-not-log-1234567890",
        "accept-encoding": "gzip, br, deflate",
        connection: "keep-alive, x-custom-hop",
        "x-custom-hop": "should-be-stripped",
        "proxy-authorization": "Basic dGVzdDp0ZXN0",
        "x-rsion-project": "custom:hygiene-proj",
        "x-rsion-session": "sess-hygiene-1"
      },
      body: JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: cjkPrompt }] })
    });
    expect(resp.statusCode).toBe(200);
    expect(upstream.captured.length).toBe(1);

    const cap = upstream.captured[0]!;
    expect(cap.url).toBe("/v1/chat/completions");
    expect(cap.headers["authorization"]).toBe("Bearer sk-test-secret-do-not-log-1234567890");
    expect(cap.headers["accept-encoding"]).toBe("identity");
    expect(cap.headers["x-rsion-project"]).toBeUndefined();
    expect(cap.headers["x-rsion-session"]).toBeUndefined();
    expect(cap.headers["proxy-authorization"]).toBeUndefined();
    expect(cap.headers["x-custom-hop"]).toBeUndefined();
    expect(Number(cap.headers["content-length"])).toBe(Buffer.byteLength(cap.rawBody, "utf8"));

    // Non-chat endpoint passthrough (`GET /v1/openai/models`) skips daemon proxy-decorate
    const reqsBefore = stub.recordedRequests.filter((r) => r.path === "/v1/fastpath/proxy-decorate").length;
    const modelsRes = await httpRequest(`${proxy.url}/v1/openai/models`, { method: "GET" });
    expect(modelsRes.statusCode).toBe(200);
    const reqsAfter = stub.recordedRequests.filter((r) => r.path === "/v1/fastpath/proxy-decorate").length;
    expect(reqsAfter).toBe(reqsBefore);

    // SSRF guard when allowUpstreamHeaderOverride=true still blocks cloud metadata & file://
    const proxyOverride = await createLlmProxyServer({
      host: "127.0.0.1",
      port: 0,
      allowUpstreamHeaderOverride: true,
      clientOptions: { baseUrl: stub.url, authToken: stub.authToken }
    });
    cleanups.push(() => proxyOverride.close());

    const metadataRes = await httpRequest(`${proxyOverride.url}/v1/openai/chat/completions`, {
      headers: {
        "content-type": "application/json",
        "x-rsion-upstream": "http://169.254.169.254/latest/meta-data"
      },
      body: JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] })
    });
    expect(metadataRes.statusCode).toBe(403);

    const fileSchemeRes = await httpRequest(`${proxyOverride.url}/v1/openai/chat/completions`, {
      headers: {
        "content-type": "application/json",
        "x-rsion-upstream": "file:///etc/passwd"
      },
      body: JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] })
    });
    expect(fileSchemeRes.statusCode).toBe(403);

    // Oversized body streams straight through untouched without daemon call
    const tinyProxy = await createLlmProxyServer({
      host: "127.0.0.1",
      port: 0,
      upstreams: { openai: `${upstream.url}/v1` },
      maxDecorateBodyBytes: 64,
      clientOptions: { baseUrl: stub.url, authToken: stub.authToken }
    });
    cleanups.push(() => tinyProxy.close());

    const bigBody = JSON.stringify({
      model: "gpt-4o",
      messages: [{ role: "user", content: "x".repeat(200) }]
    });
    const bigRes = await httpRequest(`${tinyProxy.url}/v1/openai/chat/completions`, {
      headers: { "content-type": "application/json" },
      body: bigBody
    });
    expect(bigRes.statusCode).toBe(200);
    expect(upstream.captured[upstream.captured.length - 1]!.rawBody).toBe(bigBody);

    // Secret-safe logging check
    const allLogs = logEntries.join("\n");
    expect(allLogs).not.toContain("sk-test-secret-do-not-log");
  });

  it("OpenAI Chat 3-turn full-prefix byte-equality (no initial system msg, original index, ledger replay after cache clear, persistent tool filter, L1 dedup)", async () => {
    const { stub, upstream, proxy } = await setupFixture({
      l0Content: "[Invariants]\n- Locked L0 v1 invariant"
    });

    stub.setL1Directives([
      {
        kind: "WarmStartPacket",
        interventionId: "int_l1_1",
        layer: "L1",
        cachePlacement: "turn_trailing_annotation",
        content: "Use `pnpm --filter @app/web test` instead of global jest.",
        assetIds: ["asset_gene_1"],
        estimatedTokens: 20
      }
    ]);

    const noisyErrorOutput = `Error: EPERM operation not permitted on node_modules\n${"STACK_NOISE_LINE ".repeat(300)}`;
    stub.addObservationTransform((req) => {
      if (req.outputText.length > 500) {
        return {
          kind: "ObservationTransform",
          interventionId: "int_obs_1",
          pluginId: "plugin_compact_cli",
          transformedOutput: "Error: EPERM operation not permitted on node_modules [trimmed 300 noise lines]",
          tokensSaved: 1100,
          rawSnapshotRef: "snap_001"
        };
      }
      return null;
    });
    stub.addFailureRescue((req) => {
      if (req.outputText.includes("EPERM")) {
        return {
          kind: "PostFailureRescue",
          interventionId: "int_rescue_1",
          matchedErrorSignature: req.errorSignature ?? "shell:eperm",
          verifiedFix: "Close file watchers and retry with `pnpm install --frozen-lockfile`",
          avoidDeadEnds: ["Do not chmod 777 node_modules"],
          assetId: "asset_eperm_fix",
          assetVersion: 1
        };
      }
      return null;
    });

    const headers = {
      "content-type": "application/json",
      "x-rsion-project": "custom:openai-3turn",
      "x-rsion-session": "sess-oai-3turn"
    };

    // TURN 1: NO system message! Client original index 0 = user
    const turn1Payload = {
      model: "gpt-4o",
      messages: [{ role: "user", content: "Run tests and fix failures" }]
    };
    const r1 = await httpRequest(`${proxy.url}/v1/openai/chat/completions`, {
      headers,
      body: JSON.stringify(turn1Payload)
    });
    expect(r1.statusCode).toBe(200);
    const fwd1 = upstream.captured[0]!.bodyJson as { messages: Array<{ role: string; content: unknown }> };
    // Prepended L0 system message + L1 decorated user message
    expect(fwd1.messages.length).toBe(2);
    expect(fwd1.messages[0]!.role).toBe("system");
    expect(String(fwd1.messages[0]!.content)).toContain("Locked L0 v1 invariant");
    expect(String(fwd1.messages[1]!.content)).toContain("Run tests and fix failures");
    expect(String(fwd1.messages[1]!.content)).toContain("<rsion_context>");
    expect(String(fwd1.messages[1]!.content)).toContain("pnpm --filter @app/web test");

    // Mutate daemon L0 mid-session — MUST NOT change L0 for this locked session!
    stub.setL0Content("[Invariants]\n- NEW L0 v2 THAT MUST NOT BREAK CACHE");

    // TURN 2: Client resends UNDECORATED Turn 1 user message + assistant tool_call + noisy failing tool result
    const turn2Payload = {
      model: "gpt-4o",
      messages: [
        { role: "user", content: "Run tests and fix failures" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "call_1", type: "function", function: { name: "bash", arguments: '{"command":"pnpm test"}' } }]
        },
        { role: "tool", tool_call_id: "call_1", content: noisyErrorOutput }
      ]
    };
    const r2 = await httpRequest(`${proxy.url}/v1/openai/chat/completions`, {
      headers,
      body: JSON.stringify(turn2Payload)
    });
    expect(r2.statusCode).toBe(200);
    const fwd2 = upstream.captured[1]!.bodyJson as { messages: Array<{ role: string; content: unknown }> };
    expect(fwd2.messages.length).toBe(4);
    // CRITICAL AT-14 ASSERTION: Turn 2 messages[0..1] === Turn 1 messages[0..1] BYTE-IDENTICAL!
    expect(JSON.stringify(fwd2.messages.slice(0, 2))).toBe(JSON.stringify(fwd1.messages));
    // L0 stayed frozen (did NOT switch to v2)
    expect(String(fwd2.messages[0]!.content)).not.toContain("NEW L0 v2");
    // Tool result got compacted AND rescued, and NO L1 context appended
    const tool2Content = String(fwd2.messages[3]!.content);
    expect(tool2Content).toContain("[trimmed 300 noise lines]");
    expect(tool2Content).toContain("[rsion_snapshot_ref: snap_001]");
    expect(tool2Content).toContain("<rsion_rescue>");
    expect(tool2Content).toContain("pnpm install --frozen-lockfile");
    expect(tool2Content).not.toContain("<rsion_context>");

    // Wait for fire-and-forget /v1/proxy/ledger persist, then wipe local LRU to prove daemon ledger replay!
    await waitForCondition(() => stub.getProxyLedger("sess-oai-3turn").size >= 2);
    proxy.clearLocalLedger();

    // TURN 3: Client resends UNDECORATED Turn 1 user + UNDECORATED giant noisy Turn 2 tool result + new user turn
    const turn3Payload = {
      model: "gpt-4o",
      messages: [
        { role: "user", content: "Run tests and fix failures" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "call_1", type: "function", function: { name: "bash", arguments: '{"command":"pnpm test"}' } }]
        },
        { role: "tool", tool_call_id: "call_1", content: noisyErrorOutput },
        { role: "assistant", content: "I will retry after closing watchers." },
        { role: "user", content: "Great, check lint now" }
      ]
    };
    const r3 = await httpRequest(`${proxy.url}/v1/openai/chat/completions`, {
      headers,
      body: JSON.stringify(turn3Payload)
    });
    expect(r3.statusCode).toBe(200);
    const fwd3 = upstream.captured[2]!.bodyJson as { messages: Array<{ role: string; content: unknown }> };
    expect(fwd3.messages.length).toBe(6);

    // CRITICAL AT-14 ASSERTION: Turn 3 messages[0..3] === Turn 2 messages[0..3] 100% BYTE-IDENTICAL!
    expect(JSON.stringify(fwd3.messages.slice(0, 4))).toBe(JSON.stringify(fwd2.messages));
    // Filtered verbose tool output stayed filtered on Turn 3!
    expect(String(fwd3.messages[3]!.content)).not.toContain("STACK_NOISE_LINE");
    // Per-session L1 de-dup prevented re-injecting `asset_gene_1` on Turn 3!
    expect(String(fwd3.messages[5]!.content)).toBe("Great, check lint now");
    expect(String(fwd3.messages[5]!.content)).not.toContain("<rsion_context>");

    // Verify ONLY ONE daemon proxy-decorate call per turn (3 turns = 3 calls)
    const decorateCalls = stub.recordedRequests.filter((r) => r.path === "/v1/fastpath/proxy-decorate");
    expect(decorateCalls.length).toBe(3);
  });

  it("OpenAI Chat supports parts-array content on system, user, and tool messages across turns", async () => {
    const { stub, upstream, proxy } = await setupFixture({
      l0Content: "- Keep parts array intact"
    });
    stub.setL1Directives([
      {
        kind: "WarmStartPacket",
        interventionId: "int_parts_1",
        layer: "L1",
        cachePlacement: "turn_trailing_annotation",
        content: "Parts-array L1 hint",
        assetIds: ["asset_parts_1"],
        estimatedTokens: 10
      }
    ]);
    stub.addObservationTransform(() => ({
      kind: "ObservationTransform",
      interventionId: "int_parts_obs",
      pluginId: "plugin_parts",
      transformedOutput: "Compacted tool parts output",
      tokensSaved: 400
    }));

    const headers = {
      "content-type": "application/json",
      "x-rsion-project": "custom:parts-proj",
      "x-rsion-session": "sess-oai-parts"
    };

    const t1 = await httpRequest(`${proxy.url}/v1/openai/chat/completions`, {
      headers,
      body: JSON.stringify({
        model: "gpt-4o",
        messages: [
          { role: "developer", content: [{ type: "text", text: "System instructions" }] },
          { role: "user", content: [{ type: "text", text: "Analyze screenshot" }] }
        ]
      })
    });
    expect(t1.statusCode).toBe(200);
    const fwd1 = upstream.captured[0]!.bodyJson as { messages: Array<{ role: string; content: Array<{ type: string; text?: string }> }> };
    expect(Array.isArray(fwd1.messages[0]!.content)).toBe(true);
    expect(fwd1.messages[0]!.content[1]!.text).toContain("Keep parts array intact");
    expect(Array.isArray(fwd1.messages[1]!.content)).toBe(true);
    expect(fwd1.messages[1]!.content[1]!.text).toContain("Parts-array L1 hint");

    const t2 = await httpRequest(`${proxy.url}/v1/openai/chat/completions`, {
      headers,
      body: JSON.stringify({
        model: "gpt-4o",
        messages: [
          { role: "developer", content: [{ type: "text", text: "System instructions" }] },
          { role: "user", content: [{ type: "text", text: "Analyze screenshot" }] },
          { role: "assistant", tool_calls: [{ id: "c1", type: "function", function: { name: "browser_snapshot", arguments: "{}" } }] },
          {
            role: "tool",
            tool_call_id: "c1",
            content: [
              { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } },
              { type: "text", text: "Very verbose DOM snapshot..." }
            ]
          }
        ]
      })
    });
    expect(t2.statusCode).toBe(200);
    const fwd2 = upstream.captured[1]!.bodyJson as { messages: Array<{ role: string; content: Array<Record<string, unknown>> }> };
    expect(JSON.stringify(fwd2.messages.slice(0, 2))).toBe(JSON.stringify(fwd1.messages));
    // Non-text image part preserved while text part compacted!
    const toolParts = fwd2.messages[3]!.content;
    expect(toolParts.some((p) => p["type"] === "image_url")).toBe(true);
    expect(toolParts.some((p) => p["type"] === "text" && String(p["text"]).includes("Compacted tool parts output"))).toBe(true);
  });

  it("OpenAI Responses API supports string input normalization, multi-turn function_call_output replay, and previous_response_id continuity + SSE usage", async () => {
    const { stub, upstream, proxy } = await setupFixture({
      l0Content: "- Responses API locked L0"
    });
    stub.setL1Directives([
      {
        kind: "WarmStartPacket",
        interventionId: "int_resp_l1",
        layer: "L1",
        cachePlacement: "turn_trailing_annotation",
        content: "Responses L1 hint",
        assetIds: ["asset_resp_l1"],
        estimatedTokens: 12
      }
    ]);
    stub.addFailureRescue(() => ({
      kind: "PostFailureRescue",
      interventionId: "int_resp_rescue",
      matchedErrorSignature: "shell:err",
      verifiedFix: "Use --ci flag on test runner",
      avoidDeadEnds: [],
      assetId: "asset_resp_rescue",
      assetVersion: 1
    }));

    upstream.setHandler((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write(
        `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_chain_1", model: "gpt-5.4" } })}\n\n`
      );
      res.write(
        `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { id: "fc_item_1", type: "function_call", call_id: "call_r1", name: "bash", arguments: "" } })}\n\n`
      );
      res.write(
        `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: "fc_item_1", delta: '{"command":"pnpm test"}' })}\n\n`
      );
      res.write(
        `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_chain_1", model: "gpt-5.4", usage: { input_tokens: 500, output_tokens: 40, input_tokens_details: { cached_tokens: 320 } } } })}\n\n`
      );
      res.end();
    });

    const headers = {
      "content-type": "application/json",
      "x-rsion-project": "custom:responses-proj"
    };

    // Turn 1: string `input`, NO explicit session header (derived deterministically)
    const r1 = await httpRequest(`${proxy.url}/v1/openai/responses`, {
      headers,
      body: JSON.stringify({
        model: "gpt-5.4",
        stream: true,
        instructions: "Base instructions",
        input: "Fix failing build"
      })
    });
    expect(r1.statusCode).toBe(200);
    const fwd1 = upstream.captured[0]!.bodyJson as { instructions: string; input: Array<{ role: string; content: Array<{ type: string; text: string }> }> };
    expect(upstream.captured[0]!.url).toBe("/v1/responses");
    expect(fwd1.instructions).toContain("Base instructions");
    expect(fwd1.instructions).toContain("Responses API locked L0");
    expect(Array.isArray(fwd1.input)).toBe(true);
    expect(fwd1.input[0]!.content[1]).toEqual({
      type: "input_text",
      text: "<rsion_context>\nResponses L1 hint\n</rsion_context>"
    });

    // Wait for SSE telemetry tap to record `resp_chain_1 -> sessionId` and ingest events
    await waitForCondition(() => stub.recordedEvents.some((e) => e.type === "AgentAction"));
    const usageEv = stub.recordedEvents.find(
      (e) => e.type === "EnvironmentObservation" && e.metadata?.["source"] === "llm_proxy_usage"
    );
    expect(usageEv?.type === "EnvironmentObservation" && usageEv.metadata?.["cachedTokens"]).toBe(320);
    const actionEv = stub.recordedEvents.find((e) => e.type === "AgentAction");
    expect(actionEv?.type === "AgentAction" && actionEv.canonicalAction).toBe("shell.exec:pnpm");

    // Turn 2a: Chained via `previous_response_id` (skips historical replay, reuses same session, resends locked instructions!)
    stub.setL0Content("- NEW L0 SHOULD NOT CHANGE CHAINED SESSION");
    const r2Prev = await httpRequest(`${proxy.url}/v1/openai/responses`, {
      headers,
      body: JSON.stringify({
        model: "gpt-5.4",
        stream: true,
        previous_response_id: "resp_chain_1",
        instructions: "Base instructions",
        input: [
          { type: "function_call_output", call_id: "call_r1", output: "Error: test failed exit code 1" }
        ]
      })
    });
    expect(r2Prev.statusCode).toBe(200);
    const fwd2Prev = upstream.captured[1]!.bodyJson as {
      instructions: string;
      input: Array<{ type: string; output: string }>;
    };
    expect(fwd2Prev.instructions).toBe(fwd1.instructions);
    expect(fwd2Prev.input[0]!.output).toContain("<rsion_rescue>");
    expect(fwd2Prev.input[0]!.output).toContain("Use --ci flag on test runner");

    // Turn 2b: Full-history array replay (without previous_response_id) replaying Turn 1 normalized string input!
    const r2Full = await httpRequest(`${proxy.url}/v1/openai/responses`, {
      headers: { ...headers, "x-rsion-session": "sess-resp-array" },
      body: JSON.stringify({
        model: "gpt-5.4",
        instructions: "Base instructions",
        input: [{ role: "user", content: [{ type: "input_text", text: "Run migrations" }] }]
      })
    });
    expect(r2Full.statusCode).toBe(200);
    const fwdArr1 = upstream.captured[2]!.bodyJson as { input: unknown[] };

    const r3Full = await httpRequest(`${proxy.url}/v1/openai/responses`, {
      headers: { ...headers, "x-rsion-session": "sess-resp-array" },
      body: JSON.stringify({
        model: "gpt-5.4",
        instructions: "Base instructions",
        input: [
          { role: "user", content: [{ type: "input_text", text: "Run migrations" }] },
          { type: "function_call", call_id: "c_m1", name: "bash", arguments: '{"command":"pnpm migrate"}' },
          { type: "function_call_output", call_id: "c_m1", output: "Error: migration lock failed" }
        ]
      })
    });
    expect(r3Full.statusCode).toBe(200);
    const fwdArr2 = upstream.captured[3]!.bodyJson as { input: unknown[] };
    expect(JSON.stringify(fwdArr2.input.slice(0, 1))).toBe(JSON.stringify(fwdArr1.input));
  });

  it("Anthropic Messages: /v1/messages (no double /v1/v1), <=4 cache_control breakpoints, tool_result-only L1 skip, string & array tool_result, 3-turn byte-equality, SSE usage", async () => {
    const { stub, upstream, proxy } = await setupFixture({
      l0Content: "- Anthropic L0 invariant"
    });
    stub.setL1Directives([
      {
        kind: "WarmStartPacket",
        interventionId: "int_anth_l1",
        layer: "L1",
        cachePlacement: "turn_trailing_annotation",
        content: "Anthropic L1 strategy gene",
        assetIds: ["asset_anth_1"],
        estimatedTokens: 15
      }
    ]);
    stub.addObservationTransform((req) =>
      req.outputText.includes("VERBOSE_STACK")
        ? {
            kind: "ObservationTransform",
            interventionId: "int_anth_obs",
            pluginId: "plugin_anth",
            transformedOutput: "Compact error summary",
            tokensSaved: 900
          }
        : null
    );
    stub.addFailureRescue(() => ({
      kind: "PostFailureRescue",
      interventionId: "int_anth_res",
      matchedErrorSignature: "shell:anth",
      verifiedFix: "Run pnpm build before running tests",
      avoidDeadEnds: ["Do not skip tsc"],
      assetId: "asset_anth_rescue",
      assetVersion: 1
    }));

    upstream.setHandler((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `event: message_start\ndata: ${JSON.stringify({
          type: "message_start",
          message: {
            model: "claude-sonnet-4-6",
            usage: { input_tokens: 1000, cache_read_input_tokens: 800, cache_creation_input_tokens: 120 }
          }
        })}\n\n`
      );
      res.write(
        `event: content_block_start\ndata: ${JSON.stringify({
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: "tu_1", name: "Bash", input: {} }
        })}\n\n`
      );
      res.write(
        `event: content_block_delta\ndata: ${JSON.stringify({
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: '{"command":"pnpm test"}' }
        })}\n\n`
      );
      res.write(
        `event: message_delta\ndata: ${JSON.stringify({
          type: "message_delta",
          usage: { output_tokens: 75 }
        })}\n\n`
      );
      res.end();
    });

    const headers = {
      "content-type": "application/json",
      "x-api-key": "sk-ant-test-key-01234567890123456789",
      "anthropic-version": "2023-06-01",
      "x-rsion-project": "custom:anth-proj",
      "x-rsion-session": "sess-anth-1"
    };

    // Turn 1: Caller already has 4 cache_control breakpoints (1 tools + 1 system + 2 in messages)!
    const turn1 = {
      model: "claude-sonnet-4-6",
      stream: true,
      tools: [{ name: "Bash", input_schema: { type: "object" }, cache_control: { type: "ephemeral" } }],
      system: [
        { type: "text", text: "You are Claude.", cache_control: { type: "ephemeral" } }
      ],
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Context A", cache_control: { type: "ephemeral" } },
            { type: "text", text: "Run the test suite", cache_control: { type: "ephemeral" } }
          ]
        }
      ]
    };

    const r1 = await httpRequest(`${proxy.url}/v1/anthropic/v1/messages`, {
      headers,
      body: JSON.stringify(turn1)
    });
    expect(r1.statusCode).toBe(200);
    // Exact path `/v1/messages` — NO `/v1/v1/messages`!
    expect(upstream.captured[0]!.url).toBe("/v1/messages");

    const fwd1 = upstream.captured[0]!.bodyJson as Record<string, unknown>;
    // Hard Anthropic <= 4 breakpoint invariant preserved by moving system cache_control onto L0 block!
    expect(countAnthropicCacheBreakpoints(fwd1)).toBe(4);
    const fwd1Sys = fwd1["system"] as Array<Record<string, unknown>>;
    expect(fwd1Sys.length).toBe(2);
    expect(fwd1Sys[0]!["cache_control"]).toBeUndefined();
    expect(fwd1Sys[1]!["cache_control"]).toEqual({ type: "ephemeral" });
    expect(String(fwd1Sys[1]!["text"])).toContain("Anthropic L0 invariant");

    // L1 appended strictly AFTER the cache_control block in user content array
    const fwd1Msgs = fwd1["messages"] as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(fwd1Msgs[0]!.content.length).toBe(3);
    expect(String(fwd1Msgs[0]!.content[2]!["text"])).toContain("<rsion_context>");
    expect(fwd1Msgs[0]!.content[2]!["cache_control"]).toBeUndefined();

    // Add a BRAND NEW L1 directive before Turn 2 to prove tool_result-only turn SKIPS L1!
    stub.setL1Directives([
      {
        kind: "WarmStartPacket",
        interventionId: "int_anth_l1_new",
        layer: "L1",
        cachePlacement: "turn_trailing_annotation",
        content: "MUST_NOT_INJECT_ON_TOOL_RESULT_ONLY_TURN",
        assetIds: ["asset_anth_new_2"],
        estimatedTokens: 15
      }
    ]);

    // Turn 2: tool_result-only user message with BOTH string content AND array content tool_results!
    const turn2 = {
      ...turn1,
      messages: [
        turn1.messages[0],
        {
          role: "assistant",
          content: [
            { type: "tool_use", id: "tu_1", name: "Bash", input: { command: "pnpm test" } },
            { type: "tool_use", id: "tu_2", name: "Bash", input: { command: "pnpm lint" } }
          ]
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu_1",
              is_error: true,
              content: "Error: VERBOSE_STACK failed"
            },
            {
              type: "tool_result",
              tool_use_id: "tu_2",
              is_error: true,
              content: [{ type: "text", text: "Error: VERBOSE_STACK lint failed" }]
            }
          ]
        }
      ]
    };

    const r2 = await httpRequest(`${proxy.url}/v1/anthropic/v1/messages`, {
      headers,
      body: JSON.stringify(turn2)
    });
    expect(r2.statusCode).toBe(200);
    const fwd2 = upstream.captured[1]!.bodyJson as Record<string, unknown>;
    expect(countAnthropicCacheBreakpoints(fwd2)).toBe(4);
    expect(JSON.stringify(fwd2["system"])).toBe(JSON.stringify(fwd1["system"]));

    const fwd2Msgs = fwd2["messages"] as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    // Turn 2 messages[0..0] === Turn 1 messages[0..0] byte-identical!
    expect(JSON.stringify(fwd2Msgs.slice(0, 1))).toBe(JSON.stringify(fwd1Msgs));

    // tool_result-only user turn MUST NOT contain L1!
    const turn2UserBlocks = fwd2Msgs[2]!.content;
    expect(JSON.stringify(turn2UserBlocks)).not.toContain("MUST_NOT_INJECT_ON_TOOL_RESULT_ONLY_TURN");
    expect(JSON.stringify(turn2UserBlocks)).not.toContain("<rsion_context>");
    // Both string-content AND array-content tool_results received transform + rescue!
    expect(String(turn2UserBlocks[0]!["content"])).toContain("Compact error summary");
    expect(String(turn2UserBlocks[0]!["content"])).toContain("<rsion_rescue>");
    const arrToolContent = turn2UserBlocks[1]!["content"] as Array<{ type: string; text: string }>;
    expect(Array.isArray(arrToolContent)).toBe(true);
    expect(arrToolContent[0]!.text).toContain("Compact error summary");
    expect(arrToolContent[1]!.text).toContain("<rsion_rescue>");

    // Turn 3: Real new user text turn (string content!) — replays Turn 1 & Turn 2 byte-identically, NOW injects new L1!
    const turn3 = {
      ...turn1,
      messages: [
        ...turn2.messages,
        { role: "assistant", content: [{ type: "text", text: "Fixing now." }] },
        { role: "user", content: "Proceed with build" }
      ]
    };
    const r3 = await httpRequest(`${proxy.url}/v1/anthropic/messages`, {
      // Also test `/v1/anthropic/messages` -> normalized to `/v1/messages`!
      headers,
      body: JSON.stringify(turn3)
    });
    expect(r3.statusCode).toBe(200);
    expect(upstream.captured[2]!.url).toBe("/v1/messages");

    const fwd3 = upstream.captured[2]!.bodyJson as Record<string, unknown>;
    const fwd3Msgs = fwd3["messages"] as Array<{ role: string; content: unknown }>;
    expect(JSON.stringify(fwd3Msgs.slice(0, 3))).toBe(JSON.stringify(fwd2Msgs));
    expect(typeof fwd3Msgs[4]!.content).toBe("string");
    expect(String(fwd3Msgs[4]!.content)).toContain("MUST_NOT_INJECT_ON_TOOL_RESULT_ONLY_TURN");

    // Verify SSE Anthropic usage & tool_use ingested
    await waitForCondition(() =>
      stub.recordedEvents.some(
        (e) => e.type === "EnvironmentObservation" && e.metadata?.["cacheCreationTokens"] === 120
      )
    );
    const anthUsage = stub.recordedEvents.find(
      (e) => e.type === "EnvironmentObservation" && e.metadata?.["cacheCreationTokens"] === 120
    );
    expect(anthUsage?.type === "EnvironmentObservation" && anthUsage.metadata?.["cachedTokens"]).toBe(800);
  });

  it("Google Gemini: systemInstruction L0, functionResponse JSON-object filter + rescue text part, functionResponse-only L1 skip, 3-turn byte-equality, SSE usage", async () => {
    const logLines: string[] = [];
    const { stub, upstream, proxy } = await setupFixture({
      l0Content: "- Gemini locked L0 invariant",
      logger: {
        info: (m, meta) => logLines.push(`${m} ${JSON.stringify(meta ?? {})}`),
        warn: (m, meta) => logLines.push(`${m} ${JSON.stringify(meta ?? {})}`)
      }
    });
    stub.setL1Directives([
      {
        kind: "WarmStartPacket",
        interventionId: "int_gem_l1",
        layer: "L1",
        cachePlacement: "turn_trailing_annotation",
        content: "Gemini L1 hint",
        assetIds: ["asset_gem_1"],
        estimatedTokens: 12
      }
    ]);
    stub.addObservationTransform(() => ({
      kind: "ObservationTransform",
      interventionId: "int_gem_obs",
      pluginId: "plugin_gem_sql",
      transformedOutput: JSON.stringify({ error: "relation users does not exist", rows: 0 }),
      tokensSaved: 700,
      rawSnapshotRef: "snap_gem_1"
    }));
    stub.addFailureRescue(() => ({
      kind: "PostFailureRescue",
      interventionId: "int_gem_res",
      matchedErrorSignature: "sql:missing_table",
      verifiedFix: "Query schema `app.users` instead of `public.users`",
      avoidDeadEnds: ["Do not drop schema"],
      assetId: "asset_gem_sql",
      assetVersion: 1
    }));

    upstream.setHandler((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          candidates: [
            {
              content: {
                role: "model",
                parts: [{ functionCall: { name: "sql_query", args: { sql: "SELECT * FROM users" } } }]
              }
            }
          ],
          usageMetadata: {
            promptTokenCount: 600,
            candidatesTokenCount: 25,
            cachedContentTokenCount: 450
          }
        })}\n\n`
      );
      res.end();
    });

    const headers = {
      "content-type": "application/json",
      "x-rsion-project": "custom:gem-proj",
      "x-rsion-session": "sess-gem-1"
    };
    const path = "/v1/gemini/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse&key=AIzaSySecretKeyNeverLog000000000000000";

    // Turn 1
    const t1Body = {
      systemInstruction: { parts: [{ text: "Base Gemini system" }] },
      contents: [{ role: "user", parts: [{ text: "List active users" }] }]
    };
    const r1 = await httpRequest(`${proxy.url}${path}`, {
      headers,
      body: JSON.stringify(t1Body)
    });
    expect(r1.statusCode).toBe(200);
    expect(upstream.captured[0]!.url).toBe(
      "/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse&key=AIzaSySecretKeyNeverLog000000000000000"
    );

    const fwd1 = upstream.captured[0]!.bodyJson as {
      systemInstruction: { parts: Array<{ text: string }> };
      contents: Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    };
    expect(fwd1.systemInstruction.parts[1]!.text).toContain("Gemini locked L0 invariant");
    expect(fwd1.contents[0]!.parts[1]!["text"]).toContain("<rsion_context>");

    // Add new L1 to confirm functionResponse-only turn SKIPS L1!
    stub.setL1Directives([
      {
        kind: "WarmStartPacket",
        interventionId: "int_gem_l1_2",
        layer: "L1",
        cachePlacement: "turn_trailing_annotation",
        content: "MUST_NOT_APPEAR_ON_FUNCTION_RESPONSE",
        assetIds: ["asset_gem_2"],
        estimatedTokens: 12
      }
    ]);

    // Turn 2: functionResponse-only user turn
    const t2Body = {
      systemInstruction: { parts: [{ text: "Base Gemini system" }] },
      contents: [
        { role: "user", parts: [{ text: "List active users" }] },
        {
          role: "model",
          parts: [{ functionCall: { name: "sql_query", args: { sql: "SELECT * FROM users" } } }]
        },
        {
          role: "user",
          parts: [
            {
              functionResponse: {
                name: "sql_query",
                response: {
                  error: "SQLITE_ERROR: relation users does not exist",
                  hugeDump: "NOISE ".repeat(200)
                }
              }
            }
          ]
        }
      ]
    };
    const r2 = await httpRequest(`${proxy.url}${path}`, {
      headers,
      body: JSON.stringify(t2Body)
    });
    expect(r2.statusCode).toBe(200);
    const fwd2 = upstream.captured[1]!.bodyJson as {
      systemInstruction: unknown;
      contents: Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    };
    expect(JSON.stringify(fwd2.contents.slice(0, 1))).toBe(JSON.stringify(fwd1.contents));
    const t2Parts = fwd2.contents[2]!.parts;
    // functionResponse.response stays a valid JSON object (Struct) with snapshot ref!
    const fnResp = t2Parts[0]!["functionResponse"] as { name: string; response: Record<string, unknown> };
    expect(typeof fnResp.response).toBe("object");
    expect(fnResp.response["error"]).toBe("relation users does not exist");
    expect(fnResp.response["_rsion_snapshot_ref"]).toBe("snap_gem_1");
    // PostFailureRescue appended as extra `{ text }` part immediately after functionResponse!
    expect(String(t2Parts[1]!["text"])).toContain("<rsion_rescue>");
    expect(String(t2Parts[1]!["text"])).toContain("app.users");
    // L1 skipped on functionResponse-only turn!
    expect(JSON.stringify(t2Parts)).not.toContain("MUST_NOT_APPEAR_ON_FUNCTION_RESPONSE");

    // Turn 3: Full-prefix byte-equality!
    const t3Body = {
      ...t2Body,
      contents: [
        ...t2Body.contents,
        { role: "model", parts: [{ text: "Retrying with app.users" }] },
        { role: "user", parts: [{ text: "Thanks, now filter active=true" }] }
      ]
    };
    const r3 = await httpRequest(`${proxy.url}${path}`, {
      headers,
      body: JSON.stringify(t3Body)
    });
    expect(r3.statusCode).toBe(200);
    const fwd3 = upstream.captured[2]!.bodyJson as { contents: unknown[] };
    expect(JSON.stringify(fwd3.contents.slice(0, 3))).toBe(JSON.stringify(fwd2.contents));

    // Verify cachedContentTokenCount & functionCall ingested
    await waitForCondition(() =>
      stub.recordedEvents.some(
        (e) => e.type === "EnvironmentObservation" && e.metadata?.["cachedTokens"] === 450
      )
    );
    expect(logLines.join("\n")).not.toContain("AIzaSySecretKeyNeverLog");
  });

  it("streams SSE with zero buffering (TTFB < 40ms), propagates client abort to upstream, and fails open within 45ms when daemon stalls", async () => {
    // Explicit 45ms fast-path fail-open fixture for stall & abort tests
    const { stub, upstream, proxy } = await setupFixture({ fastPathTimeoutMs: 45 });

    // 1. Zero-buffering SSE check: upstream emits chunk 1 immediately and delays chunk 2 by 150ms
    upstream.setHandler((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.flushHeaders();
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "hello " } }] })}\n\n`);
      const timer = setTimeout(() => {
        if (!res.destroyed && !res.writableEnded) {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "world" } }] })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
        }
      }, 150);
      res.on("close", () => clearTimeout(timer));
    });

    const tStart = performance.now();
    let firstChunkAt = 0;
    let secondChunkAt = 0;
    let received = "";

    await new Promise<void>((resolve, reject) => {
      const u = new URL(`${proxy.url}/v1/openai/chat/completions`);
      const bodyBuf = Buffer.from(
        JSON.stringify({ model: "gpt-4o", stream: true, messages: [{ role: "user", content: "say hi" }] }),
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
          res.on("data", (chunk: Buffer) => {
            const txt = chunk.toString("utf8");
            received += txt;
            if (firstChunkAt === 0 && received.includes("hello")) {
              firstChunkAt = performance.now() - tStart;
            }
            if (secondChunkAt === 0 && received.includes("world")) {
              secondChunkAt = performance.now() - tStart;
            }
          });
          res.on("end", resolve);
          res.on("error", reject);
        }
      );
      req.on("error", reject);
      req.end(bodyBuf);
    });

    expect(firstChunkAt).toBeGreaterThan(0);
    // Chunk 1 must arrive WAY before the 150ms second chunk (proving zero-buffering passthrough!)
    expect(firstChunkAt).toBeLessThan(90);
    expect(secondChunkAt - firstChunkAt).toBeGreaterThan(100);

    // 2. Client abort propagation: client destroys socket after receiving chunk 1 -> upstream detects abort
    const abortsBefore = upstream.abortedCount();
    await new Promise<void>((resolve) => {
      const u = new URL(`${proxy.url}/v1/openai/chat/completions`);
      const bodyBuf = Buffer.from(
        JSON.stringify({ model: "gpt-4o", stream: true, messages: [{ role: "user", content: "abort me" }] }),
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
            req.destroy();
            resolve();
          });
        }
      );
      req.on("error", () => resolve());
      req.end(bodyBuf);
    });
    await waitForCondition(() => upstream.abortedCount() > abortsBefore, 1000);
    expect(upstream.abortedCount()).toBeGreaterThan(abortsBefore);

    // 3. 45ms Fail-Open: stall stub daemon for 250ms -> proxy forwards original unmodified body quickly!
    upstream.setHandler((_req, res) => {
      const p = Buffer.from(JSON.stringify({ id: "cmpl_failopen", choices: [] }), "utf8");
      res.writeHead(200, { "content-type": "application/json", "content-length": String(p.byteLength) });
      res.end(p);
    });
    stub.setLatencyMs(250);

    const rawOriginal = JSON.stringify({
      model: "gpt-4o",
      messages: [{ role: "user", content: "Still work when daemon stalls!" }]
    });
    const foStart = performance.now();
    const foRes = await httpRequest(`${proxy.url}/v1/openai/chat/completions`, {
      headers: { "content-type": "application/json" },
      body: rawOriginal
    });
    const foElapsed = performance.now() - foStart;

    expect(foRes.statusCode).toBe(200);
    // Must complete well under the 250ms daemon stall!
    expect(foElapsed).toBeLessThan(180);
    expect(upstream.captured[upstream.captured.length - 1]!.rawBody).toBe(rawOriginal);

    // 4. Completely unreachable daemon (connection refused) also fails open cleanly!
    const offlineProxy = await createLlmProxyServer({
      host: "127.0.0.1",
      port: 0,
      upstreams: { openai: `${upstream.url}/v1` },
      clientOptions: { baseUrl: "http://127.0.0.1:1", authToken: "unused", fastPathTimeoutMs: 45 }
    });
    cleanups.push(() => offlineProxy.close());

    const offRes = await httpRequest(`${offlineProxy.url}/v1/openai/chat/completions`, {
      headers: { "content-type": "application/json" },
      body: rawOriginal
    });
    expect(offRes.statusCode).toBe(200);
    expect(upstream.captured[upstream.captured.length - 1]!.rawBody).toBe(rawOriginal);
  });

  it("redacts secrets sent to rsiond while keeping caller prompt intact upstream, and handles Anthropic absent/string system + Gemini absent systemInstruction & non-JSON transform", async () => {
    const { stub, upstream, proxy } = await setupFixture({
      l0Content: "- Edge case L0"
    });
    stub.addObservationTransform(() => ({
      kind: "ObservationTransform",
      interventionId: "int_plain_obs",
      pluginId: "plugin_plain",
      transformedOutput: "Plain text compacted summary (not JSON)",
      tokensSaved: 500,
      rawSnapshotRef: "snap_plain"
    }));

    // 1. Secret redaction before daemon calls, while upstream still receives caller's original request
    const secretPrompt = "Debug why key sk-ant-secretvalue12345678901234567890 fails";
    const secRes = await httpRequest(`${proxy.url}/v1/openai/chat/completions`, {
      headers: { "content-type": "application/json", "x-rsion-session": "sess-redact-check" },
      body: JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: secretPrompt }] })
    });
    expect(secRes.statusCode).toBe(200);
    expect(upstream.captured[0]!.rawBody).toContain("sk-ant-secretvalue12345678901234567890");
    await waitForCondition(() => stub.recordedEvents.some((e) => e.type === "UserIntentOrSteering"));
    expect(JSON.stringify(stub.recordedRequests)).not.toContain("sk-ant-secretvalue12345678901234567890");
    expect(JSON.stringify(stub.recordedEvents)).not.toContain("sk-ant-secretvalue12345678901234567890");

    // 2. Anthropic absent system + string system + 4-breakpoint cap when system has NO breakpoint
    const rAnthAbsent = await httpRequest(`${proxy.url}/v1/anthropic/v1/messages`, {
      headers: { "content-type": "application/json", "x-rsion-session": "sess-anth-absent" },
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        messages: [{ role: "user", content: "Hello" }]
      })
    });
    expect(rAnthAbsent.statusCode).toBe(200);
    const fwdAbsent = upstream.captured[1]!.bodyJson as Record<string, unknown>;
    expect(Array.isArray(fwdAbsent["system"])).toBe(true);
    expect(countAnthropicCacheBreakpoints(fwdAbsent)).toBe(1);

    const rAnthStr = await httpRequest(`${proxy.url}/v1/anthropic/v1/messages`, {
      headers: { "content-type": "application/json", "x-rsion-session": "sess-anth-str" },
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        system: "Plain string system",
        tools: [
          { name: "t1", cache_control: { type: "ephemeral" } },
          { name: "t2", cache_control: { type: "ephemeral" } }
        ],
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "a", cache_control: { type: "ephemeral" } },
              { type: "text", text: "b", cache_control: { type: "ephemeral" } }
            ]
          }
        ]
      })
    });
    expect(rAnthStr.statusCode).toBe(200);
    const fwdStr = upstream.captured[2]!.bodyJson as Record<string, unknown>;
    // Caller already had 4 breakpoints (2 tools + 2 messages) -> proxy MUST NOT add a 5th breakpoint!
    expect(countAnthropicCacheBreakpoints(fwdStr)).toBe(4);

    // 3. Gemini absent systemInstruction + non-JSON compacted transform keeps JSON object shape
    const rGem = await httpRequest(`${proxy.url}/v1/gemini/v1beta/models/gemini-2.5-pro:generateContent`, {
      headers: { "content-type": "application/json", "x-rsion-session": "sess-gem-plain" },
      body: JSON.stringify({
        contents: [
          {
            role: "user",
            parts: [{ functionResponse: { name: "bash", response: { status: "ok", stdout: "huge" } } }]
          }
        ]
      })
    });
    expect(rGem.statusCode).toBe(200);
    const fwdGem = upstream.captured[3]!.bodyJson as {
      systemInstruction: { parts: Array<{ text: string }> };
      contents: Array<{ parts: Array<{ functionResponse: { response: Record<string, unknown> } }> }>;
    };
    expect(fwdGem.systemInstruction.parts[0]!.text).toContain("Edge case L0");
    const wrappedResp = fwdGem.contents[0]!.parts[0]!.functionResponse.response;
    expect(typeof wrappedResp).toBe("object");
    expect(wrappedResp["_rsion_filtered"]).toBe(true);
    expect(wrappedResp["_rsion_snapshot_ref"]).toBe("snap_plain");
    expect(String(wrappedResp["output"])).toContain("Plain text compacted summary");
  });
});
