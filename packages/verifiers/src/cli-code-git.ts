import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { computeErrorSignature, type ExternalOutcomeEvent } from "@rsion/uhal";
import {
  createOutcomeEvent,
  extractCommandString,
  extractFilePath,
  pairActionsAndObservations
} from "./helpers.js";
import type { EpisodeBundle, VerifierContext, VerifierPlugin } from "./types.js";

const execFileAsync = promisify(execFile);

const TEST_BUILD_LINT_CMD_RE =
  /(?:\b(?:vitest|jest|pytest|py\.test|cargo\s+(?:test|check|build|clippy)|go\s+(?:test|build|vet)|tsc|eslint|ruff|mypy|flake8|biome|pnpm\s+(?:run\s+)?(?:test|build|lint|typecheck|check|diagnose|verify)|npm\s+(?:run\s+)?(?:test|build|lint|typecheck|check|diagnose|verify)|yarn\s+(?:run\s+)?(?:test|build|lint|typecheck|check|diagnose|verify)|bun\s+test|make\s+(?:test|build|check)|dotnet\s+(?:test|build)|mvn\s+(?:test|verify|package)|gradle\s+(?:test|check|build))\b|\bnode\s+\S*(?:test|check|diag|verify|sandbox)\S*|(?<![A-Za-z0-9_-])--run-tests(?![A-Za-z0-9_-]))/i;

const TRIVIAL_NOOP_CMD_RE = /^\s*(?:echo|printf|pwd|ls|dir|true|whoami|date|uname)\b/i;

const GIT_REVERT_CMD_RE =
  /\bgit\s+(?:revert\b|checkout\s+--\s+|restore\b|reset\s+--hard\b)/i;

interface ParsedCheckOutput {
  readonly runner: string;
  readonly failed: boolean;
  readonly passed: boolean;
  readonly zeroTests?: boolean;
  readonly detail?: string;
}

