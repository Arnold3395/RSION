import type { ExternalOutcomeEvent } from "@rsion/uhal";
import { BrowserGuiDomVerifier } from "./browser-gui-dom.js";
import { CliCodeGitVerifier } from "./cli-code-git.js";
import { createOutcomeEvent } from "./helpers.js";
import { McpApiSqlVerifier } from "./mcp-api-sql.js";
import type {
  EpisodeBundle,
  VerificationAggregateResult,
  VerifierContext,
  VerifierPlugin
} from "./types.js";
import { UserSteeringAndRubricVerifier } from "./user-steering-rubric.js";

const USER_STEERING_VERIFIER_ID = "user_steering_rubric";

function isMachineVerifier(verifierId: string): boolean {
  return verifierId !== USER_STEERING_VERIFIER_ID;
}

function getLatestEvidenceTs(ev: ExternalOutcomeEvent): number | undefined {
  const val = ev.evidence["latestEvidenceTs"];
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

function pickHighestConfidence(list: readonly ExternalOutcomeEvent[]): ExternalOutcomeEvent {
  return [...list].sort((a, b) => b.confidence - a.confidence)[0]!;
}

/**
 * Deterministic outcome aggregator implementing TECH_SPEC §7.1 precedence:
 * 1. Any `reverted` with `confidence >= 0.7` -> `reverted`
 * 2. Any explicit negative (`verified_fail` with `confidence >= 0.75`) without subsequent machine recovery -> `verified_fail`
 * 3. Highest-confidence machine verifier `verified_pass` -> `verified_pass`
 * 4. `user_steering_rubric` outcome (`verified_pass` / `verified_fail` / `inconclusive`)
 * 5. Fallback canonical `inconclusive`
 */
export function aggregateVerifierOutcomes(
  outcomes: readonly ExternalOutcomeEvent[],
  episode: EpisodeBundle,
  ctx?: VerifierContext
): ExternalOutcomeEvent {
  if (outcomes.length === 0) {
    return createOutcomeEvent(
      episode,
      "verifier_registry",
      "inconclusive",
      0,
      { reason: "no_applicable_verifier" },
      ctx
    );
  }

  // 1. Any reverted with confidence >= 0.7
  const reverts = outcomes.filter((o) => o.outcome === "reverted" && o.confidence >= 0.7);
  if (reverts.length > 0) {
    return pickHighestConfidence(reverts);
  }

  const machinePasses = outcomes.filter(
    (o) => isMachineVerifier(o.verifierId) && o.outcome === "verified_pass"
  );
  const machineFails = outcomes.filter(
    (o) => isMachineVerifier(o.verifierId) && o.outcome === "verified_fail" && o.confidence >= 0.75
  );
  const userOutcomes = outcomes.filter((o) => !isMachineVerifier(o.verifierId));
  const userFails = userOutcomes.filter((o) => o.outcome === "verified_fail" && o.confidence >= 0.75);

  // 2a. Explicit machine verified_fail (>= 0.75) always wins over other passes.
  if (machineFails.length > 0) {
    return pickHighestConfidence(machineFails);
  }

  // 2b. Explicit user steering verified_fail (>= 0.75) wins UNLESS a machine verifier
  // recorded a strictly later verified_pass recovery after the user correction.
  if (userFails.length > 0) {
    const topUserFail = pickHighestConfidence(userFails);
    const userFailTs = getLatestEvidenceTs(topUserFail);
    const subsequentMachinePasses =
      userFailTs !== undefined
        ? machinePasses.filter((mp) => {
            const passTs = getLatestEvidenceTs(mp);
            return passTs !== undefined && passTs > userFailTs;
          })
        : [];

    if (subsequentMachinePasses.length > 0) {
      const topRecovery = pickHighestConfidence(subsequentMachinePasses);
      return {
        ...topRecovery,
        evidence: {
          ...topRecovery.evidence,
          recoveredAfterUserCorrection: true,
          priorUserSteering: topUserFail.evidence
        }
      };
    }

    return topUserFail;
  }

  // 3. Highest-confidence machine verifier verified_pass
  if (machinePasses.length > 0) {
    return pickHighestConfidence(machinePasses);
  }

  // 4. User steering / rubric critic outcome (preferred over inconclusive machine outcome)
  const decisiveUser = userOutcomes.filter((o) => o.outcome !== "inconclusive");
  if (decisiveUser.length > 0) {
    return pickHighestConfidence(decisiveUser);
  }
  if (userOutcomes.length > 0) {
    return pickHighestConfidence(userOutcomes);
  }

  // 5. Fallback: highest-confidence remaining outcome (e.g. partial / low-confidence / inconclusive)
  return pickHighestConfidence(outcomes);
}

/**
 * Pluggable Verifier Registry (TECH_SPEC §7.1).
 * Executes all applicable domain verifiers on an `EpisodeBundle` and aggregates a canonical `ExternalOutcome`.
 */
export class VerifierRegistry {
  private readonly plugins = new Map<string, VerifierPlugin>();

  constructor(initialPlugins: readonly VerifierPlugin[] = []) {
    for (const plugin of initialPlugins) {
      this.register(plugin);
    }
  }

  register(plugin: VerifierPlugin): void {
    this.plugins.set(plugin.id, plugin);
  }

  unregister(id: string): boolean {
    return this.plugins.delete(id);
  }

  get(id: string): VerifierPlugin | undefined {
    return this.plugins.get(id);
  }

  list(): readonly VerifierPlugin[] {
    return [...this.plugins.values()];
  }

  async verifyEpisode(
    episode: EpisodeBundle,
    ctx: VerifierContext = {}
  ): Promise<VerificationAggregateResult> {
    const applicable = [...this.plugins.values()].filter((p) => p.canVerify(episode));
    const machinePlugins = applicable.filter((p) => isMachineVerifier(p.id));
    const userPlugins = applicable.filter((p) => !isMachineVerifier(p.id));

    const outcomes: ExternalOutcomeEvent[] = [];
    const evaluatedVerifierIds: string[] = [];

    // Phase 1: Run all machine verifiers first so we know whether a machine verifier decided.
    for (const plugin of machinePlugins) {
      evaluatedVerifierIds.push(plugin.id);
      try {
        const result = await plugin.verify(episode, ctx);
        if (result) {
          outcomes.push(result);
        }
      } catch {
        // Isolate faulty third-party verifier plugins so other domain verifiers still report.
      }
    }

    const hasMachineOutcome = outcomes.some(
      (o) => o.outcome === "verified_pass" || o.outcome === "verified_fail" || o.outcome === "reverted"
    );

    // Phase 2: Run user steering / rubric critic plugins with `hasMachineOutcome` context.
    const userCtx: VerifierContext = {
      ...ctx,
      hasMachineOutcome: ctx.hasMachineOutcome ?? hasMachineOutcome
    };
    for (const plugin of userPlugins) {
      evaluatedVerifierIds.push(plugin.id);
      try {
        const result = await plugin.verify(episode, userCtx);
        if (result) {
          outcomes.push(result);
        }
      } catch {
        // Isolate faulty user/rubric verifier plugins gracefully.
      }
    }

    const finalOutcome = aggregateVerifierOutcomes(outcomes, episode, ctx);
    return {
      finalOutcome,
      outcomes,
      evaluatedVerifierIds
    };
  }
}

/** Creates a VerifierRegistry pre-populated with all 4 built-in domain verifiers. */
export function createDefaultVerifierRegistry(): VerifierRegistry {
  return new VerifierRegistry([
    new CliCodeGitVerifier(),
    new McpApiSqlVerifier(),
    new BrowserGuiDomVerifier(),
    new UserSteeringAndRubricVerifier()
  ]);
}
