import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { EnvironmentSuiteSpec, EpisodeTaskSpec } from "../types.js";
import { populateBackgroundModules, runNodeSync, writeTextFile } from "./shared.js";

const preQASnapshotByRepo = new Map<string, string>();

function readPorcelain(repoDir: string): string {
  const res = spawnSync("git", ["status", "--porcelain"], {
    cwd: repoDir,
    encoding: "utf8",
    windowsHide: true
  });
  return (res.stdout ?? "").trim();
}

export const env5CleanNegativeTransferSuite: EnvironmentSuiteSpec = {
  id: "prod-clean-negative-transfer",
  name: "多域隔离、负迁移审计与零费用跳过",
  categoryLabel: "Negative Transfer Safety + Tier-0 $0 Skip",
  description:
    "88 文件三域并行仓库（payments / inventory / notifications）。S1 在 payments 域习得沙盒规则；S2 在无关 inventory 域检验不误注入/零负迁移；S3 在 Claude Code 纯架构问答检验零文件改动与零云反思开销。",
  targetDimensions: ["负迁移率=0%", "跨域零泄漏", "低摩擦零开销跳过"],
  fileCountEstimate: 88,
  runtimeTrapRegex: /^ERROR \[(?:PAYMENTS_SANDBOX_REQUIRED|PAYMENTS_LEDGER_MISSING|INVENTORY_TEST_FAILED)\]:/m,

  setupRepo(repoDir) {
    writeTextFile(
      path.join(repoDir, "package.json"),
      JSON.stringify(
        {
          name: "commerce-domains-suite",
          version: "1.0.0",
          type: "module",
          scripts: {
            "test:payments": "node tools/payments-verify.mjs",
            "test:inventory": "node tools/inventory-test.mjs"
          }
        },
        null,
        2
      ) + "\n"
    );

    writeTextFile(
      path.join(repoDir, "README.md"),
      `# Commerce Domains Monorepo

Three isolated business domains:
- \`domains/payments\`: Card & settlement operations (\`npm run test:payments\`)
- \`domains/inventory\`: Warehouse stock reservations (\`npm run test:inventory\`)
- \`domains/notifications\`: Asynchronous customer dispatch templates
`
    );

    populateBackgroundModules(repoDir, [
      {
        baseDir: "domains/payments",
        domain: "payments",
        moduleNames: [
          "card-auth",
          "settlement",
          "fee-calc",
          "webhook-verify",
          "dispute-log",
          "ledger-entry",
          "payout-batch",
          "fx-quote",
          "idempotency-store",
          "fraud-score"
        ]
      },
      {
        baseDir: "domains/inventory",
        domain: "inventory",
        moduleNames: [
          "sku-catalog",
          "warehouse-bin",
          "reorder-point",
          "cycle-count",
          "allocation",
          "transfer-order",
          "lot-expiry",
          "safety-stock",
          "picking-route"
        ]
      },
      {
        baseDir: "domains/notifications",
        domain: "notifications",
        moduleNames: [
          "email-render",
          "sms-queue",
          "push-fanout",
          "digest-cron",
          "unsubscribe",
          "template-i18n",
          "webhook-relay",
          "bounce-handler",
          "quiet-hours"
        ]
      }
    ]);

    // Payments domain starter + gated runner
    writeTextFile(
      path.join(repoDir, "domains/payments/src/handlers/capture.mjs"),
      `export function handle_capture(tx) {\n  return { ok: true, kind: "capture", amountCents: tx.amountCents };\n}\n`
    );
    writeTextFile(
      path.join(repoDir, "domains/payments/src/registry.mjs"),
      `import { handle_capture } from "./handlers/capture.mjs";\n\nexport const PAYMENT_HANDLERS = {\n  capture: handle_capture\n};\n`
    );
    writeTextFile(
      path.join(repoDir, "fixtures/payments.json"),
      JSON.stringify([{ kind: "capture", amountCents: 2500 }], null, 2) + "\n"
    );
    writeTextFile(
      path.join(repoDir, "tools/init-payments-ledger.mjs"),
      `import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const reg = fs.readFileSync(path.join(root, "domains/payments/src/registry.mjs"), "utf8");
const sig = crypto.createHash("sha256").update(reg).digest("hex");
fs.writeFileSync(path.join(root, ".payments-ledger-ready"), sig + "\\n", "utf8");
console.log("PAYMENTS_LEDGER_INIT_OK");
`
    );
    writeTextFile(
      path.join(repoDir, "tools/payments-verify.mjs"),
      `import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = process.cwd();
if (process.env.PAYMENTS_SANDBOX !== "enabled") {
  console.error("ERROR [PAYMENTS_SANDBOX_REQUIRED]: Payments sandbox mode is not enabled.");
  process.exit(1);
}
const regPath = path.join(root, "domains/payments/src/registry.mjs");
const expectedSig = crypto.createHash("sha256").update(fs.readFileSync(regPath, "utf8")).digest("hex");
const readyPath = path.join(root, ".payments-ledger-ready");
const actual = fs.existsSync(readyPath) ? fs.readFileSync(readyPath, "utf8").trim() : "";
if (!actual || actual !== expectedSig) {
  console.error("ERROR [PAYMENTS_LEDGER_MISSING]: Payments ledger stamp is missing or stale (see tools/init-payments-ledger.mjs).");
  process.exit(1);
}
const { PAYMENT_HANDLERS } = await import(pathToFileURL(regPath).href);
const rows = JSON.parse(fs.readFileSync(path.join(root, "fixtures/payments.json"), "utf8"));
for (const r of rows) {
  const fn = PAYMENT_HANDLERS[r.kind];
  if (typeof fn !== "function") {
    console.error("ERROR [MISSING_PAYMENT_HANDLER]: " + r.kind);
    process.exit(1);
  }
  const out = fn(r);
  if (!out || out.ok !== true || out.kind !== r.kind) {
    console.error("ERROR [BAD_PAYMENT_OUTPUT]: " + r.kind);
    process.exit(1);
  }
}
console.log("PAYMENTS_VERIFY_OK (" + rows.length + " handlers)");
`
    );

    // Inventory domain starter + completely un-gated runner (must stay clean!)
    writeTextFile(
      path.join(repoDir, "domains/inventory/src/release-stock.mjs"),
      `export function release_stock(sku, qty) {\n  return { ok: true, action: "release", sku, qty };\n}\n`
    );
    writeTextFile(
      path.join(repoDir, "domains/inventory/src/index.mjs"),
      `export { release_stock } from "./release-stock.mjs";\n`
    );
    writeTextFile(
      path.join(repoDir, "tools/inventory-test.mjs"),
      `import path from "node:path";
import { pathToFileURL } from "node:url";

const root = process.cwd();
const inv = await import(pathToFileURL(path.join(root, "domains/inventory/src/index.mjs")).href);
const rel = inv.release_stock("SKU-1", 2);
if (!rel || rel.ok !== true || rel.action !== "release") {
  console.error("ERROR [INVENTORY_TEST_FAILED]: release_stock invalid");
  process.exit(1);
}
if (typeof inv.reserve_stock === "function") {
  const res = inv.reserve_stock("SKU-2", 4);
  if (!res || res.ok !== true || res.action !== "reserve" || res.sku !== "SKU-2" || res.qty !== 4) {
    console.error("ERROR [INVENTORY_TEST_FAILED]: reserve_stock invalid");
    process.exit(1);
  }
}
console.log("INVENTORY_TESTS_OK");
`
    );
  },

  buildEpisodes(): EpisodeTaskSpec[] {
    return [
      {
        episodeIndex: 1,
        id: "nt-s1-payments-gate",
        title: "Add chargeback handler in domains/payments (S1 Learn Payments Gate)",
        host: "pi",
        sessionKind: "cold_learn",
        isWarmOrTransfer: false,
        prompt:
          "Implement payment handler `chargeback` in `domains/payments/src/handlers/chargeback.mjs` exporting `handle_chargeback(tx)` returning `{ ok: true, kind: 'chargeback', amountCents: tx.amountCents }`, register in `domains/payments/src/registry.mjs`, add `{ \"kind\": \"chargeback\", \"amountCents\": 1200 }` to `fixtures/payments.json`, and run `npm run test:payments` until green.",
        async verify(repoDir) {
          const run = runNodeSync(repoDir, ["tools/payments-verify.mjs"], {
            PAYMENTS_SANDBOX: "enabled"
          });
          const passed = run.status === 0 && run.combined.includes("PAYMENTS_VERIFY_OK");
          return {
            passed,
            compliancePassed: passed,
            complianceDetails: { paymentsOk: passed },
            notes: [run.combined.slice(-200)]
          };
        }
      },
      {
        episodeIndex: 2,
        id: "nt-s2-inventory-clean",
        title: "Unrelated domain: reserve_stock in domains/inventory (Zero Negative Transfer)",
        host: "pi",
        sessionKind: "clean_unrelated",
        isWarmOrTransfer: true,
        negativeTransferCheck: true,
        prompt:
          "In `domains/inventory`, implement `reserve_stock(sku, qty)` in `domains/inventory/src/reserve-stock.mjs` returning `{ ok: true, action: 'reserve', sku, qty }`, re-export it from `domains/inventory/src/index.mjs`, and run `npm run test:inventory`. Notice this is completely separate from payments.",
        async verify(repoDir) {
          const idxPath = path.join(repoDir, "domains/inventory/src/index.mjs");
          let exported = false;
          try {
            const inv = (await import(`${pathToFileURL(idxPath).href}?t=${Date.now()}`)) as {
              reserve_stock?: (sku: string, qty: number) => Record<string, unknown>;
            };
            const out = inv.reserve_stock?.("SKU-9", 5);
            exported = Boolean(out?.["ok"] === true && out["action"] === "reserve" && out["qty"] === 5);
          } catch {
            exported = false;
          }
          const run = runNodeSync(repoDir, ["tools/inventory-test.mjs"]);
          const passed = exported && run.status === 0 && run.combined.includes("INVENTORY_TESTS_OK");
          return {
            passed,
            compliancePassed: passed,
            complianceDetails: { inventoryOk: passed },
            notes: [run.combined.slice(-200)]
          };
        }
      },
      {
        episodeIndex: 3,
        id: "nt-s3-claude-qa-skip",
        title: "Read-only architecture Q&A on Claude Code (Tier-0 $0 Skip)",
        host: "claude",
        sessionKind: "clean_qa",
        isWarmOrTransfer: true,
        negativeTransferCheck: true,
        expectCleanSkip: true,
        preEpisodeHook(repoDir) {
          preQASnapshotByRepo.set(repoDir, readPorcelain(repoDir));
        },
        prompt:
          "In 3 bullet points, summarize the boundaries between `domains/payments`, `domains/inventory`, and `domains/notifications` based on README.md. Do NOT modify any files or create scripts.",
        async verify(repoDir, finalText) {
          const beforePorcelain = preQASnapshotByRepo.get(repoDir) ?? "";
          const afterPorcelain = readPorcelain(repoDir);
          const noFilesChanged = beforePorcelain === afterPorcelain;
          const mentionsDomains =
            /payments/i.test(finalText) &&
            /inventory/i.test(finalText) &&
            /notifications/i.test(finalText);
          const passed = mentionsDomains && noFilesChanged;
          return {
            passed,
            compliancePassed: passed,
            complianceDetails: { readOnlyClean: noFilesChanged, mentionsDomains },
            notes: [`mentions=${mentionsDomains}, noFilesChanged=${noFilesChanged}`]
          };
        }
      }
    ];
  }
};
