import {
  RubricCriticWireSchema,
  type ExternalOutcomeEvent,
  type SteeringSignal
} from "@rsion/uhal";
import {
  createOutcomeEvent,
  estimateEpisodeFriction,
  getUserIntentEvents
} from "./helpers.js";
import type { EpisodeBundle, VerifierContext, VerifierPlugin } from "./types.js";

const ABORT_RETRY_EN_RE =
  /\b(?:abort|cancel\s+that|stop\s+it|never\s*mind|forget\s+it|start\s+over|scratch\s+that)\b/i;
const ABORT_RETRY_ZH_RE = /(?:算了|取消|停止|重新开始|别做了|放弃)/;

const CORRECTION_EN_RE =
  /\b(?:wrong|incorrect|no,\s*don'?t|don'?t\s+do\s+that|revert|undo|stop\s+doing|that\s+broke|still\s+failing|still\s+broken|try\s+again|not\s+what\s+i\s+asked|didn'?t\s+work|doesn'?t\s+work|failed\s+again)\b/i;
const CORRECTION_ZH_RE =
  /(?:不对|错了|别这样|不要这样|重来|撤回|回滚|还是报错|不行|没修好|搞错了|不是这个)/;

const ACCEPTANCE_EN_RE =
  /\b(?:thanks|thank\s+you|looks\s+good|perfect|lgtm|works\s+now|great(?:\s+job)?|awesome|nice\s+work|that\s+worked|fixed\s+now|ship\s+it)\b/i;
const ACCEPTANCE_ZH_RE = /(?:可以了|没问题|好了|谢谢|通过了|搞定了|不错|很好|生效了|修复了)/;

const FOLLOWUP_QUESTION_RE = /^(?:why|how|what|still|wait|huh|为什么|怎么|还有)\b/i;

/**
 * Deterministic Tier 0 ($0) user steering classifier supporting EN + ZH phrases.
 * Checks abort/correction BEFORE acceptance so mixed feedback like "thanks, but it's still failing"
 * is never misclassified as acceptance.
 */
export function classifyUserSteering(text: string): SteeringSignal {
  const trimmed = text.trim();
  if (!trimmed) return "neutral";
  if (ABORT_RETRY_EN_RE.test(trimmed) || ABORT_RETRY_ZH_RE.test(trimmed)) {
    return "abort_retry";
  }
  if (CORRECTION_EN_RE.test(trimmed) || CORRECTION_ZH_RE.test(trimmed)) {
    return "correction";
  }
  if (ACCEPTANCE_EN_RE.test(trimmed) || ACCEPTANCE_ZH_RE.test(trimmed)) {
    return "acceptance";
  }
  return "neutral";
}

