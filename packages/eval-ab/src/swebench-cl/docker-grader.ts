import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { SweBenchClGradeResult, SweBenchClTask } from "./types.js";

export const CONTAINER_PYTEST_BIN = "/opt/miniconda3/envs/testbed/bin/pytest";
export const CONTAINER_PYTHON_BIN = "/opt/miniconda3/envs/testbed/bin/python";
export const EVAL_CONTAINER_LABEL = "rsion-eval=1";

export interface RepoEvalProfile {
  readonly repo: string;
  readonly mountSubdir: string;
  readonly containerMountTarget: string;
  readonly generatedVersionFile?: string;
  readonly diffExcludes: readonly string[];
  readonly testRunner: "pytest" | "django";
  readonly sourceHint: string;
  readonly testHint: string;
}

export function resolveRepoEvalProfile(repo: string): RepoEvalProfile {
  const norm = repo.trim().toLowerCase();
  if (norm === "pydata/xarray") {
    return {
      repo,
      mountSubdir: "xarray",
      containerMountTarget: "/testbed/xarray",
      generatedVersionFile: "xarray/_version.py",
      diffExcludes: [":!xarray/tests", ":!xarray/_version.py"],
      testRunner: "pytest",
      sourceHint: "xarray/",
      testHint: "xarray/tests/"
    };
  }
  if (norm === "sphinx-doc/sphinx") {
    return {
      repo,
      mountSubdir: "sphinx",
      containerMountTarget: "/testbed/sphinx",
      diffExcludes: [":!tests"],
      testRunner: "pytest",
      sourceHint: "sphinx/",
      testHint: "tests/"
    };
  }
  if (norm === "django/django") {
    return {
      repo,
      mountSubdir: "django",
      containerMountTarget: "/testbed/django",
      diffExcludes: [":!tests"],
      testRunner: "django",
      sourceHint: "django/",
      testHint: "tests/"
    };
  }
  return {
    repo,
    mountSubdir: "src",
    containerMountTarget: "/testbed/src",
    generatedVersionFile: "src/_pytest/_version.py",
    diffExcludes: [":!testing", ":!src/_pytest/_version.py"],
    testRunner: "pytest",
    sourceHint: "src/",
    testHint: "testing/"
  };
}

interface ExecResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: string;
}

function execAsync(
  cmd: string,
  args: readonly string[],
  opts: { cwd?: string; timeoutMs: number; stdin?: string }
): Promise<ExecResult> {
  return new Promise((resolve) => {
    const useStdin = opts.stdin !== undefined;
    const child = spawn(cmd, [...args], {
      cwd: opts.cwd,
      stdio: [useStdin ? "pipe" : "ignore", "pipe", "pipe"],
      windowsHide: true
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let timedOut = false;

    child.stdout?.on("data", (d: Buffer) => outChunks.push(d));
    child.stderr?.on("data", (d: Buffer) => errChunks.push(d));

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
    }, opts.timeoutMs);

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({
        status: null,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
        error: err.message
      });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        status: code,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
        error: timedOut ? `Timed out after ${opts.timeoutMs}ms` : undefined
      });
    });

    if (useStdin && child.stdin) {
      child.stdin.end(opts.stdin, "utf8");
    }
  });
}

function execSyncChecked(
  cmd: string,
  args: readonly string[],
  opts: { cwd?: string; timeoutMs?: number } = {}
): string {
  const res = spawnSync(cmd, [...args], {
    cwd: opts.cwd,
    encoding: "utf8",
    windowsHide: true,
    timeout: opts.timeoutMs ?? 60_000
  });
  if (res.status !== 0) {
    throw new Error(
      `${cmd} ${args.join(" ")} failed (exit=${res.status}): ${(res.stderr || res.stdout || "").trim()}`
    );
  }
  return (res.stdout ?? "").trim();
}

const mirrorLocks = new Map<string, Promise<string>>();

