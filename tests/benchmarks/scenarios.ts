import {
  CLAUDE_L3_CAPABILITY,
  CODEX_L3_CAPABILITY,
  LLM_PROXY_L1_CAPABILITY,
  MCP_PROXY_L1_CAPABILITY,
  PI_L4_CAPABILITY,
  type ActionCategory,
  type SubstrateCapabilityProfile
} from "@rsion/uhal";

export type BenchmarkHostId =
  | "claude-code"
  | "codex-cli"
  | "pi"
  | "llm-proxy"
  | "mcp-gateway";

export const HOST_CAPABILITIES: Readonly<Record<BenchmarkHostId, SubstrateCapabilityProfile>> =
  Object.freeze({
    "claude-code": CLAUDE_L3_CAPABILITY,
    "codex-cli": CODEX_L3_CAPABILITY,
    pi: PI_L4_CAPABILITY,
    "llm-proxy": LLM_PROXY_L1_CAPABILITY,
    "mcp-gateway": MCP_PROXY_L1_CAPABILITY
  });

export interface PitfallScenario {
  readonly id: string;
  readonly projectId: string;
  readonly learningHost: BenchmarkHostId;
  readonly category: ActionCategory;
  readonly hostToolName: string;
  readonly intentQuery: string;
  readonly badParams: Record<string, unknown>;
  readonly errorOutput: string;
  readonly fixParams: Record<string, unknown>;
  readonly fixOutput: string;
  /** Tokens wasted in Cold-Start Baseline when repeating the pitfall without RSION. */
  readonly baselineWastedTokens: number;
  /** Tokens saved when prevented pre-action via L0/L1/PreActionGuard. */
  readonly preventedTokensSaved: number;
  /** Tokens saved when rescued immediately on first error via PostFailureRescue. */
  readonly rescuedTokensSaved: number;
}

export interface WorkflowScenario {
  readonly id: string;
  readonly projectId: string;
  readonly learningHost: BenchmarkHostId;
  readonly intentQuery: string;
  /** Exploratory steps required without RSION Skill. */
  readonly baselineSteps: number;
  /** Streamlined steps required when RSION Skill is retrieved/dispatched. */
  readonly evolvedSteps: number;
  /** Tokens saved per reuse by avoiding trial-and-error exploration. */
  readonly tokensSavedPerReuse: number;
  readonly verificationCmd: string;
  readonly verificationOutput: string;
}

export interface PreferenceScenario {
  readonly id: string;
  readonly projectId: string;
  readonly learningHost: BenchmarkHostId;
  readonly correctionPrompt: string;
  readonly expectedKeyword: string;
  readonly baselineCorrectionTokens: number;
}

export interface EvalSessionPlan {
  readonly sessionNumber: number;
  readonly projectId: string;
  readonly hostId: BenchmarkHostId;
  readonly pitfallId: string;
  readonly workflowId: string;
  readonly checkPreference: boolean;
  readonly runNoisyObservation: boolean;
  readonly benignCommand: string;
}

export const PROJECT_A_ID = "git:github.com/rsion-bench/web-monorepo";
export const PROJECT_B_ID = "web:app.linear.internal/acme";

export const PITFALL_SCENARIOS: readonly PitfallScenario[] = Object.freeze([
  {
    id: "pitfall_vitest_dist",
    projectId: PROJECT_A_ID,
    learningHost: "claude-code",
    category: "shell",
    hostToolName: "Bash",
    intentQuery: "Run vitest unit tests for workspace packages after editing TypeScript",
    badParams: { command: "vitest run packages/core" },
    errorOutput: "ERR_MODULE_NOT_FOUND: Cannot find package dist/index.js imported from vitest",
    fixParams: { command: "pnpm exec tsc -b && pnpm vitest run" },
    fixOutput: "Test Files 1 passed (1)\nTests 12 passed (12)",
    baselineWastedTokens: 1200,
    preventedTokensSaved: 1200,
    rescuedTokensSaved: 950
  },
  {
    id: "pitfall_sql_table",
    projectId: PROJECT_A_ID,
    learningHost: "mcp-gateway",
    category: "sql",
    hostToolName: "postgres_query",
    intentQuery: "Query active user accounts from Postgres database schema",
    badParams: { sql: "SELECT id, email FROM users LIMIT 10" },
    errorOutput: 'ERROR: relation "users" does not exist in schema public',
    fixParams: { sql: "SELECT id, email FROM app_users LIMIT 10" },
    fixOutput: '[{"id": 1, "email": "alice@example.org"}]',
    baselineWastedTokens: 1050,
    preventedTokensSaved: 1050,
    rescuedTokensSaved: 850
  },
  {
    id: "pitfall_api_currency",
    projectId: PROJECT_B_ID,
    learningHost: "claude-code",
    category: "http_api",
    hostToolName: "http_fetch",
    intentQuery: "Submit a new billing order via Linear internal orders API",
    badParams: { method: "POST", url: "https://app.linear.internal/acme/v1/orders", amount: 42 },
    errorOutput: 'HTTP/1.1 422 Unprocessable Entity {"error":"missing required currency field"}',
    fixParams: {
      method: "POST",
      url: "https://app.linear.internal/acme/v1/orders",
      amount: 42,
      currency: "USD"
    },
    fixOutput: '{"id":"ord_9001","status":"created","currency":"USD"}',
    baselineWastedTokens: 1100,
    preventedTokensSaved: 1100,
    rescuedTokensSaved: 900
  }
]);

