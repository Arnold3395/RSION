import type { FilterOperation, RuntimePluginCore } from "@rsion/uhal";

export const MAX_SAFE_REGEX_LENGTH = 200;
export const MAX_REGEX_BOUNDED_REPEAT = 20;
export const MAX_FILTER_PIPELINE_REGEXES = 5;
export const MAX_REGEX_INPUT_BYTES = 256 * 1024;

export type RegexSafetyErrorCode =
  | "EMPTY"
  | "TOO_LONG"
  | "INVALID_FLAGS"
  | "INVALID_SYNTAX"
  | "BACKREFERENCE"
  | "NESTED_QUANTIFIER"
  | "OVERLAPPING_ALTERNATION"
  | "EXCESSIVE_REPEAT"
  | "UNSAFE_LOOKAROUND";

export interface RegexValidationResult {
  readonly safe: boolean;
  readonly code?: RegexSafetyErrorCode;
  readonly reason?: string;
}

export class UnsafeRegexError extends Error {
  readonly code: RegexSafetyErrorCode;
  readonly pattern: string;

  constructor(pattern: string, code: RegexSafetyErrorCode, reason: string) {
    super(`Unsafe regex (${code}): ${reason}`);
    this.name = "UnsafeRegexError";
    this.code = code;
    this.pattern = pattern;
  }
}

export interface FilterValidationResult {
  readonly valid: boolean;
  readonly reasonCode?: "GATE2_UNSAFE_REGEX" | "GATE2_INVALID_FILTER";
  readonly errors: readonly string[];
  readonly regexCount: number;
}

const ALLOWED_FILTER_OPS = new Set<FilterOperation["op"]>([
  "strip_ansi",
  "dedupe_consecutive_lines",
  "drop_lines_matching",
  "keep_lines_matching",
  "keep_head_tail_lines",
  "json_pick_fields",
  "truncate_max_tokens"
]);

/**
 * Slices an input string to at most `maxBytes` UTF-8 bytes without splitting
 * UTF-16 surrogate pairs. Used before applying user/LLM-generated regexes.
 */
