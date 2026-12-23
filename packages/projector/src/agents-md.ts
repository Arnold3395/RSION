import fs from "node:fs";
import path from "node:path";
import { writeAtomic } from "@rsion/storage";
import { estimateTokens, type DualLayerAsset } from "@rsion/uhal";

export const AGENTS_MD_FENCE_END = "<!-- RSION:END -->";
const AGENTS_MD_FENCE_RE =
  /<!-- RSION:START(?:\s+v\d+\s+project=[^\s>]+)? -->[\s\S]*?<!-- RSION:END -->/;

export interface AgentsMdProjectionOptions {
  readonly projectId: string;
  readonly assets: readonly DualLayerAsset[];
  /** Only create `AGENTS.md` from scratch when L2/Codex projection is explicitly enabled (TECH_SPEC §3.5(2)). */
  readonly createIfMissing?: boolean;
  /** Optional custom L0 summary markdown override; if omitted, rendered deterministically from eligible assets. */
  readonly l0SummaryOverride?: string;
  /** Token budget cap for the projected L0 section (default 800 tokens). */
  readonly maxTokens?: number;
}

export interface AgentsMdProjectionResult {
  readonly filePath: string;
  readonly exists: boolean;
  readonly updated: boolean;
  readonly createdAgentsMd: boolean;
}

function detectEol(content: string): "\r\n" | "\n" {
  return content.includes("\r\n") ? "\r\n" : "\n";
}

/** Renders compact L0 Project Brain markdown from non-restricted, non-muted active/proven assets. */
export function renderAgentsMdProjectBrain(
  assets: readonly DualLayerAsset[],
  maxTokens = 800
): string {
  const eligible = assets.filter(
    (a) =>
      !a.muted &&
      a.policyKey.sensitivityTier !== "restricted" &&
      (a.status === "active" || a.status === "proven" || a.status === "scripted_tool")
  );

  const preferences = eligible
    .filter((a) => a.portableCore.kind === "playbook_delta" && a.portableCore.entryKind === "user_preference")
    .sort((a, b) => {
      const pA = a.portableCore.kind === "playbook_delta" ? a.portableCore.priority : 50;
      const pB = b.portableCore.kind === "playbook_delta" ? b.portableCore.priority : 50;
      return (a.pinned === b.pinned ? 0 : a.pinned ? -1 : 1) || pB - pA || b.confidence - a.confidence;
    });

  const invariants = eligible
    .filter((a) => a.portableCore.kind === "playbook_delta" && a.portableCore.entryKind === "empirical_invariant")
    .sort((a, b) => {
      const pA = a.portableCore.kind === "playbook_delta" ? a.portableCore.priority : 50;
      const pB = b.portableCore.kind === "playbook_delta" ? b.portableCore.priority : 50;
      return (a.pinned === b.pinned ? 0 : a.pinned ? -1 : 1) || pB - pA || b.confidence - a.confidence;
    });

  const genes = eligible
    .filter((a) => a.portableCore.kind === "strategy_gene" && (a.pinned || a.status === "proven" || a.status === "active"))
    .sort((a, b) => (a.pinned === b.pinned ? 0 : a.pinned ? -1 : 1) || b.confidence - a.confidence);

  const skills = eligible
    .filter((a) => a.portableCore.kind === "procedural_skill")
    .sort((a, b) => (a.pinned === b.pinned ? 0 : a.pinned ? -1 : 1) || b.confidence - a.confidence);

  const sections: string[] = [];
  let usedTokens = 30; // heading & markers overhead

  const appendSection = (heading: string, lines: string[]): void => {
    if (lines.length === 0) return;
    const kept: string[] = [];
    const hTok = estimateTokens(`${heading}\n`);
    if (usedTokens + hTok > maxTokens) return;
    let secTok = hTok;
    for (const line of lines) {
      const t = estimateTokens(`${line}\n`);
      if (usedTokens + secTok + t > maxTokens) break;
      kept.push(line);
      secTok += t;
    }
    if (kept.length > 0) {
      sections.push(`${heading}\n${kept.join("\n")}`);
      usedTokens += secTok;
    }
  };

  appendSection(
    "### Preferences",
    preferences.map((a) => `- ${a.portableCore.kind === "playbook_delta" ? a.portableCore.statement : a.slug}`)
  );
  appendSection(
    "### Verified Project Invariants",
    invariants.map((a) => `- ${a.portableCore.kind === "playbook_delta" ? a.portableCore.statement : a.slug}`)
  );
  appendSection(
    "### Top Pitfalls & Guardrails",
    genes.slice(0, 8).map((a) =>
      a.portableCore.kind === "strategy_gene"
        ? `- **${a.portableCore.title}**: ${a.portableCore.actionPolicy.rule}`
        : `- ${a.slug}`
    )
  );
  appendSection(
    "### Projected Skills",
    skills.slice(0, 12).map((a) =>
      a.portableCore.kind === "procedural_skill"
        ? `- \`rsion-${a.portableCore.slug}\` — ${a.portableCore.description}`
        : `- \`rsion-${a.slug}\``
    )
  );

  if (sections.length === 0) {
    return "_No active RSION project memory projected yet._";
  }
  return sections.join("\n\n");
}

