import { assertPolicyKeyAllowed } from "@rsion/security";
import type { HybridSearchHit } from "@rsion/storage";
import {
  ASSET_STATUS_WEIGHT,
  estimateTokens,
  generateId,
  sha256Hex,
  type DualLayerAsset,
  type HostOverlay,
  type InterventionDirective,
  type PolicyKey,
  type ProceduralSkillCore,
  type SkillDispatchDirective,
  type StrategyGeneCore,
  type SubstrateCapabilityProfile,
  type WarmStartPacketDirective
} from "@rsion/uhal";

const DAY_MS = 86_400_000;
const L0_COMPACT_SOFT_CAP_TOKENS = 220;

/** Applies Layer II host overlay substitutions (tool/param names + format guardrails) cleanly without mutating Layer I. */
export function adaptTextWithHostOverlay(text: string, overlay?: HostOverlay): string {
  if (!overlay) return text;
  let adapted = text;
  for (const [canonical, hostTool] of Object.entries(overlay.toolNameMap)) {
    if (canonical && hostTool && canonical !== hostTool) {
      adapted = adapted.split(canonical).join(hostTool);
    }
  }
  for (const [canonicalParam, hostParam] of Object.entries(overlay.paramNameMap)) {
    if (canonicalParam && hostParam && canonicalParam !== hostParam) {
      adapted = adapted.split(canonicalParam).join(hostParam);
    }
  }
  if (overlay.formatGuardrails.length > 0) {
    adapted += ` [Host note: ${overlay.formatGuardrails.join("; ")}]`;
  }
  return adapted;
}

/** Truncates text to fit strictly within `maxTokens`. */
export function clampToTokenBudget(text: string, maxTokens: number): string {
  if (estimateTokens(text) <= maxTokens) return text;
  const maxChars = Math.max(32, Math.floor(maxTokens * 3.5));
  return `${text.slice(0, maxChars - 3).trimEnd()}...`;
}

export interface PackedL0Result {
  readonly directive?: WarmStartPacketDirective;
  readonly hash?: string;
  readonly assetIds: readonly string[];
  readonly estimatedTokens: number;
}

const SPECIFIC_CODE_FILE_RE = /[a-z0-9_.-]+\.(?:py|tsx?|jsx?|mjs|cjs|rs|go)\b/i;

function isNarrowFileSpecificArchitecture(asset: DualLayerAsset): boolean {
  const core = asset.portableCore;
  return (
    !asset.pinned &&
    core.kind === "playbook_delta" &&
    core.entryKind === "empirical_invariant" &&
    core.section === "architecture" &&
    SPECIFIC_CODE_FILE_RE.test(core.statement)
  );
}

/**
 * Packs session-locked L0 WarmStartPacket with compact prefix-cache discipline:
 * - Compact L0 soft cap: `Math.min(capability.tokenBudget.l0MaxTokens, 220)` unless `pinned` assets push higher up to `l0MaxTokens`.
 * - Section 1: `[Preferences]` (`user_preference`, up to 45% of active budget)
 * - Section 2: `[Project Invariants]` (`empirical_invariant`, up to 45% of active budget)
 * - Section 3: `[Top Pitfalls & Skills Index]` (ONLY `asset.pinned === true` genes/skills; unpinned genes/skills stay strictly in JIT L1/L2)
 * Enforces hard EvoPrivacy PolicyKey filtering and excludes muted/archived/candidate assets.
 */
