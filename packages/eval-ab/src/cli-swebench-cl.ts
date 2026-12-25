#!/usr/bin/env node
import path from "node:path";
import { runSweBenchClExperiment } from "./swebench-cl/cl-runner.js";
import type { SweBenchClDatasetKind } from "./swebench-cl/types.js";
import type { RunMode } from "./types.js";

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
  console.log(`Usage: rsion-eval-swebench-cl [options]
  --mode <dry-run|live>           Execution mode (default: dry-run)
  --dataset <curriculum|stream>   Official SWE-Bench-CL file (default: curriculum)
  --sequence <id>                 Sequence ID (default: pytest-dev_pytest_sequence)
  --host <pi|claude>              Agent CLI harness (default: pi)
  --pi-model <model>              Pi model (default: opencode-go/deepseek-v4.1-flash)
  --claude-model <model>          Claude model (default: opencode-go/claude-haiku-5-5)
  --magpie-url <url>              Magpie gateway URL (default: http://127.0.0.1:3425)
  --checkpoint-steps <k1,k2>      Stream steps to freeze snapshots (default: 6,12)
  --concurrency <1..3>            Concurrency for Control/Exam arms (default: 1 dry, 2 live)
  --timeout-ms <ms>               Per-issue agent timeout ms (default: 300000)
  --cache-dir <path>              Dataset & bare repo mirror cache directory
  --out-dir <path>                Output dir for checkpoints, results, and reports
  --html-out <path>               Standalone HTML report output path
  --resume                        Resume from existing <out-dir>/checkpoint.json
  --skip-retention                Skip M12 retention probe (T1..T3)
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
  const dsRaw = String(args["dataset"] ?? "curriculum").toLowerCase();
  const datasetKind: SweBenchClDatasetKind = dsRaw === "stream" ? "stream" : "curriculum";
  const hostRaw = String(args["host"] ?? "pi").toLowerCase();
  const host: "pi" | "claude" = hostRaw === "claude" ? "claude" : "pi";
  const checkpointSteps =
    typeof args["checkpoint-steps"] === "string"
      ? args["checkpoint-steps"]
          .split(",")
          .map((s) => Number(s.trim()))
          .filter((n) => Number.isFinite(n) && n > 0)
      : undefined;

  const report = await runSweBenchClExperiment({
    mode,
    datasetKind,
    sequenceId: typeof args["sequence"] === "string" ? args["sequence"] : undefined,
    host,
    piModel: typeof args["pi-model"] === "string" ? args["pi-model"] : undefined,
    claudeModel: typeof args["claude-model"] === "string" ? args["claude-model"] : undefined,
    magpieBaseUrl: typeof args["magpie-url"] === "string" ? args["magpie-url"] : undefined,
    checkpointSteps,
    concurrency: typeof args["concurrency"] === "string" ? Number(args["concurrency"]) : undefined,
    timeoutMs: typeof args["timeout-ms"] === "string" ? Number(args["timeout-ms"]) : undefined,
    cacheDir: typeof args["cache-dir"] === "string" ? path.resolve(args["cache-dir"]) : undefined,
    outDir: typeof args["out-dir"] === "string" ? path.resolve(args["out-dir"]) : undefined,
    htmlOutPath: typeof args["html-out"] === "string" ? path.resolve(args["html-out"]) : undefined,
    resume: Boolean(args["resume"]),
    skipRetention: Boolean(args["skip-retention"])
  });

  const om = report.summary.officialMetrics;
  console.log(
    JSON.stringify(
      {
        runId: report.runId,
        mode: report.config.mode,
        sequenceId: report.split.sequenceId,
        successRate: `${om.controlSuccessRate}% -> ${om.rsionSuccessRate}% (${om.successRateLiftPctPts >= 0 ? "+" : ""}${om.successRateLiftPctPts}pp)`,
        checkpoints: report.summary.checkpoints.map((c) => `${c.label}: ${c.heldOutResolved}/${c.heldOutTotal} (${c.heldOutPassRate}%)`),
        forwardTransferM12: om.forwardTransferM12,
        forgettingRate: om.forgettingRate,
        backwardTransfer: om.backwardTransfer,
        toolUseEfficiency: `${om.controlToolUseEfficiency} -> ${om.rsionToolUseEfficiency}`,
        clScore: `${om.controlClScore} -> ${om.rsionClScore}`,
        cloudSpendUsd: report.summary.costRoi.rsionCloudReflectionCostUsd,
        isolation: {
          diffsVsBeforeRun: report.isolation.diffsVsBeforeRun,
          strayRsiondCount: report.isolation.strayRsiondCount,
          secretLeakCount: report.isolation.secretLeakCount,
          dockerStrayContainersCount: report.isolation.dockerStrayContainersCount,
          zeroTestPatchLeakageVerified: report.isolation.zeroTestPatchLeakageVerified
        },
        outDir: report.config.outDir
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error("[eval-swebench-cl] Fatal error:", err);
  process.exit(1);
});
