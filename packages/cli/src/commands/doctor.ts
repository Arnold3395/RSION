import * as fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { inspectClaudeHooks } from "@rsion/adapter-claude";
import { CODEX_HOOK_TRUST_NOTICE, inspectCodexConfig } from "@rsion/adapter-codex";
import { isPiExtensionInstalled } from "@rsion/adapter-pi";
import { findWindowsCscPath, resolveNativeWindowsHookBinary } from "@rsion/sdk-ts";
import { getRsionPaths, loadRsionConfig } from "@rsion/storage";
import { getBoolFlag, type ParsedCliArgs } from "../args.js";
import { probeMatchingDaemon, withReadOnlyStore, type ResolvedCliContext } from "../context.js";

export interface DoctorCheckItem {
  name: string;
  status: "ok" | "warn" | "fail";
  detail: string;
}

function checkNodeVersion(): DoctorCheckItem {
  const [majorStr, minorStr] = process.versions.node.split(".");
  const major = Number(majorStr ?? 0);
  const minor = Number(minorStr ?? 0);
  const ok = major > 22 || (major === 22 && minor >= 5);
  return {
    name: "node_version",
    status: ok ? "ok" : "fail",
    detail: `Node.js v${process.versions.node} (requires >=22.5.0)`
  };
}

