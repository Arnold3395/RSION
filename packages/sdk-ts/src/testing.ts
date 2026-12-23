import { randomBytes, timingSafeEqual } from "node:crypto";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { performance } from "node:perf_hooks";
import {
  CompactRequestSchema,
  CompactResponseSchema,
  EpisodeCloseRequestSchema,
  EpisodeCloseResponseSchema,
  EventsIngestRequestSchema,
  IntentRequestSchema,
  IntentResponseSchema,
  PostActionRequestSchema,
  PostActionResponseSchema,
  PreActionRequestSchema,
  PreActionResponseSchema,
  ProxyDecorateRequestSchema,
  ProxyDecorateResponseSchema,
  ProxyLedgerRequestSchema,
  RSION_VERSION,
  ScriptedToolExecuteRequestSchema,
  ScriptedToolExecuteResponseSchema,
  SessionStartRequestSchema,
  SessionStartResponseSchema,
  StatsResponseSchema,
  StatusResponseSchema,
  classifyToolCategory,
  computeErrorSignature,
  computeProjectHash,
  estimateTokens,
  generateId,
  type CanonicalEvent,
  type DualLayerAsset,
  type DynamicToolPublishDirective,
  type InterventionDirective,
  type ObservationTransformDirective,
  type PolicyKey,
  type PostFailureRescueDirective,
  type PreActionGuardDirective,
  type PreActionRequest,
  type ProjectScope,
  type ScriptedToolExecuteRequest,
  type ScriptedToolExecuteResponse,
  type SteeringSignal
} from "@rsion/uhal";
import { resolveProjectScope } from "@rsion/scope";
import { evaluateSafetyConstitution } from "@rsion/security";
import type { AssetRevisionSummary, ProjectSummary } from "./client.js";

export interface RecordedStubRequest {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: unknown;
  timestamp: number;
}

export interface StubFailureRescueInput {
  sessionId: string;
  hostToolName: string;
  actionCategory: string;
  status: string;
  outputText: string;
  errorSignature?: string;
}

export interface StubObservationTransformInput {
  sessionId: string;
  hostToolName: string;
  actionCategory: string;
  status: string;
  outputText: string;
}

export type StubPreActionGuardMatcher = (
  req: PreActionRequest
) => PreActionGuardDirective | null | undefined;

export type StubFailureRescueMatcher = (
  req: StubFailureRescueInput
) => PostFailureRescueDirective | null | undefined;

export type StubObservationTransformMatcher = (
  req: StubObservationTransformInput
) => ObservationTransformDirective | null | undefined;

export type StubHookHandler = (
  host: "claude" | "codex",
  event: string,
  payload: Record<string, unknown>
) => Record<string, unknown> | Promise<Record<string, unknown>>;

export type StubScriptedToolHandler = (
  assetId: string,
  req: ScriptedToolExecuteRequest
) => ScriptedToolExecuteResponse | Promise<ScriptedToolExecuteResponse>;

export interface StubDaemonServerOptions {
  port?: number;
  authToken?: string;
  l0Content?: string;
  l0AssetIds?: string[];
  l1Directives?: InterventionDirective[];
  dynamicTools?: DynamicToolPublishDirective[];
  assets?: DualLayerAsset[];
  latencyMs?: number;
  paused?: boolean;
  hookHandler?: StubHookHandler;
  scriptedToolHandler?: StubScriptedToolHandler;
}

interface StubSessionState {
  sessionId: string;
  episodeId: string;
  scope: ProjectScope;
  policyKey: PolicyKey;
  lockedL0?: string;
  lockedL0AssetIds: string[];
  frozenDynamicTools: DynamicToolPublishDirective[];
  injectedL1AssetIds: Set<string>;
  closed: boolean;
}

export interface StubDaemonServer {
  readonly url: string;
  readonly port: number;
  readonly authToken: string;
  readonly recordedRequests: RecordedStubRequest[];
  readonly recordedEvents: CanonicalEvent[];
  setLatencyMs(ms: number): void;
  setPaused(paused: boolean, projectId?: string): void;
  setL0Content(content: string | undefined, assetIds?: string[]): void;
  setL1Directives(directives: InterventionDirective[]): void;
  setDynamicTools(tools: DynamicToolPublishDirective[]): void;
  addAsset(asset: DualLayerAsset): void;
  addPreActionGuard(matcher: StubPreActionGuardMatcher): void;
  addFailureRescue(matcher: StubFailureRescueMatcher): void;
  addObservationTransform(matcher: StubObservationTransformMatcher): void;
  setHookHandler(handler: StubHookHandler | undefined): void;
  setScriptedToolHandler(handler: StubScriptedToolHandler | undefined): void;
  getProxyLedger(sessionId: string): ReadonlyMap<string, string>;
  getSessionIds(): string[];
  reset(): void;
  close(): Promise<void>;
}

