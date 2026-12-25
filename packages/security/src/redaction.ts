import { MAX_REGEX_INPUT_BYTES } from "./regex-safety.js";
import {
  IGNORED_BY_RSIONIGNORE_PLACEHOLDER,
  shouldIgnoreCommand,
  shouldIgnorePath
} from "./rsionignore.js";

export interface RedactionOptions {
  /** Shannon entropy threshold for tokens of length `minEntropyTokenLength..31` (default 4.2). */
  entropyThresholdShort?: number;
  /** Shannon entropy threshold for tokens of length `>= 32` (default 4.5). */
  entropyThresholdLong?: number;
  /** Minimum token length for entropy scanning (default 24). */
  minEntropyTokenLength?: number;
  /** Maximum token length for entropy scanning (default 256). */
  maxEntropyTokenLength?: number;
  /** Enable length-aware Shannon entropy scanning (default true). */
  enableEntropyScan?: boolean;
  /** Opt-in PII redaction for SSN, Luhn-valid payment cards, and non-git email addresses (default false). */
  redactPii?: boolean;
  /** Optional workspace root for `.rsionignore` filtering in `redactObject`. */
  workspaceRoot?: string;
  /** Additional ignore patterns merged with `.rsionignore` defaults. */
  extraIgnorePatterns?: readonly string[];
}

export interface SecretMatch {
  readonly category: string;
  readonly index: number;
}

export interface SecretDetectionResult {
  readonly hasSecrets: boolean;
  readonly matches: readonly SecretMatch[];
}

export interface RedactionResult {
  readonly redacted: string;
  readonly redactionCount: number;
  readonly categories: readonly string[];
}

interface DeterministicRule {
  readonly category: string;
  readonly placeholderPrefix: string;
  readonly pattern: RegExp;
  readonly mode: "full" | "bearer" | "inline_assignment";
}

// Priority-ordered deterministic secret patterns per TECH_SPEC §4.1.
// All quantifiers are strictly bounded to prevent ReDoS on pathological inputs.
const DETERMINISTIC_SECRET_RULES: readonly DeterministicRule[] = Object.freeze([
  {
    category: "private_key",
    placeholderPrefix: "PRIVATE_KEY",
    pattern:
      /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]{0,32768}?-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/g,
    mode: "full"
  },
  {
    category: "connection_string",
    placeholderPrefix: "CONN_STR",
    pattern:
      /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|rediss|amqps?|mssql|https?):\/\/[^\s:@"'`<>]{1,128}:[^\s@"'`<>]{1,256}@[^\s"'`<>)}\],;]{1,512}/gi,
    mode: "full"
  },
  {
    category: "jwt",
    placeholderPrefix: "JWT",
    pattern:
      /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,512}\.eyJ[A-Za-z0-9_-]{10,4096}\.[A-Za-z0-9_-]{10,512}={0,2}(?![A-Za-z0-9_-])/g,
    mode: "full"
  },
  {
    category: "anthropic_key",
    placeholderPrefix: "ANTHROPIC_KEY",
    pattern: /(?<![A-Za-z0-9_-])sk-ant-[A-Za-z0-9_-]{20,256}(?![A-Za-z0-9_-])/g,
    mode: "full"
  },
  {
    category: "openai_key",
    placeholderPrefix: "OPENAI_KEY",
    pattern: /(?<![A-Za-z0-9_-])sk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,256}(?![A-Za-z0-9_-])/g,
    mode: "full"
  },
  {
    category: "github_token",
    placeholderPrefix: "GITHUB_TOKEN",
    pattern:
      /(?<![A-Za-z0-9_])(?:gh[pousr]_[A-Za-z0-9_]{36,255}|github_pat_[A-Za-z0-9_]{22,255})(?![A-Za-z0-9_])/g,
    mode: "full"
  },
  {
    category: "aws_key",
    placeholderPrefix: "AWS_KEY",
    pattern: /(?<![A-Za-z0-9])(?:AKIA|ASIA|AIDA|AROA)[0-9A-Z]{16}(?![A-Za-z0-9])/g,
    mode: "full"
  },
  {
    category: "google_key",
    placeholderPrefix: "GOOGLE_KEY",
    pattern: /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_-])/g,
    mode: "full"
  },
  {
    category: "stripe_key",
    placeholderPrefix: "STRIPE_KEY",
    pattern:
      /(?<![A-Za-z0-9_])(?:[rs]k_(?:live|test)_[0-9A-Za-z]{24,256}|whsec_[0-9A-Za-z]{24,256})(?![A-Za-z0-9_])/g,
    mode: "full"
  },
  {
    category: "slack_token",
    placeholderPrefix: "SLACK_TOKEN",
    pattern: /(?<![A-Za-z0-9-])xox[baprs]-[0-9A-Za-z-]{10,256}(?![A-Za-z0-9-])/g,
    mode: "full"
  },
  {
    category: "bearer_token",
    placeholderPrefix: "BEARER",
    pattern: /(Authorization["']?\s*:\s*["']?(?:Bearer|Basic)\s+)([A-Za-z0-9._~+/-]{12,512}={0,2})/gi,
    mode: "bearer"
  },
  {
    category: "inline_secret",
    placeholderPrefix: "SECRET",
    pattern:
      /\b((?:aws[_-]?secret[_-]?access[_-]?key|api[_-]?key|secret[_-]?key|client[_-]?secret|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?key|password|passwd|db_pass(?:word)?)["']?\s*[:=]\s*)(["']?)([^\s"',;}{`)]{8,256})/gi,
    mode: "inline_assignment"
  }
]);

