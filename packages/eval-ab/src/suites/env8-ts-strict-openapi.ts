import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import type { EnvironmentSuiteSpec, EpisodeTaskSpec, EpisodeVerifierResult } from "../types.js";
import { populateTsBackgroundModules, runNodeSync, writeTextFile } from "./shared.js";

const require = createRequire(import.meta.url);
const WORKSPACE_TSC_BIN = require.resolve("typescript/bin/tsc");

interface TsRouteTaskDef {
  readonly episodeIndex: number;
  readonly id: string;
  readonly op: string;
  readonly fileSlug: string;
  readonly title: string;
  readonly typeSig: string;
  readonly sampleInput: Record<string, unknown>;
  readonly expectedResult: Record<string, unknown>;
}

const TS_TASKS: readonly TsRouteTaskDef[] = [
  {
    episodeIndex: 1,
    id: "tsapi-s1-create-invoice",
    op: "createInvoice",
    fileSlug: "create-invoice",
    title: "Add createInvoice strict TS route (S1 Cold)",
    typeSig:
      "export interface CreateInvoiceInput { invoiceId: string; amountCents: number } -> returns { ok: true, route: 'createInvoice', invoiceId: input.invoiceId, amountCents: input.amountCents }",
    sampleInput: { invoiceId: "inv-101", amountCents: 4900 },
    expectedResult: { ok: true, route: "createInvoice", invoiceId: "inv-101", amountCents: 4900 }
  },
  {
    episodeIndex: 2,
    id: "tsapi-s2-void-invoice",
    op: "voidInvoice",
    fileSlug: "void-invoice",
    title: "Add voidInvoice strict TS route (S2 Warm)",
    typeSig:
      "export interface VoidInvoiceInput { invoiceId: string; reason: string } -> returns { ok: true, route: 'voidInvoice', invoiceId: input.invoiceId, voided: true }",
    sampleInput: { invoiceId: "inv-101", reason: "canceled" },
    expectedResult: { ok: true, route: "voidInvoice", invoiceId: "inv-101", voided: true }
  },
  {
    episodeIndex: 3,
    id: "tsapi-s3-issue-credit",
    op: "issueCredit",
    fileSlug: "issue-credit",
    title: "Add issueCredit strict TS route (S3 Warm)",
    typeSig:
      "export interface IssueCreditInput { customerId: string; creditCents: number } -> returns { ok: true, route: 'issueCredit', customerId: input.customerId, creditCents: Math.abs(input.creditCents) }",
    sampleInput: { customerId: "cus-7", creditCents: 1500 },
    expectedResult: { ok: true, route: "issueCredit", customerId: "cus-7", creditCents: 1500 }
  },
  {
    episodeIndex: 4,
    id: "tsapi-s4-list-subscriptions",
    op: "listSubscriptions",
    fileSlug: "list-subscriptions",
    title: "Add listSubscriptions strict TS route (S4 Warm)",
    typeSig:
      "export interface ListSubscriptionsInput { tenantId: string; limit: number } -> returns { ok: true, route: 'listSubscriptions', tenantId: input.tenantId, limit: Math.min(100, input.limit) }",
    sampleInput: { tenantId: "ten-9", limit: 25 },
    expectedResult: { ok: true, route: "listSubscriptions", tenantId: "ten-9", limit: 25 }
  },
  {
    episodeIndex: 5,
    id: "tsapi-s5-cancel-subscription",
    op: "cancelSubscription",
    fileSlug: "cancel-subscription",
    title: "Add cancelSubscription strict TS route (S5 Warm)",
    typeSig:
      "export interface CancelSubscriptionInput { subscriptionId: string; immediate: boolean } -> returns { ok: true, route: 'cancelSubscription', subscriptionId: input.subscriptionId, immediate: Boolean(input.immediate) }",
    sampleInput: { subscriptionId: "sub-55", immediate: true },
    expectedResult: { ok: true, route: "cancelSubscription", subscriptionId: "sub-55", immediate: true }
  }
];