function buildFencedBlock(projectId: string, body: string, eol: "\r\n" | "\n"): string {
  const startMarker = `<!-- RSION:START v1 project=${projectId} -->`;
  const normalizedBody = body.replace(/\r?\n/g, eol);
  return [
    startMarker,
    "## Project Brain (Managed by RSION — Do Not Edit Inside Fence)",
    "",
    normalizedBody,
    AGENTS_MD_FENCE_END
  ].join(eol);
}

/**
 * Updates or creates the managed `<!-- RSION:START ... --> ... <!-- RSION:END -->` fence
 * in `<workspaceRoot>/AGENTS.md` using atomic writes, preserving all user content byte-for-byte
 * and respecting the file's existing CRLF/LF line endings.
 */
export function projectAgentsMd(
  workspaceRoot: string,
  options: AgentsMdProjectionOptions
): AgentsMdProjectionResult {
  const filePath = path.join(workspaceRoot, "AGENTS.md");
  const exists = fs.existsSync(filePath);

  if (!exists && !options.createIfMissing) {
    return {
      filePath,
      exists: false,
      updated: false,
      createdAgentsMd: false
    };
  }

  const body =
    options.l0SummaryOverride !== undefined
      ? options.l0SummaryOverride
      : renderAgentsMdProjectBrain(options.assets, options.maxTokens ?? 800);

  if (!exists) {
    const eol = "\n";
    const content = `${buildFencedBlock(options.projectId, body, eol)}${eol}`;
    writeAtomic(filePath, content);
    return {
      filePath,
      exists: true,
      updated: true,
      createdAgentsMd: true
    };
  }

  const existing = fs.readFileSync(filePath, "utf8");
  const eol = detectEol(existing);
  const fencedBlock = buildFencedBlock(options.projectId, body, eol);

  let next: string;
  if (AGENTS_MD_FENCE_RE.test(existing)) {
    next = existing.replace(AGENTS_MD_FENCE_RE, () => fencedBlock);
  } else if (existing.length === 0) {
    next = `${fencedBlock}${eol}`;
  } else {
    const withoutTrailingNewlines = existing.replace(/(?:\r?\n)+$/, "");
    next = `${withoutTrailingNewlines}${eol}${eol}${fencedBlock}${eol}`;
  }

  const updated = next !== existing;
  if (updated) {
    writeAtomic(filePath, next);
  }

  return {
    filePath,
    exists: true,
    updated,
    createdAgentsMd: false
  };
}

/**
 * Removes ONLY the RSION managed fence from `AGENTS.md`, preserving all user content outside it.
 * If `deleteIfCreatedByRsion === true` and no user content remains, deletes `AGENTS.md`.
 */
export function removeAgentsMdFence(
  workspaceRoot: string,
  deleteIfCreatedByRsion = false
): { readonly removed: boolean; readonly deletedFile: boolean; readonly filePath: string } {
  const filePath = path.join(workspaceRoot, "AGENTS.md");
  if (!fs.existsSync(filePath)) {
    return { removed: false, deletedFile: false, filePath };
  }

  const existing = fs.readFileSync(filePath, "utf8");
  if (!AGENTS_MD_FENCE_RE.test(existing)) {
    return { removed: false, deletedFile: false, filePath };
  }

  const eol = detectEol(existing);
  const stripped = existing
    .replace(
      /(?:\r?\n)*<!-- RSION:START(?:\s+v\d+\s+project=[^\s>]+)? -->[\s\S]*?<!-- RSION:END -->(?:\r?\n)?/,
      eol
    )
    .replace(/^\r?\n+/, "");

  if (stripped.trim().length === 0 && deleteIfCreatedByRsion) {
    fs.rmSync(filePath, { force: true });
    return { removed: true, deletedFile: true, filePath };
  }

  const finalContent =
    stripped.trim().length === 0 ? "" : `${stripped.replace(/(?:\r?\n)+$/, "")}${eol}`;
  writeAtomic(filePath, finalContent);
  return { removed: true, deletedFile: false, filePath };
}