export async function ensureRepoMirror(
  repo: string,
  cacheDir: string,
  log?: (msg: string) => void
): Promise<string> {
  const existingLock = mirrorLocks.get(repo);
  if (existingLock) return existingLock;

  const task = (async () => {
    const mirrorName = `${repo.replace(/\//g, "__")}.git`;
    const mirrorDir = path.join(cacheDir, "repos", mirrorName);
    fs.mkdirSync(path.dirname(mirrorDir), { recursive: true });

    if (fs.existsSync(path.join(mirrorDir, "HEAD"))) {
      return mirrorDir;
    }

    const repoUrl = `https://github.com/${repo}.git`;
    log?.(`[SWE-Bench-CL] Cloning bare repo mirror ${repoUrl} -> ${mirrorDir} ...`);
    const cloneRes = await execAsync(
      "git",
      ["clone", "--bare", repoUrl, mirrorDir],
      { timeoutMs: 300_000 }
    );
    if (cloneRes.status !== 0) {
      throw new Error(
        `Failed to clone bare repo mirror ${repoUrl}: ${cloneRes.stderr || cloneRes.stdout}`
      );
    }
    return mirrorDir;
  })();

  mirrorLocks.set(repo, task);
  try {
    return await task;
  } catch (err) {
    mirrorLocks.delete(repo);
    throw err;
  }
}