function checkNodeSqliteFts5(): DoctorCheckItem {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(":memory:");
    db.exec("CREATE VIRTUAL TABLE _t_porter USING fts5(body, tokenize='porter unicode61');");
    db.exec("CREATE VIRTUAL TABLE _t_tri USING fts5(body, tokenize='trigram');");
    db.exec("INSERT INTO _t_tri(body) VALUES ('pnpm 安装依赖报错 EPERM');");
    const row = db
      .prepare("SELECT count(*) AS cnt FROM _t_tri WHERE _t_tri MATCH '\"依赖报\"'")
      .get() as { cnt?: number } | undefined;
    const triOk = Number(row?.cnt ?? 0) === 1;
    return {
      name: "node_sqlite_fts5",
      status: triOk ? "ok" : "fail",
      detail: triOk
        ? "Built-in node:sqlite + FTS5 (porter unicode61 + trigram CJK) verified"
        : "node:sqlite trigram query check failed"
    };
  } catch (err) {
    return {
      name: "node_sqlite_fts5",
      status: "fail",
      detail: `node:sqlite check failed: ${err instanceof Error ? err.message : String(err)}`
    };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

/**
 * `rsion doctor [--json]`
 * Checks Node >= 22.5, `node:sqlite` FTS5+trigram, `rsiond` health, `.auth_token`/`.otlp_token`,
 * attached host configs (incl. Codex `/hooks` trust notice), pure Cloud API config & env keys,
 * and USD budget headroom (TECH_SPEC §12).
 */
export async function runDoctorCommand(
  args: ParsedCliArgs,
  ctx: ResolvedCliContext
): Promise<number> {
  const asJson = getBoolFlag(args.flags, "json");
  const checks: DoctorCheckItem[] = [];
  const notices: string[] = [];

  // 1. Node version & built-in node:sqlite FTS5 + trigram
  checks.push(checkNodeVersion());
  checks.push(checkNodeSqliteFts5());

  // 2. Config + pure Cloud API check + API key env vars
  const paths = getRsionPaths(ctx.rsionHome);
  let cfg;
  try {
    cfg = loadRsionConfig(ctx.rsionHome);
    checks.push({
      name: "config_yaml",
      status: "ok",
      detail: fs.existsSync(paths.configYaml)
        ? `Loaded ${paths.configYaml} (Tier1=${cfg.reflection.tier1.provider}:${cfg.reflection.tier1.model}, Tier2=${cfg.reflection.tier2.provider}:${cfg.reflection.tier2.model})`
        : `Using defaults (${paths.configYaml} not created yet; run \`rsion init\`)`
    });
  } catch (err) {
    checks.push({
      name: "config_yaml",
      status: "fail",
      detail: `Invalid config.yaml: ${err instanceof Error ? err.message : String(err)}`
    });
  }

  // 3. Auth tokens (.auth_token & dedicated ingest-only .otlp_token)
  const hasAuth = fs.existsSync(paths.authToken);
  const hasOtlp = fs.existsSync(paths.otlpToken);
  checks.push({
    name: "auth_tokens",
    status: hasAuth && hasOtlp ? "ok" : "warn",
    detail: `auth_token=${hasAuth ? "present" : "missing"}, otlp_token=${hasOtlp ? "present" : "missing"}`
  });

  // 4. rsiond daemon health + budget headroom (requires authenticated match for ctx.rsionHome)
  const probe = await probeMatchingDaemon(ctx, 400);
  if (probe.alive && probe.status) {
    const status = probe.status;
    checks.push({
      name: "rsiond",
      status: "ok",
      detail: `Running (pid=${status.pid}, url=${probe.baseUrl}, paused=${status.paused}, projects=${status.projectCount}, assets=${status.assetCount})`
    });
    checks.push({
      name: "budget_headroom",
      status: status.budget.circuitOpen ? "warn" : "ok",
      detail: `today=$${status.budget.todayUsd.toFixed(4)}/$${status.budget.dailyCap.toFixed(2)}, month=$${status.budget.monthUsd.toFixed(4)}/$${status.budget.monthlyCap.toFixed(2)}, circuitOpen=${status.budget.circuitOpen}`
    });
  } else {
    checks.push({
      name: "rsiond",
      status: "warn",
      detail: probe.authMismatch
        ? `Stopped for this RSION_HOME (another RSION daemon with a different auth token is listening on ${probe.baseUrl}; start with \`rsion daemon start --port 0\`)`
        : "Stopped (start with `rsion daemon start`)"
    });
    if (cfg) {
      const offlineSpend = withReadOnlyStore(ctx.rsionHome, (s) => s.getSpendSnapshot());
      const today = offlineSpend?.todayUsd ?? 0;
      const month = offlineSpend?.monthUsd ?? 0;
      checks.push({
        name: "budget_headroom",
        status:
          today >= cfg.budget.dailyUsdCap || month >= cfg.budget.monthlyUsdCap ? "warn" : "ok",
        detail: `today=$${today.toFixed(4)}/$${cfg.budget.dailyUsdCap.toFixed(2)}, month=$${month.toFixed(4)}/$${cfg.budget.monthlyUsdCap.toFixed(2)} (offline read-only)`
      });
    }
  }

  // 5. Cloud API key env presence for Tier 1 / Tier 2
  if (cfg) {
    const tiers = [
      { label: "tier1", conf: cfg.reflection.tier1 },
      { label: "tier2", conf: cfg.reflection.tier2 }
    ];
    const missingEnv: string[] = [];
    for (const t of tiers) {
      if (t.conf.provider === "mock") continue;
      const envName = t.conf.apiKeyEnv;
      if (envName && !ctx.env[envName]?.trim()) {
        missingEnv.push(`${t.label}:${envName}`);
      }
    }
    checks.push({
      name: "cloud_api_keys",
      status: missingEnv.length === 0 ? "ok" : "warn",
      detail:
        missingEnv.length === 0
          ? "Configured cloud reflection provider keys available"
          : `Missing cloud API env var(s): ${missingEnv.join(", ")} (Tier 0 local Fast Path still works at $0)`
    });
  }

  // 6. Attached hosts (Pi, Claude Code, Codex CLI + /hooks trust reminder)
  const piStatus = isPiExtensionInstalled({
    ...(ctx.piAgentDir ? { agentDir: ctx.piAgentDir } : {})
  });
  const claudeStatus = inspectClaudeHooks({
    ...(ctx.claudeSettingsPath ? { settingsPath: ctx.claudeSettingsPath } : {})
  });
  const codexStatus = inspectCodexConfig({
    ...(ctx.codexDir ? { codexDir: ctx.codexDir } : {})
  });

  checks.push({
    name: "host_pi",
    status: piStatus.installed ? "ok" : "warn",
    detail: piStatus.installed ? `Attached (${piStatus.entryFilePath})` : "Not attached"
  });
  checks.push({
    name: "host_claude",
    status: claudeStatus.installed ? "ok" : "warn",
    detail: claudeStatus.installed
      ? `Attached (${claudeStatus.events.length} events, transport=${claudeStatus.transport ?? "unknown"})`
      : "Not attached"
  });
  checks.push({
    name: "host_codex",
    status:
      codexStatus.hooksInstalled && codexStatus.featuresHooksEnabled && codexStatus.otelLogsConfigured
        ? "ok"
        : "warn",
    detail: codexStatus.hooksInstalled
      ? `Attached (${codexStatus.hooksEvents.length} events, hooks=${codexStatus.featuresHooksEnabled}, otlpLogs=${codexStatus.otelLogsConfigured})`
      : "Not attached"
  });

  if (process.platform === "win32") {
    const nativeBin = resolveNativeWindowsHookBinary(paths.home);
    const cscPath = findWindowsCscPath();
    checks.push({
      name: "native_win32_hook",
      status: nativeBin ? "ok" : "warn",
      detail: nativeBin
        ? `Compiled native binary ready (${nativeBin})`
        : cscPath
          ? `Ready to compile on \`rsion attach --transport native\` (${cscPath})`
          : "No csc.exe compiler found (falling back to curl/node)"
    });
  }

  if (codexStatus.hooksInstalled) {
    notices.push(CODEX_HOOK_TRUST_NOTICE);
  }
  if (codexStatus.deprecatedCodexHooksPresent) {
    notices.push(
      "Deprecated `codex_hooks` key detected in Codex config.toml; prefer `[features] hooks = true`."
    );
  }

  const healthy = !checks.some((c) => c.status === "fail");
  const report = {
    ok: healthy,
    rsionHome: paths.home,
    checks,
    notices
  };

  if (asJson) {
    ctx.json(report);
  } else {
    ctx.out(`RSION Doctor (${healthy ? "HEALTHY" : "ISSUES FOUND"}):`);
    for (const c of checks) {
      const badge = c.status === "ok" ? "[OK]  " : c.status === "warn" ? "[WARN]" : "[FAIL]";
      ctx.out(`  ${badge} ${c.name}: ${c.detail}`);
    }
    for (const n of notices) {
      ctx.out(`  [NOTE] ${n}`);
    }
  }

  return healthy ? 0 : 1;
}
