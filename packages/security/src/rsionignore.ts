import fs from "node:fs";
import path from "node:path";

export const IGNORED_BY_RSIONIGNORE_PLACEHOLDER = "[IGNORED_BY_RSIONIGNORE]" as const;

export const DEFAULT_RSIONIGNORE_PATTERNS: readonly string[] = Object.freeze([
  ".env",
  ".env.*",
  "*.pem",
  "*.key",
  "*.p12",
  "id_rsa*",
  "id_ed25519*",
  "secrets/**"
]);

interface CompiledIgnoreRule {
  readonly pattern: string;
  readonly hasSlash: boolean;
  readonly regex: RegExp;
}

function normalizePosixPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+/g, "/");
}

function escapeRegexChar(ch: string): string {
  return ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Converts a gitignore-style glob (`*`, `**`, `?`) into a safe linear RegExp.
 * Never allows nested quantifiers or user-injected regex syntax.
 */
function compileGlobToRegex(globPattern: string): RegExp {
  const cleaned = normalizePosixPath(globPattern.trim()).replace(/^\/+/, "");
  let expr = "^";
  let i = 0;
  while (i < cleaned.length) {
    const ch = cleaned[i]!;
    if (ch === "*") {
      if (cleaned[i + 1] === "*") {
        // Collapse consecutive '*'
        while (cleaned[i] === "*") i += 1;
        if (cleaned[i] === "/") {
          // `**/` matches zero or more directories
          i += 1;
          expr += "(?:[^/]+/)*";
        } else {
          expr += ".*";
        }
      } else {
        i += 1;
        expr += "[^/]*";
      }
    } else if (ch === "?") {
      i += 1;
      expr += "[^/]";
    } else {
      i += 1;
      expr += escapeRegexChar(ch);
    }
  }
  expr += "$";
  return new RegExp(expr, "i");
}

function compileIgnoreRule(rawPattern: string): CompiledIgnoreRule | null {
  const trimmed = rawPattern.trim();
  if (!trimmed || trimmed.startsWith("#")) {
    return null;
  }
  // Ignore negation patterns so built-in secret protections cannot be accidentally bypassed.
  if (trimmed.startsWith("!")) {
    return null;
  }
  const normalized = normalizePosixPath(trimmed);
  const effective = normalized.endsWith("/") ? `${normalized}**` : normalized;
  const hasSlash = effective.includes("/");
  return {
    pattern: effective,
    hasSlash,
    regex: compileGlobToRegex(effective)
  };
}

/**
 * Loads `<workspaceRoot>/.rsionignore` (if present) merged with `DEFAULT_RSIONIGNORE_PATTERNS`.
 */
export function loadRsionIgnorePatterns(
  workspaceRoot?: string,
  extraPatterns?: readonly string[]
): readonly string[] {
  const patterns: string[] = [...DEFAULT_RSIONIGNORE_PATTERNS];

  if (workspaceRoot) {
    const ignoreFile = path.join(workspaceRoot, ".rsionignore");
    try {
      if (fs.existsSync(ignoreFile)) {
        const content = fs.readFileSync(ignoreFile, "utf8");
        for (const line of content.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (trimmed && !trimmed.startsWith("#") && !trimmed.startsWith("!")) {
            patterns.push(trimmed);
          }
        }
      }
    } catch {
      // Fail-safe: keep built-in default secret ignore patterns if file cannot be read.
    }
  }

  if (extraPatterns) {
    for (const p of extraPatterns) {
      const trimmed = p.trim();
      if (trimmed && !trimmed.startsWith("#") && !trimmed.startsWith("!")) {
        patterns.push(trimmed);
      }
    }
  }

  return patterns;
}

function matchesCompiledRules(
  filePath: string,
  workspaceRoot: string | undefined,
  rules: readonly CompiledIgnoreRule[]
): boolean {
  const trimmed = filePath.trim();
  if (!trimmed) return false;

  const normalizedInput = normalizePosixPath(trimmed);
  // Strip leading ./ or ~/
  const strippedLeading = normalizedInput.replace(/^(?:\.\/|~\/)+/, "");

  let relPath = strippedLeading;
  if (workspaceRoot) {
    const resolvedRoot = normalizePosixPath(path.resolve(workspaceRoot)).replace(/\/$/, "");
    const resolvedFile = normalizePosixPath(
      path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(workspaceRoot, trimmed)
    );
    const rootLower = resolvedRoot.toLowerCase();
    const fileLower = resolvedFile.toLowerCase();
    if (fileLower === rootLower) {
      relPath = "";
    } else if (fileLower.startsWith(`${rootLower}/`)) {
      relPath = resolvedFile.slice(resolvedRoot.length + 1);
    } else {
      relPath = strippedLeading.replace(/^[A-Za-z]:\//, "").replace(/^\/+/, "");
    }
  } else {
    relPath = strippedLeading.replace(/^[A-Za-z]:\//, "").replace(/^\/+/, "");
  }

  const segments = relPath.split("/").filter(Boolean);
  const basename = segments[segments.length - 1] ?? "";
  if (!basename) return false;

  for (const rule of rules) {
    if (!rule.hasSlash) {
      if (rule.regex.test(basename)) {
        return true;
      }
    } else {
      if (rule.regex.test(relPath)) {
        return true;
      }
      // Also test suffixes of path segments when an absolute path outside workspaceRoot
      // contains e.g. `.../secrets/api.json` matching `secrets/**`.
      for (let i = 1; i < segments.length; i++) {
        const suffix = segments.slice(i).join("/");
        if (rule.regex.test(suffix)) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * Returns `true` if `filePath` matches `.rsionignore` or built-in secret file patterns.
 */
export function shouldIgnorePath(
  filePath: string,
  workspaceRoot?: string,
  extraPatterns?: readonly string[]
): boolean {
  const rawPatterns = loadRsionIgnorePatterns(workspaceRoot, extraPatterns);
  const compiled = rawPatterns
    .map(compileIgnoreRule)
    .filter((r): r is CompiledIgnoreRule => r !== null);
  return matchesCompiledRules(filePath, workspaceRoot, compiled);
}

/** Tokenizes a shell command line while tracking quote boundaries and stripping commit message flags. */
function tokenizeCommand(cmd: string): Array<{ value: string; quoted: boolean; prevFlag?: string }> {
  const tokens: Array<{ value: string; quoted: boolean; prevFlag?: string }> = [];
  let i = 0;
  let prevToken = "";

  while (i < cmd.length) {
    while (i < cmd.length && /\s/.test(cmd[i]!)) i += 1;
    if (i >= cmd.length) break;

    let value = "";
    let quoted = false;
    const startCh = cmd[i]!;
    if (startCh === '"' || startCh === "'") {
      quoted = true;
      i += 1;
      while (i < cmd.length && cmd[i] !== startCh) {
        if (cmd[i] === "\\" && startCh === '"' && i + 1 < cmd.length) {
          i += 1;
        }
        value += cmd[i]!;
        i += 1;
      }
      if (i < cmd.length && cmd[i] === startCh) i += 1;
    } else {
      while (i < cmd.length && !/[\s;|&]/.test(cmd[i]!)) {
        if (cmd[i] === '"' || cmd[i] === "'") {
          const q = cmd[i]!;
          i += 1;
          while (i < cmd.length && cmd[i] !== q) {
            value += cmd[i]!;
            i += 1;
          }
          if (i < cmd.length && cmd[i] === q) i += 1;
        } else {
          value += cmd[i]!;
          i += 1;
        }
      }
      // Skip separator char if we stopped at `;`, `|`, `&`
      if (value === "" && i < cmd.length) {
        i += 1;
        prevToken = "";
        continue;
      }
    }

    tokens.push({ value, quoted, prevFlag: prevToken || undefined });
    prevToken = value;
  }

  return tokens;
}

const NON_FILE_MESSAGE_FLAGS = new Set(["-m", "--message", "--grep", "--title", "--body"]);
const SHELL_EVAL_FLAGS = new Set(["-c", "/c", "-e", "--eval", "-command"]);

/**
 * Returns `true` if a shell command appears to read, print, copy, upload, or
 * reference an ignored secret file (`.env`, `*.pem`, `*.key`, `id_rsa*`, `secrets/**`, etc.).
 */
export function shouldIgnoreCommand(
  cmd: string,
  workspaceRoot?: string,
  extraPatterns?: readonly string[]
): boolean {
  if (!cmd || !cmd.trim()) return false;

  const rawPatterns = loadRsionIgnorePatterns(workspaceRoot, extraPatterns);
  const compiled = rawPatterns
    .map(compileIgnoreRule)
    .filter((r): r is CompiledIgnoreRule => r !== null);

  const checkCandidates = (input: string, depth: number): boolean => {
    const tokens = tokenizeCommand(input);
    for (let idx = 0; idx < tokens.length; idx++) {
      const tok = tokens[idx]!;
      const raw = tok.value;
      if (!raw) continue;

      // Skip commit/log message text arguments like `git commit -m "document .env"`.
      if (tok.prevFlag && NON_FILE_MESSAGE_FLAGS.has(tok.prevFlag)) {
        continue;
      }
      if (/^--(?:message|grep|title|body)=/i.test(raw)) {
        continue;
      }

      // Recursively inspect subcommands (`sh -c "cat .env"`, `cmd /c "type .env"`, `powershell -Command "Get-Content .env"`, `node -e "readFileSync('.env')"`).
      if (depth < 2 && tok.prevFlag && SHELL_EVAL_FLAGS.has(tok.prevFlag.toLowerCase())) {
        if (checkCandidates(raw, depth + 1)) {
          return true;
        }
        // Also extract string literals inside inline scripts (`readFileSync('.env')`, `open("secrets/x")`).
        const literalRe = /["']([^"'\r\n]{1,256})["']/g;
        let lit: RegExpExecArray | null;
        while ((lit = literalRe.exec(raw)) !== null) {
          if (matchesCompiledRules(lit[1]!, workspaceRoot, compiled)) {
            return true;
          }
        }
      }

      // Strip leading redirection / curl file prefix (`<.env`, `@.env`, `file://.env`)
      // and `--flag=value` prefixes (`--env-file=.env`, `-f=.env`, `file=@.env`).
      const candidates: string[] = [];
      const eqIdx = raw.indexOf("=");
      if (eqIdx > 0 && eqIdx < raw.length - 1) {
        const rhs = raw.slice(eqIdx + 1).replace(/^[<@]+/, "").replace(/^file:\/\//i, "");
        candidates.push(rhs);
      }
      const cleaned = raw.replace(/^[<>@]+/, "").replace(/^file:\/\//i, "");
      candidates.push(cleaned);

      for (const candidate of candidates) {
        if (!candidate || candidate.startsWith("-")) continue;
        if (matchesCompiledRules(candidate, workspaceRoot, compiled)) {
          return true;
        }
      }
    }
    return false;
  };

  return checkCandidates(cmd, 0);
}
