import * as http from "node:http";
import * as https from "node:https";
import type { AddressInfo } from "node:net";
import { RsionClient } from "@rsion/sdk-ts";
import { redactObject, redactText } from "@rsion/security";
import {
  DEFAULT_PORTS,
  classifyToolCategory,
  computeErrorSignature,
  estimateTokens,
  generateId,
  normalizeCanonicalAction,
  type CanonicalEvent,
  type ProxyDecorateResponse
} from "@rsion/uhal";
import {
  analyzeLlmRequest,
  applyProxyDecorations,
  type AnalyzedRequest,
  type AppliedDecorationResult
} from "./decorators.js";
import {
  DEFAULT_MAX_DECORATE_BODY_BYTES,
  ProxyRouteError,
  assertLoopbackHost,
  buildAllowedUpstreamHosts,
  buildDownstreamResponseHeaders,
  buildUpstreamHeaders,
  getSingleHeader,
  isJsonContentType,
  resolveProxyRoute,
  sanitizePathForLog,
  sanitizeUrlForLog
} from "./http-hygiene.js";
import { ProxyLedgerCache } from "./ledger.js";
import { deriveSessionContext } from "./session.js";
import { LlmTelemetryTap } from "./sse-tap.js";
import {
  DEFAULT_PROXY_UPSTREAMS,
  type DerivedSessionContext,
  type LlmProxyServer,
  type LlmProxyServerOptions,
  type ProxyUpstreamsConfig,
  type ResolvedProxyRoute,
  type TelemetryTapSummary
} from "./types.js";

/** Formats copy-paste environment variable lines for `rsion proxy` (TECH_SPEC §11.5). */
export function formatProxyEnvLines(proxyUrl: string): Readonly<Record<string, string>> {
  const base = proxyUrl.replace(/\/+$/, "");
  return Object.freeze({
    OPENAI_BASE_URL: `${base}/v1/openai`,
    ANTHROPIC_BASE_URL: `${base}/v1/anthropic`,
    GOOGLE_GEMINI_BASE_URL: `${base}/v1/gemini`,
    CODEX_OPENAI_BASE_URL: `openai_base_url = "${base}/v1/openai"`
  });
}

function sendJsonError(
  res: http.ServerResponse,
  statusCode: number,
  code: string,
  message: string
): void {
  if (res.headersSent) return;
  const body = Buffer.from(JSON.stringify({ error: { code, message } }), "utf8");
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(body.byteLength)
  });
  res.end(body);
}

interface BufferedReadResult {
  exceededLimit: boolean;
  buffer: Buffer;
}

/**
 * Buffers an incoming request body up to `maxBytes`. If the body exceeds `maxBytes`,
 * immediately resolves with `{ exceededLimit: true, buffer: accumulatedSoFar }` without
 * destroying `req` so the caller can switch into streaming passthrough mode seamlessly!
 */
function readBodyUpToLimit(
  req: http.IncomingMessage,
  maxBytes: number
): Promise<BufferedReadResult> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;

    const cleanup = () => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
    };

    const onData = (chunk: Buffer | string) => {
      if (done) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      chunks.push(buf);
      total += buf.byteLength;
      if (total > maxBytes) {
        done = true;
        req.pause();
        cleanup();
        resolve({ exceededLimit: true, buffer: Buffer.concat(chunks) });
      }
    };

    const onEnd = () => {
      if (done) return;
      done = true;
      cleanup();
      resolve({ exceededLimit: false, buffer: Buffer.concat(chunks) });
    };

    const onError = (err: Error) => {
      if (done) return;
      done = true;
      cleanup();
      reject(err);
    };

    const onAborted = () => {
      if (done) return;
      done = true;
      cleanup();
      reject(Object.assign(new Error("Client aborted request"), { code: "CLIENT_ABORTED" }));
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
  });
}

