export interface ParsedCliArgs {
  readonly positionals: string[];
  readonly flags: Record<string, string | boolean>;
}

const BOOLEAN_FLAGS = new Set([
  "json",
  "yes",
  "y",
  "help",
  "h",
  "version",
  "v",
  "foreground",
  "stdio",
  "http",
  "revisions",
  "no-project-files"
]);

/**
 * Lightweight zero-dependency argv parser supporting `--key value`, `--key=value`,
 * short aliases (`-h`, `-v`, `-y`, `-p`, `-q`), and boolean switches.
 */
export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--") {
      for (let j = i + 1; j < argv.length; j++) {
        positionals.push(argv[j]!);
      }
      break;
    }

    if (token.startsWith("--")) {
      const eqIdx = token.indexOf("=");
      if (eqIdx > 2) {
        const key = token.slice(2, eqIdx);
        const val = token.slice(eqIdx + 1);
        flags[key] = val;
        continue;
      }
      const key = token.slice(2);
      if (BOOLEAN_FLAGS.has(key)) {
        flags[key] = true;
        continue;
      }
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
      continue;
    }

    if (token.startsWith("-") && token.length === 2) {
      const short = token.slice(1);
      if (short === "h") {
        flags["help"] = true;
      } else if (short === "v") {
        flags["version"] = true;
      } else if (short === "y") {
        flags["yes"] = true;
      } else if (short === "p" || short === "q") {
        const mapped = short === "p" ? "project" : "q";
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("-")) {
          flags[mapped] = next;
          i += 1;
        } else {
          flags[mapped] = true;
        }
      } else {
        flags[short] = true;
      }
      continue;
    }

    positionals.push(token);
  }

  return { positionals, flags };
}

export function getStringFlag(
  flags: Record<string, string | boolean>,
  ...names: string[]
): string | undefined {
  for (const name of names) {
    const val = flags[name];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

export function getBoolFlag(
  flags: Record<string, string | boolean>,
  ...names: string[]
): boolean {
  for (const name of names) {
    const val = flags[name];
    if (val === true || val === "true" || val === "1") {
      return true;
    }
  }
  return false;
}

export function getNumberFlag(
  flags: Record<string, string | boolean>,
  ...names: string[]
): number | undefined {
  const raw = getStringFlag(flags, ...names);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}