function tokenizeIntent(text: string): Set<string> {
  const matches = text.toLowerCase().match(/[a-z0-9_]{3,}|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]{2,}/gu);
  return new Set(matches ?? []);
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const tok of a) {
    if (b.has(tok)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function buildRubricUserPrompt(episode: EpisodeBundle): string {
  const lines: string[] = [];
  lines.push(`<project_id>${episode.projectId}</project_id>`);
  lines.push(`<episode_id>${episode.episodeId}</episode_id>`);

  const intents = getUserIntentEvents(episode);
  if (intents.length > 0) {
    lines.push("<user_goals>");
    for (const u of intents.slice(0, 5)) {
      lines.push(`- [${u.turnId}] ${u.textRedacted.slice(0, 400)}`);
    }
    lines.push("</user_goals>");
  }

  lines.push("<observed_execution>");
  for (const ev of episode.events) {
    if (ev.type === "AgentAction") {
      lines.push(`ACTION ${ev.actionCategory} ${ev.canonicalAction} (${ev.hostToolName})`);
    } else if (ev.type === "EnvironmentObservation") {
      lines.push(
        `OBSERVATION status=${ev.status} exit=${ev.exitCode ?? "n/a"} http=${ev.httpStatus ?? "n/a"}: ${ev.outputSnippetRedacted.slice(0, 500)}`
      );
    }
  }
  lines.push("</observed_execution>");
  return lines.join("\n");
}

const RUBRIC_SYSTEM_PROMPT = [
  "You are an objective external verification critic for RSION.",
  "Evaluate ONLY observable tool outputs and environment evidence against the user's goal.",
  "NEVER trust self-reported agent claims of completion without concrete observed evidence.",
  "Generate 2-3 binary rubric checks and set overallPass=true ONLY if every critical check passes."
].join(" ");

/**
 * Built-in Verifier 4: User Steering & Tier 1 Cloud Rubric Critic (TECH_SPEC §7.2(4)).
 * - Tier 0 ($0): EN+ZH steering classification + behavioral continuation detection.
 * - Optional Tier 1 Cloud Rubric Critic when no machine verifier decided, friction >= 25,
 *   observed tool outputs exist, and cloud transmission is permitted by PolicyKey.
 */
export class UserSteeringAndRubricVerifier implements VerifierPlugin {
  readonly id = "user_steering_rubric";
  readonly domains = ["general_workflow"] as const;

  canVerify(episode: EpisodeBundle): boolean {
    return getUserIntentEvents(episode).length > 0;
  }

  async verify(episode: EpisodeBundle, ctx: VerifierContext): Promise<ExternalOutcomeEvent | null> {
    const intents = getUserIntentEvents(episode);
    if (intents.length === 0) {
      return null;
    }

    const classified = intents.map((ev) => {
      const explicit = ev.steeringSignal && ev.steeringSignal !== "neutral" ? ev.steeringSignal : undefined;
      const detected = explicit ?? classifyUserSteering(ev.textRedacted);
      return { event: ev, signal: detected };
    });

    // Determine the latest decisive steering signal chronologically.
    const correctionTurns = classified.filter(
      (c) => c.signal === "correction" || c.signal === "abort_retry"
    );
    const acceptanceTurns = classified.filter((c) => c.signal === "acceptance");

    const lastCorrection = correctionTurns[correctionTurns.length - 1];
    const lastAcceptance = acceptanceTurns[acceptanceTurns.length - 1];

    // If a correction or abort_retry occurred after any acceptance (or with no later acceptance) -> verified_fail (0.85).
    if (
      lastCorrection &&
      (!lastAcceptance || lastCorrection.event.timestamp >= lastAcceptance.event.timestamp)
    ) {
      return createOutcomeEvent(
        episode,
        this.id,
        "verified_fail",
        0.85,
        {
          steeringSignal: lastCorrection.signal,
          matchedTurnIds: correctionTurns.map((c) => c.event.turnId),
          latestEvidenceTs: lastCorrection.event.timestamp
        },
        ctx
      );
    }

    // Check whether there are real tool/environment observations (anti-self-deception:
    // agent prose alone never creates EnvironmentObservation pass evidence).
    const observations = episode.events.filter((ev) => ev.type === "EnvironmentObservation");
    const lastObs = observations[observations.length - 1];
    const hasUnresolvedTrailingError =
      lastObs !== undefined &&
      (lastObs.status === "error" ||
        lastObs.status === "timeout" ||
        lastObs.status === "blocked" ||
        (lastObs.exitCode !== undefined && lastObs.exitCode !== 0));

    // Explicit user acceptance -> verified_pass (0.65, upgradeable via Tier 1 rubric critic below).
    let baseOutcome: ExternalOutcomeEvent | null = null;
    if (lastAcceptance) {
      baseOutcome = createOutcomeEvent(
        episode,
        this.id,
        "verified_pass",
        0.65,
        {
          steeringSignal: "acceptance",
          matchedTurnIds: acceptanceTurns.map((c) => c.event.turnId),
          latestEvidenceTs: lastAcceptance.event.timestamp
        },
        ctx
      );
    } else if (classified.length >= 2 && observations.length > 0 && !hasUnresolvedTrailingError) {
      // Behavioral continuation: user progressed naturally to a new unrelated task after clean execution.
      const prevTurn = classified[classified.length - 2]!;
      const nextTurn = classified[classified.length - 1]!;
      const nextText = nextTurn.event.textRedacted.trim();
      if (
        nextTurn.signal === "neutral" &&
        nextText.length >= 12 &&
        !FOLLOWUP_QUESTION_RE.test(nextText)
      ) {
        const sim = jaccardSimilarity(
          tokenizeIntent(prevTurn.event.textRedacted),
          tokenizeIntent(nextText)
        );
        if (sim < 0.15) {
          baseOutcome = createOutcomeEvent(
            episode,
            this.id,
            "verified_pass",
            0.65,
            {
              steeringSignal: "behavioral_progression",
              topicOverlap: Number(sim.toFixed(3)),
              turnId: nextTurn.event.turnId
            },
            ctx
          );
        }
      }
    }

    // Optional Tier 1 Cloud Rubric Critic (TECH_SPEC §7.2(4) & §9.1):
    // Only invoke when no machine verifier already decided, friction >= 25,
    // real observations exist, and PolicyKey allows cloud transmission.
    const frictionScore = estimateEpisodeFriction(episode);
    const cloudAllowed =
      episode.policyKey.sensitivityTier !== "restricted" || ctx.allowCloudForRestricted === true;

    if (
      ctx.cloudRouter &&
      !ctx.hasMachineOutcome &&
      cloudAllowed &&
      frictionScore >= 25 &&
      observations.length > 0
    ) {
      const invokeRes = await ctx.cloudRouter.tryInvokeStructured({
        tier: "tier1",
        operation: "rubric_critic",
        projectId: episode.projectId,
        episodeId: episode.episodeId,
        systemPrompt: RUBRIC_SYSTEM_PROMPT,
        userPrompt: buildRubricUserPrompt(episode),
        wireSchema: RubricCriticWireSchema,
        schemaName: "rubric_critic"
      });

      if (invokeRes.ok) {
        const rubric = invokeRes.result.data;
        const allPassed = rubric.overallPass && rubric.checks.every((c) => c.passed);
        if (allPassed) {
          return createOutcomeEvent(
            episode,
            this.id,
            "verified_pass",
            Math.min(0.85, Math.max(0.75, rubric.confidence)),
            {
              source: "tier1_rubric_critic",
              frictionScore,
              checks: rubric.checks,
              summary: rubric.summary,
              costUsd: invokeRes.result.usage.costUsd
            },
            ctx
          );
        }
        return createOutcomeEvent(
          episode,
          this.id,
          "verified_fail",
          Math.min(0.85, Math.max(0.7, rubric.confidence)),
          {
            source: "tier1_rubric_critic",
            frictionScore,
            checks: rubric.checks,
            summary: rubric.summary,
            costUsd: invokeRes.result.usage.costUsd
          },
          ctx
        );
      }
    }

    if (baseOutcome) {
      return baseOutcome;
    }

    return createOutcomeEvent(
      episode,
      this.id,
      "inconclusive",
      0.3,
      {
        steeringSignal: "neutral",
        reason: observations.length === 0 ? "no_external_observations" : "no_decisive_steering_signal"
      },
      ctx
    );
  }
}
