import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import {
  RsionConfigSchema,
  computeProjectHash,
  type RsionConfig
} from "@rsion/uhal";

export function resolveRsionHome(overrideHome?: string): string {
  const fromEnv = process.env["RSION_HOME"]?.trim();
  const base = overrideHome?.trim() || fromEnv || path.join(os.homedir(), ".rsion");
  return path.resolve(base);
}

export interface RsionHomePaths {
  readonly home: string;
  readonly configYaml: string;
  readonly authToken: string;
  readonly otlpToken: string;
  readonly curlAuth: string;
  readonly pidFile: string;
  readonly lockFile: string;
  readonly spawnLockFile: string;
  readonly dbPath: string;
  readonly mcpGatewayJson: string;
  readonly metaPoliciesDir: string;
  readonly projectsDir: string;
}

export function getRsionPaths(overrideHome?: string): RsionHomePaths {
  const home = resolveRsionHome(overrideHome);
  return {
    home,
    configYaml: path.join(home, "config.yaml"),
    authToken: path.join(home, ".auth_token"),
    otlpToken: path.join(home, ".otlp_token"),
    curlAuth: path.join(home, ".curl_auth"),
    pidFile: path.join(home, "rsiond.pid"),
    lockFile: path.join(home, "rsiond.lock"),
    spawnLockFile: path.join(home, "rsiond.spawn.lock"),
    dbPath: path.join(home, "rsion.db"),
    mcpGatewayJson: path.join(home, "mcp-gateway.json"),
    metaPoliciesDir: path.join(home, "meta", "improver-policies"),
    projectsDir: path.join(home, "projects")
  };
}

export interface ProjectMirrorPaths {
  readonly projectHash: string;
  readonly dir: string;
  readonly manifestYaml: string;
  readonly playbookMd: string;
  readonly preferencesYaml: string;
  readonly genesDir: string;
  readonly skillsDir: string;
  readonly pluginsDir: string;
  readonly archiveDir: string;
}

export function getProjectMirrorPaths(
  projectId: string,
  overrideHome?: string
): ProjectMirrorPaths {
  const { projectsDir } = getRsionPaths(overrideHome);
  const projectHash = computeProjectHash(projectId);
  const dir = path.join(projectsDir, projectHash);
  return {
    projectHash,
    dir,
    manifestYaml: path.join(dir, "manifest.yaml"),
    playbookMd: path.join(dir, "playbook.md"),
    preferencesYaml: path.join(dir, "preferences.yaml"),
    genesDir: path.join(dir, "genes"),
    skillsDir: path.join(dir, "skills"),
    pluginsDir: path.join(dir, "plugins"),
    archiveDir: path.join(dir, "archive")
  };
}

function busySleepSync(ms: number): void {
  const sab = new SharedArrayBuffer(4);
  const arr = new Int32Array(sab);
  Atomics.wait(arr, 0, 0, ms);
}

/**
 * Atomic file write with fsync + Windows EPERM/EBUSY rename retry backoff.
 */
export function writeAtomic(filePath: string, content: string, mode?: number): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const rand = randomBytes(6).toString("hex");
  const tmpPath = `${filePath}.${process.pid}.${rand}.tmp`;

  let fd: number | undefined;
  try {
    fd = fs.openSync(tmpPath, "w", mode ?? 0o666);
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;

    if (mode !== undefined && process.platform !== "win32") {
      fs.chmodSync(tmpPath, mode);
    }

    const backoffs = [10, 25, 50];
    for (let attempt = 0; attempt <= backoffs.length; attempt++) {
      try {
        fs.renameSync(tmpPath, filePath);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if ((code === "EPERM" || code === "EBUSY" || code === "EACCES") && attempt < backoffs.length) {
          busySleepSync(backoffs[attempt]!);
          continue;
        }
        throw err;
      }
    }
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore cleanup error
      }
    }
    if (fs.existsSync(tmpPath)) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup error
      }
    }
  }
}

export function loadRsionConfig(overrideHome?: string): RsionConfig {
  const { configYaml } = getRsionPaths(overrideHome);
  if (!fs.existsSync(configYaml)) {
    return RsionConfigSchema.parse({});
  }
  const raw = fs.readFileSync(configYaml, "utf8");
  const parsed = parseYaml(raw) ?? {};
  return RsionConfigSchema.parse(parsed);
}

export function saveRsionConfig(config: RsionConfig, overrideHome?: string): void {
  const validated = RsionConfigSchema.parse(config);
  const { configYaml } = getRsionPaths(overrideHome);
  writeAtomic(configYaml, stringifyYaml(validated));
}
