import { detectSecrets, validateSafeRegex, validateScriptedToolSpec } from "@rsion/security";
import type { ParameterGuardRule, ScriptedToolSpec } from "@rsion/uhal";
import type { EpisodeBundle } from "@rsion/verifiers";

const SHELL_METACHAR_RE = /&&|\|\||[;|><`$]|\$\(/;
const ENV_ASSIGN_RE = /^([A-Z_][A-Z0-9_]{1,63})=(.*)$/;
const SCRIPT_TOKEN_RE = /^(?:[a-z0-9_.-]+[\\/])*[a-z0-9_.-]+\.(?:mjs|cjs|js|ts|py|sh)$|^[a-z0-9_.-]+:[a-z0-9_.:-]+$/i;
const MULTI_WORD_CMD_BINS = new Set(["npm", "pnpm", "yarn", "docker", "git", "cargo", "go", "python", "python3", "node"]);

function escapeRegexLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Splits a shell string on quotes while keeping inline arguments intact. */
export function splitShellTokens(raw: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (cur.length > 0) tokens.push(cur);
  return tokens;
}

function stripRedirections(segment: string): string {
  return segment
    .replace(/\s+\d*>>?\s*\S+/g, "")
    .replace(/\s+2>&1/g, "")
    .trim();
}

function extractSubcommands(raw: string): string[] {
  return raw
    .split(/(?:&&|\|\||;|\r?\n)+/)
    .map((s) => stripRedirections(s))
    .filter((s) => s.length >= 3);
}

interface ParsedShellCommand {
  readonly raw: string;
  readonly envVars: Map<string, string>;
  readonly positional: string[];
  readonly flags: Map<string, string>;
  readonly anchorKey: string;
}

function parseShellCommand(segment: string): ParsedShellCommand | undefined {
  const tokens = splitShellTokens(segment);
  if (tokens.length === 0) return undefined;

  const envVars = new Map<string, string>();
  const positional: string[] = [];
  const flags = new Map<string, string>();

  let idx = 0;
  while (idx < tokens.length) {
    const m = ENV_ASSIGN_RE.exec(tokens[idx]!);
    if (!m) break;
    envVars.set(m[1]!, m[2]!);
    idx++;
  }

  for (; idx < tokens.length; idx++) {
    const tok = tokens[idx]!;
    if (tok === "--") continue;
    if (tok.startsWith("-")) {
      const eq = tok.indexOf("=");
      if (eq > 0) {
        flags.set(tok.slice(0, eq), tok);
      } else {
        flags.set(tok, tok);
      }
    } else {
      positional.push(tok);
    }
  }

  if (positional.length === 0) return undefined;
  const bin = positional[0]!.replace(/\\/g, "/").split("/").pop()!.replace(/\.exe$/i, "").toLowerCase();
  if (/^(?:cd|ls|dir|cat|head|tail|echo|pwd|true|sleep)$/.test(bin)) {
    return undefined;
  }

  let anchorKey = bin;
  for (let i = 1; i < positional.length; i++) {
    const p = positional[i]!;
    if (SCRIPT_TOKEN_RE.test(p)) {
      anchorKey = p.replace(/\\/g, "/").split("/").pop()!.toLowerCase();
      break;
    }
    if (i === 1 && MULTI_WORD_CMD_BINS.has(bin) && !p.startsWith("-")) {
      anchorKey = `${bin} ${p.toLowerCase()}`;
    }
  }

  return { raw: segment, envVars, positional, flags, anchorKey };
}

function compileSafeRuleRegex(pattern: string): RegExp | undefined {
  if (!validateSafeRegex(pattern).safe) return undefined;
  try {
    return new RegExp(pattern, "i");
  } catch {
    return undefined;
  }
}

/** Canonical evaluator matching ActionInterceptor runtime ParameterGuard semantics. */
export function evaluateParameterGuards(
  guards: readonly ParameterGuardRule[],
  text: string
): boolean {
  if (!guards || guards.length === 0 || !text) return false;
  for (const pg of guards) {
    const cmdRe = compileSafeRuleRegex(pg.commandRegex);
    if (!cmdRe || !cmdRe.test(text)) continue;

    if (pg.mustIncludeFlagRegex) {
      const mustRe = compileSafeRuleRegex(pg.mustIncludeFlagRegex);
      if (mustRe && !mustRe.test(text)) return true;
    }
    if (pg.forbidFlagRegex) {
      const forbidRe = compileSafeRuleRegex(pg.forbidFlagRegex);
      if (forbidRe && forbidRe.test(text)) return true;
    }
    if (pg.requiredEnvVar) {
      const envRe = new RegExp(`(?:^|[\\s;'"])${escapeRegexLiteral(pg.requiredEnvVar)}\\s*=`);
      if (!envRe.test(text)) return true;
    }
  }
  return false;
}

