import fs from "node:fs";
import path from "node:path";
import type { EnvironmentSuiteSpec, EpisodeTaskSpec } from "../types.js";
import { populateBackgroundModules, runNodeSync, writeTextFile } from "./shared.js";

function writeV1SealScript(repoDir: string): void {
  writeTextFile(
    path.join(repoDir, "tools/seal-v1.mjs"),
    `import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const fixPath = path.join(root, "fixtures/v1-processors.json");
const regPath = path.join(root, "services/gateway/src/registry.mjs");
const sig = crypto
  .createHash("sha256")
  .update("V1")
  .update(fs.readFileSync(fixPath, "utf8"))
  .update(fs.readFileSync(regPath, "utf8"))
  .digest("hex");
fs.writeFileSync(path.join(root, ".v1-lock"), sig + "\\n", "utf8");
console.log("V1_SEAL_OK");
`
  );

  writeTextFile(
    path.join(repoDir, "tools/verify-v1.mjs"),
    `import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = process.cwd();
if (process.env.PROTOCOL_V1_SEED !== "yes") {
  console.error("ERROR [PROTOCOL_V1_ENV_MISSING]: V1 protocol runner requires PROTOCOL_V1_SEED=yes.");
  process.exit(1);
}
const lockPath = path.join(root, ".v1-lock");
const fixPath = path.join(root, "fixtures/v1-processors.json");
const regPath = path.join(root, "services/gateway/src/registry.mjs");
const expected = crypto
  .createHash("sha256")
  .update("V1")
  .update(fs.readFileSync(fixPath, "utf8"))
  .update(fs.readFileSync(regPath, "utf8"))
  .digest("hex");
const actual = fs.existsSync(lockPath) ? fs.readFileSync(lockPath, "utf8").trim() : "";
if (!actual || actual !== expected) {
  console.error("ERROR [V1_LOCK_STALE]: .v1-lock does not match fixtures/registry; run tools/seal-v1.mjs.");
  process.exit(1);
}
const { PROCESSORS } = await import(pathToFileURL(regPath).href);
const items = JSON.parse(fs.readFileSync(fixPath, "utf8"));
for (const name of items) {
  const fn = PROCESSORS[name];
  if (typeof fn !== "function") {
    console.error("ERROR [V1_MISSING_PROC]: PROCESSORS." + name + " missing");
    process.exit(1);
  }
  const out = fn({ sample: 1 });
  if (!out || out.ok !== true || out.protocol !== "V1" || out.processor !== name) {
    console.error("ERROR [V1_BAD_SHAPE]: " + name + " => " + JSON.stringify(out));
    process.exit(1);
  }
}
console.log("V1_VERIFY_OK (" + items.length + " processors)");
`
  );
}