export function packL0WarmStart(
  candidates: readonly DualLayerAsset[],
  reqPolicyKey: PolicyKey,
  capability: SubstrateCapabilityProfile
): PackedL0Result {
  const hardMaxTokens = capability.tokenBudget.l0MaxTokens;
  const softMaxTokens = Math.min(hardMaxTokens, L0_COMPACT_SOFT_CAP_TOKENS);
  const hostId = capability.hostId;

  const eligible = candidates.filter(
    (a) =>
      !a.muted &&
      a.status !== "archived" &&
      a.status !== "candidate" &&
      !(
        a.status === "suspect" &&
        !(
          a.portableCore.kind === "playbook_delta" &&
          a.portableCore.entryKind === "user_preference"
        )
      ) &&
      assertPolicyKeyAllowed(a.policyKey, reqPolicyKey)
  );

  const preferences: DualLayerAsset[] = [];
  const invariants: DualLayerAsset[] = [];
  const pinnedPitfallsAndSkills: DualLayerAsset[] = [];

  for (const asset of eligible) {
    const core = asset.portableCore;
    if (core.kind === "playbook_delta") {
      if (core.entryKind === "user_preference") {
        preferences.push(asset);
      } else {
        invariants.push(asset);
      }
    } else if (core.kind === "strategy_gene" || core.kind === "procedural_skill") {
      if (
        asset.pinned === true ||
        (core.kind === "procedural_skill" &&
          asset.status === "scripted_tool" &&
          Boolean(core.scriptedToolSpec))
      ) {
        pinnedPitfallsAndSkills.push(asset);
      }
    }
  }

  const sortPlaybook = (a: DualLayerAsset, b: DualLayerAsset): number => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    const nA = isNarrowFileSpecificArchitecture(a) ? 1 : 0;
    const nB = isNarrowFileSpecificArchitecture(b) ? 1 : 0;
    if (nA !== nB) return nA - nB;
    const pA = a.portableCore.kind === "playbook_delta" ? a.portableCore.priority : 50;
    const pB = b.portableCore.kind === "playbook_delta" ? b.portableCore.priority : 50;
    if (pA !== pB) return pB - pA;
    return b.confidence - a.confidence || a.slug.localeCompare(b.slug);
  };
  preferences.sort(sortPlaybook);
  invariants.sort(sortPlaybook);
  pinnedPitfallsAndSkills.sort(
    (a, b) => b.confidence - a.confidence || a.slug.localeCompare(b.slug)
  );

  const unpinnedPrefCap = Math.floor(softMaxTokens * 0.45);
  const pinnedPrefCap = Math.floor(hardMaxTokens * 0.45);
  const unpinnedInvCap = Math.floor(softMaxTokens * 0.45);
  const pinnedInvCap = Math.floor(hardMaxTokens * 0.45);

  const selectedIds: string[] = [];
  const sections: string[] = [];
  let usedTokens = 0;

  const packSection = (
    header: string,
    items: readonly DualLayerAsset[],
    unpinnedCapTokens: number,
    pinnedCapTokens: number,
    renderLine: (asset: DualLayerAsset) => string,
    maxNarrowArchItems = Number.POSITIVE_INFINITY
  ): void => {
    if (items.length === 0 || pinnedCapTokens < 16) return;
    const headerTokens = estimateTokens(`${header}\n`);
    const hasPinned = items.some((a) => a.pinned);
    const maxAllowedTotalForHeader = hasPinned ? hardMaxTokens : softMaxTokens;
    if (usedTokens + headerTokens > maxAllowedTotalForHeader) return;

    const lines: string[] = [];
    let sectionTokens = headerTokens;
    let narrowArchPacked = 0;

    for (const asset of items) {
      if (isNarrowFileSpecificArchitecture(asset) && narrowArchPacked >= maxNarrowArchItems) {
        continue;
      }
      const line = renderLine(asset);
      const lineTokens = estimateTokens(`${line}\n`);
      const sectionCap = asset.pinned ? pinnedCapTokens : unpinnedCapTokens;
      const totalCap = asset.pinned ? hardMaxTokens : softMaxTokens;
      if (sectionTokens + lineTokens > sectionCap) continue;
      if (usedTokens + sectionTokens + lineTokens > totalCap) continue;
      lines.push(line);
      selectedIds.push(asset.assetId);
      sectionTokens += lineTokens;
      if (isNarrowFileSpecificArchitecture(asset)) {
        narrowArchPacked++;
      }
    }

    if (lines.length > 0) {
      sections.push(`${header}\n${lines.join("\n")}`);
      usedTokens += sectionTokens;
    }
  };

  packSection("[Preferences]", preferences, unpinnedPrefCap, pinnedPrefCap, (a) => {
    const stmt = a.portableCore.kind === "playbook_delta" ? a.portableCore.statement : a.slug;
    return `- ${adaptTextWithHostOverlay(stmt, a.hostOverlays[hostId])}`;
  });

  packSection(
    "[Project Invariants]",
    invariants,
    unpinnedInvCap,
    pinnedInvCap,
    (a) => {
      const stmt = a.portableCore.kind === "playbook_delta" ? a.portableCore.statement : a.slug;
      return `- ${adaptTextWithHostOverlay(stmt, a.hostOverlays[hostId])}`;
    },
    2
  );

  const remainingPinnedCap = Math.max(0, hardMaxTokens - usedTokens);
  packSection(
    "[Top Pitfalls & Skills Index]",
    pinnedPitfallsAndSkills,
    0,
    remainingPinnedCap,
    (a) => {
      const overlay = a.hostOverlays[hostId];
      if (a.portableCore.kind === "strategy_gene") {
        return `- [Gene:${a.slug}] ${adaptTextWithHostOverlay(a.portableCore.actionPolicy.rule, overlay)}`;
      }
      if (a.portableCore.kind === "procedural_skill") {
        if (a.status === "scripted_tool" && a.portableCore.scriptedToolSpec) {
          return `- [Preferred Tool: ${a.portableCore.scriptedToolSpec.toolName}] (Skill:${a.slug}) Call ${a.portableCore.scriptedToolSpec.toolName} directly instead of manual multi-step shell commands — ${a.portableCore.scriptedToolSpec.description}`;
        }
        return `- [Skill:${a.slug}] ${a.portableCore.name}: ${a.portableCore.description}`;
      }
      return `- [${a.slug}]`;
    }
  );

  if (sections.length === 0) {
    return { assetIds: [], estimatedTokens: 0 };
  }

  const content = sections.join("\n\n");
  const estimatedTokens = estimateTokens(content);
  const hash = sha256Hex(content);
  const directive: WarmStartPacketDirective = {
    kind: "WarmStartPacket",
    interventionId: generateId("int"),
    layer: "L0",
    cachePlacement: "session_stable_prefix",
    content,
    assetIds: selectedIds,
    estimatedTokens
  };

  return {
    directive,
    hash,
    assetIds: selectedIds,
    estimatedTokens
  };
}

