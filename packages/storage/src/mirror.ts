import fs from "node:fs";
import path from "node:path";
import { stringify as stringifyYaml } from "yaml";
import type { AssetRevision, DualLayerAsset, ProceduralSkillCore } from "@rsion/uhal";
import { getProjectMirrorPaths, writeAtomic } from "./paths.js";

export interface ProjectMirrorRecord {
  projectId: string;
  projectHash: string;
  resolverType: string;
  workspaceRoot?: string;
  subScope?: string;
  driftAnchors: Record<string, string>;
  projectionEnabled: boolean;
  paused: boolean;
  createdAt: number;
  updatedAt: number;
}

export function renderSkillMarkdown(asset: DualLayerAsset, core: ProceduralSkillCore): string {
  const fm = stringifyYaml({
    name: `rsion-${core.slug}`,
    description: core.description,
    metadata: {
      managed_by: "rsion",
      asset_id: asset.assetId,
      version: asset.version,
      status: asset.status,
      niche_bucket: asset.nicheBucket
    }
  }).trimEnd();

  const lines: string[] = [
    "---",
    fm,
    "---",
    "",
    `# ${core.name}`,
    "",
    core.description,
    "",
    "## When To Use",
    ...core.whenToUse.map((w) => `- ${w}`)
  ];

  if (core.preconditions.length > 0) {
    lines.push("", "## Preconditions", ...core.preconditions.map((p) => `- ${p}`));
  }

  lines.push("", "## Steps");
  const orderedSteps = [...core.steps].sort((a, b) => a.order - b.order);
  for (const step of orderedSteps) {
    lines.push("", `### ${step.order}. ${step.title} (\`${step.stepId}\`)`, step.instruction);
    if (step.expectedCheck) {
      lines.push(`- **Check**: ${step.expectedCheck}`);
    }
  }

  if (core.antiPatterns.length > 0) {
    lines.push("", "## Anti-Patterns", ...core.antiPatterns.map((a) => `- ${a}`));
  }

  lines.push("", "## Verification Checklist", ...core.verificationChecklist.map((v) => `- [ ] ${v}`));
  lines.push("");
  return lines.join("\n");
}

function renderPlaybookMarkdown(project: ProjectMirrorRecord, invariants: DualLayerAsset[]): string {
  const lines: string[] = [
    `# RSION Project Playbook (${project.projectId})`,
    "",
    "> Auto-maintained ACE incremental empirical invariants (verified by external outcomes).",
    "> User subjective preferences are stored separately in `preferences.yaml`.",
    ""
  ];

  const bySection = new Map<string, DualLayerAsset[]>();
  for (const a of invariants) {
    if (a.portableCore.kind !== "playbook_delta") continue;
    const sec = a.portableCore.section;
    const list = bySection.get(sec) ?? [];
    list.push(a);
    bySection.set(sec, list);
  }

  for (const [section, list] of [...bySection.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    lines.push(`## ${section}`);
    list.sort((a, b) => {
      const pA = a.portableCore.kind === "playbook_delta" ? a.portableCore.priority : 0;
      const pB = b.portableCore.kind === "playbook_delta" ? b.portableCore.priority : 0;
      return pB - pA;
    });
    for (const item of list) {
      if (item.portableCore.kind !== "playbook_delta") continue;
      lines.push(
        `- **[${item.slug} v${item.version}]** ${item.portableCore.statement} _(rationale: ${item.portableCore.rationale})_`
      );
    }
    lines.push("");
  }

  return lines.join("\n");
}

function removeStaleYamlFiles(dir: string, keepNames: ReadonlySet<string>): void {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir)) {
    if (!keepNames.has(entry)) {
      fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
    }
  }
}

/**
 * Mirrors project metadata and all assets to human-readable files under `~/.rsion/projects/<hash>/`.
 * IMPORTANT: Always invoke OUTSIDE any SQLite transaction (TECH_SPEC §3.1 / #7).
 */
