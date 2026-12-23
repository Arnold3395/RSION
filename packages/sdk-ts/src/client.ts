import * as http from "node:http";
import * as https from "node:https";
import { performance } from "node:perf_hooks";
import {
  type CompactRequest,
  type CompactResponse,
  type DualLayerAsset,
  type EpisodeCloseRequest,
  type EpisodeCloseResponse,
  type EventsIngestRequest,
  type IntentRequest,
  type IntentResponse,
  type PolicyKey,
  type PostActionRequest,
  type PostActionResponse,
  type PreActionRequest,
  type PreActionResponse,
  type ProjectScope,
  type ProxyDecorateRequest,
  type ProxyDecorateResponse,
  type ProxyLedgerRequest,
  type ScriptedToolExecuteRequest,
  type ScriptedToolExecuteResponse,
  type SessionStartRequest,
  type SessionStartResponse,
  type StatsResponse,
  type StatusResponse
} from "@rsion/uhal";
import { resolveProjectScope } from "@rsion/scope";
import { discoverDaemonBaseUrl, readAuthToken } from "./discovery.js";

export const DEFAULT_FASTPATH_TIMEOUT_MS = 45;
export const DEFAULT_CONTROL_TIMEOUT_MS = 10_000;

export interface HealthzResponse {
  ok: boolean;
  version: string;
  pid: number;
  error?: string;
}

export interface ProjectSummary {
  projectId: string;
  projectHash: string;
  resolverType: ProjectScope["resolverType"];
  workspaceRoot?: string;
  subScope?: string;
  paused?: boolean;
  projectionEnabled?: boolean;
  assetCount?: number;
  createdAt?: number;
  updatedAt?: number;
}

export interface AssetRevisionSummary {
  revId: string;
  assetId: string;
  parentRevId?: string;
  version: number;
  changeReason: string;
  diffJson?: string;
  createdAt: number;
}

export interface ListAssetsQuery {
  projectId?: string;
  type?: DualLayerAsset["assetType"];
  status?: DualLayerAsset["status"];
  q?: string;
}

export interface StatsQuery {
  projectId?: string;
  days?: number;
}

export interface FlushReflectionRequest {
  projectId?: string;
  episodeId?: string;
}

export interface FlushReflectionResponse {
  processed: number;
  results: unknown[];
}

export interface IngestAckResponse {
  accepted: number;
  failOpen?: boolean;
}

export interface RsionClientOptions {
  /** Explicit daemon URL (e.g., `http://127.0.0.1:19421`). Defaults to PID / env / 19421 discovery. */
  baseUrl?: string;
  /** Explicit daemon port (used if `baseUrl` omitted). */
  port?: number;
  /** Explicit bearer auth token (defaults to reading `<rsionHome>/.auth_token`). */
  authToken?: string;
  /** Override `~/.rsion` directory path for token & PID discovery. */
  rsionHome?: string;
  /** Override env map used for discovery. */
  env?: Record<string, string | undefined>;
  /** Hard wall-clock timeout for `/v1/fastpath/*` & hook calls in ms (default 45). */
  fastPathTimeoutMs?: number;
  /** Timeout for control / governance / flush / tool execution calls in ms (default 10_000). */
  controlTimeoutMs?: number;
  /** Enable HTTP keep-alive connection pooling (default true). */
  keepAlive?: boolean;
  /** Optional extra headers sent on every request (e.g. `X-RSION-Auth-Context`). */
  defaultHeaders?: Record<string, string>;
}

export class RsionHttpError extends Error {
  readonly statusCode: number;
  readonly method: string;
  readonly path: string;
  readonly responseBody: string;

  constructor(method: string, reqPath: string, statusCode: number, responseBody: string) {
    super(`RSION daemon ${method} ${reqPath} failed with HTTP ${statusCode}`);
    this.name = "RsionHttpError";
    this.statusCode = statusCode;
    this.method = method;
    this.path = reqPath;
    this.responseBody = responseBody;
  }
}

interface RawHttpResponse {
  statusCode: number;
  bodyText: string;
}

function buildQueryString(params: Record<string, string | number | boolean | undefined>): string {
  const entries: string[] = [];
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === "") continue;
    entries.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  }
  return entries.length > 0 ? `?${entries.join("&")}` : "";
}