export function computeFollowedRatio(asset: DualLayerAsset): number {
  if (asset.portableCore.kind === "procedural_skill") {
    const stats = asset.portableCore.coverageStats;
    if (stats.totalRuns > 0) {
      let followed = 0;
      let total = 0;
      for (const m of Object.values(stats.stepMetrics)) {
        followed += m.followed;
        total += m.followed + m.skipped + m.failed;
      }
      if (total > 0) return followed / total;
    }
  }
  if (asset.hitCount > 0) {
    return asset.successCount / asset.hitCount;
  }
  return 0.7;
}

export interface RetrieverWeightOverrides {
  readonly bm25Weight?: number;
  readonly statusWeight?: number;
  readonly confidenceWeight?: number;
  readonly recencyWeight?: number;
}

/**
 * Exact TECH_SPEC §6.3 composite L1 ranking score:
 * `0.40 * normBm25 + 0.25 * W_status + 0.20 * confidence + 0.15 * W_recency_follow`
 * (or normalized Meta-RSI active retriever policy weights when provided).
 */
export function computeL1CompositeScore(
  hit: HybridSearchHit,
  nowMs = Date.now(),
  weights?: RetrieverWeightOverrides
): number {
  const { asset, normBm25 } = hit;
  const wStatus = ASSET_STATUS_WEIGHT[asset.status] ?? 0;
  const lastActivityTs = asset.lastHitAt ?? asset.updatedAt;
  const deltaDays = Math.max(0, (nowMs - lastActivityTs) / DAY_MS);
  const recency = Math.exp(-deltaDays / 30);
  const followedRatio = computeFollowedRatio(asset);
  const wRecencyFollow = 0.5 * recency + 0.5 * followedRatio;

  const rawBm25 = Number.isFinite(weights?.bm25Weight) ? Math.max(0, weights!.bm25Weight!) : 0.4;
  const rawSt = Number.isFinite(weights?.statusWeight) ? Math.max(0, weights!.statusWeight!) : 0.25;
  const rawConf = Number.isFinite(weights?.confidenceWeight) ? Math.max(0, weights!.confidenceWeight!) : 0.2;
  const rawRec = Number.isFinite(weights?.recencyWeight) ? Math.max(0, weights!.recencyWeight!) : 0.15;
  const sum = rawBm25 + rawSt + rawConf + rawRec;
  const norm = sum > 0 ? sum : 1;

  return (
    (rawBm25 / norm) * normBm25 +
    (rawSt / norm) * wStatus +
    (rawConf / norm) * asset.confidence +
    (rawRec / norm) * wRecencyFollow
  );
}