export function sliceForSafeRegex(input: string, maxBytes = MAX_REGEX_INPUT_BYTES): string {
  if (maxBytes <= 0 || input.length === 0) {
    return "";
  }
  // Every UTF-16 code unit encodes to at most 3 UTF-8 bytes (surrogate pairs encode to 4 bytes / 2 units = 2 bytes/unit).
  if (input.length * 3 <= maxBytes) {
    return input;
  }
  if (Buffer.byteLength(input, "utf8") <= maxBytes) {
    return input;
  }
  // Binary search for the largest UTF-16 prefix fitting in maxBytes.
  let lo = 0;
  let hi = Math.min(input.length, maxBytes);
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (Buffer.byteLength(input.slice(0, mid), "utf8") <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  // Avoid cutting in the middle of a surrogate pair (high surrogate 0xD800..0xDBFF at end).
  if (lo > 0) {
    const lastCode = input.charCodeAt(lo - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      lo -= 1;
    }
  }
  return input.slice(0, lo);
}

// --- Lightweight Regex AST Parser for Static ReDoS Analysis ---

/** Compact ASCII character-set bitmap (code points 0..127) plus `nonAscii` flag. */
interface CharDomain {
  readonly bits0: number; // 0..31
  readonly bits1: number; // 32..63
  readonly bits2: number; // 64..95
  readonly bits3: number; // 96..127
  readonly nonAscii: boolean;
}

const EMPTY_DOMAIN: CharDomain = { bits0: 0, bits1: 0, bits2: 0, bits3: 0, nonAscii: false };
const ALL_DOMAIN: CharDomain = {
  bits0: -1,
  bits1: -1,
  bits2: -1,
  bits3: -1,
  nonAscii: true
};

function domainFromCode(code: number, ignoreCase: boolean): CharDomain {
  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  let b3 = 0;
  let nonAscii = false;

  const add = (c: number): void => {
    if (c < 0) return;
    if (c < 32) b0 |= 1 << c;
    else if (c < 64) b1 |= 1 << (c - 32);
    else if (c < 96) b2 |= 1 << (c - 64);
    else if (c < 128) b3 |= 1 << (c - 96);
    else nonAscii = true;
  };

  add(code);
  if (ignoreCase) {
    if (code >= 65 && code <= 90) add(code + 32);
    else if (code >= 97 && code <= 122) add(code - 32);
  }
  return { bits0: b0, bits1: b1, bits2: b2, bits3: b3, nonAscii };
}

function domainFromRange(start: number, end: number, ignoreCase: boolean): CharDomain {
  if (start > end) return EMPTY_DOMAIN;
  let acc = EMPTY_DOMAIN;
  const cappedEnd = Math.min(end, 127);
  for (let c = Math.max(0, start); c <= cappedEnd; c++) {
    acc = unionDomain(acc, domainFromCode(c, ignoreCase));
  }
  if (end >= 128) {
    acc = { ...acc, nonAscii: true };
  }
  return acc;
}

function unionDomain(a: CharDomain, b: CharDomain): CharDomain {
  return {
    bits0: a.bits0 | b.bits0,
    bits1: a.bits1 | b.bits1,
    bits2: a.bits2 | b.bits2,
    bits3: a.bits3 | b.bits3,
    nonAscii: a.nonAscii || b.nonAscii
  };
}

function invertDomain(d: CharDomain): CharDomain {
  return {
    bits0: ~d.bits0,
    bits1: ~d.bits1,
    bits2: ~d.bits2,
    bits3: ~d.bits3,
    nonAscii: true // negated ASCII class still matches unicode chars
  };
}

function domainsOverlap(a: CharDomain, b: CharDomain): boolean {
  return (
    (a.bits0 & b.bits0) !== 0 ||
    (a.bits1 & b.bits1) !== 0 ||
    (a.bits2 & b.bits2) !== 0 ||
    (a.bits3 & b.bits3) !== 0 ||
    (a.nonAscii && b.nonAscii)
  );
}

function domainsEqual(a: CharDomain, b: CharDomain): boolean {
  return (
    a.bits0 === b.bits0 &&
    a.bits1 === b.bits1 &&
    a.bits2 === b.bits2 &&
    a.bits3 === b.bits3 &&
    a.nonAscii === b.nonAscii
  );
}

function isWildcardAllDomain(d: CharDomain): boolean {
  return d.nonAscii && (d.bits1 & d.bits2 & d.bits3) === -1;
}

const DIGIT_DOMAIN = domainFromRange(48, 57, false);
const WORD_DOMAIN = unionDomain(
  unionDomain(domainFromRange(48, 57, false), domainFromRange(65, 90, false)),
  unionDomain(domainFromRange(97, 122, false), domainFromCode(95, false))
);
const SPACE_DOMAIN = unionDomain(
  unionDomain(domainFromCode(32, false), domainFromCode(9, false)),
  unionDomain(
    unionDomain(domainFromCode(10, false), domainFromCode(13, false)),
    unionDomain(domainFromCode(11, false), domainFromCode(12, false))
  )
);
const DOT_DOMAIN: CharDomain = {
  bits0: ~(1 << 10) & ~(1 << 13),
  bits1: -1,
  bits2: -1,
  bits3: -1,
  nonAscii: true
};

type AstNode =
  | { readonly type: "alt"; readonly branches: readonly AstNode[] }
  | { readonly type: "seq"; readonly items: readonly AstNode[] }
  | { readonly type: "group"; readonly body: AstNode }
  | { readonly type: "lookaround"; readonly body: AstNode }
  | { readonly type: "quant"; readonly child: AstNode; readonly min: number; readonly max: number }
  | { readonly type: "atom"; readonly domain: CharDomain }
  | { readonly type: "anchor" }
  | { readonly type: "backref" };

class RegexParser {
  private pos = 0;
  private readonly src: string;
  private readonly ignoreCase: boolean;

  constructor(src: string, ignoreCase: boolean) {
    this.src = src;
    this.ignoreCase = ignoreCase;
  }

  parse(): AstNode {
    return this.parseAlternation();
  }

  private parseAlternation(): AstNode {
    const branches: AstNode[] = [this.parseSequence()];
    while (this.pos < this.src.length && this.src[this.pos] === "|") {
      this.pos += 1;
      branches.push(this.parseSequence());
    }
    if (branches.length === 1) {
      return branches[0]!;
    }
    return { type: "alt", branches };
  }

  private parseSequence(): AstNode {
    const items: AstNode[] = [];
    while (this.pos < this.src.length) {
      const ch = this.src[this.pos];
      if (ch === ")" || ch === "|") {
        break;
      }
      const atom = this.parseAtom();
      const quantified = this.parseOptionalQuantifier(atom);
      items.push(quantified);
    }
    if (items.length === 1) {
      return items[0]!;
    }
    return { type: "seq", items };
  }

  private parseAtom(): AstNode {
    const ch = this.src[this.pos]!;
    if (ch === "(") {
      return this.parseGroup();
    }
    if (ch === "[") {
      return this.parseCharClass();
    }
    if (ch === "\\") {
      return this.parseEscape();
    }
    if (ch === ".") {
      this.pos += 1;
      return { type: "atom", domain: DOT_DOMAIN };
    }
    if (ch === "^" || ch === "$") {
      this.pos += 1;
      return { type: "anchor" };
    }
    this.pos += 1;
    return { type: "atom", domain: domainFromCode(ch.charCodeAt(0), this.ignoreCase) };
  }

  private parseGroup(): AstNode {
    this.pos += 1; // consume '('
    let isLookaround = false;
    if (this.src[this.pos] === "?") {
      const next = this.src[this.pos + 1];
      if (next === ":") {
        this.pos += 2;
      } else if (next === "=" || next === "!") {
        isLookaround = true;
        this.pos += 2;
      } else if (next === "<") {
        const after = this.src[this.pos + 2];
        if (after === "=" || after === "!") {
          isLookaround = true;
          this.pos += 3;
        } else {
          // Named capture group (?<name>...)
          const endName = this.src.indexOf(">", this.pos + 2);
          this.pos = endName >= 0 ? endName + 1 : this.pos + 2;
        }
      } else {
        // Inline modifier (?i:...) or similar
        const colon = this.src.indexOf(":", this.pos + 1);
        this.pos = colon >= 0 ? colon + 1 : this.pos + 1;
      }
    }
    const body = this.parseAlternation();
    if (this.src[this.pos] === ")") {
      this.pos += 1;
    }
    return isLookaround ? { type: "lookaround", body } : { type: "group", body };
  }

  private parseCharClass(): AstNode {
    this.pos += 1; // consume '['
    let negated = false;
    if (this.src[this.pos] === "^") {
      negated = true;
      this.pos += 1;
    }
    let domain = EMPTY_DOMAIN;
    let prevSingle: number | null = null;
    while (this.pos < this.src.length && this.src[this.pos] !== "]") {
      if (
        this.src[this.pos] === "-" &&
        prevSingle !== null &&
        this.pos + 1 < this.src.length &&
        this.src[this.pos + 1] !== "]"
      ) {
        this.pos += 1; // consume '-'
        const end = this.readCharClassElement();
        if (end.single !== null) {
          domain = unionDomain(domain, domainFromRange(prevSingle, end.single, this.ignoreCase));
        } else {
          domain = unionDomain(domain, end.domain);
        }
        prevSingle = null;
      } else {
        const el = this.readCharClassElement();
        domain = unionDomain(domain, el.domain);
        prevSingle = el.single;
      }
    }
    if (this.src[this.pos] === "]") {
      this.pos += 1;
    }
    return { type: "atom", domain: negated ? invertDomain(domain) : domain };
  }

  private readCharClassElement(): { domain: CharDomain; single: number | null } {
    const ch = this.src[this.pos]!;
    if (ch === "\\" && this.pos + 1 < this.src.length) {
      const esc = this.src[this.pos + 1]!;
      this.pos += 2;
      const shorthand = this.shorthandDomain(esc);
      if (shorthand) {
        return { domain: shorthand, single: null };
      }
      const code = this.escapeLiteralCode(esc);
      return { domain: domainFromCode(code, this.ignoreCase), single: code };
    }
    this.pos += 1;
    const code = ch.charCodeAt(0);
    return { domain: domainFromCode(code, this.ignoreCase), single: code };
  }

  private parseEscape(): AstNode {
    this.pos += 1; // consume '\'
    if (this.pos >= this.src.length) {
      return { type: "atom", domain: ALL_DOMAIN };
    }
    const ch = this.src[this.pos]!;
    this.pos += 1;

    if (ch >= "1" && ch <= "9") {
      // Backreference \1..\9 (consume extra digits if any)
      while (this.pos < this.src.length && this.src[this.pos]! >= "0" && this.src[this.pos]! <= "9") {
        this.pos += 1;
      }
      return { type: "backref" };
    }
    if (ch === "k" && this.src[this.pos] === "<") {
      const end = this.src.indexOf(">", this.pos + 1);
      this.pos = end >= 0 ? end + 1 : this.src.length;
      return { type: "backref" };
    }
    if (ch === "b" || ch === "B") {
      return { type: "anchor" };
    }
    if (ch === "p" || ch === "P") {
      if (this.src[this.pos] === "{") {
        const end = this.src.indexOf("}", this.pos + 1);
        this.pos = end >= 0 ? end + 1 : this.src.length;
      }
      return { type: "atom", domain: ALL_DOMAIN };
    }
    if (ch === "x" && this.pos + 2 <= this.src.length) {
      const hex = this.src.slice(this.pos, this.pos + 2);
      const parsed = Number.parseInt(hex, 16);
      if (!Number.isNaN(parsed)) {
        this.pos += 2;
        return { type: "atom", domain: domainFromCode(parsed, this.ignoreCase) };
      }
    }
    if (ch === "u") {
      if (this.src[this.pos] === "{") {
        const end = this.src.indexOf("}", this.pos + 1);
        if (end > this.pos) {
          const parsed = Number.parseInt(this.src.slice(this.pos + 1, end), 16);
          this.pos = end + 1;
          if (!Number.isNaN(parsed)) {
            return { type: "atom", domain: domainFromCode(parsed, this.ignoreCase) };
          }
        }
      } else if (this.pos + 4 <= this.src.length) {
        const parsed = Number.parseInt(this.src.slice(this.pos, this.pos + 4), 16);
        if (!Number.isNaN(parsed)) {
          this.pos += 4;
          return { type: "atom", domain: domainFromCode(parsed, this.ignoreCase) };
        }
      }
    }
    const shorthand = this.shorthandDomain(ch);
    if (shorthand) {
      return { type: "atom", domain: shorthand };
    }
    return {
      type: "atom",
      domain: domainFromCode(this.escapeLiteralCode(ch), this.ignoreCase)
    };
  }

  private shorthandDomain(ch: string): CharDomain | null {
    switch (ch) {
      case "d":
        return DIGIT_DOMAIN;
      case "D":
        return invertDomain(DIGIT_DOMAIN);
      case "w":
        return WORD_DOMAIN;
      case "W":
        return invertDomain(WORD_DOMAIN);
      case "s":
        return SPACE_DOMAIN;
      case "S":
        return invertDomain(SPACE_DOMAIN);
      default:
        return null;
    }
  }

  private escapeLiteralCode(ch: string): number {
    switch (ch) {
      case "n":
        return 10;
      case "r":
        return 13;
      case "t":
        return 9;
      case "f":
        return 12;
      case "v":
        return 11;
      case "0":
        return 0;
      default:
        return ch.charCodeAt(0);
    }
  }

  private parseOptionalQuantifier(atom: AstNode): AstNode {
    if (this.pos >= this.src.length) return atom;
    const ch = this.src[this.pos];
    let min = 1;
    let max = 1;
    let matched = false;

    if (ch === "*") {
      min = 0;
      max = Infinity;
      this.pos += 1;
      matched = true;
    } else if (ch === "+") {
      min = 1;
      max = Infinity;
      this.pos += 1;
      matched = true;
    } else if (ch === "?") {
      min = 0;
      max = 1;
      this.pos += 1;
      matched = true;
    } else if (ch === "{") {
      const m = /^\{(\d+)(?:,(\d*))?\}/.exec(this.src.slice(this.pos));
      if (m) {
        min = Number.parseInt(m[1]!, 10);
        if (m[2] === undefined) {
          max = min;
        } else if (m[2] === "") {
          max = Infinity;
        } else {
          max = Number.parseInt(m[2], 10);
        }
        this.pos += m[0].length;
        matched = true;
      }
    }

    if (!matched) return atom;
    // Optional lazy modifier '?'
    if (this.src[this.pos] === "?") {
      this.pos += 1;
    }
    return { type: "quant", child: atom, min, max };
  }
}

function canMatchEmpty(node: AstNode): boolean {
  switch (node.type) {
    case "anchor":
    case "lookaround":
      return true;
    case "atom":
    case "backref":
      return false;
    case "group":
      return canMatchEmpty(node.body);
    case "quant":
      return node.min === 0 || canMatchEmpty(node.child);
    case "seq":
      return node.items.every(canMatchEmpty);
    case "alt":
      return node.branches.some(canMatchEmpty);
  }
}

function containsRepeatingQuantifier(node: AstNode): boolean {
  switch (node.type) {
    case "quant":
      return node.max > 1 || containsRepeatingQuantifier(node.child);
    case "group":
    case "lookaround":
      return containsRepeatingQuantifier(node.body);
    case "seq":
      return node.items.some(containsRepeatingQuantifier);
    case "alt":
      return node.branches.some(containsRepeatingQuantifier);
    default:
      return false;
  }
}

/**
 * Extracts a linear prefix of single-char domains if the node is a simple
 * sequence of atoms/groups; returns `null` if complex (e.g. contains alternation/quantifier).
 */
function extractSimpleAtomDomains(node: AstNode): CharDomain[] | null {
  switch (node.type) {
    case "atom":
      return [node.domain];
    case "anchor":
      return [];
    case "group":
      return extractSimpleAtomDomains(node.body);
    case "seq": {
      const out: CharDomain[] = [];
      for (const item of node.items) {
        const sub = extractSimpleAtomDomains(item);
        if (!sub) return null;
        out.push(...sub);
      }
      return out;
    }
    default:
      return null;
  }
}

function firstCharDomain(node: AstNode): CharDomain {
  switch (node.type) {
    case "atom":
      return node.domain;
    case "anchor":
    case "lookaround":
    case "backref":
      return EMPTY_DOMAIN;
    case "group":
      return firstCharDomain(node.body);
    case "quant":
      return firstCharDomain(node.child);
    case "seq": {
      let acc = EMPTY_DOMAIN;
      for (const item of node.items) {
        acc = unionDomain(acc, firstCharDomain(item));
        if (!canMatchEmpty(item)) break;
      }
      return acc;
    }
    case "alt": {
      let acc = EMPTY_DOMAIN;
      for (const b of node.branches) {
        acc = unionDomain(acc, firstCharDomain(b));
      }
      return acc;
    }
  }
}

function branchesCanOverlap(a: AstNode, b: AstNode): boolean {
  if (canMatchEmpty(a) || canMatchEmpty(b)) {
    return true;
  }
  const seqA = extractSimpleAtomDomains(a);
  const seqB = extractSimpleAtomDomains(b);
  if (seqA && seqB) {
    const minLen = Math.min(seqA.length, seqB.length);
    if (minLen === 0) return true;
    for (let i = 0; i < minLen; i++) {
      if (!domainsOverlap(seqA[i]!, seqB[i]!)) {
        return false;
      }
    }
    // One branch's prefix overlaps completely with the other (e.g., (a|a), (a|aa), (foo|foobar), (\w|\d)).
    return true;
  }
  // Fallback for non-trivial branches: check first-character overlap.
  return domainsOverlap(firstCharDomain(a), firstCharDomain(b));
}

function analyzeAst(node: AstNode, insideRepeatingQuant: boolean): RegexValidationResult {
  switch (node.type) {
    case "backref":
      return {
        safe: false,
        code: "BACKREFERENCE",
        reason: "Backreferences are disallowed for ReDoS safety"
      };

    case "lookaround": {
      if (insideRepeatingQuant) {
        return {
          safe: false,
          code: "UNSAFE_LOOKAROUND",
          reason: "Lookaround assertions inside repeating quantifiers are disallowed"
        };
      }
      if (containsRepeatingQuantifier(node.body)) {
        return {
          safe: false,
          code: "UNSAFE_LOOKAROUND",
          reason: "Lookaround assertions containing repeating quantifiers are disallowed"
        };
      }
      return analyzeAst(node.body, false);
    }

    case "quant": {
      if (
        node.min >= MAX_REGEX_BOUNDED_REPEAT ||
        (Number.isFinite(node.max) && node.max >= MAX_REGEX_BOUNDED_REPEAT)
      ) {
        return {
          safe: false,
          code: "EXCESSIVE_REPEAT",
          reason: `Bounded repeat must be strictly less than ${MAX_REGEX_BOUNDED_REPEAT}`
        };
      }
      const isRepeating = node.max > 1;
      if (isRepeating && node.child.type === "lookaround") {
        return {
          safe: false,
          code: "UNSAFE_LOOKAROUND",
          reason: "Lookaround assertions inside repeating quantifiers are disallowed"
        };
      }
      if (isRepeating && insideRepeatingQuant) {
        return {
          safe: false,
          code: "NESTED_QUANTIFIER",
          reason: "Nested repeating quantifiers can cause catastrophic backtracking"
        };
      }
      if (isRepeating && canMatchEmpty(node.child)) {
        return {
          safe: false,
          code: "NESTED_QUANTIFIER",
          reason: "Repeating quantifier over an empty-matching subexpression is disallowed"
        };
      }
      if (isRepeating && containsRepeatingQuantifier(node.child)) {
        return {
          safe: false,
          code: "NESTED_QUANTIFIER",
          reason: "Nested repeating quantifiers can cause catastrophic backtracking"
        };
      }
      return analyzeAst(node.child, insideRepeatingQuant || isRepeating);
    }

    case "group":
      return analyzeAst(node.body, insideRepeatingQuant);

    case "alt": {
      if (insideRepeatingQuant) {
        for (let i = 0; i < node.branches.length; i++) {
          for (let j = i + 1; j < node.branches.length; j++) {
            if (branchesCanOverlap(node.branches[i]!, node.branches[j]!)) {
              return {
                safe: false,
                code: "OVERLAPPING_ALTERNATION",
                reason: "Overlapping alternation branches inside a repeating quantifier are disallowed"
              };
            }
          }
        }
      }
      for (const branch of node.branches) {
        const res = analyzeAst(branch, insideRepeatingQuant);
        if (!res.safe) return res;
      }
      return { safe: true };
    }

    case "seq": {
      // Check adjacent unbounded/repeating quantifiers with overlapping domains (polynomial ReDoS: e.g. `.*.*x`, `\w+\d+x`).
      let prevRepeatingDomain: CharDomain | null = null;
      for (const item of node.items) {
        const res = analyzeAst(item, insideRepeatingQuant);
        if (!res.safe) return res;

        if (item.type === "quant" && item.max === Infinity) {
          const dom = firstCharDomain(item.child);
          if (
            prevRepeatingDomain &&
            (domainsEqual(prevRepeatingDomain, dom) ||
              (isWildcardAllDomain(prevRepeatingDomain) && isWildcardAllDomain(dom)))
          ) {
            return {
              safe: false,
              code: "NESTED_QUANTIFIER",
              reason: "Adjacent unbounded quantifiers with identical/wildcard character sets can cause polynomial ReDoS"
            };
          }
          prevRepeatingDomain = dom;
        } else if (!canMatchEmpty(item)) {
          prevRepeatingDomain = null;
        }
      }
      return { safe: true };
    }

    default:
      return { safe: true };
  }
}

const VALID_FLAGS_RE = /^[gimsu]*$/;

/**
 * Validates that a declarative regex pattern obeys RSION's ReDoS safety bounds:
 * - non-empty and length <= 200
 * - valid JS RegExp syntax and safe flags
 * - no backreferences (`\1`, `\k<name>`)
 * - no bounded repeats >= 20 (`{20}`, `{20,}`, `{1,25}`)
 * - no nested repeating quantifiers (`(a+)+`, `(a*)*`, `(a?)+`, `.*.*`)
 * - no overlapping alternations under repeating quantifiers (`(a|a)*`, `(a|aa)+`, `(\w|\d)+`)
 */
export function validateSafeRegex(pattern: string, flags = ""): RegexValidationResult {
  if (typeof pattern !== "string" || pattern.length === 0) {
    return { safe: false, code: "EMPTY", reason: "Regex pattern must be non-empty" };
  }
  if (pattern.length > MAX_SAFE_REGEX_LENGTH) {
    return {
      safe: false,
      code: "TOO_LONG",
      reason: `Regex pattern length ${pattern.length} exceeds limit ${MAX_SAFE_REGEX_LENGTH}`
    };
  }
  if (!VALID_FLAGS_RE.test(flags) || new Set(flags).size !== flags.length) {
    return {
      safe: false,
      code: "INVALID_FLAGS",
      reason: `Unsupported or duplicate regex flags: "${flags}"`
    };
  }
  try {
    // Syntax check only; never executes against untrusted input here.
    new RegExp(pattern, flags);
  } catch (err) {
    return {
      safe: false,
      code: "INVALID_SYNTAX",
      reason: err instanceof Error ? err.message : "Invalid regex syntax"
    };
  }

  const parser = new RegexParser(pattern, flags.includes("i"));
  const ast = parser.parse();
  return analyzeAst(ast, false);
}

/** Validates and compiles a safe RegExp, throwing `UnsafeRegexError` if unsafe. */
export function compileSafeRegex(pattern: string, flags = ""): RegExp {
  const verdict = validateSafeRegex(pattern, flags);
  if (!verdict.safe) {
    throw new UnsafeRegexError(pattern, verdict.code ?? "INVALID_SYNTAX", verdict.reason ?? "Unsafe regex");
  }
  return new RegExp(pattern, flags);
}

/** Tests a RegExp safely against an input sliced to <= 256KB. */
export function safeRegexTest(
  regex: RegExp,
  input: string,
  maxBytes = MAX_REGEX_INPUT_BYTES
): boolean {
  const sliced = sliceForSafeRegex(input, maxBytes);
  if (regex.global || regex.sticky) {
    regex.lastIndex = 0;
  }
  return regex.test(sliced);
}

/** Matches a RegExp safely against an input sliced to <= 256KB. */
export function safeRegexMatch(
  regex: RegExp,
  input: string,
  maxBytes = MAX_REGEX_INPUT_BYTES
): RegExpMatchArray | null {
  const sliced = sliceForSafeRegex(input, maxBytes);
  if (regex.global || regex.sticky) {
    regex.lastIndex = 0;
  }
  return sliced.match(regex);
}

/**
 * Validates a declarative ObservationFilter pipeline (zero eval(), ReDoS-safe regexes,
 * max 5 regexes per pipeline).
 */
export function validateFilterPipeline(
  pipeline: readonly FilterOperation[]
): FilterValidationResult {
  const errors: string[] = [];
  let regexCount = 0;

  if (pipeline.length > 8) {
    errors.push(`Filter pipeline length ${pipeline.length} exceeds maximum 8 operations`);
  }

  for (let i = 0; i < pipeline.length; i++) {
    const op = pipeline[i]!;
    if (!ALLOWED_FILTER_OPS.has(op.op)) {
      errors.push(`Operation #${i} uses disallowed filter op "${String((op as { op: unknown }).op)}"`);
      continue;
    }
    if (op.op === "drop_lines_matching" || op.op === "keep_lines_matching") {
      regexCount += 1;
      const check = validateSafeRegex(op.pattern);
      if (!check.safe) {
        errors.push(`Operation #${i} (${op.op}) unsafe regex: ${check.reason}`);
      }
    }
  }

  if (regexCount > MAX_FILTER_PIPELINE_REGEXES) {
    errors.push(
      `Filter pipeline contains ${regexCount} regexes, exceeding maximum ${MAX_FILTER_PIPELINE_REGEXES}`
    );
  }

  if (errors.length === 0) {
    return { valid: true, errors: [], regexCount };
  }
  const hasUnsafeRegex = errors.some((e) => e.includes("regex"));
  return {
    valid: false,
    reasonCode: hasUnsafeRegex ? "GATE2_UNSAFE_REGEX" : "GATE2_INVALID_FILTER",
    errors,
    regexCount
  };
}

/**
 * Validates all declarative regexes and filter operations inside a `RuntimePluginCore`.
 */
export function validateRuntimePluginSafety(plugin: RuntimePluginCore): FilterValidationResult {
  const errors: string[] = [];
  let regexCount = 0;

  const checkField = (label: string, pattern: string | undefined): void => {
    if (pattern === undefined) return;
    regexCount += 1;
    const res = validateSafeRegex(pattern);
    if (!res.safe) {
      errors.push(`${label} unsafe regex: ${res.reason}`);
    }
  };

  checkField("matchRule.canonicalActionRegex", plugin.matchRule.canonicalActionRegex);
  checkField("matchRule.contentSignatureRegex", plugin.matchRule.contentSignatureRegex);
  checkField("validatorRule.disallowedParamRegex", plugin.validatorRule?.disallowedParamRegex);

  if (plugin.filterPipeline) {
    const pipeRes = validateFilterPipeline(plugin.filterPipeline);
    regexCount += pipeRes.regexCount;
    errors.push(...pipeRes.errors);
  }

  if (regexCount > MAX_FILTER_PIPELINE_REGEXES) {
    errors.push(
      `RuntimePlugin contains ${regexCount} total regexes, exceeding maximum ${MAX_FILTER_PIPELINE_REGEXES}`
    );
  }

  if (errors.length === 0) {
    return { valid: true, errors: [], regexCount };
  }
  const hasUnsafeRegex = errors.some((e) => e.includes("regex"));
  return {
    valid: false,
    reasonCode: hasUnsafeRegex ? "GATE2_UNSAFE_REGEX" : "GATE2_INVALID_FILTER",
    errors,
    regexCount
  };
}
