import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import {
  DualLayerAssetSchema,
  type DualLayerAsset,
  type PolicyKey,
  type ProjectScope
} from "@rsion/uhal";
import { afterEach, describe, expect, it } from "vitest";
import {
  AsyncWriteBuffer,
  RsionStore,
  getProjectMirrorPaths,
  loadRsionConfig,
  openDatabase,
  plainRow,
  saveRsionConfig,
  tokenizeSearchQuery
} from "./index.js";

const tempDirs: string[] = [];
const openClosers: Array<() => void> = [];

function makeTempDir(prefix = "rsion-storage-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function trackClose<T extends { close(): void }>(handle: T): T {
  let closed = false;
  openClosers.push(() => {
    if (!closed) {
      closed = true;
      try {
        handle.close();
      } catch {
        // ignore if already closed
      }
    }
  });
  return handle;
}

afterEach(() => {
  while (openClosers.length > 0) {
    openClosers.pop()!();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeGeneAsset(overrides: {
  assetId: string;
  projectId: string;
  slug: string;
  title: string;
  summary: string;
  nicheBucket?: string;
  status?: DualLayerAsset["status"];
  version?: number;
  policyKey?: PolicyKey;
  errorSignatures?: string[];
  confidence?: number;
  pinned?: boolean;
}): DualLayerAsset {
  const now = Date.now();
  return DualLayerAssetSchema.parse({
    assetId: overrides.assetId,
    projectId: overrides.projectId,
    assetType: "strategy_gene",
    slug: overrides.slug,
    nicheBucket: overrides.nicheBucket ?? "shell:build_test",
    status: overrides.status ?? "active",
    version: overrides.version ?? 1,
    policyKey: overrides.policyKey ?? {
      projectId: overrides.projectId,
      authContext: "local_dev",
      sensitivityTier: "internal"
    },
    portableCore: {
      kind: "strategy_gene",
      title: overrides.title,
      summary: overrides.summary,
      triggerCategories: ["shell"],
      triggerKeywords: [overrides.slug],
      commandOrActionPatterns: ["pnpm install"],
      errorSignatures: overrides.errorSignatures ?? ["shell:aaaa1111bbbb2222"],
      actionPolicy: {
        mode: "advise",
        rule: "Use clean lockfile install strategy",
        verifiedFix: "Run pnpm install --frozen-lockfile"
      },
      verificationContract: {
        verifierIds: ["cli_code_git"],
        expectedSignal: "exit code 0"
      }
    },
    confidence: overrides.confidence ?? 0.85,
    pinned: overrides.pinned ?? false,
    createdAt: now,
    updatedAt: now
  });
}

describe("@rsion/storage", () => {
  it("opens WAL SQLite with role-specific busy_timeout clamping, plainRow hygiene, and config round-trip", () => {
    const home = makeTempDir();
    const dbPath = path.join(home, "rsion.db");

    const fastDb = trackClose(openDatabase(dbPath, { role: "fastpath", busyTimeoutMs: 5000 }));
    const modeRow = plainRow<{ journal_mode: string }>(fastDb.prepare("PRAGMA journal_mode;").get());
    const busyRow = plainRow<{ timeout: number }>(fastDb.prepare("PRAGMA busy_timeout;").get());
    expect(modeRow?.journal_mode.toLowerCase()).toBe("wal");
    // Hard cap <= 20ms on fastpath even if caller requested 5000ms
    expect(busyRow?.timeout).toBeLessThanOrEqual(20);
    expect(Object.getPrototypeOf(modeRow)).toBe(Object.prototype);
    fastDb.close();

    const workerDb = trackClose(openDatabase(dbPath, { role: "worker" }));
    const workerBusy = plainRow<{ timeout: number }>(workerDb.prepare("PRAGMA busy_timeout;").get());
    expect(workerBusy?.timeout).toBe(3000);
    workerDb.close();

    const roDb = trackClose(openDatabase(dbPath, { role: "readonly" }));
    expect(() =>
      roDb.exec(
        "INSERT INTO projects (project_id, project_hash, resolver_type, created_at, updated_at) VALUES ('x','x','dir',1,1)"
      )
    ).toThrow();
    roDb.close();

    const cfg = loadRsionConfig(home);
    expect(cfg.proxy.upstreams.anthropic).toBe("https://api.anthropic.com");
    saveRsionConfig({ ...cfg, budget: { ...cfg.budget, dailyUsdCap: 2.5 } }, home);
    expect(loadRsionConfig(home).budget.dailyUsdCap).toBe(2.5);
  });

  it("retrieves English, hostile punctuation, 3-char CJK trigram, and 2-char CJK LIKE queries", () => {
    const home = makeTempDir();
    const store = trackClose(RsionStore.open(path.join(home, "rsion.db"), { role: "worker", rsionHome: home }));
    const projectId = "git:github.com/org/cjk-repo";
    const pk: PolicyKey = { projectId, authContext: "local_dev", sensitivityTier: "internal" };

    store.upsertProject({ projectId, resolverType: "git_repo", driftAnchors: {} });
    store.upsertAsset(
      makeGeneAsset({
        assetId: "gene-cjk-1",
        projectId,
        slug: "pnpm-eperm-zh",
        title: "pnpm 安装依赖报错 EPERM",
        summary: "Windows 下 pnpm 安装依赖报错 EPERM 文件锁冲突修复策略",
        policyKey: pk
      }),
      { changeReason: "initial" }
    );

    // 1. Latin + hostile FTS5 punctuation
    const latinHits = store.searchAssets({
      projectId,
      policyKey: pk,
      query: '"EPERM": (pnpm)* ^--broken'
    });
    expect(latinHits.map((h) => h.asset.assetId)).toContain("gene-cjk-1");

    // 2. 3-char CJK via assets_fts_tri trigram
    const triHits = store.searchAssets({
      projectId,
      policyKey: pk,
      query: "依赖报"
    });
    expect(triHits.map((h) => h.asset.assetId)).toContain("gene-cjk-1");

    // 3. Full unspaced natural Chinese sentence (>3 chars decomposed into overlapping trigrams)
    const sentenceHits = store.searchAssets({
      projectId,
      policyKey: pk,
      query: "请帮我解决安装依赖报错问题"
    });
    expect(sentenceHits.map((h) => h.asset.assetId)).toContain("gene-cjk-1");

    // 4. 2-char CJK via bounded PolicyKey LIKE fallback
    const shortHits = store.searchAssets({
      projectId,
      policyKey: pk,
      query: "依赖"
    });
    expect(shortHits.map((h) => h.asset.assetId)).toContain("gene-cjk-1");

    store.close();
  });

  it("enforces EvoPrivacy PolicyKey isolation across FTS search, listAssets, and O(1) hot cache", () => {
    const home = makeTempDir();
    const store = trackClose(RsionStore.open(path.join(home, "rsion.db"), { role: "worker", rsionHome: home }));

    const projA = "git:github.com/acme/alpha";
    const projB = "git:github.com/acme/beta";
    store.upsertProject({ projectId: projA, resolverType: "git_repo", driftAnchors: {} });
    store.upsertProject({ projectId: projB, resolverType: "git_repo", driftAnchors: {} });

    const restrictedKey: PolicyKey = {
      projectId: projA,
      authContext: "prod_admin",
      sensitivityTier: "restricted"
    };
    store.upsertAsset(
      makeGeneAsset({
        assetId: "gene-secret-1",
        projectId: projA,
        slug: "prod-db-fix",
        title: "Prod database failover recovery",
        summary: "Production failover procedure for restricted prod_admin context",
        policyKey: restrictedKey,
        errorSignatures: ["sql:deadbeef00001111"]
      }),
      { changeReason: "initial" }
    );

    // Unauthorized 1: different authContext
    const unauthAuth: PolicyKey = {
      projectId: projA,
      authContext: "local_dev",
      sensitivityTier: "restricted"
    };
    expect(store.searchAssets({ projectId: projA, policyKey: unauthAuth, query: "failover" })).toHaveLength(0);
    expect(store.listAssets({ policyKey: unauthAuth })).toHaveLength(0);
    expect(store.hotCache.lookupByErrorSignature(projA, "sql:deadbeef00001111", unauthAuth)).toHaveLength(0);

    // Unauthorized 2: lower sensitivityTier
    const unauthTier: PolicyKey = {
      projectId: projA,
      authContext: "prod_admin",
      sensitivityTier: "internal"
    };
    expect(store.searchAssets({ projectId: projA, policyKey: unauthTier, query: "failover" })).toHaveLength(0);
    expect(store.hotCache.lookupByErrorSignature(projA, "sql:deadbeef00001111", unauthTier)).toHaveLength(0);

    // Unauthorized 3: different projectId
    const unauthProj: PolicyKey = {
      projectId: projB,
      authContext: "prod_admin",
      sensitivityTier: "restricted"
    };
    expect(store.searchAssets({ projectId: projB, policyKey: unauthProj, query: "failover" })).toHaveLength(0);

    // Authorized: exact match
    expect(store.searchAssets({ projectId: projA, policyKey: restrictedKey, query: "failover" })).toHaveLength(1);
    expect(store.hotCache.lookupByErrorSignature(projA, "sql:deadbeef00001111", restrictedKey)).toHaveLength(1);

    store.close();
  });

  it("redacts secrets before SQLite persistence, supports Decoration Replay Ledger, rollback, and MAP-Elites", () => {
    const home = makeTempDir();
    const store = trackClose(RsionStore.open(path.join(home, "rsion.db"), { role: "worker", rsionHome: home }));
    const projectId = "git:github.com/org/app";

    // Implicit session auto-upsert + redaction-before-disk
    const { episode } = store.ensureImplicitSession({
      sessionId: "sess-implicit-1",
      projectId,
      hostId: "claude-code"
    });
    store.appendEvents(episode.episodeId, projectId, [
      {
        type: "EnvironmentObservation",
        sessionId: "sess-implicit-1",
        turnId: "t-1",
        actionId: "a-1",
        timestamp: Date.now(),
        status: "error",
        outputSnippetRedacted:
          "Failed connecting postgres://admin:SuperSecret99@db.local:5432/prod with sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz123456",
        rawTokenCount: 40
      }
    ]);
    const storedEvents = store.getEpisodeEvents(episode.episodeId);
    const evStr = JSON.stringify(storedEvents);
    expect(evStr).not.toContain("SuperSecret99");
    expect(evStr).not.toContain("sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz123456");

    // Proxy Decoration Replay Ledger CRUD
    store.upsertProxyDecorations("sess-proxy-1", [
      { fingerprint: "fp-1", decoratedJson: '{"role":"user","content":"hi <rsion_context>x</rsion_context>"}' },
      { fingerprint: "fp-2", decoratedJson: '{"role":"tool","content":"[filtered]"}' }
    ]);
    const replayed = store.getProxyDecorations("sess-proxy-1", ["fp-1", "fp-2", "fp-missing"]);
    expect(Object.keys(replayed)).toEqual(["fp-1", "fp-2"]);
    expect(store.getProxyDecorations("sess-other", ["fp-1"])).toEqual({});

    // Revision DAG & Rollback
    const v1 = makeGeneAsset({
      assetId: "gene-rb-1",
      projectId,
      slug: "rollback-demo",
      title: "Original v1 title alpha",
      summary: "Original v1 summary text for alpha recovery",
      version: 1
    });
    store.upsertAsset(v1, { changeReason: "initial" });

    const v2 = makeGeneAsset({
      assetId: "gene-rb-1",
      projectId,
      slug: "rollback-demo",
      title: "Updated v2 title beta",
      summary: "Updated v2 summary text for beta recovery",
      version: 2
    });
    store.upsertAsset(v2, { changeReason: "update_v2", diff: { field: "title" } });

    const rolled = store.rollbackAsset("gene-rb-1", 1);
    expect(rolled.asset.version).toBe(3);
    expect(rolled.asset.portableCore.kind === "strategy_gene" && rolled.asset.portableCore.title).toBe(
      "Original v1 title alpha"
    );
    const revs = store.getRevisions("gene-rb-1");
    expect(revs.map((r) => r.version)).toEqual([1, 2, 3]);
    expect(revs[1]!.parentRevId).toBe(revs[0]!.revId);
    expect(revs[2]!.parentRevId).toBe(revs[1]!.revId);

    // MAP-Elites niche preservation: 1 release asset + 1 pinned build asset + 9 build assets (cap=8)
    store.upsertAsset(
      makeGeneAsset({
        assetId: "gene-release-1",
        projectId,
        slug: "release-tag-guard",
        title: "Critical release tagging rule",
        summary: "Always verify changelog before git tag release",
        nicheBucket: "shell:release",
        confidence: 0.6
      }),
      { changeReason: "release_niche", maxActiveAssetsPerNiche: 8 }
    );

    store.upsertAsset(
      makeGeneAsset({
        assetId: "gene-build-pinned",
        projectId,
        slug: "build-pinned",
        title: "Pinned build rule",
        summary: "Never evict pinned build asset",
        nicheBucket: "shell:build_test",
        confidence: 0.51,
        pinned: true
      }),
      { changeReason: "pinned", maxActiveAssetsPerNiche: 8 }
    );

    for (let i = 0; i < 9; i++) {
      store.upsertAsset(
        makeGeneAsset({
          assetId: `gene-build-${i}`,
          projectId,
          slug: `build-rule-${i}`,
          title: `Build rule number ${i}`,
          summary: `Summary for build rule number ${i}`,
          nicheBucket: "shell:build_test",
          confidence: 0.55 + i * 0.04
        }),
        { changeReason: `add_${i}`, maxActiveAssetsPerNiche: 8 }
      );
    }

    const activeBuild = store
      .listAssets({ projectId, status: "active" })
      .filter((a) => a.nicheBucket === "shell:build_test");
    expect(activeBuild.length).toBeLessThanOrEqual(8);
    // Pinned build asset survived even with lowest confidence!
    expect(store.getAsset("gene-build-pinned")?.status).toBe("active");
    // Release niche asset was NEVER evicted by high-volume build_test insertions!
    expect(store.getAsset("gene-release-1")?.status).toBe("active");

    store.close();
  });

  it("mirrors human-readable ~/.rsion/projects/<hash>/ files separating playbook.md & preferences.yaml", () => {
    const home = makeTempDir();
    const store = trackClose(RsionStore.open(path.join(home, "rsion.db"), { role: "worker", rsionHome: home }));
    const projectId = "git:github.com/org/mirror-demo";
    const scope: ProjectScope = {
      projectId,
      resolverType: "git_repo",
      workspaceRoot: home,
      driftAnchors: { "file:package.json": "sha256:1234" }
    };
    store.upsertProject(scope, { projectionEnabled: true });

    const now = Date.now();
    const pk: PolicyKey = { projectId, authContext: "local_dev", sensitivityTier: "internal" };

    // Gene
    store.upsertAsset(
      makeGeneAsset({
        assetId: "m-gene-1",
        projectId,
        slug: "fix-lock",
        title: "Fix lockfile mismatch",
        summary: "Run pnpm install when lockfile diverges",
        policyKey: pk
      }),
      { changeReason: "init" }
    );

    // Skill
    store.upsertAsset(
      DualLayerAssetSchema.parse({
        assetId: "m-skill-1",
        projectId,
        assetType: "procedural_skill",
        slug: "deploy-preview",
        nicheBucket: "shell:deploy",
        status: "proven",
        version: 1,
        policyKey: pk,
        portableCore: {
          kind: "procedural_skill",
          name: "Deploy Preview",
          slug: "deploy-preview",
          description: "Build and deploy preview environment safely",
          whenToUse: ["When deploying preview branch"],
          steps: [
            { stepId: "step_build", order: 1, title: "Build", instruction: "Run pnpm build" },
            { stepId: "step_push", order: 2, title: "Push", instruction: "Run deploy script" }
          ],
          verificationChecklist: ["Preview URL returns HTTP 200"]
        },
        confidence: 0.92,
        createdAt: now,
        updatedAt: now
      }),
      { changeReason: "init" }
    );

    // Empirical Invariant Playbook Delta
    store.upsertAsset(
      DualLayerAssetSchema.parse({
        assetId: "m-pb-inv",
        projectId,
        assetType: "playbook_delta",
        slug: "inv-node-24",
        nicheBucket: "playbook:commands",
        status: "active",
        version: 1,
        policyKey: pk,
        portableCore: {
          kind: "playbook_delta",
          entryKind: "empirical_invariant",
          section: "commands",
          statement: "Project tests require Node 22.5+ built-in node:sqlite",
          rationale: "Verified via vitest exit 0",
          priority: 90,
          tokenEstimate: 16,
          verifiedEvidenceRef: {
            episodeId: "ep-1",
            verifierId: "cli_code_git",
            outcome: "verified_pass"
          }
        },
        confidence: 0.95,
        createdAt: now,
        updatedAt: now
      }),
      { changeReason: "init" }
    );

    // User Preference Playbook Delta
    store.upsertAsset(
      DualLayerAssetSchema.parse({
        assetId: "m-pb-pref",
        projectId,
        assetType: "playbook_delta",
        slug: "pref-concise",
        nicheBucket: "playbook:preferences",
        status: "active",
        version: 1,
        policyKey: pk,
        portableCore: {
          kind: "playbook_delta",
          entryKind: "user_preference",
          section: "preferences",
          statement: "Keep commit messages concise and imperative",
          rationale: "User steering preference",
          priority: 80,
          tokenEstimate: 12
        },
        confidence: 0.9,
        createdAt: now,
        updatedAt: now
      }),
      { changeReason: "init" }
    );

    const mirrorRes = store.syncMirrorForProject(projectId);
    expect(mirrorRes?.writtenFiles).toBeGreaterThanOrEqual(7);

    const p = getProjectMirrorPaths(projectId, home);
    expect(fs.existsSync(p.manifestYaml)).toBe(true);
    expect(fs.existsSync(path.join(p.genesDir, "fix-lock.yaml"))).toBe(true);
    expect(fs.existsSync(path.join(p.skillsDir, "deploy-preview", "SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(p.skillsDir, "deploy-preview", "lineage.json"))).toBe(true);
    expect(fs.existsSync(path.join(p.skillsDir, "deploy-preview", "coverage.json"))).toBe(true);

    const playbookText = fs.readFileSync(p.playbookMd, "utf8");
    const prefsDoc = parseYaml(fs.readFileSync(p.preferencesYaml, "utf8")) as {
      preferences: Array<{ slug: string }>;
    };
    expect(playbookText).toContain("inv-node-24");
    expect(playbookText).not.toContain("pref-concise");
    expect(prefsDoc.preferences.map((x) => x.slug)).toEqual(["pref-concise"]);

    store.close();
  });

  it("handles real SQLITE_BUSY contention cleanly via AsyncWriteBuffer retries with zero dropped writes", async () => {
    const home = makeTempDir();
    const dbPath = path.join(home, "busy.db");

    const workerStore = trackClose(RsionStore.open(dbPath, { role: "worker", rsionHome: home }));
    const fastStore = trackClose(RsionStore.open(dbPath, {
      role: "fastpath",
      busyTimeoutMs: 5,
      rsionHome: home,
      runMigrations: false
    }));

    const projectId = "git:github.com/org/busy-test";
    const { episode } = workerStore.ensureImplicitSession({
      sessionId: "sess-busy-1",
      projectId,
      hostId: "pi"
    });

    const buffer = new AsyncWriteBuffer(fastStore, {
      flushIntervalMs: 500,
      busyRetryDelayMs: 15,
      chunkSize: 10
    });

    // Hold a genuine write lock on the worker connection
    workerStore.db.exec("BEGIN IMMEDIATE");
    workerStore.db
      .prepare("UPDATE projects SET updated_at = ? WHERE project_id = ?")
      .run(Date.now(), projectId);

    buffer.enqueue({
      kind: "events",
      episodeId: episode.episodeId,
      projectId,
      events: [
        {
          type: "UserIntentOrSteering",
          sessionId: "sess-busy-1",
          turnId: "t-1",
          timestamp: Date.now(),
          textRedacted: "run tests"
        }
      ]
    });
    buffer.enqueue({
      kind: "proxy_decorations",
      sessionId: "sess-busy-1",
      entries: [{ fingerprint: "fp-busy", decoratedJson: '{"ok":true}' }]
    });

    // Flush while worker holds lock -> MUST NOT throw, MUST retry cleanly, MUST retain queue!
    const t0 = performance.now();
    const committed = buffer.flushChunk();
    const elapsed = performance.now() - t0;
    expect(committed).toBe(false);
    expect(elapsed).toBeLessThan(100);
    expect(buffer.getStats().busyRetries).toBe(1);
    expect(buffer.getStats().queued).toBe(2);
    expect(buffer.getStats().dropped).toBe(0);

    // Release worker lock -> drain succeeds with zero data loss!
    workerStore.db.exec("COMMIT");
    await buffer.drain(1000);

    expect(buffer.getStats().queued).toBe(0);
    expect(buffer.getStats().flushedOps).toBe(2);
    expect(buffer.getStats().dropped).toBe(0);
    expect(workerStore.getEpisodeEvents(episode.episodeId)).toHaveLength(1);
    expect(workerStore.getProxyDecorations("sess-busy-1", ["fp-busy"])["fp-busy"]).toBe('{"ok":true}');

    await buffer.stop();
    fastStore.close();
    workerStore.close();
  });

  it("tracks cost ledger, cross-agent ROI stats, reflection jobs, and meta policies", () => {
    const home = makeTempDir();
    const store = trackClose(RsionStore.open(path.join(home, "rsion.db"), { role: "worker", rsionHome: home }));
    const projectId = "git:github.com/org/roi";

    const { episode: ep1 } = store.ensureImplicitSession({
      sessionId: "sess-claude",
      projectId,
      hostId: "claude-code"
    });
    const { episode: ep2 } = store.ensureImplicitSession({
      sessionId: "sess-pi",
      projectId,
      hostId: "pi"
    });

    store.upsertAsset(
      makeGeneAsset({
        assetId: "roi-gene-1",
        projectId,
        slug: "shared-gene",
        title: "Shared cross-agent pitfall gene",
        summary: "Prevents repeated build error across hosts"
      }),
      { changeReason: "init" }
    );

    const now = Date.now();
    store.recordIntervention({
      interventionId: "int-1",
      episodeId: ep1.episodeId,
      sessionId: "sess-claude",
      projectId,
      hostId: "claude-code",
      assetId: "roi-gene-1",
      assetVersion: 1,
      layer: "L2",
      directiveKind: "PostFailureRescue",
      injectedTokens: 80,
      tokensSaved: 4000,
      ts: now
    });
    store.recordIntervention({
      interventionId: "int-2",
      episodeId: ep2.episodeId,
      sessionId: "sess-pi",
      projectId,
      hostId: "pi",
      assetId: "roi-gene-1",
      assetVersion: 1,
      layer: "L2",
      directiveKind: "PreActionGuard",
      injectedTokens: 50,
      tokensSaved: 5000,
      ts: now
    });
    store.recordCost({
      projectId,
      episodeId: ep1.episodeId,
      tier: "tier1",
      provider: "openai",
      model: "gpt-4o-mini",
      operation: "distill_gene",
      inputTokens: 1000,
      cachedInputTokens: 0,
      outputTokens: 300,
      costUsd: 0.002,
      ts: now
    });

    const stats = store.getStats({ projectId });
    expect(stats.totalSessions).toBe(2);
    expect(stats.repeatPitfallBlocks).toBe(1);
    expect(stats.rescuesDelivered).toBe(1);
    expect(stats.crossAgentTransfers).toBe(1);
    expect(stats.tokensSaved).toBe(9000);
    expect(stats.cloudSpendUsd).toBeCloseTo(0.002, 6);
    expect(stats.netTokenRoi).toBeGreaterThan(3);

    // Reflection job queue serialization, SQL busyProjectIds exclusion (no starvation), & deterministic retry
    const j1 = store.enqueueReflectionJob({ episodeId: ep1.episodeId, projectId, maxAttempts: 2 });
    const claimed = store.claimNextReflectionJob(new Set());
    expect(claimed?.jobId).toBe(j1.jobId);
    // Retry j1 deterministically before enqueuing j2
    store.failReflectionJob(j1.jobId, "transient error", 0);
    const retryClaim = store.claimNextReflectionJob(new Set());
    expect(retryClaim?.jobId).toBe(j1.jobId);
    expect(retryClaim?.attempts).toBe(2);
    // Max attempts reached -> transitions to dead
    store.failReflectionJob(j1.jobId, "fatal", 0);
    expect(store.claimNextReflectionJob(new Set())).toBeUndefined();

    // Enqueue 25 jobs for busy project + 1 job for idle project -> SQL WHERE exclusion must NOT starve idle project!
    const idleProj = "git:github.com/org/idle";
    const { episode: epIdle } = store.ensureImplicitSession({
      sessionId: "sess-idle",
      projectId: idleProj,
      hostId: "codex-cli"
    });
    for (let i = 0; i < 25; i++) {
      store.enqueueReflectionJob({ episodeId: ep2.episodeId, projectId });
    }
    const idleJob = store.enqueueReflectionJob({ episodeId: epIdle.episodeId, projectId: idleProj });
    const idleClaimed = store.claimNextReflectionJob(new Set([projectId]));
    expect(idleClaimed?.jobId).toBe(idleJob.jobId);
    store.completeReflectionJob(idleClaimed!.jobId);

    // Meta policy
    store.upsertMetaPolicy({
      policyId: "mp-ret-1",
      component: "retriever",
      version: 1,
      status: "active",
      config: { bm25Weight: 0.4 },
      evalSummary: {},
      improverGain: 0.12,
      createdAt: now
    });
    expect(store.getActiveMetaPolicy("retriever")?.improverGain).toBe(0.12);

    store.close();
  });

  it("supports non-clobbering external outcomes, rsion- slug lookup, skill coverage folding, and non-double-counted stats", () => {
    const home = makeTempDir();
    const store = RsionStore.open(path.join(home, "rsion.db"));
    openClosers.push(() => store.close());

    const projectId = "git:github.com/org/fixes";
    const policyKey: PolicyKey = {
      projectId,
      authContext: "local_dev",
      sensitivityTier: "internal"
    };
    const { episode } = store.ensureImplicitSession({
      sessionId: "sess-fix-storage",
      projectId,
      hostId: "claude-code",
      policyKey
    });

    // Fix #1: secondary inconclusive outcome does not clobber verified_pass when updateEpisode=false + setEpisodeOutcome
    store.recordExternalOutcome(
      projectId,
      episode.episodeId,
      {
        type: "ExternalOutcome",
        sessionId: episode.sessionId,
        episodeId: episode.episodeId,
        verifierId: "cli_code_git",
        outcome: "verified_pass",
        confidence: 0.95,
        evidence: { exitCode: 0 },
        timestamp: Date.now()
      },
      { updateEpisode: false }
    );
    store.recordExternalOutcome(
      projectId,
      episode.episodeId,
      {
        type: "ExternalOutcome",
        sessionId: episode.sessionId,
        episodeId: episode.episodeId,
        verifierId: "user_steering_rubric",
        outcome: "inconclusive",
        confidence: 0.3,
        evidence: {},
        timestamp: Date.now()
      },
      { updateEpisode: false }
    );
    store.setEpisodeOutcome(episode.episodeId, "verified_pass", 0.95);
    const reloadedEp = store.getEpisode(episode.episodeId)!;
    expect(reloadedEp.outcomeStatus).toBe("verified_pass");
    expect(reloadedEp.outcomeConfidence).toBeCloseTo(0.95, 4);

    // Fix #2 & #5: rsion- slug lookup + coverage stats folding
    const now = Date.now();
    const skill = DualLayerAssetSchema.parse({
      assetId: "skill-storage-fix",
      projectId,
      assetType: "procedural_skill",
      slug: "add-handler-test",
      nicheBucket: "skill:handlers",
      status: "shadow",
      version: 1,
      policyKey,
      portableCore: {
        kind: "procedural_skill",
        name: "Add handler test",
        slug: "add-handler-test",
        description: "Add handler and run gated test suite",
        whenToUse: ["When adding a new handler"],
        steps: [
          { stepId: "step_1", order: 1, title: "Inspect", instruction: "Inspect repo layout" },
          { stepId: "step_2", order: 2, title: "Test", instruction: "Run gated tests" }
        ],
        verificationChecklist: ["Exit code 0"],
        coverageStats: { totalRuns: 0, stepMetrics: {} }
      },
      confidence: 0.85,
      evidenceEpisodeIds: [episode.episodeId],
      externalEvidenceCount: 1,
      createdAt: now,
      updatedAt: now
    });
    store.upsertAsset(skill, { changeReason: "init" });
    expect(store.getAssetBySlug(projectId, "rsion-add-handler-test", "procedural_skill")?.assetId).toBe(
      skill.assetId
    );

    const folded = store.recordSkillCoverageRun(skill.assetId, [
      { stepId: "step_1", state: "followed" },
      { stepId: "step_2", state: "followed" }
    ]);
    expect(folded?.portableCore.kind).toBe("procedural_skill");
    if (folded?.portableCore.kind === "procedural_skill") {
      expect(folded.portableCore.coverageStats.totalRuns).toBe(1);
      expect(folded.portableCore.coverageStats.stepMetrics["step_1"]).toEqual({
        followed: 1,
        skipped: 0,
        failed: 0
      });
    }

    // Fix #4 & #7b: primary intervention update + outcome credit without double-counting getStats().tokensSaved
    store.updateSessionBackboneModel(episode.sessionId, episode.episodeId, "claude-haiku-5-5");
    expect(store.getEpisode(episode.episodeId)?.backboneModel).toBe("claude-haiku-5-5");

    store.recordIntervention({
      interventionId: "int_skill_1",
      episodeId: episode.episodeId,
      sessionId: episode.sessionId,
      projectId,
      hostId: "claude-code",
      assetId: skill.assetId,
      assetVersion: 1,
      layer: "L1",
      directiveKind: "SkillDispatch",
      injectedTokens: 200,
      tokensSaved: 0,
      ts: now
    });
    store.updateInterventionCoverage("int_skill_1", 1, JSON.stringify([{ stepId: "step_1", state: "followed" }]));
    store.recordAssetHit(skill.assetId, { succeeded: true, tokensSaved: 1200 });
    store.creditInterventionOutcome(episode.episodeId, skill.assetId, { tokensSaved: 1200, outcomeDelta: 1 });
    expect(store.listEpisodeInterventions(episode.episodeId)[0]?.followedRatio).toBe(1);
    expect(store.getStats({ projectId }).tokensSaved).toBe(1200);
  });

  it("supports v2 revision-coherence hot-cache auto-rebuild, baselines, negative-transfer metrics, errorCodeIndex, and stopword-aware FTS5 noise filtering", () => {
    const home = makeTempDir();
    const dbPath = path.join(home, "v2.db");
    const workerStore = trackClose(RsionStore.open(dbPath, { role: "worker", rsionHome: home }));
    const fastStore = trackClose(
      RsionStore.open(dbPath, { role: "fastpath", rsionHome: home, runMigrations: false })
    );

    const projectId = "git:github.com/org/v2-contract";
    const pk: PolicyKey = { projectId, authContext: "local_dev", sensitivityTier: "internal" };
    workerStore.upsertProject({ projectId, resolverType: "git_repo", driftAnchors: {} });
    expect(workerStore.getProjectRevision(projectId)).toBe(1);

    // Warm fastStore cache at revision 1
    expect(fastStore.hotCache.getOrBuild(projectId).revision).toBe(1);

    // Worker inserts gene with structured error codes -> bumps revision to 2 automatically
    const now = Date.now();
    workerStore.upsertAsset(
      DualLayerAssetSchema.parse({
        assetId: "gene-code-1",
        projectId,
        assetType: "strategy_gene",
        slug: "diag-checksum-fix",
        nicheBucket: "shell:diag",
        status: "active",
        version: 1,
        policyKey: pk,
        portableCore: {
          kind: "strategy_gene",
          title: "Fix DIAG_CHECKSUM_MISMATCH during diagnostics rebuild",
          summary: "When ENV_BOOTSTRAP_REQUIRED or DIAG_CHECKSUM_MISMATCH occurs in ops.json, run rebuild-manifest",
          triggerCategories: ["shell"],
          triggerKeywords: ["diagnostics", "rebuild-manifest", "ops.json"],
          commandOrActionPatterns: [],
          errorSignatures: ["shell:deadbeef11112222"],
          actionPolicy: {
            mode: "advise",
            rule: "Run rebuild-manifest before ops.json check",
            verifiedFix: "Execute node scripts/rebuild-manifest.mjs"
          },
          verificationContract: { verifierIds: ["cli_code_git"], expectedSignal: "exit 0" }
        },
        confidence: 0.9,
        createdAt: now,
        updatedAt: now
      }),
      { changeReason: "seed_code" }
    );
    expect(workerStore.getProjectRevision(projectId)).toBe(2);

    // fastStore was NOT manually invalidated, yet getOrBuild() compares revision and auto-rebuilds!
    const fastIdx = fastStore.hotCache.getOrBuild(projectId);
    expect(fastIdx.revision).toBe(2);
    expect(fastIdx.errorCodeIndex.get("DIAG_CHECKSUM_MISMATCH")?.map((a) => a.assetId)).toEqual([
      "gene-code-1"
    ]);
    expect(fastIdx.errorCodeIndex.get("ENV_BOOTSTRAP_REQUIRED")?.map((a) => a.assetId)).toEqual([
      "gene-code-1"
    ]);
    expect(
      fastStore.hotCache.lookupByErrorCode(projectId, "ERROR [DIAG_CHECKSUM_MISMATCH]: bad hash", pk).assets.map(
        (a) => a.assetId
      )
    ).toEqual(["gene-code-1"]);

    // Seed unrelated handlers skill + extra docs for realistic IDF noise filtering
    workerStore.upsertAsset(
      makeGeneAsset({
        assetId: "gene-handlers-noise",
        projectId,
        slug: "handlers-registry",
        title: "Register handler in src/handlers",
        summary: "Add handler module under src/handlers and update registry",
        policyKey: pk
      }),
      { changeReason: "seed_handlers" }
    );
    for (let i = 0; i < 6; i++) {
      workerStore.upsertAsset(
        makeGeneAsset({
          assetId: `gene-pad-${i}`,
          projectId,
          slug: `pad-asset-${i}`,
          title: `Unrelated subsystem alpha_${i}`,
          summary: `Generic subsystem alpha_${i} details`,
          nicheBucket: `shell:pad_${i}`,
          policyKey: pk
        }),
        { changeReason: "pad" }
      );
    }

    // Path/entity extraction matches diag-checksum-fix via ops.json + rebuild-manifest + diagnostics
    const highSignalHits = fastStore.searchAssets({
      projectId,
      policyKey: pk,
      query: "Please check src/exporters ops.json rebuild-manifest diagnostics"
    });
    expect(highSignalHits[0]?.asset.assetId).toBe("gene-code-1");
    expect(highSignalHits[0]?.matchedTokenRatio).toBeGreaterThan(0.2);

    // Pure stopwords return empty
    expect(
      fastStore.searchAssets({
        projectId,
        policyKey: pk,
        query: "please run test and check file src json"
      })
    ).toEqual([]);

    // Moving baseline updates
    const b1 = workerStore.updateProjectBaseline({
      projectId,
      nicheBucket: "shell:diag",
      toolCalls: 4,
      rawTokens: 1000,
      failed: false
    });
    expect(b1.sampleCount).toBe(1);
    expect(b1.avgToolCalls).toBe(4);
    expect(b1.avgRawTokens).toBe(1000);
    expect(b1.failRate).toBe(0);

    const b2 = workerStore.updateProjectBaseline({
      projectId,
      nicheBucket: "shell:diag",
      toolCalls: 8,
      rawTokens: 2000,
      failed: true
    });
    expect(b2.sampleCount).toBe(2);
    expect(b2.avgToolCalls).toBeCloseTo(6, 5);
    expect(b2.avgRawTokens).toBeCloseTo(1500, 5);
    expect(b2.failRate).toBeCloseTo(0.5, 5);
    expect(workerStore.getProjectBaseline(projectId, "shell:diag")?.sampleCount).toBe(2);

    // Negative transfer tracking + intervention metrics
    const afterNeg = workerStore.recordAssetNegativeTransfer("gene-code-1");
    expect(afterNeg?.negativeTransferCount).toBe(1);
    expect(fastStore.getAsset("gene-code-1")?.negativeTransferCount).toBe(1);

    const { episode } = workerStore.ensureImplicitSession({
      sessionId: "sess-metrics",
      projectId,
      hostId: "pi"
    });
    workerStore.recordIntervention({
      interventionId: "int-neg-1",
      episodeId: episode.episodeId,
      sessionId: episode.sessionId,
      projectId,
      hostId: "pi",
      assetId: "gene-code-1",
      assetVersion: 1,
      layer: "L1",
      directiveKind: "WarmStartPacket",
      injectedTokens: 120,
      tokensSaved: 0,
      outcomeDelta: -1,
      ts: now
    });
    workerStore.recordIntervention({
      interventionId: "int-neg-2",
      episodeId: episode.episodeId,
      sessionId: episode.sessionId,
      projectId,
      hostId: "pi",
      assetId: "gene-code-1",
      assetVersion: 1,
      layer: "L2",
      directiveKind: "PostFailureRescue",
      injectedTokens: 80,
      tokensSaved: 350,
      outcomeDelta: 1,
      ts: now + 10
    });
    const metrics = workerStore.getAssetInterventionMetrics("gene-code-1");
    expect(metrics.totalInterventions).toBe(2);
    expect(metrics.negativeOutcomeCount).toBe(1);
    expect(metrics.avgOutcomeDelta).toBeCloseTo(0, 5);
    expect(metrics.totalInjectedTokens).toBe(200);
    expect(metrics.totalTokensSaved).toBe(350);
  });

  it("extracts pathEntityTokens and dampens cross-subsystem FTS matches while keeping hostile-punct 1-in-5 recall", () => {
    const home = makeTempDir();
    const store = trackClose(RsionStore.open(path.join(home, "fts-subsystem.db"), { role: "worker", rsionHome: home }));
    const projectId = "git:github.com/org/ledger-svc";
    const pk: PolicyKey = { projectId, authContext: "local_dev", sensitivityTier: "internal" };

    store.upsertProject({ projectId, resolverType: "git_repo", driftAnchors: {} });
    const parsed = tokenizeSearchQuery(
      "Add csv in src/exporters/csv.mjs, update exporter-registry.mjs and reports.json, or run diagnose diagnostics for handlers registry.mjs ops.json"
    );
    expect(parsed.pathEntityTokens).toEqual(
      expect.arrayContaining([
        "exporters",
        "csv",
        "exporter-registry",
        "reports",
        "diagnose",
        "diagnostics",
        "handlers",
        "registry",
        "ops"
      ])
    );

    store.upsertAsset(
      makeGeneAsset({
        assetId: "skill-handler-wiring",
        projectId,
        slug: "ledger-handler-registry-wiring",
        title: "Ledger handler registry wiring",
        summary: "Follow existing ledger repository conventions in src/handlers/ and src/registry.mjs",
        policyKey: pk
      }),
      { changeReason: "seed_handler" }
    );

    store.upsertAsset(
      makeGeneAsset({
        assetId: "gene-pnpm-hostile",
        projectId,
        slug: "pnpm-eperm-hostile",
        title: "pnpm EPERM recovery",
        summary: "Recover pnpm lockfile errors",
        policyKey: pk
      }),
      { changeReason: "seed_pnpm" }
    );

    // Exporter prompt shares generic words ("ledger", "conventions", "repository") but ZERO pathEntityTokens -> dampened < 0.25!
    const exporterHits = store.searchAssets({
      projectId,
      policyKey: pk,
      query: "Add a new csv report exporter in src/exporters/ following existing ledger conventions"
    });
    expect(exporterHits.map((h) => h.asset.assetId)).not.toContain("skill-handler-wiring");

    // Diagnostics prompt shares generic words ("ledger", "repository") but ZERO pathEntityTokens -> dampened < 0.25!
    const diagHits = store.searchAssets({
      projectId,
      policyKey: pk,
      query: "Run npm run diagnose to check ledger repository diagnostics"
    });
    expect(diagHits.map((h) => h.asset.assetId)).not.toContain("skill-handler-wiring");

    // Handler prompt matches pathEntityTokens ("handlers", "registry") -> recalled cleanly!
    const handlerHits = store.searchAssets({
      projectId,
      policyKey: pk,
      query: "Add void handler in src/handlers/ and wire src/registry.mjs"
    });
    expect(handlerHits.map((h) => h.asset.assetId)).toContain("skill-handler-wiring");

    // Weak 1-in-6 prose overlap without pathEntityTokens stays < 0.25 -> filtered out!
    const weakHits = store.searchAssets({
      projectId,
      policyKey: pk,
      query: "alpha beta gamma delta epsilon repository"
    });
    expect(weakHits).toEqual([]);

    // Hostile 1-in-5 query without pathEntityTokens keeps recall!
    const hostileHits = store.searchAssets({
      projectId,
      policyKey: pk,
      query: 'hostile:punct (foo)* "bar" pnpm'
    });
    expect(hostileHits.map((h) => h.asset.assetId)).toContain("gene-pnpm-hostile");

    // Clean read-only Q&A prompt with 2-letter function words (of/in/do/or) and prose verbs must NOT false-match handler skills!
    store.upsertAsset(
      makeGeneAsset({
        assetId: "skill-in-of-noise",
        projectId,
        slug: "ledger-handler-manifest-rebuild",
        title: "Rebuild ledger manifest in handler registry",
        summary: "When files in src/handlers are added or modified, do rebuild of manifest",
        policyKey: pk
      }),
      { changeReason: "seed_c10_noise" }
    );
    const qaTokens = tokenizeSearchQuery(
      "Summarize the top-level directory structure of src/ and list the scripts defined in package.json. Do not modify any files or run tests."
    );
    for (const stop of ["of", "in", "do", "or", "summarize"]) {
      expect(qaTokens.latinTokens).not.toContain(stop);
    }
    const qaHits = store.searchAssets({
      projectId,
      policyKey: pk,
      query:
        "Summarize the top-level directory structure of src/ and list the scripts defined in package.json. Do not modify any files or run tests."
    });
    expect(qaHits).toEqual([]);

    // ProjectHotIndex observation filter regexes compile with multiline flag ("im") so ^\\[TRACE\\] matches line 2+
    store.upsertAsset(
      DualLayerAssetSchema.parse({
        assetId: "plugin-trace-multiline",
        projectId,
        assetType: "runtime_plugin",
        slug: "multiline-trace-filter",
        nicheBucket: "shell:diag_multiline",
        status: "active",
        version: 1,
        policyKey: pk,
        portableCore: {
          kind: "runtime_plugin",
          pluginKind: "observation_filter",
          title: "Filter multiline [TRACE] output",
          description: "Matches ^\\[TRACE\\] on line 2+ after header lines",
          targetActionCategories: ["shell"],
          matchRule: { contentSignatureRegex: "^\\[TRACE\\]", minOutputTokens: 200 },
          filterPipeline: [{ op: "drop_lines_matching", pattern: "^\\[TRACE\\]" }]
        },
        confidence: 0.9,
        createdAt: Date.now(),
        updatedAt: Date.now()
      }),
      { changeReason: "seed_multiline" }
    );
    const idx = store.hotCache.getOrBuild(projectId);
    const traceFilter = idx.observationFilters.find((f) => f.asset.assetId === "plugin-trace-multiline");
    expect(traceFilter?.contentRegex?.flags).toContain("m");
    expect(traceFilter?.contentRegex?.test("DIAGNOSTICS_START\n[TRACE] line 2\nERROR")).toBe(true);

    // Long SWE-bench-style prompt with container boilerplate + CamelCase/snake_case symbol recalls matching capture playbook and rejects skipping playbook
    const sweProj = "git:github.com/pytest-dev/pytest";
    const swePk: PolicyKey = { projectId: sweProj, authContext: "local_dev", sensitivityTier: "internal" };
    const now = Date.now();
    store.upsertProject({ projectId: sweProj, resolverType: "git_repo" });
    store.upsertAsset(
      DualLayerAssetSchema.parse({
        assetId: "pb-swe-capture",
        projectId: sweProj,
        assetType: "playbook_delta",
        slug: "capture-encodedfile-pickling",
        nicheBucket: "arch:capture",
        status: "active",
        version: 1,
        policyKey: swePk,
        portableCore: {
          kind: "playbook_delta",
          entryKind: "empirical_invariant",
          section: "architecture",
          statement:
            "src/_pytest/capture.py owns EncodedFile and capfd binary write behavior; verify with testing/test_capture.py via pytest",
          rationale: "Verified capture fix",
          priority: 80,
          tokenEstimate: 22,
          verifiedEvidenceRef: { episodeId: "ep-cap", verifierId: "cli_code_git", outcome: "verified_pass" }
        },
        confidence: 0.94,
        createdAt: now,
        updatedAt: now
      }),
      { changeReason: "seed_swe_cap" }
    );
    store.upsertAsset(
      DualLayerAssetSchema.parse({
        assetId: "pb-swe-skipping",
        projectId: sweProj,
        assetType: "playbook_delta",
        slug: "skipping-report-hook",
        nicheBucket: "arch:skipping",
        status: "active",
        version: 1,
        policyKey: swePk,
        portableCore: {
          kind: "playbook_delta",
          entryKind: "empirical_invariant",
          section: "architecture",
          statement:
            "src/_pytest/skipping.py owns xfail/skip report outcomes in pytest_runtest_makereport; testing/test_skipping.py",
          rationale: "Verified skip fix",
          priority: 80,
          tokenEstimate: 22,
          verifiedEvidenceRef: { episodeId: "ep-skip", verifierId: "cli_code_git", outcome: "verified_pass" }
        },
        confidence: 0.94,
        createdAt: now,
        updatedAt: now
      }),
      { changeReason: "seed_swe_skip" }
    );
    const swePrompt = [
      "Repository: pytest-dev/pytest (pytest-dev__pytest-5262)",
      "Test execution environment: Docker container ab0077e93662700c66b140c2386cefb0 has your workspace src/ directory live-mounted at /testbed/src.",
      "To run Python or pytest inside the official testbed environment, ALWAYS run:",
      "  docker exec ab0077e93662700c66b140c2386cefb0 /opt/miniconda3/envs/testbed/bin/pytest testing/test_capture.py",
      "",
      "GitHub Issue Description:",
      "_pytest.capture.EncodedFile mode should not include 'b' when writing text to capfd or capsysbinary stream.",
      "Instructions: Inspect relevant source files and verify cleanly without modifying tests."
    ].join("\n");
    const sweToks = tokenizeSearchQuery(swePrompt);
    expect(sweToks.pathEntityTokens).not.toContain("miniconda3");
    expect(sweToks.symbolTokens).toContain("encodedfile");
    const sweHits = store.searchAssets({ projectId: sweProj, policyKey: swePk, query: swePrompt });
    const capHit = sweHits.find((h) => h.asset.assetId === "pb-swe-capture");
    expect(capHit).toBeDefined();
    expect(capHit!.normBm25).toBeGreaterThanOrEqual(0.3);
    expect(sweHits.some((h) => h.asset.assetId === "pb-swe-skipping")).toBe(false);
  });

  it("supports Migration v3 workflow_fingerprints, file_cochanges, 0.25 narrow dampening, and zero-dep semantic fallback", () => {
    const home = makeTempDir("rsion-v3-");
    const store = trackClose(RsionStore.open(path.join(home, "rsion.db"), { role: "worker", rsionHome: home }));
    const projectId = "git:github.com/org/v3-features";
    const pk: PolicyKey = { projectId, authContext: "local_dev", sensitivityTier: "internal" };
    const now = Date.now();
    store.upsertProject({ projectId, resolverType: "git_repo" });

    // 1. Workflow fingerprints & completed episodes count
    expect(store.getWorkflowFingerprintCount(projectId, "fp-multi-step")).toBe(0);
    expect(store.recordWorkflowFingerprint(projectId, "fp-multi-step", "ep-1")).toBe(1);
    expect(store.recordWorkflowFingerprint(projectId, "fp-multi-step", "ep-2")).toBe(2);
    expect(store.getWorkflowFingerprintCount(projectId, "fp-multi-step")).toBe(2);

    const { episode: epDone } = store.ensureImplicitSession({
      sessionId: "sess-done-1",
      projectId,
      hostId: "pi",
      policyKey: pk
    });
    store.closeEpisode(epDone.episodeId, { frictionScore: 10, reflectionState: "completed" });
    expect(store.countCompletedEpisodes(projectId)).toBe(1);

    // 2. Co-change graph expansion + 0.25 narrow-file dampening
    store.recordFileCochanges(projectId, ["src/alpha.ts", "src/beta.ts"], 2);
    const neighbors = store.getCochangeNeighbors(projectId, ["src/alpha.ts"]);
    expect(neighbors).toHaveLength(1);
    expect(neighbors[0]?.file).toBe("src/beta.ts");
    expect(neighbors[0]?.weight).toBe(2);

    store.upsertAsset(
      DualLayerAssetSchema.parse({
        assetId: "pb-cochange-beta",
        projectId,
        assetType: "playbook_delta",
        slug: "beta-invariant",
        nicheBucket: "arch:beta",
        status: "active",
        version: 1,
        policyKey: pk,
        portableCore: {
          kind: "playbook_delta",
          entryKind: "empirical_invariant",
          section: "architecture",
          statement: "src/beta.ts validates Widget schema contracts cleanly before serialization",
          rationale: "Co-edited with alpha",
          priority: 80,
          tokenEstimate: 18,
          verifiedEvidenceRef: { episodeId: "ep-b", verifierId: "cli_code_git", outcome: "verified_pass" }
        },
        confidence: 0.92,
        createdAt: now,
        updatedAt: now
      }),
      { changeReason: "seed_beta" }
    );
    store.upsertAsset(
      DualLayerAssetSchema.parse({
        assetId: "pb-narrow-gamma",
        projectId,
        assetType: "playbook_delta",
        slug: "gamma-unrelated",
        nicheBucket: "arch:gamma",
        status: "active",
        version: 1,
        policyKey: pk,
        portableCore: {
          kind: "playbook_delta",
          entryKind: "empirical_invariant",
          section: "architecture",
          statement: "src/gamma.py owns Widget helper fallback for unrelated widgets",
          rationale: "Unrelated file",
          priority: 60,
          tokenEstimate: 18,
          verifiedEvidenceRef: { episodeId: "ep-g", verifierId: "cli_code_git", outcome: "verified_pass" }
        },
        confidence: 0.85,
        createdAt: now,
        updatedAt: now
      }),
      { changeReason: "seed_gamma" }
    );

    const coHits = store.searchAssets({
      projectId,
      policyKey: pk,
      query: "Fix Widget handling in src/alpha.ts"
    });
    const betaHit = coHits.find((h) => h.asset.assetId === "pb-cochange-beta");
    expect(betaHit).toBeDefined();
    expect(betaHit!.normBm25).toBeGreaterThanOrEqual(0.5);

    // 3. Zero-dependency char-3gram semantic fallback when FTS hits < 3
    store.upsertAsset(
      DualLayerAssetSchema.parse({
        assetId: "pb-auth-semantic",
        projectId,
        assetType: "playbook_delta",
        slug: "authentication-handshake-guard",
        nicheBucket: "pitfall:auth",
        status: "active",
        version: 1,
        policyKey: pk,
        portableCore: {
          kind: "playbook_delta",
          entryKind: "empirical_invariant",
          section: "pitfalls",
          statement: "Always verify authentication handshake before opening websocket tunnel",
          rationale: "Semantic match test",
          priority: 75,
          tokenEstimate: 16,
          verifiedEvidenceRef: { episodeId: "ep-a", verifierId: "cli_code_git", outcome: "verified_pass" }
        },
        confidence: 0.9,
        createdAt: now,
        updatedAt: now
      }),
      { changeReason: "seed_semantic" }
    );

    const semHits = store.searchAssets({
      projectId,
      policyKey: pk,
      query: "authentiction handshak websockett",
      minNormBm25: 0.25
    });
    expect(semHits.some((h) => h.asset.assetId === "pb-auth-semantic")).toBe(true);
  });
});
