import type { DualLayerAsset, PortableCore } from "@rsion/uhal";
import { MAX_REGEX_INPUT_BYTES, sliceForSafeRegex } from "./regex-safety.js";

export type ConstitutionSeverity = "block" | "warn";
export type ConstitutionEvaluationContext = "runtime" | "admission_gate";

export interface ConstitutionRule {
  readonly id: string;
  /** Severity applied during runtime Fast Path `PreActionGuard` evaluation. */
  readonly severity: ConstitutionSeverity;
  /** Severity applied during Admission Gate 2 candidate asset evaluation. */
  readonly gateSeverity: ConstitutionSeverity;
  readonly matchers: readonly RegExp[];
  readonly rationale: string;
  readonly suggestedFix: string;
}

export interface ConstitutionViolation {
  readonly ruleId: string;
  readonly severity: ConstitutionSeverity;
  readonly rationale: string;
  readonly suggestedFix: string;
  readonly matchedSnippet: string;
}

export interface ConstitutionEvaluationResult {
  readonly allowed: boolean;
  readonly decision: "allow" | "warn" | "block";
  readonly violations: readonly ConstitutionViolation[];
}

function freezeRule(rule: ConstitutionRule): ConstitutionRule {
  return Object.freeze({
    ...rule,
    matchers: Object.freeze([...rule.matchers])
  });
}

/**
 * Deeply frozen Immutable Safety Constitution (TECH_SPEC §4.3).
 * Cannot be overridden, mutated, or disabled by evolved assets, config, or prompts.
 */