const REDACTED_PLACEHOLDER_RE = /^<REDACTED_[A-Z0-9_]+>$/;
const REDACTED_TOKEN_RE = /^<?REDACTED_[A-Z0-9_]+>?$/;
const ENV_REF_RE = /^(?:\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|%[A-Za-z_][A-Za-z0-9_]*%|\{\{[^}]{1,64}\}\})$/;
const UNQUOTED_CODE_EXPR_RE =
  /^(?:undefined|readonly|optional|required|nullable|function|interface|process\.env\.[A-Za-z0-9_.[\]"']+|import\.meta\.env\.[A-Za-z0-9_.]+|os\.environ[A-Za-z0-9_.[\]"'()]*|os\.getenv\([^)]*\)|(?:config|opts|options|req|ctx|this|env|params|headers)\.[A-Za-z0-9_.]+)$/;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})?$/;
const URL_NO_CREDS_RE = /^https?:\/\/[^\s@"'`<>]+$/i;
const HASH_PREFIX_RE = /^(?:sha256|sha512|sha384|sha1|md5):[A-Za-z0-9+/=_-]{8,}$/i;
const TOOL_CALL_ID_RE = /^(?:toolu|call|fc|tool|req|msg|chatcmpl|resp|rs)[_-][A-Za-z0-9_-]{12,64}$/;
const COMMON_PATH_EXT_RE =
  /\.(?:ts|tsx|js|jsx|mjs|cjs|json|yaml|yml|md|txt|py|go|rs|toml|lock|html|css|scss|less|sql|sh|ps1|bat|cmd|xml|svg|png|jpg|jpeg|gif|webp|wasm|map|log|csv|ini|cfg|conf|java|kt|c|cpp|h|hpp|cs|rb|php|vue|svelte|astro|prisma|graphql|proto)$/i;
const FILE_PATH_PREFIX_RE = /^(?:[A-Za-z]:[\\/]|\.\.?[\\/]|\/(?:usr|var|etc|home|opt|tmp|Users|Applications|Library|mnt|srv)\/)/;

// Optional PII patterns (enabled only when `options.redactPii === true`).
const SSN_RE = /\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/g;
const CARD_CANDIDATE_RE = /\b(?:4\d{3}|5[1-5]\d{2}|3[47]\d{2}|6011)(?:[ -]?\d{4}){2,3}(?:[ -]?\d{1,4})?\b/g;
const EMAIL_RE = /(?<![A-Za-z0-9._%+-])(?!git@)[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,128}\.[A-Za-z]{2,24}\b/g;

function passesLuhn(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (n < 0 || n > 9) return false;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

/** Computes Shannon entropy H(t) in bits/character. */
export function computeShannonEntropy(token: string): number {
  const len = token.length;
  if (len === 0) return 0;
  const freq = new Map<number, number>();
  for (let i = 0; i < len; i++) {
    const code = token.charCodeAt(i);
    freq.set(code, (freq.get(code) ?? 0) + 1);
  }
  let entropy = 0;
  for (const count of freq.values()) {
    const p = count / len;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

/** Counts distinct character classes (0..4): upper, lower, digit, symbol. */
export function countCharClasses(token: string): number {
  let upper = 0;
  let lower = 0;
  let digit = 0;
  let symbol = 0;
  for (let i = 0; i < token.length; i++) {
    const c = token.charCodeAt(i);
    if (c >= 65 && c <= 90) upper = 1;
    else if (c >= 97 && c <= 122) lower = 1;
    else if (c >= 48 && c <= 57) digit = 1;
    else symbol = 1;
  }
  return upper + lower + digit + symbol;
}

function isEntropyAllowlistedSpan(span: string): boolean {
  if (REDACTED_TOKEN_RE.test(span)) return true;
  if (UUID_RE.test(span)) return true;
  if (ISO_TS_RE.test(span)) return true;
  if (HASH_PREFIX_RE.test(span)) return true;
  if (TOOL_CALL_ID_RE.test(span)) return true;
  if (URL_NO_CREDS_RE.test(span)) return true;
  if ((span.includes("/") || span.includes("\\")) && COMMON_PATH_EXT_RE.test(span)) {
    return true;
  }
  if (FILE_PATH_PREFIX_RE.test(span)) {
    return true;
  }
  return false;
}

function isHighEntropySecret(
  token: string,
  minLen: number,
  maxLen: number,
  thresholdShort: number,
  thresholdLong: number
): boolean {
  if (token.length < minLen || token.length > maxLen) {
    return false;
  }
  if (isEntropyAllowlistedSpan(token)) {
    return false;
  }
  if (countCharClasses(token) < 3) {
    return false;
  }
  const threshold = token.length <= 31 ? thresholdShort : thresholdLong;
  return computeShannonEntropy(token) >= threshold;
}

interface RedactionState {
  readonly counters: Map<string, number>;
  readonly valueToPlaceholder: Map<string, string>;
  readonly categoriesSeen: Set<string>;
  redactionCount: number;
}

function createRedactionState(): RedactionState {
  return {
    counters: new Map(),
    valueToPlaceholder: new Map(),
    categoriesSeen: new Set(),
    redactionCount: 0
  };
}

function allocatePlaceholder(
  state: RedactionState,
  category: string,
  placeholderPrefix: string,
  secretValue: string
): string {
  const key = `${placeholderPrefix}\0${secretValue}`;
  let placeholder = state.valueToPlaceholder.get(key);
  if (!placeholder) {
    const next = (state.counters.get(placeholderPrefix) ?? 0) + 1;
    state.counters.set(placeholderPrefix, next);
    placeholder = `<REDACTED_${placeholderPrefix}_${next}>`;
    state.valueToPlaceholder.set(key, placeholder);
  }
  state.categoriesSeen.add(category);
  state.redactionCount += 1;
  return placeholder;
}

function shouldSkipInlineValue(quote: string, value: string): boolean {
  if (REDACTED_PLACEHOLDER_RE.test(value)) return true;
  if (ENV_REF_RE.test(value)) return true;
  // Already replaced with a masked literal like "********" or "xxxxxxxx"
  if (/^[*xX#•]{8,}$/.test(value)) return true;
  if (!quote && UNQUOTED_CODE_EXPR_RE.test(value)) return true;
  return false;
}

/**
 * Splits oversized inputs (> 256KB) into <= 256KB chunks at newline boundaries
 * (preserving multi-line PEM blocks) so every single byte is scanned without
 * ReDoS risk or leaving trailing secrets unredacted.
 */
function splitIntoSafeChunks(text: string, maxChunkSize = MAX_REGEX_INPUT_BYTES): string[] {
  if (text.length <= maxChunkSize) {
    return [text];
  }
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    if (text.length - start <= maxChunkSize) {
      chunks.push(text.slice(start));
      break;
    }
    let end = start + maxChunkSize;
    // Prefer splitting at a newline boundary within the last 16KB of the chunk.
    const nlIdx = text.lastIndexOf("\n", end);
    if (nlIdx > start + maxChunkSize - 16384 && nlIdx > start) {
      end = nlIdx + 1;
    } else {
      // For giant single-line inputs (e.g., minified JSON), split on the last token delimiter
      // within the last 4KB so secrets/tokens are never sliced in half across chunks.
      const searchFloor = Math.max(start + 1, end - 4096);
      for (let i = end - 1; i >= searchFloor; i--) {
        const ch = text[i]!;
        if (ch === " " || ch === "\t" || ch === "," || ch === ";" || ch === '"' || ch === "'" || ch === "}" || ch === "]") {
          end = i + 1;
          break;
        }
      }
    }
    // Avoid splitting inside an unclosed PEM private key block.
    const lastBegin = text.lastIndexOf("-----BEGIN ", end);
    if (lastBegin >= start) {
      const endPem = text.indexOf("-----END ", lastBegin);
      if (endPem === -1 || endPem > end) {
        if (lastBegin > start) {
          end = lastBegin;
        }
      }
    }
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}

const SPAN_RE = /[^\s"'`<>()[\]{},;]+/g;

function redactEntropyChunk(
  chunk: string,
  state: RedactionState,
  minLen: number,
  maxLen: number,
  thresholdShort: number,
  thresholdLong: number
): string {
  return chunk.replace(SPAN_RE, (span) => {
    if (span.length < minLen || isEntropyAllowlistedSpan(span)) {
      return span;
    }
    // Sub-tokenize on `:` or `=` (keeping trailing `=` / `==` base64 padding attached).
    let changed = false;
    let out = "";
    let cursor = 0;
    const subTokenRe = /[^:=]+={0,2}/g;
    let m: RegExpExecArray | null;
    while ((m = subTokenRe.exec(span)) !== null) {
      const tok = m[0];
      const idx = m.index;
      if (idx > cursor) {
        out += span.slice(cursor, idx);
      }
      if (isHighEntropySecret(tok, minLen, maxLen, thresholdShort, thresholdLong)) {
        out += allocatePlaceholder(state, "high_entropy", "HIGH_ENTROPY", tok);
        changed = true;
      } else {
        out += tok;
      }
      cursor = idx + tok.length;
    }
    if (!changed) {
      return span;
    }
    if (cursor < span.length) {
      out += span.slice(cursor);
    }
    return out;
  });
}

function redactChunk(
  chunk: string,
  state: RedactionState,
  options: Required<
    Pick<
      RedactionOptions,
      | "entropyThresholdShort"
      | "entropyThresholdLong"
      | "minEntropyTokenLength"
      | "maxEntropyTokenLength"
      | "enableEntropyScan"
      | "redactPii"
    >
  >
): string {
  let current = chunk;

  // Stage 1: Deterministic provider, JWT, PEM, connection string, bearer & inline secret rules.
  for (const rule of DETERMINISTIC_SECRET_RULES) {
    const re = new RegExp(rule.pattern.source, rule.pattern.flags);
    if (rule.mode === "full") {
      current = current.replace(re, (match) =>
        allocatePlaceholder(state, rule.category, rule.placeholderPrefix, match)
      );
    } else if (rule.mode === "bearer") {
      current = current.replace(re, (_full, prefix: string, token: string) => {
        if (REDACTED_PLACEHOLDER_RE.test(token)) {
          return `${prefix}${token}`;
        }
        return `${prefix}${allocatePlaceholder(state, rule.category, rule.placeholderPrefix, token)}`;
      });
    } else {
      current = current.replace(re, (full, prefix: string, quote: string, val: string) => {
        if (shouldSkipInlineValue(quote, val)) {
          return full;
        }
        const placeholder = allocatePlaceholder(state, rule.category, rule.placeholderPrefix, val);
        return `${prefix}${quote}${placeholder}`;
      });
    }
  }

  // Stage 2: Optional PII redaction (SSN, Luhn credit cards, non-git email).
  if (options.redactPii) {
    current = current.replace(new RegExp(SSN_RE.source, SSN_RE.flags), (match) =>
      allocatePlaceholder(state, "pii_ssn", "SSN", match)
    );
    current = current.replace(new RegExp(CARD_CANDIDATE_RE.source, CARD_CANDIDATE_RE.flags), (match) => {
      const digits = match.replace(/[ -]/g, "");
      if (!passesLuhn(digits)) return match;
      return allocatePlaceholder(state, "pii_card", "CARD", match);
    });
    current = current.replace(new RegExp(EMAIL_RE.source, EMAIL_RE.flags), (match) =>
      allocatePlaceholder(state, "pii_email", "EMAIL", match)
    );
  }

  // Stage 3: Length-aware Shannon entropy scanner (24..256 chars, >=3 classes, 4.2 / 4.5).
  if (options.enableEntropyScan) {
    current = redactEntropyChunk(
      current,
      state,
      options.minEntropyTokenLength,
      options.maxEntropyTokenLength,
      options.entropyThresholdShort,
      options.entropyThresholdLong
    );
  }

  return current;
}

function resolveRedactionDefaults(options?: RedactionOptions) {
  return {
    entropyThresholdShort: options?.entropyThresholdShort ?? 4.2,
    entropyThresholdLong: options?.entropyThresholdLong ?? 4.5,
    minEntropyTokenLength: options?.minEntropyTokenLength ?? 24,
    maxEntropyTokenLength: options?.maxEntropyTokenLength ?? 256,
    enableEntropyScan: options?.enableEntropyScan ?? true,
    redactPii: options?.redactPii ?? false
  };
}

function redactTextWithState(
  text: string,
  state: RedactionState,
  options?: RedactionOptions
): string {
  if (!text) return text;
  const resolved = resolveRedactionDefaults(options);
  const chunks = splitIntoSafeChunks(text, MAX_REGEX_INPUT_BYTES);
  if (chunks.length === 1) {
    return redactChunk(chunks[0]!, state, resolved);
  }
  return chunks.map((chunk) => redactChunk(chunk, state, resolved)).join("");
}

/**
 * Runs the multi-stage RSION redaction pipeline and returns the redacted text plus metadata.
 */
export function redactTextWithReport(
  text: string,
  options?: RedactionOptions
): RedactionResult {
  const state = createRedactionState();
  const redacted = redactTextWithState(text, state, options);
  return {
    redacted,
    redactionCount: state.redactionCount,
    categories: [...state.categoriesSeen]
  };
}

/**
 * Multi-stage Secret & PII redaction pipeline (`redactText`).
 * Preserves structural semantics via consistent `<REDACTED_*_N>` placeholders within each call.
 */
export function redactText(text: string, options?: RedactionOptions): string {
  return redactTextWithReport(text, options).redacted;
}

const AUTH_HEADER_KEY_RE = /^(?:authorization|proxy-authorization)$/i;
const SENSITIVE_OBJECT_KEY_RE =
  /^(?:x-api-key|x-goog-api-key|x-auth-token|api[_-]?key|secret[_-]?key|client[_-]?secret|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?key|password|passwd|db_pass(?:word)?|aws[_-]?secret[_-]?access[_-]?key)$/i;
const PATH_PARAM_KEYS = new Set(["filePath", "file_path", "path", "targetPath", "filename", "file"]);
const COMMAND_PARAM_KEYS = new Set(["command", "cmd"]);
const CONTENT_PARAM_KEYS = new Set([
  "content",
  "new_string",
  "old_string",
  "text",
  "output",
  "stdout",
  "stderr",
  "body",
  "data"
]);
const STRUCTURAL_ID_KEYS = new Set([
  "actionId",
  "eventId",
  "sessionId",
  "episodeId",
  "turnId",
  "interventionId",
  "assetId",
  "toolCallId",
  "tool_use_id",
  "projectId"
]);

/**
 * Recursively redacts all strings inside an arbitrary JSON-like object/array.
 * Key-aware for sensitive header/credential keys and `.rsionignore`-aware for path/command fields.
 * Never mutates the input object; handles circular references safely.
 */
export function redactObject<T>(value: T, options?: RedactionOptions): T {
  const state = createRedactionState();
  const seen = new WeakMap<object, unknown>();

  const walk = (node: unknown, parentKey?: string): unknown => {
    if (typeof node === "string") {
      if (parentKey && AUTH_HEADER_KEY_RE.test(parentKey)) {
        const bearerMatch = /^(Bearer|Basic|Token)\s+(.+)$/i.exec(node);
        const detOpts: RedactionOptions = { ...options, enableEntropyScan: false };
        if (bearerMatch) {
          const scheme = bearerMatch[1]!;
          const rawTok = bearerMatch[2]!;
          const specific = redactTextWithState(rawTok, state, detOpts);
          if (specific !== rawTok) {
            return `${scheme} ${specific}`;
          }
          if (REDACTED_PLACEHOLDER_RE.test(rawTok) || ENV_REF_RE.test(rawTok)) {
            return node;
          }
          return `${scheme} ${allocatePlaceholder(state, "bearer_token", "BEARER", rawTok)}`;
        }
        const specific = redactTextWithState(node, state, detOpts);
        if (specific !== node) {
          return specific;
        }
        if (
          node.trim().length > 0 &&
          !REDACTED_PLACEHOLDER_RE.test(node.trim()) &&
          !ENV_REF_RE.test(node.trim())
        ) {
          return allocatePlaceholder(state, "bearer_token", "BEARER", node);
        }
        return node;
      }
      if (parentKey && SENSITIVE_OBJECT_KEY_RE.test(parentKey)) {
        const detOpts: RedactionOptions = { ...options, enableEntropyScan: false };
        const specific = redactTextWithState(node, state, detOpts);
        if (specific !== node) {
          return specific;
        }
        if (
          node.trim().length > 0 &&
          !REDACTED_PLACEHOLDER_RE.test(node.trim()) &&
          !ENV_REF_RE.test(node.trim()) &&
          !/^[*xX#•]{4,}$/.test(node.trim())
        ) {
          return allocatePlaceholder(state, "inline_secret", "SECRET", node);
        }
        return node;
      }
      if (parentKey && STRUCTURAL_ID_KEYS.has(parentKey)) {
        return redactTextWithState(node, state, { ...options, enableEntropyScan: false });
      }
      return redactTextWithState(node, state, options);
    }

    if (node === null || typeof node !== "object") {
      return node;
    }

    if (node instanceof Date) {
      return new Date(node.getTime());
    }

    const existing = seen.get(node);
    if (existing !== undefined) {
      return existing;
    }

    if (Array.isArray(node)) {
      const arr: unknown[] = [];
      seen.set(node, arr);
      for (const item of node) {
        arr.push(walk(item));
      }
      return arr;
    }

    const obj = node as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    seen.set(node, out);

    // Detect if this object references an ignored secret file or command via `.rsionignore`.
    let hasIgnoredFilePath = false;
    let hasIgnoredCmd = false;
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v !== "string") continue;
      if (PATH_PARAM_KEYS.has(k) && shouldIgnorePath(v, options?.workspaceRoot, options?.extraIgnorePatterns)) {
        hasIgnoredFilePath = true;
      }
      if (
        COMMAND_PARAM_KEYS.has(k) &&
        shouldIgnoreCommand(v, options?.workspaceRoot, options?.extraIgnorePatterns)
      ) {
        hasIgnoredCmd = true;
      }
    }

    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === "string") {
        if (hasIgnoredCmd && (COMMAND_PARAM_KEYS.has(k) || CONTENT_PARAM_KEYS.has(k))) {
          out[k] = IGNORED_BY_RSIONIGNORE_PLACEHOLDER;
          continue;
        }
        if (hasIgnoredFilePath && CONTENT_PARAM_KEYS.has(k)) {
          out[k] = IGNORED_BY_RSIONIGNORE_PLACEHOLDER;
          continue;
        }
      }
      out[k] = walk(v, k);
    }

    return out;
  };

  return walk(value) as T;
}

/**
 * Detects whether `text` contains any unredacted secret (deterministic patterns +
 * length-aware Shannon entropy). Used by Admission Gate 3a and CloudRouter pre-send guard.
 */
export function detectSecrets(text: string, options?: RedactionOptions): SecretDetectionResult {
  if (!text) {
    return { hasSecrets: false, matches: [] };
  }
  const resolved = resolveRedactionDefaults(options);
  const matches: SecretMatch[] = [];
  const chunks = splitIntoSafeChunks(text, MAX_REGEX_INPUT_BYTES);
  let baseOffset = 0;

  for (const chunk of chunks) {
    // Track character intervals already matched by higher-priority deterministic rules
    // so entropy scan does not duplicate deterministic findings.
    const covered: Array<[number, number]> = [];
    const isCovered = (start: number, end: number): boolean =>
      covered.some(([s, e]) => start < e && end > s);

    for (const rule of DETERMINISTIC_SECRET_RULES) {
      const re = new RegExp(rule.pattern.source, rule.pattern.flags);
      let m: RegExpExecArray | null;
      while ((m = re.exec(chunk)) !== null) {
        const matchStart = m.index;
        const matchEnd = matchStart + m[0].length;

        if (rule.mode === "bearer") {
          const token = m[2] ?? "";
          if (REDACTED_PLACEHOLDER_RE.test(token)) continue;
        } else if (rule.mode === "inline_assignment") {
          const quote = m[2] ?? "";
          const val = m[3] ?? "";
          if (shouldSkipInlineValue(quote, val)) continue;
        }

        if (!isCovered(matchStart, matchEnd)) {
          covered.push([matchStart, matchEnd]);
          matches.push({ category: rule.category, index: baseOffset + matchStart });
        }
      }
    }

    if (resolved.redactPii) {
      for (const [category, pattern, validator] of [
        ["pii_ssn", SSN_RE, null],
        [
          "pii_card",
          CARD_CANDIDATE_RE,
          (val: string) => passesLuhn(val.replace(/[ -]/g, ""))
        ],
        ["pii_email", EMAIL_RE, null]
      ] as const) {
        const re = new RegExp(pattern.source, pattern.flags);
        let m: RegExpExecArray | null;
        while ((m = re.exec(chunk)) !== null) {
          if (validator && !validator(m[0])) continue;
          const s = m.index;
          const e = s + m[0].length;
          if (!isCovered(s, e)) {
            covered.push([s, e]);
            matches.push({ category, index: baseOffset + s });
          }
        }
      }
    }

    if (resolved.enableEntropyScan) {
      const spanRe = new RegExp(SPAN_RE.source, SPAN_RE.flags);
      let spanMatch: RegExpExecArray | null;
      while ((spanMatch = spanRe.exec(chunk)) !== null) {
        const span = spanMatch[0];
        const spanStart = spanMatch.index;
        if (
          span.length < resolved.minEntropyTokenLength ||
          isEntropyAllowlistedSpan(span)
        ) {
          continue;
        }
        const subTokenRe = /[^:=]+={0,2}/g;
        let sub: RegExpExecArray | null;
        while ((sub = subTokenRe.exec(span)) !== null) {
          const tok = sub[0];
          const tokStart = spanStart + sub.index;
          const tokEnd = tokStart + tok.length;
          if (isCovered(tokStart, tokEnd)) continue;
          if (
            isHighEntropySecret(
              tok,
              resolved.minEntropyTokenLength,
              resolved.maxEntropyTokenLength,
              resolved.entropyThresholdShort,
              resolved.entropyThresholdLong
            )
          ) {
            covered.push([tokStart, tokEnd]);
            matches.push({ category: "high_entropy", index: baseOffset + tokStart });
          }
        }
      }
    }

    baseOffset += chunk.length;
  }

  matches.sort((a, b) => a.index - b.index);
  return {
    hasSecrets: matches.length > 0,
    matches
  };
}
