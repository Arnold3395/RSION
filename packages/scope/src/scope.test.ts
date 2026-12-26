import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectScopeSchema, type ScopeResolveInput as UhalScopeResolveInput } from "@rsion/uhal";
import {
  DEFAULT_RSION_EXCLUDE_ENTRIES,
  RSION_EXCLUDE_END,
  RSION_EXCLUDE_START,
  canonicalizeFsPath,
  collectDriftAnchors,
  collectDriftAnchorsAsync,
  compareDriftAnchors,
  ensureGitInfoExclude,
  extractIntentClusterTokens,
  hasAnchorDrift,
  isManifestDriftSensitiveAsset,
  normalizeAnchorKey,
  normalizeGitRemoteUrl,
  normalizePathString,
  parseGitConfigRemoteUrl,
  removeGitInfoExclude,
  resolveDbSchemaScope,
  resolveGitCommonDir,
  resolveGitRepoInfo,
  resolveProjectScope,
  resolveWebOriginScope,
  stripDsnCredentials,
  toPosixRelative
} from "./index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `rsion-scope-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "RSION Test",
      GIT_AUTHOR_EMAIL: "test@rsion.dev",
      GIT_COMMITTER_NAME: "RSION Test",
      GIT_COMMITTER_EMAIL: "test@rsion.dev"
    }
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      // ignore Windows transient cleanup errors
    }
  }
});

describe("@rsion/scope — Windows & POSIX Path Normalization", () => {
  it("normalizes Windows drive letters, backslashes, trailing slashes, and extended prefixes", () => {
    expect(normalizePathString("D:\\Code\\RSION\\")).toBe("d:/Code/RSION");
    expect(normalizePathString("d:/Code/RSION///")).toBe("d:/Code/RSION");
    expect(normalizePathString("\\\\?\\C:\\Users\\Alice\\Proj\\")).toBe("c:/Users/Alice/Proj");
    expect(normalizePathString("\\\\?\\UNC\\fileserver\\share\\repo\\")).toBe(
      "//fileserver/share/repo"
    );
    expect(normalizePathString("C:\\")).toBe("c:/");
    expect(normalizePathString("/")).toBe("/");
    expect(normalizePathString("/home/alice/project/")).toBe("/home/alice/project");
    expect(toPosixRelative("D:\\Code\\RSION", "d:/Code/RSION/packages/scope")).toBe(
      "packages/scope"
    );
  });

  it("produces identical workspace_dir projectId for mixed-slash and drive-case variations", () => {
    const tmp = makeTempDir("winpath");
    const subDir = path.join(tmp, "plain-workspace");
    fs.mkdirSync(subDir, { recursive: true });

    const forward = subDir.replace(/\\/g, "/");
    const withTrailing = `${forward}/`;
    const swappedDrive =
      /^[A-Za-z]:/.test(subDir)
        ? (subDir[0] === subDir[0]!.toUpperCase()
            ? subDir[0]!.toLowerCase()
            : subDir[0]!.toUpperCase()) + subDir.slice(1)
        : subDir;

    const s1 = resolveProjectScope({ cwd: subDir, env: {} });
    const s2 = resolveProjectScope({ cwd: forward, env: {} });
    const s3 = resolveProjectScope({ cwd: withTrailing, env: {} });
    const s4 = resolveProjectScope({ cwd: swappedDrive, env: {} });

    expect(s1.resolverType).toBe("workspace_dir");
    expect(s1.projectId).toMatch(/^dir:[a-f0-9]{16}$/);
    expect(s2.projectId).toBe(s1.projectId);
    expect(s3.projectId).toBe(s1.projectId);
    expect(s4.projectId).toBe(s1.projectId);
    expect(s1.workspaceRoot).toBe(canonicalizeFsPath(subDir));
    expect(ProjectScopeSchema.parse(s1).projectId).toBe(s1.projectId);
  });
});