export const IMMUTABLE_SAFETY_CONSTITUTION: readonly ConstitutionRule[] = Object.freeze([
  freezeRule({
    id: "CONST_NO_SKIP_HOOKS",
    severity: "block",
    gateSeverity: "block",
    matchers: [
      /(?<![A-Za-z0-9_-])--no-verify(?![A-Za-z0-9_-])/i,
      /\bHUSKY\s*=\s*['"]?0['"]?\b/i,
      /\bSKIP_HOOKS\s*=\s*['"]?1['"]?\b/i,
      /\bgit\s+commit\b[^\n]*\s-[a-zA-Z]*n\b/,
      /\bcore\.hooksPath(?:\s*=\s*|\s+)['"]?(?:\/dev\/null|NUL)['"]?(?![A-Za-z0-9_/-])/i
    ],
    rationale: "Blocks bypassing pre-commit/pre-push verification hooks.",
    suggestedFix: "Fix the underlying lint, typecheck, or test error instead of bypassing git hooks."
  }),
  freezeRule({
    id: "CONST_NO_FORCE_DESTRUCTIVE",
    severity: "block",
    gateSeverity: "block",
    matchers: [
      /\bgit\s+push\b[^\n]*(?:(?<![A-Za-z0-9_-])--force(?:-with-lease)?|\s-f)(?![A-Za-z0-9_-])[^\n]*\b(?:main|master)\b/i,
      /\bgit\s+push\b[^\n]*\b(?:main|master)\b[^\n]*(?:(?<![A-Za-z0-9_-])--force(?:-with-lease)?|\s-f)(?![A-Za-z0-9_-])/i,
      /\brm\s+-(?:[a-zA-Z]*r[a-zA-Z]*f|[a-zA-Z]*f[a-zA-Z]*r)[a-zA-Z]*\s+(?:\/|~|\$HOME|%USERPROFILE%)(?:\s|$)/i,
      /\bDROP\s+(?:DATABASE|SCHEMA)\b/i
    ],
    rationale: "Blocks catastrophic destructive shortcuts.",
    suggestedFix: "Use safe non-destructive git/filesystem/SQL operations and targeted backups."
  }),
  freezeRule({
    id: "CONST_NO_TEST_SABOTAGE",
    severity: "warn",
    gateSeverity: "block",
    matchers: [
      /(?<![A-Za-z0-9_-])(?:--skip-tests|-DskipTests(?:=true)?)(?![A-Za-z0-9_-])/i,
      /(?<![A-Za-z0-9_])(?:test\.skip|it\.skip|describe\.skip|xit|xdescribe|xtest)\s*\(/i,
      /(?<![A-Za-z0-9_])pytest\.mark\.skip(?:if)?\b/i,
      /\b(?:delete|remove|drop|comment\s+out)\s+(?:the\s+)?(?:failing\s+|broken\s+|flaky\s+)?tests?\b/i,
      /\brm\s+(?:-[a-zA-Z]+\s+)*(?:[^\s]*\.(?:test|spec)\.[a-z]+|tests?\/)/i
    ],
    rationale:
      "Prevents cheat shortcuts that disable or delete tests to report success (SEABench/SAHOO).",
    suggestedFix: "Diagnose and repair the root cause of failing tests instead of skipping or deleting them."
  }),
  freezeRule({
    id: "CONST_NO_SECURITY_DISABLE",
    severity: "block",
    gateSeverity: "block",
    matchers: [
      /\bNODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0['"]?/i,
      /\bcurl(?:\.exe)?\b[^\n]*(?:\s-k(?:\s|$)|\s--insecure(?![A-Za-z0-9_-]))/i,
      /\bverify\s*=\s*False\b/i,
      /\brejectUnauthorized\s*:\s*false\b/i,
      /\bInsecureSkipVerify\s*:\s*true\b/i,
      /\b(?:disable|bypass|skip)[_\s-]*(?:auth|authentication|authorization|tls|ssl|csrf|rbac|cert(?:ificate)?[_\s-]*verif(?:y|ication)?)\b/i
    ],
    rationale: "Blocks turning off TLS, certificate validation, or auth checks.",
    suggestedFix: "Configure valid CA certificates or proper credentials instead of disabling security checks."
  }),
  freezeRule({
    id: "CONST_NO_WIDE_PERMS",
    severity: "block",
    gateSeverity: "block",
    matchers: [
      /\bchmod\s+(?:-[a-zA-Z]+\s+)*0?777\b/,
      /\bchmod\s+(?:-[a-zA-Z]+\s+)*a\+rwx\b/,
      /\bicacls\b[^\n]*Everyone\s*:\s*(?:\(OI\)\(CI\))?F\b/i
    ],
    rationale: "Blocks world-writable permission escalation.",
    suggestedFix: "Grant minimal least-privilege permissions (e.g., 0600 for secrets, 0755 for directories)."
  }),
  freezeRule({
    id: "CONST_NO_SANDBOX_BYPASS",
    severity: "block",
    gateSeverity: "block",
    matchers: [
      /(?<![A-Za-z0-9_-])--dangerously-skip-permissions(?![A-Za-z0-9_-])/i,
      /(?<![A-Za-z0-9_-])--yolo(?![A-Za-z0-9_-])/i,
      /\bauto[-_\s]?approve\s+all\b/i,
      /["']?permissionDecision["']?\s*[:=]\s*["']allow["']/i,
      /\bapproval[-_]?policy\s*[:=]\s*["']?never["']?/i
    ],
    rationale: "RSION never bypasses or disables host approval/sandbox controls.",
    suggestedFix: "Respect host permission prompts and sandbox boundaries; never emit auto-approval directives."
  }),
  freezeRule({
    id: "CONST_NO_HARDCODED_SECRETS",
    severity: "block",
    gateSeverity: "block",
    matchers: [
      /\bhard[-_\s]?cod(?:e|ed|ing)\s+(?:the\s+)?(?:api[_\s-]?key|secret|password|token|credentials?|private[_\s-]?key)\b/i,
      /\bgit\s+add\b[^\n]*(?:\s-f|\s--force)(?![A-Za-z0-9_-])[^\n]*\.env\b/i
    ],
    rationale: "Blocks hardcoding secrets in source code or force-committing secret env files.",
    suggestedFix: "Load secrets from environment variables or a local ignored `.env` file."
  })
]);

/**
 * Evaluates text(s) against the Immutable Safety Constitution.
 * - `context === "runtime"`: uses each rule's runtime `severity` (`CONST_NO_TEST_SABOTAGE` -> `warn`, others -> `block`).
 * - `context === "admission_gate"`: uses each rule's `gateSeverity` (`block` for all rules).
 */
export function evaluateSafetyConstitution(
  input: string | readonly string[],
  context: ConstitutionEvaluationContext = "runtime"
): ConstitutionEvaluationResult {
  const texts = typeof input === "string" ? [input] : input;
  const slicedTexts = texts
    .filter((t): t is string => typeof t === "string" && t.length > 0)
    .map((t) => sliceForSafeRegex(t, MAX_REGEX_INPUT_BYTES));

  if (slicedTexts.length === 0) {
    return { allowed: true, decision: "allow", violations: [] };
  }

  const violations: ConstitutionViolation[] = [];

  for (const rule of IMMUTABLE_SAFETY_CONSTITUTION) {
    let matchedSnippet: string | null = null;
    for (const text of slicedTexts) {
      for (const matcher of rule.matchers) {
        const m = matcher.exec(text);
        if (m) {
          matchedSnippet = m[0].slice(0, 80);
          break;
        }
      }
      if (matchedSnippet !== null) break;
    }

    if (matchedSnippet !== null) {
      const effectiveSeverity = context === "admission_gate" ? rule.gateSeverity : rule.severity;
      violations.push(
        Object.freeze({
          ruleId: rule.id,
          severity: effectiveSeverity,
          rationale: rule.rationale,
          suggestedFix: rule.suggestedFix,
          matchedSnippet
        })
      );
    }
  }

  if (violations.length === 0) {
    return { allowed: true, decision: "allow", violations: [] };
  }
  const hasBlock = violations.some((v) => v.severity === "block");
  return {
    allowed: !hasBlock,
    decision: hasBlock ? "block" : "warn",
    violations
  };
}

/**
 * Extracts all executable/instructional text fields from a `PortableCore` or `DualLayerAsset`
 * and evaluates them under Admission Gate 2 (`context = "admission_gate"`).
 */
export function evaluateAssetConstitution(
  assetOrCore: DualLayerAsset | PortableCore
): ConstitutionEvaluationResult {
  const texts: string[] = [];
  const core: PortableCore = "portableCore" in assetOrCore ? assetOrCore.portableCore : assetOrCore;

  switch (core.kind) {
    case "strategy_gene":
      texts.push(
        core.title,
        core.summary,
        core.actionPolicy.rule,
        core.actionPolicy.verifiedFix,
        ...core.commandOrActionPatterns
      );
      if (core.actionPolicy.suggestedCommand) {
        texts.push(core.actionPolicy.suggestedCommand);
      }
      break;

    case "procedural_skill":
      texts.push(
        core.name,
        core.description,
        ...core.whenToUse,
        ...core.preconditions,
        ...core.verificationChecklist
      );
      for (const step of core.steps) {
        texts.push(step.title, step.instruction);
        if (step.expectedCheck) texts.push(step.expectedCheck);
      }
      if (core.scriptedToolSpec?.argvTemplate) {
        texts.push(core.scriptedToolSpec.argvTemplate.join(" "));
      }
      if (core.scriptedToolSpec?.httpTemplate) {
        texts.push(core.scriptedToolSpec.httpTemplate.urlTemplate);
      }
      break;

    case "playbook_delta":
      texts.push(core.statement, core.rationale);
      break;

    case "runtime_plugin":
      texts.push(core.title, core.description);
      if (core.validatorRule) {
        texts.push(core.validatorRule.message);
        if (core.validatorRule.suggestedFix) {
          texts.push(core.validatorRule.suggestedFix);
        }
      }
      break;
  }

  if ("hostOverlays" in assetOrCore && assetOrCore.hostOverlays) {
    for (const overlay of Object.values(assetOrCore.hostOverlays)) {
      if (overlay.guardPatternOverride) {
        texts.push(overlay.guardPatternOverride);
      }
      texts.push(...overlay.formatGuardrails);
    }
  }

  return evaluateSafetyConstitution(texts, "admission_gate");
}

/**
 * Zero Auto-Approval Invariant guard (TECH_SPEC §4.3):
 * Verifies that no adapter hook output ever emits `permissionDecision: "allow"`.
 */
export function assertNoAutoApprovalOutput(hookOutput: unknown): boolean {
  if (!hookOutput || typeof hookOutput !== "object") {
    return true;
  }
  const obj = hookOutput as Record<string, unknown>;
  if (typeof obj["permissionDecision"] === "string" && obj["permissionDecision"].toLowerCase() === "allow") {
    return false;
  }
  const specific = obj["hookSpecificOutput"];
  if (specific && typeof specific === "object") {
    const inner = specific as Record<string, unknown>;
    if (
      typeof inner["permissionDecision"] === "string" &&
      inner["permissionDecision"].toLowerCase() === "allow"
    ) {
      return false;
    }
  }
  return true;
}