export function syncProjectMirror(params: {
  rsionHome?: string;
  project: ProjectMirrorRecord;
  assets: readonly DualLayerAsset[];
  revisionsByAssetId?: ReadonlyMap<string, readonly AssetRevision[]>;
}): { mirrorDir: string; writtenFiles: number } {
  const paths = getProjectMirrorPaths(params.project.projectId, params.rsionHome);
  fs.mkdirSync(paths.genesDir, { recursive: true });
  fs.mkdirSync(paths.skillsDir, { recursive: true });
  fs.mkdirSync(paths.pluginsDir, { recursive: true });
  fs.mkdirSync(paths.archiveDir, { recursive: true });

  let written = 0;

  // 1. manifest.yaml
  writeAtomic(
    paths.manifestYaml,
    stringifyYaml({
      projectId: params.project.projectId,
      projectHash: params.project.projectHash,
      resolverType: params.project.resolverType,
      workspaceRoot: params.project.workspaceRoot ?? null,
      subScope: params.project.subScope ?? null,
      projectionEnabled: params.project.projectionEnabled,
      paused: params.project.paused,
      driftAnchors: params.project.driftAnchors,
      updatedAt: params.project.updatedAt
    })
  );
  written++;

  const empiricalInvariants: DualLayerAsset[] = [];
  const userPreferences: DualLayerAsset[] = [];
  const activeGeneFiles = new Set<string>();
  const activeSkillDirs = new Set<string>();
  const activePluginFiles = new Set<string>();

  for (const asset of params.assets) {
    if (asset.status === "archived") {
      const archivePath = path.join(paths.archiveDir, `${asset.assetId}_v${asset.version}.yaml`);
      writeAtomic(archivePath, stringifyYaml(asset));
      written++;
      continue;
    }

    const core = asset.portableCore;
    switch (core.kind) {
      case "strategy_gene": {
        const fname = `${asset.slug}.yaml`;
        activeGeneFiles.add(fname);
        writeAtomic(path.join(paths.genesDir, fname), stringifyYaml(asset));
        written++;
        break;
      }
      case "procedural_skill": {
        activeSkillDirs.add(core.slug);
        const skillDir = path.join(paths.skillsDir, core.slug);
        fs.mkdirSync(skillDir, { recursive: true });
        writeAtomic(path.join(skillDir, "SKILL.md"), renderSkillMarkdown(asset, core));
        const revisions = params.revisionsByAssetId?.get(asset.assetId) ?? [];
        writeAtomic(
          path.join(skillDir, "lineage.json"),
          JSON.stringify(
            {
              assetId: asset.assetId,
              currentVersion: asset.version,
              status: asset.status,
              revisions: revisions.map((r) => ({
                revId: r.revId,
                parentRevId: r.parentRevId ?? null,
                version: r.version,
                changeReason: r.changeReason,
                createdAt: r.createdAt
              }))
            },
            null,
            2
          ) + "\n"
        );
        writeAtomic(
          path.join(skillDir, "coverage.json"),
          JSON.stringify(core.coverageStats, null, 2) + "\n"
        );
        written += 3;
        break;
      }
      case "playbook_delta": {
        if (core.entryKind === "user_preference") {
          userPreferences.push(asset);
        } else {
          empiricalInvariants.push(asset);
        }
        break;
      }
      case "runtime_plugin": {
        const fname = `${asset.slug}.yaml`;
        activePluginFiles.add(fname);
        writeAtomic(path.join(paths.pluginsDir, fname), stringifyYaml(asset));
        written++;
        break;
      }
    }
  }

  // Clean up files for assets that were archived or deleted
  removeStaleYamlFiles(paths.genesDir, activeGeneFiles);
  removeStaleYamlFiles(paths.skillsDir, activeSkillDirs);
  removeStaleYamlFiles(paths.pluginsDir, activePluginFiles);

  // 2. playbook.md (empirical_invariant ONLY)
  writeAtomic(paths.playbookMd, renderPlaybookMarkdown(params.project, empiricalInvariants));
  written++;

  // 3. preferences.yaml (user_preference ONLY — physically separated from facts)
  writeAtomic(
    paths.preferencesYaml,
    stringifyYaml({
      projectId: params.project.projectId,
      preferences: userPreferences.map((p) => ({
        assetId: p.assetId,
        slug: p.slug,
        version: p.version,
        status: p.status,
        policyKey: p.policyKey,
        statement: p.portableCore.kind === "playbook_delta" ? p.portableCore.statement : "",
        rationale: p.portableCore.kind === "playbook_delta" ? p.portableCore.rationale : "",
        priority: p.portableCore.kind === "playbook_delta" ? p.portableCore.priority : 50,
        updatedAt: p.updatedAt
      }))
    })
  );
  written++;

  return { mirrorDir: paths.dir, writtenFiles: written };
}

export function purgeProjectMirror(projectId: string, rsionHome?: string): boolean {
  const { dir } = getProjectMirrorPaths(projectId, rsionHome);
  if (!fs.existsSync(dir)) return false;
  fs.rmSync(dir, { recursive: true, force: true });
  return true;
}