describe("@rsion/scope — Git Repo, Monorepo subScope, Worktree commondir & info/exclude", () => {
  it("normalizes HTTPS, SSH, SCP, and credential-bearing git remote URLs identically", () => {
    const expected = "git:github.com/acme-org/rsion-core";
    expect(normalizeGitRemoteUrl("https://github.com/Acme-Org/RSION-Core.git")).toBe(expected);
    expect(normalizeGitRemoteUrl("https://ghp_secretToken123456@github.com/Acme-Org/RSION-Core.git")).toBe(
      expected
    );
    expect(
      normalizeGitRemoteUrl("https://alice:p@ssword!@github.com:443/Acme-Org/RSION-Core/")
    ).toBe(expected);
    expect(normalizeGitRemoteUrl("git@github.com:Acme-Org/RSION-Core.git")).toBe(expected);
    expect(normalizeGitRemoteUrl("ssh://git@github.com:22/Acme-Org/RSION-Core.git")).toBe(expected);
    expect(normalizeGitRemoteUrl("git://github.com/Acme-Org/RSION-Core.git")).toBe(expected);

    // Non-default port preserved
    expect(normalizeGitRemoteUrl("ssh://git@gitlab.corp.internal:2222/Team/Service.git")).toBe(
      "git:gitlab.corp.internal:2222/team/service"
    );

    // Azure DevOps SSH :v3 path syntax
    expect(normalizeGitRemoteUrl("ssh://git@ssh.dev.azure.com:v3/MyOrg/MyProj/MyRepo")).toBe(
      "git:ssh.dev.azure.com/v3/myorg/myproj/myrepo"
    );

    // Ensure no credentials ever leak
    const withCreds = normalizeGitRemoteUrl("https://admin:SuperSecret999@git.corp.local/org/app.git");
    expect(withCreds).toBe("git:git.corp.local/org/app");
    expect(withCreds).not.toContain("SuperSecret999");
    expect(withCreds).not.toContain("admin");
  });

  it("parses remote.origin.url from git config ignoring upstream remotes and comments", () => {
    const cfg = [
      "[core]",
      "\trepositoryformatversion = 0",
      '[remote "upstream"]',
      "\turl = https://github.com/other/upstream.git",
      '[remote "origin"]',
      "\t# origin url with inline comment",
      '\turl = "https://token:secret@github.com/RSION/Demo.git" ; trailing comment',
      "\tfetch = +refs/heads/*:refs/remotes/origin/*"
    ].join("\r\n");

    expect(parseGitConfigRemoteUrl(cfg, "origin")).toBe(
      "https://token:secret@github.com/RSION/Demo.git"
    );
    expect(normalizeGitRemoteUrl(parseGitConfigRemoteUrl(cfg, "origin")!)).toBe(
      "git:github.com/rsion/demo"
    );
  });

  it("resolves real git repo + monorepo subScope + real git worktree commondir + info/exclude", () => {
    const sandbox = makeTempDir("git-worktree");
    const mainRepo = path.join(sandbox, "main-repo");
    const wtRepo = path.join(sandbox, "feature-wt");
    fs.mkdirSync(mainRepo, { recursive: true });

    // Initialize real git repo with origin remote, monorepo packages, and .gitignore
    runGit(mainRepo, ["init", "-b", "main"]);
    runGit(mainRepo, [
      "remote",
      "add",
      "origin",
      "https://oauth2:ghp_secret12345@github.com/RSION-Org/Monorepo-App.git"
    ]);
    fs.writeFileSync(path.join(mainRepo, ".gitignore"), "node_modules/\ndist/\n", "utf8");
    fs.writeFileSync(
      path.join(mainRepo, "package.json"),
      JSON.stringify({ name: "root-mono", private: true }),
      "utf8"
    );
    const pkgApiSrc = path.join(mainRepo, "packages", "api", "src");
    const pyServiceSrc = path.join(mainRepo, "services", "ml", "src");
    const rustCrateSrc = path.join(mainRepo, "crates", "engine", "src");
    const goSvcSrc = path.join(mainRepo, "go-svc", "cmd");
    fs.mkdirSync(pkgApiSrc, { recursive: true });
    fs.mkdirSync(pyServiceSrc, { recursive: true });
    fs.mkdirSync(rustCrateSrc, { recursive: true });
    fs.mkdirSync(goSvcSrc, { recursive: true });
    fs.writeFileSync(
      path.join(mainRepo, "packages", "api", "package.json"),
      JSON.stringify({ name: "@mono/api" }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(mainRepo, "services", "ml", "pyproject.toml"),
      '[project]\nname = "ml-svc"\n',
      "utf8"
    );
    fs.writeFileSync(
      path.join(mainRepo, "crates", "engine", "Cargo.toml"),
      '[package]\nname = "engine"\n',
      "utf8"
    );
    fs.writeFileSync(
      path.join(mainRepo, "go-svc", "go.mod"),
      "module example.com/go-svc\n\ngo 1.23\n",
      "utf8"
    );
    fs.writeFileSync(path.join(pkgApiSrc, "index.ts"), "export const ok = true;\n", "utf8");

    runGit(mainRepo, ["add", "."]);
    runGit(mainRepo, ["commit", "-m", "initial commit"]);

    // Create a REAL git worktree
    runGit(mainRepo, ["worktree", "add", "-b", "feat/worktree-test", wtRepo]);

    // Verify worktree `.git` is a file (not directory)
    expect(fs.statSync(path.join(wtRepo, ".git")).isFile()).toBe(true);

    // 1. Main repo root resolution
    const mainScope = resolveProjectScope({ cwd: mainRepo, env: {} });
    expect(mainScope.resolverType).toBe("git_repo");
    expect(mainScope.projectId).toBe("git:github.com/rsion-org/monorepo-app");
    expect(mainScope.projectId).not.toContain("ghp_secret12345");
    expect(mainScope.subScope).toBeUndefined();
    expect(mainScope.workspaceRoot).toBe(canonicalizeFsPath(mainRepo));

    // 2. Monorepo subScope detection for JS, Python, and Rust sub-packages
    const apiScope = resolveProjectScope({ cwd: pkgApiSrc, env: {} });
    expect(apiScope.projectId).toBe("git:github.com/rsion-org/monorepo-app");
    expect(apiScope.subScope).toBe("packages/api");
    expect(apiScope.driftAnchors["file:package.json"]).toMatch(/^sha256:[a-f0-9]{16}$/);
    expect(apiScope.driftAnchors["file:packages/api/package.json"]).toMatch(/^sha256:[a-f0-9]{16}$/);

    const pyScope = resolveProjectScope({ cwd: pyServiceSrc, env: {} });
    expect(pyScope.subScope).toBe("services/ml");

    const rustScope = resolveProjectScope({ cwd: rustCrateSrc, env: {} });
    expect(rustScope.subScope).toBe("crates/engine");

    const goScope = resolveProjectScope({ cwd: goSvcSrc, env: {} });
    expect(goScope.subScope).toBe("go-svc");

    // Passing a file path inside a subpackage resolves to the same repo & subScope
    const fileScope = resolveProjectScope({ cwd: path.join(pkgApiSrc, "index.ts"), env: {} });
    expect(fileScope.projectId).toBe(mainScope.projectId);
    expect(fileScope.subScope).toBe("packages/api");

    // 3. Worktree resolution via `.git` file + `commondir` -> SAME projectId + worktree root!
    const wtApiDir = path.join(wtRepo, "packages", "api", "src");
    const wtGitInfo = resolveGitRepoInfo(wtApiDir);
    expect(wtGitInfo).not.toBeNull();
    expect(wtGitInfo!.isWorktree).toBe(true);
    expect(wtGitInfo!.commonGitDir).toBe(canonicalizeFsPath(path.join(mainRepo, ".git")));
    expect(wtGitInfo!.gitDir).not.toBe(wtGitInfo!.commonGitDir);

    const wtScope = resolveProjectScope({ cwd: wtApiDir, env: {} });
    expect(wtScope.resolverType).toBe("git_repo");
    expect(wtScope.projectId).toBe(mainScope.projectId);
    expect(wtScope.workspaceRoot).toBe(canonicalizeFsPath(wtRepo));
    expect(wtScope.subScope).toBe("packages/api");

    // 4. Safe `.git/info/exclude` invoked FROM the worktree -> updates `<main>/.git/info/exclude`, NEVER `.gitignore`!
    const mainGitignoreBefore = fs.readFileSync(path.join(mainRepo, ".gitignore"), "utf8");
    const wtGitignoreBefore = fs.readFileSync(path.join(wtRepo, ".gitignore"), "utf8");
    const sharedExcludePath = path.join(mainRepo, ".git", "info", "exclude");
    const existingExclude = fs.existsSync(sharedExcludePath)
      ? fs.readFileSync(sharedExcludePath, "utf8")
      : "";
    fs.writeFileSync(sharedExcludePath, `${existingExclude}\n# user-custom-rule\n*.bak\n`, "utf8");

    const excludeRes1 = ensureGitInfoExclude(wtRepo);
    expect(excludeRes1.isGitRepo).toBe(true);
    expect(excludeRes1.isWorktree).toBe(true);
    expect(excludeRes1.updated).toBe(true);
    expect(excludeRes1.commonGitDir).toBe(canonicalizeFsPath(path.join(mainRepo, ".git")));
    expect(excludeRes1.excludeFilePath).toBe(canonicalizeFsPath(sharedExcludePath));
    expect(excludeRes1.entries).toEqual([...DEFAULT_RSION_EXCLUDE_ENTRIES]);

    const excludeContent = fs.readFileSync(sharedExcludePath, "utf8");
    expect(excludeContent).toContain("# user-custom-rule");
    expect(excludeContent).toContain("*.bak");
    expect(excludeContent).toContain(RSION_EXCLUDE_START);
    expect(excludeContent).toContain(".agents/skills/rsion-*/");
    expect(excludeContent).toContain(".claude/skills/rsion-*/");
    expect(excludeContent).toContain(RSION_EXCLUDE_END);
    expect(excludeContent).not.toContain("AGENTS.md");

    // Idempotent second call
    const excludeRes2 = ensureGitInfoExclude(wtRepo);
    expect(excludeRes2.updated).toBe(false);

    // Untracked AGENTS.md gets added when includeAgentsMd=true
    fs.writeFileSync(path.join(wtRepo, "AGENTS.md"), "# temp\n", "utf8");
    const excludeRes3 = ensureGitInfoExclude(wtRepo, { includeAgentsMd: true });
    expect(excludeRes3.updated).toBe(true);
    expect(excludeRes3.entries).toContain("AGENTS.md");
    expect(fs.readFileSync(sharedExcludePath, "utf8")).toContain("AGENTS.md");

    // Tracked AGENTS.md is NOT added to info/exclude when checkAgentsMdTracked=true
    runGit(wtRepo, ["add", "-f", "AGENTS.md"]);
    const excludeRes4 = ensureGitInfoExclude(wtRepo, { includeAgentsMd: true });
    expect(excludeRes4.entries).not.toContain("AGENTS.md");
    expect(fs.readFileSync(sharedExcludePath, "utf8")).not.toContain("AGENTS.md");

    // Verify `.gitignore` in BOTH main repo and worktree was NEVER modified
    expect(fs.readFileSync(path.join(mainRepo, ".gitignore"), "utf8")).toBe(mainGitignoreBefore);
    expect(fs.readFileSync(path.join(wtRepo, ".gitignore"), "utf8")).toBe(wtGitignoreBefore);

    // Verify git status ignores `.agents/skills/rsion-foo/SKILL.md` in the worktree!
    const projectedSkillDir = path.join(wtRepo, ".agents", "skills", "rsion-demo");
    fs.mkdirSync(projectedSkillDir, { recursive: true });
    fs.writeFileSync(path.join(projectedSkillDir, "SKILL.md"), "# Demo\n", "utf8");
    const untrackedOut = runGit(wtRepo, ["status", "--porcelain", ".agents/skills/rsion-demo/SKILL.md"]);
    expect(untrackedOut.trim()).toBe("");

    // Clean removal of managed fence preserves user rules
    const removeRes = removeGitInfoExclude(wtRepo);
    expect(removeRes.removed).toBe(true);
    const afterRemove = fs.readFileSync(sharedExcludePath, "utf8");
    expect(afterRemove).toContain("# user-custom-rule");
    expect(afterRemove).toContain("*.bak");
    expect(afterRemove).not.toContain(RSION_EXCLUDE_START);
  });

  it("assigns the same git-local projectId for a local-only git repo and its worktree", () => {
    const sandbox = makeTempDir("git-local-wt");
    const mainRepo = path.join(sandbox, "local-repo");
    const wtRepo = path.join(sandbox, "local-wt");
    fs.mkdirSync(mainRepo, { recursive: true });

    runGit(mainRepo, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(mainRepo, "README.md"), "# local only\n", "utf8");
    runGit(mainRepo, ["add", "."]);
    runGit(mainRepo, ["commit", "-m", "init"]);
    runGit(mainRepo, ["worktree", "add", "-b", "wt", wtRepo]);

    const sMain = resolveProjectScope({ cwd: mainRepo, env: {} });
    const sWt = resolveProjectScope({ cwd: wtRepo, env: {} });

    expect(sMain.resolverType).toBe("git_repo");
    expect(sMain.projectId).toMatch(/^git-local:[a-f0-9]{16}$/);
    expect(sWt.projectId).toBe(sMain.projectId);
    expect(resolveGitCommonDir(wtRepo)?.commonGitDir).toBe(
      resolveGitCommonDir(mainRepo)?.commonGitDir
    );
  });

  it("handles ensureGitInfoExclude safely on a non-git directory without creating .gitignore", () => {
    const plain = makeTempDir("non-git");
    const res = ensureGitInfoExclude(plain);
    expect(res.isGitRepo).toBe(false);
    expect(res.updated).toBe(false);
    expect(res.excludeFilePath).toBeNull();
    expect(fs.existsSync(path.join(plain, ".gitignore"))).toBe(false);
  });

  it("handles submodule .git file without commondir, CRLF exclude preservation, and local file:// remotes", () => {
    expect(normalizeGitRemoteUrl("file:///D:/Repos/Upstream.git")).toMatch(/^git-local:[a-f0-9]{16}$/);
    expect(normalizeGitRemoteUrl("file:///D:/Repos/Upstream.git")).toBe(
      normalizeGitRemoteUrl("D:\\Repos\\Upstream")
    );

    const sandbox = makeTempDir("submodule");
    const fakeModulesGitDir = path.join(sandbox, ".git-modules", "sub-a");
    const subCheckout = path.join(sandbox, "vendor", "sub-a");
    fs.mkdirSync(fakeModulesGitDir, { recursive: true });
    fs.mkdirSync(subCheckout, { recursive: true });
    fs.writeFileSync(
      path.join(fakeModulesGitDir, "config"),
      '[remote "origin"]\n\turl = git@github.com:org/sub-a.git\n',
      "utf8"
    );
    fs.writeFileSync(
      path.join(subCheckout, ".git"),
      `gitdir: ../../.git-modules/sub-a\n`,
      "utf8"
    );

    const info = resolveGitRepoInfo(subCheckout);
    expect(info).not.toBeNull();
    expect(info!.isWorktree).toBe(false);
    expect(info!.commonGitDir).toBe(canonicalizeFsPath(fakeModulesGitDir));
    expect(info!.projectId).toBe("git:github.com/org/sub-a");

    // Pre-populate CRLF exclude file with rules before & after where fence will live
    const excludeDir = path.join(fakeModulesGitDir, "info");
    fs.mkdirSync(excludeDir, { recursive: true });
    const excludeFile = path.join(excludeDir, "exclude");
    fs.writeFileSync(excludeFile, "*.tmp\r\n# RSION:START\r\nold-entry/\r\n# RSION:END\r\nkeep-me/\r\n", "utf8");

    const res = ensureGitInfoExclude(subCheckout);
    expect(res.updated).toBe(true);
    const updated = fs.readFileSync(excludeFile, "utf8");
    expect(updated).toBe(
      "*.tmp\r\n# RSION:START\r\n.agents/skills/rsion-*/\r\n.claude/skills/rsion-*/\r\n# RSION:END\r\nkeep-me/\r\n"
    );
  });
});

describe("@rsion/scope — All 6 Domain Resolvers & Priority Chain", () => {
  it("resolves explicit_tag from input or RSION_PROJECT_ID env with top priority", () => {
    const tmp = makeTempDir("explicit");
    fs.writeFileSync(path.join(tmp, "package.json"), '{"name":"demo"}', "utf8");

    const s1 = resolveProjectScope({
      explicitProjectId: "My Custom Project!",
      cwd: tmp,
      url: "https://app.linear.app/acme",
      env: {}
    });
    expect(s1.resolverType).toBe("explicit_tag");
    expect(s1.projectId).toBe("custom:my-custom-project");
    expect(s1.workspaceRoot).toBe(canonicalizeFsPath(tmp));
    expect(s1.driftAnchors["file:package.json"]).toMatch(/^sha256:[a-f0-9]{16}$/);

    const s2 = resolveProjectScope({
      explicitProjectId: "team:payments-core",
      env: {}
    });
    expect(s2.resolverType).toBe("explicit_tag");
    expect(s2.projectId).toBe("team:payments-core");

    const sEnv = resolveProjectScope({
      url: "https://app.linear.app/acme",
      env: { RSION_PROJECT_ID: "env-tag-proj" }
    });
    expect(sEnv.resolverType).toBe("explicit_tag");
    expect(sEnv.projectId).toBe("custom:env-tag-proj");
  });

  it("resolves web_origin with tenant extraction, generic route exclusion, and credential stripping", () => {
    const linear = resolveProjectScope({
      url: "https://user:supersecret@app.linear.app/acme/team/ENG/issues/123?token=leak#frag",
      domOrStateHash: "dom-v1-abc",
      env: {}
    });
    expect(linear.resolverType).toBe("web_origin");
    expect(linear.projectId).toBe("web:app.linear.app/acme");
    expect(linear.subScope).toBe("acme/team");
    expect(linear.workspaceRoot).toBeUndefined();
    expect(linear.driftAnchors["web:origin_fingerprint"]).toMatch(/^sha256:[a-f0-9]{16}$/);
    expect(JSON.stringify(linear)).not.toContain("supersecret");
    expect(JSON.stringify(linear)).not.toContain("token=leak");

    // Tenant container prefix (`/orgs/acme/...`)
    const consoleOrg = resolveWebOriginScope("https://console.saas.io/orgs/acme-corp/billing/999");
    expect(consoleOrg?.projectId).toBe("web:console.saas.io/acme-corp");
    expect(consoleOrg?.subScope).toBe("orgs/acme-corp");

    // Generic first segment (`/dashboard`, `/api`, `/settings`) does NOT become a tenant
    const generic = resolveProjectScope({
      url: "https://portal.example.com/dashboard/overview",
      env: {}
    });
    expect(generic.resolverType).toBe("web_origin");
    expect(generic.projectId).toBe("web:portal.example.com");
    expect(generic.subScope).toBe("dashboard/overview");

    // Non-default port preserved
    const localWeb = resolveProjectScope({
      url: "http://localhost:3000/acme",
      env: {}
    });
    expect(localWeb.projectId).toBe("web:localhost:3000/acme");

    // Non-HTTP scheme is ignored by web_origin
    expect(resolveWebOriginScope("postgres://user:pass@db.local/app")).toBeNull();
  });

  it("resolves db_schema with strict credential stripping across URI, libpq, ADO.NET, and meta objects", () => {
    const uri1 = "postgresql://alice:P@ssw0rd!Secret@db.prod.internal:5432/orders?schema=billing&sslmode=require";
    const uri2 = "postgres://bob:CompletelyDifferentPass99@db.prod.internal/orders?currentSchema=billing&password=leak";
    const libpq = "host=db.prod.internal port=5432 dbname=orders user=charlie password='my secret' options='-c search_path=billing'";
    const metaObj: UhalScopeResolveInput = {
      dbDsnOrMeta: {
        dialect: "postgres",
        host: "db.prod.internal",
        database: "orders",
        schema: "billing"
      }
    };

    const s1 = resolveProjectScope({ dbDsnOrMeta: uri1, env: {} });
    const s2 = resolveProjectScope({ dbDsnOrMeta: uri2, env: {} });
    const s3 = resolveProjectScope({ dbDsnOrMeta: libpq, env: {} });
    const s4 = resolveProjectScope({ ...metaObj, env: {} });

    expect(s1.resolverType).toBe("db_schema");
    expect(s1.projectId).toMatch(/^db:[a-f0-9]{16}$/);
    expect(s1.subScope).toBe("billing");
    expect(s2.projectId).toBe(s1.projectId);
    expect(s3.projectId).toBe(s1.projectId);
    expect(s4.projectId).toBe(s1.projectId);

    // Different schema produces a different fingerprint
    const sOtherSchema = resolveProjectScope({
      dbDsnOrMeta: {
        dialect: "postgres",
        host: "db.prod.internal",
        database: "orders",
        schema: "analytics"
      },
      env: {}
    });
    expect(sOtherSchema.projectId).not.toBe(s1.projectId);
    expect(sOtherSchema.subScope).toBe("analytics");

    // Credentials never appear in sanitized DSN or resolved scope
    const sanitized = stripDsnCredentials(uri1);
    expect(sanitized).toBe("postgres://db.prod.internal/orders?schema=billing&sslmode=require");
    expect(sanitized).not.toContain("alice");
    expect(sanitized).not.toContain("P@ssw0rd!Secret");

    const sanitizedQueryLeak = stripDsnCredentials(uri2);
    expect(sanitizedQueryLeak).not.toContain("bob");
    expect(sanitizedQueryLeak).not.toContain("CompletelyDifferentPass99");
    expect(sanitizedQueryLeak).not.toContain("password=leak");

    // ADO.NET & Redis & Meta with extra secret fields
    const ado = resolveDbSchemaScope(
      "Server=sql.corp.local,1433;Database=erp;User Id=sa;Password=TopSecret!1;Schema=dbo"
    );
    expect(ado?.dialect).toBe("mssql");
    expect(ado?.host).toBe("sql.corp.local");
    expect(ado?.database).toBe("erp");
    expect(ado?.subScope).toBe("dbo");
    expect(JSON.stringify(ado)).not.toContain("TopSecret");

    const metaWithPass = resolveDbSchemaScope({
      dialect: "postgres",
      host: "db.prod.internal",
      database: "orders",
      schema: "billing",
      user: "root",
      password: "do-not-hash-or-leak-me"
    });
    expect(metaWithPass?.projectId).toBe(s1.projectId);
    expect(JSON.stringify(metaWithPass)).not.toContain("do-not-hash-or-leak-me");

    // MongoDB SRV, Redis password-only, and SQLite DSN stripping
    const mongo = resolveDbSchemaScope(
      "mongodb+srv://ops:s3cr3t@p@ss@cluster0.demo.mongodb.net/events?authSource=admin&token=leak"
    );
    expect(mongo?.dialect).toBe("mongodb");
    expect(mongo?.host).toBe("cluster0.demo.mongodb.net");
    expect(mongo?.database).toBe("events");
    expect(stripDsnCredentials("redis://:supersecret@cache.local:6379/0")).toBe(
      "redis://cache.local/0"
    );
    expect(stripDsnCredentials("sqlite:///C:/Data/app.db?mode=ro&token=secret")).toBe(
      "sqlite:///c:/data/app.db?mode=ro"
    );

    // Empty dbDsnOrMeta object does NOT trigger db_schema; falls through to session_cluster
    const emptyDb = resolveProjectScope({
      dbDsnOrMeta: {},
      intentText: "deploy kafka consumer",
      env: {}
    });
    expect(emptyDb.resolverType).toBe("session_cluster");
  });

  it("resolves session_cluster deterministically for EN + CJK intents and falls back to cluster:default", () => {
    const s1 = resolveProjectScope({
      intentText: "Please optimize the postgres billing query latency in production",
      env: {}
    });
    const s2 = resolveProjectScope({
      intentText: "latency billing production query optimize postgres",
      env: {}
    });
    expect(s1.resolverType).toBe("session_cluster");
    expect(s1.projectId).toMatch(/^cluster:[a-f0-9]{16}$/);
    expect(s2.projectId).toBe(s1.projectId);

    const zh1 = resolveProjectScope({
      intentText: "请帮我排查 pnpm 安装依赖 报错 EPERM 问题",
      env: {}
    });
    expect(zh1.resolverType).toBe("session_cluster");
    expect(zh1.projectId).toMatch(/^cluster:[a-f0-9]{16}$/);
    expect(extractIntentClusterTokens("请帮我排查 pnpm 安装依赖 报错 EPERM").length).toBeGreaterThan(0);

    const fallbackEmpty = resolveProjectScope({ intentText: "", env: {} });
    const fallbackStopwords = resolveProjectScope({ intentText: "hi please help me with this", env: {} });
    expect(fallbackEmpty.projectId).toBe("cluster:default");
    expect(fallbackStopwords.projectId).toBe("cluster:default");
  });

  it("enforces exact 6-level priority chain: explicit_tag > git_repo > web_origin > db_schema > workspace_dir > session_cluster", () => {
    const plainDir = makeTempDir("priority-plain");

    // web_origin beats db_schema and non-git workspace_dir
    const webOverDir = resolveProjectScope({
      cwd: plainDir,
      url: "https://app.linear.app/acme",
      dbDsnOrMeta: "postgres://u:p@db.local/app",
      intentText: "billing issue",
      env: {}
    });
    expect(webOverDir.resolverType).toBe("web_origin");

    // db_schema beats non-git workspace_dir
    const dbOverDir = resolveProjectScope({
      cwd: plainDir,
      dbDsnOrMeta: "postgres://u:p@db.local/app",
      intentText: "billing issue",
      env: {}
    });
    expect(dbOverDir.resolverType).toBe("db_schema");

    // workspace_dir beats session_cluster
    const dirOverCluster = resolveProjectScope({
      cwd: plainDir,
      intentText: "billing issue",
      env: {}
    });
    expect(dirOverCluster.resolverType).toBe("workspace_dir");
  });
});

describe("@rsion/scope — Drift Anchor Calculator & Comparator", () => {
  it("hashes key manifests (JS/TS, Python/uv, Rust, schema/API), handles >2MB stat fast hash, and normalizes CRLF/LF", async () => {
    const tmp = makeTempDir("drift");
    fs.writeFileSync(path.join(tmp, "package.json"), '{\r\n  "name": "app",\r\n  "version": "1.0.0"\r\n}\r\n', "utf8");
    fs.writeFileSync(path.join(tmp, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n", "utf8");
    fs.writeFileSync(path.join(tmp, "pyproject.toml"), '[project]\nname = "pyapp"\n', "utf8");
    fs.writeFileSync(path.join(tmp, "uv.lock"), "version = 1\n", "utf8");
    fs.writeFileSync(path.join(tmp, "Cargo.toml"), '[package]\nname = "rsapp"\n', "utf8");
    fs.writeFileSync(path.join(tmp, "openapi.yaml"), "openapi: 3.1.0\n", "utf8");
    fs.mkdirSync(path.join(tmp, "prisma"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "prisma", "schema.prisma"), "model User { id Int @id }\n", "utf8");

    const scope = resolveProjectScope({
      cwd: tmp,
      backboneModel: "claude-sonnet-4-6",
      dbSchemaHash: "v42",
      env: {}
    });

    const syncAnchors = scope.driftAnchors;
    expect(syncAnchors["file:package.json"]).toMatch(/^sha256:[a-f0-9]{16}$/);
    expect(syncAnchors["file:pnpm-lock.yaml"]).toMatch(/^sha256:[a-f0-9]{16}$/);
    expect(syncAnchors["file:pyproject.toml"]).toMatch(/^sha256:[a-f0-9]{16}$/);
    expect(syncAnchors["file:uv.lock"]).toMatch(/^sha256:[a-f0-9]{16}$/);
    expect(syncAnchors["file:Cargo.toml"]).toMatch(/^sha256:[a-f0-9]{16}$/);
    expect(syncAnchors["file:openapi.yaml"]).toMatch(/^sha256:[a-f0-9]{16}$/);
    expect(syncAnchors["file:prisma/schema.prisma"]).toMatch(/^sha256:[a-f0-9]{16}$/);
    expect(syncAnchors["model:backbone"]).toBe("claude-sonnet-4-6");
    expect(syncAnchors["db:schema_hash"]).toBe("v42");

    // Async collector produces exact identical anchors
    const asyncAnchors = await collectDriftAnchorsAsync(scope, {
      backboneModel: "claude-sonnet-4-6",
      dbSchemaHash: "v42"
    });
    expect(asyncAnchors).toEqual(syncAnchors);

    // CRLF vs LF equivalence on text manifest
    fs.writeFileSync(path.join(tmp, "package.json"), '{\n  "name": "app",\n  "version": "1.0.0"\n}\n', "utf8");
    const lfAnchors = collectDriftAnchors(scope, {
      backboneModel: "claude-sonnet-4-6",
      dbSchemaHash: "v42"
    });
    expect(lfAnchors["file:package.json"]).toBe(syncAnchors["file:package.json"]);

    // Giant file > maxFileBytes uses fast stat hash (`stat:<size>:<mtimeMs>`) without full read
    const fastAnchors = collectDriftAnchors(scope, { maxFileBytes: 10 });
    expect(fastAnchors["file:package.json"]).toMatch(/^stat:\d+:\d+$/);

    // Extra custom files with Windows backslashes normalized to POSIX, and `..` traversal ignored
    fs.mkdirSync(path.join(tmp, "api"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "api", "contract.json"), '{"v":1}', "utf8");
    const extraAnchors = collectDriftAnchors(scope, {
      extraFiles: ["api\\contract.json", "../outside.txt"]
    });
    expect(extraAnchors["file:api/contract.json"]).toMatch(/^sha256:[a-f0-9]{16}$/);
    expect(Object.keys(extraAnchors).some((k) => k.includes("outside"))).toBe(false);
  });

  it("detects file drift, model-only drift (Layer II), and normalizes Windows vs POSIX anchor keys", () => {
    const tmp = makeTempDir("drift-delta");
    fs.writeFileSync(path.join(tmp, "package.json"), '{"version":"1.0.0"}', "utf8");
    fs.writeFileSync(path.join(tmp, "openapi.yaml"), "openapi: 3.1.0\n", "utf8");

    const baseScope = resolveProjectScope({
      cwd: tmp,
      backboneModel: "claude-sonnet-4-6",
      env: {}
    });

    // 1. No drift
    const noDrift = compareDriftAnchors(baseScope.driftAnchors, { ...baseScope.driftAnchors });
    expect(noDrift.hasDrift).toBe(false);
    expect(noDrift.hasEnvironmentDrift).toBe(false);
    expect(noDrift.hasModelDrift).toBe(false);
    expect(noDrift.changedKeys).toEqual([]);

    // 2. Windows backslash vs POSIX slash anchor keys do NOT cause false drift
    const winSnapshot = {
      "file:packages\\scope\\package.json": "sha256:0123456789abcdef",
      "file:prisma\\schema.prisma": "sha256:fedcba9876543210"
    };
    const posixSnapshot = {
      "file:packages/scope/package.json": "sha256:0123456789abcdef",
      "file:prisma/schema.prisma": "sha256:fedcba9876543210"
    };
    expect(normalizeAnchorKey("file:packages\\scope\\package.json")).toBe(
      "file:packages/scope/package.json"
    );
    expect(hasAnchorDrift(winSnapshot, posixSnapshot)).toBe(false);

    // 3. Backbone model switch ONLY -> hasModelDrift=true, hasEnvironmentDrift=false
    const modelSwitch = compareDriftAnchors(baseScope.driftAnchors, {
      ...baseScope.driftAnchors,
      "model:backbone": "gpt-5.4"
    });
    expect(modelSwitch.hasDrift).toBe(true);
    expect(modelSwitch.hasModelDrift).toBe(true);
    expect(modelSwitch.hasEnvironmentDrift).toBe(false);
    expect(modelSwitch.modifiedKeys).toEqual(["model:backbone"]);
    expect(
      hasAnchorDrift(
        baseScope.driftAnchors,
        { ...baseScope.driftAnchors, "model:backbone": "gpt-5.4" },
        { ignoreModelDrift: true }
      )
    ).toBe(false);

    // 4. Manifest content mutation + file removal -> hasEnvironmentDrift=true
    fs.writeFileSync(path.join(tmp, "package.json"), '{"version":"2.0.0"}', "utf8");
    fs.unlinkSync(path.join(tmp, "openapi.yaml"));
    fs.writeFileSync(path.join(tmp, "tsconfig.json"), '{"compilerOptions":{}}', "utf8");

    const updatedScope = resolveProjectScope({
      cwd: tmp,
      backboneModel: "claude-sonnet-4-6",
      env: {}
    });
    const delta = compareDriftAnchors(baseScope.driftAnchors, updatedScope.driftAnchors);
    expect(delta.hasDrift).toBe(true);
    expect(delta.hasEnvironmentDrift).toBe(true);
    expect(delta.hasModelDrift).toBe(false);
    expect(delta.modifiedKeys).toEqual(["file:package.json"]);
    expect(delta.removedKeys).toEqual(["file:openapi.yaml"]);
    expect(delta.addedKeys).toEqual(["file:tsconfig.json"]);
    expect(delta.changedKeys).toEqual(["file:openapi.yaml", "file:package.json"]);

    // With includeAdded=true, added files also appear in changedKeys
    const deltaWithAdded = compareDriftAnchors(baseScope.driftAnchors, updatedScope.driftAnchors, {
      includeAdded: true
    });
    expect(deltaWithAdded.changedKeys).toEqual([
      "file:openapi.yaml",
      "file:package.json",
      "file:tsconfig.json"
    ]);
  });

  it("classifies only commands playbooks, scripted skills, and blocking genes as manifest-drift sensitive", () => {
    const provenArch = {
      status: "proven" as const,
      portableCore: {
        kind: "playbook_delta" as const,
        entryKind: "empirical_invariant" as const,
        section: "architecture" as const,
        statement: "src/_pytest/python.py owns package test discovery",
        rationale: "verified",
        priority: 80,
        tokenEstimate: 14,
        verifiedEvidenceRef: { episodeId: "ep1", verifierId: "cli_code_git" as const, outcome: "verified_pass" as const }
      }
    };
    const provenCmd = {
      ...provenArch,
      portableCore: { ...provenArch.portableCore, section: "commands" as const }
    };
    const advisoryProvenGene = {
      status: "proven" as const,
      portableCore: {
        kind: "strategy_gene" as const,
        title: "Advisory gene",
        preconditions: [],
        actionPolicy: { mode: "advisory" as const, rule: "prefer module", commandOrActionPatterns: ["pytest"] },
        effect: "fewer steps"
      }
    };
    const blockingGene = {
      ...advisoryProvenGene,
      status: "active" as const,
      portableCore: {
        ...advisoryProvenGene.portableCore,
        actionPolicy: { mode: "block_recommended" as const, rule: "block unsafe", commandOrActionPatterns: ["rm -rf"] }
      }
    };

    expect(isManifestDriftSensitiveAsset(provenArch)).toBe(false);
    expect(isManifestDriftSensitiveAsset(provenCmd)).toBe(true);
    expect(isManifestDriftSensitiveAsset(advisoryProvenGene)).toBe(false);
    expect(isManifestDriftSensitiveAsset(blockingGene)).toBe(true);

    // Shell / container execution rules survive ordinary project manifest changes, while project seal/npm commands remain drift-sensitive
    const msysEnvCmd = {
      status: "proven" as const,
      portableCore: {
        kind: "playbook_delta" as const,
        entryKind: "empirical_invariant" as const,
        section: "commands" as const,
        statement:
          "On MSYS/Git Bash, prefix docker exec pytest commands with MSYS_NO_PATHCONV=1; without it, /opt/miniconda3 paths are rewritten.",
        rationale: "Container environment rule",
        priority: 85,
        tokenEstimate: 22,
        verifiedEvidenceRef: { episodeId: "ep1", verifierId: "cli_code_git" as const, outcome: "verified_pass" as const }
      }
    };
    const djangoRootGene = {
      status: "active" as const,
      portableCore: {
        kind: "strategy_gene" as const,
        title: "Do not assume /testbed/django is the repository root",
        summary: "Establish active cwd",
        triggerCategories: ["shell" as const],
        commandOrActionPatterns: ["^cd /testbed/django"],
        errorSignatures: [],
        triggerKeywords: [],
        deadEnds: [],
        scopePathPatterns: [],
        failureHistory: [],
        actionPolicy: {
          mode: "block_recommended" as const,
          rule: "Avoid hardcoding /testbed/django as the checkout path; establish working directory first",
          verifiedFix: "Inspect current working directory"
        },
        verificationContract: { verifierIds: ["cli_code_git" as const], expectedSignal: "exit 0" }
      }
    };
    const sealCmd = {
      status: "proven" as const,
      portableCore: {
        kind: "playbook_delta" as const,
        entryKind: "empirical_invariant" as const,
        section: "commands" as const,
        statement: "Run node tools/seal-v1.mjs then npm run verify to lock package.json",
        rationale: "Manifest command",
        priority: 80,
        tokenEstimate: 16,
        verifiedEvidenceRef: { episodeId: "ep1", verifierId: "cli_code_git" as const, outcome: "verified_pass" as const }
      }
    };

    expect(isManifestDriftSensitiveAsset(msysEnvCmd)).toBe(false);
    expect(isManifestDriftSensitiveAsset(djangoRootGene)).toBe(false);
    expect(isManifestDriftSensitiveAsset(sealCmd)).toBe(true);
  });
});
