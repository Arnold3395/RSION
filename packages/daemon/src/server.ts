import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  handleClaudeHookEvent,
  type ClaudeHookBackend
} from "@rsion/adapter-claude";
import {
  handleCodexHookEvent,
  type CodexHookBackend
} from "@rsion/adapter-codex";
import type { MockCloudProviderOptions } from "@rsion/cloud-router";
import { FastPathEngine } from "@rsion/core";
import { WorkspaceProjector } from "@rsion/projector";
import { analyzeEpisodeFriction } from "@rsion/reflector";
import { resolvePolicyKey } from "@rsion/security";
import {
  AsyncWriteBuffer,
  RsionStore,
  getRsionPaths,
  loadRsionConfig,
  openDatabase
} from "@rsion/storage";
import {
  CompactRequestSchema,
  EpisodeCloseRequestSchema,
  EventsIngestRequestSchema,
  IntentRequestSchema,
  PostActionRequestSchema,
  PreActionRequestSchema,
  ProxyDecorateRequestSchema,
  ProxyLedgerRequestSchema,
  RSION_VERSION,
  RsionConfigSchema,
  ScriptedToolExecuteRequestSchema,
  SessionStartRequestSchema,
  type AssetStatus,
  type AssetType,
  type CanonicalEvent,
  type EpisodeCloseRequest,
  type EpisodeCloseResponse,
  type RsionConfig
} from "@rsion/uhal";
import {
  ensureDaemonTokens,
  removePidFile,
  verifyBearerToken,
  writePidFile,
  type DaemonTokens
} from "./auth.js";
import { startOtlpReceiver, type OtlpReceiverHandle } from "./otlp-server.js";
import { ConsolidationWorkerHost } from "./worker-client.js";

const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;
const LARGE_MAX_BODY_BYTES = 10 * 1024 * 1024;

export interface StartDaemonOptions {
  rsionHome?: string;
  config?: RsionConfig;
  port?: number;
  otlpPort?: number;
  authToken?: string;
  otlpToken?: string;
  enableOtlp?: boolean;
  writePid?: boolean;
  workerPollIntervalMs?: number;
  mockOptions?: Pick<
    MockCloudProviderOptions,
    "forceOutput" | "forceConstitutionViolation" | "forceSecretLeak" | "simulatedCostUsd" | "simulatedDelayMs"
  >;
}

export interface RsionDaemonHandle {
  readonly host: "127.0.0.1";
  readonly port: number;
  readonly otlpPort: number;
  readonly baseUrl: string;
  readonly otlpBaseUrl: string;
  readonly tokens: DaemonTokens;
  readonly config: RsionConfig;
  readonly engine: FastPathEngine;
  readonly store: RsionStore;
  readonly writeBuffer: AsyncWriteBuffer;
  readonly worker: ConsolidationWorkerHost;
  stop(): Promise<void>;
}

function sendJson(res: http.ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload, "utf8")
  });
  res.end(payload);
}

function readJsonBody(
  req: http.IncomingMessage,
  maxBytes: number
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let failed = false;
    req.on("data", (chunk: Buffer) => {
      if (failed) return;
      total += chunk.byteLength;
      if (total > maxBytes) {
        failed = true;
        reject(Object.assign(new Error("Payload Too Large"), { statusCode: 413 }));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (failed) return;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        resolve(parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {});
      } catch {
        reject(Object.assign(new Error("Invalid JSON body"), { statusCode: 400 }));
      }
    });
    req.on("error", (err) => {
      if (!failed) {
        failed = true;
        reject(err);
      }
    });
  });
}

function hasPotentialLearningSignals(events: readonly CanonicalEvent[]): boolean {
  let actionCount = 0;
  for (const ev of events) {
    if (ev.type === "AgentAction") {
      actionCount++;
    } else if (ev.type === "EnvironmentObservation") {
      if (ev.status === "error" || ev.status === "timeout" || ev.rawTokenCount > 3000) {
        return true;
      }
    } else if (ev.type === "UserIntentOrSteering") {
      if (ev.steeringSignal === "correction" || ev.steeringSignal === "abort_retry") {
        return true;
      }
    } else if (ev.type === "InterventionTelemetry") {
      return true;
    } else if (ev.type === "ExternalOutcome") {
      return true;
    }
  }
  return actionCount >= 2;
}

