#!/usr/bin/env node
import path from "node:path";
import { loadAndBuildMultiRepoMasterReport } from "./swebench-cl/multi-repo-report.js";

function parseArgs(argv: readonly string[]): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) continue;
    const eq = a.indexOf("=");
    if (eq > 0) {
      out[a.slice(2, eq)] = a.slice(eq + 1);
    } else {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        out[k] = next;
        i++;
      } else {
        out[k] = true;
      }
    }
  }
  return out;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const clPaths = String(args["cl-reports"] ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (clPaths.length === 0) {
    throw new Error("Missing --cl-reports <path1,path2,...>");
  }

  const abPath = typeof args["ab-report"] === "string" ? args["ab-report"] : undefined;
  const mdOutPath = path.resolve(String(args["md-out"] ?? "REPORT-production-ab-master.md"));
  const htmlOutPath = path.resolve(String(args["html-out"] ?? "rsion-production-ab-master-report.html"));
  const jsonOutPath = typeof args["json-out"] === "string" ? path.resolve(args["json-out"]) : undefined;

  const { report, paths } = await loadAndBuildMultiRepoMasterReport({
    clReportJsonPaths: clPaths,
    abReportJsonPath: abPath,
    mdOutPath,
    htmlOutPath,
    jsonOutPath
  });

  console.log(
    JSON.stringify(
      {
        repoCount: report.repoCount,
        totalOfficialIssues: report.totalOfficialIssues,
        totalLiveClEpisodes: report.totalLiveClEpisodes,
        heldOutTotal: report.heldOutTotal,
        pooledHeldOutToolsPct: report.pooledHeldOutM0vsFinal.toolCalls.pctChange,
        pooledHeldOutToolsWilcoxonP: report.pooledHeldOutM0vsFinal.toolCalls.wilcoxonPValue,
        pooledHeldOutCostPct: report.pooledHeldOutM0vsFinal.effectiveCostUsd.pctChange,
        pooledHeldOutCostWilcoxonP: report.pooledHeldOutM0vsFinal.effectiveCostUsd.wilcoxonPValue,
        pooledForgettingRate: report.pooledForgettingRate,
        paths
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error("[eval-master] Fatal error:", err);
  process.exit(1);
});
