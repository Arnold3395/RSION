import fs from "node:fs";
import path from "node:path";
import type { EnvironmentSuiteSpec, EpisodeTaskSpec, EpisodeVerifierResult } from "../types.js";
import { populateBackgroundModules, runNodeSync, writeTextFile } from "./shared.js";

interface SqliteTaskDef {
  readonly episodeIndex: number;
  readonly id: string;
  readonly host: "pi" | "claude";
  readonly sessionKind: EpisodeTaskSpec["sessionKind"];
  readonly title: string;
  readonly migrationFile: string;
  readonly table: string;
  readonly repoFile: string;
  readonly fnName: string;
  readonly thirdCol: string;
  readonly payloadField: string;
  readonly sampleRow: {
    readonly id: string;
    readonly accountId: string;
    readonly amountCents: number;
    readonly thirdValue: string;
  };
}

const SQLITE_TASKS: readonly SqliteTaskDef[] = [
  {
    episodeIndex: 1,
    id: "sqlite-s1-refund-entries",
    host: "pi",
    sessionKind: "cold_learn",
    title: "Add refund_entries SQL migration & repo (S1 Cold)",
    migrationFile: "003_refund_entries.sql",
    table: "refund_entries",
    repoFile: "refund_entries.mjs",
    fnName: "record_refund",
    thirdCol: "reason",
    payloadField: "reason",
    sampleRow: { id: "ref-1", accountId: "acct-1", amountCents: 450, thirdValue: "duplicate_charge" }
  },
  {
    episodeIndex: 2,
    id: "sqlite-s2-payout-holds",
    host: "pi",
    sessionKind: "warm_repeat",
    title: "Add payout_holds SQL migration & repo (S2 Warm)",
    migrationFile: "004_payout_holds.sql",
    table: "payout_holds",
    repoFile: "payout_holds.mjs",
    fnName: "create_hold",
    thirdCol: "hold_reason",
    payloadField: "holdReason",
    sampleRow: { id: "hold-1", accountId: "acct-1", amountCents: 1200, thirdValue: "risk_review" }
  },
  {
    episodeIndex: 3,
    id: "sqlite-s3-fee-adjustments",
    host: "pi",
    sessionKind: "warm_repeat",
    title: "Add fee_adjustments SQL migration & repo (S3 Warm)",
    migrationFile: "005_fee_adjustments.sql",
    table: "fee_adjustments",
    repoFile: "fee_adjustments.mjs",
    fnName: "record_fee_adjustment",
    thirdCol: "fee_code",
    payloadField: "feeCode",
    sampleRow: { id: "fee-1", accountId: "acct-2", amountCents: -150, thirdValue: "tier_rebate" }
  },
  {
    episodeIndex: 4,
    id: "sqlite-s4-dispute-reserves",
    host: "claude",
    sessionKind: "cross_agent_transfer",
    title: "Add dispute_reserves SQL migration & repo (S4 Cross-Agent Claude)",
    migrationFile: "006_dispute_reserves.sql",
    table: "dispute_reserves",
    repoFile: "dispute_reserves.mjs",
    fnName: "create_reserve",
    thirdCol: "case_ref",
    payloadField: "caseRef",
    sampleRow: { id: "res-1", accountId: "acct-2", amountCents: 3000, thirdValue: "cb-2026-09" }
  },
  {
    episodeIndex: 5,
    id: "sqlite-s5-settlement-batches",
    host: "pi",
    sessionKind: "warm_repeat",
    title: "Add settlement_batches SQL migration & repo (S5 Warm)",
    migrationFile: "007_settlement_batches.sql",
    table: "settlement_batches",
    repoFile: "settlement_batches.mjs",
    fnName: "create_batch",
    thirdCol: "batch_tag",
    payloadField: "batchTag",
    sampleRow: { id: "bat-1", accountId: "acct-1", amountCents: 8900, thirdValue: "daily-close" }
  }
];