export async function startRsionDaemon(
  options: StartDaemonOptions = {}
): Promise<RsionDaemonHandle> {
  const rsionHome = options.rsionHome;
  const paths = getRsionPaths(rsionHome);
  const loadedConfig = options.config
    ? RsionConfigSchema.parse(options.config)
    : loadRsionConfig(rsionHome);

  if (loadedConfig.daemon.host !== "127.0.0.1") {
    throw new Error(`RSION daemon must bind strictly to 127.0.0.1 (got ${loadedConfig.daemon.host})`);
  }

  const tokens = ensureDaemonTokens(rsionHome, {
    authToken: options.authToken,
    otlpToken: options.otlpToken
  });

  // Run schema migrations once on startup via a short-lived migrate handle before opening fastpath + worker handles
  const migrateDb = openDatabase(paths.dbPath, { role: "worker", runMigrations: true });
  migrateDb.close();

  // Main-thread connection: read-mostly, busy_timeout STRICTLY <= 20ms (TECH_SPEC §3.1 / #7 #2)
  const store = RsionStore.open(paths.dbPath, {
    role: "fastpath",
    busyTimeoutMs: 20,
    runMigrations: false,
    rsionHome
  });
  const writeBuffer = new AsyncWriteBuffer(store, {
    flushIntervalMs: 50,
    batchTriggerSize: 50,
    chunkSize: 25,
    busyRetryDelayMs: 25
  });
  const engine = new FastPathEngine({
    store,
    config: loadedConfig,
    writeBuffer
  });
  const projector = new WorkspaceProjector(store);

  const worker = new ConsolidationWorkerHost(
    {
      dbPath: paths.dbPath,
      rsionHome,
      config: loadedConfig,
      pollIntervalMs: options.workerPollIntervalMs ?? 2000,
      mockOptions: options.mockOptions
    },
    {
      onInvalidateProject: (projectId) => {
        engine.invalidateProject(projectId);
      }
    }
  );
  await worker.waitUntilReady();

  const pendingWorkerOps = new Set<Promise<unknown>>();
  const trackWorkerOp = <T>(p: Promise<T>): void => {
    const wrapped = p.catch(() => undefined).finally(() => {
      pendingWorkerOps.delete(wrapped);
    });
    pendingWorkerOps.add(wrapped);
  };

  const startedAt = Date.now();
  const controlPort = options.port ?? loadedConfig.daemon.port;
  const requestedOtlpPort = options.otlpPort ?? loadedConfig.daemon.otlpPort;
  let otlpHandle: OtlpReceiverHandle | undefined;

  if (options.enableOtlp !== false) {
    otlpHandle = await startOtlpReceiver({
      port: requestedOtlpPort,
      otlpToken: tokens.otlpToken,
      store,
      writeBuffer,
      config: loadedConfig
    });
  }

  // Helper shared by POST /v1/episodes/close and in-process Claude/Codex hook translators
  const closeEpisodeHandler = async (
    req: EpisodeCloseRequest
  ): Promise<EpisodeCloseResponse> => {
    await writeBuffer.drain(500);
    const episode = req.episodeId
      ? store.getEpisode(req.episodeId)
      : store.getActiveEpisodeForSession(req.sessionId);
    if (!episode) {
      return {
        episodeId: req.episodeId ?? `ep_missing_${req.sessionId}`,
        frictionScore: 0,
        queued: false,
        reflectionState: "skipped_low_friction"
      };
    }

    if (episode.closedAt !== undefined && episode.reflectionState !== "open") {
      return {
        episodeId: episode.episodeId,
        frictionScore: episode.frictionScore,
        queued: episode.reflectionState === "queued",
        reflectionState: episode.reflectionState
      };
    }

    const events = store.getEpisodeEvents(episode.episodeId);
    const outcomes = store.getExternalOutcomes(episode.episodeId);
    const preAnalysis = analyzeEpisodeFriction(events, outcomes);
    const paused = engine.isPaused(episode.projectId);
    const shouldQueue =
      !paused &&
      (preAnalysis.score >= loadedConfig.reflection.frictionThresholdTier1 ||
        hasPotentialLearningSignals(events));

    if (!shouldQueue) {
      store.closeEpisode(episode.episodeId, {
        frictionScore: preAnalysis.score,
        reflectionState: "skipped_low_friction"
      });
      return {
        episodeId: episode.episodeId,
        frictionScore: preAnalysis.score,
        queued: false,
        reflectionState: "skipped_low_friction"
      };
    }

    store.closeEpisode(episode.episodeId, {
      frictionScore: preAnalysis.score,
      reflectionState: "queued"
    });
    store.enqueueReflectionJob({
      episodeId: episode.episodeId,
      projectId: episode.projectId
    });
    worker.kick();

    return {
      episodeId: episode.episodeId,
      frictionScore: preAnalysis.score,
      queued: true,
      reflectionState: "queued"
    };
  };

  // In-process hook backend (zero extra loopback hop for /v1/hooks/{claude,codex}/:event)
  const inProcessHookBackend: ClaudeHookBackend & CodexHookBackend = {
    sessionStart: async (req) => {
      const resp = engine.onSessionStart(req);
      if (Object.keys(resp.scope.driftAnchors ?? {}).length > 0) {
        trackWorkerOp(worker.checkDrift(resp.scope.projectId, resp.scope.driftAnchors));
      }
      return resp;
    },
    intent: async (req) => engine.onUserIntent(req),
    preAction: async (req) => engine.onPreAction(req),
    postAction: async (req) => engine.onPostAction(req),
    compact: async (req) => engine.onCompact(req),
    closeEpisode: closeEpisodeHandler
  };

  let stopFn!: () => Promise<void>;

  const server = http.createServer((req, res) => {
    void (async () => {
      const method = req.method ?? "GET";
      const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = parsedUrl.pathname;

      // Unauthenticated liveness probe (zero secrets/data exposed)
      if (method === "GET" && pathname === "/healthz") {
        sendJson(res, 200, { ok: true, version: RSION_VERSION, pid: process.pid });
        return;
      }

      // Master Bearer auth strictly enforced on ALL /v1/* routes (OTLP token rejected!)
      if (!verifyBearerToken(req.headers["authorization"], tokens.authToken)) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }

      const maxBody =
        pathname === "/v1/fastpath/proxy-decorate" || pathname === "/v1/events/ingest"
          ? LARGE_MAX_BODY_BYTES
          : DEFAULT_MAX_BODY_BYTES;

      let body: Record<string, unknown> = {};
      if (method === "POST" || method === "DELETE" || method === "PUT" || method === "PATCH") {
        try {
          body = await readJsonBody(req, maxBody);
        } catch (err) {
          const code = (err as { statusCode?: number }).statusCode ?? 400;
          sendJson(res, code, { error: err instanceof Error ? err.message : "Bad Request" });
          return;
        }
      }

      try {
        // ---- Control & Status ----
        if (method === "GET" && pathname === "/v1/status") {
          const spend = store.getSpendSnapshot();
          const dailyCap = loadedConfig.budget.dailyUsdCap;
          const monthlyCap = loadedConfig.budget.monthlyUsdCap;
          const projects = store.listProjects(1000);
          const assets = store.listAssets({ includeMuted: true, limit: 5000 });
          sendJson(res, 200, {
            ok: true,
            version: RSION_VERSION,
            pid: process.pid,
            uptimeMs: Date.now() - startedAt,
            paused: engine.isPaused(),
            queuePending: store.getPendingJobCount(),
            budget: {
              todayUsd: spend.todayUsd,
              monthUsd: spend.monthUsd,
              dailyCap,
              monthlyCap,
              circuitOpen: spend.todayUsd >= dailyCap || spend.monthUsd >= monthlyCap
            },
            projectCount: projects.length,
            assetCount: assets.length
          });
          return;
        }

        if (method === "POST" && pathname === "/v1/pause") {
          const projectId = typeof body["projectId"] === "string" ? body["projectId"] : undefined;
          engine.pause(projectId);
          if (projectId) store.setProjectPaused(projectId, true);
          sendJson(res, 200, { ok: true, paused: true });
          return;
        }

        if (method === "POST" && pathname === "/v1/resume") {
          const projectId = typeof body["projectId"] === "string" ? body["projectId"] : undefined;
          engine.resume(projectId);
          if (projectId) store.setProjectPaused(projectId, false);
          sendJson(res, 200, { ok: true, paused: false });
          return;
        }

        if (method === "POST" && pathname === "/v1/shutdown") {
          sendJson(res, 200, { ok: true, stopping: true });
          setImmediate(() => {
            void stopFn();
          });
          return;
        }

        // ---- Fast Path Endpoints ----
        if (method === "POST" && pathname === "/v1/fastpath/session-start") {
          const parsed = SessionStartRequestSchema.parse(body);
          const resp = engine.onSessionStart(parsed, {
            headers: req.headers as Record<string, string | readonly string[] | undefined>,
            trustedControlApi: true
          });
          if (Object.keys(resp.scope.driftAnchors ?? {}).length > 0) {
            trackWorkerOp(worker.checkDrift(resp.scope.projectId, resp.scope.driftAnchors));
          }
          sendJson(res, 200, resp);
          return;
        }

        if (method === "POST" && pathname === "/v1/fastpath/intent") {
          const parsed = IntentRequestSchema.parse(body);
          const resp = engine.onUserIntent(parsed);
          sendJson(res, 200, resp);
          return;
        }

        if (method === "POST" && pathname === "/v1/fastpath/pre-action") {
          const parsed = PreActionRequestSchema.parse(body);
          const resp = engine.onPreAction(parsed);
          sendJson(res, 200, resp);
          return;
        }

        if (method === "POST" && pathname === "/v1/fastpath/post-action") {
          const parsed = PostActionRequestSchema.parse(body);
          const resp = engine.onPostAction(parsed);
          sendJson(res, 200, resp);
          return;
        }

        if (method === "POST" && pathname === "/v1/fastpath/proxy-decorate") {
          const parsed = ProxyDecorateRequestSchema.parse(body);
          const resp = engine.onProxyDecorate(parsed, {
            headers: req.headers as Record<string, string | readonly string[] | undefined>
          });
          sendJson(res, 200, resp);
          return;
        }

        if (method === "POST" && pathname === "/v1/fastpath/compact") {
          const parsed = CompactRequestSchema.parse(body);
          const resp = engine.onCompact(parsed);
          sendJson(res, 200, resp);
          return;
        }

        if (method === "POST" && pathname === "/v1/proxy/ledger") {
          const parsed = ProxyLedgerRequestSchema.parse(body);
          const accepted = engine.recordProxyLedger(parsed.sessionId, parsed.entries);
          sendJson(res, 202, { accepted });
          return;
        }

        // ---- Events & Episodes ----
        if (method === "POST" && pathname === "/v1/events/ingest") {
          const parsed = EventsIngestRequestSchema.parse(body);
          const existingSess = store.getSession(parsed.sessionId);
          const projectId = existingSess?.projectId ?? parsed.projectId ?? "cluster:default";
          const policyKey =
            existingSess?.policyKey ??
            resolvePolicyKey({ projectId, hostId: parsed.hostId }, loadedConfig);
          const { episode } = store.ensureImplicitSession({
            sessionId: parsed.sessionId,
            projectId,
            hostId: parsed.hostId ?? existingSess?.hostId ?? "unknown",
            policyKey
          });
          writeBuffer.enqueue({
            kind: "events",
            episodeId: episode.episodeId,
            projectId: episode.projectId,
            events: parsed.events
          });
          sendJson(res, 202, { accepted: parsed.events.length });
          return;
        }

        if (method === "POST" && pathname === "/v1/episodes/close") {
          const parsed = EpisodeCloseRequestSchema.parse(body);
          const resp = await closeEpisodeHandler(parsed);
          sendJson(res, 200, resp);
          return;
        }

        // ---- Native Hook Bridges (ALWAYS HTTP 200 JSON, zero auto-approval) ----
        const claudeHookMatch = /^\/v1\/hooks\/claude\/([^/]+)$/.exec(pathname);
        if (method === "POST" && claudeHookMatch?.[1]) {
          const eventName = decodeURIComponent(claudeHookMatch[1]);
          const out = await handleClaudeHookEvent(eventName, body, inProcessHookBackend);
          sendJson(res, 200, out);
          return;
        }

        const codexHookMatch = /^\/v1\/hooks\/codex\/([^/]+)$/.exec(pathname);
        if (method === "POST" && codexHookMatch?.[1]) {
          const eventName = decodeURIComponent(codexHookMatch[1]);
          const out = await handleCodexHookEvent(eventName, body, inProcessHookBackend);
          sendJson(res, 200, out);
          return;
        }

        // ---- Governance & Telemetry ----
        if (method === "GET" && pathname === "/v1/projects") {
          const limit = Number(parsedUrl.searchParams.get("limit") ?? "50") || 50;
          const projects = store.listProjects(limit).map((p) => ({
            ...p,
            assetCount: store.listAssets({ projectId: p.projectId, includeMuted: true, limit: 1000 }).length
          }));
          sendJson(res, 200, { projects });
          return;
        }

        if (method === "GET" && pathname === "/v1/assets") {
          const projectId = parsedUrl.searchParams.get("projectId") ?? undefined;
          const assetType = (parsedUrl.searchParams.get("type") as AssetType | null) ?? undefined;
          const status = (parsedUrl.searchParams.get("status") as AssetStatus | null) ?? undefined;
          const q = parsedUrl.searchParams.get("q")?.trim();
          const includeMuted = parsedUrl.searchParams.get("includeMuted") !== "false";

          if (q && projectId) {
            const pk = resolvePolicyKey({ projectId, trustedControlApi: true }, loadedConfig);
            const hits = store.searchAssets({
              projectId,
              policyKey: { ...pk, sensitivityTier: "restricted" },
              query: q,
              assetTypes: assetType ? [assetType] : undefined,
              statuses: status ? [status] : undefined
            });
            sendJson(res, 200, { assets: hits.map((h) => h.asset) });
            return;
          }

          let assets = store.listAssets({
            projectId,
            assetType,
            status,
            includeMuted,
            limit: 500
          });
          if (q) {
            const needle = q.toLowerCase();
            const stripped = needle.replace(/^rsion-/, "");
            assets = assets.filter((a) => {
              const slugLower = a.slug.toLowerCase();
              const serialized = JSON.stringify(a.portableCore).toLowerCase();
              return (
                slugLower.includes(needle) ||
                `rsion-${slugLower}`.includes(needle) ||
                (stripped.length > 0 &&
                  (slugLower.includes(stripped) || serialized.includes(stripped))) ||
                serialized.includes(needle)
              );
            });
          }
          sendJson(res, 200, { assets });
          return;
        }

        // Asset detail / diff / pin / unpin / mute / unmute / rollback
        const assetActionMatch = /^\/v1\/assets\/([^/]+)(?:\/(pin|unpin|mute|unmute|rollback|diff))?$/.exec(
          pathname
        );
        if (assetActionMatch?.[1]) {
          const idOrSlug = decodeURIComponent(assetActionMatch[1]);
          const subAction = assetActionMatch[2];
          let asset = store.getAsset(idOrSlug);
          if (!asset) {
            const projHint = parsedUrl.searchParams.get("projectId") ?? undefined;
            if (projHint) {
              asset = store.getAssetBySlug(projHint, idOrSlug);
            } else {
              const stripped = idOrSlug.replace(/^rsion-/i, "");
              asset = store
                .listAssets({ includeMuted: true, limit: 500 })
                .find(
                  (a) =>
                    a.slug === idOrSlug ||
                    (stripped.length > 0 && a.slug === stripped) ||
                    `rsion-${a.slug}` === idOrSlug
                );
            }
          }
          if (!asset) {
            sendJson(res, 404, { error: `Asset not found: ${idOrSlug}` });
            return;
          }

          if (method === "GET" && !subAction) {
            const includeRevs = parsedUrl.searchParams.get("revisions") === "true";
            const revisions = includeRevs ? store.getRevisions(asset.assetId) : undefined;
            sendJson(res, 200, includeRevs ? { asset, revisions } : { asset });
            return;
          }

          if (method === "GET" && subAction === "diff") {
            const revs = store.getRevisions(asset.assetId);
            const fromParam = parsedUrl.searchParams.get("from");
            const toParam = parsedUrl.searchParams.get("to");
            const toVer = toParam ? Number(toParam) : asset.version;
            const fromVer = fromParam ? Number(fromParam) : Math.max(1, toVer - 1);
            const fromRev = revs.find((r) => r.version === fromVer);
            const toRev = revs.find((r) => r.version === toVer);
            if (!fromRev || !toRev) {
              sendJson(res, 404, { error: `Revisions v${fromVer}/v${toVer} not found` });
              return;
            }
            sendJson(res, 200, {
              assetId: asset.assetId,
              slug: asset.slug,
              fromVersion: fromVer,
              toVersion: toVer,
              fromSnapshot: fromRev.fullSnapshot,
              toSnapshot: toRev.fullSnapshot,
              changeReason: toRev.changeReason,
              diff: toRev.diff
            });
            return;
          }

          if (method === "POST" && (subAction === "pin" || subAction === "unpin")) {
            const pinned =
              subAction === "unpin" ? false : typeof body["pinned"] === "boolean" ? body["pinned"] : true;
            const updated = store.setAssetPinned(asset.assetId, pinned)!;
            engine.invalidateProject(updated.projectId);
            trackWorkerOp(worker.syncProject(updated.projectId));
            sendJson(res, 200, { ok: true, asset: updated });
            return;
          }

          if (method === "POST" && (subAction === "mute" || subAction === "unmute")) {
            const muted =
              subAction === "unmute" ? false : typeof body["muted"] === "boolean" ? body["muted"] : true;
            const updated = store.setAssetMuted(asset.assetId, muted)!;
            engine.invalidateProject(updated.projectId);
            trackWorkerOp(worker.syncProject(updated.projectId));
            sendJson(res, 200, { ok: true, asset: updated });
            return;
          }

          if (method === "POST" && subAction === "rollback") {
            const targetVersion = Number(body["targetVersion"]);
            if (!Number.isInteger(targetVersion) || targetVersion < 1) {
              sendJson(res, 400, { error: "targetVersion must be a positive integer" });
              return;
            }
            const resRb = store.rollbackAsset(asset.assetId, targetVersion);
            engine.invalidateProject(resRb.asset.projectId);
            trackWorkerOp(worker.syncProject(resRb.asset.projectId));
            sendJson(res, 200, { ok: true, asset: resRb.asset });
            return;
          }
        }

        const purgeMatch = /^\/v1\/projects\/([^/]+)\/purge$/.exec(pathname);
        if (method === "DELETE" && purgeMatch?.[1]) {
          if (body["confirm"] !== true) {
            sendJson(res, 400, { error: "Purge requires { confirm: true }" });
            return;
          }
          const projectId = decodeURIComponent(purgeMatch[1]);
          const wasPaused = engine.isPaused(projectId);
          engine.pause(projectId);
          try {
            // Wait for pending mirror/drift ops and drain buffered writes BEFORE deleting project rows/mirror dir
            if (pendingWorkerOps.size > 0) {
              await Promise.allSettled([...pendingWorkerOps]);
            }
            await writeBuffer.drain(2000);
            const proj = store.getProject(projectId);
            let cleanedProjections = 0;
            if (proj?.workspaceRoot) {
              const pRes = projector.purgeProject(projectId, proj.workspaceRoot);
              if (pRes) {
                cleanedProjections =
                  pRes.removedSkillDirs.length +
                  (pRes.agentsMdFenceRemoved || pRes.agentsMdDeleted ? 1 : 0);
              }
            }
            const { purgedAssets } = store.purgeProject(projectId);
            engine.invalidateProject(projectId);
            sendJson(res, 200, { ok: true, purgedAssets, cleanedProjections });
          } finally {
            if (!wasPaused) {
              engine.resume(projectId);
            }
          }
          return;
        }

        if (method === "GET" && pathname === "/v1/stats") {
          const projectId = parsedUrl.searchParams.get("projectId") ?? undefined;
          const days = Number(parsedUrl.searchParams.get("days") ?? "14") || 14;
          const stats = store.getStats({
            projectId,
            windowDays: days,
            dailyCapUsd: loadedConfig.budget.dailyUsdCap,
            monthlyCapUsd: loadedConfig.budget.monthlyUsdCap
          });
          sendJson(res, 200, stats);
          return;
        }

        const toolExecMatch = /^\/v1\/tools\/execute\/([^/]+)$/.exec(pathname);
        if (method === "POST" && toolExecMatch?.[1]) {
          const assetId = decodeURIComponent(toolExecMatch[1]);
          const parsed = ScriptedToolExecuteRequestSchema.parse(body);
          const result = await engine.executeTool(assetId, parsed);
          sendJson(res, 200, result);
          return;
        }

        if (method === "POST" && pathname === "/v1/reflect/flush") {
          await writeBuffer.drain(1000);
          const projectId = typeof body["projectId"] === "string" ? body["projectId"] : undefined;
          const episodeId = typeof body["episodeId"] === "string" ? body["episodeId"] : undefined;
          const rawTimeout = body["timeoutMs"];
          const timeoutMs =
            typeof rawTimeout === "number" && Number.isFinite(rawTimeout)
              ? Math.max(1_000, Math.min(300_000, Math.trunc(rawTimeout)))
              : 120_000;

          // If caller passed a specific episodeId not yet queued, enqueue it first
          if (episodeId) {
            const ep = store.getEpisode(episodeId);
            if (ep) {
              const existingJob = store.db
                .prepare(
                  "SELECT job_id FROM reflection_jobs WHERE episode_id = ? AND state IN ('pending', 'running') LIMIT 1"
                )
                .get(episodeId);
              if (!existingJob) {
                store.enqueueReflectionJob({ episodeId: ep.episodeId, projectId: ep.projectId });
              }
            }
          }

          const flushed = await worker.flush({ projectId, episodeId, timeoutMs });
          for (const r of flushed.results) {
            if (r.needsProjectInvalidation || (r.prunedAssetIds && r.prunedAssetIds.length > 0)) {
              engine.invalidateProject(r.projectId);
            }
          }
          sendJson(res, 200, flushed);
          return;
        }

        if (method === "POST" && pathname === "/v1/reflect/prune") {
          const projectId = typeof body["projectId"] === "string" ? body["projectId"].trim() : "";
          if (!projectId) {
            sendJson(res, 400, { error: "projectId is required" });
            return;
          }
          const result = await worker.pruneProject(projectId);
          if (result.demotedIds.length > 0 || result.archivedIds.length > 0) {
            engine.invalidateProject(projectId);
          }
          sendJson(res, 200, result);
          return;
        }

        sendJson(res, 404, { error: `Route not found: ${method} ${pathname}` });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const isValidation = err instanceof Error && err.name === "ZodError";
        sendJson(res, isValidation ? 400 : 500, { error: message });
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(controlPort, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const boundPort = (server.address() as AddressInfo).port;
  const boundOtlpPort = otlpHandle?.port ?? 0;

  if (options.writePid !== false) {
    writePidFile(rsionHome, {
      pid: process.pid,
      host: "127.0.0.1",
      port: boundPort,
      otlpPort: boundOtlpPort,
      startedAt
    });
  }

  let stopPromise: Promise<void> | undefined;
  stopFn = () => {
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (otlpHandle) {
        await otlpHandle.close();
      }
      try {
        await writeBuffer.stop();
      } catch {
        // Ensure worker and SQLite handles still close cleanly even if final flush hits an error
      }
      // Wait for worker shutdown ack + thread exit so worker SQLite handle closes BEFORE WAL checkpoint!
      await worker.shutdown();
      try {
        store.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      } catch {
        // ignore if readonly or busy
      }
      store.close();
      if (options.writePid !== false) {
        removePidFile(rsionHome);
      }
    })();
    return stopPromise;
  };

  return {
    host: "127.0.0.1",
    port: boundPort,
    otlpPort: boundOtlpPort,
    baseUrl: `http://127.0.0.1:${boundPort}`,
    otlpBaseUrl: boundOtlpPort > 0 ? `http://127.0.0.1:${boundOtlpPort}` : "",
    tokens,
    config: loadedConfig,
    engine,
    store,
    writeBuffer,
    worker,
    stop: stopFn
  };
}