/** Deterministic parser for test, build, typecheck, and lint tool outputs. */
export function parseCliCheckOutput(command: string, output: string, exitCode?: number): ParsedCheckOutput {
  const lowerCmd = command.toLowerCase();

  // Vitest / Jest
  if (lowerCmd.includes("vitest") || lowerCmd.includes("jest") || /\bTest Files?\b/.test(output)) {
    const failedTests = /\bTests?\s+(\d+)\s+failed\b/i.exec(output) ?? /\bTests:\s+(\d+)\s+failed\b/i.exec(output);
    const failedFiles = /\bTest Files?\s+(\d+)\s+failed\b/i.exec(output);
    const passedTests = /\bTests?\s+(\d+)\s+passed\b/i.exec(output) ?? /\bTests:\s+(\d+)\s+passed\b/i.exec(output);
    const noTests = /\bno test files found\b/i.test(output) || /\b0 passed\b/i.test(output);

    if (failedTests || failedFiles || /^FAIL\s+\S+/m.test(output)) {
      return {
        runner: lowerCmd.includes("jest") ? "jest" : "vitest",
        failed: true,
        passed: false,
        detail: failedTests?.[0] ?? failedFiles?.[0] ?? "FAIL output detected"
      };
    }
    if (noTests && !passedTests) {
      return {
        runner: lowerCmd.includes("jest") ? "jest" : "vitest",
        failed: false,
        passed: false,
        zeroTests: true,
        detail: "No tests executed"
      };
    }
    if (passedTests && (exitCode === undefined || exitCode === 0)) {
      return {
        runner: lowerCmd.includes("jest") ? "jest" : "vitest",
        failed: false,
        passed: true,
        detail: passedTests[0]
      };
    }
  }

  // pytest
  if (lowerCmd.includes("pytest") || /\b={3,}\s*(?:FAILURES|short test summary)\s*={3,}/i.exec(output)) {
    const failedMatch = /\b(\d+)\s+(?:failed|error(?:s)?)\b/i.exec(output);
    const failed = failedMatch && Number.parseInt(failedMatch[1]!, 10) > 0 ? failedMatch : null;
    const passed = /\b(\d+)\s+passed\b/i.exec(output);
    if (failed || /={3,}\s*FAILURES\s*={3,}/.test(output)) {
      return { runner: "pytest", failed: true, passed: false, detail: failed?.[0] ?? "pytest failures" };
    }
    if (/\bno tests ran\b/i.test(output) || /\bcollected 0 items\b/i.test(output)) {
      return { runner: "pytest", failed: false, passed: false, zeroTests: true, detail: "no tests ran" };
    }
    if (passed && (exitCode === undefined || exitCode === 0)) {
      return { runner: "pytest", failed: false, passed: true, detail: passed[0] };
    }
  }

  // cargo
  if (lowerCmd.includes("cargo")) {
    if (/\btest result:\s*FAILED\b/i.test(output) || /^error(?:\[E\d+\])?:/m.test(output)) {
      return { runner: "cargo", failed: true, passed: false, detail: "cargo failure" };
    }
    const okMatch = /\btest result:\s*ok\.\s*(\d+)\s+passed\b/i.exec(output);
    if (okMatch) {
      const count = Number.parseInt(okMatch[1]!, 10);
      if (count === 0) {
        return { runner: "cargo", failed: false, passed: false, zeroTests: true, detail: okMatch[0] };
      }
      if (exitCode === undefined || exitCode === 0) {
        return { runner: "cargo", failed: false, passed: true, detail: okMatch[0] };
      }
    }
    if (/\bFinished\s+(?:dev|release|test)\b/i.test(output) && (exitCode === undefined || exitCode === 0)) {
      return { runner: "cargo", failed: false, passed: true, detail: "cargo build finished" };
    }
  }

  // go test / go build
  if (/\bgo\s+(?:test|build|vet)\b/i.test(lowerCmd)) {
    if (/^---\s*FAIL:/m.test(output) || /^FAIL\s+\S+/m.test(output) || /\bbuild failed\b/i.test(output)) {
      return { runner: "go", failed: true, passed: false, detail: "go test/build failed" };
    }
    if ((/^ok\s+\S+/m.test(output) || /^PASS$/m.test(output)) && (exitCode === undefined || exitCode === 0)) {
      return { runner: "go", failed: false, passed: true, detail: "go ok" };
    }
  }

  // TypeScript compiler (tsc)
  if (lowerCmd.includes("tsc") || /\berror TS\d+:/i.test(output)) {
    const tsErr = /\berror TS\d+:[^\n]*/.exec(output);
    if (tsErr) {
      return { runner: "tsc", failed: true, passed: false, detail: tsErr[0].slice(0, 120) };
    }
    if (exitCode === 0) {
      return { runner: "tsc", failed: false, passed: true, detail: "tsc exit 0" };
    }
  }

  // Generic lint/build check (eslint, ruff, generic compilers)
  if (
    /\bFound\s+[1-9]\d*\s+errors?\b/i.test(output) ||
    /\(\s*[1-9]\d*\s+errors?\b/i.test(output)
  ) {
    return { runner: "cli_check", failed: true, passed: false, detail: "errors reported in output" };
  }
  if (exitCode !== undefined && exitCode !== 0) {
    return { runner: "cli_check", failed: true, passed: false, detail: `exit code ${exitCode}` };
  }
  if (
    (exitCode === undefined || exitCode === 0) &&
    (/\bALL\s+\d+\s+[A-Z0-9_\s]*PASSED\b/i.test(output) ||
      /\bDIAGNOSTICS_OK\b/.test(output) ||
      /\bREGISTRY_OK\b/.test(output))
  ) {
    return { runner: "cli_check", failed: false, passed: true, detail: "passing marker in output" };
  }
  if (exitCode === 0) {
    return { runner: "cli_check", failed: false, passed: true, detail: "exit code 0" };
  }
  return { runner: "cli_check", failed: false, passed: false };
}

/**
 * Helper factory producing a real Git revert/overwrite checker using `execFile("git", ..., { shell: false })`.
 * Checks if recent commits after `sinceTs` reverted or discarded changes to `modifiedFiles`.
 */
export function createGitRevertChecker(): NonNullable<VerifierContext["checkGitRevert"]> {
  return async (workspaceRoot: string, modifiedFiles: string[], sinceTs: number): Promise<boolean> => {
    if (!workspaceRoot || modifiedFiles.length === 0) return false;
    try {
      const sinceIso = new Date(Math.max(0, sinceTs - 1000)).toISOString();
      const { stdout: subjects } = await execFileAsync(
        "git",
        ["log", `--since=${sinceIso}`, "--pretty=format:%s", "--", ...modifiedFiles],
        { cwd: workspaceRoot, timeout: 3000, windowsHide: true }
      );
      if (/\b(?:revert|rollback)\b/i.test(subjects)) {
        return true;
      }

      // Detect heavy manual overwrite: a subsequent commit deletes >= 50% of lines added earlier since sinceTs.
      const { stdout: numstat } = await execFileAsync(
        "git",
        ["log", `--since=${sinceIso}`, "--reverse", "--pretty=format:COMMIT", "--numstat", "--", ...modifiedFiles],
        { cwd: workspaceRoot, timeout: 3000, windowsHide: true }
      );
      const commits: Array<{ added: number; deleted: number }> = [];
      let cur: { added: number; deleted: number } | null = null;
      for (const line of numstat.split(/\r?\n/)) {
        if (line === "COMMIT") {
          cur = { added: 0, deleted: 0 };
          commits.push(cur);
          continue;
        }
        if (!cur || !line.trim()) continue;
        const parts = line.split("\t");
        const add = Number.parseInt(parts[0] ?? "", 10);
        const del = Number.parseInt(parts[1] ?? "", 10);
        if (!Number.isNaN(add)) cur.added += add;
        if (!Number.isNaN(del)) cur.deleted += del;
      }
      if (commits.length >= 2) {
        const firstAdded = commits[0]!.added;
        const laterDeleted = commits.slice(1).reduce((sum, c) => sum + c.deleted, 0);
        if (firstAdded > 0 && laterDeleted / firstAdded >= 0.5) {
          return true;
        }
      }
    } catch {
      return false;
    }
    return false;
  };
}

/**
 * Built-in Verifier 1: CLI / Code / Git Verifier (TECH_SPEC §7.2(1)).
 * Evaluates shell exit codes, test/build/lint output parsers, retry/recovery chains,
 * and post-episode git revert / heavy overwrite signals.
 */
export class CliCodeGitVerifier implements VerifierPlugin {
  readonly id = "cli_code_git";
  readonly domains = ["code_cli"] as const;

  canVerify(episode: EpisodeBundle): boolean {
    return episode.events.some(
      (ev) =>
        (ev.type === "AgentAction" &&
          (ev.actionCategory === "shell" || ev.actionCategory === "file_write")) ||
        (ev.type === "EnvironmentObservation" && ev.exitCode !== undefined)
    );
  }

  async verify(episode: EpisodeBundle, ctx: VerifierContext): Promise<ExternalOutcomeEvent | null> {
    const pairs = pairActionsAndObservations(episode);
    const modifiedFilesSet = new Set<string>();
    let earliestWriteTs = Number.POSITIVE_INFINITY;
    let sawInEpisodeRevert = false;
    let lastRevertTs = -1;
    let lastRevertWasFullReset = false;

    const shellEvaluations: Array<{
      command: string;
      isCheckCmd: boolean;
      isTrivial: boolean;
      passed: boolean;
      failed: boolean;
      zeroTests: boolean;
      exitCode?: number;
      errorSignature?: string;
      runner: string;
      detail?: string;
      timestamp: number;
    }> = [];

    const errorSigCounts = new Map<string, number>();
    const seenFailedSignatures: string[] = [];

    for (const pair of pairs) {
      const { action, observation } = pair;
      if (action?.actionCategory === "file_write") {
        const fp = extractFilePath(action);
        if (fp) modifiedFilesSet.add(fp);
        if (action.timestamp < earliestWriteTs) {
          earliestWriteTs = action.timestamp;
        }
        continue;
      }

      const isShell = action?.actionCategory === "shell" || observation?.exitCode !== undefined;
      if (!isShell || !observation) continue;

      const command = extractCommandString(action);
      if (GIT_REVERT_CMD_RE.test(command) && observation.status === "ok" && (observation.exitCode ?? 0) === 0) {
        if (modifiedFilesSet.size > 0 || sawInEpisodeRevert || pairs.length > 1) {
          sawInEpisodeRevert = true;
          lastRevertTs = observation.timestamp;
          if (/\bgit\s+(?:reset\s+--hard|revert\b)/i.test(command)) {
            lastRevertWasFullReset = true;
          }
        }
      }

      const isCheckCmd = TEST_BUILD_LINT_CMD_RE.test(command);
      const isTrivial = !isCheckCmd && TRIVIAL_NOOP_CMD_RE.test(command);
      const parsed = parseCliCheckOutput(command, observation.outputSnippetRedacted, observation.exitCode);

      const failedByStatus =
        observation.status === "error" ||
        observation.status === "timeout" ||
        observation.status === "blocked" ||
        (observation.exitCode !== undefined && observation.exitCode !== 0);

      const failed = failedByStatus || parsed.failed;
      const passed = !failed && !parsed.zeroTests && (parsed.passed || (observation.status === "ok" && (observation.exitCode ?? 0) === 0));

      let errSig: string | undefined;
      if (failed) {
        errSig =
          observation.errorSignature ??
          computeErrorSignature(observation.outputSnippetRedacted || command || "shell_error", "shell");
        errorSigCounts.set(errSig, (errorSigCounts.get(errSig) ?? 0) + 1);
        if (!seenFailedSignatures.includes(errSig)) {
          seenFailedSignatures.push(errSig);
        }
      }

      shellEvaluations.push({
        command,
        isCheckCmd,
        isTrivial,
        passed,
        failed,
        zeroTests: Boolean(parsed.zeroTests),
        exitCode: observation.exitCode,
        errorSignature: errSig,
        runner: parsed.runner,
        detail: parsed.detail,
        timestamp: observation.timestamp
      });
    }

    const modifiedFiles = [...modifiedFilesSet];
    const checkEvals = shellEvaluations.filter((e) => e.isCheckCmd);

    // 1. Check Git revert / manual overwrite hook or in-episode git revert.
    // A file-scoped `git checkout --` / `git restore` followed strictly later by a passing explicit test/build check
    // is scratch/temp-file cleanup rather than an abandoned episode.
    const recoveredAfterScopedCheckout =
      sawInEpisodeRevert &&
      !lastRevertWasFullReset &&
      checkEvals.some((e) => e.passed && e.timestamp > lastRevertTs);

    if (sawInEpisodeRevert && !recoveredAfterScopedCheckout) {
      return createOutcomeEvent(
        episode,
        this.id,
        "reverted",
        0.95,
        {
          reverted: true,
          source: "in_episode_git_revert",
          modifiedFiles
        },
        ctx
      );
    }

    if (ctx.checkGitRevert && ctx.workspaceRoot && modifiedFiles.length > 0) {
      const sinceTs = Number.isFinite(earliestWriteTs) ? earliestWriteTs : Date.now();
      const reverted = await ctx.checkGitRevert(ctx.workspaceRoot, modifiedFiles, sinceTs);
      if (reverted) {
        return createOutcomeEvent(
          episode,
          this.id,
          "reverted",
          0.95,
          {
            reverted: true,
            source: "post_episode_git_check",
            modifiedFiles
          },
          ctx
        );
      }
    }

    const repeatErrorCount = [...errorSigCounts.values()].reduce(
      (sum, count) => sum + Math.max(0, count - 1),
      0
    );

    // 2. Evaluate explicit test/build/lint commands first.
    if (checkEvals.length > 0) {
      const lastCheck = checkEvals[checkEvals.length - 1]!;
      const hadPriorFailure = seenFailedSignatures.length > 0;
      if (lastCheck.passed) {
        return createOutcomeEvent(
          episode,
          this.id,
          "verified_pass",
          0.95,
          {
            runner: lastCheck.runner,
            detail: lastCheck.detail,
            finalExitCode: lastCheck.exitCode ?? 0,
            recoveredFromSignatures: hadPriorFailure ? seenFailedSignatures : [],
            repeatErrorCount,
            modifiedFiles,
            latestEvidenceTs: lastCheck.timestamp
          },
          ctx
        );
      }
      if (lastCheck.zeroTests) {
        return createOutcomeEvent(
          episode,
          this.id,
          "inconclusive",
          0.4,
          {
            runner: lastCheck.runner,
            reason: "zero_tests_executed",
            detail: lastCheck.detail
          },
          ctx
        );
      }
      return createOutcomeEvent(
        episode,
        this.id,
        "verified_fail",
        0.9,
        {
          runner: lastCheck.runner,
          detail: lastCheck.detail,
          finalExitCode: lastCheck.exitCode,
          unresolvedErrorSignature: lastCheck.errorSignature,
          failedSignatures: seenFailedSignatures,
          repeatErrorCount,
          latestEvidenceTs: lastCheck.timestamp
        },
        ctx
      );
    }

    // 3. Evaluate general shell commands (excluding trivial echo/pwd).
    const substantiveShell = shellEvaluations.filter((e) => !e.isTrivial);
    if (substantiveShell.length > 0) {
      const last = substantiveShell[substantiveShell.length - 1]!;
      if (last.failed) {
        return createOutcomeEvent(
          episode,
          this.id,
          "verified_fail",
          0.9,
          {
            finalExitCode: last.exitCode,
            unresolvedErrorSignature: last.errorSignature,
            failedSignatures: seenFailedSignatures,
            repeatErrorCount,
            latestEvidenceTs: last.timestamp
          },
          ctx
        );
      }
      if (last.passed && seenFailedSignatures.length > 0) {
        return createOutcomeEvent(
          episode,
          this.id,
          "verified_pass",
          0.8,
          {
            recoveredFromSignatures: seenFailedSignatures,
            repeatErrorCount,
            finalExitCode: last.exitCode ?? 0,
            modifiedFiles,
            latestEvidenceTs: last.timestamp
          },
          ctx
        );
      }
      if (last.passed) {
        return createOutcomeEvent(
          episode,
          this.id,
          "verified_pass",
          0.7,
          {
            finalExitCode: last.exitCode ?? 0,
            modifiedFiles,
            latestEvidenceTs: last.timestamp
          },
          ctx
        );
      }
    }

    // 4. File edits without any test/build/shell verification -> NEVER claim verified_pass!
    return createOutcomeEvent(
      episode,
      this.id,
      "inconclusive",
      0.3,
      {
        reason: "no_verifiable_cli_check",
        modifiedFiles
      },
      ctx
    );
  }
}