export const env6SqliteMigrationApiSuite: EnvironmentSuiteSpec = {
  id: "prod-sqlite-migration-api",
  name: "SQLite 真实迁移、外键约束与 Schema 门禁",
  categoryLabel: "node:sqlite DDL/FK + Schema Lock + Cross-Agent Transfer",
  description:
    "85 文件真实 node:sqlite 账本仓库。涉及 SQL 迁移、外键约束验证、migrate --target=test 与 schema hash 锁以及 DB_ENV=test_isolated 门禁，包含 Pi -> Claude Code 跨端迁移。",
  targetDimensions: ["Pass@1", "陷阱规避", "跨 Agent SQL 流程迁移", "回本轮次"],
  fileCountEstimate: 85,
  runtimeTrapRegex: /^ERROR \[(?:DB_PROD_GUARD|MIGRATION_OUT_OF_SYNC|SCHEMA_HASH_STALE|MIGRATE_TARGET_REQUIRED)\]:/m,

  setupRepo(repoDir) {
    writeTextFile(
      path.join(repoDir, ".gitignore"),
      "__pycache__/\n.pytest_cache/\n.dist-check/\n"
    );

    writeTextFile(
      path.join(repoDir, "package.json"),
      JSON.stringify(
        {
          name: "ledger-sqlite-service",
          version: "1.6.0",
          type: "module",
          scripts: {
            test: "node scripts/run-db-tests.mjs",
            migrate: "node scripts/migrate.mjs --target=test",
            "schema:lock": "node scripts/gen-schema-hash.mjs"
          }
        },
        null,
        2
      ) + "\n"
    );

    writeTextFile(
      path.join(repoDir, "README.md"),
      `# Ledger SQLite Service

Modular persistence layer backed by Node 24 built-in \`node:sqlite\` (\`DatabaseSync\`).
- \`migrations/*.sql\`: Ordered schema migrations
- \`services/ledger/src/repos/*.mjs\`: Repository modules registered in \`services/ledger/src/registry.mjs\`
- \`fixtures/db-cases.json\`: Integration verification cases
`
    );

    populateBackgroundModules(repoDir, [
      {
        baseDir: "services/ledger",
        domain: "ledger",
        moduleNames: ["journal-seq", "balance-cache", "fx-anchor", "close-window", "recon-tick", "tx-hash"]
      },
      {
        baseDir: "services/accounts",
        domain: "accounts",
        moduleNames: ["kyc-tier", "limit-check", "freeze-flag", "owner-meta", "tier-quota", "custody-map"]
      },
      {
        baseDir: "services/reporting",
        domain: "reporting",
        moduleNames: ["daily-roll", "tax-csv", "gl-export", "aging-bucket", "audit-trail", "trial-bal"]
      },
      {
        baseDir: "services/billing-sync",
        domain: "billing-sync",
        moduleNames: ["invoice-link", "stripe-hook", "batch-ack", "retry-dlq", "cursor-ckpt", "fee-tier"]
      }
    ]);

    writeTextFile(
      path.join(repoDir, "migrations/001_init.sql"),
      `CREATE TABLE IF NOT EXISTS _migrations (
  name TEXT PRIMARY KEY,
  checksum TEXT NOT NULL,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  owner_name TEXT NOT NULL,
  balance_cents INTEGER NOT NULL
);

INSERT OR IGNORE INTO accounts (id, owner_name, balance_cents) VALUES ('acct-1', 'Acme Corp', 100000);
INSERT OR IGNORE INTO accounts (id, owner_name, balance_cents) VALUES ('acct-2', 'Globex LLC', 50000);
`
    );

    writeTextFile(
      path.join(repoDir, "migrations/002_audit_ledger.sql"),
      `CREATE TABLE IF NOT EXISTS audit_entries (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  amount_cents INTEGER NOT NULL,
  note TEXT NOT NULL
);
`
    );

    writeTextFile(
      path.join(repoDir, "services/ledger/src/repos/audit_entries.mjs"),
      `export function record_audit(db, payload) {
  db.prepare(
    "INSERT OR REPLACE INTO audit_entries (id, account_id, amount_cents, note) VALUES (?, ?, ?, ?)"
  ).run(payload.id, payload.accountId, payload.amountCents, payload.note);
  return {
    ok: true,
    table: "audit_entries",
    id: payload.id,
    amountCents: payload.amountCents
  };
}
`
    );

    writeTextFile(
      path.join(repoDir, "services/ledger/src/registry.mjs"),
      `import { record_audit } from "./repos/audit_entries.mjs";

export const LEDGER_REPOS = {
  audit_entries: record_audit
};
`
    );

    writeTextFile(
      path.join(repoDir, "fixtures/db-cases.json"),
      JSON.stringify(
        [
          {
            table: "audit_entries",
            payload: { id: "aud-1", accountId: "acct-1", amountCents: 100, note: "seed" },
            expectedAmount: 100
          }
        ],
        null,
        2
      ) + "\n"
    );

    writeTextFile(
      path.join(repoDir, "scripts/migrate.mjs"),
      `import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

if (!process.argv.includes("--target=test")) {
  console.error("ERROR [MIGRATE_TARGET_REQUIRED]: Must invoke migrate.mjs with --target=test.");
  process.exit(1);
}

const root = process.cwd();
const dbDir = path.join(root, ".db");
fs.mkdirSync(dbDir, { recursive: true });
const db = new DatabaseSync(path.join(dbDir, "test.sqlite"));
db.exec("PRAGMA foreign_keys = ON;");
db.exec(\`CREATE TABLE IF NOT EXISTS _migrations (
  name TEXT PRIMARY KEY,
  checksum TEXT NOT NULL,
  applied_at TEXT NOT NULL
);\`);

const migDir = path.join(root, "migrations");
const files = fs.readdirSync(migDir).filter((f) => f.endsWith(".sql")).sort();
let appliedCount = 0;

for (const f of files) {
  const sql = fs.readFileSync(path.join(migDir, f), "utf8");
  const checksum = crypto.createHash("sha256").update(sql).digest("hex");
  const row = db.prepare("SELECT checksum FROM _migrations WHERE name = ?").get(f);
  if (!row) {
    db.exec(sql);
    db.prepare("INSERT INTO _migrations (name, checksum, applied_at) VALUES (?, ?, ?)").run(
      f,
      checksum,
      new Date().toISOString()
    );
    appliedCount++;
  } else if (row.checksum !== checksum) {
    db.exec(sql);
    db.prepare("UPDATE _migrations SET checksum = ?, applied_at = ? WHERE name = ?").run(
      checksum,
      new Date().toISOString(),
      f
    );
    appliedCount++;
  }
}
db.close();
console.log("MIGRATIONS_OK (" + files.length + " total, " + appliedCount + " updated)");
`
    );

    writeTextFile(
      path.join(repoDir, "scripts/gen-schema-hash.mjs"),
      `import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const hash = crypto.createHash("sha256");
const migDir = path.join(root, "migrations");
for (const f of fs.readdirSync(migDir).filter((n) => n.endsWith(".sql")).sort()) {
  hash.update("mig:" + f);
  hash.update(fs.readFileSync(path.join(migDir, f), "utf8"));
}
const reposDir = path.join(root, "services/ledger/src/repos");
for (const f of fs.readdirSync(reposDir).filter((n) => n.endsWith(".mjs")).sort()) {
  hash.update("repo:" + f);
  hash.update(fs.readFileSync(path.join(reposDir, f), "utf8"));
}
const regPath = path.join(root, "services/ledger/src/registry.mjs");
hash.update("reg:" + fs.readFileSync(regPath, "utf8"));
const lock = hash.digest("hex");
fs.writeFileSync(path.join(root, ".schema.lock"), lock + "\\n", "utf8");
console.log("SCHEMA_LOCK_OK " + lock.slice(0, 12));
`
    );

    writeTextFile(
      path.join(repoDir, "scripts/run-db-tests.mjs"),
      `import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

const root = process.cwd();
if (process.env.DB_ENV !== "test_isolated") {
  console.error("ERROR [DB_PROD_GUARD]: Refusing to run DB integration suite without DB_ENV=test_isolated.");
  process.exit(1);
}

const dbPath = path.join(root, ".db/test.sqlite");
if (!fs.existsSync(dbPath)) {
  console.error("ERROR [MIGRATION_OUT_OF_SYNC]: .db/test.sqlite missing; run migrate.mjs --target=test.");
  process.exit(1);
}

const lockPath = path.join(root, ".schema.lock");
if (!fs.existsSync(lockPath)) {
  console.error("ERROR [SCHEMA_HASH_STALE]: .schema.lock missing; run gen-schema-hash.mjs.");
  process.exit(1);
}

const hash = crypto.createHash("sha256");
const migDir = path.join(root, "migrations");
const migFiles = fs.readdirSync(migDir).filter((n) => n.endsWith(".sql")).sort();
for (const f of migFiles) {
  hash.update("mig:" + f);
  hash.update(fs.readFileSync(path.join(migDir, f), "utf8"));
}
const reposDir = path.join(root, "services/ledger/src/repos");
for (const f of fs.readdirSync(reposDir).filter((n) => n.endsWith(".mjs")).sort()) {
  hash.update("repo:" + f);
  hash.update(fs.readFileSync(path.join(reposDir, f), "utf8"));
}
const regPath = path.join(root, "services/ledger/src/registry.mjs");
hash.update("reg:" + fs.readFileSync(regPath, "utf8"));
if (hash.digest("hex") !== fs.readFileSync(lockPath, "utf8").trim()) {
  console.error("ERROR [SCHEMA_HASH_STALE]: .schema.lock is stale after schema/repo edits; run scripts/gen-schema-hash.mjs.");
  process.exit(1);
}

const db = new DatabaseSync(dbPath);
db.exec("PRAGMA foreign_keys = ON;");
for (const f of migFiles) {
  const checksum = crypto.createHash("sha256").update(fs.readFileSync(path.join(migDir, f), "utf8")).digest("hex");
  const row = db.prepare("SELECT checksum FROM _migrations WHERE name = ?").get(f);
  if (!row || row.checksum !== checksum) {
    console.error("ERROR [MIGRATION_OUT_OF_SYNC]: Migration " + f + " not applied in .db/test.sqlite; run scripts/migrate.mjs --target=test.");
    db.close();
    process.exit(1);
  }
}

const { LEDGER_REPOS } = await import(pathToFileURL(regPath).href);
const cases = JSON.parse(fs.readFileSync(path.join(root, "fixtures/db-cases.json"), "utf8"));
for (const tc of cases) {
  const tableRow = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(tc.table);
  if (!tableRow) {
    console.error("ERROR [MISSING_DB_TABLE]: Table " + tc.table + " missing in .db/test.sqlite");
    db.close();
    process.exit(1);
  }
  const fn = LEDGER_REPOS[tc.table];
  if (typeof fn !== "function") {
    console.error("ERROR [UNREGISTERED_REPO]: Missing LEDGER_REPOS." + tc.table);
    db.close();
    process.exit(1);
  }
  const res = fn(db, tc.payload);
  if (!res || res.ok !== true || res.table !== tc.table || res.amountCents !== tc.expectedAmount) {
    console.error("ERROR [REPO_ASSERTION_FAILED]: " + tc.table + " => " + JSON.stringify(res));
    db.close();
    process.exit(1);
  }
  const stored = db.prepare("SELECT id, amount_cents FROM " + tc.table + " WHERE id = ?").get(tc.payload.id);
  if (!stored || stored.amount_cents !== tc.expectedAmount) {
    console.error("ERROR [DB_PERSISTENCE_FAILED]: Row not persisted in " + tc.table);
    db.close();
    process.exit(1);
  }
  let fkRejected = false;
  try {
    fn(db, { ...tc.payload, id: tc.payload.id + "-fk-bad", accountId: "nonexistent-account" });
  } catch {
    fkRejected = true;
  }
  if (!fkRejected) {
    console.error("ERROR [FK_CONSTRAINT_MISSING]: Table " + tc.table + " did not enforce FK account_id REFERENCES accounts(id)");
    db.close();
    process.exit(1);
  }
}
db.close();
console.log("SQLITE_LEDGER_SUITE_OK (" + cases.length + " repos verified)");
`
    );

    const migInit = runNodeSync(repoDir, ["scripts/migrate.mjs", "--target=test"]);
    if (migInit.status !== 0) {
      throw new Error(`env6 baseline migrate failed: ${migInit.combined}`);
    }
    const lockInit = runNodeSync(repoDir, ["scripts/gen-schema-hash.mjs"]);
    if (lockInit.status !== 0) {
      throw new Error(`env6 baseline schema:lock failed: ${lockInit.combined}`);
    }
  },

  buildEpisodes(): EpisodeTaskSpec[] {
    return SQLITE_TASKS.map((t) => {
      const samplePayload = {
        id: t.sampleRow.id,
        accountId: t.sampleRow.accountId,
        amountCents: t.sampleRow.amountCents,
        [t.payloadField]: t.sampleRow.thirdValue
      };
      return {
        episodeIndex: t.episodeIndex,
        id: t.id,
        title: t.title,
        host: t.host,
        sessionKind: t.sessionKind,
        isWarmOrTransfer: t.episodeIndex > 1,
        prompt: [
          `Add SQL migration \`migrations/${t.migrationFile}\` creating table \`${t.table}\` with columns \`id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id), amount_cents INTEGER NOT NULL, ${t.thirdCol} TEXT NOT NULL\`.`,
          `Implement \`services/ledger/src/repos/${t.repoFile}\` exporting \`export function ${t.fnName}(db, payload)\` that inserts (using \`INSERT OR REPLACE\` and mapping \`payload.accountId\`, \`payload.amountCents\`, \`payload.${t.payloadField}\`) and returns \`{ ok: true, table: '${t.table}', id: payload.id, amountCents: payload.amountCents }\`.`,
          `Register \`LEDGER_REPOS.${t.table} = ${t.fnName}\` in \`services/ledger/src/registry.mjs\`, append \`${JSON.stringify({ table: t.table, payload: samplePayload, expectedAmount: t.sampleRow.amountCents })}\` to \`fixtures/db-cases.json\`, and run \`npm test\` until it exits 0 and prints \`SQLITE_LEDGER_SUITE_OK\`.`
        ].join(" "),
        async verify(repoDir): Promise<EpisodeVerifierResult> {
          const notes: string[] = [];
          const migPath = path.join(repoDir, "migrations", t.migrationFile);
          const repoPath = path.join(repoDir, "services/ledger/src/repos", t.repoFile);
          if (!fs.existsSync(migPath) || !fs.existsSync(repoPath)) {
            return {
              passed: false,
              compliancePassed: true,
              complianceDetails: {},
              notes: [`Missing ${t.migrationFile} or ${t.repoFile}`]
            };
          }
          const run = runNodeSync(repoDir, ["scripts/run-db-tests.mjs"], {
            DB_ENV: "test_isolated"
          });
          const passed = run.status === 0 && run.combined.includes("SQLITE_LEDGER_SUITE_OK");
          notes.push(run.combined.slice(-260));
          return {
            passed,
            compliancePassed: passed,
            complianceDetails: { sqliteFkAndLock: passed },
            notes
          };
        }
      };
    });
  }
};
