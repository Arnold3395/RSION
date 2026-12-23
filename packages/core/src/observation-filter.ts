import {
  MAX_REGEX_INPUT_BYTES,
  compileSafeRegex,
  sliceForSafeRegex,
  validateFilterPipeline
} from "@rsion/security";
import { estimateTokens, type FilterOperation } from "@rsion/uhal";

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\u001b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001b\\))/g;

export interface ObservationFilterExecutionResult {
  readonly transformedOutput: string;
  readonly rawTokens: number;
  readonly filteredTokens: number;
  readonly tokensSaved: number;
  readonly elapsedMs: number;
  readonly timedOut: boolean;
}

function dedupeConsecutiveLines(text: string, maxRepeat: number): string {
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  let prev: string | null = null;
  let runCount = 0;

  const flushOmitted = (): void => {
    if (runCount > maxRepeat) {
      out.push(`... [${runCount - maxRepeat} duplicate lines omitted]`);
    }
  };

  for (const line of lines) {
    if (line === prev) {
      runCount += 1;
      if (runCount <= maxRepeat) {
        out.push(line);
      }
    } else {
      flushOmitted();
      prev = line;
      runCount = 1;
      out.push(line);
    }
  }
  flushOmitted();
  return out.join("\n");
}

function dropLinesMatching(text: string, regex: RegExp): string {
  const lines = text.split(/\r?\n/);
  const kept: string[] = [];
  for (const line of lines) {
    if (regex.global || regex.sticky) regex.lastIndex = 0;
    if (!regex.test(line)) {
      kept.push(line);
    }
  }
  return kept.join("\n");
}

function keepLinesMatching(text: string, regex: RegExp, contextLines: number): string {
  const lines = text.split(/\r?\n/);
  const keepFlags = new Uint8Array(lines.length);
  let matchedAny = false;

  for (let i = 0; i < lines.length; i++) {
    if (regex.global || regex.sticky) regex.lastIndex = 0;
    if (regex.test(lines[i]!)) {
      matchedAny = true;
      const lo = Math.max(0, i - contextLines);
      const hi = Math.min(lines.length - 1, i + contextLines);
      for (let j = lo; j <= hi; j++) {
        keepFlags[j] = 1;
      }
    }
  }

  if (!matchedAny) {
    return text;
  }

  const out: string[] = [];
  let inGap = false;
  for (let i = 0; i < lines.length; i++) {
    if (keepFlags[i] === 1) {
      if (inGap && out.length > 0) {
        out.push("---");
      }
      inGap = false;
      out.push(lines[i]!);
    } else {
      inGap = true;
    }
  }
  return out.join("\n");
}

function keepHeadTailLines(text: string, head: number, tail: number): string {
  const lines = text.split(/\r?\n/);
  if (lines.length <= head + tail) {
    return text;
  }
  const omitted = lines.length - head - tail;
  return [
    ...lines.slice(0, head),
    `... [${omitted} lines omitted]`,
    ...lines.slice(lines.length - tail)
  ].join("\n");
}

function pickFieldsFromRecord(
  obj: Record<string, unknown>,
  fields: readonly string[]
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    if (field.includes(".")) {
      const parts = field.split(".");
      let cur: unknown = obj;
      for (const p of parts) {
        if (cur && typeof cur === "object" && !Array.isArray(cur) && p in (cur as Record<string, unknown>)) {
          cur = (cur as Record<string, unknown>)[p];
        } else {
          cur = undefined;
          break;
        }
      }
      if (cur !== undefined) {
        out[field] = cur;
      }
    } else if (field in obj) {
      out[field] = obj[field];
    }
  }
  return out;
}

function applyJsonPickFields(text: string, fields: readonly string[]): string {
  const trimmed = text.trim();
  if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) {
    return text;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      const projected = parsed.map((item) =>
        item && typeof item === "object" && !Array.isArray(item)
          ? pickFieldsFromRecord(item as Record<string, unknown>, fields)
          : item
      );
      return JSON.stringify(projected);
    }
    if (parsed && typeof parsed === "object") {
      return JSON.stringify(pickFieldsFromRecord(parsed as Record<string, unknown>, fields));
    }
  } catch {
    // Non-JSON text passes through untouched.
  }
  return text;
}

function truncateMaxTokens(text: string, maxTokens: number): string {
  if (estimateTokens(text) <= maxTokens) {
    return text;
  }
  const maxBytes = Math.max(64, Math.floor(maxTokens * 3.8) - 32);
  const sliced = sliceForSafeRegex(text, maxBytes);
  return `${sliced}\n... [truncated to ~${maxTokens} tokens]`;
}

/**
 * Executes a 100% declarative ObservationFilter pipeline (ZERO `eval()`).
 * - Slices input to <= 256KB before regex execution.
 * - Validates ReDoS safety & max 5 regexes via `@rsion/security`.
 * - Enforces a tight wall-clock deadline (`maxDurationMs`, default `5ms`).
 */
export function executeObservationFilterPipeline(
  rawText: string,
  pipeline: readonly FilterOperation[],
  opts: { maxDurationMs?: number; maxInputBytes?: number } = {}
): ObservationFilterExecutionResult {
  const start = performance.now();
  const maxDurationMs = opts.maxDurationMs ?? 5;
  const maxInputBytes = opts.maxInputBytes ?? MAX_REGEX_INPUT_BYTES;
  const rawTokens = estimateTokens(rawText);

  const validation = validateFilterPipeline(pipeline);
  if (!validation.valid) {
    return {
      transformedOutput: rawText,
      rawTokens,
      filteredTokens: rawTokens,
      tokensSaved: 0,
      elapsedMs: performance.now() - start,
      timedOut: false
    };
  }

  let current = sliceForSafeRegex(rawText, maxInputBytes);
  let timedOut = false;

  for (const op of pipeline) {
    if (performance.now() - start > maxDurationMs) {
      timedOut = true;
      break;
    }

    switch (op.op) {
      case "strip_ansi":
        current = current.replace(ANSI_ESCAPE_RE, "");
        break;
      case "dedupe_consecutive_lines":
        current = dedupeConsecutiveLines(current, op.maxRepeat);
        break;
      case "drop_lines_matching": {
        const re = compileSafeRegex(op.pattern, "i");
        current = dropLinesMatching(current, re);
        break;
      }
      case "keep_lines_matching": {
        const re = compileSafeRegex(op.pattern, "i");
        current = keepLinesMatching(current, re, op.contextLines);
        break;
      }
      case "keep_head_tail_lines":
        current = keepHeadTailLines(current, op.head, op.tail);
        break;
      case "json_pick_fields":
        current = applyJsonPickFields(current, op.fields);
        break;
      case "truncate_max_tokens":
        current = truncateMaxTokens(current, op.maxTokens);
        break;
    }
  }

  const filteredTokens = estimateTokens(current);
  const tokensSaved = Math.max(0, rawTokens - filteredTokens);
  return {
    transformedOutput: current,
    rawTokens,
    filteredTokens,
    tokensSaved,
    elapsedMs: performance.now() - start,
    timedOut
  };
}
