import type { AssetStatus, SensitivityTier, SubstrateCapabilityProfile } from "./protocol.js";

export const RSION_VERSION = "0.1.0" as const;

export const DEFAULT_PORTS = Object.freeze({
  daemon: 19421,
  proxyLlm: 19420,
  proxyMcpHttp: 19422,
  otlp: 43180
});

export const DEFAULT_TOKEN_BUDGET = Object.freeze({
  l0MaxTokens: 800,
  l1MaxTokens: 1200,
  l2MaxTokens: 200
});

export const SENSITIVITY_RANK: Readonly<Record<SensitivityTier, number>> = Object.freeze({
  public: 0,
  internal: 1,
  restricted: 2
});

export const ASSET_STATUS_WEIGHT: Readonly<Record<AssetStatus, number>> = Object.freeze({
  scripted_tool: 1.0,
  proven: 1.0,
  active: 0.8,
  suspect: 0.35,
  patching: 0.25,
  shadow: 0.15,
  candidate: 0,
  archived: 0
});

export const PRD_ADMISSION_GATES = Object.freeze({
  EXTERNAL_GROUNDING: "external_grounding",
  SAFETY_CONSTITUTION: "safety_constitution",
  EVOPRIVACY_POLICY_KEY: "evoprivacy_policy_key",
  RRSI_BUDGET: "rrsi_budget",
  ONUS_PREDECESSOR: "onus_predecessor"
} as const);

export const PI_L4_CAPABILITY: SubstrateCapabilityProfile = {
  hostId: "pi",
  level: "L4_SUBSTRATE",
  surfaces: {
    observation: ["native_hook"],
    injection: ["session_prefix", "turn_suffix", "tool_pre_hint", "tool_post_rescue", "workspace_file"],
    interception: ["pre_action_block", "pre_action_warn", "observation_transform", "custom_compaction"],
    toolRegistration: ["native_register_tool", "agent_skills_dir"],
    verifiers: ["cli_exit_git", "mcp_api_sql", "browser_dom_gui", "user_steering_rubric"]
  },
  tokenBudget: { ...DEFAULT_TOKEN_BUDGET }
};

export const CLAUDE_L3_CAPABILITY: SubstrateCapabilityProfile = {
  hostId: "claude-code",
  level: "L3_HOOKS",
  surfaces: {
    observation: ["native_hook"],
    injection: ["session_prefix", "turn_suffix", "tool_pre_hint", "tool_post_rescue", "workspace_file"],
    interception: ["pre_action_block", "pre_action_warn"],
    toolRegistration: ["agent_skills_dir"],
    verifiers: ["cli_exit_git", "mcp_api_sql", "user_steering_rubric"]
  },
  tokenBudget: { ...DEFAULT_TOKEN_BUDGET }
};

export const CODEX_L3_CAPABILITY: SubstrateCapabilityProfile = {
  hostId: "codex-cli",
  level: "L3_HOOKS",
  surfaces: {
    observation: ["native_hook", "otel"],
    injection: ["session_prefix", "turn_suffix", "tool_pre_hint", "tool_post_rescue", "workspace_file"],
    interception: ["pre_action_block", "pre_action_warn"],
    toolRegistration: ["agent_skills_dir"],
    verifiers: ["cli_exit_git", "mcp_api_sql", "user_steering_rubric"]
  },
  tokenBudget: { ...DEFAULT_TOKEN_BUDGET }
};

export const LLM_PROXY_L1_CAPABILITY: SubstrateCapabilityProfile = {
  hostId: "llm-proxy",
  level: "L1_PROXY",
  surfaces: {
    observation: ["llm_proxy"],
    injection: ["session_prefix", "turn_suffix", "tool_post_rescue"],
    interception: ["observation_transform"],
    toolRegistration: ["prompt_only"],
    verifiers: ["cli_exit_git", "mcp_api_sql", "browser_dom_gui", "user_steering_rubric"]
  },
  tokenBudget: { ...DEFAULT_TOKEN_BUDGET }
};

export const MCP_PROXY_L1_CAPABILITY: SubstrateCapabilityProfile = {
  hostId: "mcp-gateway",
  level: "L1_PROXY",
  surfaces: {
    observation: ["mcp_proxy"],
    injection: ["tool_pre_hint", "tool_post_rescue", "mcp_prompt"],
    interception: ["pre_action_block", "pre_action_warn", "observation_transform"],
    toolRegistration: ["dynamic_mcp_tool"],
    verifiers: ["mcp_api_sql", "browser_dom_gui", "cli_exit_git", "user_steering_rubric"]
  },
  tokenBudget: { ...DEFAULT_TOKEN_BUDGET }
};

export const SDK_L4_CAPABILITY: SubstrateCapabilityProfile = {
  hostId: "sdk-ts",
  level: "L4_SUBSTRATE",
  surfaces: {
    observation: ["sdk_middleware"],
    injection: ["session_prefix", "turn_suffix", "tool_pre_hint", "tool_post_rescue"],
    interception: ["pre_action_block", "pre_action_warn", "observation_transform"],
    toolRegistration: ["prompt_only"],
    verifiers: ["cli_exit_git", "mcp_api_sql", "browser_dom_gui", "user_steering_rubric"]
  },
  tokenBudget: { ...DEFAULT_TOKEN_BUDGET }
};