const CORRECTION_RE =
  /\b(wrong|incorrect|no,\s*don'?t|revert|undo|stop doing|that broke|still failing|try again)\b/i;
const CORRECTION_ZH_RE = /(不对|错了|别这样|重来|撤回|回滚|还是报错|不行)/;
const ACCEPTANCE_RE = /\b(thanks|looks good|perfect|lgtm|works now|great)\b/i;
const ACCEPTANCE_ZH_RE = /(可以了|没问题|好了|谢谢|通过了)/;

function detectSteeringSignal(text: string): SteeringSignal {
  if (CORRECTION_RE.test(text) || CORRECTION_ZH_RE.test(text)) return "correction";
  if (ACCEPTANCE_RE.test(text) || ACCEPTANCE_ZH_RE.test(text)) return "acceptance";
  return "neutral";
}

function getDirectiveAssetId(directive: InterventionDirective): string | undefined {
  switch (directive.kind) {
    case "WarmStartPacket":
      return directive.assetIds[0];
    case "PreActionGuard":
    case "PostFailureRescue":
    case "DynamicToolPublish":
      return directive.assetId;
    case "SkillDispatch":
      return directive.skillId;
    case "ObservationTransform":
      return directive.pluginId;
  }
}

function checkBearerAuth(authHeader: string | undefined, expectedToken: string): boolean {
  if (!authHeader || !authHeader.startsWith("Bearer ")) return false;
  const provided = authHeader.slice("Bearer ".length).trim();
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expectedToken, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function readRequestBody(req: http.IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += buf.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error("Payload Too Large"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res: http.ServerResponse, statusCode: number, body: unknown): void {
  const payload = Buffer.from(JSON.stringify(body), "utf8");
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": payload.byteLength
  });
  res.end(payload);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

function formatDirectivesAsContextText(directives: readonly InterventionDirective[]): string | undefined {
  const parts: string[] = [];
  for (const d of directives) {
    if (d.kind === "WarmStartPacket" && d.content.trim()) {
      parts.push(d.content.trim());
    } else if (d.kind === "SkillDispatch") {
      parts.push(
        d.mode === "full_body" && d.body
          ? `[Skill: ${d.name}]\n${d.body}`
          : `[Skill: ${d.name} (${d.slug})] ${d.description}`
      );
    } else if (d.kind === "PreActionGuard") {
      parts.push(`[Advisory] ${d.message}`);
    } else if (d.kind === "PostFailureRescue") {
      parts.push(`[Rescue] ${d.verifiedFix}`);
    }
  }
  return parts.length > 0 ? parts.join("\n\n") : undefined;
}

/**
 * In-memory HTTP stub implementing the exact TECH_SPEC §10.2 `rsiond` route schemas and
 * behavioral invariants (Bearer auth, session-locked L0, per-session L1 de-dup + compact reset,
 * Decoration Replay Ledger, Constitution guard, frozen dynamic tools, implicit session upsert)
 * so Wave 3 Layer 3 adapters & proxies can run full HTTP integration tests independently!
 */
export async function createStubDaemonServer(
  options: StubDaemonServerOptions = {}
): Promise<StubDaemonServer> {
  const authToken = options.authToken ?? randomBytes(32).toString("hex");
  const startedAt = Date.now();

  let latencyMs = options.latencyMs ?? 0;
  let globalPaused = options.paused ?? false;
  const pausedProjects = new Set<string>();
  let l0Content: string | undefined = options.l0Content;
  let l0AssetIds: string[] = [...(options.l0AssetIds ?? [])];
  let l1Directives: InterventionDirective[] = [...(options.l1Directives ?? [])];
  let dynamicTools: DynamicToolPublishDirective[] = [...(options.dynamicTools ?? [])];
  let hookHandler: StubHookHandler | undefined = options.hookHandler;
  let scriptedToolHandler: StubScriptedToolHandler | undefined = options.scriptedToolHandler;

  const preActionMatchers: StubPreActionGuardMatcher[] = [];
  const failureRescueMatchers: StubFailureRescueMatcher[] = [];
  const transformMatchers: StubObservationTransformMatcher[] = [];

  const sessions = new Map<string, StubSessionState>();
  const projects = new Map<string, ProjectSummary>();
  const assets = new Map<string, DualLayerAsset>();
  const assetRevisions = new Map<string, AssetRevisionSummary[]>();
  const proxyLedgers = new Map<string, Map<string, string>>();
  const recordedRequests: RecordedStubRequest[] = [];
  const recordedEvents: CanonicalEvent[] = [];

  let repeatPitfallBlocks = 0;
  let rescuesDelivered = 0;
  let tokensSaved = 0;

  const registerAsset = (asset: DualLayerAsset) => {
    assets.set(asset.assetId, structuredClone(asset));
    const revs = assetRevisions.get(asset.assetId) ?? [];
    if (!revs.some((r) => r.version === asset.version)) {
      revs.push({
        revId: generateId("rev"),
        assetId: asset.assetId,
        version: asset.version,
        changeReason: "seed",
        createdAt: asset.updatedAt
      });
      assetRevisions.set(asset.assetId, revs);
    }
  };

  for (const a of options.assets ?? []) {
    registerAsset(a);
  }

  const isProjectPaused = (projectId?: string): boolean =>
    globalPaused || (projectId !== undefined && pausedProjects.has(projectId));

  const ensureSession = (
    sessionId: string,
    scopeInput?: Parameters<typeof resolveProjectScope>[0],
    explicitPolicyKey?: PolicyKey,
    policyHints?: { authContext?: string; sensitivityTier?: PolicyKey["sensitivityTier"] }
  ): StubSessionState => {
    const existing = sessions.get(sessionId);
    if (existing) return existing;

    const scope = resolveProjectScope(scopeInput ?? {}, { collectDriftAnchors: false });
    const policyKey: PolicyKey = explicitPolicyKey ?? {
      projectId: scope.projectId,
      authContext: policyHints?.authContext ?? "local_dev",
      sensitivityTier: policyHints?.sensitivityTier ?? "internal"
    };

    const state: StubSessionState = {
      sessionId,
      episodeId: generateId("ep"),
      scope,
      policyKey,
      ...(l0Content ? { lockedL0: l0Content } : {}),
      lockedL0AssetIds: [...l0AssetIds],
      frozenDynamicTools: structuredClone(dynamicTools),
      injectedL1AssetIds: new Set<string>(),
      closed: false
    };
    sessions.set(sessionId, state);

    if (!projects.has(scope.projectId)) {
      const now = Date.now();
      projects.set(scope.projectId, {
        projectId: scope.projectId,
        projectHash: computeProjectHash(scope.projectId),
        resolverType: scope.resolverType,
        ...(scope.workspaceRoot ? { workspaceRoot: scope.workspaceRoot } : {}),
        ...(scope.subScope ? { subScope: scope.subScope } : {}),
        paused: pausedProjects.has(scope.projectId),
        createdAt: now,
        updatedAt: now
      });
    }

    return state;
  };

  const selectL1ForSession = (
    session: StubSessionState,
    dedupPerSession: boolean
  ): InterventionDirective[] => {
    if (isProjectPaused(session.scope.projectId)) return [];
    const selected: InterventionDirective[] = [];
    for (const d of l1Directives) {
      const assetId = getDirectiveAssetId(d);
      if (dedupPerSession && assetId && session.injectedL1AssetIds.has(assetId)) {
        continue;
      }
      selected.push(structuredClone(d));
      if (assetId) {
        session.injectedL1AssetIds.add(assetId);
      }
    }
    return selected;
  };

  const evaluatePreAction = (
    session: StubSessionState,
    req: PreActionRequest
  ): { decision: "allow" | "warn" | "block"; guard?: PreActionGuardDirective } => {
    if (isProjectPaused(session.scope.projectId)) {
      return { decision: "allow" };
    }

    // 1. Immutable Safety Constitution always runs first (TECH_SPEC §6.3)
    const textsToCheck: string[] = [req.hostToolName];
    const cmdVal = req.params["command"] ?? req.params["cmd"];
    if (typeof cmdVal === "string") textsToCheck.push(cmdVal);
    if (Object.keys(req.params).length > 0) {
      textsToCheck.push(JSON.stringify(req.params));
    }

    const constEval = evaluateSafetyConstitution(textsToCheck, "runtime");
    if (constEval.violations.length > 0) {
      const top = constEval.violations.find((v) => v.severity === "block") ?? constEval.violations[0]!;
      if (constEval.decision === "block") {
        repeatPitfallBlocks += 1;
      }
      return {
        decision: constEval.decision,
        guard: {
          kind: "PreActionGuard",
          interventionId: generateId("int"),
          severity: constEval.decision === "block" ? "block_recommended" : "advisory",
          message: top.rationale,
          suggestedFix: top.suggestedFix,
          assetId: `constitution:${top.ruleId}`,
          assetVersion: 1,
          constitutionRuleId: top.ruleId
        }
      };
    }

    // 2. Registered custom guard matchers
    for (const matcher of preActionMatchers) {
      const guard = matcher(req);
      if (guard) {
        const decision = guard.severity === "block_recommended" ? "block" : "warn";
        if (decision === "block") repeatPitfallBlocks += 1;
        return { decision, guard };
      }
    }

    return { decision: "allow" };
  };

  const evaluatePostAction = (
    session: StubSessionState,
    input: StubFailureRescueInput
  ): {
    errorSignature?: string;
    rescue?: PostFailureRescueDirective;
    transform?: ObservationTransformDirective;
  } => {
    const isErr = input.status === "error" || input.status === "timeout";
    const errorSignature = isErr
      ? computeErrorSignature(
          input.outputText,
          input.actionCategory as Parameters<typeof computeErrorSignature>[1]
        )
      : undefined;

    if (isProjectPaused(session.scope.projectId)) {
      return { ...(errorSignature ? { errorSignature } : {}) };
    }

    let rescue: PostFailureRescueDirective | undefined;
    if (isErr) {
      for (const matcher of failureRescueMatchers) {
        const matched = matcher({ ...input, ...(errorSignature ? { errorSignature } : {}) });
        if (matched) {
          rescue = matched;
          rescuesDelivered += 1;
          break;
        }
      }
    }

    let transform: ObservationTransformDirective | undefined;
    for (const matcher of transformMatchers) {
      const matched = matcher(input);
      if (matched) {
        transform = matched;
        tokensSaved += matched.tokensSaved;
        break;
      }
    }

    return {
      ...(errorSignature ? { errorSignature } : {}),
      ...(rescue ? { rescue } : {}),
      ...(transform ? { transform } : {})
    };
  };

  const server = http.createServer(async (req, res) => {
    const reqStart = performance.now();
    const method = (req.method ?? "GET").toUpperCase();
    const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = parsedUrl.pathname;

    try {
      // Unauthenticated health probe
      if (method === "GET" && pathname === "/healthz") {
        if (latencyMs > 0) await sleep(latencyMs);
        recordedRequests.push({
          method,
          path: pathname,
          headers: req.headers,
          body: undefined,
          timestamp: Date.now()
        });
        sendJson(res, 200, { ok: true, version: RSION_VERSION, pid: process.pid });
        return;
      }

      // Every other route requires valid Bearer auth
      if (!checkBearerAuth(req.headers.authorization, authToken)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }

      if (latencyMs > 0) {
        await sleep(latencyMs);
      }

      const maxBodyBytes =
        pathname === "/v1/fastpath/proxy-decorate" ? 10 * 1024 * 1024 : 2 * 1024 * 1024;
      const rawBody =
        method === "POST" || method === "DELETE"
          ? await readRequestBody(req, maxBodyBytes)
          : "";
      let parsedBody: unknown = undefined;
      if (rawBody.trim().length > 0) {
        try {
          parsedBody = JSON.parse(rawBody);
        } catch {
          sendJson(res, 400, { error: "invalid_json" });
          return;
        }
      }

      recordedRequests.push({
        method,
        path: `${pathname}${parsedUrl.search}`,
        headers: req.headers,
        body: parsedBody,
        timestamp: Date.now()
      });

      const elapsed = () => Math.round((performance.now() - reqStart) * 100) / 100;

      // GET /v1/status
      if (method === "GET" && pathname === "/v1/status") {
        sendJson(
          res,
          200,
          StatusResponseSchema.parse({
            ok: true,
            version: RSION_VERSION,
            pid: process.pid,
            uptimeMs: Date.now() - startedAt,
            paused: globalPaused,
            queuePending: 0,
            budget: {
              todayUsd: 0,
              monthUsd: 0,
              dailyCap: 1.0,
              monthlyCap: 15.0,
              circuitOpen: false
            },
            projectCount: projects.size,
            assetCount: assets.size
          })
        );
        return;
      }

      // POST /v1/pause & POST /v1/resume
      if (method === "POST" && (pathname === "/v1/pause" || pathname === "/v1/resume")) {
        const pausedVal = pathname === "/v1/pause";
        const bodyObj = (parsedBody ?? {}) as Record<string, unknown>;
        const projectId =
          typeof bodyObj["projectId"] === "string" && bodyObj["projectId"].trim()
            ? bodyObj["projectId"].trim()
            : undefined;
        if (projectId) {
          if (pausedVal) pausedProjects.add(projectId);
          else pausedProjects.delete(projectId);
          const proj = projects.get(projectId);
          if (proj) proj.paused = pausedVal;
        } else {
          globalPaused = pausedVal;
        }
        sendJson(res, 200, { ok: true, paused: pausedVal });
        return;
      }

      // POST /v1/fastpath/session-start
      if (method === "POST" && pathname === "/v1/fastpath/session-start") {
        const parsed = SessionStartRequestSchema.safeParse(parsedBody);
        if (!parsed.success) {
          sendJson(res, 400, { error: "validation_error", issues: parsed.error.issues });
          return;
        }
        const data = parsed.data;
        const session = ensureSession(
          data.sessionId,
          data.scopeInput,
          data.policyKey,
          data.policyHints
        );

        const paused = isProjectPaused(session.scope.projectId);
        const warmStart =
          !paused && session.lockedL0
            ? {
                kind: "WarmStartPacket" as const,
                interventionId: generateId("int"),
                layer: "L0" as const,
                cachePlacement: "session_stable_prefix" as const,
                content: session.lockedL0,
                assetIds: session.lockedL0AssetIds,
                estimatedTokens: estimateTokens(session.lockedL0)
              }
            : undefined;

        sendJson(
          res,
          200,
          SessionStartResponseSchema.parse({
            sessionId: session.sessionId,
            episodeId: session.episodeId,
            scope: session.scope,
            policyKey: session.policyKey,
            ...(warmStart ? { warmStart } : {}),
            dynamicTools: paused ? [] : session.frozenDynamicTools,
            elapsedMs: elapsed(),
            failOpen: false
          })
        );
        return;
      }

      // POST /v1/fastpath/intent
      if (method === "POST" && pathname === "/v1/fastpath/intent") {
        const parsed = IntentRequestSchema.safeParse(parsedBody);
        if (!parsed.success) {
          sendJson(res, 400, { error: "validation_error", issues: parsed.error.issues });
          return;
        }
        const data = parsed.data;
        const session = ensureSession(data.sessionId, data.scopeInput);
        const directives = selectL1ForSession(session, data.dedupPerSession);

        sendJson(
          res,
          200,
          IntentResponseSchema.parse({
            steeringSignal: detectSteeringSignal(data.text),
            directives,
            elapsedMs: elapsed(),
            failOpen: false
          })
        );
        return;
      }

      // POST /v1/fastpath/pre-action
      if (method === "POST" && pathname === "/v1/fastpath/pre-action") {
        const parsed = PreActionRequestSchema.safeParse(parsedBody);
        if (!parsed.success) {
          sendJson(res, 400, { error: "validation_error", issues: parsed.error.issues });
          return;
        }
        const data = parsed.data;
        const session = ensureSession(data.sessionId, data.scopeInput);
        const result = evaluatePreAction(session, data);

        sendJson(
          res,
          200,
          PreActionResponseSchema.parse({
            decision: result.decision,
            ...(result.guard ? { guard: result.guard } : {}),
            elapsedMs: elapsed(),
            failOpen: false
          })
        );
        return;
      }

      // POST /v1/fastpath/post-action
      if (method === "POST" && pathname === "/v1/fastpath/post-action") {
        const parsed = PostActionRequestSchema.safeParse(parsedBody);
        if (!parsed.success) {
          sendJson(res, 400, { error: "validation_error", issues: parsed.error.issues });
          return;
        }
        const data = parsed.data;
        const session = ensureSession(data.sessionId, data.scopeInput);
        const evalRes = evaluatePostAction(session, {
          sessionId: data.sessionId,
          hostToolName: data.hostToolName,
          actionCategory: data.actionCategory,
          status: data.status,
          outputText: data.outputText
        });

        sendJson(
          res,
          200,
          PostActionResponseSchema.parse({
            ...evalRes,
            elapsedMs: elapsed(),
            failOpen: false
          })
        );
        return;
      }

      // POST /v1/fastpath/proxy-decorate (combined single round-trip for proxy-llm)
      if (method === "POST" && pathname === "/v1/fastpath/proxy-decorate") {
        const parsed = ProxyDecorateRequestSchema.safeParse(parsedBody);
        if (!parsed.success) {
          sendJson(res, 400, { error: "validation_error", issues: parsed.error.issues });
          return;
        }
        const data = parsed.data;
        const session = ensureSession(
          data.sessionId,
          data.scopeInput,
          undefined,
          data.policyHints
        );

        const ledger = proxyLedgers.get(data.sessionId);
        const ledgerReplays: Record<string, string> = {};
        if (ledger) {
          for (const fp of data.historicalFingerprints) {
            const replayed = ledger.get(fp);
            if (replayed !== undefined) {
              ledgerReplays[fp] = replayed;
            }
          }
        }

        const paused = isProjectPaused(session.scope.projectId);
        let l1Context: string | undefined;
        if (!paused && data.latestUserText && data.latestUserText.trim().length > 0) {
          // Per #7 Risk #1: apply per-session L1 de-dup to llm-proxy sessions too
          const directives = selectL1ForSession(session, true);
          l1Context = formatDirectivesAsContextText(directives);
        }

        const toolDecorations: Record<
          string,
          { rescue?: PostFailureRescueDirective; transform?: ObservationTransformDirective }
        > = {};

        for (const tr of data.latestToolResults) {
          const evalRes = evaluatePostAction(session, {
            sessionId: data.sessionId,
            hostToolName: tr.hostToolName,
            actionCategory: tr.actionCategory,
            status: tr.status,
            outputText: tr.outputText
          });
          if (evalRes.rescue || evalRes.transform) {
            toolDecorations[tr.fingerprint] = {
              ...(evalRes.rescue ? { rescue: evalRes.rescue } : {}),
              ...(evalRes.transform ? { transform: evalRes.transform } : {})
            };
          }
        }

        sendJson(
          res,
          200,
          ProxyDecorateResponseSchema.parse({
            sessionId: session.sessionId,
            episodeId: session.episodeId,
            ...(!paused && session.lockedL0 ? { l0Locked: session.lockedL0 } : {}),
            ledgerReplays,
            ...(l1Context ? { l1Context } : {}),
            toolDecorations,
            elapsedMs: elapsed(),
            failOpen: false
          })
        );
        return;
      }

      // POST /v1/proxy/ledger
      if (method === "POST" && pathname === "/v1/proxy/ledger") {
        const parsed = ProxyLedgerRequestSchema.safeParse(parsedBody);
        if (!parsed.success) {
          sendJson(res, 400, { error: "validation_error", issues: parsed.error.issues });
          return;
        }
        const { sessionId, entries } = parsed.data;
        let ledger = proxyLedgers.get(sessionId);
        if (!ledger) {
          ledger = new Map<string, string>();
          proxyLedgers.set(sessionId, ledger);
        }
        for (const entry of entries) {
          ledger.set(entry.fingerprint, entry.decoratedJson);
        }
        sendJson(res, 202, { accepted: entries.length });
        return;
      }

      // POST /v1/fastpath/compact
      if (method === "POST" && pathname === "/v1/fastpath/compact") {
        const parsed = CompactRequestSchema.safeParse(parsedBody);
        if (!parsed.success) {
          sendJson(res, 400, { error: "validation_error", issues: parsed.error.issues });
          return;
        }
        const session = ensureSession(parsed.data.sessionId);
        const cleared = session.injectedL1AssetIds.size;
        session.injectedL1AssetIds.clear();
        sendJson(
          res,
          200,
          CompactResponseSchema.parse({
            ok: true,
            l0AnchorText: session.lockedL0 ?? "",
            clearedL1DedupCount: cleared
          })
        );
        return;
      }

      // POST /v1/events/ingest
      if (method === "POST" && pathname === "/v1/events/ingest") {
        const parsed = EventsIngestRequestSchema.safeParse(parsedBody);
        if (!parsed.success) {
          sendJson(res, 400, { error: "validation_error", issues: parsed.error.issues });
          return;
        }
        ensureSession(parsed.data.sessionId, parsed.data.scopeInput);
        recordedEvents.push(...parsed.data.events);
        sendJson(res, 202, { accepted: parsed.data.events.length });
        return;
      }

      // POST /v1/episodes/close
      if (method === "POST" && pathname === "/v1/episodes/close") {
        const parsed = EpisodeCloseRequestSchema.safeParse(parsedBody);
        if (!parsed.success) {
          sendJson(res, 400, { error: "validation_error", issues: parsed.error.issues });
          return;
        }
        const session = ensureSession(parsed.data.sessionId);
        session.closed = true;
        sendJson(
          res,
          200,
          EpisodeCloseResponseSchema.parse({
            episodeId: parsed.data.episodeId ?? session.episodeId,
            frictionScore: 0,
            queued: false,
            reflectionState: "completed"
          })
        );
        return;
      }

      // POST /v1/hooks/:host/:event (Claude Code & Codex CLI — ALWAYS HTTP 200, NEVER permissionDecision="allow")
      const hookMatch = /^\/v1\/hooks\/(claude|codex)\/([^/]+)$/.exec(pathname);
      if (method === "POST" && hookMatch && hookMatch[1] && hookMatch[2]) {
        const host = hookMatch[1] as "claude" | "codex";
        const event = decodeURIComponent(hookMatch[2]);
        const payload = (parsedBody && typeof parsedBody === "object" ? parsedBody : {}) as Record<
          string,
          unknown
        >;

        if (hookHandler) {
          const customOut = await hookHandler(host, event, payload);
          sendJson(res, 200, customOut);
          return;
        }

        const sessionId =
          typeof payload["session_id"] === "string" && payload["session_id"].trim()
            ? payload["session_id"].trim()
            : `hook-${host}-default`;
        const cwd = typeof payload["cwd"] === "string" ? payload["cwd"] : undefined;
        const session = ensureSession(sessionId, cwd ? { cwd } : undefined);

        if (event === "SessionStart") {
          if (payload["source"] === "compact") {
            session.injectedL1AssetIds.clear();
          }
          if (!isProjectPaused(session.scope.projectId) && session.lockedL0) {
            sendJson(res, 200, {
              hookSpecificOutput: {
                hookEventName: "SessionStart",
                additionalContext: session.lockedL0
              }
            });
          } else {
            sendJson(res, 200, {});
          }
          return;
        }

        if (event === "UserPromptSubmit") {
          const directives = selectL1ForSession(session, true);
          const ctx = formatDirectivesAsContextText(directives);
          sendJson(
            res,
            200,
            ctx
              ? {
                  hookSpecificOutput: {
                    hookEventName: "UserPromptSubmit",
                    additionalContext: ctx
                  }
                }
              : {}
          );
          return;
        }

        if (event === "PreToolUse") {
          const toolName =
            typeof payload["tool_name"] === "string" ? payload["tool_name"] : "unknown";
          const toolInput =
            payload["tool_input"] && typeof payload["tool_input"] === "object"
              ? (payload["tool_input"] as Record<string, unknown>)
              : {};
          const evalRes = evaluatePreAction(session, {
            sessionId,
            turnId: "hook",
            actionId: generateId("act"),
            actionCategory: classifyToolCategory(toolName),
            hostToolName: toolName,
            params: toolInput
          });

          if (evalRes.decision === "block" && evalRes.guard) {
            sendJson(res, 200, {
              hookSpecificOutput: {
                hookEventName: "PreToolUse",
                permissionDecision: "deny",
                permissionDecisionReason: `${evalRes.guard.message}${evalRes.guard.suggestedFix ? ` Suggested fix: ${evalRes.guard.suggestedFix}` : ""}`
              }
            });
          } else if (evalRes.decision === "warn" && evalRes.guard) {
            sendJson(res, 200, {
              hookSpecificOutput: {
                hookEventName: "PreToolUse",
                additionalContext: `[RSION Advisory] ${evalRes.guard.message}`
              }
            });
          } else {
            sendJson(res, 200, {});
          }
          return;
        }

        if (event === "PostToolUseFailure" || event === "PostToolUse") {
          const toolName =
            typeof payload["tool_name"] === "string" ? payload["tool_name"] : "unknown";
          const errorText =
            typeof payload["error"] === "string"
              ? payload["error"]
              : typeof payload["tool_response"] === "string"
                ? payload["tool_response"]
                : JSON.stringify(payload["tool_response"] ?? "");
          const isFailure =
            event === "PostToolUseFailure" ||
            payload["is_error"] === true ||
            (typeof payload["exit_code"] === "number" && payload["exit_code"] !== 0);
          const evalRes = evaluatePostAction(session, {
            sessionId,
            hostToolName: toolName,
            actionCategory: classifyToolCategory(toolName),
            status: isFailure ? "error" : "ok",
            outputText: errorText
          });

          if (evalRes.rescue) {
            sendJson(res, 200, {
              hookSpecificOutput: {
                hookEventName: event,
                additionalContext: `[RSION Rescue] ${evalRes.rescue.verifiedFix}`
              }
            });
          } else {
            sendJson(res, 200, {});
          }
          return;
        }

        if (event === "PreCompact" || event === "PostCompact") {
          session.injectedL1AssetIds.clear();
          sendJson(
            res,
            200,
            session.lockedL0
              ? {
                  hookSpecificOutput: {
                    hookEventName: event,
                    additionalContext: session.lockedL0
                  }
                }
              : {}
          );
          return;
        }

        if (event === "Stop" || event === "SessionEnd" || event === "SubagentStop") {
          session.closed = true;
          sendJson(res, 200, {});
          return;
        }

        sendJson(res, 200, {});
        return;
      }

      // GET /v1/projects
      if (method === "GET" && pathname === "/v1/projects") {
        const limitRaw = Number(parsedUrl.searchParams.get("limit") ?? "50");
        const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : 50;
        sendJson(res, 200, { projects: [...projects.values()].slice(0, limit) });
        return;
      }

      // GET /v1/assets
      if (method === "GET" && pathname === "/v1/assets") {
        const projectId = parsedUrl.searchParams.get("projectId");
        const type = parsedUrl.searchParams.get("type");
        const status = parsedUrl.searchParams.get("status");
        const q = parsedUrl.searchParams.get("q")?.toLowerCase();

        const filtered = [...assets.values()].filter((a) => {
          if (projectId && a.projectId !== projectId) return false;
          if (type && a.assetType !== type) return false;
          if (status && a.status !== status) return false;
          if (q && !JSON.stringify(a).toLowerCase().includes(q)) return false;
          return true;
        });

        sendJson(res, 200, { assets: filtered });
        return;
      }

      // GET /v1/assets/:assetId
      const assetGetMatch = /^\/v1\/assets\/([^/]+)$/.exec(pathname);
      if (method === "GET" && assetGetMatch && assetGetMatch[1]) {
        const assetId = decodeURIComponent(assetGetMatch[1]);
        const asset = assets.get(assetId);
        if (!asset) {
          sendJson(res, 404, { error: "asset_not_found" });
          return;
        }
        const includeRevs = parsedUrl.searchParams.get("revisions") === "true";
        sendJson(res, 200, {
          asset,
          ...(includeRevs ? { revisions: assetRevisions.get(assetId) ?? [] } : {})
        });
        return;
      }

      // POST /v1/assets/:assetId/(pin|mute|rollback)
      const assetActionMatch = /^\/v1\/assets\/([^/]+)\/(pin|mute|rollback)$/.exec(pathname);
      if (method === "POST" && assetActionMatch && assetActionMatch[1] && assetActionMatch[2]) {
        const assetId = decodeURIComponent(assetActionMatch[1]);
        const action = assetActionMatch[2];
        const asset = assets.get(assetId);
        if (!asset) {
          sendJson(res, 404, { error: "asset_not_found" });
          return;
        }
        const bodyObj = (parsedBody ?? {}) as Record<string, unknown>;
        if (action === "pin") {
          asset.pinned = Boolean(bodyObj["pinned"]);
          asset.updatedAt = Date.now();
        } else if (action === "mute") {
          asset.muted = Boolean(bodyObj["muted"]);
          asset.updatedAt = Date.now();
        } else if (action === "rollback") {
          const targetVersion = Number(bodyObj["targetVersion"]);
          if (!Number.isInteger(targetVersion) || targetVersion <= 0) {
            sendJson(res, 400, { error: "invalid_target_version" });
            return;
          }
          asset.version += 1;
          asset.updatedAt = Date.now();
          const revs = assetRevisions.get(assetId) ?? [];
          revs.push({
            revId: generateId("rev"),
            assetId,
            version: asset.version,
            changeReason: `rollback_to_v${targetVersion}`,
            createdAt: asset.updatedAt
          });
          assetRevisions.set(assetId, revs);
        }
        sendJson(res, 200, { ok: true, asset });
        return;
      }

      // DELETE /v1/projects/:projectId/purge
      const purgeMatch = /^\/v1\/projects\/([^/]+)\/purge$/.exec(pathname);
      if (method === "DELETE" && purgeMatch && purgeMatch[1]) {
        const projectId = decodeURIComponent(purgeMatch[1]);
        const bodyObj = (parsedBody ?? {}) as Record<string, unknown>;
        if (bodyObj["confirm"] !== true) {
          sendJson(res, 400, { error: "confirm_required" });
          return;
        }
        let purgedAssets = 0;
        for (const [id, a] of assets) {
          if (a.projectId === projectId) {
            assets.delete(id);
            assetRevisions.delete(id);
            purgedAssets += 1;
          }
        }
        projects.delete(projectId);
        sendJson(res, 200, { ok: true, purgedAssets, cleanedProjections: 0 });
        return;
      }

      // GET /v1/stats
      if (method === "GET" && pathname === "/v1/stats") {
        const byStatus: Record<DualLayerAsset["status"], number> = {
          candidate: 0,
          shadow: 0,
          active: 0,
          proven: 0,
          scripted_tool: 0,
          patching: 0,
          suspect: 0,
          archived: 0
        };
        for (const a of assets.values()) {
          byStatus[a.status] += 1;
        }
        sendJson(
          res,
          200,
          StatsResponseSchema.parse({
            totalSessions: sessions.size,
            repeatPitfallBlocks,
            rescuesDelivered,
            crossAgentTransfers: 0,
            tokensSaved,
            cloudSpendUsd: 0,
            netTokenRoi: 0,
            dailySpendUsd: 0,
            monthlySpendUsd: 0,
            dailyCapUsd: 1.0,
            monthlyCapUsd: 15.0,
            assetsByStatus: byStatus
          })
        );
        return;
      }

      // POST /v1/tools/execute/:assetId
      const toolExecMatch = /^\/v1\/tools\/execute\/([^/]+)$/.exec(pathname);
      if (method === "POST" && toolExecMatch && toolExecMatch[1]) {
        const assetId = decodeURIComponent(toolExecMatch[1]);
        const parsed = ScriptedToolExecuteRequestSchema.safeParse(parsedBody);
        if (!parsed.success) {
          sendJson(res, 400, { error: "validation_error", issues: parsed.error.issues });
          return;
        }
        if (scriptedToolHandler) {
          const result = await scriptedToolHandler(assetId, parsed.data);
          sendJson(res, 200, ScriptedToolExecuteResponseSchema.parse(result));
          return;
        }
        sendJson(
          res,
          200,
          ScriptedToolExecuteResponseSchema.parse({
            ok: true,
            output: `stub executed ${assetId}`,
            exitCode: 0,
            durationMs: Math.max(1, Math.round(elapsed()))
          })
        );
        return;
      }

      // POST /v1/reflect/flush
      if (method === "POST" && pathname === "/v1/reflect/flush") {
        sendJson(res, 200, { processed: 0, results: [] });
        return;
      }

      sendJson(res, 404, { error: "not_found", method, path: pathname });
    } catch (err) {
      const status =
        typeof (err as { statusCode?: number })?.statusCode === "number"
          ? (err as { statusCode: number }).statusCode
          : 500;
      if (!res.headersSent) {
        sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  const port = addr.port;
  const url = `http://127.0.0.1:${port}`;

  return {
    url,
    port,
    authToken,
    recordedRequests,
    recordedEvents,
    setLatencyMs(ms: number) {
      latencyMs = ms;
    },
    setPaused(paused: boolean, projectId?: string) {
      if (projectId) {
        if (paused) pausedProjects.add(projectId);
        else pausedProjects.delete(projectId);
      } else {
        globalPaused = paused;
      }
    },
    setL0Content(content: string | undefined, assetIds?: string[]) {
      l0Content = content;
      if (assetIds !== undefined) {
        l0AssetIds = [...assetIds];
      }
    },
    setL1Directives(directives: InterventionDirective[]) {
      l1Directives = [...directives];
    },
    setDynamicTools(tools: DynamicToolPublishDirective[]) {
      dynamicTools = [...tools];
    },
    addAsset(asset: DualLayerAsset) {
      registerAsset(asset);
    },
    addPreActionGuard(matcher: StubPreActionGuardMatcher) {
      preActionMatchers.push(matcher);
    },
    addFailureRescue(matcher: StubFailureRescueMatcher) {
      failureRescueMatchers.push(matcher);
    },
    addObservationTransform(matcher: StubObservationTransformMatcher) {
      transformMatchers.push(matcher);
    },
    setHookHandler(handler: StubHookHandler | undefined) {
      hookHandler = handler;
    },
    setScriptedToolHandler(handler: StubScriptedToolHandler | undefined) {
      scriptedToolHandler = handler;
    },
    getProxyLedger(sessionId: string) {
      return proxyLedgers.get(sessionId) ?? new Map<string, string>();
    },
    getSessionIds() {
      return [...sessions.keys()];
    },
    reset() {
      sessions.clear();
      projects.clear();
      proxyLedgers.clear();
      recordedRequests.length = 0;
      recordedEvents.length = 0;
      repeatPitfallBlocks = 0;
      rescuesDelivered = 0;
      tokensSaved = 0;
    },
    close() {
      return new Promise<void>((resolve, reject) => {
        server.closeAllConnections?.();
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    }
  };
}
