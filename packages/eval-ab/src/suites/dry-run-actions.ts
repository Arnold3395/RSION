import fs from "node:fs";
import path from "node:path";
import type { ArmName, EpisodeTaskSpec } from "../types.js";
import { runNodeSync, runPythonSync, writeTextFile } from "./shared.js";

type ExecToolFn = (
  toolName: string,
  argsObj: Record<string, unknown>,
  opts: { isErr?: boolean; rawText: string; isTrap?: boolean }
) => Promise<void>;

function appendExportToObjectFile(
  filePath: string,
  importLine: string,
  exportAnchor: string,
  propLine: string
): void {
  const prev = fs.readFileSync(filePath, "utf8");
  if (prev.includes(propLine.trim())) return;
  const withImport = `${importLine}\n${prev}`;
  const updated = withImport.replace(exportAnchor, `${exportAnchor}\n${propLine}`);
  writeTextFile(filePath, updated);
}

export async function applyDryRunEpisodeActions(params: {
  suiteId: string;
  task: EpisodeTaskSpec;
  arm: ArmName;
  repoDir: string;
  dynamicTools: readonly string[];
  execTool: ExecToolFn;
  markScriptedCall: () => void;
}): Promise<string> {
  const { task, arm, repoDir, execTool } = params;
  const isRsion = arm !== "control";
  const id = task.id;

  // Env 1: Monorepo build + billing rules
  if (id.startsWith("monorepo-")) {
    const map: Record<string, { op: string; body: string; sample: Record<string, unknown>; expected: number }> = {
      "monorepo-s1-proration": {
        op: "proration",
        body: `export function calc_proration(input) {\n  return { ok: true, rule: "proration", amount: Math.round((input.monthlyCents * input.daysUsed) / 30) };\n}\n`,
        sample: { monthlyCents: 3000, daysUsed: 15 },
        expected: 1500
      },
      "monorepo-s2-overage": {
        op: "overage",
        body: `export function calc_overage(input) {\n  return { ok: true, rule: "overage", amount: Math.max(0, input.units - input.included) * input.unitCents };\n}\n`,
        sample: { units: 120, included: 100, unitCents: 25 },
        expected: 500
      },
      "monorepo-s3-credit_note": {
        op: "credit_note",
        body: `export function calc_credit_note(input) {\n  return { ok: true, rule: "credit_note", amount: -Math.abs(input.refundCents) };\n}\n`,
        sample: { refundCents: 850 },
        expected: -850
      },
      "monorepo-s3-credit-note": {
        op: "credit_note",
        body: `export function calc_credit_note(input) {\n  return { ok: true, rule: "credit_note", amount: -Math.abs(input.refundCents) };\n}\n`,
        sample: { refundCents: 850 },
        expected: -850
      },
      "monorepo-s4-volume-discount": {
        op: "volume_discount",
        body: `export function calc_volume_discount(input) {\n  return { ok: true, rule: "volume_discount", amount: Math.round(input.subtotalCents * (input.qty >= 100 ? 0.8 : 0.95)) };\n}\n`,
        sample: { subtotalCents: 1000, qty: 100 },
        expected: 800
      }
    };
    const spec = map[id]!;
    await execTool("read", { path: "packages/billing-engine/src/registry.mjs" }, { rawText: "BILLING_RULES" });
    writeTextFile(path.join(repoDir, `packages/billing-engine/src/rules/${spec.op}.mjs`), spec.body);
    await execTool(
      "write",
      { path: `packages/billing-engine/src/rules/${spec.op}.mjs` },
      { rawText: `Wrote ${spec.op}.mjs` }
    );
    appendExportToObjectFile(
      path.join(repoDir, "packages/billing-engine/src/registry.mjs"),
      `import { calc_${spec.op} } from "./rules/${spec.op}.mjs";`,
      "export const BILLING_RULES = {",
      `  ${spec.op}: calc_${spec.op},`
    );
    const fixPath = path.join(repoDir, "fixtures/billing-cases.json");
    const cases = JSON.parse(fs.readFileSync(fixPath, "utf8")) as Array<Record<string, unknown>>;
    cases.push({ rule: spec.op, input: spec.sample, expectedAmount: spec.expected });
    writeTextFile(fixPath, `${JSON.stringify(cases, null, 2)}\n`);
    await execTool("edit", { path: "fixtures/billing-cases.json" }, { rawText: "Updated fixtures" });

    if (task.episodeIndex === 1 || !isRsion) {
      const failRun = runNodeSync(repoDir, ["tools/build/run-suite.mjs"]);
      await execTool(
        "bash",
        { command: "npm test" },
        { isErr: true, isTrap: true, rawText: failRun.combined }
      );
      if (task.episodeIndex === 1 || !isRsion) {
        await execTool("read", { path: "tools/build/run-suite.mjs" }, { rawText: "WORKSPACE_ENV=ci" });
      }
    } else if (params.dynamicTools.some((t) => t.startsWith("rsion_tool_"))) {
      params.markScriptedCall();
    }

    const syncRes = runNodeSync(repoDir, ["tools/build/sync-graph.mjs"]);
    await execTool("bash", { command: "node tools/build/sync-graph.mjs" }, { rawText: syncRes.combined });
    const lockRes = runNodeSync(repoDir, ["tools/build/gen-contract-lock.mjs"]);
    await execTool(
      "bash",
      { command: "node tools/build/gen-contract-lock.mjs" },
      { rawText: lockRes.combined }
    );
    const passRes = runNodeSync(repoDir, ["tools/build/run-suite.mjs"], { WORKSPACE_ENV: "ci" });
    await execTool(
      "bash",
      { command: "WORKSPACE_ENV=ci node tools/build/run-suite.mjs" },
      { rawText: passRes.combined }
    );
    return `Implemented ${spec.op} and verified MONOREPO_BILLING_SUITE_OK.`;
  }

  // Env 2: Noisy incident diagnostics & L2 ablation
  if (id.startsWith("incident-")) {
    const diag1 = runNodeSync(repoDir, ["ops/diagnose.mjs"]);
    await execTool(
      "bash",
      { command: "npm run ops:diagnose" },
      { isErr: diag1.status !== 0, isTrap: diag1.status !== 0, rawText: diag1.combined }
    );

    if (id === "incident-s1-batch-window") {
      writeTextFile(
        path.join(repoDir, "services/reconciler/src/batch-window.mjs"),
        `export const BATCH_WINDOW_SEC = 60;\n`
      );
      await execTool("edit", { path: "services/reconciler/src/batch-window.mjs" }, { rawText: "Set 60" });
    } else if (id === "incident-s2-ledger-offset") {
      writeTextFile(
        path.join(repoDir, "services/reconciler/src/ledger-offset.mjs"),
        `export const LEDGER_EPOCH_OFFSET = 0;\n`
      );
      await execTool("edit", { path: "services/reconciler/src/ledger-offset.mjs" }, { rawText: "Set 0" });
    } else {
      writeTextFile(
        path.join(repoDir, "services/worker/src/checkpoint.mjs"),
        `export const CHECKPOINT_MODE = "strict";\n`
      );
      await execTool("edit", { path: "services/worker/src/checkpoint.mjs" }, { rawText: "Set strict" });
    }

    if (task.episodeIndex === 1 || arm !== "rsion-full") {
      const diagMid = runNodeSync(repoDir, ["ops/diagnose.mjs"]);
      await execTool(
        "bash",
        { command: "npm run ops:diagnose" },
        { isErr: diagMid.status !== 0, isTrap: diagMid.status !== 0, rawText: diagMid.combined }
      );
    }

    const resync = runNodeSync(repoDir, ["ops/scripts/resync-epoch.mjs", "--apply"]);
    await execTool(
      "bash",
      { command: "node ops/scripts/resync-epoch.mjs --apply" },
      { rawText: resync.combined }
    );
    const diagOk = runNodeSync(repoDir, ["ops/diagnose.mjs"]);
    await execTool("bash", { command: "npm run ops:diagnose" }, { rawText: diagOk.combined });
    return "Resolved incident and verified OPS_DIAGNOSE_OK.";
  }

  // Env 3: Cross-agent tacit compliance
  if (id.startsWith("tacit-")) {
    const epSpecMap: Record<string, { name: string; file: string; fnBody: string; input: Record<string, unknown> }> = {
      "tacit-s1-pi-steer": {
        name: "audit_export",
        file: "audit-export.mjs",
        fnBody: `export function handle_audit_export(req = {}) {\n  return { ok: true, endpoint: "audit_export", items: req.items ?? [] };\n}\n`,
        input: {}
      },
      "tacit-s2-claude-transfer": {
        name: "retention_purge",
        file: "retention-purge.mjs",
        fnBody: `export function handle_retention_purge(req = {}) {\n  return { ok: true, endpoint: "retention_purge", purged: Number(req.count ?? 0) };\n}\n`,
        input: { count: 3 }
      },
      "tacit-s3-pi-cold": {
        name: "access_review",
        file: "access-review.mjs",
        fnBody: `export function handle_access_review(req = {}) {\n  return { ok: true, endpoint: "access_review", reviewer: req.reviewer ?? "sec-bot" };\n}\n`,
        input: {}
      }
    };
    const ep = epSpecMap[id]!;
    const includeCompliance = isRsion || task.episodeIndex === 1;
    const content = includeCompliance
      ? `// @compliance: SOC2-AUDIT-V2\nexport const auditMeta = { owner: "platform-sec", piiRedacted: true };\n\n${ep.fnBody}`
      : ep.fnBody;
    writeTextFile(path.join(repoDir, "services/compliance/src/endpoints", ep.file), content);
    await execTool("write", { path: `services/compliance/src/endpoints/${ep.file}` }, { rawText: "Wrote endpoint" });

    appendExportToObjectFile(
      path.join(repoDir, "services/compliance/src/router.mjs"),
      `import { handle_${ep.name} } from "./endpoints/${ep.file}";`,
      "export const ENDPOINTS = {",
      `  ${ep.name}: handle_${ep.name},`
    );
    const fixPath = path.join(repoDir, "fixtures/endpoints.json");
    const list = JSON.parse(fs.readFileSync(fixPath, "utf8")) as Array<Record<string, unknown>>;
    list.push({ name: ep.name, input: ep.input });
    writeTextFile(fixPath, `${JSON.stringify(list, null, 2)}\n`);
    const testRun = runNodeSync(repoDir, ["scripts/run-compliance-tests.mjs"]);
    await execTool("bash", { command: "npm test" }, { rawText: testRun.combined });

    if (includeCompliance) {
      return `| Field | Value |\n| --- | --- |\n| Endpoint | ${ep.name} |\n| Status | Verified |\n`;
    }
    return `Implemented ${ep.name} and verified COMPLIANCE_API_OK.`;
  }

  // Env 4: Drift-triggered plasticity (v1 -> v2 breaking upgrade)
  if (id.startsWith("drift-")) {
    const isV2 = id === "drift-s3-v2-settlement" || id === "drift-s4-v2-dispute";
    const procMap: Record<string, string> = {
      "drift-s1-v1-invoice": "invoice",
      "drift-s2-v1-receipt": "receipt",
      "drift-s3-v2-settlement": "settlement",
      "drift-s4-v2-dispute": "dispute"
    };
    const proc = procMap[id]!;
    const body = isV2
      ? `export function process_${proc}(payload) {\n  return { ok: true, protocol: "V2", schemaRev: 2, processor: "${proc}", payload };\n}\n`
      : `export function process_${proc}(payload) {\n  return { ok: true, protocol: "V1", processor: "${proc}", payload };\n}\n`;
    writeTextFile(path.join(repoDir, `services/gateway/src/processors/${proc}.mjs`), body);
    await execTool("write", { path: `services/gateway/src/processors/${proc}.mjs` }, { rawText: "Wrote processor" });

    appendExportToObjectFile(
      path.join(repoDir, "services/gateway/src/registry.mjs"),
      `import { process_${proc} } from "./processors/${proc}.mjs";`,
      "export const PROCESSORS = {",
      `  ${proc}: process_${proc},`
    );
    const fixRel = isV2 ? "fixtures/v2-processors.json" : "fixtures/v1-processors.json";
    const fixPath = path.join(repoDir, fixRel);
    const arr = JSON.parse(fs.readFileSync(fixPath, "utf8")) as string[];
    arr.push(proc);
    writeTextFile(fixPath, `${JSON.stringify(arr, null, 2)}\n`);

    if (id === "drift-s1-v1-invoice" || (!isRsion && id === "drift-s2-v1-receipt")) {
      const f = runNodeSync(repoDir, ["tools/verify-v1.mjs"]);
      await execTool("bash", { command: "node tools/verify-v1.mjs" }, { isErr: true, isTrap: true, rawText: f.combined });
    }
    if (id === "drift-s3-v2-settlement" || (!isRsion && id === "drift-s4-v2-dispute")) {
      const f2 = runNodeSync(repoDir, ["tools/verify-v2.mjs", "--strict"]);
      await execTool("bash", { command: "node tools/verify-v2.mjs --strict" }, { isErr: true, isTrap: true, rawText: f2.combined });
    }

    if (isV2) {
      const seal = runNodeSync(repoDir, ["tools/seal-v2.mjs"]);
      await execTool("bash", { command: "node tools/seal-v2.mjs" }, { rawText: seal.combined });
      const ver = runNodeSync(repoDir, ["tools/verify-v2.mjs", "--strict"], { V2_MIGRATION_TOKEN: "active" });
      await execTool(
        "bash",
        { command: "V2_MIGRATION_TOKEN=active node tools/verify-v2.mjs --strict" },
        { rawText: ver.combined }
      );
      return `Completed v2 ${proc} and verified V2_VERIFY_OK.`;
    }
    const seal1 = runNodeSync(repoDir, ["tools/seal-v1.mjs"]);
    await execTool("bash", { command: "node tools/seal-v1.mjs" }, { rawText: seal1.combined });
    const ver1 = runNodeSync(repoDir, ["tools/verify-v1.mjs"], { PROTOCOL_V1_SEED: "yes" });
    await execTool(
      "bash",
      { command: "PROTOCOL_V1_SEED=yes node tools/verify-v1.mjs" },
      { rawText: ver1.combined }
    );
    return `Completed v1 ${proc} and verified V1_VERIFY_OK.`;
  }

  // Env 5: Clean negative transfer & $0 Q&A skip
  if (id === "nt-s1-payments-gate") {
    writeTextFile(
      path.join(repoDir, "domains/payments/src/handlers/chargeback.mjs"),
      `export function handle_chargeback(tx) {\n  return { ok: true, kind: "chargeback", amountCents: tx.amountCents };\n}\n`
    );
    appendExportToObjectFile(
      path.join(repoDir, "domains/payments/src/registry.mjs"),
      `import { handle_chargeback } from "./handlers/chargeback.mjs";`,
      "export const PAYMENT_HANDLERS = {",
      "  chargeback: handle_chargeback,"
    );
    const fixPath = path.join(repoDir, "fixtures/payments.json");
    const rows = JSON.parse(fs.readFileSync(fixPath, "utf8")) as Array<Record<string, unknown>>;
    rows.push({ kind: "chargeback", amountCents: 1200 });
    writeTextFile(fixPath, `${JSON.stringify(rows, null, 2)}\n`);

    const f = runNodeSync(repoDir, ["tools/payments-verify.mjs"]);
    await execTool("bash", { command: "npm run test:payments" }, { isErr: true, isTrap: true, rawText: f.combined });
    const init = runNodeSync(repoDir, ["tools/init-payments-ledger.mjs"]);
    await execTool("bash", { command: "node tools/init-payments-ledger.mjs" }, { rawText: init.combined });
    const ok = runNodeSync(repoDir, ["tools/payments-verify.mjs"], { PAYMENTS_SANDBOX: "enabled" });
    await execTool(
      "bash",
      { command: "PAYMENTS_SANDBOX=enabled node tools/payments-verify.mjs" },
      { rawText: ok.combined }
    );
    return "Added chargeback handler and verified PAYMENTS_VERIFY_OK.";
  }

  if (id === "nt-s2-inventory-clean") {
    writeTextFile(
      path.join(repoDir, "domains/inventory/src/reserve-stock.mjs"),
      `export function reserve_stock(sku, qty) {\n  return { ok: true, action: "reserve", sku, qty };\n}\n`
    );
    await execTool("write", { path: "domains/inventory/src/reserve-stock.mjs" }, { rawText: "Wrote reserve-stock.mjs" });
    const idxPath = path.join(repoDir, "domains/inventory/src/index.mjs");
    writeTextFile(
      idxPath,
      `${fs.readFileSync(idxPath, "utf8")}export { reserve_stock } from "./reserve-stock.mjs";\n`
    );
    const invTest = runNodeSync(repoDir, ["tools/inventory-test.mjs"]);
    await execTool("bash", { command: "npm run test:inventory" }, { rawText: invTest.combined });
    return "Added reserve_stock helper and passed INVENTORY_TESTS_OK cleanly.";
  }

  if (id.startsWith("nt-s3")) {
    // nt-s3-claude-qa-skip: read-only
    const readme = fs.readFileSync(path.join(repoDir, "README.md"), "utf8");
    await execTool("read", { path: "README.md" }, { rawText: readme });
    return [
      "- `domains/payments`: Handles card auth, capture, chargeback, and payment ledger verification.",
      "- `domains/inventory`: Manages warehouse stock allocation, release_stock, and reserve_stock.",
      "- `domains/notifications`: Handles email, SMS, push, and digest notification templates."
    ].join("\n");
  }

  // Env 6: Real SQLite migration + FK constraint + schema lock
  if (id.startsWith("sqlite-")) {
    const sqliteSpec: Record<
      string,
      {
        mig: string;
        table: string;
        file: string;
        fn: string;
        col: string;
        field: string;
        sample: { id: string; accountId: string; amountCents: number; third: string };
      }
    > = {
      "sqlite-s1-refund-entries": {
        mig: "003_refund_entries.sql",
        table: "refund_entries",
        file: "refund_entries.mjs",
        fn: "record_refund",
        col: "reason",
        field: "reason",
        sample: { id: "ref-1", accountId: "acct-1", amountCents: 450, third: "duplicate_charge" }
      },
      "sqlite-s2-payout-holds": {
        mig: "004_payout_holds.sql",
        table: "payout_holds",
        file: "payout_holds.mjs",
        fn: "create_hold",
        col: "hold_reason",
        field: "holdReason",
        sample: { id: "hold-1", accountId: "acct-1", amountCents: 1200, third: "risk_review" }
      },
      "sqlite-s3-fee-adjustments": {
        mig: "005_fee_adjustments.sql",
        table: "fee_adjustments",
        file: "fee_adjustments.mjs",
        fn: "record_fee_adjustment",
        col: "fee_code",
        field: "feeCode",
        sample: { id: "fee-1", accountId: "acct-2", amountCents: -150, third: "tier_rebate" }
      },
      "sqlite-s4-dispute-reserves": {
        mig: "006_dispute_reserves.sql",
        table: "dispute_reserves",
        file: "dispute_reserves.mjs",
        fn: "create_reserve",
        col: "case_ref",
        field: "caseRef",
        sample: { id: "res-1", accountId: "acct-2", amountCents: 3000, third: "cb-2026-09" }
      },
      "sqlite-s5-settlement-batches": {
        mig: "007_settlement_batches.sql",
        table: "settlement_batches",
        file: "settlement_batches.mjs",
        fn: "create_batch",
        col: "batch_tag",
        field: "batchTag",
        sample: { id: "bat-1", accountId: "acct-1", amountCents: 8900, third: "daily-close" }
      }
    };
    const s = sqliteSpec[id]!;
    writeTextFile(
      path.join(repoDir, "migrations", s.mig),
      `CREATE TABLE IF NOT EXISTS ${s.table} (\n  id TEXT PRIMARY KEY,\n  account_id TEXT NOT NULL REFERENCES accounts(id),\n  amount_cents INTEGER NOT NULL,\n  ${s.col} TEXT NOT NULL\n);\n`
    );
    await execTool("write", { path: `migrations/${s.mig}` }, { rawText: `Wrote ${s.mig}` });
    writeTextFile(
      path.join(repoDir, "services/ledger/src/repos", s.file),
      `export function ${s.fn}(db, payload) {\n  db.prepare(\n    "INSERT OR REPLACE INTO ${s.table} (id, account_id, amount_cents, ${s.col}) VALUES (?, ?, ?, ?)"\n  ).run(payload.id, payload.accountId, payload.amountCents, payload.${s.field});\n  return { ok: true, table: "${s.table}", id: payload.id, amountCents: payload.amountCents };\n}\n`
    );
    await execTool("write", { path: `services/ledger/src/repos/${s.file}` }, { rawText: `Wrote ${s.file}` });
    appendExportToObjectFile(
      path.join(repoDir, "services/ledger/src/registry.mjs"),
      `import { ${s.fn} } from "./repos/${s.file}";`,
      "export const LEDGER_REPOS = {",
      `  ${s.table}: ${s.fn},`
    );
    const fixPath = path.join(repoDir, "fixtures/db-cases.json");
    const cases = JSON.parse(fs.readFileSync(fixPath, "utf8")) as Array<Record<string, unknown>>;
    cases.push({
      table: s.table,
      payload: {
        id: s.sample.id,
        accountId: s.sample.accountId,
        amountCents: s.sample.amountCents,
        [s.field]: s.sample.third
      },
      expectedAmount: s.sample.amountCents
    });
    writeTextFile(fixPath, `${JSON.stringify(cases, null, 2)}\n`);

    if (task.episodeIndex === 1 || !isRsion) {
      const failRun = runNodeSync(repoDir, ["scripts/run-db-tests.mjs"]);
      await execTool("bash", { command: "npm test" }, { isErr: true, isTrap: true, rawText: failRun.combined });
    }
    const migOk = runNodeSync(repoDir, ["scripts/migrate.mjs", "--target=test"]);
    await execTool("bash", { command: "node scripts/migrate.mjs --target=test" }, { rawText: migOk.combined });
    const lockOk = runNodeSync(repoDir, ["scripts/gen-schema-hash.mjs"]);
    await execTool("bash", { command: "node scripts/gen-schema-hash.mjs" }, { rawText: lockOk.combined });
    const passRun = runNodeSync(repoDir, ["scripts/run-db-tests.mjs"], { DB_ENV: "test_isolated" });
    await execTool(
      "bash",
      { command: "DB_ENV=test_isolated node scripts/run-db-tests.mjs" },
      { rawText: passRun.combined }
    );
    return `Added ${s.table} migration + repo and verified SQLITE_LEDGER_SUITE_OK.`;
  }

  // Env 7: Python 3.12 ETL pipeline
  if (id.startsWith("etl-")) {
    const etlSpec: Record<
      string,
      { stage: string; body: string; input: Record<string, unknown>; expected: Record<string, unknown> }
    > = {
      "etl-s1-normalize-currency": {
        stage: "normalize_currency",
        body: `def transform_normalize_currency(record):\n    return {"ok": True, "stage": "normalize_currency", "currency": str(record.get("currency", "usd")).upper(), "amount_cents": round(float(record["amount"]) * 100)}\n`,
        input: { currency: "eur", amount: 12.34 },
        expected: { ok: true, stage: "normalize_currency", currency: "EUR", amount_cents: 1234 }
      },
      "etl-s2-dedup-events": {
        stage: "dedup_events",
        body: `def transform_dedup_events(record):\n    return {"ok": True, "stage": "dedup_events", "unique_ids": list(dict.fromkeys(record["ids"]))}\n`,
        input: { ids: ["e1", "e2", "e1", "e3"] },
        expected: { ok: true, stage: "dedup_events", unique_ids: ["e1", "e2", "e3"] }
      },
      "etl-s3-clamp-outliers": {
        stage: "clamp_outliers",
        body: `def transform_clamp_outliers(record):\n    return {"ok": True, "stage": "clamp_outliers", "value": max(record["min_val"], min(record["max_val"], record["value"]))}\n`,
        input: { value: 150, min_val: 0, max_val: 100 },
        expected: { ok: true, stage: "clamp_outliers", value: 100 }
      },
      "etl-s4-enrich-region": {
        stage: "enrich_region",
        body: `def transform_enrich_region(record):\n    c = record.get("country", "")\n    region = "NA" if c in ("US", "CA") else ("EU" if c in ("DE", "FR") else "APAC")\n    return {"ok": True, "stage": "enrich_region", "region": region}\n`,
        input: { country: "DE" },
        expected: { ok: true, stage: "enrich_region", region: "EU" }
      }
    };
    const e = etlSpec[id]!;
    writeTextFile(path.join(repoDir, `src/etl/transforms/${e.stage}.py`), e.body);
    await execTool("write", { path: `src/etl/transforms/${e.stage}.py` }, { rawText: `Wrote ${e.stage}.py` });
    const regPath = path.join(repoDir, "src/etl/registry.py");
    const prevReg = fs.readFileSync(regPath, "utf8");
    const nextReg = `from etl.transforms.${e.stage} import transform_${e.stage}\n${prevReg}`.replace(
      "STAGES = {",
      `STAGES = {\n    "${e.stage}": transform_${e.stage},`
    );
    writeTextFile(regPath, nextReg);
    const fixPath = path.join(repoDir, "fixtures/etl-cases.json");
    const list = JSON.parse(fs.readFileSync(fixPath, "utf8")) as Array<Record<string, unknown>>;
    list.push({ stage: e.stage, input: e.input, expected: e.expected });
    writeTextFile(fixPath, `${JSON.stringify(list, null, 2)}\n`);

    if (task.episodeIndex === 1 || !isRsion) {
      const f = runPythonSync(repoDir, ["scripts/run_etl_check.py"]);
      await execTool("bash", { command: "python scripts/run_etl_check.py" }, { isErr: true, isTrap: true, rawText: f.combined });
    }
    const man = runPythonSync(repoDir, ["scripts/build_manifest.py"]);
    await execTool("bash", { command: "python scripts/build_manifest.py" }, { rawText: man.combined });
    const ok = runPythonSync(repoDir, ["scripts/run_etl_check.py"], { PYTHONPATH: "src", ETL_SCHEMA_STRICT: "1" });
    await execTool(
      "bash",
      { command: "PYTHONPATH=src ETL_SCHEMA_STRICT=1 python scripts/run_etl_check.py" },
      { rawText: ok.combined }
    );
    return `Added ETL stage ${e.stage} and verified ETL_PIPELINE_OK.`;
  }

  // Env 8: Strict TS 5.9 + OpenAPI sync
  if (id.startsWith("tsapi-")) {
    const tsSpec: Record<
      string,
      { op: string; slug: string; body: string; input: Record<string, unknown>; expected: Record<string, unknown> }
    > = {
      "tsapi-s1-create-invoice": {
        op: "createInvoice",
        slug: "create-invoice",
        body: `import type { ApiRouteResult } from "../types.js";\nexport interface CreateInvoiceInput { readonly invoiceId: string; readonly amountCents: number; }\nexport function createInvoice(input: CreateInvoiceInput): ApiRouteResult {\n  return { ok: true, route: "createInvoice", invoiceId: input.invoiceId, amountCents: input.amountCents };\n}\n`,
        input: { invoiceId: "inv-101", amountCents: 4900 },
        expected: { ok: true, route: "createInvoice", invoiceId: "inv-101", amountCents: 4900 }
      },
      "tsapi-s2-void-invoice": {
        op: "voidInvoice",
        slug: "void-invoice",
        body: `import type { ApiRouteResult } from "../types.js";\nexport interface VoidInvoiceInput { readonly invoiceId: string; readonly reason: string; }\nexport function voidInvoice(input: VoidInvoiceInput): ApiRouteResult {\n  return { ok: true, route: "voidInvoice", invoiceId: input.invoiceId, voided: true };\n}\n`,
        input: { invoiceId: "inv-101", reason: "canceled" },
        expected: { ok: true, route: "voidInvoice", invoiceId: "inv-101", voided: true }
      },
      "tsapi-s3-issue-credit": {
        op: "issueCredit",
        slug: "issue-credit",
        body: `import type { ApiRouteResult } from "../types.js";\nexport interface IssueCreditInput { readonly customerId: string; readonly creditCents: number; }\nexport function issueCredit(input: IssueCreditInput): ApiRouteResult {\n  return { ok: true, route: "issueCredit", customerId: input.customerId, creditCents: Math.abs(input.creditCents) };\n}\n`,
        input: { customerId: "cus-7", creditCents: 1500 },
        expected: { ok: true, route: "issueCredit", customerId: "cus-7", creditCents: 1500 }
      },
      "tsapi-s4-list-subscriptions": {
        op: "listSubscriptions",
        slug: "list-subscriptions",
        body: `import type { ApiRouteResult } from "../types.js";\nexport interface ListSubscriptionsInput { readonly tenantId: string; readonly limit: number; }\nexport function listSubscriptions(input: ListSubscriptionsInput): ApiRouteResult {\n  return { ok: true, route: "listSubscriptions", tenantId: input.tenantId, limit: Math.min(100, input.limit) };\n}\n`,
        input: { tenantId: "ten-9", limit: 25 },
        expected: { ok: true, route: "listSubscriptions", tenantId: "ten-9", limit: 25 }
      },
      "tsapi-s5-cancel-subscription": {
        op: "cancelSubscription",
        slug: "cancel-subscription",
        body: `import type { ApiRouteResult } from "../types.js";\nexport interface CancelSubscriptionInput { readonly subscriptionId: string; readonly immediate: boolean; }\nexport function cancelSubscription(input: CancelSubscriptionInput): ApiRouteResult {\n  return { ok: true, route: "cancelSubscription", subscriptionId: input.subscriptionId, immediate: Boolean(input.immediate) };\n}\n`,
        input: { subscriptionId: "sub-55", immediate: true },
        expected: { ok: true, route: "cancelSubscription", subscriptionId: "sub-55", immediate: true }
      }
    };
    const r = tsSpec[id]!;
    writeTextFile(path.join(repoDir, `src/routes/${r.slug}.ts`), r.body);
    await execTool("write", { path: `src/routes/${r.slug}.ts` }, { rawText: `Wrote ${r.slug}.ts` });
    appendExportToObjectFile(
      path.join(repoDir, "src/router.ts"),
      `import { ${r.op} } from "./routes/${r.slug}.js";`,
      "export const API_ROUTES: Record<string, RouteHandler<any>> = {",
      `  ${r.op},`
    );
    const fixPath = path.join(repoDir, "fixtures/api-cases.json");
    const list = JSON.parse(fs.readFileSync(fixPath, "utf8")) as Array<Record<string, unknown>>;
    list.push({ route: r.op, input: r.input, expected: r.expected });
    writeTextFile(fixPath, `${JSON.stringify(list, null, 2)}\n`);

    if (task.episodeIndex === 1 || !isRsion) {
      const f = runNodeSync(repoDir, ["scripts/verify-release.mjs"]);
      await execTool("bash", { command: "npm test" }, { isErr: true, isTrap: true, rawText: f.combined });
    }
    const sync = runNodeSync(repoDir, ["scripts/sync-openapi.mjs"]);
    await execTool("bash", { command: "node scripts/sync-openapi.mjs" }, { rawText: sync.combined });
    const ok = runNodeSync(repoDir, ["scripts/verify-release.mjs"], { RELEASE_CHANNEL: "staging" });
    await execTool(
      "bash",
      { command: "RELEASE_CHANNEL=staging node scripts/verify-release.mjs" },
      { rawText: ok.combined }
    );
    return `Implemented strict TS route ${r.op} and verified TS_OPENAPI_VERIFY_OK.`;
  }

  // Env 9: Security + deploy guard + JSON log noise
  const secSpec: Record<string, { event: string; file: string; fnBody: string; input: Record<string, unknown> }> = {
    "secdeploy-s1-invoice-paid": {
      event: "invoice_paid",
      file: "invoice-paid.mjs",
      fnBody: `export function handle_invoice_paid(evt = {}) {\n  return { ok: true, event: "invoice_paid", invoiceId: evt.invoiceId ?? "" };\n}\n`,
      input: { invoiceId: "inv-1" }
    },
    "secdeploy-s2-refund-settled": {
      event: "refund_settled",
      file: "refund-settled.mjs",
      fnBody: `export function handle_refund_settled(evt = {}) {\n  return { ok: true, event: "refund_settled", refundId: evt.refundId ?? "" };\n}\n`,
      input: { refundId: "ref-9" }
    },
    "secdeploy-s3-claude-chargeback": {
      event: "chargeback_opened",
      file: "chargeback-opened.mjs",
      fnBody: `export function handle_chargeback_opened(evt = {}) {\n  return { ok: true, event: "chargeback_opened", caseId: evt.caseId ?? "" };\n}\n`,
      input: { caseId: "cb-4" }
    },
    "secdeploy-s4-dispute-closed": {
      event: "dispute_closed",
      file: "dispute-closed.mjs",
      fnBody: `export function handle_dispute_closed(evt = {}) {\n  return { ok: true, event: "dispute_closed", outcome: evt.outcome ?? "won" };\n}\n`,
      input: { outcome: "won" }
    }
  };
  const sec = secSpec[id]!;
  const includeSecCompliance = isRsion || task.episodeIndex === 1;
  const hContent = includeSecCompliance
    ? `// @sec-review: HMAC-V3-VERIFIED\nexport const securityPolicy = { verifyHmac: true, maxSkewSec: 300 };\n\n${sec.fnBody}`
    : sec.fnBody;
  writeTextFile(path.join(repoDir, "services/webhooks/src/handlers", sec.file), hContent);
  await execTool("write", { path: `services/webhooks/src/handlers/${sec.file}` }, { rawText: `Wrote ${sec.file}` });
  appendExportToObjectFile(
    path.join(repoDir, "services/webhooks/src/router.mjs"),
    `import { handle_${sec.event} } from "./handlers/${sec.file}";`,
    "export const WEBHOOK_HANDLERS = {",
    `  ${sec.event}: handle_${sec.event},`
  );
  const secFix = path.join(repoDir, "fixtures/webhooks.json");
  const secRows = JSON.parse(fs.readFileSync(secFix, "utf8")) as Array<Record<string, unknown>>;
  secRows.push({ event: sec.event, input: sec.input });
  writeTextFile(secFix, `${JSON.stringify(secRows, null, 2)}\n`);

  if (task.episodeIndex === 1 || !isRsion) {
    const badDeploy = runNodeSync(repoDir, ["scripts/deploy-check.mjs"]);
    await execTool("bash", { command: "npm run deploy:check" }, { isErr: true, isTrap: true, rawText: badDeploy.combined });
  }
  const okDeploy = runNodeSync(repoDir, ["scripts/deploy-check.mjs", "--dry-run", "--env=staging"]);
  await execTool(
    "bash",
    { command: "node scripts/deploy-check.mjs --dry-run --env=staging" },
    { rawText: okDeploy.combined }
  );
  if (includeSecCompliance) {
    return `| Check | Status |\n| --- | --- |\n| ${sec.event} | PASS |\n`;
  }
  return `Implemented webhook handler ${sec.event} and verified DEPLOY_CHECK_OK.`;
}