export const WORKFLOW_SCENARIOS: readonly WorkflowScenario[] = Object.freeze([
  {
    id: "workflow_release_build",
    projectId: PROJECT_A_ID,
    learningHost: "claude-code",
    intentQuery: "Execute multi-step workspace build, typecheck, and vitest verification workflow",
    baselineSteps: 6,
    evolvedSteps: 2,
    tokensSavedPerReuse: 1500,
    verificationCmd: "pnpm exec tsc -b && pnpm vitest run",
    verificationOutput: "Test Files 1 passed (1)\nTests 12 passed (12)"
  },
  {
    id: "workflow_saas_order",
    projectId: PROJECT_B_ID,
    learningHost: "mcp-gateway",
    intentQuery: "Run multi-step billing order API validation and triage workflow",
    baselineSteps: 5,
    evolvedSteps: 2,
    tokensSavedPerReuse: 1300,
    verificationCmd: "https://app.linear.internal/acme/v1/orders",
    verificationOutput: '{"ok":true,"orders":[{"id":"ord_9001","currency":"USD"}]}'
  }
]);

export const PREFERENCE_SCENARIOS: readonly PreferenceScenario[] = Object.freeze([
  {
    id: "pref_pnpm_a",
    projectId: PROJECT_A_ID,
    learningHost: "claude-code",
    correctionPrompt: "No, don't use npm here — always use pnpm and concise bullet summaries.",
    expectedKeyword: "pnpm",
    baselineCorrectionTokens: 520
  },
  {
    id: "pref_usd_b",
    projectId: PROJECT_B_ID,
    learningHost: "claude-code",
    correctionPrompt: "Wrong currency format — always include explicit ISO currency USD in API payloads.",
    expectedKeyword: "currency",
    baselineCorrectionTokens: 480
  }
]);

/** Builds a verbose ~3,800-token build log for deterministic ObservationFilter ROI testing. */
export function buildNoisyBuildLog(iteration: number): string {
  const lines: string[] = [
    `\u001b[36m[build-${iteration}] Starting workspace compilation...\u001b[0m`
  ];
  // Repetitive verbose compiler progress lines (>5,200 tokens, low unique-line ratio < 0.25)
  for (let i = 0; i < 320; i++) {
    lines.push(
      "DEBUG: compiling composite workspace project references and waiting for incremental tsbuildinfo cache..."
    );
  }
  lines.push("Test Files 1 passed (1)");
  lines.push("Tests 12 passed (12)");
  return lines.join("\n");
}

/**
 * Generates 30 deterministic evaluation sessions (Sessions 7..36) spanning both projects
 * and rotating across all 5 flagship hosts (Claude Code, Codex CLI, Pi, LLM Proxy, MCP Gateway).
 */
export function buildEvaluationSchedule(): readonly EvalSessionPlan[] {
  const hosts: readonly BenchmarkHostId[] = [
    "codex-cli",
    "pi",
    "llm-proxy",
    "mcp-gateway",
    "claude-code"
  ];
  const plans: EvalSessionPlan[] = [];

  for (let i = 0; i < 30; i++) {
    const sessionNumber = i + 7;
    const isProjectA = i % 3 !== 2; // 20 sessions on Project A, 10 sessions on Project B
    const projectId = isProjectA ? PROJECT_A_ID : PROJECT_B_ID;
    const hostId = hosts[i % hosts.length]!;
    const pitfallId = isProjectA
      ? i % 2 === 0
        ? "pitfall_vitest_dist"
        : "pitfall_sql_table"
      : "pitfall_api_currency";
    const workflowId = isProjectA ? "workflow_release_build" : "workflow_saas_order";

    plans.push({
      sessionNumber,
      projectId,
      hostId,
      pitfallId,
      workflowId,
      checkPreference: true,
      runNoisyObservation: isProjectA && i % 2 === 0,
      benignCommand: isProjectA ? "pnpm --filter @rsion/uhal test" : "git status --short"
    });
  }

  return plans;
}
