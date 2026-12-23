import { sha256Hex } from "@rsion/uhal";

const ENGLISH_STOPWORDS = new Set([
  "a",
  "an",
  "the",
  "and",
  "or",
  "but",
  "if",
  "then",
  "else",
  "when",
  "while",
  "for",
  "from",
  "with",
  "without",
  "into",
  "onto",
  "about",
  "above",
  "below",
  "between",
  "under",
  "over",
  "to",
  "of",
  "in",
  "on",
  "at",
  "by",
  "as",
  "is",
  "am",
  "are",
  "was",
  "were",
  "be",
  "been",
  "being",
  "have",
  "has",
  "had",
  "do",
  "does",
  "did",
  "will",
  "would",
  "shall",
  "should",
  "can",
  "could",
  "may",
  "might",
  "must",
  "this",
  "that",
  "these",
  "those",
  "it",
  "its",
  "you",
  "your",
  "we",
  "our",
  "me",
  "my",
  "please",
  "help",
  "need",
  "want",
  "just",
  "also",
  "very",
  "some",
  "any",
  "all",
  "more",
  "most",
  "other",
  "such",
  "only",
  "same",
  "than",
  "too",
  "not",
  "no",
  "yes",
  "hi",
  "hello",
  "hey",
  "thanks",
  "thank",
  "how",
  "what",
  "why",
  "where",
  "who",
  "which",
  "make",
  "get",
  "let",
  "use",
  "using",
  "now",
  "here",
  "there"
]);

const CJK_STOPWORDS = new Set([
  "的",
  "了",
  "和",
  "是",
  "在",
  "我",
  "你",
  "他",
  "她",
  "它",
  "我们",
  "你们",
  "这个",
  "那个",
  "这些",
  "那些",
  "一下",
  "帮我",
  "帮忙",
  "请问",
  "可以",
  "怎么",
  "为什么",
  "什么",
  "需要",
  "想要",
  "进行",
  "处理",
  "一下吧",
  "谢谢",
  "你好"
]);

const LATIN_TOKEN_RE = /[a-z][a-z0-9_-]{1,31}/g;
const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]{2,}/gu;

/**
 * Extracts up to `maxTokens` (default 6) normalized non-stopword tokens from `intentText`,
 * ranked by frequency and then sorted lexicographically so token order variations produce
 * deterministic session cluster keys.
 */
export function extractIntentClusterTokens(intentText: string, maxTokens = 6): string[] {
  const cleaned = intentText
    .toLowerCase()
    // Strip URLs, file paths, and UUIDs so ephemeral noise doesn't fragment clusters
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, " ");

  const freq = new Map<string, number>();

  for (const match of cleaned.matchAll(LATIN_TOKEN_RE)) {
    const tok = match[0].replace(/^[-_]+|[-_]+$/g, "");
    if (tok.length < 2 || ENGLISH_STOPWORDS.has(tok)) continue;
    freq.set(tok, (freq.get(tok) ?? 0) + 1);
  }

  for (const match of cleaned.matchAll(CJK_RUN_RE)) {
    const run = match[0];
    if (CJK_STOPWORDS.has(run)) continue;
    // Cap very long unspaced CJK phrases into deterministic 2-char/4-char slices if needed,
    // while keeping short terms (2..8 chars) intact.
    if (run.length <= 8) {
      freq.set(run, (freq.get(run) ?? 0) + 1);
    } else {
      for (let i = 0; i + 2 <= Math.min(run.length, 24); i += 2) {
        const piece = run.slice(i, i + 2);
        if (!CJK_STOPWORDS.has(piece)) {
          freq.set(piece, (freq.get(piece) ?? 0) + 1);
        }
      }
    }
  }

  if (freq.size === 0) return [];

  const ranked = [...freq.entries()]
    .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0].localeCompare(b[0])))
    .slice(0, maxTokens)
    .map(([token]) => token)
    .sort((a, b) => a.localeCompare(b));

  return ranked;
}

/**
 * Computes the fallback `session_cluster` projectId (`cluster:<sha256_16>` or `cluster:default`).
 */
export function resolveSessionClusterProjectId(intentText?: string): {
  projectId: string;
  tokens: string[];
} {
  if (!intentText || !intentText.trim()) {
    return { projectId: "cluster:default", tokens: [] };
  }
  const tokens = extractIntentClusterTokens(intentText, 6);
  if (tokens.length === 0) {
    return { projectId: "cluster:default", tokens: [] };
  }
  return {
    projectId: `cluster:${sha256Hex(tokens.join(",")).slice(0, 16)}`,
    tokens
  };
}