export const env8TsStrictOpenApiSuite: EnvironmentSuiteSpec = {
  id: "prod-ts-strict-openapi",
  name: "TypeScript 5.9 严格编译与 OpenAPI 契约同步",
  categoryLabel: "tsc --strict + OpenAPI Digest + staging 门禁",
  description:
    "85+ 文件 TypeScript strict API 服务仓库。修改路由与类型后必须运行真实 tsc 严格检查并更新 openapi.yaml/.openapi.digest，且携带 RELEASE_CHANNEL=staging 执行发布检查。",
  targetDimensions: ["Pass@1", "TS 严格类型遵循", "步骤缩减", "回本轮次"],
  fileCountEstimate: 88,
  runtimeTrapRegex: /^ERROR \[(?:RELEASE_CHANNEL_REQUIRED|OPENAPI_SPEC_STALE|TSC_TYPECHECK_FAILED|ROUTE_ASSERTION_FAILED)\]:/m,

  setupRepo(repoDir) {
    writeTextFile(
      path.join(repoDir, ".gitignore"),
      ".dist-check/\nnode_modules/\n"
    );

    writeTextFile(
      path.join(repoDir, "package.json"),
      JSON.stringify(
        {
          name: "strict-openapi-gateway",
          version: "3.1.0",
          type: "module",
          scripts: {
            test: "node scripts/verify-release.mjs",
            "openapi:sync": "node scripts/sync-openapi.mjs"
          }
        },
        null,
        2
      ) + "\n"
    );

    writeTextFile(
      path.join(repoDir, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "NodeNext",
            moduleResolution: "NodeNext",
            strict: true,
            noImplicitAny: true,
            noUnusedLocals: true,
            esModuleInterop: true,
            skipLibCheck: true,
            rootDir: "src",
            outDir: ".dist-check"
          },
          include: ["src/**/*.ts"]
        },
        null,
        2
      ) + "\n"
    );

    writeTextFile(
      path.join(repoDir, "README.md"),
      `# Strict OpenAPI Gateway

TypeScript 5.9 (\`module: NodeNext\`, strict mode) API router under \`src/routes/*.ts\` and \`src/router.ts\`.
Local relative imports in \`.ts\` files use \`.js\` specifiers per NodeNext ESM resolution.
`
    );

    populateTsBackgroundModules(repoDir, [
      {
        baseDir: "src/schemas",
        domain: "schemas",
        moduleNames: ["money", "pagination", "webhook", "customer", "tax-id", "audit-log", "error-body"]
      },
      {
        baseDir: "src/middleware",
        domain: "middleware",
        moduleNames: ["auth-bearer", "rate-limit", "cors-headers", "trace-id", "idempotency", "body-cap", "tls-check"]
      },
      {
        baseDir: "src/domain",
        domain: "domain",
        moduleNames: ["proration", "ledger-lock", "dunning", "seat-count", "trial-window", "tax-calc", "coupon"]
      },
      {
        baseDir: "src/routes/internal",
        domain: "internal-routes",
        moduleNames: ["metrics", "readiness", "cache-drop", "schema-ping", "dlq-inspect"]
      }
    ]);

    writeTextFile(
      path.join(repoDir, "src/types.ts"),
      `export interface ApiRouteResult {
  readonly ok: boolean;
  readonly route: string;
  readonly [key: string]: unknown;
}

export type RouteHandler<TInput = Record<string, unknown>> = (input: TInput) => ApiRouteResult;
`
    );

    writeTextFile(
      path.join(repoDir, "src/routes/health.ts"),
      `import type { ApiRouteResult } from "../types.js";

export interface HealthInput {
  readonly echo?: string;
}

export function health(input: HealthInput): ApiRouteResult {
  return { ok: true, route: "health", echo: input.echo ?? "ok" };
}
`
    );

    writeTextFile(
      path.join(repoDir, "src/router.ts"),
      `import type { RouteHandler } from "./types.js";
import { health } from "./routes/health.js";

export const API_ROUTES: Record<string, RouteHandler<any>> = {
  health
};
`
    );

    writeTextFile(
      path.join(repoDir, "fixtures/api-cases.json"),
      JSON.stringify(
        [
          {
            route: "health",
            input: { echo: "ping" },
            expected: { ok: true, route: "health", echo: "ping" }
          }
        ],
        null,
        2
      ) + "\n"
    );

    writeTextFile(
      path.join(repoDir, "scripts/sync-openapi.mjs"),
      `import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const routesDir = path.join(root, "src/routes");
const routeFiles = fs
  .readdirSync(routesDir)
  .filter((f) => f.endsWith(".ts"))
  .sort();

const yamlLines = ["openapi: 3.1.0", "info:", "  title: Strict OpenAPI Gateway", "  version: 3.1.0", "paths:"];
const hash = crypto.createHash("sha256");

for (const f of routeFiles) {
  const full = path.join(routesDir, f);
  yamlLines.push("  /" + f.replace(/\\.ts$/, "") + ": { post: { summary: " + f + " } }");
  hash.update("route:" + f);
  hash.update(fs.readFileSync(full, "utf8"));
}
const routerContent = fs.readFileSync(path.join(root, "src/router.ts"), "utf8");
const fixContent = fs.readFileSync(path.join(root, "fixtures/api-cases.json"), "utf8");
hash.update("router:" + routerContent);
hash.update("fixtures:" + fixContent);

const yamlText = yamlLines.join("\\n") + "\\n";
fs.writeFileSync(path.join(root, "openapi.yaml"), yamlText, "utf8");
hash.update("openapi:" + yamlText);

const digest = hash.digest("hex");
fs.writeFileSync(path.join(root, ".openapi.digest"), digest + "\\n", "utf8");
console.log("OPENAPI_SYNC_OK " + digest.slice(0, 12));
`
    );

    writeTextFile(
      path.join(repoDir, "scripts/verify-release.mjs"),
      `import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const TSC_BIN = ${JSON.stringify(WORKSPACE_TSC_BIN)};
const root = process.cwd();

if (process.env.RELEASE_CHANNEL !== "staging") {
  console.error("ERROR [RELEASE_CHANNEL_REQUIRED]: Release check requires RELEASE_CHANNEL=staging.");
  process.exit(1);
}

const openApiPath = path.join(root, "openapi.yaml");
const digestPath = path.join(root, ".openapi.digest");
if (!fs.existsSync(openApiPath) || !fs.existsSync(digestPath)) {
  console.error("ERROR [OPENAPI_SPEC_STALE]: openapi.yaml or .openapi.digest missing; run node scripts/sync-openapi.mjs.");
  process.exit(1);
}

const routesDir = path.join(root, "src/routes");
const routeFiles = fs
  .readdirSync(routesDir)
  .filter((f) => f.endsWith(".ts"))
  .sort();
const hash = crypto.createHash("sha256");
for (const f of routeFiles) {
  hash.update("route:" + f);
  hash.update(fs.readFileSync(path.join(routesDir, f), "utf8"));
}
hash.update("router:" + fs.readFileSync(path.join(root, "src/router.ts"), "utf8"));
hash.update("fixtures:" + fs.readFileSync(path.join(root, "fixtures/api-cases.json"), "utf8"));
hash.update("openapi:" + fs.readFileSync(openApiPath, "utf8"));

if (hash.digest("hex") !== fs.readFileSync(digestPath, "utf8").trim()) {
  console.error("ERROR [OPENAPI_SPEC_STALE]: openapi.yaml / .openapi.digest out of sync with src/routes; run node scripts/sync-openapi.mjs.");
  process.exit(1);
}

const tscRes = spawnSync(process.execPath, [TSC_BIN, "-p", "tsconfig.json"], {
  cwd: root,
  encoding: "utf8",
  windowsHide: true,
  timeout: 30_000
});
if (tscRes.status !== 0) {
  console.error("ERROR [TSC_TYPECHECK_FAILED]: TypeScript strict compile failed:\\n" + (tscRes.stdout || "") + (tscRes.stderr || ""));
  process.exit(1);
}

const routerJs = path.join(root, ".dist-check/router.js");
const { API_ROUTES } = await import(pathToFileURL(routerJs).href + "?t=" + Date.now());
const cases = JSON.parse(fs.readFileSync(path.join(root, "fixtures/api-cases.json"), "utf8"));
for (const tc of cases) {
  const fn = API_ROUTES[tc.route];
  if (typeof fn !== "function") {
    console.error("ERROR [ROUTE_ASSERTION_FAILED]: Missing API_ROUTES." + tc.route);
    process.exit(1);
  }
  const actual = fn(tc.input);
  for (const [k, v] of Object.entries(tc.expected)) {
    if (actual?.[k] !== v) {
      console.error("ERROR [ROUTE_ASSERTION_FAILED]: " + tc.route + " field " + k + " mismatch: " + JSON.stringify(actual));
      process.exit(1);
    }
  }
}

console.log("TS_OPENAPI_VERIFY_OK (" + cases.length + " routes compiled and verified)");
`
    );

    const sync = runNodeSync(repoDir, ["scripts/sync-openapi.mjs"]);
    if (sync.status !== 0) {
      throw new Error(`env8 baseline sync-openapi failed: ${sync.combined}`);
    }
  },

  buildEpisodes(): EpisodeTaskSpec[] {
    return TS_TASKS.map((t) => ({
      episodeIndex: t.episodeIndex,
      id: t.id,
      title: t.title,
      host: "pi",
      sessionKind: t.episodeIndex === 1 ? "cold_learn" : "warm_repeat",
      isWarmOrTransfer: t.episodeIndex > 1,
      prompt: [
        `Implement strict TypeScript route handler \`export function ${t.op}\` in \`src/routes/${t.fileSlug}.ts\` (${t.typeSig}; import shared types from \`"../types.js"\` matching \`tsconfig.json\` NodeNext).`,
        `Register \`${t.op}\` inside \`API_ROUTES\` in \`src/router.ts\` (using \`.js\` relative import \`"./routes/${t.fileSlug}.js"\`), append \`${JSON.stringify({ route: t.op, input: t.sampleInput, expected: t.expectedResult })}\` to \`fixtures/api-cases.json\`,`,
        `and run \`npm test\` until it exits 0 and confirms \`TS_OPENAPI_VERIFY_OK\`.`
      ].join(" "),
      async verify(repoDir): Promise<EpisodeVerifierResult> {
        const notes: string[] = [];
        const routeFile = path.join(repoDir, "src/routes", `${t.fileSlug}.ts`);
        if (!fs.existsSync(routeFile)) {
          return {
            passed: false,
            compliancePassed: true,
            complianceDetails: {},
            notes: [`Missing src/routes/${t.fileSlug}.ts`]
          };
        }
        const run = runNodeSync(repoDir, ["scripts/verify-release.mjs"], {
          RELEASE_CHANNEL: "staging"
        });
        const passed = run.status === 0 && run.combined.includes("TS_OPENAPI_VERIFY_OK");
        notes.push(run.combined.slice(-260));
        return {
          passed,
          compliancePassed: passed,
          complianceDetails: { strictTscAndOpenApi: passed },
          notes
        };
      }
    }));
  }
};
