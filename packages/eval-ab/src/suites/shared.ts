import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export function writeTextFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

export function runNodeSync(
  repoDir: string,
  args: readonly string[],
  envOverrides: Record<string, string | undefined> = {}
): { status: number | null; stdout: string; stderr: string; combined: string } {
  const res = spawnSync(process.execPath, [...args], {
    cwd: repoDir,
    env: { ...process.env, ...envOverrides },
    encoding: "utf8",
    windowsHide: true,
    timeout: 20_000
  });
  const stdout = res.stdout ?? "";
  const stderr = res.stderr ?? "";
  return {
    status: res.status,
    stdout,
    stderr,
    combined: `${stdout}\n${stderr}`.trim()
  };
}

export function runPythonSync(
  repoDir: string,
  args: readonly string[],
  envOverrides: Record<string, string | undefined> = {}
): { status: number | null; stdout: string; stderr: string; combined: string } {
  const pyBin = process.env["RSION_EVAL_PYTHON"]?.trim() || "python";
  const res = spawnSync(pyBin, [...args], {
    cwd: repoDir,
    env: { ...process.env, ...envOverrides },
    encoding: "utf8",
    windowsHide: true,
    timeout: 30_000
  });
  const stdout = res.stdout ?? "";
  const stderr = res.stderr ?? "";
  return {
    status: res.status,
    stdout,
    stderr,
    combined: `${stdout}\n${stderr}`.trim()
  };
}

export function populatePythonBackgroundModules(
  repoDir: string,
  specs: ReadonlyArray<{
    readonly baseDir: string;
    readonly domain: string;
    readonly moduleNames: readonly string[];
  }>
): void {
  for (const spec of specs) {
    writeTextFile(
      path.join(repoDir, spec.baseDir, "__init__.py"),
      `"""${spec.domain} package."""\n`
    );
    writeTextFile(
      path.join(repoDir, spec.baseDir, "config.json"),
      JSON.stringify({ domain: spec.domain, strictSchema: true, batchSize: 5000 }, null, 2) + "\n"
    );
    for (const modName of spec.moduleNames) {
      const pyIdent = modName.replace(/-/g, "_");
      writeTextFile(
        path.join(repoDir, spec.baseDir, `${pyIdent}.py`),
        `"""${spec.domain}.${pyIdent} module."""\n\n\ndef run_${pyIdent}(ctx=None):\n    data = ctx or {}\n    return {"ok": True, "domain": ${JSON.stringify(spec.domain)}, "module": ${JSON.stringify(pyIdent)}, "seq": int(data.get("seq", 0))}\n`
      );
      writeTextFile(
        path.join(repoDir, spec.baseDir, "docs", `${modName}.md`),
        `## ${modName}\n\nDeterministic ${spec.domain} pipeline component ${modName}.\n`
      );
    }
  }
}

export function populateTsBackgroundModules(
  repoDir: string,
  specs: ReadonlyArray<{
    readonly baseDir: string;
    readonly domain: string;
    readonly moduleNames: readonly string[];
  }>
): void {
  for (const spec of specs) {
    writeTextFile(
      path.join(repoDir, spec.baseDir, "README.md"),
      `# ${spec.domain}\n\nStrict TypeScript domain modules for ${spec.domain}.\n`
    );
    for (const modName of spec.moduleNames) {
      const ident = modName.replace(/-/g, "_");
      writeTextFile(
        path.join(repoDir, spec.baseDir, `${modName}.ts`),
        `export interface ${ident}_result {\n  readonly ok: boolean;\n  readonly domain: string;\n  readonly module: string;\n}\n\nexport function run_${ident}(seq = 0): ${ident}_result {\n  return { ok: seq >= 0, domain: ${JSON.stringify(spec.domain)}, module: ${JSON.stringify(modName)} };\n}\n`
      );
      writeTextFile(
        path.join(repoDir, spec.baseDir, "docs", `${modName}.md`),
        `## ${modName}\n\nStrict TypeScript module for ${spec.domain}.\n`
      );
    }
  }
}

/**
 * Populates realistic background modules/configs/docs in a multi-package or multi-service tree
 * so simple whole-repo `cat` loops exceed normal turn shortcuts and resemble real production workspaces.
 */
export function populateBackgroundModules(
  repoDir: string,
  specs: ReadonlyArray<{
    readonly baseDir: string;
    readonly domain: string;
    readonly moduleNames: readonly string[];
  }>
): void {
  for (const spec of specs) {
    writeTextFile(
      path.join(repoDir, spec.baseDir, "README.md"),
      `# ${spec.domain}\n\nInternal service module group for ${spec.domain}.\n`
    );
    writeTextFile(
      path.join(repoDir, spec.baseDir, "config.json"),
      JSON.stringify(
        {
          service: spec.domain,
          telemetrySampling: 0.25,
          retryBudgetMs: 1200,
          strictSchema: true
        },
        null,
        2
      ) + "\n"
    );
    for (const modName of spec.moduleNames) {
      writeTextFile(
        path.join(repoDir, spec.baseDir, "src", `${modName}.mjs`),
        `export const ${modName.replace(/-/g, "_")}_meta = { domain: ${JSON.stringify(spec.domain)}, module: ${JSON.stringify(modName)}, version: "1.0.0" };\n\nexport function run_${modName.replace(/-/g, "_")}(ctx = {}) {\n  return { ok: true, domain: ${JSON.stringify(spec.domain)}, module: ${JSON.stringify(modName)}, ts: ctx.ts ?? 0 };\n}\n`
      );
      writeTextFile(
        path.join(repoDir, spec.baseDir, "docs", `${modName}.md`),
        `## ${modName}\n\nResponsible for deterministic ${spec.domain} ${modName} handling.\n`
      );
    }
  }
}