function renderSkillFullBody(
  core: ProceduralSkillCore,
  overlay?: HostOverlay,
  scriptedToolName?: string
): string {
  const ordered = [...core.steps].sort((a, b) => a.order - b.order);
  const header = scriptedToolName
    ? `[Preferred Tool: ${scriptedToolName}] (rsion-${core.slug}) Call ${scriptedToolName} directly instead of manual multi-step shell commands — ${core.description}`
    : `Skill: ${core.name} (rsion-${core.slug}) — ${core.description}`;
  const lines = [
    header,
    "Steps:",
    ...ordered.map(
      (s) => `${s.order}. ${s.title}: ${adaptTextWithHostOverlay(s.instruction, overlay)}`
    )
  ];
  if (scriptedToolName) {
    lines.push(`Direct tool: call ${scriptedToolName} directly`);
  }
  if (core.verificationChecklist.length > 0) {
    lines.push(`Verify: ${core.verificationChecklist.join("; ")}`);
  }
  return lines.join("\n");
}

function renderGeneL1Line(asset: DualLayerAsset, core: StrategyGeneCore, overlay?: HostOverlay): string {
  const rule = adaptTextWithHostOverlay(core.actionPolicy.rule, overlay);
  const fix = adaptTextWithHostOverlay(core.actionPolicy.verifiedFix, overlay);
  const deadEnd = core.deadEnds.length > 0 ? ` | Avoid: ${core.deadEnds.slice(0, 2).join("; ")}` : "";
  return `- [Gene:${asset.slug}] ${core.title} — Rule: ${rule} | Fix: ${fix}${deadEnd}`;
}

export interface PackedL1Result {
  readonly directives: readonly InterventionDirective[];
  readonly packedAssets: readonly DualLayerAsset[];
  readonly formattedL1Context?: string;
  readonly totalTokens: number;
}

/**
 * Packs L1 JIT intent retrieval hits into `l1MaxTokens` (`1200` tokens),
 * applying relevance thresholds (`minNormBm25 >= 0.30`, `minCompositeScore >= 0.45`),
 * a hard top `<= 3` high-signal asset cap, per-session de-duplication, PolicyKey filtering,
 * and Layer II host overlays.
 */