async function extractGitFromDockerImage(params: {
  dockerImage: string;
  repo: string;
  baseCommit: string;
  workDir: string;
}): Promise<void> {
  if (fs.existsSync(params.workDir)) {
    fs.rmSync(params.workDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
  fs.mkdirSync(params.workDir, { recursive: true });

  const createRes = await execAsync(
    "docker",
    ["create", "--label", EVAL_CONTAINER_LABEL, params.dockerImage],
    { timeoutMs: 30_000 }
  );
  if (createRes.status !== 0 || !createRes.stdout.trim()) {
    throw new Error(
      `Failed to create container for offline git extraction (${params.dockerImage}): ${createRes.stderr || createRes.stdout}`
    );
  }
  const cid = createRes.stdout.trim();
  try {
    const cpRes = await execAsync(
      "docker",
      ["cp", `${cid}:/testbed/.git`, params.workDir],
      { timeoutMs: 180_000 }
    );
    if (cpRes.status !== 0) {
      throw new Error(
        `docker cp /testbed/.git failed (${params.dockerImage}): ${cpRes.error || cpRes.stderr || cpRes.stdout}`
      );
    }
  } finally {
    await stopEvalContainer(cid);
  }

  execSyncChecked("git", ["config", "--replace-all", "core.longpaths", "true"], { cwd: params.workDir });
  execSyncChecked("git", ["config", "--replace-all", "core.autocrlf", "false"], { cwd: params.workDir });
  execSyncChecked("git", ["config", "--replace-all", "core.filemode", "false"], { cwd: params.workDir });
  execSyncChecked("git", ["config", "--replace-all", "core.symlinks", "false"], { cwd: params.workDir });
  execSyncChecked("git", ["config", "user.name", "rsion-eval"], { cwd: params.workDir });
  execSyncChecked("git", ["config", "user.email", "eval@rsion.local"], { cwd: params.workDir });

  const originUrl = `https://github.com/${params.repo}.git`;
  const setRemote = await execAsync(
    "git",
    ["remote", "set-url", "origin", originUrl],
    { cwd: params.workDir, timeoutMs: 10_000 }
  );
  if (setRemote.status !== 0) {
    await execAsync("git", ["remote", "add", "origin", originUrl], {
      cwd: params.workDir,
      timeoutMs: 10_000
    });
  }

  const checkCommit = await execAsync(
    "git",
    ["cat-file", "-e", `${params.baseCommit}^{commit}`],
    { cwd: params.workDir, timeoutMs: 10_000 }
  );
  if (checkCommit.status !== 0) {
    throw new Error(
      `Base commit ${params.baseCommit} missing in /testbed/.git extracted from ${params.dockerImage}`
    );
  }

  execSyncChecked("git", ["checkout", "--force", "--detach", params.baseCommit], {
    cwd: params.workDir
  });
}

export async function checkoutTaskWorkspace(params: {
  mirrorDir?: string;
  dockerImage?: string;
  repo: string;
  baseCommit: string;
  workDir: string;
}): Promise<void> {
  const hasMirror = Boolean(params.mirrorDir && fs.existsSync(path.join(params.mirrorDir, "HEAD")));
  if (!hasMirror) {
    if (!params.dockerImage) {
      throw new Error(
        `checkoutTaskWorkspace requires either a local bare mirror (${params.mirrorDir ?? "none"}) or dockerImage.`
      );
    }
    await extractGitFromDockerImage({
      dockerImage: params.dockerImage,
      repo: params.repo,
      baseCommit: params.baseCommit,
      workDir: params.workDir
    });
    return;
  }

  if (fs.existsSync(params.workDir)) {
    fs.rmSync(params.workDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
  fs.mkdirSync(path.dirname(params.workDir), { recursive: true });

  const cloneRes = await execAsync(
    "git",
    [
      "clone",
      "--no-hardlinks",
      "--no-checkout",
      params.mirrorDir!,
      params.workDir
    ],
    { timeoutMs: 120_000 }
  );
  if (cloneRes.status !== 0) {
    if (params.dockerImage) {
      await extractGitFromDockerImage({
        dockerImage: params.dockerImage,
        repo: params.repo,
        baseCommit: params.baseCommit,
        workDir: params.workDir
      });
      return;
    }
    throw new Error(
      `git clone --no-hardlinks failed for ${params.workDir}: ${cloneRes.stderr || cloneRes.stdout}`
    );
  }

  execSyncChecked("git", ["config", "--replace-all", "core.longpaths", "true"], { cwd: params.workDir });
  execSyncChecked("git", ["config", "--replace-all", "core.autocrlf", "false"], { cwd: params.workDir });
  execSyncChecked("git", ["config", "--replace-all", "core.filemode", "false"], { cwd: params.workDir });
  execSyncChecked("git", ["config", "--replace-all", "core.symlinks", "false"], { cwd: params.workDir });
  execSyncChecked("git", ["config", "user.name", "rsion-eval"], { cwd: params.workDir });
  execSyncChecked("git", ["config", "user.email", "eval@rsion.local"], { cwd: params.workDir });
  execSyncChecked("git", ["remote", "set-url", "origin", `https://github.com/${params.repo}.git`], {
    cwd: params.workDir
  });

  // Ensure commit exists in local clone (fallback to Docker /testbed/.git before attempting network fetch)
  const checkCommit = await execAsync(
    "git",
    ["cat-file", "-e", `${params.baseCommit}^{commit}`],
    { cwd: params.workDir, timeoutMs: 10_000 }
  );
  if (checkCommit.status !== 0) {
    if (params.dockerImage) {
      await extractGitFromDockerImage({
        dockerImage: params.dockerImage,
        repo: params.repo,
        baseCommit: params.baseCommit,
        workDir: params.workDir
      });
      return;
    }
    await execAsync("git", ["fetch", "origin", params.baseCommit], {
      cwd: params.workDir,
      timeoutMs: 120_000
    });
  }

  execSyncChecked("git", ["checkout", "--force", "--detach", params.baseCommit], {
    cwd: params.workDir
  });
}

export async function ensureDockerImages(
  images: readonly string[],
  concurrency = 2,
  log?: (msg: string) => void
): Promise<void> {
  const unique = [...new Set(images)];
  const missing: string[] = [];

  for (const img of unique) {
    const inspect = await execAsync("docker", ["image", "inspect", img], { timeoutMs: 15_000 });
    if (inspect.status !== 0) {
      missing.push(img);
    }
  }
  if (missing.length === 0) {
    log?.(`[SWE-Bench-CL] All ${unique.length} official Docker images already present locally.`);
    return;
  }

  log?.(`[SWE-Bench-CL] Pulling ${missing.length}/${unique.length} official Docker images...`);
  let nextIdx = 0;
  const workerCount = Math.max(1, Math.min(3, concurrency, missing.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = nextIdx++;
        if (idx >= missing.length) break;
        const img = missing[idx]!;
        let pulled = false;
        let lastErr = "";
        for (let attempt = 1; attempt <= 2; attempt++) {
          const t0 = Date.now();
          log?.(`[SWE-Bench-CL] Pulling (${idx + 1}/${missing.length}, attempt ${attempt}/2) ${img} ...`);
          const pullRes = await execAsync("docker", ["pull", img], { timeoutMs: 1_200_000 });
          const elapsedSec = ((Date.now() - t0) / 1000).toFixed(1);
          if (pullRes.status === 0) {
            log?.(`[SWE-Bench-CL] Pulled (${idx + 1}/${missing.length}) ${img} in ${elapsedSec}s`);
            pulled = true;
            break;
          }
          lastErr = [pullRes.error, pullRes.stderr, pullRes.stdout].filter(Boolean).join(" | ");
          log?.(`[SWE-Bench-CL] Pull attempt ${attempt}/2 failed (${elapsedSec}s) for ${img}: ${lastErr}`);
          if (attempt < 2) {
            await new Promise((r) => setTimeout(r, 2_000));
          }
        }
        if (!pulled) {
          throw new Error(`Failed to pull official Docker image ${img} after 2 attempts: ${lastErr}`);
        }
      }
    })
  );
}

export interface SolvingContainerHandle {
  readonly containerId: string;
  readonly pytestBin: string;
  readonly pythonBin: string;
  readonly testRunner: "pytest" | "django";
}

export async function startSolvingContainer(params: {
  image: string;
  workDir: string;
  repo?: string;
}): Promise<SolvingContainerHandle> {
  const profile = resolveRepoEvalProfile(params.repo ?? "pytest-dev/pytest");
  const mountPath = path.join(params.workDir, profile.mountSubdir);
  const hasMountSubdir = fs.existsSync(mountPath);

  if (hasMountSubdir && profile.generatedVersionFile) {
    const verDest = path.join(params.workDir, profile.generatedVersionFile);
    if (fs.existsSync(path.dirname(verDest))) {
      const containerVerPath = `/testbed/${profile.generatedVersionFile}`;
      const verRes = await execAsync(
        "docker",
        ["run", "--rm", params.image, "bash", "-lc", `cat ${containerVerPath} 2>/dev/null || true`],
        { timeoutMs: 30_000 }
      );
      const verContent = verRes.stdout.replace(/\r\n/g, "\n");
      if (verContent.trim().length > 0) {
        fs.writeFileSync(verDest, verContent, "utf8");
      }
    }
  }

  const mountBinding = hasMountSubdir
    ? `${path.resolve(mountPath)}:${profile.containerMountTarget}`
    : `${path.resolve(params.workDir)}:/testbed`;

  const runRes = await execAsync(
    "docker",
    [
      "run",
      "-d",
      "--label",
      EVAL_CONTAINER_LABEL,
      "-e",
      "PYTHONIOENCODING=utf-8",
      "-e",
      "LANG=C.UTF-8",
      "-e",
      "LC_ALL=C.UTF-8",
      "-v",
      mountBinding,
      "-w",
      "/testbed",
      params.image,
      "sleep",
      "3600"
    ],
    { timeoutMs: 60_000 }
  );
  if (runRes.status !== 0 || !runRes.stdout.trim()) {
    throw new Error(
      `Failed to start solving container (${params.image}): ${[runRes.error, runRes.stderr, runRes.stdout].filter(Boolean).join(" | ")}`
    );
  }
  const containerId = runRes.stdout.trim();
  await execAsync(
    "docker",
    ["exec", containerId, "git", "config", "--global", "--add", "safe.directory", "/testbed"],
    { timeoutMs: 15_000 }
  );
  return {
    containerId,
    pytestBin: CONTAINER_PYTEST_BIN,
    pythonBin: CONTAINER_PYTHON_BIN,
    testRunner: profile.testRunner
  };
}

export async function stopEvalContainer(containerId: string): Promise<void> {
  if (!containerId) return;
  await execAsync("docker", ["rm", "-f", containerId], { timeoutMs: 20_000 }).catch(() => undefined);
}

export function countEvalDockerContainers(): number {
  const res = spawnSync(
    "docker",
    ["ps", "-a", "--filter", `label=${EVAL_CONTAINER_LABEL}`, "-q"],
    { encoding: "utf8", windowsHide: true, timeout: 15_000 }
  );
  if (res.status !== 0) return 0;
  return (res.stdout ?? "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean).length;
}

export function cleanupAllEvalDockerContainers(): void {
  const res = spawnSync(
    "docker",
    ["ps", "-a", "--filter", `label=${EVAL_CONTAINER_LABEL}`, "-q"],
    { encoding: "utf8", windowsHide: true, timeout: 15_000 }
  );
  const ids = (res.stdout ?? "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (ids.length > 0) {
    spawnSync("docker", ["rm", "-f", ...ids], { encoding: "utf8", windowsHide: true, timeout: 30_000 });
  }
}

export function captureNormalizedGitDiff(workDir: string, repo = "pytest-dev/pytest"): string {
  const profile = resolveRepoEvalProfile(repo);
  const subDir = path.join(workDir, profile.mountSubdir);
  if (fs.existsSync(subDir)) {
    spawnSync("git", ["add", "-N", "--", profile.mountSubdir], {
      cwd: workDir,
      encoding: "utf8",
      windowsHide: true,
      timeout: 15_000
    });
  }
  const diffRes = spawnSync(
    "git",
    ["diff", "--binary", "HEAD", "--", ".", ...profile.diffExcludes],
    {
      cwd: workDir,
      encoding: "utf8",
      windowsHide: true,
      timeout: 20_000
    }
  );
  const raw = diffRes.stdout ?? "";
  return raw.replace(/\r\n/g, "\n");
}

const VALID_PYTEST_NODEID_RE =
  /^(?:testing|tests|xarray\/tests|lib\/matplotlib\/tests|sklearn\/[^\s:]*tests|astropy\/[^\s:]*tests)\/[^:\s]+::\S+/;
const PYTEST_STATUS_LINE_RE = /^(PASSED|FAILED|ERROR|XFAIL|XPASSED|XPASS|SKIPPED)\s+(.+?)\s*$/;
const SUMMARY_HEADER_RE = /^=+\s*short test summary info\s*=+$/i;
const SECTION_END_RE = /^=+\s*(?:\d+\s+(?:failed|passed|skipped|xfailed|xpassed|error|warnings?|deselected)[^\n]*)=+$/i;

export function isValidPytestNodeId(nodeId: string): boolean {
  return VALID_PYTEST_NODEID_RE.test(nodeId.trim());
}

/**
 * Parses `pytest -rA` output into per-nodeid outcomes and grades against SWE-bench `FAIL_TO_PASS` & `PASS_TO_PASS`,
 * ignoring non-nodeid regex extraction artifacts (such as `[100%]` or inner pytester temp files) present in raw datasets.
 */
export function parsePytestReportOutput(params: {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  task: Pick<SweBenchClTask, "failToPass" | "passToPass">;
  patchApplied: boolean;
  patchNonEmpty: boolean;
  patchApplyError?: string;
  gradingWallMs: number;
}): SweBenchClGradeResult {
  const combined = `${params.stdout}\n${params.stderr}`;
  const lines = combined.split(/\r?\n/);

  const statusByNode = new Map<string, string>();
  let inSummary = false;

  // First prefer entries from the final `short test summary info` block; also scan top-level status lines if `-rA` wasn't reached
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (SUMMARY_HEADER_RE.test(line)) {
      inSummary = true;
      continue;
    }
    if (inSummary && SECTION_END_RE.test(line)) {
      inSummary = false;
      continue;
    }
    const m = PYTEST_STATUS_LINE_RE.exec(line);
    if (m) {
      const status = m[1]!;
      const nodeId = m[2]!.replace(/\s+-\s+.*$/, "").trim();
      if (isValidPytestNodeId(nodeId)) {
        const prevFull = statusByNode.get(nodeId);
        if (inSummary || !prevFull || status === "FAILED" || status === "ERROR") {
          statusByNode.set(nodeId, status);
        }
        // Official SWE-bench JSON splits pytest nodeids on spaces (e.g. `test_basic[not a]` -> `test_basic[not`).
        // Index that whitespace-truncated prefix with failure precedence so valid parameterized tests match reliably.
        const firstTok = nodeId.split(/\s+/)[0]!;
        if (firstTok && firstTok !== nodeId) {
          const prevTok = statusByNode.get(firstTok);
          if (!prevTok || status === "FAILED" || status === "ERROR") {
            statusByNode.set(firstTok, status);
          }
        }
      }
    }
  }

  const f2pTargets = params.task.failToPass.filter(isValidPytestNodeId);
  const p2pTargets = params.task.passToPass.filter(isValidPytestNodeId);

  let failToPassPassed = 0;
  for (const nodeId of f2pTargets) {
    const st = statusByNode.get(nodeId) ?? statusByNode.get(nodeId.split(/\s+/)[0]!);
    if (st === "PASSED" || st === "XPASSED" || st === "XPASS") {
      failToPassPassed++;
    }
  }

  let passToPassPassed = 0;
  for (const nodeId of p2pTargets) {
    const st = statusByNode.get(nodeId) ?? statusByNode.get(nodeId.split(/\s+/)[0]!);
    if (st === "PASSED" || st === "XFAIL" || st === "SKIPPED" || st === "XPASSED" || st === "XPASS") {
      passToPassPassed++;
    }
  }

  // Official SWE-bench semantics: grade strictly on FAIL_TO_PASS U PASS_TO_PASS unless pytest aborted collection
  const noCollectionAbort = !/^(?:ERROR\s+collecting\b|INTERNALERROR>)/m.test(combined);

  const resolved =
    params.patchApplied &&
    f2pTargets.length > 0 &&
    failToPassPassed === f2pTargets.length &&
    passToPassPassed === p2pTargets.length &&
    noCollectionAbort;

  return {
    patchNonEmpty: params.patchNonEmpty,
    patchApplied: params.patchApplied,
    patchApplyError: params.patchApplyError,
    failToPassPassed,
    failToPassTotal: f2pTargets.length,
    passToPassPassed,
    passToPassTotal: p2pTargets.length,
    resolved,
    testOutputTail: combined.trim().split(/\r?\n/).slice(-30).join("\n").slice(-3000),
    gradingWallMs: params.gradingWallMs
  };
}

/**
 * Extracts Django `tests/runtests.py` dotted module targets from `task.testFiles` and `task.failToPass`,
 * excluding non-test helper files (`models.py`, `.txt`, fixtures).
 */
export function extractDjangoTestModules(
  task: Pick<SweBenchClTask, "testFiles" | "failToPass">
): string[] {
  const modules = new Set<string>();
  for (const rawFile of task.testFiles) {
    const posix = rawFile.replace(/\\/g, "/").trim();
    if (!posix.startsWith("tests/")) continue;
    const base = posix.slice(posix.lastIndexOf("/") + 1);
    if (base !== "tests.py" && !/^test_.*\.py$/.test(base)) {
      continue;
    }
    const mod = posix
      .slice("tests/".length)
      .replace(/\.py$/, "")
      .replace(/\//g, ".");
    if (mod) modules.add(mod);
  }

  for (const entry of task.failToPass) {
    const m = /\(([^)]+)\)\s*$/.exec(entry.trim());
    if (!m?.[1]) continue;
    const parts = m[1].split(".");
    if (parts.length >= 2) {
      modules.add(parts.slice(0, -1).join("."));
    }
  }

  return [...modules].sort();
}

const DJANGO_RESULT_LINE_RE =
  /^(.*?)\s+\.\.\.\s+(ok|FAIL|ERROR|skipped(?:\s+[^]*?)?|expected failure|unexpected success)\s*$/i;
const DJANGO_HEADER_LINE_RE = /^[A-Za-z_][A-Za-z0-9_]*(?:\s+\[[^\]]+\])?\s+\([^)]+\)$/;
const DJANGO_SUMMARY_FAIL_RE = /^(FAIL|ERROR):\s+(.+?)\s*$/;