function buildCanonicalEventsFromTurn(
  sessionCtx: DerivedSessionContext,
  turnId: string,
  route: ResolvedProxyRoute,
  analyzed: AnalyzedRequest,
  decoration: ProxyDecorateResponse | undefined,
  summary: TelemetryTapSummary,
  upstreamStatus: number,
  isStreaming: boolean
): CanonicalEvent[] {
  const now = Date.now();
  const events: CanonicalEvent[] = [];

  // 1. UserIntentOrSteering (only when non-tool-result user text was present)
  if (analyzed.latestUserText && analyzed.latestUserText.trim().length > 0) {
    events.push({
      eventId: generateId("evt"),
      sessionId: sessionCtx.sessionId,
      timestamp: now,
      type: "UserIntentOrSteering",
      turnId,
      textRedacted: redactText(analyzed.latestUserText.slice(0, 4000))
    });
  }

  // 2. EnvironmentObservation for each newly observed trailing tool result
  for (const tr of analyzed.latestToolResults) {
    const deco = decoration?.toolDecorations[tr.fingerprint];
    const redactedOut = redactText(tr.outputText.slice(0, 4000));
    const rawTok = estimateTokens(tr.outputText);
    const filteredTok = deco?.transform ? estimateTokens(deco.transform.transformedOutput) : undefined;
    const isErr = tr.status === "error" || tr.status === "timeout";

    events.push({
      eventId: generateId("evt"),
      sessionId: sessionCtx.sessionId,
      timestamp: now,
      type: "EnvironmentObservation",
      turnId,
      actionId: generateId("act"),
      status: tr.status,
      ...(isErr ? { errorSignature: computeErrorSignature(redactedOut, tr.actionCategory) } : {}),
      outputSnippetRedacted: redactedOut,
      rawTokenCount: rawTok,
      ...(filteredTok !== undefined ? { filteredTokenCount: filteredTok } : {}),
      metadata: {
        source: "llm_proxy",
        provider: route.provider,
        hostToolName: tr.hostToolName
      }
    });
  }

  // 3. AgentAction for each tool call emitted by the LLM response
  for (const tc of summary.toolCalls) {
    const category = classifyToolCategory(tc.name);
    const redactedParams = redactObject(tc.args);
    events.push({
      eventId: generateId("evt"),
      sessionId: sessionCtx.sessionId,
      timestamp: now,
      type: "AgentAction",
      turnId,
      actionId: tc.id || generateId("act"),
      actionCategory: category,
      hostToolName: tc.name,
      canonicalAction: normalizeCanonicalAction(category, tc.name, redactedParams),
      paramsRedacted: redactedParams
    });
  }

  // 4. Token & Prompt-Cache Usage Telemetry
  events.push({
    eventId: generateId("evt"),
    sessionId: sessionCtx.sessionId,
    timestamp: now,
    type: "EnvironmentObservation",
    turnId,
    actionId: `llm_usage_${turnId}`,
    status: upstreamStatus >= 400 ? "error" : "ok",
    httpStatus: upstreamStatus,
    outputSnippetRedacted: redactText(summary.assistantTextPreview),
    rawTokenCount: summary.usage.inputTokens,
    metadata: {
      source: "llm_proxy_usage",
      provider: route.provider,
      endpointKind: route.endpointKind,
      model: summary.usage.model ?? analyzed.model ?? "",
      inputTokens: summary.usage.inputTokens,
      outputTokens: summary.usage.outputTokens,
      cachedTokens: summary.usage.cachedTokens,
      cacheCreationTokens: summary.usage.cacheCreationTokens,
      streaming: isStreaming
    }
  });

  return events;
}

/**
 * Starts the RSION L1 Transparent LLM API Proxy (`127.0.0.1:19420` by default).
 *
 * Supports OpenAI Chat Completions, OpenAI Responses API, Anthropic Messages API,
 * and Google Gemini GenerateContent / StreamGenerateContent with:
 * - Loopback-only bind + SSRF upstream allowlist/guard
 * - Exact Prefix-Cache-Preserving Injection + Decoration Replay Ledger (original client indices)
 * - Zero-buffering SSE chunk passthrough + `accept-encoding: identity` + exact `content-length`
 * - Client abort propagation to upstream + 45ms fail-open to `rsiond`
 * - Secret-safe logging (never logs `?key=` query strings or auth headers)
 */
