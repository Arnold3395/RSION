import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CloudRouter } from "@rsion/cloud-router";
import { resolveProjectScope } from "@rsion/scope";
import {
  CLAUDE_L3_CAPABILITY,
  DualLayerAssetSchema,
  GeneWireSchema,
  computeErrorSignature
} from "@rsion/uhal";
import { TestSandbox, httpJson, makeMockCloudConfig } from "./helpers.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");

describe("E2E Spec Compliance: MIT/DAG/No-Native-or-Ollama (§14 AT-01), All 6 Scope Resolvers (§14 AT-06), Cloud Tiering & USD Breaker (§14 AT-08)", () => {
  const sandbox = new TestSandbox();

  afterEach(async () => {
    await sandbox.dispose();
  });

  it("Spec AT-01: MIT license, every package ESM+MIT, acyclic workspace DAG, zero better-sqlite3/Ollama deps", () => {
    const licenseText = fs.readFileSync(path.join(REPO_ROOT, "LICENSE"), "utf8");
    expect(licenseText).toContain("MIT License");

    const packagesDir = path.join(REPO_ROOT, "packages");
    const pkgDirs = fs
      .readdirSync(packagesDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => path.join(packagesDir, d.name));

    const graph = new Map<string, string[]>();
    const tsPackages: string[] = [];

    for (const dir of pkgDirs) {
      const manifestPath = path.join(dir, "package.json");
      if (!fs.existsSync(manifestPath)) continue; // sdk-py uses pyproject.toml
      const raw = fs.readFileSync(manifestPath, "utf8");
      const pkg = JSON.parse(raw) as {
        name: string;
        license?: string;
        type?: string;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
        peerDependencies?: Record<string, string>;
      };
      expect(pkg.license).toBe("MIT");
      expect(pkg.type).toBe("module");

      // Zero native C++ SQLite addons or local Ollama runtimes
      const allDepNames = [
        ...Object.keys(pkg.dependencies ?? {}),
        ...Object.keys(pkg.devDependencies ?? {}),
        ...Object.keys(pkg.peerDependencies ?? {})
      ];
      expect(allDepNames).not.toContain("better-sqlite3");
      expect(allDepNames).not.toContain("sqlite3");
      expect(allDepNames).not.toContain("ollama");

      tsPackages.push(pkg.name);
      const internalDeps = Object.entries(pkg.dependencies ?? {})
        .filter(([, ver]) => ver.startsWith("workspace:"))
        .map(([name]) => name);
      graph.set(pkg.name, internalDeps);
    }

    expect(tsPackages.length).toBeGreaterThanOrEqual(16);

    // Kahn's topological sort — 0 cycles guaranteed
    const inDegree = new Map<string, number>();
    const revEdges = new Map<string, string[]>();
    for (const node of graph.keys()) {
      inDegree.set(node, 0);
      revEdges.set(node, []);
    }
    for (const [node, deps] of graph.entries()) {
      inDegree.set(node, deps.length);
      for (const dep of deps) {
        const list = revEdges.get(dep) ?? [];
        list.push(node);
        revEdges.set(dep, list);
      }
    }
    const queue = [...inDegree.entries()].filter(([, d]) => d === 0).map(([n]) => n);
    let visited = 0;
    while (queue.length > 0) {
      const cur = queue.shift()!;
      visited++;
      for (const dependent of revEdges.get(cur) ?? []) {
        const nextDeg = (inDegree.get(dependent) ?? 1) - 1;
        inDegree.set(dependent, nextDeg);
        if (nextDeg === 0) queue.push(dependent);
      }
    }
    expect(visited).toBe(graph.size);
  });

  it("Spec AT-06: All 6 Domain-Agnostic ProjectScope resolvers incl. monorepo subScope & real git worktree commondir", () => {
    // 1. Explicit tag
    const explicit = resolveProjectScope({ explicitProjectId: "my-custom-app" }, { collectDriftAnchors: false });
    expect(explicit.resolverType).toBe("explicit_tag");
    expect(explicit.projectId).toBe("custom:my-custom-app");

    // 2. Real git repo + origin remote + monorepo subpackage + real git worktree (.git file + commondir)!
    const repoDir = sandbox.makeTempDir("rsion-scope-repo-");
    const wtParent = sandbox.makeTempDir("rsion-scope-wt-");
    const wtDir = path.join(wtParent, "feature-branch");

    execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "RSION Test"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["remote", "add", "origin", "https://user:secretpass@github.com/AcmeOrg/WidgetRepo.git"], {
      cwd: repoDir,
      stdio: "ignore"
    });
    fs.writeFileSync(path.join(repoDir, "package.json"), JSON.stringify({ name: "root" }), "utf8");
    const subPkgDir = path.join(repoDir, "packages", "web");
    fs.mkdirSync(subPkgDir, { recursive: true });
    fs.writeFileSync(path.join(subPkgDir, "package.json"), JSON.stringify({ name: "@acme/web" }), "utf8");
    execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["worktree", "add", "-b", "feat/worktree-test", wtDir], {
      cwd: repoDir,
      stdio: "ignore"
    });

    const repoScope = resolveProjectScope({ cwd: subPkgDir }, { collectDriftAnchors: false });
    expect(repoScope.resolverType).toBe("git_repo");
    expect(repoScope.projectId).toBe("git:github.com/acmeorg/widgetrepo");
    expect(repoScope.subScope).toBe("packages/web");

    const wtSubDir = path.join(wtDir, "packages", "web");
    const wtScope = resolveProjectScope({ cwd: wtSubDir }, { collectDriftAnchors: false });
    expect(wtScope.resolverType).toBe("git_repo");
    // Worktree resolves identical projectId via <gitDir>/commondir!
    expect(wtScope.projectId).toBe(repoScope.projectId);
    expect(wtScope.subScope).toBe("packages/web");

    // 3. Web origin + tenant
    const webScope = resolveProjectScope(
      { url: "https://app.linear.app/acme/issue/ENG-42" },
      { collectDriftAnchors: false }
    );
    expect(webScope.resolverType).toBe("web_origin");
    expect(webScope.projectId).toBe("web:app.linear.app/acme");

    // 4. DB DSN / schema (password stripped)
    const dbScope = resolveProjectScope(
      { dbDsnOrMeta: { dialect: "postgres", host: "db.acme.internal", database: "billing", schema: "ledger" } },
      { collectDriftAnchors: false }
    );
    expect(dbScope.resolverType).toBe("db_schema");
    expect(dbScope.projectId).toMatch(/^db:[0-9a-f]{16}$/);
    expect(dbScope.subScope).toBe("ledger");

    // 5. Plain workspace dir (outside git)
    const plainDir = sandbox.makeTempDir("rsion-scope-plain-");
    const dirScope = resolveProjectScope({ cwd: plainDir }, { collectDriftAnchors: false });
    expect(dirScope.resolverType).toBe("workspace_dir");
    expect(dirScope.projectId).toMatch(/^dir:[0-9a-f]{16}$/);

    // 6. Session intent cluster fallback
    const clusterScope = resolveProjectScope(
      { intentText: "Optimize postgres billing query latency" },
      { collectDriftAnchors: false }
    );
    expect(clusterScope.resolverType).toBe("session_cluster");
    expect(clusterScope.projectId).toMatch(/^cluster:[0-9a-f]{16}$/);
  }, 30_000);

  it("Spec AT-08: Clean 1-turn Q&A costs $0 (0 cloud calls) + race-free USD reservation circuit breaker + Fast Path immunity continues when budget exhausted", async () => {
    // 1. Clean 1-turn Q&A through real rsiond incurs ZERO cloud calls ($0.00)
    const tinyCapCfg = makeMockCloudConfig({
      budget: {
        dailyUsdCap: 0.005,
        monthlyUsdCap: 0.05,
        maxProjectMutationsPer24h: 10,
        maxActiveAssetsPerNiche: 8
      }
    });
    const { daemon } = await sandbox.startDaemon({
      config: tinyCapCfg,
      mockOptions: { simulatedCostUsd: 0.004 }
    });
    const tok = daemon.tokens.authToken;
    const projectId = "custom:at08-budget";

    await httpJson({
      url: `${daemon.baseUrl}/v1/events/ingest`,
      token: tok,
      body: {
        sessionId: "at08-clean-qa",
        projectId,
        hostId: "claude-code",
        events: [
          {
            type: "UserIntentOrSteering",
            sessionId: "at08-clean-qa",
            turnId: "t1",
            timestamp: Date.now(),
            textRedacted: "What does pnpm build do?",
            steeringSignal: "neutral"
          }
        ]
      }
    });
    const closeClean = await httpJson<{ queued: boolean; reflectionState: string; frictionScore: number }>({
      url: `${daemon.baseUrl}/v1/episodes/close`,
      token: tok,
      body: { sessionId: "at08-clean-qa" }
    });
    expect(closeClean.status).toBe(200);
    expect(closeClean.data.frictionScore).toBe(0);
    expect(closeClean.data.queued).toBe(false);
    expect(closeClean.data.reflectionState).toBe("skipped_low_friction");

    const statsAfterClean = daemon.store.getStats({ projectId });
    expect(statsAfterClean.dailySpendUsd).toBe(0);

    // 2. Race-free concurrent 2-call burst near dailyUsdCap cannot breach cap!
    const cfg = makeMockCloudConfig();
    const tightRouter = new CloudRouter({
      tier1: {
        ...cfg.reflection.tier1,
        maxInputTokens: 4000,
        maxOutputTokens: 1000,
        pricePer1MInputUsd: 20, // max reserved ~= $0.14 per call
        pricePer1MOutputUsd: 60
      },
      tier2: cfg.reflection.tier2,
      dailyUsdCap: 0.2,
      monthlyUsdCap: 5.0,
      mockOptions: { simulatedDelayMs: 25, simulatedCostUsd: 0.12 }
    });

    const [burst1, burst2] = await Promise.all([
      tightRouter.tryInvokeStructured({
        tier: "tier1",
        operation: "distill_gene",
        projectId,
        systemPrompt: "Distill",
        userPrompt: "Call 1",
        wireSchema: GeneWireSchema,
        schemaName: "gene_1"
      }),
      tightRouter.tryInvokeStructured({
        tier: "tier1",
        operation: "distill_gene",
        projectId,
        systemPrompt: "Distill",
        userPrompt: "Call 2",
        wireSchema: GeneWireSchema,
        schemaName: "gene_2"
      })
    ]);

    const successes = [burst1, burst2].filter((r) => r.ok);
    const budgetRejects = [burst1, burst2].filter((r) => !r.ok && r.reason === "budget_exceeded");
    expect(successes.length).toBe(1);
    expect(budgetRejects.length).toBe(1);

    const status = await tightRouter.getBudgetStatus();
    expect(status.todayUsd).toBeLessThanOrEqual(0.2);

    // 3. Exceeding daemon dailyUsdCap marks subsequent episodes `skipped_budget` while Fast Path STILL serves immunity!
    const now = Date.now();
    const errText = "ERR_BUDGET_IMMUNITY: Build cache missing";
    const errSig = computeErrorSignature(errText, "shell");
    daemon.store.upsertProject({ projectId, resolverType: "explicit_tag", driftAnchors: {} });
    daemon.store.upsertAsset(
      DualLayerAssetSchema.parse({
        assetId: "at08-immunity-gene",
        projectId,
        assetType: "strategy_gene",
        slug: "budget-open-still-rescues",
        nicheBucket: "shell:build",
        status: "proven",
        version: 1,
        policyKey: { projectId, authContext: "local_dev", sensitivityTier: "internal" },
        portableCore: {
          kind: "strategy_gene",
          title: "Still rescues when budget breaker open",
          summary: "Fast path never requires cloud budget to deliver rescue",
          triggerCategories: ["shell"],
          errorSignatures: [errSig],
          actionPolicy: {
            mode: "advise",
            rule: "Run build first",
            verifiedFix: "pnpm build before test"
          },
          verificationContract: { verifierIds: ["cli_code_git"], expectedSignal: "exit code 0" }
        },
        confidence: 0.95,
        createdAt: now,
        updatedAt: now
      }),
      { changeReason: "seed" }
    );
    daemon.engine.invalidateProject(projectId);

    // Exhaust daemon daily cap via cost_ledger entry
    daemon.store.recordCost({
      ledgerId: "cost-exhaust-cap",
      projectId,
      tier: "tier1",
      provider: "mock",
      model: "mock-t1",
      operation: "distill_gene",
      inputTokens: 1000,
      cachedInputTokens: 0,
      outputTokens: 500,
      costUsd: 0.01, // > 0.005 dailyUsdCap
      ts: now
    });

    // Queue a high-friction episode -> worker marks it skipped_budget without crashing!
    const { episode: cappedEp } = daemon.store.ensureImplicitSession({
      sessionId: "at08-capped-ep",
      projectId,
      hostId: "claude-code"
    });
    daemon.store.appendEvents(cappedEp.episodeId, projectId, [
      {
        type: "AgentAction",
        sessionId: "at08-capped-ep",
        turnId: "t1",
        actionId: "a1",
        timestamp: now,
        actionCategory: "shell",
        hostToolName: "Bash",
        canonicalAction: "shell.exec:vitest",
        paramsRedacted: { command: "vitest run" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: "at08-capped-ep",
        turnId: "t1",
        actionId: "a1",
        timestamp: now + 1,
        status: "error",
        exitCode: 1,
        errorSignature: "shell:capped_sig",
        outputSnippetRedacted: "Error: failed",
        rawTokenCount: 20
      },
      {
        type: "AgentAction",
        sessionId: "at08-capped-ep",
        turnId: "t2",
        actionId: "a2",
        timestamp: now + 2,
        actionCategory: "shell",
        hostToolName: "Bash",
        canonicalAction: "shell.exec:pnpm",
        paramsRedacted: { command: "pnpm build && vitest run" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: "at08-capped-ep",
        turnId: "t2",
        actionId: "a2",
        timestamp: now + 3,
        status: "ok",
        exitCode: 0,
        outputSnippetRedacted: "Tests 3 passed",
        rawTokenCount: 20
      }
    ]);
    daemon.store.enqueueReflectionJob({ episodeId: cappedEp.episodeId, projectId });
    await httpJson({ url: `${daemon.baseUrl}/v1/reflect/flush`, token: tok, body: { projectId } });

    const epRow = daemon.store.getEpisode(cappedEp.episodeId);
    expect(epRow?.reflectionState).toBe("skipped_budget");

    // Fast Path STILL serves immunity with zero degradation!
    await httpJson({
      url: `${daemon.baseUrl}/v1/fastpath/session-start`,
      token: tok,
      body: {
        sessionId: "at08-fast-immunity",
        scopeInput: { explicitProjectId: projectId },
        capability: CLAUDE_L3_CAPABILITY
      }
    });
    const postRes = await httpJson<{ rescue?: { verifiedFix: string } }>({
      url: `${daemon.baseUrl}/v1/fastpath/post-action`,
      token: tok,
      body: {
        sessionId: "at08-fast-immunity",
        turnId: "t1",
        actionId: "a1",
        actionCategory: "shell",
        hostToolName: "Bash",
        status: "error",
        exitCode: 1,
        outputText: errText
      }
    });
    expect(postRes.status).toBe(200);
    expect(postRes.data.rescue?.verifiedFix).toContain("pnpm build before test");
  }, 45_000);
});
