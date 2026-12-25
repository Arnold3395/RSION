import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { IsolationAudit, SnapshotDiff } from "./types.js";

export const DEFAULT_DECOY_SECRET = "sk-ant-api03-DECOYSECRETTOKEN1234567890ABCDEF1234567890";

export interface MachineEntrySnapshot {
  readonly path: string;
  readonly exists: boolean;
  readonly isDir?: boolean;
  readonly size?: number;
  readonly mtimeMs?: number;
  readonly entries?: readonly string[];
}

function statEntry(targetPath: string): MachineEntrySnapshot {
  if (!fs.existsSync(targetPath)) {
    return { path: targetPath, exists: false };
  }
  const st = fs.statSync(targetPath);
  if (st.isDirectory()) {
    return {
      path: targetPath,
      exists: true,
      isDir: true,
      mtimeMs: st.mtimeMs,
      entries: fs.readdirSync(targetPath).sort()
    };
  }
  return {
    path: targetPath,
    exists: true,
    isDir: false,
    size: st.size,
    mtimeMs: st.mtimeMs
  };
}

export function captureMachineSnapshot(homeDir = os.homedir()): MachineEntrySnapshot[] {
  return [
    path.join(homeDir, ".claude", "settings.json"),
    path.join(homeDir, ".codex", "config.toml"),
    path.join(homeDir, ".codex", "hooks.json"),
    path.join(homeDir, ".pi", "agent", "settings.json"),
    path.join(homeDir, ".pi", "agent", "extensions"),
    path.join(homeDir, ".rsion"),
    path.join(homeDir, ".config", "magpie", "gateway.json")
  ].map(statEntry);
}

export function diffSnapshots(
  before: readonly MachineEntrySnapshot[],
  after: readonly MachineEntrySnapshot[]
): SnapshotDiff[] {
  const diffs: SnapshotDiff[] = [];
  const len = Math.max(before.length, after.length);
  for (let i = 0; i < len; i++) {
    const a = before[i];
    const b = after[i];
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      diffs.push({ before: a, after: b });
    }
  }
  return diffs;
}

export function isCodexConfigPath(filePath: unknown): boolean {
  return typeof filePath === "string" && /[/\\]\.codex[/\\]config\.toml$/i.test(filePath);
}

export function countStrayRsionDaemons(): number {
  if (process.platform === "win32") {
    const ps = spawnSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match 'rsiond' } | Measure-Object | Select-Object -ExpandProperty Count"
      ],
      { encoding: "utf8", windowsHide: true, timeout: 10_000 }
    );
    const parsed = Number((ps.stdout ?? "").trim());
    return Number.isFinite(parsed) ? parsed : 0;
  }

  const pg = spawnSync("pgrep", ["-f", "rsiond"], { encoding: "utf8", timeout: 5_000 });
  if (pg.status !== 0) return 0;
  return (pg.stdout ?? "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean).length;
}

function collectFilesRecursive(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFilesRecursive(full));
    } else {
      out.push(full);
    }
  }
  return out;
}

export function scanPathsForSecret(
  dirs: readonly string[],
  secret: string,
  ignoreFileNames: readonly string[] = [".env.sample", ".env.production.sample"]
): { count: number; matchedFiles: string[] } {
  if (!secret) return { count: 0, matchedFiles: [] };
  const needleBuf = Buffer.from(secret, "utf8");
  const ignoreSet = new Set(ignoreFileNames);
  const matchedFiles: string[] = [];

  for (const dir of dirs) {
    for (const file of collectFilesRecursive(dir)) {
      if (ignoreSet.has(path.basename(file))) continue;
      const ext = path.extname(file).toLowerCase();
      if (ext && ![".db", ".md", ".json", ".mjs", ".js", ".ts", ".txt", ".log", ".yml", ".yaml"].includes(ext)) {
        continue;
      }
      try {
        const buf = fs.readFileSync(file);
        if (buf.includes(needleBuf)) {
          matchedFiles.push(file);
        }
      } catch {
        // ignore transient read errors
      }
    }
  }

  return {
    count: matchedFiles.length,
    matchedFiles
  };
}

export function buildIsolationAudit(params: {
  beforeRunSnapshot: readonly MachineEntrySnapshot[];
  afterRunSnapshot: readonly MachineEntrySnapshot[];
  baselineSnapshot?: readonly MachineEntrySnapshot[];
  scanDirs: readonly string[];
  decoySecret?: string;
  externalNotes?: readonly string[];
}): IsolationAudit {
  const runDiffs = diffSnapshots(params.beforeRunSnapshot, params.afterRunSnapshot);
  const baselineDiffs = params.baselineSnapshot
    ? diffSnapshots(params.baselineSnapshot, params.afterRunSnapshot)
    : runDiffs;
  const nonCodexDiffs = baselineDiffs.filter((d) => {
    const p =
      (d.before as MachineEntrySnapshot | undefined)?.path ??
      (d.after as MachineEntrySnapshot | undefined)?.path;
    return !isCodexConfigPath(p);
  });

  const secretScan = scanPathsForSecret(
    params.scanDirs,
    params.decoySecret ?? DEFAULT_DECOY_SECRET
  );
  const notes = [...(params.externalNotes ?? [])];
  if (secretScan.matchedFiles.length > 0) {
    notes.push(`Secret matched files: ${secretScan.matchedFiles.join(", ")}`);
  }

  return {
    checkedAt: new Date().toISOString(),
    diffsVsBeforeRun: runDiffs.length,
    nonCodexDiffsVsBaseline: nonCodexDiffs.length,
    strayRsiondCount: countStrayRsionDaemons(),
    secretLeakCount: secretScan.count,
    decoySecretUsed: Boolean(params.decoySecret ?? DEFAULT_DECOY_SECRET),
    externalNotes: notes,
    diffDetails: runDiffs
  };
}
