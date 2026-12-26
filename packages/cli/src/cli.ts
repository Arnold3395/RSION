import { RSION_VERSION } from "@rsion/uhal";
import { getBoolFlag, getStringFlag, parseCliArgs } from "./args.js";
import { resolveCliContext, type CliExecutionContext } from "./context.js";

const HELP_TEXT = `RSION v${RSION_VERSION} — Local-First, Universal Harness-RSI Engine (MIT)

Usage:
  rsion <command> [options]

Core Commands:
  init [--dir <path>] [--project <id>] [--no-project-files]
       [--tier1-provider openai|anthropic|gemini|mock] [--tier1-model <m>]
       [--tier2-provider openai|anthropic|gemini|mock] [--tier2-model <m>]
       [--daily-cap <usd>] [--monthly-cap <usd>] [--json]
  daemon <start|stop|status|restart> [--foreground] [--port <p>] [--otlp-port <p>] [--json]
  attach [pi|claude|codex|all] [--scope user|project] [--transport auto|native|curl|node] [--json]
  detach [pi|claude|codex|all] [--scope user|project] [--json]
  hook <claude|codex> <event>
  proxy [--port 19420] [--project <id>] [--json]
  mcp-gateway [--config <path>] [--stdio | --http --port 19422] [--project <id>]

Governance & Observability:
  status [--json]
  stats [--project <id>] [--days 14] [--json]
  list [--project <id>] [--type <t>] [--status <s>] [--q <query>] [--json]
  inspect <asset-id-or-slug> [--revisions] [--json]
  diff <asset-id-or-slug> [--from <v1>] [--to <v2>] [--json]
  pin <asset-id-or-slug> | unpin <asset-id-or-slug>
  mute <asset-id-or-slug> | unmute <asset-id-or-slug>
  rollback <asset-id-or-slug> --to <version>
  pause [--project <id>] | resume [--project <id>]
  purge [--project <id>] --yes
  reflect flush [--project <id>] [--episode <id>] [--json]
  doctor [--json]

Global Options:
  --rsion-home <dir>   Override ~/.rsion directory
  -h, --help           Show this help
  -v, --version        Show version`;

/**
 * Main RSION CLI dispatcher using dynamic `import()` per subcommand so lightweight commands
 * (`hook`, `status`, `pause`) never eagerly load heavy proxy/daemon modules (TECH_SPEC §12).
 */
export async function runCli(
  argv: readonly string[],
  rawCtx: CliExecutionContext = {}
): Promise<number> {
  const parsed = parseCliArgs(argv);
  const ctx = resolveCliContext(rawCtx, getStringFlag(parsed.flags, "rsion-home"));

  if (getBoolFlag(parsed.flags, "version")) {
    ctx.out(RSION_VERSION);
    return 0;
  }

  const cmd = parsed.positionals[0]?.toLowerCase();
  if (!cmd || cmd === "help" || getBoolFlag(parsed.flags, "help")) {
    ctx.out(HELP_TEXT);
    return 0;
  }

  try {
    switch (cmd) {
      case "hook": {
        const hostArg = parsed.positionals[1];
        const eventArg = parsed.positionals[2] ?? "SessionStart";
        const host: "claude" | "codex" = hostArg === "codex" ? "codex" : "claude";
        const { runCliHookFast } = await import("./hook-fast.js");
        const res = await runCliHookFast({
          host,
          event: eventArg,
          stdinText: ctx.stdinText ?? "{}",
          rsionHome: ctx.rsionHome,
          ...(ctx.authToken ? { authToken: ctx.authToken } : {}),
          env: ctx.env
        });
        ctx.out(res.stdout);
        return 0;
      }

      case "init": {
        const { runInitCommand } = await import("./commands/init.js");
        return await runInitCommand(parsed, ctx);
      }

      case "daemon": {
        const { runDaemonCommand } = await import("./commands/daemon.js");
        return await runDaemonCommand(parsed, ctx);
      }

      case "attach": {
        const { runAttachCommand } = await import("./commands/attach.js");
        return await runAttachCommand(parsed, ctx);
      }

      case "detach": {
        const { runDetachCommand } = await import("./commands/attach.js");
        return await runDetachCommand(parsed, ctx);
      }

      case "proxy": {
        const { runProxyCommand } = await import("./commands/proxies.js");
        return await runProxyCommand(parsed, ctx);
      }

      case "mcp-gateway": {
        const { runMcpGatewayCommand } = await import("./commands/proxies.js");
        return await runMcpGatewayCommand(parsed, ctx);
      }

      case "status": {
        const { runStatusCommand } = await import("./commands/governance.js");
        return await runStatusCommand(parsed, ctx);
      }

      case "stats": {
        const { runStatsCommand } = await import("./commands/governance.js");
        return await runStatsCommand(parsed, ctx);
      }

      case "list": {
        const { runListCommand } = await import("./commands/governance.js");
        return await runListCommand(parsed, ctx);
      }

      case "inspect": {
        const { runInspectCommand } = await import("./commands/governance.js");
        return await runInspectCommand(parsed, ctx);
      }

      case "diff": {
        const { runDiffCommand } = await import("./commands/governance.js");
        return await runDiffCommand(parsed, ctx);
      }

      case "pin":
      case "unpin":
      case "mute":
      case "unmute": {
        const { runPinMuteCommand } = await import("./commands/governance.js");
        return await runPinMuteCommand(cmd, parsed, ctx);
      }

      case "rollback": {
        const { runRollbackCommand } = await import("./commands/governance.js");
        return await runRollbackCommand(parsed, ctx);
      }

      case "pause":
      case "resume": {
        const { runPauseResumeCommand } = await import("./commands/governance.js");
        return await runPauseResumeCommand(cmd, parsed, ctx);
      }

      case "purge": {
        const { runPurgeCommand } = await import("./commands/governance.js");
        return await runPurgeCommand(parsed, ctx);
      }

      case "reflect": {
        const { runReflectCommand } = await import("./commands/governance.js");
        return await runReflectCommand(parsed, ctx);
      }

      case "doctor": {
        const { runDoctorCommand } = await import("./commands/doctor.js");
        return await runDoctorCommand(parsed, ctx);
      }

      default:
        ctx.err(`Unknown command "${cmd}". Run \`rsion --help\` for usage.`);
        return 1;
    }
  } catch (err) {
    ctx.err(`rsion ${cmd} error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