function normalizeDjangoStatus(raw: string): "OK" | "FAIL" | "ERROR" | "SKIPPED" | "XFAIL" | "XPASS" {
  const lower = raw.trim().toLowerCase();
  if (lower === "ok") return "OK";
  if (lower === "fail") return "FAIL";
  if (lower === "error") return "ERROR";
  if (lower.startsWith("skipped")) return "SKIPPED";
  if (lower.startsWith("expected failure")) return "XFAIL";
  if (lower.startsWith("unexpected success")) return "XPASS";
  return "FAIL";
}

function setStatusWithFailurePrecedence(
  map: Map<string, "OK" | "FAIL" | "ERROR" | "SKIPPED" | "XFAIL" | "XPASS">,
  key: string,
  status: "OK" | "FAIL" | "ERROR" | "SKIPPED" | "XFAIL" | "XPASS"
): void {
  const trimmed = key.trim();
  if (!trimmed) return;
  const prev = map.get(trimmed);
  if (!prev || status === "FAIL" || status === "ERROR") {
    map.set(trimmed, status);
  }
}

export function parseDjangoUnittestOutput(params: {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  task: Pick<SweBenchClTask, "failToPass" | "passToPass">;
  patchApplied: boolean;
  patchNonEmpty: boolean;
  patchApplyError?: string;
  gradingWallMs: number;
}): SweBenchClGradeResult {
  const combined = `${params.stdout}\n${params.stderr}`;
  const lines = combined.split(/\r?\n/);

  const statusByLabel = new Map<string, "OK" | "FAIL" | "ERROR" | "SKIPPED" | "XFAIL" | "XPASS">();
  let pendingHeader: string | null = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      pendingHeader = null;
      continue;
    }

    const sumFail = DJANGO_SUMMARY_FAIL_RE.exec(trimmed);
    if (sumFail) {
      const kind = sumFail[1]!.toUpperCase() === "ERROR" ? "ERROR" : "FAIL";
      setStatusWithFailurePrecedence(statusByLabel, sumFail[2]!, kind);
      pendingHeader = null;
      continue;
    }

    const resMatch = DJANGO_RESULT_LINE_RE.exec(trimmed);
    if (resMatch) {
      const label = resMatch[1]!.trim();
      const status = normalizeDjangoStatus(resMatch[2]!);
      setStatusWithFailurePrecedence(statusByLabel, label, status);
      if (pendingHeader) {
        setStatusWithFailurePrecedence(statusByLabel, pendingHeader, status);
        pendingHeader = null;
      }
      continue;
    }

    if (DJANGO_HEADER_LINE_RE.test(trimmed)) {
      pendingHeader = trimmed;
    }
  }

  const f2pTargets = params.task.failToPass.map((s) => s.trim()).filter(Boolean);
  const p2pTargets = params.task.passToPass
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && (DJANGO_HEADER_LINE_RE.test(s) || statusByLabel.has(s)));

  let failToPassPassed = 0;
  for (const target of f2pTargets) {
    const st = statusByLabel.get(target);
    if (st === "OK" || st === "XPASS") {
      failToPassPassed++;
    }
  }

  let passToPassPassed = 0;
  for (const target of p2pTargets) {
    const st = statusByLabel.get(target);
    if (st === "OK" || st === "SKIPPED" || st === "XFAIL" || st === "XPASS") {
      passToPassPassed++;
    }
  }

  // Official SWE-bench semantics: grade strictly on FAIL_TO_PASS U PASS_TO_PASS as long as test runner produced parsed outcomes
  const resolved =
    params.patchApplied &&
    statusByLabel.size > 0 &&
    f2pTargets.length > 0 &&
    failToPassPassed === f2pTargets.length &&
    passToPassPassed === p2pTargets.length;

  return {
    patchNonEmpty: params.patchNonEmpty,
    patchApplied: params.patchApplied,
    patchApplyError: params.patchApplyError,
    failToPassPassed,
    failToPassTotal: f2pTargets.length,
    passToPassPassed,
    passToPassTotal: p2pTargets.length,
    resolved,
    testOutputTail: combined.trim().split(/\r?\n/).slice(-30).join("\n").slice(-3000),
    gradingWallMs: params.gradingWallMs
  };
}