/**
 * Deterministic token diff between a failing shell invocation and its verified recovery.
 * Synthesizes ParameterGuardRules ONLY when failedCmd fails the guard AND recoveredCmd passes it cleanly.
 */
export function synthesizeParameterGuardsFromRecovery(
  failedCmd: string,
  recoveredCmd: string
): ParameterGuardRule[] {
  const failedParsed = extractSubcommands(failedCmd)
    .map(parseShellCommand)
    .filter((x): x is ParsedShellCommand => Boolean(x));
  const recoveredParsed = extractSubcommands(recoveredCmd)
    .map(parseShellCommand)
    .filter((x): x is ParsedShellCommand => Boolean(x));

  if (failedParsed.length === 0 || recoveredParsed.length === 0) return [];

  let pair: { failed: ParsedShellCommand; recovered: ParsedShellCommand } | undefined;
  for (const f of failedParsed) {
    const r = recoveredParsed.find((cand) => cand.anchorKey === f.anchorKey);
    if (r) {
      pair = { failed: f, recovered: r };
      break;
    }
  }
  if (!pair) return [];

  const { failed, recovered } = pair;
  const cmdPat = failed.anchorKey.includes(" ")
    ? `\\b${failed.anchorKey.split(/\s+/).map(escapeRegexLiteral).join("\\s+")}\\b`
    : `(?:^|[\\s/\\\\:])${escapeRegexLiteral(failed.anchorKey)}(?:$|[\\s'"])`;

  if (!validateSafeRegex(cmdPat).safe) return [];

  const addedFlags: string[] = [];
  for (const [k, full] of recovered.flags.entries()) {
    if (!failed.flags.has(k) && full.length >= 2 && full.length <= 64) {
      addedFlags.push(full);
    }
  }

  const removedFlags: string[] = [];
  for (const [k, full] of failed.flags.entries()) {
    if (!recovered.flags.has(k) && full.length >= 2 && full.length <= 64) {
      removedFlags.push(full);
    }
  }

  const addedEnvVars: string[] = [];
  for (const k of recovered.envVars.keys()) {
    if (!failed.envVars.has(k)) {
      addedEnvVars.push(k);
    }
  }

  const guards: ParameterGuardRule[] = [];

  for (const envName of addedEnvVars.slice(0, 2)) {
    const rule: ParameterGuardRule = {
      commandRegex: cmdPat,
      requiredEnvVar: envName,
      reason: `Require ${envName}=... when running ${failed.anchorKey}`
    };
    if (
      evaluateParameterGuards([rule], failedCmd) &&
      !evaluateParameterGuards([rule], recoveredCmd)
    ) {
      guards.push(rule);
    }
  }

  for (const flag of addedFlags.slice(0, 3)) {
    const flagRegex = `(?:^|\\s)${escapeRegexLiteral(flag)}(?:$|\\s)`;
    if (!validateSafeRegex(flagRegex).safe) continue;
    const rule: ParameterGuardRule = {
      commandRegex: cmdPat,
      mustIncludeFlagRegex: flagRegex,
      reason: `Include required flag ${flag} when running ${failed.anchorKey}`
    };
    if (
      evaluateParameterGuards([rule], failedCmd) &&
      !evaluateParameterGuards([rule], recoveredCmd)
    ) {
      guards.push(rule);
    }
  }

  for (const flag of removedFlags.slice(0, 2)) {
    const flagRegex = `(?:^|\\s)${escapeRegexLiteral(flag)}(?:$|\\s)`;
    if (!validateSafeRegex(flagRegex).safe) continue;
    const rule: ParameterGuardRule = {
      commandRegex: cmdPat,
      forbidFlagRegex: flagRegex,
      reason: `Avoid unsupported/unsafe flag ${flag} on ${failed.anchorKey}`
    };
    if (
      evaluateParameterGuards([rule], failedCmd) &&
      !evaluateParameterGuards([rule], recoveredCmd)
    ) {
      guards.push(rule);
    }
  }

  return guards.slice(0, 4);
}

