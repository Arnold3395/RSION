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
  saveRsionConfig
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
});
