import fs from "node:fs";
import path from "node:path";
import type {
  SweBenchClCheckpointSummary,
  SweBenchClLearningCurveBucket,
  SweBenchClReport,
  SweBenchClSnapshotAssetSummary
} from "./types.js";

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escapeMd(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function safeJsonForScriptTag(obj: unknown): string {
  return JSON.stringify(obj).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
}

function fmtPct(v: number | null, digits = 1): string {
  if (v === null || !Number.isFinite(v)) return "N/A";
  const sign = v > 0 ? "+" : "";
  return `${sign}${v.toFixed(digits)}%`;
}

function fmtSigned(v: number, digits = 2): string {
  const sign = v > 0 ? "+" : "";
  return `${sign}${v.toFixed(digits)}`;
}

function fmtUsd(v: number): string {
  return `$${v.toFixed(4)}`;
}

function buildCheckpointBarSvg(checkpoints: readonly SweBenchClCheckpointSummary[]): string {
  const width = 920;
  const height = 270;
  const padL = 56;
  const padR = 24;
  const padT = 34;
  const padB = 56;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const n = Math.max(1, checkpoints.length);
  const groupW = plotW / n;

  const bars: string[] = [];
  for (let i = 0; i < checkpoints.length; i++) {
    const c = checkpoints[i]!;
    const cx = padL + i * groupW + groupW * 0.5;
    const hAll = (c.heldOutPassRate / 100) * plotH;
    const hEarly = (c.earlyPrereqPassRate / 100) * plotH;
    const hLate = (c.latePrereqPassRate / 100) * plotH;

    bars.push(
      `<rect x="${(cx - 42).toFixed(1)}" y="${(padT + plotH - hAll).toFixed(1)}" width="24" height="${hAll.toFixed(1)}" rx="3" fill="#10b981"/>`,
      `<text x="${(cx - 30).toFixed(1)}" y="${(padT + plotH - hAll - 6).toFixed(1)}" text-anchor="middle" fill="#34d399" font-size="11" font-weight="600">${c.heldOutPassRate.toFixed(0)}%</text>`,
      `<rect x="${(cx - 12).toFixed(1)}" y="${(padT + plotH - hEarly).toFixed(1)}" width="24" height="${hEarly.toFixed(1)}" rx="3" fill="#38bdf8"/>`,
      `<text x="${cx.toFixed(1)}" y="${(padT + plotH - hEarly - 6).toFixed(1)}" text-anchor="middle" fill="#7dd3fc" font-size="11">${c.earlyPrereqPassRate.toFixed(0)}%</text>`,
      `<rect x="${(cx + 18).toFixed(1)}" y="${(padT + plotH - hLate).toFixed(1)}" width="24" height="${hLate.toFixed(1)}" rx="3" fill="#a78bfa"/>`,
      `<text x="${(cx + 30).toFixed(1)}" y="${(padT + plotH - hLate - 6).toFixed(1)}" text-anchor="middle" fill="#c4b5fd" font-size="11">${c.latePrereqPassRate.toFixed(0)}%</text>`,
      `<text x="${cx.toFixed(1)}" y="${height - 28}" text-anchor="middle" fill="#e2e8f0" font-size="12" font-weight="600">${escapeHtml(c.label)}</text>`,
      `<text x="${cx.toFixed(1)}" y="${height - 12}" text-anchor="middle" fill="#94a3b8" font-size="10">资产=${c.assetsTotal} · ${c.heldOutResolved}/${c.heldOutTotal} · 效率=${(c.toolUseEfficiency * 100).toFixed(1)}%</text>`
    );
  }

  const midTrained =
    checkpoints.length >= 3 ? (checkpoints[1]?.trainedTasks ?? 6) : (checkpoints[0]?.trainedTasks ?? 6);
  const finalTrained = checkpoints[checkpoints.length - 1]?.trainedTasks ?? 12;

  return `<svg viewBox="0 0 ${width} ${height}" class="chart-svg" role="img" aria-label="冻结检查点 Held-Out 考试通过率演化">
    <line x1="${padL}" y1="${padT + plotH}" x2="${width - padR}" y2="${padT + plotH}" stroke="#334155" stroke-width="1"/>
    <line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}" stroke="#334155" stroke-width="1"/>
    <text x="12" y="${padT + 8}" fill="#94a3b8" font-size="10">100%</text>
    <text x="18" y="${padT + plotH * 0.5}" fill="#94a3b8" font-size="10">50%</text>
    <text x="24" y="${padT + plotH}" fill="#94a3b8" font-size="10">0%</text>
    <rect x="${padL}" y="6" width="12" height="10" rx="2" fill="#10b981"/><text x="${padL + 16}" y="15" fill="#34d399" font-size="11">全部 Held-Out 题目 (${checkpoints[0]?.heldOutTotal ?? 7})</text>
    <rect x="${padL + 165}" y="6" width="12" height="10" rx="2" fill="#38bdf8"/><text x="${padL + 181}" y="15" fill="#7dd3fc" font-size="11">前置题在 M${midTrained} 前已学 (Early)</text>
    <rect x="${padL + 365}" y="6" width="12" height="10" rx="2" fill="#a78bfa"/><text x="${padL + 381}" y="15" fill="#c4b5fd" font-size="11">前置题在 M${midTrained}-M${finalTrained} 学习 (Late)</text>
    ${bars.join("\n    ")}
  </svg>`;
}

function buildLearningCurveSvg(buckets: readonly SweBenchClLearningCurveBucket[]): string {
  if (buckets.length === 0) return `<p class="muted">暂无学习曲线数据</p>`;
  const width = 920;
  const height = 240;
  const padL = 56;
  const padR = 36;
  const padT = 30;
  const padB = 46;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const xAt = (i: number) =>
    buckets.length === 1 ? padL + plotW / 2 : padL + (i / (buckets.length - 1)) * plotW;
  const yAt = (pct: number) => padT + plotH - (Math.max(0, Math.min(100, pct)) / 100) * plotH;

  const ctrlPath = buckets
    .map((b, i) => `${i === 0 ? "M" : "L"} ${xAt(i).toFixed(1)} ${yAt(b.controlPassRate).toFixed(1)}`)
    .join(" ");
  const rsionPath = buckets
    .map((b, i) => `${i === 0 ? "M" : "L"} ${xAt(i).toFixed(1)} ${yAt(b.rsionPassRate).toFixed(1)}`)
    .join(" ");

  const elems: string[] = [];
  buckets.forEach((b, i) => {
    const x = xAt(i);
    const yc = yAt(b.controlPassRate);
    const yr = yAt(b.rsionPassRate);
    elems.push(
      `<circle cx="${x.toFixed(1)}" cy="${yc.toFixed(1)}" r="5" fill="#f97316"/>`,
      `<text x="${x.toFixed(1)}" y="${(yc + 16).toFixed(1)}" text-anchor="middle" fill="#fdba74" font-size="11">Ctrl ${b.controlPassRate.toFixed(1)}% (${b.controlAvgTools.toFixed(1)}t)</text>`,
      `<circle cx="${x.toFixed(1)}" cy="${yr.toFixed(1)}" r="5.5" fill="#10b981"/>`,
      `<text x="${x.toFixed(1)}" y="${(yr - 10).toFixed(1)}" text-anchor="middle" fill="#6ee7b7" font-size="11" font-weight="600">RSION ${b.rsionPassRate.toFixed(1)}% (${b.rsionAvgTools.toFixed(1)}t)</text>`,
      `<text x="${x.toFixed(1)}" y="${height - 14}" text-anchor="middle" fill="#e2e8f0" font-size="11">${escapeHtml(b.label)}</text>`
    );
  });

  return `<svg viewBox="0 0 ${width} ${height}" class="chart-svg" role="img" aria-label="阶段演进学习曲线">
    <line x1="${padL}" y1="${padT + plotH}" x2="${width - padR}" y2="${padT + plotH}" stroke="#334155" stroke-width="1"/>
    <line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}" stroke="#334155" stroke-width="1"/>
    <text x="12" y="${padT + 8}" fill="#94a3b8" font-size="10">100%</text>
    <text x="18" y="${padT + plotH * 0.5}" fill="#94a3b8" font-size="10">50%</text>
    <text x="24" y="${padT + plotH}" fill="#94a3b8" font-size="10">0%</text>
    <path d="${ctrlPath}" fill="none" stroke="#f97316" stroke-width="2.5" stroke-dasharray="6 4"/>
    <path d="${rsionPath}" fill="none" stroke="#10b981" stroke-width="3"/>
    <rect x="${padL}" y="6" width="16" height="3" fill="#f97316"/><text x="${padL + 20}" y="12" fill="#fdba74" font-size="11">Control（每次冷启动无记忆）</text>
    <rect x="${padL + 210}" y="6" width="16" height="3" fill="#10b981"/><text x="${padL + 230}" y="12" fill="#6ee7b7" font-size="11">RSION（跨任务持续积累项目知识）</text>
    ${elems.join("\n    ")}
  </svg>`;
}

function renderAssetListMd(label: string, assets: readonly SweBenchClSnapshotAssetSummary[]): string[] {
  const lines = [`### ${label} (${assets.length} 个资产)`, ""];
  if (assets.length === 0) {
    lines.push("_未入库资产_", "");
    return lines;
  }
  lines.push(
    "| Slug | 类型/Section | 状态 | Ver | 置信度 | Hits (Ok/Fail) | 内容摘要 |",
    "| --- | --- | --- | --- | --- | --- | --- |"
  );
  for (const a of assets) {
    lines.push(
      `| \`${escapeMd(a.slug)}\` | ${escapeMd(a.sectionOrKind)} | **${a.status}** | v${a.version} | ${a.confidence.toFixed(2)} | ${a.hitCount} (${a.successCount}/${a.failCount}) | ${escapeMd(a.statement)} |`
    );
  }
  lines.push("");
  return lines;
}

export function renderSweBenchClMarkdown(report: SweBenchClReport): string {
  const s = report.summary;
  const om = s.officialMetrics;
  const iso = report.isolation;
  const m0 = s.checkpoints[0];
  const mMid = s.checkpoints.length >= 3 ? s.checkpoints[1] : undefined;
  const mLast = s.checkpoints[s.checkpoints.length - 1];
  const midLabel = `M${mMid?.trainedTasks ?? Math.ceil(s.streamTasks / 2)}`;
  const lastLabel = `M${mLast?.trainedTasks ?? s.streamTasks}`;

  const lines: string[] = [
    "# RSION × 官方 SWE-Bench-CL 持续学习（Continual Learning）评测报告",
    "",
    `- **Run ID**: \`${report.runId}\` | **Mode**: \`${report.config.mode}\` | **Host**: \`${report.config.host}\``,
    `- **Benchmark**: \`${s.sequenceId}\` (\`${s.repo}\`, ${s.totalSequenceTasks} 个官方 SWE-bench Verified GitHub Issue: 经验流 ${s.streamTasks} 题 + 冻结考场 Held-Out ${s.heldOutTasks} 题 + 遗忘探针 ${s.retentionProbeTasks} 题)`,
    `- **Models**: Agent=\`${report.config.host === "claude" ? report.config.claudeModel : report.config.piModel}\`, RSION Tier1=\`${report.config.rsionTier1Model}\`, Tier2=\`${report.config.rsionTier2Model}\``,
    `- **宿主机零污染 & 防泄题审计**: \`diffsVsBeforeRun=${iso.diffsVsBeforeRun}\`, \`strayRsiond=${iso.strayRsiondCount}\`, \`secretLeaks=${iso.secretLeakCount}\`, \`dockerStrayContainers=${iso.dockerStrayContainersCount}\`, \`zeroTestPatchLeakage=${iso.zeroTestPatchLeakageVerified}\``,
    "",
    "## 1. 核心结论：RSION 究竟有没有让 Agent 越来越聪明？",
    "",
    "| 指标 (Official SWE-Bench-CL) | Control (M0 无记忆基线) | RSION | 变化 / 解释 |",
    "| --- | --- | --- | --- |",
    `| **全序列官方解决率 (Success Rate, ${s.totalSequenceTasks}题)** | ${om.controlSuccessRate}% | **${om.rsionSuccessRate}%** | ${fmtSigned(om.successRateLiftPctPts, 1)} pp |`,
    `| **冻结考场解决率 (${m0?.label ?? "M0"} -> ${mLast?.label ?? lastLabel}, ${s.heldOutTasks}题)** | ${m0?.heldOutResolved ?? 0}/${m0?.heldOutTotal ?? 0} (${m0?.heldOutPassRate ?? 0}%) | **${mLast?.heldOutResolved ?? 0}/${mLast?.heldOutTotal ?? 0} (${mLast?.heldOutPassRate ?? 0}%)** | Forward Transfer (${lastLabel}) = **${fmtSigned(om.forwardTransferM12 * 100, 1)} pp** |`,
    `| **早期前置依赖子集 (Early Prereq @ ${midLabel} / ${lastLabel})** | ${m0?.earlyPrereqPassRate ?? 0}% | **${mLast?.earlyPrereqPassRate ?? 0}%** | ${midLabel} FT=${fmtSigned(om.earlyPrereqForwardTransferM6 * 100, 1)}pp, ${lastLabel} FT=${fmtSigned(om.earlyPrereqForwardTransferM12 * 100, 1)}pp |`,
    `| **晚期前置依赖子集 (Late Prereq @ ${midLabel} / ${lastLabel})** | ${m0?.latePrereqPassRate ?? 0}% | **${mLast?.latePrereqPassRate ?? 0}%** | ${midLabel} FT=${fmtSigned(om.latePrereqForwardTransferM6 * 100, 1)}pp, ${lastLabel} FT=${fmtSigned(om.latePrereqForwardTransferM12 * 100, 1)}pp |`,
    `| **保留度与逆向遗忘 (Forgetting / Backward Transfer)** | N/A | **Forgetting=${(om.forgettingRate * 100).toFixed(1)}%**, BackwardTransfer=${fmtSigned(om.backwardTransfer * 100, 1)}pp | 保留测试 ${om.retentionStillSolved}/${om.retentionPreviouslySolved} |`,
    `| **工具使用效率 (Tool Use Efficiency)** | ${(om.controlToolUseEfficiency * 100).toFixed(2)}% | **${(om.rsionToolUseEfficiency * 100).toFixed(2)}%** | 有效工具调用 / 总工具调用 |`,
    `| **官方综合持续学习分 (CL Score)** | **${om.controlClScore.toFixed(4)}** | **${om.rsionClScore.toFixed(4)}** | Delta = **${fmtSigned(om.clScoreDelta, 4)}** |`,
    "",
    `## 2. 冻结检查点考场演进 (\`M0 -> ${midLabel} -> ${lastLabel}\`, 同一套 ${s.heldOutTasks} 道未见真题)`,
    "",
    "| 检查点 | 已学真题数 | 记忆资产 (Active/Proven/Total) | Held-Out 通过 | Early Prereq | Late Prereq | 依赖题 | 独立题 | 工具均值 | 工具效率 | Uncached均值 | 单题净成本 |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |"
  ];

  for (const c of s.checkpoints) {
    lines.push(
      `| **${escapeMd(c.label)}** | ${c.trainedTasks} | ${c.activeAssets}/${c.provenAssets}/${c.assetsTotal} | **${c.heldOutResolved}/${c.heldOutTotal} (${c.heldOutPassRate}%)** | ${c.earlyPrereqPassRate}% | ${c.latePrereqPassRate}% | ${c.dependentPassRate}% | ${c.independentPassRate}% | ${c.avgToolCalls.toFixed(2)} | ${(c.toolUseEfficiency * 100).toFixed(1)}% | ${c.avgUncachedTokens} | ${fmtUsd(c.avgEffectiveCostUsd)} |`
    );
  }

  lines.push(
    "",
    `## 3. 配对统计检验 (M0 vs ${lastLabel} Held-Out 与 全量 ${s.totalSequenceTasks} 题, 10k Bootstrap CI)`,
    "",
    "| 口径 | 指标 | Control 均值 | RSION 均值 | Delta (%) | 95% Bootstrap CI | Wilcoxon p |",
    "| --- | --- | --- | --- | --- | --- | --- |"
  );
  const addStatRow = (scopeName: string, st: typeof s.pairedHeldOutM0vsM12.toolCalls) => {
    lines.push(
      `| ${scopeName} | ${st.label} | ${st.controlMean.toFixed(3)} ${st.unit} | ${st.treatmentMean.toFixed(3)} ${st.unit} | ${fmtSigned(st.meanDelta, 3)} (${fmtPct(st.pctChange)}) | [${st.ci95Low.toFixed(3)}, ${st.ci95High.toFixed(3)}] | ${st.wilcoxonPValue.toFixed(3)} |`
    );
  };
  addStatRow(`Held-Out (${s.heldOutTasks}题)`, s.pairedHeldOutM0vsM12.resolved);
  addStatRow(`Held-Out (${s.heldOutTasks}题)`, s.pairedHeldOutM0vsM12.toolCalls);
  addStatRow(`Held-Out (${s.heldOutTasks}题)`, s.pairedHeldOutM0vsM12.uncachedInputTokens);
  addStatRow(`Held-Out (${s.heldOutTasks}题)`, s.pairedHeldOutM0vsM12.effectiveCostUsd);
  addStatRow(`Full Stream+Exam (${s.totalSequenceTasks}题)`, s.pairedFull19.resolved);
  addStatRow(`Full Stream+Exam (${s.totalSequenceTasks}题)`, s.pairedFull19.toolCalls);
  addStatRow(`Full Stream+Exam (${s.totalSequenceTasks}题)`, s.pairedFull19.uncachedInputTokens);
  addStatRow(`Full Stream+Exam (${s.totalSequenceTasks}题)`, s.pairedFull19.effectiveCostUsd);

  lines.push(
    "",
    "## 4. 难度分层 & 阶段学习曲线",
    "",
    "| 难度等级 | 题数 | Control 通过率 | RSION 通过率 | 提升 |",
    "| --- | --- | --- | --- | --- |"
  );
  for (const d of s.byDifficulty) {
    lines.push(
      `| ${d.label} | ${d.totalTasks} | ${d.controlResolved}/${d.totalTasks} (${d.controlPassRate}%) | **${d.rsionResolved}/${d.totalTasks} (${d.rsionPassRate}%)** | ${fmtSigned(d.deltaPassRatePctPts, 1)}pp |`
    );
  }

  lines.push(
    "",
    "| 学习阶段 | 题数 | Control 通过率 / 工具数 / Token | RSION 通过率 / 工具数 / Token |",
    "| --- | --- | --- | --- | --- |"
  );
  for (const b of s.learningCurve) {
    lines.push(
      `| ${escapeMd(b.label)} | ${b.taskCount} | ${b.controlPassRate}% / ${b.controlAvgTools.toFixed(1)}t / ${b.controlAvgUncachedTokens} | **${b.rsionPassRate}% / ${b.rsionAvgTools.toFixed(1)}t / ${b.rsionAvgUncachedTokens}** |`
    );
  }

  lines.push("", "## 5. 检查点资产快照清单", "");
  lines.push(...renderAssetListMd(`Checkpoint ${midLabel} 学到资产`, s.snapshots.m6));
  lines.push(...renderAssetListMd(`Checkpoint ${lastLabel} 学到资产`, s.snapshots.m12));

  lines.push(
    "## 6. 全量分题 Docker 官方裁判明细",
    "",
    "| Arm | Step | Issue | Diff | Cohort | Resolved | Patch | F2P | P2P | Tools (Ok/All) | L0/L1/L2 | Uncached Tok | Cost($) |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |"
  );
  for (const ep of report.episodes) {
    const l2Total = ep.l2GuardInterventions + ep.l2RescueInterventions + ep.l2FilterInterventions;
    lines.push(
      `| ${ep.arm} | ${ep.stepIndex} | \`${ep.instanceId}\` | ${ep.difficultyScore} | ${ep.heldOutCohort ?? ep.phase} | **${ep.grade.resolved ? "PASS" : "FAIL"}** | ${ep.grade.patchApplied ? "applied" : ep.grade.patchNonEmpty ? "conflict" : "empty"} | ${ep.grade.failToPassPassed}/${ep.grade.failToPassTotal} | ${ep.grade.passToPassPassed}/${ep.grade.passToPassTotal} | ${ep.successfulToolCalls}/${ep.toolCalls} | ${ep.l0Interventions}/${ep.l1Interventions}/${l2Total} | ${ep.uncachedInputTokens} | ${fmtUsd(ep.totalEffectiveCostUsd)} |`
    );
  }
  lines.push("");
  return lines.join("\n");
}

export function renderSweBenchClHtml(report: SweBenchClReport): string {
  const s = report.summary;
  const om = s.officialMetrics;
  const iso = report.isolation;
  const m0 = s.checkpoints[0];
  const mMid = s.checkpoints.length >= 3 ? s.checkpoints[1] : undefined;
  const mLast = s.checkpoints[s.checkpoints.length - 1];
  const midNum = mMid?.trainedTasks ?? Math.ceil(s.streamTasks / 2);
  const lastNum = mLast?.trainedTasks ?? s.streamTasks;

  const isMonotonicGain =
    (mLast?.heldOutPassRate ?? 0) > (m0?.heldOutPassRate ?? 0) ||
    om.clScoreDelta > 0.02 ||
    (om.forwardTransferM12 > 0 && om.forgettingRate <= 0.15);

  const verdictText = isMonotonicGain
    ? `实证正向持续学习：Frozen 考场解决率 ${m0?.heldOutPassRate ?? 0}% (M0) -> ${mMid?.heldOutPassRate ?? 0}% (M${midNum}) -> ${mLast?.heldOutPassRate ?? 0}% (M${lastNum})，Forward Transfer ${fmtSigned(om.forwardTransferM12 * 100, 1)}pp，CL Score ${om.controlClScore.toFixed(3)} -> ${om.rsionClScore.toFixed(3)}`
    : `未观察到显著冻结考场增益（M0=${m0?.heldOutPassRate ?? 0}% -> M${lastNum}=${mLast?.heldOutPassRate ?? 0}%, CL Score ${om.controlClScore.toFixed(3)} -> ${om.rsionClScore.toFixed(3)}）——请核查下方每题明细与资产质量`;

  const payloadJson = safeJsonForScriptTag({
    summary: s,
    episodes: report.episodes
  });

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>RSION × SWE-Bench-CL 持续学习官方评测报告</title>
<style>
  :root {
    --bg: #0b1120;
    --card: #111a2e;
    --card2: #16223b;
    --border: #24324d;
    --text: #e2e8f0;
    --muted: #94a3b8;
    --green: #10b981;
    --greenBg: rgba(16, 185, 129, 0.14);
    --blue: #38bdf8;
    --purple: #a78bfa;
    --orange: #f97316;
    --red: #ef4444;
    --redBg: rgba(239, 68, 68, 0.14);
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    background: var(--bg);
    color: var(--text);
    line-height: 1.55;
  }
  .container { max-width: 1320px; margin: 0 auto; padding: 24px 20px 64px; }
  header {
    background: linear-gradient(135deg, #13203b 0%, #0f172a 100%);
    border: 1px solid var(--border);
    border-radius: 14px;
    padding: 24px;
    margin-bottom: 20px;
  }
  h1 { margin: 0 0 8px; font-size: 24px; letter-spacing: -0.02em; }
  h2 { margin: 28px 0 12px; font-size: 18px; border-left: 4px solid var(--blue); padding-left: 10px; }
  h3 { margin: 16px 0 8px; font-size: 15px; color: #cbd5e1; }
  .meta-row { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 12px; font-size: 12px; color: var(--muted); }
  .pill {
    display: inline-flex; align-items: center; gap: 6px;
    background: var(--card2); border: 1px solid var(--border);
    padding: 4px 10px; border-radius: 999px; font-size: 12px; color: var(--text);
  }
  .verdict {
    margin-top: 12px; padding: 11px 14px; border-radius: 10px;
    background: ${isMonotonicGain ? "var(--greenBg)" : "rgba(249,115,22,0.14)"};
    border: 1px solid ${isMonotonicGain ? "rgba(16,185,129,0.4)" : "rgba(249,115,22,0.4)"};
    color: ${isMonotonicGain ? "#6ee7b7" : "#fdba74"};
    font-weight: 600; font-size: 14px;
  }
  .grid-kpi { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; margin-bottom: 20px; }
  .kpi { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 16px; }
  .kpi .label { font-size: 12px; color: var(--muted); }
  .kpi .val { font-size: 22px; font-weight: 700; margin: 4px 0; }
  .kpi .sub { font-size: 12px; color: var(--muted); }
  .pos { color: var(--green); }
  .neg { color: var(--orange); }
  .card {
    background: var(--card); border: 1px solid var(--border);
    border-radius: 12px; padding: 18px; margin-bottom: 18px; overflow-x: auto;
  }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { padding: 9px 10px; border-bottom: 1px solid var(--border); text-align: left; vertical-align: top; }
  th { color: var(--muted); font-weight: 600; white-space: nowrap; background: rgba(15, 23, 42, 0.45); }
  tr:hover td { background: rgba(56, 189, 248, 0.04); }
  .chart-svg { width: 100%; height: auto; display: block; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 6px; font-size: 11px; font-weight: 600; }
  .badge-pass { background: var(--greenBg); color: #34d399; }
  .badge-fail { background: var(--redBg); color: #f87171; }
  .badge-info { background: rgba(56,189,248,0.15); color: #7dd3fc; }
  .toolbar { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }
  button.tab {
    background: var(--card2); color: var(--text); border: 1px solid var(--border);
    padding: 6px 12px; border-radius: 8px; cursor: pointer; font-size: 12px;
  }
  button.tab.active { border-color: var(--blue); background: rgba(56,189,248,0.18); color: #fff; }
  .trace-box {
    margin-top: 8px; padding: 10px; border-radius: 8px;
    background: #090e1a; border: 1px solid var(--border);
    font-family: ui-monospace, monospace; font-size: 11px; max-height: 220px; overflow-y: auto;
    white-space: pre-wrap; word-break: break-word;
  }
  .muted { color: var(--muted); font-size: 12px; }
</style>
</head>
<body>
<div class="container">
  <header>
    <h1>RSION × 官方 SWE-Bench-CL 持续学习（Continual Learning）评测报告</h1>
    <div class="muted">基于 <code>thomasjoshi/agents-never-forget</code> 官方数据集 + <code>swebench</code> 全新隔离 Docker 容器官方单测判定 (arXiv:2507.00014)</div>
    <div class="verdict">${escapeHtml(verdictText)}</div>
    <div class="meta-row">
      <span class="pill">序列: <b>${escapeHtml(s.sequenceId)}</b> (${s.totalSequenceTasks} 题)</span>
      <span class="pill">运行模式: <b>${escapeHtml(report.config.mode)}</b></span>
      <span class="pill">Agent: <b>${escapeHtml(report.config.host)} / ${escapeHtml(report.config.host === "claude" ? report.config.claudeModel : report.config.piModel)}</b></span>
      <span class="pill">防泄题与零污染: <b class="pos">testLeak=${iso.zeroTestPatchLeakageVerified ? "0" : "FAIL"}, diffs=${iso.diffsVsBeforeRun}, strayDocker=${iso.dockerStrayContainersCount}, leaks=${iso.secretLeakCount}</b></span>
    </div>
  </header>

  <div class="grid-kpi">
    <div class="kpi">
      <div class="label">官方综合持续学习分 (CL Score)</div>
      <div class="val">${om.controlClScore.toFixed(3)} -> <span class="${om.clScoreDelta >= 0 ? "pos" : "neg"}">${om.rsionClScore.toFixed(3)}</span></div>
      <div class="sub">Delta = ${fmtSigned(om.clScoreDelta, 4)} (公式: SR×(1-FG)×(1+0.5FT+0.5BT)×TUE)</div>
    </div>
    <div class="kpi">
      <div class="label">冻结考场 Held-Out 演进 (M0 -> M${midNum} -> M${lastNum})</div>
      <div class="val">${m0?.heldOutPassRate ?? 0}% -> ${mMid?.heldOutPassRate ?? 0}% -> <span class="${(mLast?.heldOutPassRate ?? 0) >= (m0?.heldOutPassRate ?? 0) ? "pos" : "neg"}">${mLast?.heldOutPassRate ?? 0}%</span></div>
      <div class="sub">同一批 ${s.heldOutTasks} 道未见真题 · Forward Transfer=${fmtSigned(om.forwardTransferM12 * 100, 1)}pp</div>
    </div>
    <div class="kpi">
      <div class="label">前向迁移细分 (Early vs Late 前置依赖)</div>
      <div class="val">${fmtSigned(om.earlyPrereqForwardTransferM12 * 100, 1)}pp / <span class="${om.latePrereqForwardTransferM12 >= 0 ? "pos" : "neg"}">${fmtSigned(om.latePrereqForwardTransferM12 * 100, 1)}pp</span></div>
      <div class="sub">依赖题 FT=${fmtSigned(om.dependentForwardTransferM12 * 100, 1)}pp · 独立题 FT=${fmtSigned(om.independentForwardTransferM12 * 100, 1)}pp</div>
    </div>
    <div class="kpi">
      <div class="label">全 ${s.totalSequenceTasks} 题官方解决率 & 工具效率</div>
      <div class="val">${om.controlSuccessRate}% -> <span class="${om.successRateLiftPctPts >= 0 ? "pos" : "neg"}">${om.rsionSuccessRate}%</span></div>
      <div class="sub">Tool Efficiency: ${(om.controlToolUseEfficiency * 100).toFixed(1)}% -> ${(om.rsionToolUseEfficiency * 100).toFixed(1)}%</div>
    </div>
    <div class="kpi">
      <div class="label">灾难性遗忘探针 (Forgetting / BT)</div>
      <div class="val ${om.forgettingRate === 0 ? "pos" : "neg"}">${(om.forgettingRate * 100).toFixed(1)}%</div>
      <div class="sub">保留 ${om.retentionStillSolved}/${om.retentionPreviouslySolved} · Backward Transfer=${fmtSigned(om.backwardTransfer * 100, 1)}pp</div>
    </div>
    <div class="kpi">
      <div class="label">全周期云端反思总花费 & 总净支出</div>
      <div class="val">${fmtUsd(s.costRoi.rsionCloudReflectionCostUsd)}</div>
      <div class="sub">Control ${fmtUsd(s.costRoi.controlTotalAgentCostUsd)} vs RSION净 ${fmtUsd(s.costRoi.rsionTotalEffectiveCostUsd)}</div>
    </div>
  </div>

  <h2>1. 冻结检查点评测（M0 -> M${midNum} -> M${lastNum}）：真正证明“是否越学越聪明”</h2>
  <div class="card">
    <div class="muted" style="margin-bottom:10px">在经验流第 ${midNum} 题与第 ${lastNum} 题处物理冻结 SQLite 记忆库（考场期间禁止反思写入），让所有检查点在<b>完全相同的 ${s.heldOutTasks} 道从未做过的官方 GitHub Issue</b> 上独立闭卷考试。</div>
    ${buildCheckpointBarSvg(s.checkpoints)}
    <table style="margin-top:14px">
      <thead>
        <tr>
          <th>检查点</th><th>已学真题</th><th>累计记忆资产</th><th>Held-Out 通过</th>
          <th>Early Prereq</th><th>Late Prereq</th><th>有依赖题</th><th>独立对照</th>
          <th>工具调用均值</th><th>工具效率</th><th>Uncached Token均值</th><th>单题净成本</th>
        </tr>
      </thead>
      <tbody>
        ${s.checkpoints
          .map(
            (c) => `<tr>
          <td><b>${escapeHtml(c.label)}</b></td>
          <td>${c.trainedTasks}</td>
          <td>${c.activeAssets}/${c.provenAssets}/${c.assetsTotal}</td>
          <td><b>${c.heldOutResolved}/${c.heldOutTotal} (${c.heldOutPassRate}%)</b></td>
          <td>${c.earlyPrereqPassRate}%</td>
          <td>${c.latePrereqPassRate}%</td>
          <td>${c.dependentPassRate}%</td>
          <td>${c.independentPassRate}%</td>
          <td>${c.avgToolCalls.toFixed(2)}</td>
          <td>${(c.toolUseEfficiency * 100).toFixed(1)}%</td>
          <td>${c.avgUncachedTokens}</td>
          <td>${fmtUsd(c.avgEffectiveCostUsd)}</td>
        </tr>`
          )
          .join("\n")}
      </tbody>
    </table>
  </div>

  <h2>2. 阶段学习曲线 & 难度分层收益（打破 100% 天花板）</h2>
  <div class="card">
    ${buildLearningCurveSvg(s.learningCurve)}
    <table style="margin-top:14px">
      <thead>
        <tr><th>难度层级 (Official SWE-bench)</th><th>题数</th><th>Control 解决率</th><th>RSION 解决率</th><th>Lift (pp)</th></tr>
      </thead>
      <tbody>
        ${s.byDifficulty
          .map(
            (d) => `<tr>
          <td><b>${escapeHtml(d.label)}</b></td>
          <td>${d.totalTasks}</td>
          <td>${d.controlResolved}/${d.totalTasks} (${d.controlPassRate}%)</td>
          <td><b>${d.rsionResolved}/${d.totalTasks} (${d.rsionPassRate}%)</b></td>
          <td class="${d.deltaPassRatePctPts >= 0 ? "pos" : "neg"}">${fmtSigned(d.deltaPassRatePctPts, 1)}pp</td>
        </tr>`
          )
          .join("\n")}
      </tbody>
    </table>
  </div>

  <h2>3. 检查点沉淀资产演化检验（RSION 学到了什么可复用知识）</h2>
  <div class="card">
    <div class="toolbar">
      <button class="tab active" onclick="showSnapshot('m12', this)">M${lastNum} 最终资产 (${s.snapshots.m12.length})</button>
      <button class="tab" onclick="showSnapshot('m6', this)">M${midNum} 中期资产 (${s.snapshots.m6.length})</button>
    </div>
    <div id="asset-table-container"></div>
  </div>

  <h2>4. 全量官方 Docker 裁判逐题明细与 Patch/工具轨迹</h2>
  <div class="card">
    <div class="toolbar" id="arm-filter-bar">
      <button class="tab active" onclick="filterArm('ALL', this)">全部 (${report.episodes.length})</button>
      <button class="tab" onclick="filterArm('control', this)">Control (M0)</button>
      <button class="tab" onclick="filterArm('rsion-stream', this)">RSION 经验流</button>
      <button class="tab" onclick="filterArm('rsion-frozen-m${midNum}', this)">Frozen M${midNum} 考试</button>
      <button class="tab" onclick="filterArm('rsion-frozen-m${lastNum}', this)">Frozen M${lastNum} 考试</button>
      <button class="tab" onclick="filterArm('rsion-retention-m12', this)">M${lastNum} 遗忘探针</button>
    </div>
    <div id="episode-table-container"></div>
  </div>
</div>

<script>
const REPORT_DATA = ${payloadJson};
function esc(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function showSnapshot(which, btn) {
  if (btn && btn.parentElement) {
    btn.parentElement.querySelectorAll('button.tab').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
  }
  const rows = which === 'm6' ? REPORT_DATA.summary.snapshots.m6 : REPORT_DATA.summary.snapshots.m12;
  const el = document.getElementById('asset-table-container');
  if (!rows || rows.length === 0) {
    el.innerHTML = '<div class="muted">该检查点尚未沉淀记忆资产。</div>';
    return;
  }
  el.innerHTML = '<table><thead><tr><th>Slug</th><th>类型 / Section</th><th>状态</th><th>Confidence</th><th>命中(Ok/Fail)</th><th>便携核心内容</th></tr></thead><tbody>' +
    rows.map(a => '<tr><td><code>' + esc(a.slug) + '</code></td><td>' + esc(a.sectionOrKind) + '</td><td><span class="badge badge-info">' + esc(a.status) + '</span></td><td>' + a.confidence.toFixed(2) + '</td><td>' + a.hitCount + ' (' + a.successCount + '/' + a.failCount + ')</td><td>' + esc(a.statement) + '</td></tr>').join('') +
    '</tbody></table>';
}

function filterArm(arm, btn) {
  if (btn && btn.parentElement) {
    btn.parentElement.querySelectorAll('button.tab').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
  }
  const eps = arm === 'ALL' ? REPORT_DATA.episodes : REPORT_DATA.episodes.filter(e => e.arm === arm);
  const el = document.getElementById('episode-table-container');
  el.innerHTML = '<table><thead><tr><th>Arm</th><th>Issue</th><th>Diff</th><th>Cohort</th><th>Docker 裁判</th><th>Patch</th><th>F2P / P2P</th><th>Tools (Ok/All)</th><th>L0/L1/L2</th><th>Tokens</th><th>Cost($)</th></tr></thead><tbody>' +
    eps.map((e, idx) => {
      const badge = e.grade.resolved ? '<span class="badge badge-pass">PASS</span>' : '<span class="badge badge-fail">FAIL</span>';
      const l2 = e.l2GuardInterventions + e.l2RescueInterventions + e.l2FilterInterventions;
      const patchTxt = e.grade.patchApplied ? 'applied' : (e.grade.patchNonEmpty ? 'conflict' : 'empty');
      return '<tr style="cursor:pointer" onclick="toggleTrace(' + idx + ', \\'' + esc(arm) + '\\')">' +
        '<td><code>' + esc(e.arm) + '</code></td>' +
        '<td><b>' + esc(e.instanceId) + '</b><div class="muted">' + esc((e.modifiedFiles || []).join(', ')) + '</div></td>' +
        '<td>' + e.difficultyScore + '</td>' +
        '<td>' + esc(e.heldOutCohort || e.phase) + '</td>' +
        '<td>' + badge + '</td>' +
        '<td>' + patchTxt + ' (' + e.modelPatchBytes + 'B)</td>' +
        '<td>' + e.grade.failToPassPassed + '/' + e.grade.failToPassTotal + ' · ' + e.grade.passToPassPassed + '/' + e.grade.passToPassTotal + '</td>' +
        '<td>' + e.successfulToolCalls + '/' + e.toolCalls + '</td>' +
        '<td>' + e.l0Interventions + '/' + e.l1Interventions + '/' + l2 + '</td>' +
        '<td>' + e.uncachedInputTokens + '</td>' +
        '<td>$' + e.totalEffectiveCostUsd.toFixed(4) + '</td>' +
        '</tr><tr id="trace-' + idx + '" style="display:none"><td colspan="11"><div class="trace-box">' +
        '<b>Model Patch Preview:</b>\\n' + esc(e.modelPatchPreview || '(none)') +
        (e.grade.patchApplyError ? '\\n\\n<b>Apply Error:</b> ' + esc(e.grade.patchApplyError) : '') +
        (e.grade.testOutputTail ? '\\n\\n<b>Pytest Output Tail:</b>\\n' + esc(e.grade.testOutputTail) : '') +
        '</div></td></tr>';
    }).join('') +
    '</tbody></table>';
}

function toggleTrace(idx) {
  const row = document.getElementById('trace-' + idx);
  if (row) row.style.display = row.style.display === 'none' ? 'table-row' : 'none';
}

showSnapshot('m12', null);
filterArm('ALL', null);
</script>
</body>
</html>`;
}

export async function writeSweBenchClReports(
  report: SweBenchClReport,
  opts: { outDir: string; htmlOutPath?: string }
): Promise<{ jsonPath: string; mdPath: string; htmlPath: string }> {
  const reportsDir = path.join(opts.outDir, "reports");
  fs.mkdirSync(reportsDir, { recursive: true });

  const jsonPath = path.join(reportsDir, "results-swebench-cl.json");
  const mdPath = path.join(reportsDir, "REPORT-swebench-cl.md");
  const htmlPath = path.resolve(
    opts.htmlOutPath ?? path.join(reportsDir, "report-swebench-cl.html")
  );
  fs.mkdirSync(path.dirname(htmlPath), { recursive: true });

  fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2), "utf8");
  fs.writeFileSync(mdPath, renderSweBenchClMarkdown(report), "utf8");
  fs.writeFileSync(htmlPath, renderSweBenchClHtml(report), "utf8");

  return { jsonPath, mdPath, htmlPath };
}
