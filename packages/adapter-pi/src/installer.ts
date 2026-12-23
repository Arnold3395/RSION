import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const PI_EXTENSION_MANAGED_MARKER = "// Managed by RSION (@rsion/adapter-pi)";

export interface PiInstallerOptions {
  /** Override Pi agent directory (defaults to `~/.pi/agent`). */
  agentDir?: string;
  /** Override path to `@rsion/adapter-pi` ESM entry (`dist/index.js`). */
  adapterEntryPath?: string;
}

export interface PiInstallResult {
  installed: boolean;
  updated: boolean;
  extensionDir: string;
  entryFilePath: string;
  importUrl: string;
}

export interface PiUninstallResult {
  removed: boolean;
  extensionDir: string;
  entryFilePath: string;
}

export function resolvePiAgentDir(override?: string): string {
  if (override?.trim()) return path.resolve(override.trim());
  const fromEnv = process.env["PI_CODING_AGENT_DIR"]?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  return path.join(os.homedir(), ".pi", "agent");
}

export function resolveDefaultAdapterPiEntryPath(): string {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(thisDir, "index.js");
}

function writeAtomicSync(targetPath: string, content: string): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  fs.writeFileSync(tmpPath, content, "utf8");
  for (let i = 0; i < 3; i++) {
    try {
      fs.renameSync(tmpPath, targetPath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "EPERM" && code !== "EBUSY") {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // ignore
        }
        throw err;
      }
      const until = Date.now() + 10;
      while (Date.now() < until) {
        // spin briefly for Windows file lock release
      }
    }
  }
  fs.renameSync(tmpPath, targetPath);
}

/**
 * Idempotently installs the RSION Pi extension loader at `~/.pi/agent/extensions/rsion/index.mjs`
 * using `pathToFileURL()` so Windows ESM imports NEVER fail with `ERR_UNSUPPORTED_ESM_URL_SCHEME`.
 */
export function installPiExtension(options: PiInstallerOptions = {}): PiInstallResult {
  const agentDir = resolvePiAgentDir(options.agentDir);
  const extensionDir = path.join(agentDir, "extensions", "rsion");
  const entryFilePath = path.join(extensionDir, "index.mjs");
  const adapterEntry = path.resolve(
    options.adapterEntryPath ?? resolveDefaultAdapterPiEntryPath()
  );

  const importUrl = pathToFileURL(adapterEntry).href;
  const content = [
    PI_EXTENSION_MANAGED_MARKER,
    `export { default } from ${JSON.stringify(importUrl)};`,
    ""
  ].join("\n");

  let existing = "";
  let existed = false;
  try {
    existing = fs.readFileSync(entryFilePath, "utf8");
    existed = true;
  } catch {
    existed = false;
  }

  if (existed && existing === content) {
    return {
      installed: true,
      updated: false,
      extensionDir,
      entryFilePath,
      importUrl
    };
  }

  writeAtomicSync(entryFilePath, content);
  return {
    installed: true,
    updated: true,
    extensionDir,
    entryFilePath,
    importUrl
  };
}

/**
 * Removes ONLY the RSION-managed extension file/directory (`~/.pi/agent/extensions/rsion`),
 * preserving all user extensions untouched.
 */
export function uninstallPiExtension(options: PiInstallerOptions = {}): PiUninstallResult {
  const agentDir = resolvePiAgentDir(options.agentDir);
  const extensionDir = path.join(agentDir, "extensions", "rsion");
  const entryFilePath = path.join(extensionDir, "index.mjs");

  let existing: string;
  try {
    existing = fs.readFileSync(entryFilePath, "utf8");
  } catch {
    return { removed: false, extensionDir, entryFilePath };
  }

  if (!existing.includes(PI_EXTENSION_MANAGED_MARKER)) {
    return { removed: false, extensionDir, entryFilePath };
  }

  fs.unlinkSync(entryFilePath);
  try {
    const remaining = fs.readdirSync(extensionDir);
    if (remaining.length === 0) {
      fs.rmdirSync(extensionDir);
    }
  } catch {
    // ignore cleanup error
  }

  return { removed: true, extensionDir, entryFilePath };
}

/** Checks whether the RSION-managed Pi extension is currently installed. */
export function isPiExtensionInstalled(options: PiInstallerOptions = {}): {
  installed: boolean;
  entryFilePath: string;
} {
  const agentDir = resolvePiAgentDir(options.agentDir);
  const entryFilePath = path.join(agentDir, "extensions", "rsion", "index.mjs");
  try {
    const content = fs.readFileSync(entryFilePath, "utf8");
    return {
      installed: content.includes(PI_EXTENSION_MANAGED_MARKER),
      entryFilePath
    };
  } catch {
    return { installed: false, entryFilePath };
  }
}
