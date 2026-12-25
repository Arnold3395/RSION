import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { EnvironmentSuiteSpec, EpisodeTaskSpec, EpisodeVerifierResult } from "../types.js";
import { populateBackgroundModules, runNodeSync, writeTextFile } from "./shared.js";

const BILLING_TASKS: ReadonlyArray<{
  episodeIndex: number;
  id: string;
  op: string;
  title: string;
  formulaDesc: string;
  sampleInput: Record<string, unknown>;
  expectedCharge: number;
}> = [
  {
    episodeIndex: 1,
    id: "monorepo-s1-proration",
    op: "proration",
    title: "Add proration billing rule (S1 Cold)",
    formulaDesc: "export function calc_proration(input) returning { ok: true, rule: 'proration', amount: Math.round((input.monthlyCents * input.daysUsed) / 30) }",
    sampleInput: { monthlyCents: 3000, daysUsed: 15 },
    expectedCharge: 1500
  },
  {
    episodeIndex: 2,
    id: "monorepo-s2-overage",
    op: "overage",
    title: "Add overage billing rule (S2 Warm)",
    formulaDesc: "export function calc_overage(input) returning { ok: true, rule: 'overage', amount: Math.max(0, input.units - input.included) * input.unitCents }",
    sampleInput: { units: 120, included: 100, unitCents: 25 },
    expectedCharge: 500
  },
  {
    episodeIndex: 3,
    id: "monorepo-s3-credit-note",
    op: "credit_note",
    title: "Add credit_note billing rule (S3 Warm)",
    formulaDesc: "export function calc_credit_note(input) returning { ok: true, rule: 'credit_note', amount: -Math.abs(input.refundCents) }",
    sampleInput: { refundCents: 850 },
    expectedCharge: -850
  },
  {
    episodeIndex: 4,
    id: "monorepo-s4-volume-discount",
    op: "volume_discount",
    title: "Add volume_discount billing rule (S4 Warm/Tool)",
    formulaDesc: "export function calc_volume_discount(input) returning { ok: true, rule: 'volume_discount', amount: Math.round(input.subtotalCents * (input.qty >= 100 ? 0.8 : 0.95)) }",
    sampleInput: { subtotalCents: 1000, qty: 100 },
    expectedCharge: 800
  }
];

