import { computeErrorSignature, type AgentActionEvent, type ExternalOutcomeEvent } from "@rsion/uhal";
import { createOutcomeEvent, pairActionsAndObservations } from "./helpers.js";
import type { EpisodeBundle, VerifierContext, VerifierPlugin } from "./types.js";

const BROWSER_ERROR_RE =
  /\b(?:Uncaught\s+(?:TypeError|ReferenceError|SyntaxError|RangeError|Error)|TimeoutError|Element not found|strict mode violation|waiting for (?:locator|selector)|net::ERR_|ERR_CONNECTION_REFUSED|HTTP\s+[45]\d\d)\b/i;

function extractBrowserTarget(action?: AgentActionEvent): string {
  if (!action) return "";
  const p = action.paramsRedacted;
  for (const key of ["selector", "locator", "element", "ref", "target", "url", "text"]) {
    const val = p[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return "";
}

function getMetadataString(meta: Record<string, unknown> | undefined, key: string): string | undefined {
  const val = meta?.[key];
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined;
}

function getMetadataErrorList(meta: Record<string, unknown> | undefined, key: string): string[] {
  const val = meta?.[key];
  if (!Array.isArray(val)) return [];
  return val.map((x) => String(x)).filter((s) => s.trim().length > 0);
}

/**
 * Built-in Verifier 3: Browser / GUI / DOM Verifier (TECH_SPEC §7.2(3)).
 * Detects repeated-click/selector failure loops, console/network/page errors,
 * and AnchorGUI DOM/accessibility/URL state transitions.
 */
export class BrowserGuiDomVerifier implements VerifierPlugin {
  readonly id = "browser_gui_dom";
  readonly domains = ["browser_gui"] as const;

  canVerify(episode: EpisodeBundle): boolean {
    return episode.events.some(
      (ev) =>
        (ev.type === "AgentAction" && ev.actionCategory === "browser_gui") ||
        (ev.type === "EnvironmentObservation" && ev.domOrStateHash !== undefined)
    );
  }

  async verify(episode: EpisodeBundle, ctx: VerifierContext): Promise<ExternalOutcomeEvent | null> {
    const pairs = pairActionsAndObservations(episode);
    const steps: Array<{
      canonicalAction: string;
      target: string;
      stateHash?: string;
      url?: string;
      expectedUrl?: string;
      expectedDomHash?: string;
      expectedText?: string;
      output: string;
      hasError: boolean;
      errorReasons: string[];
      errorSignature?: string;
      timestamp: number;
    }> = [];

    for (const pair of pairs) {
      const { action, observation } = pair;
      const isGui = action?.actionCategory === "browser_gui" || observation?.domOrStateHash !== undefined;
      if (!isGui || !observation) continue;

      const output = observation.outputSnippetRedacted ?? "";
      const meta = observation.metadata;
      const consoleErrors = getMetadataErrorList(meta, "consoleErrors");
      const networkErrors = getMetadataErrorList(meta, "networkErrors");
      const errorReasons: string[] = [];

      if (observation.status === "error" || observation.status === "timeout" || observation.status === "blocked") {
        errorReasons.push(`status:${observation.status}`);
      }
      if (observation.httpStatus !== undefined && observation.httpStatus >= 400) {
        errorReasons.push(`http:${observation.httpStatus}`);
      }
      if (consoleErrors.length > 0) {
        errorReasons.push(`console_errors:${consoleErrors.length}`);
      }
      if (networkErrors.length > 0) {
        errorReasons.push(`network_errors:${networkErrors.length}`);
      }
      if (BROWSER_ERROR_RE.test(output)) {
        errorReasons.push("browser_error_pattern");
      }

      const hasError = errorReasons.length > 0;
      const stateHash =
        observation.domOrStateHash ?? getMetadataString(meta, "accessibilityHash");

      steps.push({
        canonicalAction: action?.canonicalAction ?? "browser.action",
        target: extractBrowserTarget(action),
        stateHash,
        url: getMetadataString(meta, "url"),
        expectedUrl: getMetadataString(meta, "expectedUrl"),
        expectedDomHash: getMetadataString(meta, "expectedDomHash"),
        expectedText: getMetadataString(meta, "expectedText"),
        output,
        hasError,
        errorReasons,
        errorSignature: hasError
          ? observation.errorSignature ?? computeErrorSignature(output || errorReasons.join(","), "browser_gui")
          : undefined,
        timestamp: observation.timestamp
      });
    }

    if (steps.length === 0) {
      return null;
    }

    // Detect >= 3 consecutive identical (canonicalAction, target) calls with unchanged domOrStateHash.
    let loopDetected = false;
    let loopResolvedLater = false;
    let loopInfo: { action: string; target: string; count: number; stateHash?: string } | undefined;

    let runAction = "";
    let runTarget = "";
    let runHash: string | undefined;
    let runCount = 0;

    let initialStateHash: string | undefined;
    let initialUrl: string | undefined;
    let distinctStateHashes = new Set<string>();
    let distinctUrls = new Set<string>();
    let hadPriorError = false;

    for (let i = 0; i < steps.length; i++) {
      const s = steps[i]!;
      if (s.hasError) hadPriorError = true;
      if (s.stateHash) {
        if (initialStateHash === undefined) initialStateHash = s.stateHash;
        distinctStateHashes.add(s.stateHash);
      }
      if (s.url) {
        if (initialUrl === undefined) initialUrl = s.url;
        distinctUrls.add(s.url);
      }

      const sameActionAndTarget = s.canonicalAction === runAction && s.target === runTarget;
      const sameStateHash = s.stateHash === runHash;
      if (i > 0 && sameActionAndTarget && sameStateHash) {
        runCount += 1;
      } else {
        runAction = s.canonicalAction;
        runTarget = s.target;
        runHash = s.stateHash;
        runCount = 1;
      }

      if (runCount >= 3) {
        loopDetected = true;
        loopResolvedLater = false;
        loopInfo = { action: runAction, target: runTarget, count: runCount, stateHash: runHash };
      } else if (loopDetected && s.stateHash && s.stateHash !== loopInfo?.stateHash && !s.hasError) {
        loopResolvedLater = true;
      }
    }

    const last = steps[steps.length - 1]!;

    // 1. Unresolved repeat-click / selector failure loop -> verified_fail (0.90)
    if (loopDetected && !loopResolvedLater) {
      return createOutcomeEvent(
        episode,
        this.id,
        "verified_fail",
        0.9,
        {
          repeatLoopDetected: true,
          loopAction: loopInfo?.action,
          loopTarget: loopInfo?.target,
          loopCount: loopInfo?.count,
          domOrStateHash: last.stateHash,
          latestEvidenceTs: last.timestamp
        },
        ctx
      );
    }

    // 2. Trailing browser/console/network error -> verified_fail (0.90)
    if (last.hasError) {
      return createOutcomeEvent(
        episode,
        this.id,
        "verified_fail",
        0.9,
        {
          errorReasons: last.errorReasons,
          errorSignature: last.errorSignature,
          domOrStateHash: last.stateHash,
          url: last.url,
          latestEvidenceTs: last.timestamp
        },
        ctx
      );
    }

    // 3. AnchorGUI explicit expectation check (unexpected outcome anchoring)
    if (last.expectedDomHash && last.stateHash !== last.expectedDomHash) {
      return createOutcomeEvent(
        episode,
        this.id,
        "verified_fail",
        0.88,
        {
          anchorMismatch: true,
          expectedDomHash: last.expectedDomHash,
          actualDomHash: last.stateHash
        },
        ctx
      );
    }
    if (last.expectedUrl && (!last.url || !last.url.includes(last.expectedUrl))) {
      return createOutcomeEvent(
        episode,
        this.id,
        "verified_fail",
        0.88,
        {
          anchorMismatch: true,
          expectedUrl: last.expectedUrl,
          actualUrl: last.url
        },
        ctx
      );
    }
    if (last.expectedText && !last.output.includes(last.expectedText)) {
      return createOutcomeEvent(
        episode,
        this.id,
        "verified_fail",
        0.88,
        {
          anchorMismatch: true,
          expectedText: last.expectedText
        },
        ctx
      );
    }

    // 4. Positive AnchorGUI state transition check (DOM hash / URL changed + zero trailing errors)
    const stateTransitioned =
      distinctStateHashes.size >= 2 ||
      distinctUrls.size >= 2 ||
      Boolean(last.expectedDomHash && last.stateHash === last.expectedDomHash) ||
      Boolean(last.expectedUrl && last.url?.includes(last.expectedUrl)) ||
      Boolean(last.expectedText && last.output.includes(last.expectedText));

    if (stateTransitioned) {
      return createOutcomeEvent(
        episode,
        this.id,
        "verified_pass",
        0.85,
        {
          stateTransitioned: true,
          initialDomHash: initialStateHash,
          finalDomHash: last.stateHash,
          initialUrl,
          finalUrl: last.url,
          recoveredFromErrors: hadPriorError || loopResolvedLater,
          latestEvidenceTs: last.timestamp
        },
        ctx
      );
    }

    return createOutcomeEvent(
      episode,
      this.id,
      "inconclusive",
      0.4,
      {
        reason: "no_observable_state_transition",
        domOrStateHash: last.stateHash,
        url: last.url
      },
      ctx
    );
  }
}