/**
 * Lightweight, zero-third-party-dep HTTP/IPC client for `rsiond` (TECH_SPEC §10.2 & §11.1).
 *
 * - Uses Node built-in `node:http` with keep-alive pooling.
 * - Enforces a strict wall-clock 45ms fail-open deadline on all Fast Path & hook calls so
 *   an unreachable, busy, or slow daemon NEVER blocks or crashes the host agent.
 */
export class RsionClient {
  private readonly explicitBaseUrl?: string;
  private readonly explicitPort?: number;
  private readonly explicitAuthToken?: string;
  private readonly rsionHome?: string;
  private readonly env: Record<string, string | undefined>;
  readonly fastPathTimeoutMs: number;
  readonly controlTimeoutMs: number;
  private readonly defaultHeaders: Record<string, string>;
  private readonly httpAgent?: http.Agent;
  private readonly httpsAgent?: https.Agent;
  private cachedToken?: string;

  constructor(options: RsionClientOptions = {}) {
    this.explicitBaseUrl = options.baseUrl?.trim() || undefined;
    this.explicitPort = options.port;
    this.explicitAuthToken = options.authToken?.trim() || undefined;
    this.rsionHome = options.rsionHome;
    this.env = options.env ?? process.env;
    this.fastPathTimeoutMs = options.fastPathTimeoutMs ?? DEFAULT_FASTPATH_TIMEOUT_MS;
    this.controlTimeoutMs = options.controlTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS;
    this.defaultHeaders = { ...(options.defaultHeaders ?? {}) };
    this.cachedToken = this.explicitAuthToken;

    if (options.keepAlive !== false) {
      this.httpAgent = new http.Agent({
        keepAlive: true,
        maxSockets: 16,
        keepAliveMsecs: 30_000
      });
      this.httpsAgent = new https.Agent({
        keepAlive: true,
        maxSockets: 16,
        keepAliveMsecs: 30_000
      });
    }
  }

  /** Resolves current daemon base URL (re-checking `rsiond.pid` if no explicit URL/port was configured). */
  getBaseUrl(): string {
    return discoverDaemonBaseUrl({
      ...(this.explicitBaseUrl ? { baseUrl: this.explicitBaseUrl } : {}),
      ...(this.explicitPort !== undefined ? { port: this.explicitPort } : {}),
      ...(this.rsionHome ? { rsionHome: this.rsionHome } : {}),
      env: this.env
    });
  }

  private getAuthToken(forceReload = false): string | undefined {
    if (this.explicitAuthToken) return this.explicitAuthToken;
    if (!forceReload && this.cachedToken) return this.cachedToken;
    const loaded = readAuthToken(this.rsionHome, this.env);
    if (loaded) {
      this.cachedToken = loaded;
    }
    return loaded;
  }

  /** Destroys pooled keep-alive sockets so short-lived processes exit cleanly. */
  close(): void {
    this.httpAgent?.destroy();
    this.httpsAgent?.destroy();
  }

  /** Alias for `close()`. */
  destroy(): void {
    this.close();
  }

  private requestRaw(
    method: "GET" | "POST" | "DELETE",
    reqPath: string,
    body: unknown,
    timeoutMs: number,
    requireAuth: boolean
  ): Promise<RawHttpResponse> {
    const baseUrl = this.getBaseUrl();
    const targetUrl = new URL(reqPath, `${baseUrl}/`);
    const isHttps = targetUrl.protocol === "https:";
    const payload = body !== undefined ? Buffer.from(JSON.stringify(body), "utf8") : undefined;

    const headers: Record<string, string | number> = {
      Accept: "application/json",
      ...this.defaultHeaders
    };

    if (payload !== undefined) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = payload.byteLength;
    }

    if (requireAuth) {
      const token = this.getAuthToken();
      if (token) {
        headers["Authorization"] = `Bearer ${token}`;
      }
    }

    return new Promise<RawHttpResponse>((resolve, reject) => {
      let settled = false;
      const done = (err: Error | null, res?: RawHttpResponse) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadlineTimer);
        if (err) {
          reject(err);
        } else {
          resolve(res!);
        }
      };

      const transport = isHttps ? https : http;
      const agent = isHttps ? this.httpsAgent : this.httpAgent;

