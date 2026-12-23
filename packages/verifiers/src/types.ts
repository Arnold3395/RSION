import type { CloudRouter } from "@rsion/cloud-router";
import type {
  CanonicalEvent,
  ExternalOutcomeEvent,
  PolicyKey,
  ProjectScope
} from "@rsion/uhal";

export type VerifierDomain = "code_cli" | "mcp_api_sql" | "browser_gui" | "general_workflow";

export interface EpisodeBundle {
  episodeId: string;
  projectId: string;
  sessionId: string;
  hostId: string;
  scope: ProjectScope;
  policyKey: PolicyKey;
  events: CanonicalEvent[];
  /** Optional precomputed friction score (0..100). */
  frictionScore?: number;
}

export interface VerifierContext {
  workspaceRoot?: string;
  cloudRouter?: CloudRouter;
  /** Respects TECH_SPEC §9.1: restricted episodes stay local-only unless explicitly opted in. */
  allowCloudForRestricted?: boolean;
  /** Optional hook to detect post-episode git revert or heavy manual overwrite of modified files. */
  checkGitRevert?: (
    workspaceRoot: string,
    modifiedFiles: string[],
    sinceTs: number
  ) => Promise<boolean>;
  /** Populated by VerifierRegistry to avoid redundant Tier 1 Rubric Critic calls when a machine verifier already decided. */
  hasMachineOutcome?: boolean;
  /** Optional deterministic clock override for tests. */
  now?: () => number;
}

export interface VerifierPlugin {
  readonly id: string;
  readonly domains: ReadonlyArray<VerifierDomain>;
  canVerify(episode: EpisodeBundle): boolean;
  verify(episode: EpisodeBundle, ctx: VerifierContext): Promise<ExternalOutcomeEvent | null>;
}

export interface VerificationAggregateResult {
  readonly finalOutcome: ExternalOutcomeEvent;
  readonly outcomes: readonly ExternalOutcomeEvent[];
  readonly evaluatedVerifierIds: readonly string[];
}