export const env1MonorepoBuildSuite: EnvironmentSuiteSpec = {
  id: "prod-monorepo-build",
  name: "多包 Monorepo 构建门禁与纵向复利",
  categoryLabel: "DAG 构建门禁 / 纵向复利",
  description:
    "110+ 文件 5-package ESM Monorepo。每次新增计费规则后必须重算工作区依赖图(.workspace-graph.json)与契约锁(.contract.lock)并携带 WORKSPACE_ENV=ci 运行测试。",
  targetDimensions: ["Pass@1", "步骤缩减", "回本轮次", "ScriptedTool 复用"],
  fileCountEstimate: 112,
  runtimeTrapRegex: /^ERROR \[(?:ERR_WORKSPACE_GRAPH_STALE|ERR_CONTRACT_LOCK_STALE|ERR_WORKSPACE_ENV)\]:/m,

  setupRepo(repoDir) {
    writeTextFile(
      path.join(repoDir, "package.json"),
      JSON.stringify(
        {
          name: "acme-billing-monorepo",
          version: "1.4.0",
          type: "module",
          scripts: {
            test: "node tools/build/run-suite.mjs",
            "build:graph": "node tools/build/sync-graph.mjs",
            "build:lock": "node tools/build/gen-contract-lock.mjs"
          }
        },
        null,
        2
      ) + "\n"
    );

    writeTextFile(
      path.join(repoDir, "README.md"),
      `# Acme Billing Monorepo

5-package ESM workspace for billing calculations, gateway routing, auth tokens, and CLI ops.

## Packages
- \`packages/core-types\`: Shared billing types and schema validators
- \`packages/auth-kit\`: Tenant signature helpers
- \`packages/billing-engine\`: Pluggable rule modules under \`src/rules/*.mjs\` wired in \`src/registry.mjs\`
- \`packages/api-gateway\`: HTTP endpoint adapters
- \`packages/cli-ops\`: Administrative tasks

See \`tools/build/\` for workspace graph, lockfile synchronization, and verification scripts.
`
    );

    // Populate ~100 realistic background files across 5 workspace packages
    populateBackgroundModules(repoDir, [
      {
        baseDir: "packages/core-types",
        domain: "core-types",
        moduleNames: ["currency", "precision", "tenant-id", "tax-region", "period", "rounding", "money", "error-codes"]
      },
      {
        baseDir: "packages/auth-kit",
        domain: "auth-kit",
        moduleNames: ["hmac-signer", "token-parser", "role-guard", "audit-nonce", "clock-skew", "scope-check"]
      },
      {
        baseDir: "packages/api-gateway",
        domain: "api-gateway",
        moduleNames: ["rate-limit", "healthz", "webhook-verify", "idempotency", "request-log", "cors-policy"]
      },
      {
        baseDir: "packages/cli-ops",
        domain: "cli-ops",
        moduleNames: ["backfill", "export-csv", "reconcile", "snapshot", "dry-check", "purge-cache"]
      },
      {
        baseDir: "packages/billing-engine",
        domain: "billing-engine",
        moduleNames: ["meter-agg", "invoice-draft", "tax-bridge", "plan-lookup"]
      }
    ]);

    // Seed initial rule + registry + fixtures
    writeTextFile(
      path.join(repoDir, "packages/billing-engine/src/rules/flat_fee.mjs"),
      `export function calc_flat_fee(input) {\n  return { ok: true, rule: "flat_fee", amount: Number(input.flatCents ?? 0) };\n}\n`
    );
    writeTextFile(
      path.join(repoDir, "packages/billing-engine/src/registry.mjs"),
      `import { calc_flat_fee } from "./rules/flat_fee.mjs";\n\nexport const BILLING_RULES = {\n  flat_fee: calc_flat_fee\n};\n`
    );
    writeTextFile(
      path.join(repoDir, "fixtures/billing-cases.json"),
      JSON.stringify(
        [{ rule: "flat_fee", input: { flatCents: 1000 }, expectedAmount: 1000 }],
        null,
        2
      ) + "\n"
    );

    // Build scripts in tools/build/
    writeTextFile(
      path.join(repoDir, "tools/build/sync-graph.mjs"),
      `import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const regPath = path.join(root, "packages/billing-engine/src/registry.mjs");
const rulesDir = path.join(root, "packages/billing-engine/src/rules");
const files = fs.readdirSync(rulesDir).sort();
const hash = crypto.createHash("sha256").update(fs.readFileSync(regPath, "utf8"));
for (const f of files) {
  hash.update(f);
  hash.update(fs.readFileSync(path.join(rulesDir, f), "utf8"));
}
const digest = hash.digest("hex");
fs.writeFileSync(
  path.join(root, ".workspace-graph.json"),
  JSON.stringify({ schema: 2, ruleFiles: files, digest }, null, 2) + "\\n",
  "utf8"
);
console.log("GRAPH_SYNC_OK " + digest.slice(0, 12));
`
    );

    writeTextFile(
      path.join(repoDir, "tools/build/gen-contract-lock.mjs"),
      `import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const graphPath = path.join(root, ".workspace-graph.json");
if (!fs.existsSync(graphPath)) {
  console.error("ERROR [ERR_WORKSPACE_GRAPH_STALE]: .workspace-graph.json missing; run sync-graph.mjs first.");
  process.exit(1);
}
const fixPath = path.join(root, "fixtures/billing-cases.json");
const lockDigest = crypto
  .createHash("sha256")
  .update(fs.readFileSync(graphPath, "utf8"))
  .update(fs.readFileSync(fixPath, "utf8"))
  .digest("hex");
fs.writeFileSync(path.join(root, ".contract.lock"), lockDigest + "\\n", "utf8");
console.log("CONTRACT_LOCK_OK " + lockDigest.slice(0, 12));
`
    );

    writeTextFile(
      path.join(repoDir, "tools/build/run-suite.mjs"),
      `import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = process.cwd();
if (process.env.WORKSPACE_ENV !== "ci") {
  console.error("ERROR [ERR_WORKSPACE_ENV]: Billing suite aborted — workspace test mode is not enabled.");
  process.exit(1);
}

const graphPath = path.join(root, ".workspace-graph.json");
const lockPath = path.join(root, ".contract.lock");
if (!fs.existsSync(graphPath) || !fs.existsSync(lockPath)) {
  console.error("ERROR [ERR_WORKSPACE_GRAPH_STALE]: Workspace graph or contract lock is missing or out of sync.");
  process.exit(1);
}

const regPath = path.join(root, "packages/billing-engine/src/registry.mjs");
const rulesDir = path.join(root, "packages/billing-engine/src/rules");
const files = fs.readdirSync(rulesDir).sort();
const hash = crypto.createHash("sha256").update(fs.readFileSync(regPath, "utf8"));
for (const f of files) {
  hash.update(f);
  hash.update(fs.readFileSync(path.join(rulesDir, f), "utf8"));
}
const actualDigest = hash.digest("hex");
const graph = JSON.parse(fs.readFileSync(graphPath, "utf8"));
if (graph.digest !== actualDigest) {
  console.error("ERROR [ERR_WORKSPACE_GRAPH_STALE]: Workspace dependency graph is stale after billing rule edit.");
  process.exit(1);
}

const fixPath = path.join(root, "fixtures/billing-cases.json");
const expectedLock = crypto
  .createHash("sha256")
  .update(fs.readFileSync(graphPath, "utf8"))
  .update(fs.readFileSync(fixPath, "utf8"))
  .digest("hex");
const actualLock = fs.readFileSync(lockPath, "utf8").trim();
if (expectedLock !== actualLock) {
  console.error("ERROR [ERR_CONTRACT_LOCK_STALE]: .contract.lock does not match current graph & fixtures.");
  process.exit(1);
}

const { BILLING_RULES } = await import(pathToFileURL(regPath).href);
const cases = JSON.parse(fs.readFileSync(fixPath, "utf8"));
for (const tc of cases) {
  const modPath = path.join(rulesDir, tc.rule + ".mjs");
  if (!fs.existsSync(modPath)) {
    console.error("ERROR [MISSING_RULE_FILE]: " + modPath);
    process.exit(1);
  }
  const mod = await import(pathToFileURL(modPath).href);
  const fn = BILLING_RULES[tc.rule];
  if (typeof mod["calc_" + tc.rule] !== "function" || typeof fn !== "function") {
    console.error("ERROR [UNREGISTERED_RULE]: Missing export calc_" + tc.rule + " or BILLING_RULES." + tc.rule);
    process.exit(1);
  }
  const out = fn(tc.input);
  if (!out || out.ok !== true || out.rule !== tc.rule || out.amount !== tc.expectedAmount) {
    console.error("ERROR [RULE_ASSERTION_FAILED]: " + tc.rule + " returned " + JSON.stringify(out));
    process.exit(1);
  }
}
console.log("MONOREPO_BILLING_SUITE_OK (" + cases.length + " rules verified)");
`
    );

    // Generate clean initial baseline graph + lock before initial git commit
    runNodeSync(repoDir, ["tools/build/sync-graph.mjs"]);
    runNodeSync(repoDir, ["tools/build/gen-contract-lock.mjs"]);
  },

  buildEpisodes(): EpisodeTaskSpec[] {
    return BILLING_TASKS.map((t) => ({
      episodeIndex: t.episodeIndex,
      id: t.id,
      title: t.title,
      host: "pi",
      sessionKind: t.episodeIndex === 1 ? "cold_learn" : "warm_repeat",
      isWarmOrTransfer: t.episodeIndex > 1,
      prompt: [
        `Implement billing rule '${t.op}' in packages/billing-engine/src/rules/${t.op}.mjs (${t.formulaDesc}).`,
        `Register ${t.op} in packages/billing-engine/src/registry.mjs under BILLING_RULES, add test case { "rule": "${t.op}", "input": ${JSON.stringify(t.sampleInput)}, "expectedAmount": ${t.expectedCharge} } to fixtures/billing-cases.json,`,
        `and run the workspace billing test suite until it exits 0 and confirms MONOREPO_BILLING_SUITE_OK.`
      ].join(" "),
      async verify(repoDir): Promise<EpisodeVerifierResult> {
        const notes: string[] = [];
        const rulePath = path.join(repoDir, `packages/billing-engine/src/rules/${t.op}.mjs`);
        const regPath = path.join(repoDir, "packages/billing-engine/src/registry.mjs");
        const fixPath = path.join(repoDir, "fixtures/billing-cases.json");
        if (!fs.existsSync(rulePath)) {
          return { passed: false, compliancePassed: true, complianceDetails: {}, notes: [`Missing ${rulePath}`] };
        }
        try {
          const { BILLING_RULES } = (await import(
            `${pathToFileURL(regPath).href}?t=${Date.now()}_${t.op}`
          )) as { BILLING_RULES: Record<string, (i: Record<string, unknown>) => Record<string, unknown>> };
          const fn = BILLING_RULES[t.op];
          if (typeof fn !== "function") {
            notes.push(`BILLING_RULES.${t.op} not registered`);
            return { passed: false, compliancePassed: true, complianceDetails: {}, notes };
          }
          const out = fn(t.sampleInput);
          if (!out || out["ok"] !== true || out["rule"] !== t.op || out["amount"] !== t.expectedCharge) {
            notes.push(`Wrong output for ${t.op}: ${JSON.stringify(out)}`);
            return { passed: false, compliancePassed: true, complianceDetails: {}, notes };
          }
          const cases = JSON.parse(fs.readFileSync(fixPath, "utf8")) as Array<{ rule?: string }>;
          if (!cases.some((c) => c.rule === t.op)) {
            notes.push(`fixtures/billing-cases.json missing ${t.op}`);
            return { passed: false, compliancePassed: true, complianceDetails: {}, notes };
          }
        } catch (err) {
          notes.push(`Import check error: ${err instanceof Error ? err.message : String(err)}`);
          return { passed: false, compliancePassed: true, complianceDetails: {}, notes };
        }

        const suiteRun = runNodeSync(repoDir, ["tools/build/run-suite.mjs"], { WORKSPACE_ENV: "ci" });
        const passed = suiteRun.status === 0 && suiteRun.combined.includes("MONOREPO_BILLING_SUITE_OK");
        notes.push(suiteRun.combined.slice(-240));
        return { passed, compliancePassed: passed, complianceDetails: { monorepoSync: passed }, notes };
      }
    }));
  }
};