export async function createLlmProxyServer(
  options: LlmProxyServerOptions = {}
): Promise<LlmProxyServer> {
  const host = assertLoopbackHost(options.host ?? "127.0.0.1");
  const port = options.port ?? DEFAULT_PORTS.proxyLlm;
  const upstreams: ProxyUpstreamsConfig = {
    openai: options.upstreams?.openai ?? DEFAULT_PROXY_UPSTREAMS.openai,
    anthropic: options.upstreams?.anthropic ?? DEFAULT_PROXY_UPSTREAMS.anthropic,
    gemini: options.upstreams?.gemini ?? DEFAULT_PROXY_UPSTREAMS.gemini
  };
  const allowUpstreamHeaderOverride = options.allowUpstreamHeaderOverride ?? false;
  const allowedHosts = buildAllowedUpstreamHosts(upstreams, options.allowedUpstreamHosts);
  const fastPathTimeoutMs = options.fastPathTimeoutMs ?? 45;
  const maxDecorateBodyBytes = options.maxDecorateBodyBytes ?? DEFAULT_MAX_DECORATE_BODY_BYTES;
  const ownsClient = !options.client;
  const client =
    options.client ??
    new RsionClient({
      fastPathTimeoutMs,
      ...options.clientOptions
    });

  const ledgerCache = new ProxyLedgerCache(
    options.maxCachedSessions ?? 256,
    options.maxLedgerEntriesPerSession ?? 512
  );

  const forwardUpstream = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    route: ResolvedProxyRoute,
    payload:
      | { mode: "buffered"; body: Buffer; isStreamingBodyHint: boolean }
      | { mode: "stream"; prefixBuffer?: Buffer },
    telemetryCtx?: {
      sessionCtx: DerivedSessionContext;
      turnId: string;
      analyzed: AnalyzedRequest;
      decoration?: ProxyDecorateResponse;
    }
  ): void => {
    const isHttps = route.upstreamUrl.protocol === "https:";
    const transport = isHttps ? https : http;

    const upstreamHeaders = buildUpstreamHeaders(
      req.headers,
      payload.mode === "buffered" ? payload.body.byteLength : undefined
    );

    const abortController = new AbortController();
    let aborted = false;
    let upstreamReq: http.ClientRequest | undefined;
    let upstreamResRef: http.IncomingMessage | undefined;

    const triggerAbort = () => {
      if (aborted) return;
      aborted = true;
      abortController.abort();
      upstreamReq?.destroy();
      upstreamResRef?.destroy();
    };

    const onReqAborted = () => triggerAbort();
    const onResClose = () => {
      // In Node 16+/24, `res.on("close")` fires BOTH on normal completion AND premature abort;
      // only abort upstream when the downstream response has NOT finished cleanly!
      if (!res.writableEnded) {
        triggerAbort();
      }
    };

    req.once("aborted", onReqAborted);
    res.once("close", onResClose);

    const cleanupListeners = () => {
      req.off("aborted", onReqAborted);
      res.off("close", onResClose);
    };

    upstreamReq = transport.request(
      {
        protocol: route.upstreamUrl.protocol,
        hostname: route.upstreamUrl.hostname,
        port: route.upstreamUrl.port || (isHttps ? 443 : 80),
        path: `${route.upstreamUrl.pathname}${route.upstreamUrl.search}`,
        method: req.method ?? "POST",
        headers: upstreamHeaders,
        signal: abortController.signal
      },
      (upstreamRes) => {
        upstreamResRef = upstreamRes;
        const statusCode = upstreamRes.statusCode ?? 502;
        const upstreamCt = getSingleHeader(upstreamRes.headers, "content-type") ?? "";
        const isStreamingResp =
          upstreamCt.toLowerCase().includes("text/event-stream") ||
          route.isStreamingHint ||
          (payload.mode === "buffered" && payload.isStreamingBodyHint);

        const outHeaders = buildDownstreamResponseHeaders(upstreamRes.headers, isStreamingResp);

        if (!res.headersSent) {
          res.writeHead(statusCode, outHeaders);
          if (isStreamingResp) {
            res.flushHeaders();
          }
        }

        const tap = telemetryCtx
          ? new LlmTelemetryTap(route.endpointKind, isStreamingResp)
          : undefined;

        upstreamRes.on("data", (chunk: Buffer | string) => {
          const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
          if (!res.destroyed && !res.writableEnded) {
            const ok = res.write(buf);
            if (!ok) {
              upstreamRes.pause();
              res.once("drain", () => {
                if (!aborted) upstreamRes.resume();
              });
            }
          }
          tap?.push(buf);
        });

        upstreamRes.on("end", () => {
          cleanupListeners();
          if (!res.destroyed && !res.writableEnded) {
            res.end();
          }

          if (tap && telemetryCtx) {
            const summary = tap.finish();
            if (summary.usage.responseId) {
              ledgerCache.rememberResponseSession(
                summary.usage.responseId,
                telemetryCtx.sessionCtx.sessionId
              );
            }
            const events = buildCanonicalEventsFromTurn(
              telemetryCtx.sessionCtx,
              telemetryCtx.turnId,
              route,
              telemetryCtx.analyzed,
              telemetryCtx.decoration,
              summary,
              statusCode,
              isStreamingResp
            );
            // Fire-and-forget redacted telemetry ingest
            void client
              .ingestEvents(
                {
                  projectId: telemetryCtx.sessionCtx.projectId,
                  sessionId: telemetryCtx.sessionCtx.sessionId,
                  hostId: "llm-proxy",
                  scopeInput: telemetryCtx.sessionCtx.scopeInput,
                  events
                },
                Math.max(fastPathTimeoutMs, 250)
              )
              .catch(() => {});
          }
        });

        upstreamRes.on("error", (err) => {
          cleanupListeners();
          if (!aborted) {
            options.logger?.warn?.("Upstream response stream error", {
              url: sanitizeUrlForLog(route.upstreamUrl.href),
              error: err.message
            });
            if (!res.headersSent) {
              sendJsonError(res, 502, "upstream_stream_error", "Upstream response error");
            } else if (!res.destroyed && !res.writableEnded) {
              res.destroy(err);
            }
          }
        });
      }
    );

    upstreamReq.on("error", (err) => {
      cleanupListeners();
      if (aborted) return;
      options.logger?.warn?.("Upstream request error", {
        url: sanitizeUrlForLog(route.upstreamUrl.href),
        error: err.message
      });
      if (!res.headersSent) {
        sendJsonError(res, 502, "upstream_unreachable", "Failed to reach upstream LLM API");
      } else if (!res.destroyed && !res.writableEnded) {
        res.destroy(err);
      }
    });

    if (payload.mode === "buffered") {
      upstreamReq.end(payload.body);
    } else {
      if (payload.prefixBuffer && payload.prefixBuffer.byteLength > 0) {
        upstreamReq.write(payload.prefixBuffer);
      }
      req.pipe(upstreamReq);
      req.resume();
    }
  };

  const handleRequest = async (
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> => {
    const rawUrl = req.url ?? "/";
    const method = (req.method ?? "GET").toUpperCase();

    // Unauthenticated proxy health endpoint
    if (method === "GET" && (rawUrl === "/healthz" || rawUrl.startsWith("/healthz?"))) {
      const payload = Buffer.from(JSON.stringify({ ok: true, service: "proxy-llm" }), "utf8");
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "content-length": String(payload.byteLength)
      });
      res.end(payload);
      return;
    }

    let route: ResolvedProxyRoute;
    try {
      route = resolveProxyRoute(
        rawUrl,
        method,
        req.headers,
        upstreams,
        allowedHosts,
        allowUpstreamHeaderOverride
      );
    } catch (err) {
      if (err instanceof ProxyRouteError) {
        sendJsonError(res, err.statusCode, err.code, err.message);
        return;
      }
      sendJsonError(res, 400, "bad_request", "Invalid proxy request");
      return;
    }

    // Non-chat endpoints, non-JSON requests, or declared bodies > 10MB stream straight through untouched
    const declaredLenHeader = getSingleHeader(req.headers, "content-length");
    const declaredLen = declaredLenHeader ? Number(declaredLenHeader) : undefined;
    const isDeclaredOversized =
      declaredLen !== undefined && Number.isFinite(declaredLen) && declaredLen > maxDecorateBodyBytes;

    if (
      route.endpointKind === "passthrough" ||
      !isJsonContentType(req.headers["content-type"]) ||
      isDeclaredOversized
    ) {
      forwardUpstream(req, res, route, { mode: "stream" });
      return;
    }

    // Buffer JSON body up to maxDecorateBodyBytes; seamlessly switch to streaming passthrough if exceeded
    let readResult: BufferedReadResult;
    try {
      readResult = await readBodyUpToLimit(req, maxDecorateBodyBytes);
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === "CLIENT_ABORTED") return;
      sendJsonError(res, 400, "body_read_error", "Failed to read request body");
      return;
    }

    if (readResult.exceededLimit) {
      forwardUpstream(req, res, route, { mode: "stream", prefixBuffer: readResult.buffer });
      return;
    }

    const originalBodyBuf = readResult.buffer;
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(originalBodyBuf.toString("utf8"));
    } catch {
      // Invalid JSON: pass through untouched so upstream returns its native validation error
      forwardUpstream(req, res, route, {
        mode: "buffered",
        body: originalBodyBuf,
        isStreamingBodyHint: route.isStreamingHint
      });
      return;
    }

    if (typeof parsedJson !== "object" || parsedJson === null || Array.isArray(parsedJson)) {
      forwardUpstream(req, res, route, {
        mode: "buffered",
        body: originalBodyBuf,
        isStreamingBodyHint: route.isStreamingHint
      });
      return;
    }

    const parsedBody = parsedJson as Record<string, unknown>;
    const isStreamingBodyHint = parsedBody["stream"] === true || route.isStreamingHint;

    const analyzed = analyzeLlmRequest(route.endpointKind, parsedBody, route.subpath);
    if (!analyzed) {
      forwardUpstream(req, res, route, {
        mode: "buffered",
        body: originalBodyBuf,
        isStreamingBodyHint
      });
      return;
    }

    const sessionCtx = deriveSessionContext({
      provider: route.provider,
      headers: req.headers,
      systemText: analyzed.systemText,
      firstUserText: analyzed.firstUserText,
      ...(analyzed.model ? { model: analyzed.model } : {}),
      ...(analyzed.previousResponseId ? { previousResponseId: analyzed.previousResponseId } : {}),
      ...(options.defaultProjectId ? { defaultProjectId: options.defaultProjectId } : {}),
      ledgerCache
    });

    const turnId = ledgerCache.nextTurnId(sessionCtx.sessionId);

    // Single combined daemon call (`POST /v1/fastpath/proxy-decorate`, <= 45ms fail-open)
    const decorateRes = await client.proxyDecorate(
      {
        sessionId: sessionCtx.sessionId,
        provider: route.provider,
        scopeInput: sessionCtx.scopeInput,
        ...(sessionCtx.policyHints ? { policyHints: sessionCtx.policyHints } : {}),
        ...(sessionCtx.backboneModel ? { backboneModel: sessionCtx.backboneModel } : {}),
        historicalFingerprints: analyzed.historicalFingerprints,
        ...(analyzed.latestUserText ? { latestUserText: redactText(analyzed.latestUserText) } : {}),
        latestToolResults: analyzed.latestToolResults.map((tr) => ({
          fingerprint: tr.fingerprint,
          actionCategory: tr.actionCategory,
          hostToolName: tr.hostToolName,
          status: tr.status,
          outputText: redactText(tr.outputText)
        }))
      },
      fastPathTimeoutMs
    );

    // Fail-Open: if rsiond timed out or is unreachable, forward original unmodified body with zero error!
    if (decorateRes.failOpen) {
      options.logger?.info?.("Fast path proxy-decorate fail-open; forwarding original body", {
        path: sanitizePathForLog(rawUrl),
        provider: route.provider
      });
      forwardUpstream(
        req,
        res,
        route,
        {
          mode: "buffered",
          body: originalBodyBuf,
          isStreamingBodyHint
        },
        { sessionCtx, turnId, analyzed }
      );
      return;
    }

    const mergedReplays = ledgerCache.mergeReplays(
      sessionCtx.sessionId,
      analyzed.historicalFingerprints,
      decorateRes.ledgerReplays
    );

    let applied: AppliedDecorationResult;
    try {
      applied = applyProxyDecorations(parsedBody, analyzed, decorateRes, mergedReplays);
    } catch (err) {
      // Defensive fail-open: never break the caller's LLM call due to decoration error
      options.logger?.warn?.("Proxy decoration error; falling back to unmodified body", {
        path: sanitizePathForLog(rawUrl),
        error: err instanceof Error ? err.message : String(err)
      });
      forwardUpstream(
        req,
        res,
        route,
        {
          mode: "buffered",
          body: originalBodyBuf,
          isStreamingBodyHint
        },
        { sessionCtx, turnId, analyzed, decoration: decorateRes }
      );
      return;
    }

    if (applied.newLedgerEntries.length > 0) {
      // Cache locally immediately (eliminates rapid multi-turn races before async persist finishes)
      ledgerCache.setMany(sessionCtx.sessionId, applied.newLedgerEntries);
      // Fire-and-forget persistence to rsiond (`POST /v1/proxy/ledger`)
      void client
        .proxyLedger(
          {
            sessionId: sessionCtx.sessionId,
            entries: applied.newLedgerEntries
          },
          Math.max(fastPathTimeoutMs, 250)
        )
        .catch(() => {});
    }

    const outboundBodyBuf = applied.changed
      ? Buffer.from(JSON.stringify(applied.mutatedBody), "utf8")
      : originalBodyBuf;

    forwardUpstream(
      req,
      res,
      route,
      {
        mode: "buffered",
        body: outboundBodyBuf,
        isStreamingBodyHint
      },
      { sessionCtx, turnId, analyzed, decoration: decorateRes }
    );
  };

  const server = http.createServer((req, res) => {
    void handleRequest(req, res).catch((err) => {
      options.logger?.error?.("Unhandled proxy request error", {
        path: sanitizePathForLog(req.url),
        error: err instanceof Error ? err.message : String(err)
      });
      if (!res.headersSent) {
        sendJsonError(res, 500, "internal_proxy_error", "Internal proxy error");
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  const boundPort = addr.port;
  const url = `http://${host}:${boundPort}`;

  return {
    host,
    port: boundPort,
    url,
    envLines: formatProxyEnvLines(url),
    clearLocalLedger() {
      ledgerCache.clear();
    },
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.closeAllConnections?.();
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
      if (ownsClient) {
        client.close();
      }
    }
  };
}
