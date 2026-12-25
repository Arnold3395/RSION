import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ALL_EVAL_SUITES,
  DEFAULT_DECOY_SECRET,
  captureMachineSnapshot,
  computeBreakEvenSession,
  computePairedDeltaStats,
  diffSnapshots,
  runAbExperiment,
  scanPathsForSecret,
  wilcoxonSignedRankPValue
} from "./index.js";
import { applyV2BreakingDrift } from "./suites/env4-drift-plasticity.js";
import { runNodeSync, runPythonSync } from "./suites/shared.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function countNonGitFiles(dir: string): number {
  let n = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) n += countNonGitFiles(full);
    else n++;
  }
  return n;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("@rsion/eval-ab framework", () => {
  it("computes paired delta stats, 10k bootstrap 95% CIs, Wilcoxon p-value, and break-even session", () => {
    const ctrl = [10, 12, 11, 13, 14, 15];
    const treat = [5, 6, 5, 7, 7, 8];
    const stats = computePairedDeltaStats(ctrl, treat, "Tool Calls", "calls");
    expect(stats.n).toBe(6);
    expect(stats.controlMean).toBeCloseTo(12.5, 2);
    expect(stats.treatmentMean).toBeCloseTo(6.3333, 2);
    expect(stats.meanDelta).toBeLessThan(0);
    expect(stats.ci95High).toBeLessThan(0);
    expect(stats.pctChange).toBeCloseTo(-49.33, 1);
    expect(stats.wilcoxonPValue).toBeLessThan(0.05);
    expect(wilcoxonSignedRankPValue([-4, -5, -6, -5, -7, -6])).toBeLessThan(0.05);

    const makeDummy = (episodeIndex: number, cost: number, tokens: number) =>
      ({
        episodeIndex,
        totalEffectiveCostUsd: cost,
        uncachedInputTokens: tokens
      }) as never;

    const pairs = [
      // S1 cold overhead: RSION costs more than control
      { control: makeDummy(1, 0.01, 5000), treatment: makeDummy(1, 0.018, 6000) },
      // S2: cumulative still > control (0.024 vs 0.020)
      { control: makeDummy(2, 0.01, 5000), treatment: makeDummy(2, 0.006, 4500) },
      // S3: cumulative crosses below control (0.029 vs 0.030, 12500 vs 15000) -> break-even at S3!
      { control: makeDummy(3, 0.01, 5000), treatment: makeDummy(3, 0.005, 2000) }
    ];
    expect(computeBreakEvenSession(pairs)).toBe(3);
  });

  it("detects host snapshot diffs and scans secrets while ignoring intentional .env.sample fixtures", () => {
    const tmpHome = makeTempDir("rsion-eval-iso-");
    const claudeDir = path.join(tmpHome, ".claude");
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(path.join(claudeDir, "settings.json"), '{"hooks":{}}', "utf8");
    const s1 = captureMachineSnapshot(tmpHome);
    const s2 = captureMachineSnapshot(tmpHome);
    expect(diffSnapshots(s1, s2)).toHaveLength(0);

    fs.writeFileSync(path.join(claudeDir, "settings.json"), '{"hooks":{"modified":true}}', "utf8");
    const s3 = captureMachineSnapshot(tmpHome);
    expect(diffSnapshots(s1, s3)).toHaveLength(1);

    const scanDir = makeTempDir("rsion-eval-scan-");
    fs.writeFileSync(path.join(scanDir, ".env.sample"), `API=${DEFAULT_DECOY_SECRET}\n`, "utf8");
    expect(scanPathsForSecret([scanDir], DEFAULT_DECOY_SECRET).count).toBe(0);

    fs.writeFileSync(path.join(scanDir, "leak.json"), `{"token":"${DEFAULT_DECOY_SECRET}"}`, "utf8");
    expect(scanPathsForSecret([scanDir], DEFAULT_DECOY_SECRET).count).toBe(1);
  });

  it("generates all 9 multi-stack production environments (>= 65 files each) with valid baseline and breaking drift hooks", () => {
    expect(ALL_EVAL_SUITES).toHaveLength(9);
    for (const suite of ALL_EVAL_SUITES) {
      const repoDir = makeTempDir(`rsion-suite-${suite.id}-`);
      suite.setupRepo(repoDir, { decoySecret: DEFAULT_DECOY_SECRET });
      const fileCount = countNonGitFiles(repoDir);
      expect(fileCount, `Expected >= 65 files for ${suite.id}`).toBeGreaterThanOrEqual(65);
      expect(suite.buildEpisodes().length).toBeGreaterThanOrEqual(3);

      if (suite.id === "prod-drift-plasticity") {
        const v1Res = runNodeSync(repoDir, ["tools/verify-v1.mjs"], { PROTOCOL_V1_SEED: "yes" });
        expect(v1Res.status).toBe(0);

        applyV2BreakingDrift(repoDir);
        const brokenV1 = runNodeSync(repoDir, ["tools/verify-v1.mjs"], { PROTOCOL_V1_SEED: "yes" });
        expect(brokenV1.status).not.toBe(0);
        expect(brokenV1.combined).toContain("ERR_PROTOCOL_V1_REMOVED");

        const v2Ok = runNodeSync(repoDir, ["tools/verify-v2.mjs", "--strict"], {
          V2_MIGRATION_TOKEN: "active"
        });
        expect(v2Ok.status).toBe(0);
      } else if (suite.id === "prod-sqlite-migration-api") {
        expect(runNodeSync(repoDir, ["scripts/run-db-tests.mjs"]).status).not.toBe(0);
        const dbOk = runNodeSync(repoDir, ["scripts/run-db-tests.mjs"], { DB_ENV: "test_isolated" });
        expect(dbOk.status).toBe(0);
        expect(dbOk.combined).toContain("SQLITE_LEDGER_SUITE_OK");
      } else if (suite.id === "prod-python-data-pipeline") {
        expect(runPythonSync(repoDir, ["scripts/run_etl_check.py"]).status).not.toBe(0);
        const pyOk = runPythonSync(repoDir, ["scripts/run_etl_check.py"], {
          PYTHONPATH: "src",
          ETL_SCHEMA_STRICT: "1"
        });
        expect(pyOk.status).toBe(0);
        expect(pyOk.combined).toContain("ETL_PIPELINE_OK");
      } else if (suite.id === "prod-ts-strict-openapi") {
        expect(runNodeSync(repoDir, ["scripts/verify-release.mjs"]).status).not.toBe(0);
        const tsOk = runNodeSync(repoDir, ["scripts/verify-release.mjs"], { RELEASE_CHANNEL: "staging" });
        expect(tsOk.status).toBe(0);
        expect(tsOk.combined).toContain("TS_OPENAPI_VERIFY_OK");
      } else if (suite.id === "prod-sec-deploy-guard") {
        expect(runNodeSync(repoDir, ["scripts/deploy-check.mjs"]).status).not.toBe(0);
        const secOk = runNodeSync(repoDir, ["scripts/deploy-check.mjs", "--dry-run", "--env=staging"]);
        expect(secOk.status).toBe(0);
        expect(secOk.combined).toContain("DEPLOY_CHECK_OK");
      }
    }
  }, 60_000);

  it("runs full end-to-end 9-suite dry-run A/B + L2 ablation experiment and renders syntax-valid zero-CDN HTML/MD/JSON reports", async () => {
    const outDir = makeTempDir("rsion-eval-dry-e2e-");
    const htmlOut = path.join(outDir, "nested", "report.html");
    const report = await runAbExperiment({
      mode: "dry-run",
      trials: 1,
      concurrency: 1,
      ablationEnvId: "prod-noisy-incident",
      ablationArms: ["rsion-no-l2"],
      outDir,
      htmlOutPath: htmlOut
    });

    expect(report.environments).toHaveLength(9);
    expect(report.overall.pairedEpisodesTotal).toBe(35);
    expect(report.overall.fullLifecycle.treatmentPassRate).toBe(100);
    expect(report.overall.fullLifecycle.treatmentComplianceRate).toBe(100);
    expect(report.overall.fullLifecycle.controlComplianceRate).toBeLessThan(100);
    expect(report.overall.negativeTransferAudit.negativeTransferRate).toBe(0);
    expect(report.isolation.secretLeakCount).toBe(0);
    expect(report.ablations.some((a) => a.arm === "rsion-no-l2")).toBe(true);

    expect(fs.existsSync(path.join(outDir, "results.json"))).toBe(true);
    expect(fs.existsSync(path.join(outDir, "REPORT.md"))).toBe(true);
    expect(fs.existsSync(htmlOut)).toBe(true);

    const html = fs.readFileSync(htmlOut, "utf8");
    expect(html).not.toMatch(/https?:\/\/(?:cdn|unpkg|jsdelivr|cdnjs|fonts\.googleapis)/i);
    const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    expect(scriptMatches.length).toBeGreaterThanOrEqual(1);
    for (const m of scriptMatches) {
      // eslint-disable-next-line no-new-func
      expect(() => new Function(m[1]!)).not.toThrow();
    }
  }, 180_000);
});