      const req = transport.request(
        {
          protocol: targetUrl.protocol,
          hostname: targetUrl.hostname,
          port: targetUrl.port || (isHttps ? 443 : 80),
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method,
          headers,
          ...(agent ? { agent } : {})
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer | string) => {
            chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
          });
          res.on("end", () => {
            const bodyText = Buffer.concat(chunks).toString("utf8");
            done(null, {
              statusCode: res.statusCode ?? 0,
              bodyText
            });
          });
          res.on("error", (err) => {
            done(err);
          });
        }
      );

      // Hard wall-clock deadline (guards against slow-drip responses that reset idle timeouts)
      const deadlineTimer = setTimeout(() => {
        const timeoutErr = new Error(`RSION request timed out after ${timeoutMs}ms (${method} ${reqPath})`);
        timeoutErr.name = "TimeoutError";
        req.destroy(timeoutErr);
        done(timeoutErr);
      }, timeoutMs);
      deadlineTimer.unref();

      req.on("error", (err) => {
        done(err);
      });

      if (payload !== undefined) {
        req.end(payload);
      } else {
        req.end();
      }
    });
  }

  private async requestJson<T>(
    method: "GET" | "POST" | "DELETE",
    reqPath: string,
    body: unknown,
    timeoutMs: number,
    requireAuth = true
  ): Promise<T> {
    let raw = await this.requestRaw(method, reqPath, body, timeoutMs, requireAuth);

    // If token was rotated by a freshly restarted daemon, reload once and retry if budget allows
    if (raw.statusCode === 401 && requireAuth && !this.explicitAuthToken) {
      const prev = this.cachedToken;
      const fresh = this.getAuthToken(true);
      if (fresh && fresh !== prev) {
        raw = await this.requestRaw(method, reqPath, body, timeoutMs, requireAuth);
      }
    }

    if (raw.statusCode < 200 || raw.statusCode >= 300) {
      throw new RsionHttpError(method, reqPath, raw.statusCode, raw.bodyText);
    }

    if (!raw.bodyText.trim()) {
      return {} as T;
    }
    return JSON.parse(raw.bodyText) as T;
  }

  // ---------------------------------------------------------------------------
  // Health & Status (TECH_SPEC §10.2)
  // ---------------------------------------------------------------------------

  /** Unauthenticated `GET /healthz` probe; returns `{ ok: false, version: "", pid: 0 }` if unreachable. */
  async healthz(timeoutMs = Math.min(this.controlTimeoutMs, 1000)): Promise<HealthzResponse> {
    try {
      return await this.requestJson<HealthzResponse>("GET", "/healthz", undefined, timeoutMs, false);
    } catch (err) {
      return {
        ok: false,
        version: "",
        pid: 0,
        error: err instanceof Error ? err.message : String(err)
      };
    }
  }

  async status(timeoutMs = this.controlTimeoutMs): Promise<StatusResponse> {
    return this.requestJson<StatusResponse>("GET", "/v1/status", undefined, timeoutMs, true);
  }

  async pause(projectId?: string, timeoutMs = this.controlTimeoutMs): Promise<{ ok: boolean; paused: boolean }> {
    return this.requestJson(
      "POST",
      "/v1/pause",
      projectId ? { projectId } : {},
      timeoutMs,
      true
    );
  }

  async resume(projectId?: string, timeoutMs = this.controlTimeoutMs): Promise<{ ok: boolean; paused: boolean }> {
    return this.requestJson(
      "POST",
      "/v1/resume",
      projectId ? { projectId } : {},
      timeoutMs,
      true
    );
  }

  // ---------------------------------------------------------------------------
  // Fast Path Routes (Hard 45ms Fail-Open Contract — TECH_SPEC §10.2 & §11.1)
  // ---------------------------------------------------------------------------

  async sessionStart(
    req: SessionStartRequest,
    timeoutMs = this.fastPathTimeoutMs
  ): Promise<SessionStartResponse> {
    const start = performance.now();
    try {
      return await this.requestJson<SessionStartResponse>(
        "POST",
        "/v1/fastpath/session-start",
        req,
        timeoutMs,
        true
      );
    } catch {
      const fallbackScope: ProjectScope = resolveProjectScope(req.scopeInput, {
        collectDriftAnchors: false
      });
      const fallbackPolicy: PolicyKey = req.policyKey ?? {
        projectId: fallbackScope.projectId,
        authContext: req.policyHints?.authContext ?? "local_dev",
        sensitivityTier: req.policyHints?.sensitivityTier ?? "internal"
      };
      return {
        sessionId: req.sessionId,
        episodeId: "",
        scope: fallbackScope,
        policyKey: fallbackPolicy,
        dynamicTools: [],
        elapsedMs: Math.round((performance.now() - start) * 100) / 100,
        failOpen: true
      };
    }
  }

  async intent(
    req: IntentRequest,
    timeoutMs = this.fastPathTimeoutMs
  ): Promise<IntentResponse> {
    const start = performance.now();
    try {
      return await this.requestJson<IntentResponse>(
        "POST",
        "/v1/fastpath/intent",
        req,
        timeoutMs,
        true
      );
    } catch {
      return {
        steeringSignal: "neutral",
        directives: [],
        elapsedMs: Math.round((performance.now() - start) * 100) / 100,
        failOpen: true
      };
    }
  }

  async preAction(
    req: PreActionRequest,
    timeoutMs = this.fastPathTimeoutMs
  ): Promise<PreActionResponse> {
    const start = performance.now();
    try {
      return await this.requestJson<PreActionResponse>(
        "POST",
        "/v1/fastpath/pre-action",
        req,
        timeoutMs,
        true
      );
    } catch {
      return {
        decision: "allow",
        elapsedMs: Math.round((performance.now() - start) * 100) / 100,
        failOpen: true
      };
    }
  }

  async postAction(
    req: PostActionRequest,
    timeoutMs = this.fastPathTimeoutMs
  ): Promise<PostActionResponse> {
    const start = performance.now();
    try {
      return await this.requestJson<PostActionResponse>(
        "POST",
        "/v1/fastpath/post-action",
        req,
        timeoutMs,
        true
      );
    } catch {
      return {
        elapsedMs: Math.round((performance.now() - start) * 100) / 100,
        failOpen: true
      };
    }
  }

  async proxyDecorate(
    req: ProxyDecorateRequest,
    timeoutMs = this.fastPathTimeoutMs
  ): Promise<ProxyDecorateResponse> {
    const start = performance.now();
    try {
      return await this.requestJson<ProxyDecorateResponse>(
        "POST",
        "/v1/fastpath/proxy-decorate",
        req,
        timeoutMs,
        true
      );
    } catch {
      return {
        sessionId: req.sessionId,
        episodeId: "",
        ledgerReplays: {},
        toolDecorations: {},
        elapsedMs: Math.round((performance.now() - start) * 100) / 100,
        failOpen: true
      };
    }
  }

  async compact(
    reqOrSessionId: CompactRequest | string,
    timeoutMs = this.fastPathTimeoutMs
  ): Promise<CompactResponse> {
    const body: CompactRequest =
      typeof reqOrSessionId === "string" ? { sessionId: reqOrSessionId } : reqOrSessionId;
    try {
      return await this.requestJson<CompactResponse>(
        "POST",
        "/v1/fastpath/compact",
        body,
        timeoutMs,
        true
      );
    } catch {
      return {
        ok: false,
        l0AnchorText: "",
        clearedL1DedupCount: 0
      };
    }
  }

  async proxyLedger(
    req: ProxyLedgerRequest,
    timeoutMs = this.fastPathTimeoutMs
  ): Promise<IngestAckResponse> {
    try {
      return await this.requestJson<IngestAckResponse>(
        "POST",
        "/v1/proxy/ledger",
        req,
        timeoutMs,
        true
      );
    } catch {
      return { accepted: 0, failOpen: true };
    }
  }

  async ingestEvents(
    req: EventsIngestRequest,
    timeoutMs = this.fastPathTimeoutMs
  ): Promise<IngestAckResponse> {
    try {
      return await this.requestJson<IngestAckResponse>(
        "POST",
        "/v1/events/ingest",
        req,
        timeoutMs,
        true
      );
    } catch {
      return { accepted: 0, failOpen: true };
    }
  }

  async closeEpisode(
    reqOrSessionId: EpisodeCloseRequest | string,
    timeoutMs = this.fastPathTimeoutMs
  ): Promise<EpisodeCloseResponse & { failOpen?: boolean }> {
    const body: EpisodeCloseRequest =
      typeof reqOrSessionId === "string" ? { sessionId: reqOrSessionId } : reqOrSessionId;
    try {
      return await this.requestJson<EpisodeCloseResponse>(
        "POST",
        "/v1/episodes/close",
        body,
        timeoutMs,
        true
      );
    } catch {
      return {
        episodeId: body.episodeId ?? "",
        frictionScore: 0,
        queued: false,
        reflectionState: "fail_open",
        failOpen: true
      };
    }
  }

  async invokeHook(
    host: "claude" | "codex",
    event: string,
    payload: Record<string, unknown>,
    timeoutMs = this.fastPathTimeoutMs
  ): Promise<Record<string, unknown>> {
    try {
      return await this.requestJson<Record<string, unknown>>(
        "POST",
        `/v1/hooks/${encodeURIComponent(host)}/${encodeURIComponent(event)}`,
        payload,
        timeoutMs,
        true
      );
    } catch {
      return {};
    }
  }

  // ---------------------------------------------------------------------------
  // Governance, Assets, Tools & Reflection Control Routes (TECH_SPEC §10.2)
  // ---------------------------------------------------------------------------

  async listProjects(
    limit = 50,
    timeoutMs = this.controlTimeoutMs
  ): Promise<{ projects: ProjectSummary[] }> {
    const qs = buildQueryString({ limit });
    return this.requestJson("GET", `/v1/projects${qs}`, undefined, timeoutMs, true);
  }

  async listAssets(
    query: ListAssetsQuery = {},
    timeoutMs = this.controlTimeoutMs
  ): Promise<{ assets: DualLayerAsset[] }> {
    const qs = buildQueryString({
      projectId: query.projectId,
      type: query.type,
      status: query.status,
      q: query.q
    });
    return this.requestJson("GET", `/v1/assets${qs}`, undefined, timeoutMs, true);
  }

  async getAsset(
    assetId: string,
    options: { revisions?: boolean } = {},
    timeoutMs = this.controlTimeoutMs
  ): Promise<{ asset: DualLayerAsset; revisions?: AssetRevisionSummary[] }> {
    const qs = buildQueryString({ revisions: options.revisions ? "true" : undefined });
    return this.requestJson(
      "GET",
      `/v1/assets/${encodeURIComponent(assetId)}${qs}`,
      undefined,
      timeoutMs,
      true
    );
  }

  async pinAsset(
    assetId: string,
    pinned: boolean,
    timeoutMs = this.controlTimeoutMs
  ): Promise<{ ok: boolean; asset: DualLayerAsset }> {
    return this.requestJson(
      "POST",
      `/v1/assets/${encodeURIComponent(assetId)}/pin`,
      { pinned },
      timeoutMs,
      true
    );
  }

  async muteAsset(
    assetId: string,
    muted: boolean,
    timeoutMs = this.controlTimeoutMs
  ): Promise<{ ok: boolean; asset: DualLayerAsset }> {
    return this.requestJson(
      "POST",
      `/v1/assets/${encodeURIComponent(assetId)}/mute`,
      { muted },
      timeoutMs,
      true
    );
  }

  async rollbackAsset(
    assetId: string,
    targetVersion: number,
    timeoutMs = this.controlTimeoutMs
  ): Promise<{ ok: boolean; asset: DualLayerAsset }> {
    return this.requestJson(
      "POST",
      `/v1/assets/${encodeURIComponent(assetId)}/rollback`,
      { targetVersion },
      timeoutMs,
      true
    );
  }

  async purgeProject(
    projectId: string,
    timeoutMs = this.controlTimeoutMs
  ): Promise<{ ok: boolean; purgedAssets: number; cleanedProjections: number }> {
    return this.requestJson(
      "DELETE",
      `/v1/projects/${encodeURIComponent(projectId)}/purge`,
      { confirm: true },
      timeoutMs,
      true
    );
  }

  async stats(
    query: StatsQuery = {},
    timeoutMs = this.controlTimeoutMs
  ): Promise<StatsResponse> {
    const qs = buildQueryString({
      projectId: query.projectId,
      days: query.days
    });
    return this.requestJson<StatsResponse>("GET", `/v1/stats${qs}`, undefined, timeoutMs, true);
  }

  async executeScriptedTool(
    assetId: string,
    req: ScriptedToolExecuteRequest,
    timeoutMs = this.controlTimeoutMs
  ): Promise<ScriptedToolExecuteResponse> {
    return this.requestJson<ScriptedToolExecuteResponse>(
      "POST",
      `/v1/tools/execute/${encodeURIComponent(assetId)}`,
      req,
      timeoutMs,
      true
    );
  }

  async flushReflection(
    req: FlushReflectionRequest = {},
    timeoutMs = Math.max(this.controlTimeoutMs, 30_000)
  ): Promise<FlushReflectionResponse> {
    return this.requestJson<FlushReflectionResponse>(
      "POST",
      "/v1/reflect/flush",
      req,
      timeoutMs,
      true
    );
  }
}
