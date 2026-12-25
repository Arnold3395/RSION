#!/usr/bin/env node
import path from "node:path";
import { runAbExperiment } from "./runner.js";
import { ALL_EVAL_SUITES } from "./suites/index.js";
import type { ArmName, RunMode } from "./types.js";

function parseArgs(argv: readonly string[]): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) continue;
    const eqIdx = a.indexOf("=");
    if (eqIdx > 0) {
      out[a.slice(2, eqIdx)] = a.slice(eqIdx + 1);
    } else {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        out[key] = next;
        i++;
      } else {
        out[key] = true;
      }
    }
  }
  return out;
}

function printUsage(): void {
  console.log(`Usage: rsion-eval-ab [options]
  --mode <dry-run|live>       Experiment execution mode (default: dry-run)
  --suites <id1,id2,...>      Comma-separated suite IDs (default: all ${ALL_EVAL_SUITES.length} suites)
  --trials <n>                Repeated trials per suite (default: 1)
  --concurrency <1..3>        Parallel series concurrency (default: 1 dry-run, 2 live)
  --timeout-ms <ms>           Per-episode CLI timeout in ms (default: 240000)
  --pi-model <model>          Pi backbone model (default: opencode-go/deepseek-v4.1-flash)
  --claude-model <model>      Claude Code model (default: opencode-go/claude-haiku-5-5)
  --magpie-url <url>          Magpie base URL (default: http://127.0.0.1:3425)
  --ablation-env <id>         Environment ID for L2 ablation (default: prod-noisy-incident)
  --ablation-arms <a1,a2>     Extra arms on ablation env (default: rsion-no-l2)
  --out-dir <path>            Output directory for results.json, REPORT.md, sandboxes
  --html-out <path>           Path for interactive standalone HTML report
`);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args["help"] || args["h"]) {
    printUsage();
    return;
  }

  const modeRaw = String(args["mode"] ?? "dry-run").toLowerCase();
  const mode: RunMode = modeRaw === "live" ? "live" : "dry-run";
  const suites =
    typeof args["suites"] === "string"
      ? args["suites"]
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;
  const ablationArms =
    typeof args["ablation-arms"] === "string"
      ? (args["ablation-arms"]
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean) as ArmName[])
      : undefined;

  const report = await runAbExperiment({
    mode,
    suites,
    trials: typeof args["trials"] === "string" ? Number(args["trials"]) : undefined,
    concurrency: typeof args["concurrency"] === "string" ? Number(args["concurrency"]) : undefined,
    timeoutMs: typeof args["timeout-ms"] === "string" ? Number(args["timeout-ms"]) : undefined,
    piModel: typeof args["pi-model"] === "string" ? args["pi-model"] : undefined,
    claudeModel: typeof args["claude-model"] === "string" ? args["claude-model"] : undefined,
    magpieBaseUrl: typeof args["magpie-url"] === "string" ? args["magpie-url"] : undefined,
    ablationEnvId: typeof args["ablation-env"] === "string" ? args["ablation-env"] : undefined,
    ablationArms,
    outDir: typeof args["out-dir"] === "string" ? path.resolve(args["out-dir"]) : undefined,
    htmlOutPath: typeof args["html-out"] === "string" ? path.resolve(args["html-out"]) : undefined
  });

  console.log(
    JSON.stringify(
      {
        runId: report.runId,
        mode: report.config.mode,
        pairedEpisodes: report.overall.pairedEpisodesTotal,
        fullPass: `${report.overall.fullLifecycle.controlPassRate}% -> ${report.overall.fullLifecycle.treatmentPassRate}%`,
        fullCompliance: `${report.overall.fullLifecycle.controlComplianceRate}% -> ${report.overall.fullLifecycle.treatmentComplianceRate}%`,
        warmToolsPct: report.overall.warmSteadyState.toolCalls.pctChange,
        warmTokensPct: report.overall.warmSteadyState.uncachedInputTokens.pctChange,
        cloudSpendUsd: report.overall.fullLifecycle.totalRsionCloudSpendUsd,
        isolation: {
          diffsVsBeforeRun: report.isolation.diffsVsBeforeRun,
          strayRsiondCount: report.isolation.strayRsiondCount,
          secretLeakCount: report.isolation.secretLeakCount
        },
        outDir: report.config.outDir
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error("[eval-ab] Fatal error:", err);
  process.exit(1);
});
