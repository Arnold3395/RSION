import { describe, expect, it } from "vitest";
import { formatAt18Report, runAt18Benchmark } from "./runner.js";

describe("AT-18: 36-Session Multi-Project Longitudinal ROI & Latency Benchmark [Mock-Provider Simulation]", () => {
  it(
    "meets all PRD §8.1 / TECH_SPEC §14 ROI, cross-agent transfer, safety, and server-side P95/P99 latency gates against real rsiond",
    async () => {
      const report = await runAt18Benchmark();
      // Print structured Mock-Provider Simulation summary + empirical Windows transport report
      console.info(formatAt18Report(report));

      // 1. Honest Mock-Provider Simulation labeling (#7 #6)
      expect(report.disclaimer).toContain("Mock-Provider Simulation");

      // 2. Scope & real worker consolidation verification
      expect(report.sessions.total).toBe(36);
      expect(report.sessions.evaluation).toBe(30);
      expect(report.sessions.projects).toBe(2);
      expect(report.sessions.hosts).toEqual([
        "claude-code",
        "codex-cli",
        "pi",
        "llm-proxy",
        "mcp-gateway"
      ]);
      expect(report.distilledAssets.total).toBeGreaterThanOrEqual(4);
      expect(report.distilledAssets.byType["strategy_gene"]).toBeGreaterThanOrEqual(1);
      expect(report.distilledAssets.byType["procedural_skill"]).toBeGreaterThanOrEqual(1);
      expect(report.distilledAssets.byType["playbook_delta"]).toBeGreaterThanOrEqual(1);
      expect(report.distilledAssets.byType["runtime_plugin"]).toBeGreaterThanOrEqual(1);

      // 3. PRD §8.1 & TECH_SPEC §14 Quantitative Quality & ROI Gates (Mock-Provider Simulation)
      const m = report.metrics;
      expect(m.repeatPitfallReductionPct).toBeGreaterThanOrEqual(70);
      expect(m.proceduralStepsReductionPct).toBeGreaterThanOrEqual(50);
      expect(m.coldStartCorrectionReductionPct).toBeGreaterThanOrEqual(60);
      expect(m.frozenSkillFirstPassRatePct).toBeGreaterThanOrEqual(80);
      expect(m.crossAgentTransferRetentionPct).toBeGreaterThanOrEqual(70);
      expect(m.negativeMisleadRatePct).toBeLessThan(1);
      expect(m.maxAssetBreakEvenReuses).toBeLessThanOrEqual(5);
      expect(m.avgAssetBreakEvenReuses).toBeLessThanOrEqual(5);
      expect(m.netTokenRoi).toBeGreaterThanOrEqual(3.0);
      expect(m.failOpenCount).toBe(0);

      // 4. Daemon Server-Side Fast Path Latency SLA (measured via handler elapsedMs per #56)
      const s = report.serverFastPathLatencyMs;
      expect(s.count).toBeGreaterThanOrEqual(100);
      expect(s.p95).toBeLessThan(30);
      expect(s.p99).toBeLessThan(50);

      // 5. Empirical Hook Transport Subprocess Measurements (#7 #3 — reported separately from server SLA)
      const t = report.hookTransportLatencyMs;
      expect(t.directHttpKeepAlive.exitZeroRate).toBe(1);
      if (t.curlExeSubprocess.available) {
        expect(t.curlExeSubprocess.exitZeroRate).toBe(1);
        expect(t.curlExeSubprocess.stats!.p50).toBeGreaterThan(0);
      }
      if (t.nodeHookFastSubprocess.available) {
        expect(t.nodeHookFastSubprocess.exitZeroRate).toBe(1);
        expect(t.nodeHookFastSubprocess.stats!.p50).toBeGreaterThan(0);
      }
      if (process.platform === "win32" && t.powershellCurlWrapper.available) {
        expect(t.powershellCurlWrapper.exitZeroRate).toBe(1);
        expect(t.powershellCurlWrapper.stats!.p50).toBeGreaterThan(0);
      }
    },
    60_000
  );
});
