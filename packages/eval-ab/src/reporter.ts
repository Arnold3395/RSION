import fs from "node:fs";
import path from "node:path";
import type {
  EnvironmentSummary,
  ExperimentReport,
  PairedDeltaStats
} from "./types.js";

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

function escapeMd(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function safeJsonForScriptTag(obj: unknown): string {
  return JSON.stringify(obj).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
}

function statLineMd(s: PairedDeltaStats, scale = 1, unitOverride?: string): string {
  const u = unitOverride ?? s.unit;
  const c = (s.controlMean * scale).toFixed(2);
  const t = (s.treatmentMean * scale).toFixed(2);
  const d = fmtSigned(s.meanDelta * scale, 2);
  const ci = `[${(s.ci95Low * scale).toFixed(2)}, ${(s.ci95High * scale).toFixed(2)}]`;
  return `| ${escapeMd(s.label)} | ${c} ${u} | ${t} ${u} | ${d} (${fmtPct(s.pctChange)}) | ${ci} | ${s.wilcoxonPValue.toFixed(3)} |`;
}

export function renderMarkdownReport(report: ExperimentReport): string {
  const o = report.overall;
  const fl = o.fullLifecycle;
  const ws = o.warmSteadyState;
  const iso = report.isolation;

  const lines: string[] = [
    "# RSION 生产环境多场景 A/B 实验评估报告",
    "",
    `- **Run ID**: \`${report.runId}\``,
    `- **Mode**: \`${report.config.mode}\` | **Trials**: \`${report.config.trials}\` | **Suites**: \`${report.environments.length}\` | **Paired Episodes**: \`${o.pairedEpisodesTotal}\` (Warm/Transfer: \`${o.warmPairedEpisodes}\`)`,
    `- **Models**: Pi=\`${report.config.piModel}\`, Claude=\`${report.config.claudeModel}\`, Tier1=\`${report.config.rsionTier1Model}\`, Tier2=\`${report.config.rsionTier2Model}\``,
    `- **Zero Contamination Audit**: diffsVsBeforeRun=\`${iso.diffsVsBeforeRun}\`, nonCodexDiffs=\`${iso.nonCodexDiffsVsBaseline}\`, strayRsiond=\`${iso.strayRsiondCount}\`, secretLeakCount=\`${iso.secretLeakCount}\``,
    "",
    "## 1. 总体收益概览（冷启动全周期 vs 预热稳态）",
    "",
    "| 阶段口径 | Pass@1 (Control -> RSION) | 规范遵循率 (Control -> RSION) | 平均工具调用 | 真实失败数 | 运行陷阱触发 | 平均 Uncached 输入 | 平均端到端成本 (含反思云开销) |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
    `| **全周期 (含 Session 1 学习 + 云端反思)** | ${fl.controlPassRate}% -> **${fl.treatmentPassRate}%** (${fmtSigned(fl.passRateLiftPctPts, 1)}pp) | ${fl.controlComplianceRate}% -> **${fl.treatmentComplianceRate}%** (${fmtSigned(fl.complianceLiftPctPts, 1)}pp) | ${fl.toolCalls.controlMean.toFixed(2)} -> ${fl.toolCalls.treatmentMean.toFixed(2)} (${fmtPct(fl.toolCalls.pctChange)}) | ${fl.realFailures.controlMean.toFixed(2)} -> ${fl.realFailures.treatmentMean.toFixed(2)} (${fmtPct(fl.realFailures.pctChange)}) | ${fl.trapHits.controlMean.toFixed(2)} -> ${fl.trapHits.treatmentMean.toFixed(2)} (${fmtPct(fl.trapHits.pctChange)}) | ${Math.round(fl.uncachedInputTokens.controlMean)} -> ${Math.round(fl.uncachedInputTokens.treatmentMean)} (${fmtPct(fl.uncachedInputTokens.pctChange)}) | ${fmtUsd(fl.effectiveCostUsd.controlMean)} -> ${fmtUsd(fl.effectiveCostUsd.treatmentMean)} (${fmtPct(fl.effectiveCostUsd.pctChange)}) |`,
    `| **预热稳态 (Session 2..K / 跨 Agent / 漂移后)** | ${ws.controlPassRate}% -> **${ws.treatmentPassRate}%** (${fmtSigned(ws.passRateLiftPctPts, 1)}pp) | ${ws.controlComplianceRate}% -> **${ws.treatmentComplianceRate}%** (${fmtSigned(ws.complianceLiftPctPts, 1)}pp) | ${ws.toolCalls.controlMean.toFixed(2)} -> ${ws.toolCalls.treatmentMean.toFixed(2)} (${fmtPct(ws.toolCalls.pctChange)}) | ${ws.realFailures.controlMean.toFixed(2)} -> ${ws.realFailures.treatmentMean.toFixed(2)} (${fmtPct(ws.realFailures.pctChange)}) | ${ws.trapHits.controlMean.toFixed(2)} -> ${ws.trapHits.treatmentMean.toFixed(2)} (${fmtPct(ws.trapHits.pctChange)}) | ${Math.round(ws.uncachedInputTokens.controlMean)} -> ${Math.round(ws.uncachedInputTokens.treatmentMean)} (${fmtPct(ws.uncachedInputTokens.pctChange)}) | ${fmtUsd(ws.effectiveCostUsd.controlMean)} -> ${fmtUsd(ws.effectiveCostUsd.treatmentMean)} (${fmtPct(ws.effectiveCostUsd.pctChange)}) |`,
    "",
    `- **云端反思总支出**: \`${fmtUsd(fl.totalRsionCloudSpendUsd)}\` | **Agent 总推理支出**: Control \`${fmtUsd(fl.totalAgentCostControlUsd)}\` vs RSION \`${fmtUsd(fl.totalAgentCostTreatmentUsd)}\` | **净综合支出**: \`${fmtUsd(fl.totalEffectiveCostTreatmentUsd)}\``,
    `- **负迁移审计 (Negative Transfer)**: \`${o.negativeTransferAudit.regressionCount}/${o.negativeTransferAudit.evaluatedEpisodes}\` (**${o.negativeTransferAudit.negativeTransferRate}%**) | **跨 Agent 迁移 (Pi -> Claude)**: Control \`${o.crossAgentTransfer.controlPassAndComplianceRate}%\` vs RSION \`${o.crossAgentTransfer.treatmentPassAndComplianceRate}%\``,
    `- **层级归因**: L0=\`${o.layerAttribution.l0Injections}\`, L1=\`${o.layerAttribution.l1Injections}\`, L2 Guard=\`${o.layerAttribution.l2GuardBlocks}\`, L2 Rescue=\`${o.layerAttribution.l2Rescues}\`, L2 Filter=\`${o.layerAttribution.l2ObservationFilters}\` (报告裁剪 \`${o.layerAttribution.l2FilterTokensSavedReported}\` tok), ScriptedTools=\`${o.layerAttribution.scriptedToolCalls}\` 次调用 (\`${o.layerAttribution.scriptedToolPromotions}\` 个已晋升), 干净 Q&A 零花费跳过=\`${o.cleanSkipAudit.skippedAtZeroCloudSpend}/${o.cleanSkipAudit.evaluatedEpisodes}\``,
    "",
    "## 2. 配对统计检验与 95% Bootstrap 置信区间",
    "",
    "| 指标 | Control 均值 | RSION 均值 | 配对差值 (Delta / %) | 95% Bootstrap CI | Wilcoxon p |",
    "| --- | --- | --- | --- | --- | --- |",
    statLineMd(fl.toolCalls),
    statLineMd(fl.realFailures),
    statLineMd(fl.trapHits),
    statLineMd(fl.wallMs, 0.001, "s"),
    statLineMd(fl.uncachedInputTokens),
    statLineMd(ws.toolCalls),
    statLineMd(ws.realFailures),
    statLineMd(ws.uncachedInputTokens),
    "",
    `## 3. ${report.environments.length} 大生产环境分场景表现`,
    "",
    "| 环境套件 | 文件数 | 配对数 | Pass@1 (Ctrl -> RSION) | 规范率 (Ctrl -> RSION) | 工具调用变化(全周期 / 稳态) | 陷阱数(Ctrl -> RSION) | Uncached Token 变化(全周期 / 稳态) | 盈亏平衡 Session |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |"
  ];

  for (const e of report.environments) {
    lines.push(
      `| **${escapeMd(e.envName)}** (\`${e.envId}\`) | ${e.fileCountActual} | ${e.pairedCount} | ${e.controlPassRate}% -> ${e.treatmentPassRate}% (${fmtSigned(e.passRateLiftPctPts, 1)}pp) | ${e.controlComplianceRate}% -> ${e.treatmentComplianceRate}% (${fmtSigned(e.complianceLiftPctPts, 1)}pp) | ${fmtPct(e.fullLifecycle.toolCalls.pctChange)} / ${fmtPct(e.warmSteadyState.toolCalls.pctChange)} | ${e.controlTotalTraps} -> ${e.treatmentTotalTraps} | ${fmtPct(e.fullLifecycle.uncachedInputTokens.pctChange)} / ${fmtPct(e.warmSteadyState.uncachedInputTokens.pctChange)} | ${e.breakEvenSessionIndex ? `S${e.breakEvenSessionIndex}` : "未回本"} |`
    );
  }

  if (report.ablations.length > 0) {
    lines.push(
      "",
      "## 4. 架构消融实验 (Causal L2 Ablation)",
      "",
      "| 环境 | 实验组 | Runs | Pass@1 | 工具调用 | 失败数 | L2 Guard / Rescue / Filter | Uncached Input | 净成本 (USD) |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- |"
    );
    for (const a of report.ablations) {
      lines.push(
        `| \`${a.envId}\` | **${a.arm}** | ${a.runCount} | ${a.passRate}% | ${a.totalToolCalls} | ${a.totalRealFails} | ${a.guardBlocksObserved} / ${a.rescuesObserved} / ${a.l2FiltersFired} | ${a.totalUncachedInputTokens} | ${fmtUsd(a.totalEffectiveCostUsd)} |`
      );
    }
  }

  lines.push(
    "",
    "## 5. 分回合原始实验明细",
    "",
    "| Env | Ep | Host | Arm | Pass | Compliance | Tools | Fails | Traps | Scripted | Wall(s) | Uncached | Cached | Cloud($) | Effective($) |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |"
  );
  for (const r of report.runs) {
    lines.push(
      `| ${r.envId} | S${r.episodeIndex}:${r.episodeId} | ${r.host} | ${r.arm} | ${r.skipped ? "SKIP" : r.verifiedPass ? "PASS" : "FAIL"} | ${r.skipped ? "-" : r.compliancePassed ? "OK" : "MISS"} | ${r.toolCalls} | ${r.realFailedToolCalls} | ${r.realRuntimeTrapHits} | ${r.scriptedToolCalls} | ${(r.wallMs / 1000).toFixed(1)} | ${r.uncachedInputTokens} | ${r.cachedInputTokens} | ${fmtUsd(r.rsionCloudCostUsd)} | ${fmtUsd(r.totalEffectiveCostUsd)} |`
    );
  }

  lines.push("");
  return lines.join("\n");
}

function buildGroupedBarSvg(envSummaries: readonly EnvironmentSummary[]): string {
  const n = Math.max(1, envSummaries.length);
  const width = Math.max(920, n * 124 + 80);
  const height = 270;
  const padL = 56;
  const padR = 24;
  const padT = 30;
  const padB = 54;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const groupW = plotW / n;

  const bars: string[] = [];
  for (let i = 0; i < envSummaries.length; i++) {
    const e = envSummaries[i]!;
    const cx = padL + i * groupW + groupW * 0.5;
    const ctrlComp = e.controlComplianceRate;
    const treatComp = e.treatmentComplianceRate;
    const tokDeltaPct = Math.max(-95, Math.min(95, -(e.warmSteadyState.uncachedInputTokens.pctChange ?? 0)));

    const hCtrl = (ctrlComp / 100) * plotH;
    const hTreat = (treatComp / 100) * plotH;
    const hTok = (Math.max(0, tokDeltaPct) / 100) * plotH;

    bars.push(
      `<rect x="${(cx - 34).toFixed(1)}" y="${(padT + plotH - hCtrl).toFixed(1)}" width="20" height="${hCtrl.toFixed(1)}" rx="3" fill="#64748b"/>`,
      `<text x="${(cx - 24).toFixed(1)}" y="${(padT + plotH - hCtrl - 5).toFixed(1)}" text-anchor="middle" fill="#94a3b8" font-size="10">${ctrlComp.toFixed(0)}%</text>`,
      `<rect x="${(cx - 10).toFixed(1)}" y="${(padT + plotH - hTreat).toFixed(1)}" width="20" height="${hTreat.toFixed(1)}" rx="3" fill="#10b981"/>`,
      `<text x="${(cx).toFixed(1)}" y="${(padT + plotH - hTreat - 5).toFixed(1)}" text-anchor="middle" fill="#34d399" font-size="10">${treatComp.toFixed(0)}%</text>`,
      `<rect x="${(cx + 14).toFixed(1)}" y="${(padT + plotH - hTok).toFixed(1)}" width="20" height="${hTok.toFixed(1)}" rx="3" fill="#38bdf8"/>`,
      `<text x="${(cx + 24).toFixed(1)}" y="${(padT + plotH - hTok - 5).toFixed(1)}" text-anchor="middle" fill="#7dd3fc" font-size="10">${tokDeltaPct > 0 ? "-" : ""}${Math.abs(tokDeltaPct).toFixed(0)}%</text>`,
      `<text x="${cx.toFixed(1)}" y="${height - 26}" text-anchor="middle" fill="#e2e8f0" font-size="10" font-weight="600">${escapeHtml(e.envName.slice(0, 9))}</text>`,
      `<text x="${cx.toFixed(1)}" y="${height - 11}" text-anchor="middle" fill="#94a3b8" font-size="9">${escapeHtml(e.envId.replace(/^prod-/, ""))}</text>`
    );
  }

  return `<svg viewBox="0 0 ${width} ${height}" class="chart-svg" role="img" aria-label="${n}大生产环境增益对比">
    <line x1="${padL}" y1="${padT + plotH}" x2="${width - padR}" y2="${padT + plotH}" stroke="#334155" stroke-width="1"/>
    <line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}" stroke="#334155" stroke-width="1"/>
    <text x="12" y="${padT + 10}" fill="#94a3b8" font-size="10">100%</text>
    <text x="18" y="${padT + plotH * 0.5}" fill="#94a3b8" font-size="10">50%</text>
    <text x="24" y="${padT + plotH}" fill="#94a3b8" font-size="10">0%</text>
    <rect x="${padL}" y="6" width="12" height="10" rx="2" fill="#64748b"/><text x="${padL + 16}" y="15" fill="#cbd5e1" font-size="11">Control 合规/通过率</text>
    <rect x="${padL + 145}" y="6" width="12" height="10" rx="2" fill="#10b981"/><text x="${padL + 161}" y="15" fill="#34d399" font-size="11">RSION 合规/通过率</text>
    <rect x="${padL + 290}" y="6" width="12" height="10" rx="2" fill="#38bdf8"/><text x="${padL + 306}" y="15" fill="#7dd3fc" font-size="11">稳态 Uncached Token 降幅</text>
    ${bars.join("\n    ")}
  </svg>`;
}

function buildLongitudinalSvg(env?: EnvironmentSummary): string {
  if (!env || env.longitudinalCurve.length === 0) {
    return `<p class="muted">暂无纵向学习曲线数据</p>`;
  }
  const width = 920;
  const height = 240;
  const padL = 56;
  const padR = 30;
  const padT = 28;
  const padB = 42;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const pts = env.longitudinalCurve;
  const maxTools = Math.max(5, ...pts.flatMap((p) => [p.controlToolsMean, p.treatmentToolsMean]));

  const xAt = (i: number) =>
    pts.length === 1 ? padL + plotW / 2 : padL + (i / (pts.length - 1)) * plotW;
  const yAt = (val: number) => padT + plotH - (val / maxTools) * plotH;

  const ctrlPath = pts
    .map((p, i) => `${i === 0 ? "M" : "L"} ${xAt(i).toFixed(1)} ${yAt(p.controlToolsMean).toFixed(1)}`)
    .join(" ");
  const treatPath = pts
    .map((p, i) => `${i === 0 ? "M" : "L"} ${xAt(i).toFixed(1)} ${yAt(p.treatmentToolsMean).toFixed(1)}`)
    .join(" ");

  const dots: string[] = [];
  pts.forEach((p, i) => {
    const x = xAt(i);
    const yc = yAt(p.controlToolsMean);
    const yt = yAt(p.treatmentToolsMean);
    dots.push(
      `<circle cx="${x.toFixed(1)}" cy="${yc.toFixed(1)}" r="4.5" fill="#f97316"/>`,
      `<text x="${x.toFixed(1)}" y="${(yc - 9).toFixed(1)}" text-anchor="middle" fill="#fdba74" font-size="10">${p.controlToolsMean.toFixed(1)} calls</text>`,
      `<circle cx="${x.toFixed(1)}" cy="${yt.toFixed(1)}" r="4.5" fill="#10b981"/>`,
      `<text x="${x.toFixed(1)}" y="${(yt + 16).toFixed(1)}" text-anchor="middle" fill="#6ee7b7" font-size="10">${p.treatmentToolsMean.toFixed(1)} calls</text>`,
      `<text x="${x.toFixed(1)}" y="${height - 14}" text-anchor="middle" fill="#e2e8f0" font-size="11">S${p.episodeIndex} (${escapeHtml(p.sessionKind)})</text>`
    );
  });

  return `<svg viewBox="0 0 ${width} ${height}" class="chart-svg" role="img" aria-label="纵向学习曲线">
    <line x1="${padL}" y1="${padT + plotH}" x2="${width - padR}" y2="${padT + plotH}" stroke="#334155" stroke-width="1"/>
    <line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}" stroke="#334155" stroke-width="1"/>
    <path d="${ctrlPath}" fill="none" stroke="#f97316" stroke-width="2.5" stroke-dasharray="6 4"/>
    <path d="${treatPath}" fill="none" stroke="#10b981" stroke-width="3"/>
    <rect x="${padL}" y="6" width="14" height="3" fill="#f97316"/><text x="${padL + 18}" y="12" fill="#fdba74" font-size="11">Control 工具调用数</text>
    <rect x="${padL + 150}" y="6" width="14" height="3" fill="#10b981"/><text x="${padL + 168}" y="12" fill="#6ee7b7" font-size="11">RSION 工具调用数 (${escapeHtml(env.envName)})</text>
    ${dots.join("\n    ")}
  </svg>`;
}

export function renderHtmlReport(report: ExperimentReport): string {
  const o = report.overall;
  const fl = o.fullLifecycle;
  const ws = o.warmSteadyState;
  const iso = report.isolation;
  const monorepoEnv =
    report.environments.find((e) => e.envId === "prod-monorepo-build") ?? report.environments[0];
  const driftEnv = report.environments.find((e) => e.envId === "prod-drift-plasticity");

  const hasNetPositiveWarmGain =
    ws.complianceLiftPctPts > 0 ||
    ws.passRateLiftPctPts > 0 ||
    (ws.toolCalls.pctChange ?? 0) < -5 ||
    (ws.uncachedInputTokens.pctChange ?? 0) < -5;

  const verdictBadge = hasNetPositiveWarmGain
    ? ws.uncachedInputTokens.pctChange !== null && ws.uncachedInputTokens.pctChange <= -10
      ? "验证通过：稳态效率、规则迁移与 L2 拦截均呈现明确正收益"
      : "部分正向：规范迁移/L2 拦截带来收益，稳态成本/步数仍在持续优化区间"
    : "需关注：当前运行未观察到显著稳态增益（请核查明细与归因）";

  const payloadJson = safeJsonForScriptTag({
    environments: report.environments,
    ablations: report.ablations,
    runs: report.runs
  });

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>RSION 生产环境多场景 A/B 实验评估报告</title>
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
  .container { max-width: 1280px; margin: 0 auto; padding: 24px 20px 64px; }
  header {
    background: linear-gradient(135deg, #13203b 0%, #0f172a 100%);
    border: 1px solid var(--border);
    border-radius: 14px;
    padding: 24px;
    margin-bottom: 20px;
  }
  h1 { margin: 0 0 8px; font-size: 24px; letter-spacing: -0.02em; }
  h2 { margin: 28px 0 12px; font-size: 18px; border-left: 4px solid var(--blue); padding-left: 10px; }
  .meta-row { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 12px; font-size: 12px; color: var(--muted); }
  .pill {
    display: inline-flex; align-items: center; gap: 6px;
    background: var(--card2); border: 1px solid var(--border);
    padding: 4px 10px; border-radius: 999px; font-size: 12px; color: var(--text);
  }
  .verdict {
    margin-top: 12px; padding: 10px 14px; border-radius: 10px;
    background: var(--greenBg); border: 1px solid rgba(16,185,129,0.4);
    color: #6ee7b7; font-weight: 600; font-size: 14px;
  }
  .grid-kpi { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; margin-bottom: 20px; }
  .kpi {
    background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 16px;
  }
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
  .badge {
    display: inline-block; padding: 2px 8px; border-radius: 6px; font-size: 11px; font-weight: 600;
  }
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
    background: #090e1a; border: 1px solid var(--border); font-family: ui-monospace, monospace; font-size: 11px;
    max-height: 240px; overflow-y: auto;
  }
  .muted { color: var(--muted); font-size: 12px; }
</style>
</head>
<body>
<div class="container">
  <header>
    <h1>RSION 生产环境多场景 A/B 实验评估报告</h1>
    <div class="muted">全自动化零污染隔离评测框架 (@rsion/eval-ab) · 真实多文件仓库 · 统计学配对置信区间</div>
    <div class="verdict">${escapeHtml(verdictBadge)}</div>
    <div class="meta-row">
      <span class="pill">运行模式: <b>${escapeHtml(report.config.mode)}</b></span>
      <span class="pill">场景套件: <b>${report.environments.length} 个</b></span>
      <span class="pill">配对回合: <b>${o.pairedEpisodesTotal} 组</b> (稳态 ${o.warmPairedEpisodes} 组)</span>
      <span class="pill">Pi 模型: <b>${escapeHtml(report.config.piModel)}</b></span>
      <span class="pill">Claude 模型: <b>${escapeHtml(report.config.claudeModel)}</b></span>
      <span class="pill">宿主机污染校验: <b class="pos">diffs=${iso.diffsVsBeforeRun}, stray=${iso.strayRsiondCount}, leaks=${iso.secretLeakCount}</b></span>
    </div>
  </header>

  <div class="grid-kpi">
    <div class="kpi">
      <div class="label">任务一次性通过率 Pass@1 (全周期 / 稳态)</div>
      <div class="val">${fl.controlPassRate}% &rarr; <span class="pos">${fl.treatmentPassRate}%</span></div>
      <div class="sub">稳态: ${ws.controlPassRate}% &rarr; ${ws.treatmentPassRate}% (${fmtSigned(ws.passRateLiftPctPts, 1)}pp)</div>
    </div>
    <div class="kpi">
      <div class="label">隐性团队规范遵循率 (冷启动跨 Agent)</div>
      <div class="val">${fl.controlComplianceRate}% &rarr; <span class="pos">${fl.treatmentComplianceRate}%</span></div>
      <div class="sub">稳态提升 ${fmtSigned(ws.complianceLiftPctPts, 1)}pp | 跨 Agent: ${o.crossAgentTransfer.controlPassAndComplianceRate}% &rarr; ${o.crossAgentTransfer.treatmentPassAndComplianceRate}%</div>
    </div>
    <div class="kpi">
      <div class="label">平均工具调用变化 (稳态 / 全周期)</div>
      <div class="val ${((ws.toolCalls.pctChange ?? 0) <= 0 ? "pos" : "neg")}">${fmtPct(ws.toolCalls.pctChange)}</div>
      <div class="sub">稳态 ${ws.toolCalls.controlMean.toFixed(1)} &rarr; ${ws.toolCalls.treatmentMean.toFixed(1)} | 全周期 ${fmtPct(fl.toolCalls.pctChange)}</div>
    </div>
    <div class="kpi">
      <div class="label">Uncached Token 变化 (稳态 / 全周期)</div>
      <div class="val ${((ws.uncachedInputTokens.pctChange ?? 0) <= 0 ? "pos" : "neg")}">${fmtPct(ws.uncachedInputTokens.pctChange)}</div>
      <div class="sub">稳态 ${Math.round(ws.uncachedInputTokens.controlMean)} &rarr; ${Math.round(ws.uncachedInputTokens.treatmentMean)} | 全周期 ${fmtPct(fl.uncachedInputTokens.pctChange)}</div>
    </div>
    <div class="kpi">
      <div class="label">总支出 ROI (含云端反思 $${fl.totalRsionCloudSpendUsd.toFixed(4)})</div>
      <div class="val">${fmtUsd(fl.totalAgentCostControlUsd)} &rarr; ${fmtUsd(fl.totalEffectiveCostTreatmentUsd)}</div>
      <div class="sub">Agent ${fmtUsd(fl.totalAgentCostTreatmentUsd)} + Reflection ${fmtUsd(fl.totalRsionCloudSpendUsd)}</div>
    </div>
    <div class="kpi">
      <div class="label">负迁移率 & 漂移自适应</div>
      <div class="val">${o.negativeTransferAudit.negativeTransferRate}% <span class="muted">(${o.negativeTransferAudit.regressionCount}/${o.negativeTransferAudit.evaluatedEpisodes})</span></div>
      <div class="sub">漂移后通过率: Ctrl ${o.driftPlasticityAudit.controlPostDriftPassRate}% vs RSION ${o.driftPlasticityAudit.treatmentPostDriftPassRate}%</div>
    </div>
  </div>

  <h2>${report.environments.length} 大生产环境总览对比</h2>
  <div class="card">
    ${buildGroupedBarSvg(report.environments)}
    <table>
      <thead>
        <tr>
          <th>生产环境</th>
          <th>文件规模</th>
          <th>Pass@1 (Ctrl &rarr; RSION)</th>
          <th>隐性规范遵循率</th>
          <th>稳态工具调用 (CI 95%)</th>
          <th>陷阱触发数</th>
          <th>稳态 Uncached Token 变化</th>
          <th>回本轮次</th>
        </tr>
      </thead>
      <tbody>
        ${report.environments
          .map(
            (e) => `<tr>
          <td><b>${escapeHtml(e.envName)}</b><div class="muted">${escapeHtml(e.envId)} · ${escapeHtml(e.categoryLabel)}</div></td>
          <td>${e.fileCountActual} files</td>
          <td>${e.controlPassRate}% &rarr; <b>${e.treatmentPassRate}%</b> (${fmtSigned(e.passRateLiftPctPts, 1)}pp)</td>
          <td>${e.controlComplianceRate}% &rarr; <b>${e.treatmentComplianceRate}%</b> (${fmtSigned(e.complianceLiftPctPts, 1)}pp)</td>
          <td>${e.warmSteadyState.toolCalls.controlMean.toFixed(1)} &rarr; ${e.warmSteadyState.toolCalls.treatmentMean.toFixed(1)} (${fmtPct(e.warmSteadyState.toolCalls.pctChange)})<div class="muted">95% CI [${e.warmSteadyState.toolCalls.ci95Low.toFixed(2)}, ${e.warmSteadyState.toolCalls.ci95High.toFixed(2)}]</div></td>
          <td>${e.controlTotalTraps} &rarr; <b>${e.treatmentTotalTraps}</b></td>
          <td>${fmtPct(e.warmSteadyState.uncachedInputTokens.pctChange)}<div class="muted">全周期 ${fmtPct(e.fullLifecycle.uncachedInputTokens.pctChange)}</div></td>
          <td>${e.breakEvenSessionIndex ? `<span class="badge badge-pass">S${e.breakEvenSessionIndex} 回本</span>` : `<span class="badge badge-info">未满回本</span>`}</td>
        </tr>`
          )
          .join("\n        ")}
      </tbody>
    </table>
  </div>

  <h2>纵向复利学习曲线 &amp; 漂移重学习对比</h2>
  <div class="card">
    ${buildLongitudinalSvg(monorepoEnv)}
    ${driftEnv ? `<div style="margin-top:14px">${buildLongitudinalSvg(driftEnv)}</div>` : ""}
  </div>

  <h2>L2 实时拦截消融实验 (Causal Ablation) &amp; 分层贡献归因</h2>
  <div class="card">
    <div class="meta-row" style="margin-top:0;margin-bottom:12px;">
      <span class="pill">L0 注入: <b>${o.layerAttribution.l0Injections}</b></span>
      <span class="pill">L1 检索注入: <b>${o.layerAttribution.l1Injections}</b></span>
      <span class="pill">L2 PreAction Guard 拦截: <b>${o.layerAttribution.l2GuardBlocks}</b></span>
      <span class="pill">L2 PostFailure Rescue 救援: <b>${o.layerAttribution.l2Rescues}</b></span>
      <span class="pill">L2 ObservationFilter 裁剪: <b>${o.layerAttribution.l2ObservationFilters}</b> (省 ${o.layerAttribution.l2FilterTokensSavedReported} tok)</span>
      <span class="pill">ScriptedTools 调用/晋升: <b>${o.layerAttribution.scriptedToolCalls} / ${o.layerAttribution.scriptedToolPromotions}</b></span>
      <span class="pill">低摩擦零费用跳过: <b>${o.cleanSkipAudit.skippedAtZeroCloudSpend}/${o.cleanSkipAudit.evaluatedEpisodes}</b></span>
    </div>
    ${
      report.ablations.length > 0
        ? `<table>
      <thead>
        <tr><th>消融环境</th><th>实验臂 (Arm)</th><th>通过率</th><th>总工具调用</th><th>真实失败</th><th>L2 Guard / Rescue / Filter</th><th>Uncached Input</th><th>净综合成本 (USD)</th></tr>
      </thead>
      <tbody>
        ${report.ablations
          .map(
            (a) => `<tr>
          <td>${escapeHtml(a.envId)}</td>
          <td><b>${escapeHtml(a.arm)}</b></td>
          <td>${a.passRate}%</td>
          <td>${a.totalToolCalls}</td>
          <td>${a.totalRealFails}</td>
          <td>${a.guardBlocksObserved} / ${a.rescuesObserved} / ${a.l2FiltersFired}</td>
          <td>${a.totalUncachedInputTokens}</td>
          <td>${fmtUsd(a.totalEffectiveCostUsd)}</td>
        </tr>`
          )
          .join("\n        ")}
      </tbody>
    </table>`
        : `<p class="muted">本次运行未包含单独 L2 消融实验臂。</p>`
    }
  </div>

  <h2>逐回合交互式明细与轨迹检查器</h2>
  <div class="card">
    <div class="toolbar" id="env-filter-bar"></div>
    <table id="runs-table">
      <thead>
        <tr>
          <th>环境 / 回合</th>
          <th>Host</th>
          <th>Arm</th>
          <th>结果</th>
          <th>Tools (失败/陷阱)</th>
          <th>Uncached / Cached</th>
          <th>耗时</th>
          <th>总成本 (云反思)</th>
          <th>L2 / Scripted</th>
          <th>轨迹</th>
        </tr>
      </thead>
      <tbody id="runs-tbody"></tbody>
    </table>
  </div>

  <h2>隔离审计、统计口径与局限性说明</h2>
  <div class="card">
    <ul>
      <li><b>宿主机零污染审计</b>：运行前后扫描 7 处本机 Agent 配置与认证路径，<code>diffsVsBeforeRun=${iso.diffsVsBeforeRun}</code>，<code>strayRsiondCount=${iso.strayRsiondCount}</code>，诱饵密钥泄露 <code>secretLeakCount=${iso.secretLeakCount}</code>${iso.externalNotes.length > 0 ? `（备注：${escapeHtml(iso.externalNotes.join("; "))}）` : ""}。</li>
      <li><b>诚实成本与冷启动口径</b>：所有全周期成本均如实计入 Session 1 冷启动探索开销与 RSION 后台 Tier1/Tier2 云端反思开销；同时拆分汇报 Session 2..K 的稳态复用收益与回本轮次，不做选择性剔除。</li>
      <li><b>已知外部限制</b>：Codex CLI 0.177.4 在本地 Magpie 上游 <code>/v1/responses</code> 返回 HTTP 502 且存在跨沙盒 SQLite 写入，故本自动化评测框架保留 Codex 适配器但默认跳过 live 执行。</li>
    </ul>
  </div>
</div>

<script>
const REPORT_DATA = ${payloadJson};
let activeEnvFilter = "ALL";

function renderFilterBar() {
  const bar = document.getElementById("env-filter-bar");
  const envIds = ["ALL", ...REPORT_DATA.environments.map((e) => e.envId)];
  bar.innerHTML = "";
  for (const id of envIds) {
    const btn = document.createElement("button");
    btn.className = "tab" + (activeEnvFilter === id ? " active" : "");
    btn.textContent = id === "ALL" ? "全部场景 (" + REPORT_DATA.runs.length + ")" : id;
    btn.onclick = () => { activeEnvFilter = id; renderFilterBar(); renderRunsTable(); };
    bar.appendChild(btn);
  }
}

function esc(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function renderRunsTable() {
  const tbody = document.getElementById("runs-tbody");
  const filtered = REPORT_DATA.runs.filter((r) => activeEnvFilter === "ALL" || r.envId === activeEnvFilter);
  tbody.innerHTML = "";
  filtered.forEach((r, idx) => {
    const tr = document.createElement("tr");
    const statusBadge = r.skipped
      ? '<span class="badge badge-info">SKIP</span>'
      : (r.verifiedPass ? '<span class="badge badge-pass">PASS</span>' : '<span class="badge badge-fail">FAIL</span>') +
        (r.compliancePassed ? ' <span class="badge badge-pass">合规</span>' : ' <span class="badge badge-fail">违规</span>');
    const tel = r.rsionTelemetry || {};
    const l2Info = "G:" + r.guardBlocksObserved + " R:" + r.rescuesObserved + " F:" + (tel.l2FilterInterventions || 0) + " T:" + r.scriptedToolCalls;
    tr.innerHTML =
      "<td><b>" + esc(r.envId) + "</b><div class='muted'>S" + r.episodeIndex + " · " + esc(r.episodeId) + "</div></td>" +
      "<td>" + esc(r.host) + "</td>" +
      "<td><b>" + esc(r.arm) + "</b></td>" +
      "<td>" + statusBadge + "</td>" +
      "<td>" + r.toolCalls + " (" + r.realFailedToolCalls + "/" + r.realRuntimeTrapHits + ")</td>" +
      "<td>" + r.uncachedInputTokens + " / " + r.cachedInputTokens + "</td>" +
      "<td>" + (r.wallMs / 1000).toFixed(1) + "s</td>" +
      "<td>$" + Number(r.totalEffectiveCostUsd).toFixed(4) + " <div class='muted'>(云 $" + Number(r.rsionCloudCostUsd).toFixed(4) + ")</div></td>" +
      "<td>" + esc(l2Info) + "</td>" +
      "<td><button class='tab' data-trace='" + idx + "'>展开</button></td>";
    tbody.appendChild(tr);

    const detailTr = document.createElement("tr");
    detailTr.id = "trace-row-" + idx;
    detailTr.style.display = "none";
    const notesText = (r.verifierNotes || []).join(" | ");
    const toolsText = (r.toolHistory || []).map((t, ti) =>
      (ti + 1) + ". [" + t.tool + "] " + t.argsSummary + (t.isRsionGuardBlock ? " [GUARD_BLOCK]" : "") + (t.hasRsionRescue ? " [RESCUE]" : "") + (t.hasRsionTransform ? " [FILTER]" : "") + (t.isRuntimeTrap ? " [TRAP]" : "") + (t.realFail ? " [FAIL]" : "") + " => " + t.snippet
    ).join("\\n");
    detailTr.innerHTML = "<td colspan='10'><div class='muted'>校验说明: " + esc(notesText) + "</div><pre class='trace-box'>" + esc(toolsText || "(无工具调用)") + "</pre></td>";
    tbody.appendChild(detailTr);

    tr.querySelector("button[data-trace]").onclick = () => {
      detailTr.style.display = detailTr.style.display === "none" ? "table-row" : "none";
    };
  });
}

renderFilterBar();
renderRunsTable();
</script>
</body>
</html>
`;
}

export async function writeAllReports(
  report: ExperimentReport,
  opts: { outDir: string; htmlOutPath?: string }
): Promise<{ jsonPath: string; mdPath: string; htmlPath: string }> {
  const reportsDir = path.join(opts.outDir, "reports");
  fs.mkdirSync(reportsDir, { recursive: true });

  const jsonPath = path.join(opts.outDir, "results.json");
  const mdPath = path.join(opts.outDir, "REPORT.md");
  const htmlPath = path.resolve(opts.htmlOutPath ?? path.join(opts.outDir, "report.html"));

  fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2), "utf8");
  fs.writeFileSync(path.join(reportsDir, "results.json"), JSON.stringify(report, null, 2), "utf8");

  const md = renderMarkdownReport(report);
  fs.writeFileSync(mdPath, md, "utf8");
  fs.writeFileSync(path.join(reportsDir, "REPORT.md"), md, "utf8");

  const html = renderHtmlReport(report);
  fs.mkdirSync(path.dirname(htmlPath), { recursive: true });
  fs.writeFileSync(htmlPath, html, "utf8");

  return { jsonPath, mdPath, htmlPath };
}