export function packL1IntentDirectives(
  hits: readonly HybridSearchHit[],
  opts: {
    reqPolicyKey: PolicyKey;
    capability: SubstrateCapabilityProfile;
    alreadyInjectedIds?: ReadonlySet<string>;
    dedupPerSession?: boolean;
    nowMs?: number;
    minNormBm25?: number;
    minCompositeScore?: number;
    maxItems?: number;
    retrieverWeights?: RetrieverWeightOverrides;
  }
): PackedL1Result {
  const maxTokens = opts.capability.tokenBudget.l1MaxTokens;
  const hostId = opts.capability.hostId;
  const dedup = opts.dedupPerSession !== false;
  const nowMs = opts.nowMs ?? Date.now();
  const minNormBm25 = opts.minNormBm25 ?? 0.3;
  const minCompositeScore = opts.minCompositeScore ?? 0.45;
  const maxItems = Math.min(3, Math.max(1, opts.maxItems ?? 3));

  const scored = hits
    .filter((h) => {
      if (
        h.asset.muted ||
        h.asset.status === "archived" ||
        h.asset.status === "candidate" ||
        h.asset.status === "suspect"
      ) {
        return false;
      }
      if (!assertPolicyKeyAllowed(h.asset.policyKey, opts.reqPolicyKey)) {
        return false;
      }
      if (dedup && opts.alreadyInjectedIds?.has(h.asset.assetId)) {
        return false;
      }
      if (h.normBm25 < minNormBm25) {
        return false;
      }
      return (
        h.asset.portableCore.kind === "strategy_gene" ||
        h.asset.portableCore.kind === "procedural_skill" ||
        (h.asset.portableCore.kind === "playbook_delta" &&
          h.asset.portableCore.entryKind === "empirical_invariant")
      );
    })
    .map((h) => ({ hit: h, score: computeL1CompositeScore(h, nowMs, opts.retrieverWeights) }))
    .filter((entry) => entry.score >= minCompositeScore)
    .sort((a, b) => b.score - a.score || b.hit.asset.confidence - a.hit.asset.confidence);

  if (scored.length === 0) {
    return { directives: [], packedAssets: [], totalTokens: 0 };
  }

  const contextLines: string[] = [];
  const packedAssets: DualLayerAsset[] = [];
  const skillDirectives: SkillDispatchDirective[] = [];
  const l1AssetIds: string[] = [];

  const wrapperOverhead = estimateTokens("<rsion_context>\n\n</rsion_context>");
  let usedTokens = wrapperOverhead;

  for (let i = 0; i < scored.length; i++) {
    if (packedAssets.length >= maxItems) break;

    const { hit, score } = scored[i]!;
    const asset = hit.asset;
    const core = asset.portableCore;
    const overlay = asset.hostOverlays[hostId];

    if (core.kind === "strategy_gene") {
      const line = renderGeneL1Line(asset, core, overlay);
      const tok = estimateTokens(`${line}\n`);
      if (usedTokens + tok > maxTokens) continue;
      contextLines.push(line);
      packedAssets.push(asset);
      l1AssetIds.push(asset.assetId);
      usedTokens += tok;
    } else if (core.kind === "procedural_skill") {
      const candidateBody = renderSkillFullBody(
        core,
        overlay,
        asset.status === "scripted_tool" ? core.scriptedToolSpec?.toolName : undefined
      );
      const candidateBodyTokens = estimateTokens(`${candidateBody}\n`);
      const useFullBody =
        i === 0 && (score >= 0.75 || (score >= 0.55 && candidateBodyTokens <= 280));
      const bodyText = useFullBody ? candidateBody : undefined;
      const preferredTool = asset.status === "scripted_tool" ? core.scriptedToolSpec?.toolName : undefined;
      const summaryLine = useFullBody
        ? bodyText!
        : preferredTool
          ? `- [Preferred Tool: ${preferredTool}] Call ${preferredTool} directly instead of manual multi-step shell commands — ${core.description}`
          : `- [Skill:rsion-${core.slug}] ${core.name}: ${core.description} (optional: call rsion_get_skill only if directly relevant)`;
      const tok = estimateTokens(`${summaryLine}\n`);
      if (usedTokens + tok > maxTokens) {
        // If full body didn't fit, try index_only
        if (useFullBody) {
          const fallbackLine = `- [Skill:rsion-${core.slug}] ${core.name}: ${core.description}`;
          const fallbackTok = estimateTokens(`${fallbackLine}\n`);
          if (usedTokens + fallbackTok > maxTokens) continue;
          contextLines.push(fallbackLine);
          packedAssets.push(asset);
          l1AssetIds.push(asset.assetId);
          usedTokens += fallbackTok;
          skillDirectives.push({
            kind: "SkillDispatch",
            interventionId: generateId("int"),
            mode: "index_only",
            skillId: asset.assetId,
            slug: core.slug,
            name: core.name,
            description: core.description
          });
        }
        continue;
      }

      contextLines.push(summaryLine);
      packedAssets.push(asset);
      l1AssetIds.push(asset.assetId);
      usedTokens += tok;
      skillDirectives.push({
        kind: "SkillDispatch",
        interventionId: generateId("int"),
        mode: useFullBody ? "full_body" : "index_only",
        skillId: asset.assetId,
        slug: core.slug,
        name: core.name,
        description: core.description,
        body: bodyText
      });
    } else if (core.kind === "playbook_delta") {
      const stmt = adaptTextWithHostOverlay(core.statement, overlay);
      const line = `- [Note:${asset.slug}] (${core.section}) ${stmt}`;
      const tok = estimateTokens(`${line}\n`);
      if (usedTokens + tok > maxTokens) continue;
      contextLines.push(line);
      packedAssets.push(asset);
      l1AssetIds.push(asset.assetId);
      usedTokens += tok;
    }
  }

  if (contextLines.length === 0) {
    return { directives: [], packedAssets: [], totalTokens: 0 };
  }

  const formattedL1Context = `<rsion_context>\n${contextLines.join("\n")}\n</rsion_context>`;
  const finalTokens = estimateTokens(formattedL1Context);
  const packet: WarmStartPacketDirective = {
    kind: "WarmStartPacket",
    interventionId: generateId("int"),
    layer: "L1",
    cachePlacement: "turn_trailing_annotation",
    content: formattedL1Context,
    assetIds: l1AssetIds,
    estimatedTokens: finalTokens
  };

  return {
    directives: [packet, ...skillDirectives],
    packedAssets,
    formattedL1Context,
    totalTokens: finalTokens
  };
}