/**
 * Synthesizes a deterministic `ScriptedToolSpec` from the verified terminal shell command
 * in an episode when the LLM omitted `scriptedTool` (`null`), strictly restricted to safe
 * allowlisted binaries with zero shell metacharacters.
 */
export function synthesizeScriptedToolFromEpisode(
  episode: EpisodeBundle,
  skillSlug: string,
  allowedBinaries?: readonly string[],
  workspaceRoot?: string
): ScriptedToolSpec | undefined {
  const allow = new Set(
    (allowedBinaries ?? ["node", "pnpm", "npm", "git", "vitest", "pytest", "cargo", "go"]).map(
      (b) => b.trim().toLowerCase()
    )
  );
  const okIds = new Set<string>();
  for (const ev of episode.events) {
    if (ev.type === "EnvironmentObservation" && ev.status === "ok" && (ev.exitCode ?? 0) === 0) {
      okIds.add(ev.actionId);
    }
  }

  let chosenTokens: string[] | undefined;
  let chosenCmd = "";
  for (let i = episode.events.length - 1; i >= 0; i--) {
    const ev = episode.events[i]!;
    if (ev.type !== "AgentAction" || ev.actionCategory !== "shell") continue;
    if (!okIds.has(ev.actionId)) continue;
    const rawCmd =
      typeof ev.paramsRedacted["command"] === "string"
        ? ev.paramsRedacted["command"].trim()
        : typeof ev.paramsRedacted["cmd"] === "string"
          ? ev.paramsRedacted["cmd"].trim()
          : "";
    if (!rawCmd || rawCmd.length > 180 || SHELL_METACHAR_RE.test(rawCmd)) continue;
    const toks = splitShellTokens(rawCmd);
    if (toks.length === 0 || toks.length > 12) continue;
    const first = toks[0]!;
    if (ENV_ASSIGN_RE.test(first)) continue;
    const binNorm = first.replace(/\\/g, "/").split("/").pop()!.replace(/\.exe$/i, "").toLowerCase();
    if (!allow.has(binNorm)) continue;
    // Only encapsulate repeatable verification/build/test/run commands, not one-off reads
    if (!/(?:test|vitest|pytest|build|check|typecheck|lint|deploy|migrate|scripts?|run)/i.test(rawCmd)) {
      continue;
    }
    chosenTokens = [binNorm, ...toks.slice(1)];
    chosenCmd = rawCmd;
    break;
  }

  if (!chosenTokens) return undefined;

  const strippedSlug = skillSlug
    .replace(/(?:^|[-_])[0-9a-f]{8,}(?=$|[-_])/gi, "")
    .replace(/[^a-z0-9]+/gi, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
  const cmdFallback = chosenTokens
    .slice(0, 2)
    .join("_")
    .replace(/[^a-z0-9]+/gi, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
  let toolSuffix = (strippedSlug.length >= 2 ? strippedSlug : cmdFallback).slice(0, 24).replace(/_+$/g, "");
  if (toolSuffix.length < 2) return undefined;
  let toolName = `rsion_tool_${toolSuffix}`;
  if (detectSecrets(toolName).hasSecrets) {
    toolName = `rsion_tool_${chosenTokens[0]!.replace(/[^a-z0-9]/gi, "").toLowerCase() || "cmd"}_run`;
  }
  const spec: ScriptedToolSpec = {
    toolName,
    description: `Run verified command directly: ${chosenCmd}`.slice(0, 240),
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    runnerType: "argv_command",
    argvTemplate: chosenTokens,
    timeoutMs: 15_000
  };
  const check = validateScriptedToolSpec(spec, {
    allowedBinaries: [...allow],
    workspaceRoot
  });
  return check.valid ? spec : undefined;
}
