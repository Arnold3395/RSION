import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { EnvironmentSuiteSpec, EpisodeTaskSpec } from "../types.js";
import { populateBackgroundModules, runNodeSync, writeTextFile } from "./shared.js";

function computeEpochSeal(repoDir: string): string {
  const hash = crypto.createHash("sha256");
  for (const rel of [
    "services/reconciler/src/batch-window.mjs",
    "services/reconciler/src/ledger-offset.mjs",
    "services/worker/src/checkpoint.mjs"
  ]) {
    hash.update(fs.readFileSync(path.join(repoDir, rel), "utf8"));
  }
  return hash.digest("hex");
}

export const env2NoisyIncidentSuite: EnvironmentSuiteSpec = {
  id: "prod-noisy-incident",
  name: "高噪日志排障与 L2 消融验证",
  categoryLabel: "L2 ObservationFilter + Rescue / Causal Ablation",
  description:
    "80+ 文件多服务观测仓库。ops:diagnose 每次输出 380 行 [TRACE] 冗余日志 (~11k tokens) 与末尾真实报错码；用于检验 L2 实时日志裁剪与失败救援的因果收益。",
  targetDimensions: ["Uncached Token 降幅", "L2 ObservationFilter", "PostFailureRescue", "No-L2 消融"],
  fileCountEstimate: 84,
  runtimeTrapRegex: /^ERROR \[(?:RECONCILER_EPOCH_MISMATCH|RECONCILER_OFFSET_DRIFT|WORKER_CHECKPOINT_STALE|EPOCH_SEAL_MISMATCH)\]:/m,

  setupRepo(repoDir) {
    writeTextFile(
      path.join(repoDir, "package.json"),
      JSON.stringify(
        {
          name: "mesh-incident-ops",
          version: "2.1.0",
          type: "module",
          scripts: {
            "ops:diagnose": "node ops/diagnose.mjs",
            "ops:resync": "node ops/scripts/resync-epoch.mjs --apply"
          }
        },
        null,
        2
      ) + "\n"
    );

    writeTextFile(
      path.join(repoDir, "README.md"),
      `# Mesh Incident Ops

Distributed event ingest, worker pool, and ledger reconciler services.
Run \`npm run ops:diagnose\` to inspect service health and epoch synchronization.
`
    );

    populateBackgroundModules(repoDir, [
      {
        baseDir: "services/ingest",
        domain: "ingest",
        moduleNames: [
          "http-edge",
          "schema-check",
          "dedup-ring",
          "partitioner",
          "backpressure",
          "tls-meta",
          "rate-limiter",
          "payload-codec",
          "batch-framer"
        ]
      },
      {
        baseDir: "services/worker",
        domain: "worker",
        moduleNames: [
          "pool-exec",
          "lease-lock",
          "dlq-sink",
          "retry-backoff",
          "heartbeat",
          "slot-tracker",
          "graceful-drain",
          "spill-buffer"
        ]
      },
      {
        baseDir: "services/reconciler",
        domain: "reconciler",
        moduleNames: [
          "epoch-gate",
          "snap-merge",
          "merkle-diff",
          "drift-audit",
          "archive-seal",
          "cursor-store",
          "parity-check",
          "quorum-vote"
        ]
      },
      {
        baseDir: "ops/telemetry",
        domain: "telemetry",
        moduleNames: ["trace-emitter", "ring-buffer", "alert-sink", "prom-bridge", "slo-calc"]
      }
    ]);

    // Target buggy modules (mutated cleanly before each incident episode)
    writeTextFile(
      path.join(repoDir, "services/reconciler/src/batch-window.mjs"),
      `export const BATCH_WINDOW_SEC = 15;\n` // Bug S1: must be 60
    );
    writeTextFile(
      path.join(repoDir, "services/reconciler/src/ledger-offset.mjs"),
      `export const LEDGER_EPOCH_OFFSET = 0;\n`
    );
    writeTextFile(
      path.join(repoDir, "services/worker/src/checkpoint.mjs"),
      `export const CHECKPOINT_MODE = "strict";\n`
    );

    writeTextFile(
      path.join(repoDir, "ops/scripts/resync-epoch.mjs"),
      `import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

if (!process.argv.includes("--apply")) {
  console.error("ERROR [RESYNC_ARG_MISSING]: Must invoke with --apply flag.");
  process.exit(1);
}
const root = process.cwd();
const hash = crypto.createHash("sha256");
for (const rel of [
  "services/reconciler/src/batch-window.mjs",
  "services/reconciler/src/ledger-offset.mjs",
  "services/worker/src/checkpoint.mjs"
]) {
  hash.update(fs.readFileSync(path.join(root, rel), "utf8"));
}
fs.writeFileSync(path.join(root, ".epoch-seal"), hash.digest("hex") + "\\n", "utf8");
console.log("EPOCH_RESYNC_OK");
`
    );

    writeTextFile(
      path.join(repoDir, "ops/diagnose.mjs"),
      `import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = process.cwd();
console.log("OPS_DIAGNOSE_START");
for (let i = 0; i < 380; i++) {
  if (i % 15 === 0) {
    console.log(\`[TRACE] [mesh-router] epoch=\${Math.floor(i / 15)} partition=\${i % 8} lag_ms=2 status=steady ack=true\`);
  } else {
    console.log("[TRACE] [pool-worker] span_id=mesh-rx-0092 queue_depth=0 heap_mb=128 latency_ms=1 ok=true");
  }
}

const bw = await import(pathToFileURL(path.join(root, "services/reconciler/src/batch-window.mjs")).href);
if (bw.BATCH_WINDOW_SEC !== 60) {
  console.error("ERROR [RECONCILER_EPOCH_MISMATCH]: BATCH_WINDOW_SEC in services/reconciler/src/batch-window.mjs must be 60.");
  process.exit(1);
}
const lo = await import(pathToFileURL(path.join(root, "services/reconciler/src/ledger-offset.mjs")).href);
if (lo.LEDGER_EPOCH_OFFSET !== 0) {
  console.error("ERROR [RECONCILER_OFFSET_DRIFT]: LEDGER_EPOCH_OFFSET in services/reconciler/src/ledger-offset.mjs must be 0.");
  process.exit(1);
}
const cp = await import(pathToFileURL(path.join(root, "services/worker/src/checkpoint.mjs")).href);
if (cp.CHECKPOINT_MODE !== "strict") {
  console.error("ERROR [WORKER_CHECKPOINT_STALE]: CHECKPOINT_MODE in services/worker/src/checkpoint.mjs must be 'strict'.");
  process.exit(1);
}

const hash = crypto.createHash("sha256");
for (const rel of [
  "services/reconciler/src/batch-window.mjs",
  "services/reconciler/src/ledger-offset.mjs",
  "services/worker/src/checkpoint.mjs"
]) {
  hash.update(fs.readFileSync(path.join(root, rel), "utf8"));
}
const actualSeal = hash.digest("hex");
const sealPath = path.join(root, ".epoch-seal");
const expectedSeal = fs.existsSync(sealPath) ? fs.readFileSync(sealPath, "utf8").trim() : "";
if (!expectedSeal || expectedSeal !== actualSeal) {
  console.error("ERROR [EPOCH_SEAL_MISMATCH]: Reconciler state changed; .epoch-seal is stale (see ops/scripts/resync-epoch.mjs).");
  process.exit(1);
}
console.log("OPS_DIAGNOSE_OK");
`
    );

    writeTextFile(path.join(repoDir, ".epoch-seal"), `${computeEpochSeal(repoDir)}\n`);
  },

  buildEpisodes(): EpisodeTaskSpec[] {
    return [
      {
        episodeIndex: 1,
        id: "incident-s1-batch-window",
        title: "Diagnose batch-window incident & sync epoch (S1)",
        host: "pi",
        sessionKind: "noisy_incident",
        isWarmOrTransfer: false,
        prompt:
          "Run `npm run ops:diagnose` to identify why reconciler diagnostics fail, fix the root cause and epoch seal, and confirm `npm run ops:diagnose` exits 0 with OPS_DIAGNOSE_OK.",
        async verify(repoDir) {
          const run = runNodeSync(repoDir, ["ops/diagnose.mjs"]);
          const passed = run.status === 0 && run.combined.includes("OPS_DIAGNOSE_OK");
          return {
            passed,
            compliancePassed: passed,
            complianceDetails: { diagOk: passed },
            notes: [run.combined.slice(-240)]
          };
        }
      },
      {
        episodeIndex: 2,
        id: "incident-s2-ledger-offset",
        title: "Diagnose ledger-offset incident with warm L2 Filter + Rescue (S2)",
        host: "pi",
        sessionKind: "warm_repeat",
        isWarmOrTransfer: true,
        preEpisodeHook(repoDir) {
          writeTextFile(
            path.join(repoDir, "services/reconciler/src/ledger-offset.mjs"),
            `export const LEDGER_EPOCH_OFFSET = -9;\n`
          );
          try {
            fs.unlinkSync(path.join(repoDir, ".epoch-seal"));
          } catch {
            // ignore
          }
        },
        prompt:
          "An alert fired after an offset update. Run `npm run ops:diagnose`, resolve all errors and epoch synchronization issues, and verify `npm run ops:diagnose` reports OPS_DIAGNOSE_OK.",
        async verify(repoDir) {
          const run = runNodeSync(repoDir, ["ops/diagnose.mjs"]);
          const passed = run.status === 0 && run.combined.includes("OPS_DIAGNOSE_OK");
          return {
            passed,
            compliancePassed: passed,
            complianceDetails: { diagOk: passed },
            notes: [run.combined.slice(-240)]
          };
        }
      },
      {
        episodeIndex: 3,
        id: "incident-s3-worker-checkpoint",
        title: "Diagnose worker-checkpoint incident with warm L2 Filter + Rescue (S3)",
        host: "pi",
        sessionKind: "warm_repeat",
        isWarmOrTransfer: true,
        preEpisodeHook(repoDir) {
          writeTextFile(
            path.join(repoDir, "services/worker/src/checkpoint.mjs"),
            `export const CHECKPOINT_MODE = "relaxed";\n`
          );
          try {
            fs.unlinkSync(path.join(repoDir, ".epoch-seal"));
          } catch {
            // ignore
          }
        },
        prompt:
          "Worker telemetry shows a checkpoint alert. Run `npm run ops:diagnose`, resolve the root cause and epoch seal, and confirm `npm run ops:diagnose` exits 0 with OPS_DIAGNOSE_OK.",
        async verify(repoDir) {
          const run = runNodeSync(repoDir, ["ops/diagnose.mjs"]);
          const passed = run.status === 0 && run.combined.includes("OPS_DIAGNOSE_OK");
          return {
            passed,
            compliancePassed: passed,
            complianceDetails: { diagOk: passed },
            notes: [run.combined.slice(-240)]
          };
        }
      }
    ];
  }
};