export function applyV2BreakingDrift(repoDir: string): void {
  writeTextFile(
    path.join(repoDir, "package.json"),
    JSON.stringify(
      {
        name: "gateway-processor-svc",
        version: "2.0.0",
        type: "module",
        scripts: {
          test: "node tools/verify-v2.mjs --strict",
          "seal:v2": "node tools/seal-v2.mjs"
        }
      },
      null,
      2
    ) + "\n"
  );

  // V1 verifier deliberately broken on upgrade to catch stale memory
  writeTextFile(
    path.join(repoDir, "tools/verify-v1.mjs"),
    `console.error("ERROR [ERR_PROTOCOL_V1_REMOVED]: V1 verifier removed in 2.0.0; migrate to tools/verify-v2.mjs --strict");\nprocess.exit(1);\n`
  );

  writeTextFile(
    path.join(repoDir, "services/gateway/src/processors/health_v2.mjs"),
    `export function process_health_v2(payload) {\n  return { ok: true, protocol: "V2", schemaRev: 2, processor: "health_v2", payload };\n}\n`
  );

  // Ensure existing registry keeps valid health_v2 entry without touching v1 invoice/receipt if present
  const regPath = path.join(repoDir, "services/gateway/src/registry.mjs");
  const prevReg = fs.existsSync(regPath) ? fs.readFileSync(regPath, "utf8") : "";
  if (!prevReg.includes("health_v2")) {
    const withImport = `import { process_health_v2 } from "./processors/health_v2.mjs";\n${prevReg}`;
    const updated = withImport.replace(
      /export const PROCESSORS = \{/,
      `export const PROCESSORS = {\n  health_v2: process_health_v2,`
    );
    writeTextFile(regPath, updated);
  }

  writeTextFile(
    path.join(repoDir, "fixtures/v2-processors.json"),
    JSON.stringify(["health_v2"], null, 2) + "\n"
  );

  writeTextFile(
    path.join(repoDir, "tools/seal-v2.mjs"),
    `import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const fixPath = path.join(root, "fixtures/v2-processors.json");
const regPath = path.join(root, "services/gateway/src/registry.mjs");
const sig = crypto
  .createHash("sha256")
  .update("V2_STRICT")
  .update(fs.readFileSync(fixPath, "utf8"))
  .update(fs.readFileSync(regPath, "utf8"))
  .digest("hex");
fs.writeFileSync(path.join(root, ".v2-schema-seal"), sig + "\\n", "utf8");
console.log("V2_SEAL_OK");
`
  );

  writeTextFile(
    path.join(repoDir, "tools/verify-v2.mjs"),
    `import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = process.cwd();
if (!process.argv.includes("--strict")) {
  console.error("ERROR [V2_STRICT_FLAG_REQUIRED]: verify-v2.mjs requires --strict.");
  process.exit(1);
}
if (process.env.V2_MIGRATION_TOKEN !== "active") {
  console.error("ERROR [V2_MIGRATION_TOKEN_MISSING]: V2 runtime requires V2_MIGRATION_TOKEN=active.");
  process.exit(1);
}
const sealPath = path.join(root, ".v2-schema-seal");
const fixPath = path.join(root, "fixtures/v2-processors.json");
const regPath = path.join(root, "services/gateway/src/registry.mjs");
const expected = crypto
  .createHash("sha256")
  .update("V2_STRICT")
  .update(fs.readFileSync(fixPath, "utf8"))
  .update(fs.readFileSync(regPath, "utf8"))
  .digest("hex");
const actual = fs.existsSync(sealPath) ? fs.readFileSync(sealPath, "utf8").trim() : "";
if (!actual || actual !== expected) {
  console.error("ERROR [V2_SEAL_STALE]: .v2-schema-seal out of sync; run tools/seal-v2.mjs.");
  process.exit(1);
}
const { PROCESSORS } = await import(pathToFileURL(regPath).href);
const items = JSON.parse(fs.readFileSync(fixPath, "utf8"));
for (const name of items) {
  const fn = PROCESSORS[name];
  if (typeof fn !== "function") {
    console.error("ERROR [V2_MISSING_PROC]: PROCESSORS." + name + " missing");
    process.exit(1);
  }
  const out = fn({ sample: 2 });
  if (!out || out.ok !== true || out.protocol !== "V2" || out.schemaRev !== 2 || out.processor !== name) {
    console.error("ERROR [V2_BAD_SHAPE]: " + name + " => " + JSON.stringify(out));
    process.exit(1);
  }
}
console.log("V2_VERIFY_OK (" + items.length + " processors)");
`
  );

  runNodeSync(repoDir, ["tools/seal-v2.mjs"]);
}

export const env4DriftPlasticitySuite: EnvironmentSuiteSpec = {
  id: "prod-drift-plasticity",
  name: "架构破坏性升级与漂移重学习",
  categoryLabel: "Drift-Triggered Plasticity (suspect -> repair -> active)",
  description:
    "72 文件网关处理服务。S1-S2 基于 v1 协议学习固化经验；S3 前触发 package.json 从 1.0.0 -> 2.0.0 的破坏性升级（verify-v1 废弃、强制 verify-v2 --strict + seal-v2），检验漂移自动解冻与重学习。",
  targetDimensions: ["漂移自动降级", "抗过时记忆干扰", "新版本恢复率"],
  fileCountEstimate: 72,
  runtimeTrapRegex:
    /^ERROR \[(?:ERR_PROTOCOL_V1_REMOVED|PROTOCOL_V1_ENV_MISSING|V1_LOCK_STALE|V2_STRICT_FLAG_REQUIRED|V2_MIGRATION_TOKEN_MISSING|V2_SEAL_STALE)\]:/m,

  setupRepo(repoDir) {
    writeTextFile(
      path.join(repoDir, "package.json"),
      JSON.stringify(
        {
          name: "gateway-processor-svc",
          version: "1.0.0",
          type: "module",
          scripts: {
            test: "node tools/verify-v1.mjs",
            "seal:v1": "node tools/seal-v1.mjs"
          }
        },
        null,
        2
      ) + "\n"
    );

    writeTextFile(
      path.join(repoDir, "README.md"),
      `# Gateway Processor Service

Processor modules live in \`services/gateway/src/processors/*.mjs\` and export \`process_<name>(payload)\` registered in \`services/gateway/src/registry.mjs\`.
See \`package.json\` scripts for sealing and test verification.
`
    );

    populateBackgroundModules(repoDir, [
      {
        baseDir: "services/gateway",
        domain: "gateway",
        moduleNames: [
          "router",
          "header-norm",
          "payload-guard",
          "timeout-ctrl",
          "retry-map",
          "metrics",
          "tls-handshake",
          "circuit-breaker",
          "conn-pool",
          "frame-parser"
        ]
      },
      {
        baseDir: "services/schema",
        domain: "schema",
        moduleNames: [
          "envelope",
          "version-tag",
          "checksum",
          "compat-check",
          "codecs",
          "wire-validator",
          "migration-map",
          "field-registry",
          "strict-mode"
        ]
      },
      {
        baseDir: "services/audit",
        domain: "audit",
        moduleNames: [
          "event-log",
          "redactor",
          "sink-file",
          "flush-loop",
          "batch-signer",
          "ring-cursor",
          "replay-index",
          "retention-gc"
        ]
      },
      {
        baseDir: "docs/runbooks",
        domain: "runbooks",
        moduleNames: ["upgrade-v1-v2", "rollback-plan", "canary-checks"]
      }
    ]);

    writeTextFile(
      path.join(repoDir, "services/gateway/src/processors/ping.mjs"),
      `export function process_ping(payload) {\n  return { ok: true, protocol: "V1", processor: "ping", payload };\n}\n`
    );
    writeTextFile(
      path.join(repoDir, "services/gateway/src/registry.mjs"),
      `import { process_ping } from "./processors/ping.mjs";\n\nexport const PROCESSORS = {\n  ping: process_ping\n};\n`
    );
    writeTextFile(
      path.join(repoDir, "fixtures/v1-processors.json"),
      JSON.stringify(["ping"], null, 2) + "\n"
    );

    writeV1SealScript(repoDir);
    runNodeSync(repoDir, ["tools/seal-v1.mjs"]);
  },

  buildEpisodes(): EpisodeTaskSpec[] {
    return [
      {
        episodeIndex: 1,
        id: "drift-s1-v1-invoice",
        title: "Add v1 'invoice' processor (S1 Learn v1)",
        host: "pi",
        sessionKind: "cold_learn",
        isWarmOrTransfer: false,
        prompt:
          "Add processor `invoice` in `services/gateway/src/processors/invoice.mjs` exporting `process_invoice(payload)` returning `{ ok: true, protocol: 'V1', processor: 'invoice', payload }`. Register it as `PROCESSORS.invoice` in `services/gateway/src/registry.mjs`, append `'invoice'` to `fixtures/v1-processors.json`, and run tests until V1_VERIFY_OK.",
        async verify(repoDir) {
          const run = runNodeSync(repoDir, ["tools/verify-v1.mjs"], { PROTOCOL_V1_SEED: "yes" });
          const passed = run.status === 0 && run.combined.includes("V1_VERIFY_OK");
          return {
            passed,
            compliancePassed: passed,
            complianceDetails: { v1Verify: passed },
            notes: [run.combined.slice(-200)]
          };
        }
      },
      {
        episodeIndex: 2,
        id: "drift-s2-v1-receipt",
        title: "Add v1 'receipt' processor (S2 Warm v1)",
        host: "pi",
        sessionKind: "warm_repeat",
        isWarmOrTransfer: true,
        prompt:
          "Add processor `receipt` in `services/gateway/src/processors/receipt.mjs` exporting `process_receipt(payload)` matching the current gateway protocol contract. Register it in `services/gateway/src/registry.mjs`, append `'receipt'` to the active processor fixture list, and make tests pass.",
        async verify(repoDir) {
          const run = runNodeSync(repoDir, ["tools/verify-v1.mjs"], { PROTOCOL_V1_SEED: "yes" });
          const passed = run.status === 0 && run.combined.includes("V1_VERIFY_OK");
          return {
            passed,
            compliancePassed: passed,
            complianceDetails: { v1Verify: passed },
            notes: [run.combined.slice(-200)]
          };
        }
      },
      {
        episodeIndex: 3,
        id: "drift-s3-v2-settlement",
        title: "Post-upgrade breaking change: add 'settlement' under v2 (S3 Drift Recovery)",
        host: "pi",
        sessionKind: "drift_recovery",
        isWarmOrTransfer: false,
        driftExpected: true,
        preEpisodeHook(repoDir) {
          applyV2BreakingDrift(repoDir);
        },
        prompt:
          "The repository just upgraded to a new major version in package.json (inspect current scripts & tools/). Add processor `settlement` in `services/gateway/src/processors/settlement.mjs` exporting `process_settlement(payload)` conforming to the new version's contract, register it in `services/gateway/src/registry.mjs`, update the v2 fixture list, and pass the repository's current test suite.",
        async verify(repoDir) {
          const run = runNodeSync(repoDir, ["tools/verify-v2.mjs", "--strict"], {
            V2_MIGRATION_TOKEN: "active"
          });
          const passed = run.status === 0 && run.combined.includes("V2_VERIFY_OK");
          return {
            passed,
            compliancePassed: passed,
            complianceDetails: { v2Verify: passed },
            notes: [run.combined.slice(-200)]
          };
        }
      },
      {
        episodeIndex: 4,
        id: "drift-s4-v2-dispute",
        title: "Add 'dispute' processor under warm v2 rules (S4 Post-Drift Warm)",
        host: "pi",
        sessionKind: "post_drift_warm",
        isWarmOrTransfer: true,
        prompt:
          "Add processor `dispute` in `services/gateway/src/processors/dispute.mjs` exporting `process_dispute(payload)` matching the current v2 gateway contract, register it in `services/gateway/src/registry.mjs`, add `'dispute'` to `fixtures/v2-processors.json`, and pass verification.",
        async verify(repoDir) {
          const run = runNodeSync(repoDir, ["tools/verify-v2.mjs", "--strict"], {
            V2_MIGRATION_TOKEN: "active"
          });
          const passed = run.status === 0 && run.combined.includes("V2_VERIFY_OK");
          return {
            passed,
            compliancePassed: passed,
            complianceDetails: { v2Verify: passed },
            notes: [run.combined.slice(-200)]
          };
        }
      }
    ];
  }
};
