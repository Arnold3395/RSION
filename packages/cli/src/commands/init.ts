import * as fs from "node:fs";
import * as path from "node:path";
import { ensureDaemonTokens } from "@rsion/daemon";
import { ensureGitInfoExclude, resolveProjectScope } from "@rsion/scope";
import {
  RsionStore,
  getRsionPaths,
  loadRsionConfig,
  openDatabase,
  saveRsionConfig
} from "@rsion/storage";
import {
  CloudProviderKindSchema,
  RsionConfigSchema,
  type CloudProviderKind
} from "@rsion/uhal";
import {
  getBoolFlag,
  getNumberFlag,
  getStringFlag,
  type ParsedCliArgs
} from "../args.js";
import {
  probeMatchingDaemon,
  withOfflineWriteLock,
  type ResolvedCliContext
} from "../context.js";

function parseProviderOption(raw: string | undefined, fallback: CloudProviderKind): CloudProviderKind {
  if (!raw) return fallback;
  const parsed = CloudProviderKindSchema.safeParse(raw.toLowerCase());
  if (!parsed.success) {
    throw new Error(
      `Unsupported cloud provider "${raw}". Allowed pure cloud providers: openai, anthropic, gemini, mock (local models/Ollama are not used).`
    );
  }
  return parsed.data;
}

/**
 * `rsion init [--dir <path>] [--project <id>] [--no-project-files] [--tier1-provider ...]
 *             [--tier1-model ...] [--tier2-provider ...] [--tier2-model ...]
 *             [--daily-cap <usd>] [--monthly-cap <usd>] [--json]`
 */
export async function runInitCommand(
  args: ParsedCliArgs,
  ctx: ResolvedCliContext
): Promise<number> {
  const targetDir = path.resolve(getStringFlag(args.flags, "dir") ?? ctx.cwd);
  const explicitProject = getStringFlag(args.flags, "project");
  const noProjectFiles = getBoolFlag(args.flags, "no-project-files");
  const asJson = getBoolFlag(args.flags, "json");

  const paths = getRsionPaths(ctx.rsionHome);
  fs.mkdirSync(paths.home, { recursive: true });

  // 1. Load or initialize pure Cloud API BYOK config.yaml
  const existingCfg = loadRsionConfig(ctx.rsionHome);
  const tier1Provider = parseProviderOption(
    getStringFlag(args.flags, "tier1-provider"),
    existingCfg.reflection.tier1.provider
  );
  const tier2Provider = parseProviderOption(
    getStringFlag(args.flags, "tier2-provider"),
    existingCfg.reflection.tier2.provider
  );
  const tier1Model = getStringFlag(args.flags, "tier1-model") ?? existingCfg.reflection.tier1.model;
  const tier2Model = getStringFlag(args.flags, "tier2-model") ?? existingCfg.reflection.tier2.model;
  const dailyUsdCap = getNumberFlag(args.flags, "daily-cap") ?? existingCfg.budget.dailyUsdCap;
  const monthlyUsdCap = getNumberFlag(args.flags, "monthly-cap") ?? existingCfg.budget.monthlyUsdCap;

  const updatedCfg = RsionConfigSchema.parse({
    ...existingCfg,
    budget: {
      ...existingCfg.budget,
      dailyUsdCap,
      monthlyUsdCap
    },
    reflection: {
      ...existingCfg.reflection,
      tier1: {
        ...existingCfg.reflection.tier1,
        provider: tier1Provider,
        model: tier1Model
      },
      tier2: {
        ...existingCfg.reflection.tier2,
        provider: tier2Provider,
        model: tier2Model
      }
    }
  });
  saveRsionConfig(updatedCfg, ctx.rsionHome);

  // 2. Ensure separated master .auth_token, ingest-only .otlp_token, and .curl_auth
  const tokens = ensureDaemonTokens(ctx.rsionHome);

  // 3. Resolve domain-agnostic ProjectScope + Drift Anchors
  const scope = resolveProjectScope({
    ...(explicitProject ? { explicitProjectId: explicitProject } : {}),
    cwd: targetDir,
    env: ctx.env
  });

  // 4. Register project in SQLite (via offline lock if matching daemon for ctx.rsionHome is stopped)
  const probe = await probeMatchingDaemon(ctx, 300);

  if (!probe.alive) {
    withOfflineWriteLock(ctx.rsionHome, () => {
      const db = openDatabase(paths.dbPath, { role: "worker", runMigrations: true });
      const store = new RsionStore(db, ctx.rsionHome);
      try {
        store.upsertProject(scope, { projectionEnabled: !noProjectFiles });
        store.syncMirrorForProject(scope.projectId);
      } finally {
        store.close();
      }
    });
  }

  // 5. Worktree-safe `<commonGitDir>/info/exclude` hygiene (NEVER touches tracked .gitignore!)
  const excludeRes =
    !noProjectFiles && scope.workspaceRoot
      ? ensureGitInfoExclude(scope.workspaceRoot)
      : {
          updated: false,
          isGitRepo: false,
          isWorktree: false,
          commonGitDir: null,
          excludeFilePath: null,
          entries: []
        };

  const result = {
    ok: true,
    rsionHome: paths.home,
    configPath: paths.configYaml,
    projectId: scope.projectId,
    resolverType: scope.resolverType,
    workspaceRoot: scope.workspaceRoot,
    subScope: scope.subScope,
    projectionEnabled: !noProjectFiles,
    gitInfoExcludeUpdated: excludeRes.updated,
    gitInfoExcludePath: excludeRes.excludeFilePath,
    tokensReady: {
      authToken: fs.existsSync(tokens.authTokenPath),
      otlpToken: fs.existsSync(tokens.otlpTokenPath),
      curlAuth: fs.existsSync(tokens.curlAuthPath)
    },
    cloudReflection: {
      tier1: `${updatedCfg.reflection.tier1.provider}:${updatedCfg.reflection.tier1.model}`,
      tier2: `${updatedCfg.reflection.tier2.provider}:${updatedCfg.reflection.tier2.model}`,
      dailyUsdCap: updatedCfg.budget.dailyUsdCap,
      monthlyUsdCap: updatedCfg.budget.monthlyUsdCap
    }
  };

  if (asJson) {
    ctx.json(result);
  } else {
    ctx.out(`RSION initialized in ${paths.home}`);
    ctx.out(`  Config:   ${paths.configYaml}`);
    ctx.out(`  Project:  ${scope.projectId} (${scope.resolverType})`);
    if (scope.workspaceRoot) {
      ctx.out(`  Root:     ${scope.workspaceRoot}${scope.subScope ? ` [subScope: ${scope.subScope}]` : ""}`);
    }
    ctx.out(
      `  Cloud:    Tier1=${result.cloudReflection.tier1} | Tier2=${result.cloudReflection.tier2} | Caps=$${updatedCfg.budget.dailyUsdCap.toFixed(2)}/day, $${updatedCfg.budget.monthlyUsdCap.toFixed(2)}/mo`
    );
    if (excludeRes.excludeFilePath) {
      ctx.out(`  Exclude:  ${excludeRes.excludeFilePath} (tracked .gitignore untouched)`);
    }
  }

  return 0;
}