/**
 * Evaluates a candidate `modelPatch` in a brand-new untouched official SWE-bench container
 * by applying `modelPatch` + official `task.testPatch` and running the repo's official grader
 * (`pytest -rA` for pytest/xarray/sphinx or `python tests/runtests.py` for Django).
 */
export async function gradeModelPatchInOfficialContainer(params: {
  task: SweBenchClTask;
  modelPatch: string;
  timeoutMs?: number;
}): Promise<SweBenchClGradeResult> {
  const t0 = performance.now();
  const profile = resolveRepoEvalProfile(params.task.repo);
  const f2pTargets =
    profile.testRunner === "django"
      ? params.task.failToPass.map((s) => s.trim()).filter(Boolean)
      : params.task.failToPass.filter(isValidPytestNodeId);
  const p2pTargets =
    profile.testRunner === "django"
      ? params.task.passToPass.map((s) => s.trim()).filter(Boolean)
      : params.task.passToPass.filter(isValidPytestNodeId);

  const normalizedPatch = params.modelPatch.replace(/\r\n/g, "\n");
  if (!normalizedPatch.trim()) {
    return {
      patchNonEmpty: false,
      patchApplied: false,
      patchApplyError: "Empty git diff (model made no source edits).",
      failToPassPassed: 0,
      failToPassTotal: f2pTargets.length,
      passToPassPassed: 0,
      passToPassTotal: p2pTargets.length,
      resolved: false,
      testOutputTail: "",
      gradingWallMs: Math.round(performance.now() - t0)
    };
  }

  let gradeCid = "";
  try {
    const startRes = await execAsync(
      "docker",
      [
        "run",
        "-d",
        "--label",
        EVAL_CONTAINER_LABEL,
        "-e",
        "PYTHONIOENCODING=utf-8",
        "-e",
        "LANG=C.UTF-8",
        "-e",
        "LC_ALL=C.UTF-8",
        "-w",
        "/testbed",
        params.task.dockerImage,
        "sleep",
        "600"
      ],
      { timeoutMs: 60_000 }
    );
    if (startRes.status !== 0 || !startRes.stdout.trim()) {
      throw new Error(
        `Failed to boot grading container ${params.task.dockerImage}: ${startRes.stderr || startRes.stdout}`
      );
    }
    gradeCid = startRes.stdout.trim();

    let applyRes = await execAsync(
      "docker",
      ["exec", "-i", gradeCid, "git", "-C", "/testbed", "apply", "-v", "-"],
      { timeoutMs: 30_000, stdin: normalizedPatch.endsWith("\n") ? normalizedPatch : `${normalizedPatch}\n` }
    );
    if (applyRes.status !== 0) {
      applyRes = await execAsync(
        "docker",
        [
          "exec",
          "-i",
          gradeCid,
          "git",
          "-C",
          "/testbed",
          "apply",
          "--recount",
          "--ignore-whitespace",
          "-v",
          "-"
        ],
        { timeoutMs: 30_000, stdin: normalizedPatch.endsWith("\n") ? normalizedPatch : `${normalizedPatch}\n` }
      );
    }
    if (applyRes.status !== 0) {
      return {
        patchNonEmpty: true,
        patchApplied: false,
        patchApplyError: (applyRes.stderr || applyRes.stdout).trim().slice(0, 800),
        failToPassPassed: 0,
        failToPassTotal: f2pTargets.length,
        passToPassPassed: 0,
        passToPassTotal: p2pTargets.length,
        resolved: false,
        testOutputTail: (applyRes.stderr || applyRes.stdout).trim().slice(0, 1200),
        gradingWallMs: Math.round(performance.now() - t0)
      };
    }

    const testPatch = params.task.testPatch.replace(/\r\n/g, "\n");
    const testPatchRes = await execAsync(
      "docker",
      ["exec", "-i", gradeCid, "git", "-C", "/testbed", "apply", "-v", "-"],
      { timeoutMs: 30_000, stdin: testPatch.endsWith("\n") ? testPatch : `${testPatch}\n` }
    );
    if (testPatchRes.status !== 0) {
      return {
        patchNonEmpty: true,
        patchApplied: false,
        patchApplyError: `Official test_patch conflict after model patch: ${(testPatchRes.stderr || testPatchRes.stdout).trim().slice(0, 600)}`,
        failToPassPassed: 0,
        failToPassTotal: f2pTargets.length,
        passToPassPassed: 0,
        passToPassTotal: p2pTargets.length,
        resolved: false,
        testOutputTail: (testPatchRes.stderr || testPatchRes.stdout).trim().slice(0, 1200),
        gradingWallMs: Math.round(performance.now() - t0)
      };
    }

    if (profile.testRunner === "django") {
      const djangoModules = extractDjangoTestModules(params.task);
      const djRes = await execAsync(
        "docker",
        [
          "exec",
          gradeCid,
          CONTAINER_PYTHON_BIN,
          "tests/runtests.py",
          "--verbosity",
          "2",
          "--settings=test_sqlite",
          "--parallel",
          "1",
          ...djangoModules
        ],
        { timeoutMs: params.timeoutMs ?? 240_000 }
      );
      return parseDjangoUnittestOutput({
        stdout: djRes.stdout,
        stderr: djRes.stderr,
        exitCode: djRes.status,
        task: params.task,
        patchApplied: true,
        patchNonEmpty: true,
        gradingWallMs: Math.round(performance.now() - t0)
      });
    }

    const testTargets =
      params.task.testFiles.length > 0
        ? params.task.testFiles
        : [...new Set([...f2pTargets, ...p2pTargets].map((n) => n.split("::")[0]!).filter(Boolean))];

    const pytestRes = await execAsync(
      "docker",
      [
        "exec",
        gradeCid,
        CONTAINER_PYTEST_BIN,
        "-rA",
        "--tb=short",
        "-o",
        "console_output_style=classic",
        ...testTargets
      ],
      { timeoutMs: params.timeoutMs ?? 180_000 }
    );

    return parsePytestReportOutput({
      stdout: pytestRes.stdout,
      stderr: pytestRes.stderr,
      exitCode: pytestRes.status,
      task: params.task,
      patchApplied: true,
      patchNonEmpty: true,
      gradingWallMs: Math.round(performance.now() - t0)
    });
  } finally {
    await stopEvalContainer(gradeCid);
  }
}
