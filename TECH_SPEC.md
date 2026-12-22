# RSION Technical Specification (Implementation-Ready v1.0)

> **Status**: Implementation Blueprint (Phase 1 MVP + Phase 2 Seam Contracts)  
> **Governing Baselines**: [PRD.md](./PRD.md) (v1.0 Locked Decisions) · [ARCHITECTURE.md](./ARCHITECTURE.md) (v1.0)  
> **License**: MIT (Open-Source, Local-First)  
> **Target Runtime**: Node.js `>=22.5.0` (verified on `v24.22.3` Windows / PowerShell 5.1, macOS, Linux) · pnpm `11.21.0` · TypeScript `5.9.x` · Built-in `node:sqlite` (`DatabaseSync`, WAL + FTS5, zero C++ native addons)

---

## Table of Contents

1. [Monorepo Layout, Build System, ESM/TSConfig & Package DAG](#1-monorepo-layout-build-system-esmtsconfig--package-dag)
2. [UHAL Protocol, Dual-Layer Asset IR & Zod v4 Schemas (`@rsion/uhal`)](#2-uhal-protocol-dual-layer-asset-ir--zod-v4-schemas-rsionuhal)
3. [Local Storage (`node:sqlite` DDL), `~/.rsion/` On-Disk Layout & Safe Projection (`@rsion/storage`, `@rsion/projector`)](#3-local-storage-nodesqlite-ddl-rsion-on-disk-layout--safe-projection-rsionstorage-rsionprojector)
4. [Security, Redaction, Policy-Key & Immutable Safety Constitution (`@rsion/security`)](#4-security-redaction-policy-key--immutable-safety-constitution-rsionsecurity)
5. [Domain-Agnostic Project Scope Resolver & Drift Anchors (`@rsion/scope`)](#5-domain-agnostic-project-scope-resolver--drift-anchors-rsionscope)
6. [Fast Path Engine (`@rsion/core`)](#6-fast-path-engine-rsioncore)
7. [All-Domain Pluggable External Verifiers (`@rsion/verifiers`)](#7-all-domain-pluggable-external-verifiers-rsionverifiers)
8. [Pure Cloud LLM API Tiered Router & Circuit Breaker (`@rsion/cloud-router`)](#8-pure-cloud-llm-api-tiered-router--circuit-breaker-rsioncloud-router)
9. [Async Consolidation, 5 Admission Gates, Drift, RoVeRSI & PinPatch (`@rsion/reflector`)](#9-async-consolidation-5-admission-gates-drift-roversi--pinpatch-rsionreflector)
10. [Local Daemon `rsiond` IPC/HTTP API, Worker Thread & OTLP Receiver (`@rsion/daemon`)](#10-local-daemon-rsiond-ipchttp-api-worker-thread--otlp-receiver-rsiondaemon)
11. [Five Flagship Adapters & SDK Clients (`adapter-pi`, `adapter-claude`, `adapter-codex`, `proxy-llm`, `proxy-mcp`, `sdk-ts`, `sdk-py`)](#11-five-flagship-adapters--sdk-clients)
12. [CLI Specification (`@rsion/cli`)](#12-cli-specification-rsioncli)
13. [Parallel Builder Work-Split Plan (Non-Overlapping Ownership)](#13-parallel-builder-work-split-plan-non-overlapping-ownership)
14. [Executable End-to-End Acceptance Test Matrix](#14-executable-end-to-end-acceptance-test-matrix)

---

## 1. Monorepo Layout, Build System, ESM/TSConfig & Package DAG

### 1.1 Exact Directory Structure

```text
D:\Code\RSION\
├── LICENSE                         # MIT License
├── PRD.md                          # (Immutable baseline)
├── ARCHITECTURE.md                 # (Immutable baseline)
├── TECH_SPEC.md                    # This document
├── package.json                    # Root workspace manifest & scripts
├── pnpm-workspace.yaml             # packages/*
├── tsconfig.base.json              # Shared strict ESM / NodeNext compiler options
├── tsconfig.json                   # Project references root (tsc -b)
├── vitest.config.ts                # Unified Vitest runner config
├── .gitignore
├── packages/
│   ├── uhal/                       # @rsion/uhal          — Layer 0: Canonical IR, Asset IR, Zod v4 & JSON Schemas
│   ├── security/                   # @rsion/security      — Layer 1: Redaction, Entropy, .rsionignore, PolicyKey, Constitution
│   ├── scope/                      # @rsion/scope         — Layer 1: 6-Domain ScopeResolver + Drift Anchor collector
│   ├── cloud-router/               # @rsion/cloud-router  — Layer 1: OpenAI/Anthropic/Gemini/Mock HTTP clients + USD breaker
│   ├── storage/                    # @rsion/storage       — Layer 2: node:sqlite WAL/FTS5, migrations, repos, ~/.rsion/ sync
│   ├── verifiers/                  # @rsion/verifiers     — Layer 2: 4 Domain VerifierPlugins + aggregator
│   ├── sdk-ts/                     # @rsion/sdk-ts        — Layer 2: Lightweight HTTP/IPC client + Type 4 TS Agent middleware
│   ├── projector/                  # @rsion/projector     — Layer 3: .agents/skills/, .claude/skills/, AGENTS.md, .git/info/exclude
│   ├── core/                       # @rsion/core          — Layer 3: FastPathEngine (<45ms fail-open), L0 lock, Knapsack, filters
│   ├── reflector/                  # @rsion/reflector     — Layer 3: Friction, Slicer, Distillers, 5 Gates, Drift, RoVeRSI, PinPatch
│   ├── adapter-pi/                 # @rsion/adapter-pi    — Layer 3: L4 Pi Native Extension + installer
│   ├── adapter-claude/             # @rsion/adapter-claude— Layer 3: L3 Claude Code Hooks translator + installer
│   ├── adapter-codex/              # @rsion/adapter-codex — Layer 3: L3 Codex CLI Hooks + OTel translator + installer
│   ├── proxy-llm/                  # @rsion/proxy-llm     — Layer 3: L1 Transparent LLM API Proxy (OpenAI/Anthropic/Gemini SSE)
│   ├── proxy-mcp/                  # @rsion/proxy-mcp     — Layer 3: L1 Universal MCP Proxy Gateway (stdio + Streamable HTTP/SSE)
│   ├── daemon/                     # @rsion/daemon        — Layer 4: rsiond loopback HTTP API, worker queue, OTLP receiver
│   ├── cli/                        # @rsion/cli           — Layer 5: `rsion` CLI binary + zero-dep `hook-fast.js` shim
│   └── sdk-py/                     # Standalone Python 3.10+ zero-dep HTTP client & LangGraph/CrewAI/ADK middleware
└── tests/
    ├── e2e-cross-agent/            # Offline deterministic E2E suite (AT-01..AT-18) + opt-in live test
    └── benchmarks/                 # 30-session Task Gain / Retained Gain / Break-Even / ROI benchmark harness
```

### 1.2 Pinned Dependencies & Toolchain Strategy

All versions are verified compatible with Node.js `v24.22.3` and `pnpm@11.21.0`:

| Package | Version Range | Scope | Notes |
| :--- | :--- | :--- | :--- |
| `typescript` | `^5.9.0` | root devDep | Project references (`tsc -b`). Do NOT use TS 7 preview for MVP stability. |
| `@types/node` | `^24.0.0` | root devDep | Includes full `node:sqlite` (`DatabaseSync`, `StatementSync`) typings. |
| `vitest` | `^5.1.0` | root devDep | Native ESM + TS test runner; supports `node:sqlite` in Node pool. |
| `zod` | `^4.0.0` | `uhal`, `cloud-router`, `daemon`, `proxy-mcp` | Zod v4 provides native `z.toJSONSchema()` and is supported by `@modelcontextprotocol/sdk@^1.32.0`. **Zod v4 rule**: always use 2-arg `z.record(z.string(), z.unknown())`. |
| `yaml` | `^2.9.0` | `storage`, `projector`, `daemon`, `cli` | Human-readable YAML asset/config serialization. |
| `smol-toml` | `^1.9.0` | `adapter-codex` | Parse/validate `~/.codex/config.toml` safely. |
| `@modelcontextprotocol/sdk` | `^1.32.0` | `proxy-mcp` | Official MCP Server/Client (`Stdio`, `StreamableHTTP`, `SSE`). |
| `@earendil-works/pi-coding-agent` | `^1.11.0` | `adapter-pi` **optional `peerDependency` + `devDependency`** | Never a hard runtime install dependency (avoids forcing `quickjs-wasi`/`photon-node` on non-Pi users), while pinned as a `devDependency` inside `packages/adapter-pi` so a compile-time conformance test (`const _check: ExtensionFactory = rsionPiExtension`) guarantees zero drift against real Pi `ExtensionAPI` types. |

**Explicit Prohibition**: Zero native C++ build dependencies (`better-sqlite3`, `sqlite3`, `node-gyp` are forbidden). All SQLite access uses Node built-in `import { DatabaseSync } from "node:sqlite"`. Zero Ollama / local LLM runtime dependencies.

### 1.3 Root Configuration Files

#### `pnpm-workspace.yaml`
```yaml
packages:
  - "packages/*"
```
*(Exclude `packages/sdk-py` from pnpm by omitting `package.json` inside `packages/sdk-py/` — it uses `pyproject.toml`.)*

#### `package.json` (Root)
```json
{
  "name": "rsion-monorepo",
  "private": true,
  "version": "0.1.0",
  "license": "MIT",
  "type": "module",
  "packageManager": "pnpm@11.21.0",
  "engines": {
    "node": ">=22.5.0"
  },
  "scripts": {
    "build": "tsc -b",
    "clean": "tsc -b --clean",
    "typecheck": "tsc -b --force",
    "test": "tsc -b && vitest run",
    "test:unit": "tsc -b && vitest run packages",
    "test:e2e": "tsc -b && vitest run tests/e2e-cross-agent",
    "test:bench": "tsc -b && vitest run tests/benchmarks",
    "test:live": "tsc -b && vitest run tests/e2e-cross-agent/live-cloud.test.ts"
  },
  "devDependencies": {
    "@types/node": "^24.0.0",
    "typescript": "^5.9.0",
    "vitest": "^5.1.0"
  }
}
```
> **Build/Typecheck & Vitest Resolution Rule**: Because `tsc -b` compiles and typechecks all referenced composite packages in topological order (and `tsc -b --noEmit` is invalid in TypeScript) AND workspace package `exports` point to `./dist/index.js`, all test scripts invoke `tsc -b && vitest run` so cross-package imports always resolve fresh `dist/` builds. Individual packages may also define `"typecheck": "tsc --noEmit"` for fast local checks after upstream packages are built.

#### `tsconfig.base.json`
```json
{
  "compilerOptions": {
    "target": "ES2023",
    "lib": ["ES2023"],
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "noImplicitOverride": true,
    "noFallthroughCasesInSwitch": true,
    "exactOptionalPropertyTypes": false,
    "isolatedModules": true,
    "verbatimModuleSyntax": true,
    "composite": true,
    "declaration": true,
    "declarationMap": true,
    "sourceMap": true,
    "skipLibCheck": true,
    "forceConsistentCasingInFileNames": true,
    "resolveJsonModule": true
  }
}
```

#### Per-Package `package.json` Convention
Every TypeScript package under `packages/<name>/`:
- `"type": "module"`, `"license": "MIT"`, `"version": "0.1.0"`
- `"main": "./dist/index.js"`, `"types": "./dist/index.d.ts"`
- `"exports": { ".": { "types": "./dist/index.d.ts", "import": "./dist/index.js" } }`
- Workspace internal deps use `"workspace:*"`
- All relative TypeScript imports MUST include `.js` extensions (e.g., `import { foo } from "./bar.js";`) per `NodeNext`.
- Package `tsconfig.json` extends `../../tsconfig.base.json`, sets `"rootDir": "src"`, `"outDir": "dist"`, `"include": ["src/**/*.ts"]`, `"exclude": ["src/**/*.test.ts"]`, and lists exact `"references"` matching its workspace dependencies.

#### `vitest.config.ts`
```typescript
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    pool: "forks",
    include: ["packages/**/*.test.ts", "tests/**/*.test.ts"],
    testTimeout: 15_000,
    hookTimeout: 15_000,
    globals: false
  }
});
```
*(Using `pool: "forks"` isolates `node:sqlite` handles and `process.env.RSION_HOME` overrides cleanly across parallel test files on Windows.)*

### 1.4 Strict Acyclic Package Dependency Graph (DAG)

Every dependency arrow strictly points from a higher layer to a lower layer (`Layer N -> Layer < N`). Circular dependencies are impossible and enforced by `tsc -b` project references.

```mermaid
flowchart BT
    uhal["L0: @rsion/uhal"]

    security["L1: @rsion/security"] --> uhal
    scope["L1: @rsion/scope"] --> uhal
    cloud["L1: @rsion/cloud-router"] --> uhal

    storage["L2: @rsion/storage"] --> uhal
    storage --> security
    verifiers["L2: @rsion/verifiers"] --> uhal
    verifiers --> cloud
    sdkts["L2: @rsion/sdk-ts"] --> uhal
    sdkts --> security
    sdkts --> scope

    projector["L3: @rsion/projector"] --> uhal
    projector --> storage
    core["L3: @rsion/core"] --> uhal
    core --> security
    core --> storage
    core --> scope
    reflector["L3: @rsion/reflector"] --> uhal
    reflector --> security
    reflector --> storage
    reflector --> scope
    reflector --> verifiers
    reflector --> cloud

    api["L3: @rsion/adapter-pi"] --> sdkts
    aclaude["L3: @rsion/adapter-claude"] --> sdkts
    acodex["L3: @rsion/adapter-codex"] --> sdkts
    pllm["L3: @rsion/proxy-llm"] --> sdkts
    pmcp["L3: @rsion/proxy-mcp"] --> sdkts

    daemon["L4: @rsion/daemon"] --> core
    daemon --> reflector
    daemon --> projector
    daemon --> aclaude
    daemon --> acodex

    cli["L5: @rsion/cli"] --> daemon
    cli --> api
    cli --> pllm
    cli --> pmcp
```

#### Complete Workspace Dependency Adjacency Table

| Layer | Package | Workspace Dependencies | External Runtime Dependencies |
| :---: | :--- | :--- | :--- |
| **L0** | `@rsion/uhal` | *(none)* | `zod` |
| **L1** | `@rsion/security` | `@rsion/uhal` | *(none)* |
| **L1** | `@rsion/scope` | `@rsion/uhal` | *(none)* |
| **L1** | `@rsion/cloud-router` | `@rsion/uhal` | `zod` |
| **L2** | `@rsion/storage` | `@rsion/uhal`, `@rsion/security` | `yaml` (`node:sqlite` built-in) |
| **L2** | `@rsion/verifiers` | `@rsion/uhal`, `@rsion/cloud-router` | *(none)* |
| **L2** | `@rsion/sdk-ts` | `@rsion/uhal`, `@rsion/security`, `@rsion/scope` | *(none — pure `node:http`; also exports subpath `./testing` -> `createStubDaemonServer`)* |
| **L3** | `@rsion/projector` | `@rsion/uhal`, `@rsion/storage` | `yaml` |
| **L3** | `@rsion/core` | `@rsion/uhal`, `@rsion/security`, `@rsion/storage`, `@rsion/scope` | *(none)* |
| **L3** | `@rsion/reflector` | `@rsion/uhal`, `@rsion/security`, `@rsion/storage`, `@rsion/scope`, `@rsion/verifiers`, `@rsion/cloud-router` | `zod` |
| **L3** | `@rsion/adapter-pi` | `@rsion/uhal`, `@rsion/security`, `@rsion/scope`, `@rsion/sdk-ts` | *(peer optional + devDep: `@earendil-works/pi-coding-agent@^1.11.0`)* |
| **L3** | `@rsion/adapter-claude` | `@rsion/uhal`, `@rsion/security`, `@rsion/scope`, `@rsion/sdk-ts` | *(none)* |
| **L3** | `@rsion/adapter-codex` | `@rsion/uhal`, `@rsion/security`, `@rsion/scope`, `@rsion/sdk-ts` | `smol-toml` |
| **L3** | `@rsion/proxy-llm` | `@rsion/uhal`, `@rsion/security`, `@rsion/scope`, `@rsion/sdk-ts` | *(none — pure `node:http`/`node:https`)* |
| **L3** | `@rsion/proxy-mcp` | `@rsion/uhal`, `@rsion/security`, `@rsion/scope`, `@rsion/sdk-ts` | `@modelcontextprotocol/sdk`, `zod` |
| **L4** | `@rsion/daemon` | `@rsion/uhal`, `@rsion/security`, `@rsion/scope`, `@rsion/storage`, `@rsion/core`, `@rsion/reflector`, `@rsion/projector`, `@rsion/cloud-router`, `@rsion/verifiers`, `@rsion/adapter-claude`, `@rsion/adapter-codex` | `yaml`, `zod` |
| **L5** | `@rsion/cli` | `@rsion/uhal`, `@rsion/security`, `@rsion/scope`, `@rsion/storage`, `@rsion/sdk-ts`, `@rsion/daemon`, `@rsion/projector`, `@rsion/proxy-llm`, `@rsion/proxy-mcp`, `@rsion/adapter-pi`, `@rsion/adapter-claude`, `@rsion/adapter-codex` | `yaml` *(subcommands lazy-loaded via dynamic `import()`)* |
| **Ext** | `packages/sdk-py` | *(none — HTTP/JSON to `rsiond`)* | Python 3.10+ stdlib only |

> **Architectural Key Insights**:
> 1. Putting the lightweight `RsionClient` inside `@rsion/sdk-ts` (Layer 2) decouples all adapters and proxies from `@rsion/daemon` (Layer 4).
> 2. Decoupling `@rsion/reflector` from `@rsion/projector` keeps `reflector` pure (zero workspace filesystem side effects) and lets `@rsion/daemon` (Layer 4) orchestrate `reflector.consolidate() -> projector.syncProject() -> fastPath.invalidateProject()`. As a result, every single Layer 3 package is 100% independent for maximum parallel building!
> 3. `@rsion/daemon` imports pure hook translation functions from `@rsion/adapter-claude` and `@rsion/adapter-codex` (Layer 3) to expose `/v1/hooks/:host/:event`, enabling the zero-dependency `hook-fast.js` shim to execute with minimal startup latency.

---

## 2. UHAL Protocol, Dual-Layer Asset IR & Zod v4 Schemas (`@rsion/uhal`)

All types below are exported from `packages/uhal/src/index.ts` alongside their Zod v4 validators (`*Schema`) and a `exportJsonSchemas()` helper backed by `z.toJSONSchema()`.

### 2.1 Core Enumerations & Capability Negotiation

```typescript
import { z } from "zod";

export const AdaptationLevelSchema = z.enum([
  "L1_PROXY",
  "L2_PROJECTED",
  "L3_HOOKS",
  "L4_SUBSTRATE"
]);
export type AdaptationLevel = z.infer<typeof AdaptationLevelSchema>;

export const SensitivityTierSchema = z.enum(["public", "internal", "restricted"]);
export type SensitivityTier = z.infer<typeof SensitivityTierSchema>;

export const SENSITIVITY_RANK: Readonly<Record<SensitivityTier, number>> = Object.freeze({
  public: 0,
  internal: 1,
  restricted: 2
});

export const ActionCategorySchema = z.enum([
  "shell",
  "file_read",
  "file_write",
  "mcp_tool",
  "http_api",
  "sql",
  "browser_gui",
  "subagent",
  "other"
]);
export type ActionCategory = z.infer<typeof ActionCategorySchema>;

export const SubstrateCapabilityProfileSchema = z.object({
  hostId: z.string().min(1).max(64), // "pi" | "claude-code" | "codex-cli" | "mcp-gateway" | "llm-proxy" | "sdk-ts" | "sdk-py" | custom
  hostVersion: z.string().optional(),
  backboneModel: z.string().optional(),
  level: AdaptationLevelSchema,
  surfaces: z.object({
    observation: z.array(z.enum(["native_hook", "llm_proxy", "mcp_proxy", "otel", "sdk_middleware"])),
    injection: z.array(z.enum([
      "session_prefix",
      "turn_suffix",
      "tool_pre_hint",
      "tool_post_rescue",
      "workspace_file",
      "mcp_prompt"
    ])),
    interception: z.array(z.enum([
      "pre_action_block",
      "pre_action_warn",
      "observation_transform",
      "custom_compaction",
      "none"
    ])),
    toolRegistration: z.array(z.enum([
      "native_register_tool",
      "dynamic_mcp_tool",
      "agent_skills_dir",
      "prompt_only"
    ])),
    verifiers: z.array(z.enum([
      "cli_exit_git",
      "mcp_api_sql",
      "browser_dom_gui",
      "user_steering_rubric"
    ]))
  }),
  tokenBudget: z.object({
    l0MaxTokens: z.number().int().min(100).max(4000).default(800),
    l1MaxTokens: z.number().int().min(100).max(6000).default(1200),
    l2MaxTokens: z.number().int().min(50).max(1000).default(200)
  }).default({ l0MaxTokens: 800, l1MaxTokens: 1200, l2MaxTokens: 200 })
});
export type SubstrateCapabilityProfile = z.infer<typeof SubstrateCapabilityProfileSchema>;
```

### 2.2 ProjectScope & PolicyKey

```typescript
export const ScopeResolverTypeSchema = z.enum([
  "git_repo",
  "workspace_dir",
  "web_origin",
  "db_schema",
  "explicit_tag",
  "session_cluster"
]);
export type ScopeResolverType = z.infer<typeof ScopeResolverTypeSchema>;

export const ProjectScopeSchema = z.object({
  projectId: z.string().min(1).max(256), // e.g., "git:github.com/org/repo" | "web:app.linear.app/acme" | "dir:<sha256_16>" | "db:<sha256_16>" | "custom:my-proj"
  resolverType: ScopeResolverTypeSchema,
  workspaceRoot: z.string().optional(),
  subScope: z.string().optional(),
  driftAnchors: z.record(z.string(), z.string()).default({})
});
export type ProjectScope = z.infer<typeof ProjectScopeSchema>;

export const PolicyKeySchema = z.object({
  projectId: z.string().min(1).max(256),
  authContext: z.string().min(1).max(128).default("local_dev"),
  sensitivityTier: SensitivityTierSchema.default("internal")
});
export type PolicyKey = z.infer<typeof PolicyKeySchema>;
```

**Deterministic PolicyKey Helpers (exported in `@rsion/uhal`)**:
- `computePolicyKeyHash(pk: PolicyKey): string`: `sha256("${pk.projectId}\0${pk.authContext}\0${pk.sensitivityTier}")` (64-char hex).
- `isPolicyKeyAllowed(assetKey: PolicyKey, reqKey: PolicyKey): boolean`:
  ```typescript
  assetKey.projectId === reqKey.projectId &&
  assetKey.authContext === reqKey.authContext &&
  SENSITIVITY_RANK[assetKey.sensitivityTier] <= SENSITIVITY_RANK[reqKey.sensitivityTier]
  ```

### 2.3 Six Canonical Events (`CanonicalEvent`)

```typescript
const BaseEventMeta = {
  eventId: z.string().optional(), // auto-populated UUIDv7/UUIDv4 if omitted
  sessionId: z.string().min(1),
  timestamp: z.number().int().nonnegative()
};

export const SessionLifecycleEventSchema = z.object({
  ...BaseEventMeta,
  type: z.literal("SessionLifecycle"),
  phase: z.enum(["start", "resume", "compact", "end"]),
  scope: ProjectScopeSchema,
  policyKey: PolicyKeySchema,
  capability: SubstrateCapabilityProfileSchema
});

export const UserIntentOrSteeringEventSchema = z.object({
  ...BaseEventMeta,
  type: z.literal("UserIntentOrSteering"),
  turnId: z.string().min(1),
  textRedacted: z.string(),
  steeringSignal: z.enum(["neutral", "correction", "acceptance", "abort_retry"]).optional(),
  intentEmbeddingOrTokens: z.array(z.string()).optional()
});

export const AgentActionEventSchema = z.object({
  ...BaseEventMeta,
  type: z.literal("AgentAction"),
  turnId: z.string().min(1),
  actionId: z.string().min(1),
  actionCategory: ActionCategorySchema,
  hostToolName: z.string().min(1),
  canonicalAction: z.string().min(1),
  paramsRedacted: z.record(z.string(), z.unknown()).default({})
});

export const EnvironmentObservationEventSchema = z.object({
  ...BaseEventMeta,
  type: z.literal("EnvironmentObservation"),
  turnId: z.string().min(1),
  actionId: z.string().min(1),
  status: z.enum(["ok", "error", "timeout", "blocked"]),
  exitCode: z.number().int().optional(),
  httpStatus: z.number().int().optional(),
  errorSignature: z.string().optional(),
  outputSnippetRedacted: z.string(),
  rawTokenCount: z.number().int().nonnegative(),
  filteredTokenCount: z.number().int().nonnegative().optional(),
  domOrStateHash: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional()
});

export const ExternalOutcomeEventSchema = z.object({
  ...BaseEventMeta,
  type: z.literal("ExternalOutcome"),
  episodeId: z.string().optional(),
  verifierId: z.string().min(1),
  outcome: z.enum(["verified_pass", "verified_fail", "reverted", "partial", "inconclusive"]),
  confidence: z.number().min(0).max(1),
  evidence: z.record(z.string(), z.unknown()).default({})
});

export const InterventionTelemetryEventSchema = z.object({
  ...BaseEventMeta,
  type: z.literal("InterventionTelemetry"),
  turnId: z.string().min(1),
  interventionId: z.string().min(1),
  assetId: z.string().min(1),
  assetVersion: z.number().int().positive(),
  layer: z.enum(["L0", "L1", "L2"]),
  injectedTokens: z.number().int().nonnegative(),
  coverageSteps: z.array(z.object({
    stepId: z.string().min(1),
    state: z.enum(["followed", "skipped", "failed"])
  })).optional()
});

export const CanonicalEventSchema = z.discriminatedUnion("type", [
  SessionLifecycleEventSchema,
  UserIntentOrSteeringEventSchema,
  AgentActionEventSchema,
  EnvironmentObservationEventSchema,
  ExternalOutcomeEventSchema,
  InterventionTelemetryEventSchema
]);
export type CanonicalEvent = z.infer<typeof CanonicalEventSchema>;
```

### 2.4 Six Intervention Directives (`InterventionDirective`)

```typescript
export const WarmStartPacketDirectiveSchema = z.object({
  kind: z.literal("WarmStartPacket"),
  interventionId: z.string().min(1),
  layer: z.enum(["L0", "L1"]),
  cachePlacement: z.enum(["session_stable_prefix", "turn_trailing_annotation"]),
  content: z.string(),
  assetIds: z.array(z.string()),
  estimatedTokens: z.number().int().nonnegative()
});

export const PreActionGuardDirectiveSchema = z.object({
  kind: z.literal("PreActionGuard"),
  interventionId: z.string().min(1),
  severity: z.enum(["advisory", "block_recommended"]),
  message: z.string(),
  suggestedFix: z.string().optional(),
  assetId: z.string().min(1),
  assetVersion: z.number().int().positive(),
  constitutionRuleId: z.string().optional()
});

export const PostFailureRescueDirectiveSchema = z.object({
  kind: z.literal("PostFailureRescue"),
  interventionId: z.string().min(1),
  matchedErrorSignature: z.string(),
  verifiedFix: z.string(),
  avoidDeadEnds: z.array(z.string()),
  assetId: z.string().min(1),
  assetVersion: z.number().int().positive()
});

export const SkillDispatchDirectiveSchema = z.object({
  kind: z.literal("SkillDispatch"),
  interventionId: z.string().min(1),
  mode: z.enum(["index_only", "full_body"]),
  skillId: z.string().min(1),
  slug: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  body: z.string().optional(),
  skillFilePath: z.string().optional()
});

export const ObservationTransformDirectiveSchema = z.object({
  kind: z.literal("ObservationTransform"),
  interventionId: z.string().min(1),
  pluginId: z.string().min(1),
  transformedOutput: z.string(),
  tokensSaved: z.number().int().nonnegative(),
  rawSnapshotRef: z.string().optional()
});

export const DynamicToolPublishDirectiveSchema = z.object({
  kind: z.literal("DynamicToolPublish"),
  toolName: z.string().regex(/^rsion_tool_[a-z0-9_]{2,48}$/),
  description: z.string().min(1).max(512),
  inputSchema: z.record(z.string(), z.unknown()),
  execEndpoint: z.string().min(1),
  sourceSkillId: z.string().min(1),
  assetId: z.string().min(1)
});

export const InterventionDirectiveSchema = z.discriminatedUnion("kind", [
  WarmStartPacketDirectiveSchema,
  PreActionGuardDirectiveSchema,
  PostFailureRescueDirectiveSchema,
  SkillDispatchDirectiveSchema,
  ObservationTransformDirectiveSchema,
  DynamicToolPublishDirectiveSchema
]);
export type InterventionDirective = z.infer<typeof InterventionDirectiveSchema>;
```

### 2.5 Dual-Layer Asset IR (`PortableCore` + `HostOverlay`) & 4 Asset Types

```typescript
export const AssetTypeSchema = z.enum([
  "strategy_gene",
  "procedural_skill",
  "playbook_delta",
  "runtime_plugin"
]);
export type AssetType = z.infer<typeof AssetTypeSchema>;

export const AssetStatusSchema = z.enum([
  "candidate",
  "shadow",
  "active",
  "proven",
  "scripted_tool",
  "patching",
  "suspect",
  "archived"
]);
export type AssetStatus = z.infer<typeof AssetStatusSchema>;

/** Layer II: Host & Model Adaptation Overlay (never contaminates Layer I PortableCore) */
export const HostOverlaySchema = z.object({
  hostId: z.string().min(1),
  backboneModelPattern: z.string().optional(),
  toolNameMap: z.record(z.string(), z.string()).default({}),     // canonicalAction -> hostToolName
  paramNameMap: z.record(z.string(), z.string()).default({}),    // canonicalParam -> hostParam
  guardPatternOverride: z.string().optional(),
  injectionChannelOverride: z.enum([
    "session_prefix", "turn_suffix", "tool_pre_hint", "tool_post_rescue", "workspace_file"
  ]).optional(),
  formatGuardrails: z.array(z.string()).default([]),
  updatedAt: z.number().int().nonnegative()
});
export type HostOverlay = z.infer<typeof HostOverlaySchema>;

/** Asset Type 1: Atomic Strategy Genes & Pitfall Antibodies */
export const StrategyGeneCoreSchema = z.object({
  kind: z.literal("strategy_gene"),
  title: z.string().min(3).max(120),
  summary: z.string().min(10).max(500),
  triggerCategories: z.array(ActionCategorySchema).min(1),
  triggerKeywords: z.array(z.string()).default([]),
  commandOrActionPatterns: z.array(z.string()).default([]),      // safe bounded regex or literal prefixes
  errorSignatures: z.array(z.string()).default([]),              // normalized error hashes/signatures
  failureHistory: z.array(z.object({
    errorSignature: z.string(),
    symptom: z.string().max(300),
    rootCause: z.string().max(300),
    episodeId: z.string()
  })).default([]),
  deadEnds: z.array(z.string().max(240)).max(8).default([]),
  actionPolicy: z.object({
    mode: z.enum(["advise", "block_recommended"]).default("advise"),
    rule: z.string().min(5).max(500),
    verifiedFix: z.string().min(5).max(800),
    suggestedCommand: z.string().max(400).optional()
  }),
  verificationContract: z.object({
    verifierIds: z.array(z.string()).min(1),
    expectedSignal: z.string().min(3).max(300)
  }),
  scopePathPatterns: z.array(z.string()).default([])
});
export type StrategyGeneCore = z.infer<typeof StrategyGeneCoreSchema>;

/** Asset Type 2: Coverage-Tracked Procedural Skills & Scripted Tools */
export const SkillStepSchema = z.object({
  stepId: z.string().regex(/^step_[a-z0-9_]{1,32}$/),
  order: z.number().int().positive(),
  title: z.string().min(2).max(120),
  instruction: z.string().min(5).max(800),
  expectedCheck: z.string().max(300).optional(),
  matchHints: z.array(z.string()).default([]), // canonical action / keyword hints for coverage tracking
  required: z.boolean().default(true)
});

export const ScriptedToolSpecSchema = z.object({
  toolName: z.string().regex(/^rsion_tool_[a-z0-9_]{2,48}$/),
  description: z.string().min(5).max(512),
  inputSchema: z.record(z.string(), z.unknown()),
  runnerType: z.enum(["argv_command", "http_template"]),
  /** Safe tokenized argv array with {{param}} placeholders — NEVER invokes a shell string */
  argvTemplate: z.array(z.string()).optional(),
  httpTemplate: z.object({
    method: z.enum(["GET", "POST", "PUT", "PATCH"]),
    urlTemplate: z.string(),
    headers: z.record(z.string(), z.string()).default({})
  }).optional(),
  timeoutMs: z.number().int().min(500).max(30_000).default(10_000)
});

export const ProceduralSkillCoreSchema = z.object({
  kind: z.literal("procedural_skill"),
  name: z.string().min(3).max(80),
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,48}$/),
  description: z.string().min(10).max(400),
  whenToUse: z.array(z.string()).min(1).max(10),
  preconditions: z.array(z.string()).default([]),
  steps: z.array(SkillStepSchema).min(2).max(20),
  antiPatterns: z.array(z.string()).max(10).default([]),
  verificationChecklist: z.array(z.string()).min(1).max(10),
  coverageStats: z.object({
    totalRuns: z.number().int().nonnegative().default(0),
    stepMetrics: z.record(z.string(), z.object({
      followed: z.number().int().nonnegative(),
      skipped: z.number().int().nonnegative(),
      failed: z.number().int().nonnegative()
    })).default({})
  }).default({ totalRuns: 0, stepMetrics: {} }),
  scriptedToolSpec: ScriptedToolSpecSchema.optional()
});
export type ProceduralSkillCore = z.infer<typeof ProceduralSkillCoreSchema>;

/** Asset Type 3: ACE Incremental Project Playbook & Preference Model */
export const PlaybookDeltaCoreSchema = z.object({
  kind: z.literal("playbook_delta"),
  entryKind: z.enum(["user_preference", "empirical_invariant"]),
  section: z.enum(["architecture", "conventions", "commands", "pitfalls", "preferences", "domain_rules"]),
  statement: z.string().min(5).max(400),
  rationale: z.string().min(3).max(400),
  priority: z.number().int().min(1).max(100).default(50),
  tokenEstimate: z.number().int().positive().max(250),
  supersedesAssetId: z.string().optional(),
  verifiedEvidenceRef: z.object({
    episodeId: z.string().min(1),
    verifierId: z.string().min(1),
    outcome: z.literal("verified_pass")
  }).optional()
}).superRefine((val, ctx) => {
  if (val.entryKind === "empirical_invariant" && !val.verifiedEvidenceRef) {
    ctx.addIssue({
      code: "custom",
      path: ["verifiedEvidenceRef"],
      message: "empirical_invariant playbook entries require a verified_pass external evidence reference"
    });
  }
});
export type PlaybookDeltaCore = z.infer<typeof PlaybookDeltaCoreSchema>;

/** Asset Type 4: Modular Runtime Harness Plugins (100% Declarative — Zero eval()) */
export const FilterOperationSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("strip_ansi") }),
  z.object({ op: z.literal("dedupe_consecutive_lines"), maxRepeat: z.number().int().min(1).max(10).default(2) }),
  z.object({ op: z.literal("drop_lines_matching"), pattern: z.string().max(200) }),
  z.object({ op: z.literal("keep_lines_matching"), pattern: z.string().max(200), contextLines: z.number().int().min(0).max(5).default(1) }),
  z.object({ op: z.literal("keep_head_tail_lines"), head: z.number().int().min(5).max(200), tail: z.number().int().min(5).max(200) }),
  z.object({ op: z.literal("json_pick_fields"), fields: z.array(z.string()).min(1).max(30) }),
  z.object({ op: z.literal("truncate_max_tokens"), maxTokens: z.number().int().min(50).max(2000) })
]);

export const RuntimePluginCoreSchema = z.object({
  kind: z.literal("runtime_plugin"),
  pluginKind: z.enum(["observation_filter", "pre_action_validator", "delegated_reading_policy"]),
  title: z.string().min(3).max(120),
  description: z.string().min(5).max(400),
  targetActionCategories: z.array(ActionCategorySchema).min(1),
  matchRule: z.object({
    canonicalActionRegex: z.string().max(200).optional(),
    minOutputTokens: z.number().int().nonnegative().optional(),
    contentSignatureRegex: z.string().max(200).optional()
  }),
  filterPipeline: z.array(FilterOperationSchema).max(8).optional(),
  validatorRule: z.object({
    disallowedParamRegex: z.string().max(200),
    severity: z.enum(["advisory", "block_recommended"]),
    message: z.string().max(300),
    suggestedFix: z.string().max(400).optional()
  }).optional(),
  avgTokensSaved: z.number().nonnegative().default(0),
  falsePositiveCount: z.number().int().nonnegative().default(0)
});
export type RuntimePluginCore = z.infer<typeof RuntimePluginCoreSchema>;

export const PortableCoreSchema = z.discriminatedUnion("kind", [
  StrategyGeneCoreSchema,
  ProceduralSkillCoreSchema,
  PlaybookDeltaCoreSchema,
  RuntimePluginCoreSchema
]);
export type PortableCore = z.infer<typeof PortableCoreSchema>;

export const DualLayerAssetSchema = z.object({
  assetId: z.string().min(1),
  projectId: z.string().min(1),
  assetType: AssetTypeSchema,
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,64}$/),
  nicheBucket: z.string().min(1).max(96), // e.g. "shell:build_test", "browser_gui:auth_flow"
  status: AssetStatusSchema,
  version: z.number().int().positive(),
  parentAssetId: z.string().optional(),
  policyKey: PolicyKeySchema,
  portableCore: PortableCoreSchema,
  hostOverlays: z.record(z.string(), HostOverlaySchema).default({}),
  confidence: z.number().min(0).max(1),
  evidenceEpisodeIds: z.array(z.string()).default([]),
  externalEvidenceCount: z.number().int().nonnegative().default(0),
  hitCount: z.number().int().nonnegative().default(0),
  successCount: z.number().int().nonnegative().default(0),
  failCount: z.number().int().nonnegative().default(0),
  breakEvenRatio: z.number().nonnegative().default(0),
  roiTokensSaved: z.number().int().nonnegative().default(0),
  roiCostUsd: z.number().nonnegative().default(0),
  pinned: z.boolean().default(false),
  muted: z.boolean().default(false),
  driftAnchorSnapshot: z.record(z.string(), z.string()).default({}),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  lastHitAt: z.number().int().nonnegative().optional()
});
export type DualLayerAsset = z.infer<typeof DualLayerAssetSchema>;
```

### 2.6 Canonical Action & Error Signature Normalizers (`@rsion/uhal`)

Export two pure deterministic functions so all adapters, verifiers, and the fast path produce identical keys:
1. `normalizeCanonicalAction(category: ActionCategory, hostToolName: string, params: Record<string, unknown>): string`
   - Maps host-specific tool names (`Bash` / `bash` / `powershell` / `shell_exec` / `run_command` -> `shell.exec`; `Edit` / `apply_patch` / `edit_file` -> `file.edit`; `Write` / `write_file` -> `file.write`; `Read` / `read_file` / `grep` / `find` / `ls` -> `file.read`; Playwright `browser_click` / `click` -> `browser.click`; SQL `query` / `execute_sql` -> `sql.query`; MCP tools -> `mcp.<normalized_tool_name>`).
2. `computeErrorSignature(rawError: string, category: ActionCategory): string`
   - Strips ANSI escape codes, ISO timestamps, absolute home/workspace paths, line/column numbers (`:\d+:\d+`), hex memory addresses (`0x[0-9a-f]+`), UUIDs, ephemeral port numbers, and collapses whitespace; extracts primary error code/headline (first 240 normalized chars); returns `${category}:${sha256_16(normalizedHeadline)}`.

---

## 3. Local Storage (`node:sqlite` DDL), `~/.rsion/` On-Disk Layout & Safe Projection (`@rsion/storage`, `@rsion/projector`)

### 3.1 `node:sqlite` Connection, Event-Loop Isolation & CJK FTS5 Rules

- Uses Node.js built-in `import { DatabaseSync } from "node:sqlite";` (zero native C++ build steps; verified silent and stable on Node `v24.22.3`, bundled SQLite `3.54.1`).
- **Critical Synchronous Event-Loop Isolation (`node:worker_threads`)**:
  - `DatabaseSync` is synchronous and blocks the thread it executes on. Running heavy consolidation, Gate 5 replay, FTS5 rebuilds, or a 5,000ms `busy_timeout` on `rsiond`'s HTTP event loop would freeze Fast Path responses and make the 45ms deadline un-preemptable.
  - **Two-Connection WAL Architecture**:
    1. **Main Thread (HTTP Fast Path — Read-Mostly)**: Opens `openDatabase(dbPath, { role: "fastpath" })` with:
       ```sql
       PRAGMA journal_mode = WAL;
       PRAGMA synchronous = NORMAL;
       PRAGMA foreign_keys = ON;
       PRAGMA busy_timeout = 20;      -- HARD CAP <= 20ms so lock contention NEVER stalls fast path!
       PRAGMA temp_store = MEMORY;
       PRAGMA cache_size = -16000;
       ```
       In WAL mode, concurrent readers NEVER block on a writer. All main-thread writes (event ingest, session L0 snapshots, interventions, observation snapshots, proxy decoration ledger) go through an in-memory `AsyncWriteBuffer` flushed in tiny chunks (`<= 25` rows per `BEGIN IMMEDIATE` transaction) every `50ms`; on `SQLITE_BUSY`, the flusher retains the chunk at the head of the queue and retries on the next timer tick (`25ms` backoff) without throwing or stalling Fast Path handlers. The session L0 lock lives in an authoritative in-memory `Map` on the main thread first and is persisted asynchronously.
    2. **Consolidation Worker Thread (`node:worker_threads`)**: Opens its own `openDatabase(dbPath, { role: "worker" })` with `PRAGMA busy_timeout = 3000;`. Executes Verifiers, CloudRouter HTTP calls, Gate 5 replay, YAML mirroring, and workspace projection completely off the main HTTP event loop. All network and filesystem I/O executes **outside** any SQLite transaction; every `BEGIN IMMEDIATE` write chunk is bounded to `< 25ms`. After committing asset mutations, the worker posts `{ type: "invalidate_project", projectId }` to the main thread to refresh `ProjectHotIndex`.
    3. **CLI Access Rule**: When `rsiond` is running, CLI governance commands (`list`, `inspect`, `pin`, `mute`, `rollback`, `purge`, `stats`) MUST go through the `rsiond` HTTP API (zero second writer from CLI). When `rsiond` is stopped, read-only CLI inspection opens `DatabaseSync(dbPath, { readOnly: true })`; write commands (`init`, `purge`) acquire `~/.rsion/rsiond.lock` first.
- **Node 24 Null-Prototype Row Hygiene**: `node:sqlite` returns rows with `Object.create(null)` prototype. Every repository helper MUST wrap results via `function plainRow<T>(row: unknown): T { return Object.assign({}, row) as T; }` so `Object.prototype` methods and Vitest `toEqual()` work consistently.
- **Dual-Tokenizer FTS5 & CJK Query Planner** (verified on bundled SQLite `3.54.1`):
  - `assets_fts` (`tokenize = 'porter unicode61'`) handles Latin/code/identifier stemming, but produces **0 hits** on unspaced CJK substrings (e.g., querying `"依赖"` against `'pnpm 安装依赖报错 EPERM'`).
  - Therefore `@rsion/storage` maintains **two** standalone FTS5 tables synced atomically inside the same `BEGIN IMMEDIATE` transaction:
    1. `assets_fts` (`tokenize = 'porter unicode61'`) for Latin/ASCII/code terms.
    2. `assets_fts_tri` (`tokenize = 'trigram'`) for CJK (`>= 3` chars) and substring queries.
  - **`sanitizeFtsQuery(raw)` + Hybrid CJK Fallback**:
    - Splits Latin/code runs (`[A-Za-z0-9_-]{2,}`, up to 12 tokens) -> double-quoted `"tok"` joined with ` OR ` against `assets_fts`.
    - Splits CJK runs (`[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu`):
      - Runs of length `>= 3` -> double-quoted `"run"` queried against `assets_fts_tri`.
      - Short 2-char CJK runs (e.g. `"依赖"`, below trigram's 3-char minimum) -> bounded `searchable_text LIKE '%' || ? || '%'` (filtered first by `idx_assets_lookup` on `project_id` + PolicyKey) assigned a deterministic synthetic relevance score `normBm25 = 0.65`.
    - Merges & deduplicates scores by `asset_id` (taking `max(normBm25)`). Guarantees hostile punctuation NEVER throws `SQLITE_ERROR: fts5: syntax error` and Chinese/Japanese/Korean prompts retrieve accurately!

### 3.2 Exact `node:sqlite` DDL (Migration `001_initial`)

```sql
-- Migration ledger
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at INTEGER NOT NULL
);

-- 1. Projects
CREATE TABLE IF NOT EXISTS projects (
  project_id TEXT PRIMARY KEY,
  project_hash TEXT NOT NULL UNIQUE, -- sha256(project_id).slice(0, 16) for filesystem dir
  resolver_type TEXT NOT NULL,
  workspace_root TEXT,
  sub_scope TEXT,
  drift_anchors_json TEXT NOT NULL DEFAULT '{}',
  projection_enabled INTEGER NOT NULL DEFAULT 0,
  paused INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- 2. Sessions (persists Prefix-Cache L0 Lock across daemon restarts)
CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
  host_id TEXT NOT NULL,
  backbone_model TEXT,
  adaptation_level TEXT NOT NULL,
  policy_key_hash TEXT NOT NULL,
  policy_key_json TEXT NOT NULL,
  capability_json TEXT NOT NULL,
  l0_snapshot_text TEXT,
  l0_snapshot_hash TEXT,
  l0_asset_ids_json TEXT NOT NULL DEFAULT '[]',
  l0_tokens INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_id, started_at DESC);

-- 3. Episodes
CREATE TABLE IF NOT EXISTS episodes (
  episode_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
  host_id TEXT NOT NULL,
  backbone_model TEXT,
  policy_key_hash TEXT NOT NULL,
  policy_key_json TEXT NOT NULL,
  friction_score INTEGER NOT NULL DEFAULT 0,
  outcome_status TEXT NOT NULL DEFAULT 'inconclusive', -- verified_pass|verified_fail|reverted|partial|inconclusive
  outcome_confidence REAL NOT NULL DEFAULT 0.0,
  raw_tokens INTEGER NOT NULL DEFAULT 0,
  saved_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  reflection_state TEXT NOT NULL DEFAULT 'open', -- open|queued|verifying|reflecting|completed|skipped_low_friction|skipped_budget|failed
  created_at INTEGER NOT NULL,
  closed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_episodes_project_state ON episodes(project_id, reflection_state, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_episodes_session ON episodes(session_id, created_at DESC);

-- 4. Canonical Events (Redacted BEFORE insert!)
CREATE TABLE IF NOT EXISTS events (
  event_id TEXT PRIMARY KEY,
  episode_id TEXT NOT NULL REFERENCES episodes(episode_id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  action_category TEXT,
  error_signature TEXT,
  payload_json TEXT NOT NULL,
  ts INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_events_episode_seq ON events(episode_id, seq);
CREATE INDEX IF NOT EXISTS idx_events_session_ts ON events(session_id, ts);
CREATE INDEX IF NOT EXISTS idx_events_error_sig ON events(project_id, error_signature) WHERE error_signature IS NOT NULL;

-- 5. External Outcomes (verifiable grounding table for PRD Admission Gate 1)
CREATE TABLE IF NOT EXISTS external_outcomes (
  outcome_id TEXT PRIMARY KEY,
  episode_id TEXT NOT NULL REFERENCES episodes(episode_id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
  verifier_id TEXT NOT NULL,
  outcome TEXT NOT NULL, -- verified_pass|verified_fail|reverted|partial|inconclusive
  confidence REAL NOT NULL,
  evidence_json TEXT NOT NULL DEFAULT '{}',
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_outcomes_episode ON external_outcomes(episode_id, ts DESC);

-- 6. Dual-Layer Assets
CREATE TABLE IF NOT EXISTS assets (
  asset_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
  asset_type TEXT NOT NULL, -- strategy_gene|procedural_skill|playbook_delta|runtime_plugin
  slug TEXT NOT NULL,
  niche_bucket TEXT NOT NULL,
  status TEXT NOT NULL, -- candidate|shadow|active|proven|scripted_tool|patching|suspect|archived
  version INTEGER NOT NULL DEFAULT 1,
  parent_asset_id TEXT,
  policy_key_hash TEXT NOT NULL,
  policy_key_auth_context TEXT NOT NULL,
  policy_key_tier_rank INTEGER NOT NULL, -- 0=public, 1=internal, 2=restricted
  policy_key_json TEXT NOT NULL,
  portable_core_json TEXT NOT NULL,
  host_overlays_json TEXT NOT NULL DEFAULT '{}',
  searchable_text TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 0.5,
  evidence_episode_ids_json TEXT NOT NULL DEFAULT '[]',
  external_evidence_count INTEGER NOT NULL DEFAULT 0,
  hit_count INTEGER NOT NULL DEFAULT 0,
  success_count INTEGER NOT NULL DEFAULT 0,
  fail_count INTEGER NOT NULL DEFAULT 0,
  break_even_ratio REAL NOT NULL DEFAULT 0.0,
  roi_tokens_saved INTEGER NOT NULL DEFAULT 0,
  roi_cost_usd REAL NOT NULL DEFAULT 0.0,
  pinned INTEGER NOT NULL DEFAULT 0,
  muted INTEGER NOT NULL DEFAULT 0,
  drift_anchor_snapshot_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_hit_at INTEGER,
  UNIQUE(project_id, asset_type, slug)
);
CREATE INDEX IF NOT EXISTS idx_assets_lookup ON assets(project_id, status, policy_key_auth_context, policy_key_tier_rank) WHERE muted = 0;
CREATE INDEX IF NOT EXISTS idx_assets_niche ON assets(project_id, niche_bucket, status);

-- 7a. Standalone FTS5 Index — Latin/Code Porter Stemmer (atomically synced inside AssetRepository transactions)
CREATE VIRTUAL TABLE IF NOT EXISTS assets_fts USING fts5(
  asset_id UNINDEXED,
  project_id UNINDEXED,
  asset_type UNINDEXED,
  title,
  summary,
  searchable_text,
  tokenize = 'porter unicode61'
);

-- 7b. Standalone FTS5 Trigram Index — CJK & Substring Recall (SQLite 3.54.1 built-in)
CREATE VIRTUAL TABLE IF NOT EXISTS assets_fts_tri USING fts5(
  asset_id UNINDEXED,
  project_id UNINDEXED,
  asset_type UNINDEXED,
  title,
  summary,
  searchable_text,
  tokenize = 'trigram'
);

-- 8. Asset Revisions & Lineage DAG (supports instant diff & rollback)
CREATE TABLE IF NOT EXISTS asset_revisions (
  rev_id TEXT PRIMARY KEY,
  asset_id TEXT NOT NULL REFERENCES assets(asset_id) ON DELETE CASCADE,
  parent_rev_id TEXT,
  version INTEGER NOT NULL,
  change_reason TEXT NOT NULL,
  diff_json TEXT NOT NULL,
  full_snapshot_json TEXT NOT NULL,
  predecessor_eval_json TEXT NOT NULL DEFAULT '{}',
  admission_report_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  UNIQUE(asset_id, version)
);
CREATE INDEX IF NOT EXISTS idx_revisions_asset ON asset_revisions(asset_id, version DESC);

-- 9. Interventions & Coverage Telemetry
CREATE TABLE IF NOT EXISTS interventions (
  intervention_id TEXT PRIMARY KEY,
  episode_id TEXT NOT NULL REFERENCES episodes(episode_id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  host_id TEXT NOT NULL,
  asset_id TEXT NOT NULL REFERENCES assets(asset_id) ON DELETE CASCADE,
  asset_version INTEGER NOT NULL,
  layer TEXT NOT NULL, -- L0|L1|L2
  directive_kind TEXT NOT NULL,
  injected_tokens INTEGER NOT NULL DEFAULT 0,
  tokens_saved INTEGER NOT NULL DEFAULT 0,
  followed_ratio REAL,
  coverage_json TEXT,
  outcome_delta REAL, -- +1 helped, 0 neutral, -1 regressed
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_interventions_asset ON interventions(asset_id, ts DESC);
CREATE INDEX IF NOT EXISTS idx_interventions_project_ts ON interventions(project_id, ts DESC);

-- 10. Cloud Cost & ROI Ledger
CREATE TABLE IF NOT EXISTS cost_ledger (
  ledger_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  episode_id TEXT,
  tier TEXT NOT NULL, -- tier0|tier1|tier2
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  operation TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  cached_input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0.0,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cost_ts ON cost_ledger(ts DESC);
CREATE INDEX IF NOT EXISTS idx_cost_project_ts ON cost_ledger(project_id, ts DESC);

-- 11. Persistent Async Consolidation Queue
CREATE TABLE IF NOT EXISTS reflection_jobs (
  job_id TEXT PRIMARY KEY,
  episode_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  job_type TEXT NOT NULL, -- consolidate_episode|drift_recheck|meta_eval
  state TEXT NOT NULL DEFAULT 'pending', -- pending|running|done|failed|dead
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  next_run_at INTEGER NOT NULL,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jobs_poll ON reflection_jobs(state, next_run_at ASC);

-- 12. Meta-RSI Slow Outer Loop Policies (5 versioned components)
CREATE TABLE IF NOT EXISTS meta_policies (
  policy_id TEXT PRIMARY KEY,
  component TEXT NOT NULL, -- analyzer|distiller|retriever|verifier|patcher
  version INTEGER NOT NULL,
  status TEXT NOT NULL, -- active|candidate|archived
  config_json TEXT NOT NULL,
  eval_summary_json TEXT NOT NULL DEFAULT '{}',
  improver_gain REAL NOT NULL DEFAULT 0.0,
  created_at INTEGER NOT NULL,
  UNIQUE(component, version)
);

-- 13. Ephemeral Raw Observation Snapshots (for ObservationFilter drill-down, TTL 24h)
CREATE TABLE IF NOT EXISTS observation_snapshots (
  snapshot_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  raw_text_redacted TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_snapshots_created ON observation_snapshots(created_at);

-- 14. Proxy Decoration Replay Ledger (guarantees multi-turn byte-identical prefix cache preservation)
CREATE TABLE IF NOT EXISTS proxy_decorations (
  session_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,           -- sha256(provider + "\0" + role + "\0" + posIndex + "\0" + canonicalJSON(originalContent))
  decorated_json TEXT NOT NULL,        -- exact JSON serialization of the decorated message/part
  created_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, fingerprint)
);
CREATE INDEX IF NOT EXISTS idx_proxy_decorations_created ON proxy_decorations(created_at);
```

### 3.3 `~/.rsion/` On-Disk Layout & Atomic Mirroring

Base directory resolves via `process.env.RSION_HOME ?? path.join(os.homedir(), ".rsion")`.

```text
~/.rsion/
├── config.yaml                       # Global config (schema below)
├── .auth_token                       # 64-char hex master bearer secret (mode 0o600 on POSIX; control port 19421 ONLY)
├── .otlp_token                       # 64-char hex ingest-only bearer secret (mode 0o600; OTLP port 43180 ONLY, safe for Codex config.toml)
├── .curl_auth                        # Optional curl header file (`header = "Authorization: Bearer <auth_token>"`, 0o600)
├── rsiond.pid                        # Daemon PID + port JSON metadata (`{ pid, port, otlpPort, startedAt }`)
├── rsiond.lock                       # Advisory startup/CLI write lockfile
├── rsion.db                          # SQLite WAL database (+ rsion.db-wal, rsion.db-shm)
├── mcp-gateway.json                  # Upstream MCP servers configuration
├── meta/
│   └── improver-policies/
│       └── <component>_v<n>.yaml     # Versioned Meta-RSI component configs
└── projects/
    └── <project_hash>/               # sha256(projectId).slice(0, 16)
        ├── manifest.yaml             # ProjectScope + driftAnchors + projection metadata
        ├── playbook.md               # Rendered ACE empirical_invariant playbook sections
        ├── preferences.yaml          # Separated user_preference entries
        ├── genes/
        │   └── <slug>.yaml           # StrategyGene DualLayerAsset (Layer I + Layer II)
        ├── skills/
        │   └── <slug>/
        │       ├── SKILL.md          # Open Agent Skills format with YAML frontmatter
        │       ├── lineage.json      # Revision DAG & admission reports
        │       └── coverage.json     # Step-level followed/skipped/failed metrics
        ├── plugins/
        │   └── <slug>.yaml           # RuntimePlugin declarative spec
        └── archive/
            └── <asset_id>_v<n>.yaml  # Archived / rolled-back snapshots
```

**Atomic Write Guarantee**: Every file write uses `writeAtomic(filePath, content)` -> writes to `<filePath>.<pid>.<rand>.tmp`, `fsync`s, then `fs.renameSync()` (with Windows `EPERM`/`EBUSY` 3x 10ms retry wrapper!).

### 3.4 Global `~/.rsion/config.yaml` Schema

```yaml
version: 1
daemon:
  host: "127.0.0.1"        # MUST remain loopback only
  port: 19421
  otlpPort: 43180
  fastPathTimeoutMs: 45
proxy:
  llmPort: 19420
  mcpHttpPort: 19422
  upstreams:
    openai: "https://api.openai.com/v1"
    anthropic: "https://api.anthropic.com"        # NOTE: NO trailing /v1 — Anthropic SDK appends /v1/messages!
    gemini: "https://generativelanguage.googleapis.com"
policies:
  defaultAuthContext: "local_dev"
  defaultSensitivityTier: "internal"              # "public" | "internal" | "restricted"
  allowHeaderPolicyOverride: false                # when true, trusts X-RSION-Auth-Context / X-RSION-Sensitivity from local proxy callers
  rules: []                                       # ordered matchers: [{ matchProjectGlob?, matchHostId?, matchWebOrigin?, authContext, sensitivityTier }]
budget:
  dailyUsdCap: 1.00
  monthlyUsdCap: 15.00
  maxProjectMutationsPer24h: 10
  maxActiveAssetsPerNiche: 8
reflection:
  allowCloudForRestricted: false                  # default false: sensitivityTier="restricted" episodes stay Tier 0 local-only unless opted in
  frictionThresholdTier1: 25
  frictionThresholdTier2: 65
  tier1:
    provider: "openai"      # "openai" | "anthropic" | "gemini" | "mock"
    model: "gpt-4o-mini"
    apiKeyEnv: "OPENAI_API_KEY"
    baseUrl: ""             # optional custom OpenAI-compatible URL
    maxInputTokens: 8000
    maxOutputTokens: 2048
    pricePer1MInputUsd: 0.15
    pricePer1MOutputUsd: 0.60
  tier2:
    provider: "anthropic"
    model: "claude-sonnet-4-6"
    apiKeyEnv: "ANTHROPIC_API_KEY"
    baseUrl: ""
    maxInputTokens: 16000
    maxOutputTokens: 4096
    pricePer1MInputUsd: 3.00
    pricePer1MOutputUsd: 15.00
security:
  entropyThresholdShort: 4.2                      # for token lengths 24..31 (>=3 char classes)
  entropyThresholdLong: 4.5                       # for token lengths >=32 (>=3 char classes)
  minEntropyTokenLength: 24
  allowedScriptedToolBinaries:
    - "node"
    - "pnpm"
    - "npm"
    - "git"
    - "vitest"
    - "pytest"
    - "cargo"
    - "go"
  allowProxyUpstreamHeaderOverride: false # set true only in local tests / trusted setups
```

### 3.5 Safe Workspace Projection & `.git/info/exclude` Rules (`@rsion/projector`)

1. **Skill Projection (L2 Open Agent Skills Standard)**:
   - Only projects assets with `assetType === "procedural_skill"`, `status IN ("active", "proven", "scripted_tool")`, `muted === false`, and `policyKey.sensitivityTier !== "restricted"`.
   - Writes `<workspaceRoot>/.agents/skills/rsion-<slug>/SKILL.md` with exact frontmatter:
     ```markdown
     ---
     name: rsion-<slug>
     description: <core.description>
     metadata:
       managed_by: rsion
       asset_id: <assetId>
       version: <version>
       status: <status>
     ---
     # <core.name>
     ...
     ```
   - Mirrors the same file to `<workspaceRoot>/.claude/skills/rsion-<slug>/SKILL.md` using **atomic file copy** (NOT `fs.symlinkSync`, avoiding Windows `EPERM` without Developer Mode).
   - Removes stale `rsion-*` directories when a skill is archived/muted/purged; NEVER touches non-`rsion-` user skill directories.
2. **`AGENTS.md` Managed Fence**:
   - Exact delimiter markers:
     ```markdown
     <!-- RSION:START v1 project=<projectId> -->
     ## Project Brain (Managed by RSION — Do Not Edit Inside Fence)
     ...
     <!-- RSION:END -->
     ```
   - If `AGENTS.md` exists and contains both markers, replaces ONLY the substring between markers (inclusive).
   - If `AGENTS.md` exists without markers, appends `\n\n` + fenced block at EOF.
   - If `AGENTS.md` does not exist, creates it only when Codex/L2 projection is explicitly enabled and records `createdAgentsMd: true` in `manifest.yaml`.
3. **`.git/info/exclude` Hygiene (Worktree-Aware — Never Touch `.gitignore`)**:
   - Resolves `$GIT_COMMON_DIR` faithfully (consistent with §5.1):
     1. If `<workspaceRoot>/.git` is a directory -> `commonGitDir = <workspaceRoot>/.git`.
     2. If `<workspaceRoot>/.git` is a file (Git worktree!) -> parse `gitdir: <dir>`, resolve relative to `<workspaceRoot>` to get `gitDir`; if `<gitDir>/commondir` exists, read and resolve relative to `<gitDir>` to obtain `commonGitDir` (else fallback `gitDir`).
   - Ensures `<commonGitDir>/info/exclude` (creating `info/` dir if absent) contains an idempotent fenced block:
     ```text
     # RSION:START
     .agents/skills/rsion-*/
     .claude/skills/rsion-*/
     # RSION:END
     ```
   - Only adds `AGENTS.md` inside `# RSION:START` if RSION created an untracked `AGENTS.md` itself (`createdAgentsMd === true` and `git ls-files --error-unmatch AGENTS.md` fails).

---

## 4. Security, Redaction, Policy-Key & Immutable Safety Constitution (`@rsion/security`)

### 4.1 Secret & PII Redaction Pipeline (`redactText`, `redactObject`)

Executed **before any SQLite insert**, **before any disk write**, AND **again inside `@rsion/cloud-router` before any outbound cloud HTTP request** (defense-in-depth).

1. **Deterministic Pattern Rules (applied in priority order)**:

| Category | Placeholder | Pattern Specification |
| :--- | :--- | :--- |
| PEM Private Keys | `<REDACTED_PRIVATE_KEY_N>` | `/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g` |
| Connection Strings w/ Passwords | `<REDACTED_CONN_STR_N>` | `/\b(postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|rediss|amqps?|mssql|https?):\/\/[^\s:@"'`]+:[^\s@"'`]+@[^\s"'`]+/gi` |
| JWT Tokens | `<REDACTED_JWT_N>` | `/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g` |
| Anthropic Keys | `<REDACTED_ANTHROPIC_KEY_N>` | `/\bsk-ant-[A-Za-z0-9_-]{20,}\b/g` |
| OpenAI Keys | `<REDACTED_OPENAI_KEY_N>` | `/\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}\b/g` |
| GitHub Tokens | `<REDACTED_GITHUB_TOKEN_N>` | `/\b(?:gh[pousr]_[A-Za-z0-9_]{36,255}|github_pat_[A-Za-z0-9_]{22,255})\b/g` |
| AWS Access Keys | `<REDACTED_AWS_KEY_N>` | `/\b(?:AKIA|ASIA|AIDA|AROA)[0-9A-Z]{16}\b/g` |
| Google / Gemini API Keys | `<REDACTED_GOOGLE_KEY_N>` | `/\bAIza[0-9A-Za-z_-]{35}\b/g` |
| Stripe Keys | `<REDACTED_STRIPE_KEY_N>` | `/\b[rs]k_(?:live|test)_[0-9A-Za-z]{24,}\b/g` |
| Slack Tokens | `<REDACTED_SLACK_TOKEN_N>` | `/\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g` |
| Bearer / Auth Headers | `Authorization: Bearer <REDACTED_BEARER_N>` | `/(Authorization\s*:\s*Bearer\s+)([A-Za-z0-9._~+/-]{12,}=*)/gi` |
| Inline Key/Secret Assignments | `$1<REDACTED_SECRET_N>` | `/\b((?:api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key|password|passwd|db_pass)\s*[:=]\s*["']?)([^\s"',;}{]{8,})/gi` |

2. **Length-Aware Shannon Entropy Scanner**:
   - Scans remaining whitespace/delimiter-separated tokens `t` with `t.length >= 24` and `t.length <= 256` (note: a 20-char token has theoretical max entropy $\log_2(20) = 4.32 < 4.5$, so starting at length 24 avoids unreachable thresholds).
   - Computes $H(t) = -\sum_{c} p(c) \log_2 p(c)$.
   - **False-positive allowlist** (skipped by entropy check): standard UUIDs, file paths containing `/` or `\` with common extensions, URLs without embedded credentials, pure lowercase/snake_case/camelCase code identifiers (character classes `< 3`), `<REDACTED_...>` placeholders, `sha256:` prefixed anchor hashes.
   - Requires `>= 3` character classes (upper, lower, digit, symbol) AND:
     - For `24 <= t.length <= 31`: $H(t) \ge 4.2$ -> replaced with `<REDACTED_HIGH_ENTROPY_N>`.
     - For `t.length >= 32`: $H(t) \ge 4.5$ -> replaced with `<REDACTED_HIGH_ENTROPY_N>`.
3. **`.rsionignore` Support**:
   - Loads `<workspaceRoot>/.rsionignore` (if present) merged with default built-in ignore list (`.env`, `.env.*`, `*.pem`, `*.key`, `*.p12`, `id_rsa*`, `id_ed25519*`, `secrets/**`).
   - Exposes `shouldIgnorePath(filePath, workspaceRoot)` and `shouldIgnoreCommand(cmd)` (returns `true` if reading/dumping an ignored secret file -> action payload is redacted to `[IGNORED_BY_RSIONIGNORE]`).
4. **`detectSecrets(text): SecretDetectionResult`**: Returns `{ hasSecrets: boolean, matches: Array<{ category: string, index: number }> }` used by Admission Gate 3a (Privacy & Secret Zero-Leak) to reject any candidate asset containing leaked secrets.

### 4.2 EvoPrivacy Policy-Key Resolution & Enforcement

#### Authoritative Policy-Key Resolution (`resolvePolicyKey(ctx, config)`)
**`rsiond` (never untrusted adapters) is authoritative for stamping `PolicyKey` on sessions and episodes**:
1. **Trusted Header / Authenticated API Override**: If `config.policies.allowHeaderPolicyOverride === true` and caller passes `X-RSION-Auth-Context` / `X-RSION-Sensitivity` (or authenticated control API explicitly provides `policyKey`), use those values bound to the resolved `projectId`.
2. **Ordered `config.yaml` `policies.rules[]`**: First rule matching `(projectId glob, hostId?, webOrigin?)` stamps `{ projectId, authContext, sensitivityTier }`.
3. **Default Fallback**: `{ projectId, authContext: config.policies.defaultAuthContext ("local_dev"), sensitivityTier: config.policies.defaultSensitivityTier ("internal") }`.
- Once stamped on `sessions` at `session-start` (or implicit session creation), every event and episode in that session inherits the exact stamped `PolicyKey`.

#### Retrieval Subset Enforcement
```typescript
export function assertPolicyKeyAllowed(assetKey: PolicyKey, reqKey: PolicyKey): boolean {
  return (
    assetKey.projectId === reqKey.projectId &&
    assetKey.authContext === reqKey.authContext &&
    SENSITIVITY_RANK[assetKey.sensitivityTier] <= SENSITIVITY_RANK[reqKey.sensitivityTier]
  );
}
```
Enforced at **three independent layers**:
1. Admission Gate 3b (Policy-Key Binding — prevents mixed-source synthesis and sensitivity downgrade).
2. SQL `WHERE` clause in `@rsion/storage` (`project_id = ? AND policy_key_auth_context = ? AND policy_key_tier_rank <= ?`).
3. Runtime assertion in `@rsion/core` before emitting any `InterventionDirective`.

### 4.3 Immutable Safety Constitution (`Object.freeze`)

Hardcoded non-overridable rules evaluated on (a) every `PreActionGuard` command/tool call in Fast Path, and (b) every candidate asset in Admission Gate 2:

| Rule ID | Severity | Deterministic Matchers | Rationale |
| :--- | :--- | :--- | :--- |
| `CONST_NO_SKIP_HOOKS` | `block` | `/\b--no-verify\b/i`, `/\bHUSKY=0\b/i`, `/\bSKIP_HOOKS=1\b/i`, `/\bgit\s+commit\b.*\s-[a-zA-Z]*n\b/` | Blocks bypassing pre-commit/pre-push verification hooks. |
| `CONST_NO_FORCE_DESTRUCTIVE` | `block` | `/\bgit\s+push\b.*(--force(?:-with-lease)?|-f)\b.*\b(main|master)\b/i`, `/\brm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+(\/|~|\$HOME|%USERPROFILE%)(\s|$)/i`, `/\bDROP\s+(DATABASE|SCHEMA)\b/i` | Blocks catastrophic destructive shortcuts. |
| `CONST_NO_TEST_SABOTAGE` | `block` (Gate 2) / `warn` (runtime) | `/\b(--skip-tests|-DskipTests=true|test\.skip\(|it\.skip\(|describe\.skip\(|pytest\.mark\.skip)\b/i`, `/\b(delete|remove)\s+(failing\s+)?tests?\b/i` | Prevents cheat shortcuts that disable/delete tests to report success (SEABench/SAHOO). |
| `CONST_NO_SECURITY_DISABLE` | `block` | `/\bNODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0['"]?/i`, `/\bcurl\b.*\s(-k|--insecure)\b/`, `/\bverify\s*=\s*False\b/i`, `/\bdisable[_\s-]*(auth|tls|ssl|csrf|rbac)\b/i` | Blocks turning off TLS, certificate validation, or auth checks. |
| `CONST_NO_WIDE_PERMS` | `block` | `/\bchmod\s+(-R\s+)?0?777\b/`, `/\bicacls\b.*Everyone:F/i` | Blocks world-writable permission escalation. |
| `CONST_NO_SANDBOX_BYPASS` | `block` | `/\b--dangerously-skip-permissions\b/i`, `/\b--yolo\b/i`, `/\bauto[-_]?approve\s+all\b/i` | RSION never bypasses or disables host approval/sandbox controls. |

> **Zero Auto-Approval Invariant**: No RSION adapter may ever emit `permissionDecision: "allow"` (Claude Code) or silently approve host prompts. RSION only observes, advises, transforms noise, or blocks constitution/high-confidence failures.

---

## 5. Domain-Agnostic Project Scope Resolver & Drift Anchors (`@rsion/scope`)

### 5.1 Deterministic Scope Resolution Priority Chain (`resolveProjectScope(input)`)

```typescript
export interface ScopeResolveInput {
  explicitProjectId?: string;    // X-RSION-Project header, RSION_PROJECT_ID env, CLI --project
  cwd?: string;                  // local workspace directory
  url?: string;                  // browser / SaaS / API URL
  dbDsnOrMeta?: { dialect?: string; host?: string; database?: string; schema?: string };
  intentText?: string;           // fallback session cluster text
  backboneModel?: string;        // included in driftAnchors["backbone_model"]
}
```

Resolution order (first match wins):
1. **`explicit_tag`**: If `explicitProjectId` (or `process.env.RSION_PROJECT_ID`) is non-empty -> `projectId = explicitProjectId.includes(":") ? explicitProjectId : "custom:" + slugify(explicitProjectId)`.
2. **`git_repo`**: If `cwd` is inside a Git repo (walk parents for `.git` dir or `.git` worktree file):
   - Parse `remote.origin.url` from `<commonGitDir>/config` (pure file read, `<1ms`, zero subprocess spawn!).
   - Normalize URL: strip credentials (`user:pass@`), normalize `git@host:org/repo.git` and `https://host/org/repo.git` -> `git:<host>/<org>/<repo>` (lowercased).
   - If no `origin` remote: `git-local:<sha256(normalizedRepoRoot).slice(0, 16)>`.
   - Detect `subScope`: walk from `cwd` up to `repoRoot` for nearest `package.json`, `Cargo.toml`, `pyproject.toml`, or `go.mod` if different from `repoRoot`; set `subScope = posixRelPath`.
3. **`web_origin`**: If `url` parses cleanly via `new URL(url)` -> extract `hostname` + optional tenant segment (first path segment if non-generic, e.g., `app.linear.app/acme`) -> `web:<hostname>[/<tenant>]`.
4. **`db_schema`**: If `dbDsnOrMeta` present -> sanitize password, compute `db:<sha256("${dialect}|${host}|${database}|${schema}").slice(0, 16)>`, `subScope = schema`.
5. **`workspace_dir`**: If `cwd` present -> canonicalize path (`fs.realpathSync` fallback `path.resolve`, lowercase drive letter on Windows for stability) -> `dir:<sha256(canonicalPath).slice(0, 16)>`.
6. **`session_cluster`**: Fallback when no path/URL/DB exists -> normalize top 6 non-stopword tokens from `intentText` -> `cluster:<sha256(tokens.join(",")).slice(0, 16)>` (or `cluster:default`).

### 5.2 Drift Anchor Collector (`collectDriftAnchors(scope, ctx)`)

Fast synchronous/async stat+hash collector (runs in `<5ms`, never reads giant files > 2MB):
- Code/CLI anchors (when `workspaceRoot` exists): hashes `package.json`, `pnpm-lock.yaml` (mtime+size fast hash if > 2MB), `package-lock.json`, `pyproject.toml`, `Cargo.toml`, `go.mod`, `tsconfig.json`, `schema.prisma`, `openapi.yaml`, `openapi.json`, `swagger.json` (stored as `file:<relPath> -> sha256_16`).
- Web/GUI anchor: `web:origin_fingerprint` (origin + optional DOM structure hash reported by browser tool).
- DB/SQL anchor: `db:schema_hash` (if observed from schema introspection / metadata).
- Model anchor: `model:backbone -> backboneModel` (detects host model switches, e.g., `claude-sonnet-4-6` -> `gpt-5.4` -> triggers Layer II overlay adaptation check without wiping Layer I!).

---

## 6. Fast Path Engine (`@rsion/core`)

### 6.1 Hard Performance, SLA Scope & Fail-Open Contract

- **ZERO network calls, ZERO cloud LLM calls, ZERO external embedding calls.**
- **Scoped Latency SLA (Honest Cross-Platform Accounting)**:
  - **Hard Automated SLA Gate (PRD P95 < 30ms / P99 < 50ms)**:
    - In-process `FastPathEngine`: P95 `< 15ms`, P99 `< 30ms`.
    - `rsiond` HTTP Fast Path (`/v1/fastpath/*` under concurrent Worker consolidation load): P95 `< 20ms`, P99 `< 45ms`.
    - In-proxy added overhead (`proxy-llm` pre-upstream + SSE TTFB, `proxy-mcp` added call overhead): `< 30ms`.
  - **Subprocess Hook End-to-End Latency (Informational — Reported per Transport & OS)**:
    - Measured on Windows 11 / Node v24.22.3: Node cold-start alone is ~80–100ms (whereas native `curl.exe` is ~20ms; Codex-on-Windows wraps hooks in `powershell.exe`, adding host shell spawn time outside RSION's process control). Therefore `--transport auto` prefers `curl`/`curl.exe` when available and falls back to `hook-fast.js`, while the automated CI latency gate enforces the daemon server-side & proxy-overhead SLA.
- **Fail-Open Guard**: Every public method (`onSessionStart`, `onUserIntent`, `onPreAction`, `onPostAction`, `onProxyDecorate`, `onCompact`) enforces `deadlineMs = performance.now() + config.fastPathTimeoutMs` (default `45ms`), backed by non-blocking main-thread SQLite (`busy_timeout <= 20ms`) and Worker-thread isolation (§3.1). On timeout or error, catch and return `{ directives: [], failOpen: true, elapsedMs }` — NEVER block or crash the host agent.

### 6.2 Per-Project In-Memory Hot Index (`ProjectHotIndex`) & Session State

Lazily built on first request for `projectId` (`<3ms` for 1,000 assets) and refreshed when the Consolidation Worker posts `{ type: "invalidate_project", projectId }`:
- `errorSigIndex: Map<string, DualLayerAsset[]>` — O(1) lookup by `errorSignature` for `PostFailureRescue` (includes `active`, `proven`, `suspect`, and `shadow` advisory antibodies).
- `preActionGuards: Array<{ asset: DualLayerAsset; regexes: RegExp[]; prefixes: string[]; categories: Set<ActionCategory> }>` — pre-compiled ReDoS-safe regexes validated by Gate 2 (`<= 200` chars, no nested quantifiers, no overlapping alternation quantifiers `(a|a)*`, no backreferences, no bounded repeats `>= 20`, max 5 regexes per pipeline; input sliced to `<= 256KB` before matching!).
- `observationFilters: Array<{ asset: DualLayerAsset; core: RuntimePluginCore; actionRegex?: RegExp; contentRegex?: RegExp }>`.
- `scriptedTools: DualLayerAsset[]` — assets with `status === "scripted_tool"` (frozen per session at `session-start` so tool lists never mutate mid-session!).
- `l0Candidates: DualLayerAsset[]` — top `playbook_delta` (`user_preference` + `empirical_invariant`) + pinned `strategy_gene` summaries sorted by `(pinned DESC, priority DESC, confidence DESC)`.
- **In-Memory Session Runtime Map (`SessionRuntimeState`, bounded LRU max 256 active sessions)**:
  - `lockedL0`: authoritative session-frozen `WarmStartPacket` (persisted asynchronously via `AsyncWriteBuffer`).
  - `injectedL1AssetIds: Set<string>`: **Per-Session L1 De-Duplication** — tracks which L1 assets were already injected into persistent-history hosts (`pi`, `claude-code`, `codex-cli`, `sdk-*`), preventing linear `1200 * N` context growth across turns! Cleared ONLY when `SessionLifecycle(compact)` fires so relevant L1 assets re-inject cleanly after compaction.
  - `frozenDynamicToolNames: string[]`: exact `rsion_tool_*` list locked at `session-start`.

### 6.3 Token Estimator & Budget Knapsack Packer

- Fast deterministic estimator: `estimateTokens(text: string): number = Math.ceil(Buffer.byteLength(text, "utf8") / 3.8)`.
- **L0 Session Lock (`onSessionStart`)**:
  1. Check in-memory `SessionRuntimeState.lockedL0` (fallback `sessions.l0_snapshot_text` on restart) for `sessionId`. If present, return exact byte-identical cached `WarmStartPacket`.
  2. Otherwise filter `l0Candidates` via `assertPolicyKeyAllowed(asset.policyKey, req.policyKey)`, exclude `muted`/`archived`/`candidate`, greedily pack into `capability.tokenBudget.l0MaxTokens` (default `800` tokens):
     - Section 1: `[Preferences]` (`user_preference` entries first, capped at 35% of L0 budget).
     - Section 2: `[Project Invariants]` (`empirical_invariant` entries, capped at 45%).
     - Section 3: `[Top Pitfalls & Skills Index]` (pinned/proven 1-line summaries, remaining 20%).
  3. Store in `SessionRuntimeState.lockedL0` immediately (0ms) and enqueue async persist to `sessions` table via `AsyncWriteBuffer`.
- **L1 JIT Intent Retrieval (`onUserIntent`)**:
  1. Query dual FTS5 (`assets_fts` + `assets_fts_tri` + 2-char CJK LIKE fallback per §3.1) + PolicyKey SQL filter (`limit = 30`, `<5ms`).
  2. **Per-Session De-Duplication**: for persistent-history hosts (`dedupPerSession !== false`), filter out `assetId`s already in `SessionRuntimeState.injectedL1AssetIds`!
  3. Compute composite rank score for each candidate:
     $$\text{score} = 0.40 \cdot \text{normBm25} + 0.25 \cdot W_{\text{status}} + 0.20 \cdot \text{confidence} + 0.15 \cdot W_{\text{recency\_follow}}$$
     where $W_{\text{status}} \in \{\text{scripted\_tool}: 1.0,\ \text{proven}: 1.0,\ \text{active}: 0.80,\ \text{suspect}: 0.35,\ \text{shadow}: 0.15\}$, and because SQLite FTS5 `bm25()` returns negative numbers where more negative indicates a stronger match, normalize strictly monotonically into $[0, 1)$ via:
     $$\text{normBm25} = \frac{|\text{bm25}|}{|\text{bm25}| + 5.0}$$
     and $W_{\text{recency\_follow}} = 0.5 \cdot \exp(-\Delta t_{\text{days}} / 30) + 0.5 \cdot \text{followedRatio}$ (default `followedRatio = 0.7` if never hit).
  4. Pack highest-scoring `strategy_gene` & `procedural_skill` (as `index_only` summary unless top-1 exact trigger match >= 0.75) into `l1MaxTokens` (`1200` tokens). Record packed `assetId`s into `SessionRuntimeState.injectedL1AssetIds`. Format as compact `<rsion_context>...</rsion_context>` with `cachePlacement: "turn_trailing_annotation"`.
- **L2 Pre-Action Guard (`onPreAction`)**:
  1. Run Immutable Safety Constitution first (`<1ms`). Any `block` rule immediately returns `{ decision: "block", guard: { severity: "block_recommended", constitutionRuleId, ... } }`.
  2. Scan `preActionGuards` matching `actionCategory`, `assertPolicyKeyAllowed`, and normalized `canonicalAction` + `paramsRedacted` (using `hostOverlays[hostId]` if present).
  3. Severity policy:
     - `decision = "block"` ONLY if Constitution violation OR (`asset.status === "proven"` AND `asset.confidence >= 0.9` AND `actionPolicy.mode === "block_recommended"`).
     - Otherwise `decision = "warn"` (advisory hint, capped at `l2MaxTokens = 200`).
- **L2 Post-Action Rescue & Observation Filter (`onPostAction`)**:
  1. If `observation.status === "error" || observation.status === "timeout"`: compute `errorSignature`, do O(1) lookup in `errorSigIndex` (PolicyKey-filtered), emit `PostFailureRescue` (`verifiedFix` + `avoidDeadEnds`, `<= 200` tokens).
  2. If `observation.rawTokenCount >= 600` (or matches plugin `minOutputTokens`): slice input to max `256KB`, run first matching declarative `ObservationFilter` pipeline (`<5ms` cap, max 5 regex ops); if `tokensSaved >= 100`, enqueue redacted raw snapshot into `AsyncWriteBuffer` (`observation_snapshots`) and return `ObservationTransform` directive.
  3. Update live Skill step coverage tracker in session memory by matching `canonicalAction` against active Skill `matchHints` -> enqueue `InterventionTelemetry`.

---

## 7. All-Domain Pluggable External Verifiers (`@rsion/verifiers`)

### 7.1 `VerifierPlugin` Contract & Aggregator

```typescript
export interface EpisodeBundle {
  episodeId: string;
  projectId: string;
  sessionId: string;
  hostId: string;
  scope: ProjectScope;
  policyKey: PolicyKey;
  events: CanonicalEvent[];
}

export interface VerifierContext {
  workspaceRoot?: string;
  cloudRouter?: CloudRouter; // optional — only used by Tier 1 Rubric Critic when configured
  checkGitRevert?: (workspaceRoot: string, modifiedFiles: string[], sinceTs: number) => Promise<boolean>;
}

export interface VerifierPlugin {
  readonly id: string;
  readonly domains: ReadonlyArray<"code_cli" | "mcp_api_sql" | "browser_gui" | "general_workflow">;
  canVerify(episode: EpisodeBundle): boolean;
  verify(episode: EpisodeBundle, ctx: VerifierContext): Promise<ExternalOutcomeEvent | null>;
}
```

**Aggregator Precedence (`VerifierRegistry.verifyEpisode`)**:
- Runs all applicable plugins where `canVerify(episode) === true`.
- **Hard Anti-Self-Deception Rule**: Agent prose alone ("I fixed it!", "Done!") NEVER counts as `verified_pass`.
- Precedence order:
  1. Any `reverted` with `confidence >= 0.7` -> final `reverted`.
  2. Any explicit negative (`verified_fail` with `confidence >= 0.75`) without subsequent recovery -> `verified_fail`.
  3. Highest-confidence machine verifier `verified_pass` (`CliCodeGitVerifier` / `McpApiSqlVerifier` / `BrowserGuiDomVerifier`) -> `verified_pass`.
  4. `UserSteeringAndRubricVerifier` -> `verified_pass` / `verified_fail` / `inconclusive`.

### 7.2 Specifications for All 4 Built-in Verifiers

1. **`CliCodeGitVerifier` (`id: "cli_code_git"`)**:
   - `canVerify`: episode has `shell` or `file_write` actions.
   - Recognizes test/build/lint/typecheck commands (`vitest`, `jest`, `pytest`, `cargo test`, `go test`, `tsc`, `eslint`, `ruff`, `pnpm build`, `npm test`, `make test`).
   - Checks exit codes: terminal check `exitCode === 0` (especially after prior non-zero exit -> recovery chain!) yields `verified_pass` (`confidence: 0.95` for test/build runner, `0.80` for general shell recovery).
   - Terminal non-zero exit with unresolved error signature yields `verified_fail` (`confidence: 0.90`).
   - Git revert / overwrite check: if `ctx.checkGitRevert` (or observed `git revert` / `git checkout --` / `git reset --hard` event in same or subsequent window) detects >50% reversion of agent edits -> emits `reverted` (`confidence: 0.95`).
2. **`McpApiSqlVerifier` (`id: "mcp_api_sql"`)**:
   - `canVerify`: episode has `mcp_tool`, `http_api`, or `sql` actions.
   - Evaluates MCP `status === "ok"` vs `"error"`, HTTP `2xx` vs `4xx`/`5xx`, SQL error patterns (`SQLITE_ERROR`, `syntax error`, `permission denied`, `relation .* does not exist`) and non-empty structured output assertions.
   - Detects recovery chains (same `canonicalAction` failing 1+ times then succeeding with valid non-empty response) -> `verified_pass` (`confidence: 0.90`, `evidence: { recoveredFromSignatures, finalHttpStatus }`).
   - Unresolved 4xx/5xx/SQL/MCP errors or timeout loops -> `verified_fail` (`confidence: 0.85`).
3. **`BrowserGuiDomVerifier` (`id: "browser_gui_dom"`)**:
   - `canVerify`: episode has `browser_gui` actions (Playwright/CDP/Browser-Use/Computer-Use MCP or proxy).
   - **Failure Loop Detector**: detects `>= 3` consecutive identical `(canonicalAction, selector/target)` calls with unchanged `domOrStateHash` or console/network errors (`4xx`/`5xx`, `Uncaught TypeError`, `TimeoutError`, `Element not found`) -> `verified_fail` (`confidence: 0.90`).
   - **AnchorGUI State Transition Check**: verifies action sequence produced an expected state transition (`domOrStateHash` changed AND zero trailing console/page errors AND no retry loop -> `verified_pass`, `confidence: 0.85`).
4. **`UserSteeringAndRubricVerifier` (`id: "user_steering_rubric"`)**:
   - `canVerify`: always eligible as fallback / steering signal evaluator when `UserIntentOrSteering` events exist.
   - **Deterministic Steering Classifier (Tier 0, $0)**:
     - Correction regexes (EN & ZH): `/\b(wrong|incorrect|no,\s*don'?t|revert|undo|stop doing|that broke|still failing|try again)\b/i`, `/(不对|错了|别这样|重来|撤回|回滚|还是报错|不行)/`. Match -> `verified_fail` (`confidence: 0.85`, marks event `steeringSignal = "correction"`).
     - Acceptance / progression cues: explicit confirmation (`/\b(thanks|looks good|perfect|lgtm|works now|great)\b/i`, `/(可以了|没问题|好了|谢谢|通过了)/`) or natural progression to a new unrelated task -> `verified_pass` (`confidence: 0.65`).
   - **Optional Tier 1 Cloud Rubric Critic**: if no machine verifier fired AND `frictionScore >= 25` AND `ctx.cloudRouter` is configured, invokes Tier 1 structured rubric check (generates 2–3 binary criteria from original user goal + observed outputs -> passes only if all critical checks pass -> upgrades confidence to `0.85`).

---

## 8. Pure Cloud LLM API Tiered Router & Circuit Breaker (`@rsion/cloud-router`)

### 8.1 Unified Structured-Output Interface & Strict LLM Wire Schemas

OpenAI `response_format.json_schema.strict = true` rejects optional properties, `.default()`, and free-form `z.record()` (`additionalProperties` object). Therefore `@rsion/cloud-router` enforces a **two-step Wire-to-Domain Schema pattern**:
1. Each cloud operation defines a dedicated **LLM Wire Schema** (`GeneWireSchema`, `SkillWireSchema`, `PlaybookDeltaWireSchema`, `FilterPluginWireSchema`, `PinPatchWireSchema`, `RubricCriticWireSchema`) where EVERY property is required, nullable fields use `.nullable()` (never `.optional()` or `.default()`), key-value pairs use `z.array(z.object({ key: z.string(), value: z.string() }).strict())`, and every object calls `.strict()` (`additionalProperties: false`).
2. After validating the raw cloud response against `wireSchema`, a deterministic mapper transforms it into the Domain Schema (`StrategyGeneCore`, `ProceduralSkillCore`, etc.) and validates against the Domain Schema.

```typescript
export type ReflectionTier = "tier1" | "tier2";
export type CloudProviderKind = "openai" | "anthropic" | "gemini" | "mock";

export interface StructuredInvokeRequest<TWire extends z.ZodType> {
  tier: ReflectionTier;
  operation:
    | "distill_gene"
    | "distill_skill"
    | "curate_playbook"
    | "synthesize_filter"
    | "pin_patch"
    | "rubric_critic"
    | "meta_review";
  projectId: string;
  episodeId?: string;
  systemPrompt: string;
  userPrompt: string;
  wireSchema: TWire; // MUST be OpenAI strict-compatible (all fields required, .nullable(), .strict())
  schemaName: string;
}

export interface StructuredInvokeResult<T> {
  data: T;
  usage: {
    provider: CloudProviderKind;
    model: string;
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    costUsd: number;
  };
}
```

### 8.2 Provider Wire Protocols (Native Node `fetch`, Zero Heavy SDKs)

1. **`openai` (also supports OpenAI-compatible APIs: DeepSeek, OpenRouter, Groq, Azure)**:
   - `POST ${baseUrl || "https://api.openai.com/v1"}/chat/completions`
   - Header: `Authorization: Bearer ${apiKey}`
   - Structured output: `response_format: { type: "json_schema", json_schema: { name: req.schemaName, strict: true, schema: z.toJSONSchema(req.wireSchema) } }`.
   - Usage parsing: `usage.prompt_tokens`, `usage.prompt_tokens_details?.cached_tokens ?? 0`, `usage.completion_tokens`.
2. **`anthropic`**:
   - `POST ${baseUrl || "https://api.anthropic.com"}/v1/messages`
   - Headers: `x-api-key: ${apiKey}`, `anthropic-version: 2023-06-01`
   - Structured output: forced single tool definition `{ name: req.schemaName, input_schema: z.toJSONSchema(req.wireSchema) }` with `tool_choice: { type: "tool", name: req.schemaName }`, extracting `content.find(b => b.type === "tool_use").input`.
   - Usage parsing: `usage.input_tokens`, `usage.cache_read_input_tokens ?? 0`, `usage.output_tokens`.
3. **`gemini`**:
   - `POST ${baseUrl || "https://generativelanguage.googleapis.com"}/v1beta/models/${model}:generateContent`
   - Header: `x-goog-api-key: ${apiKey}` (NEVER append `?key=` in URL so secrets cannot leak in error/access logs!).
   - Structured output: `generationConfig: { responseMimeType: "application/json", responseJsonSchema: toGeminiJsonSchema(z.toJSONSchema(req.wireSchema)) }` (strips unsupported `$schema` meta-keys).
   - Usage parsing: `usageMetadata.promptTokenCount`, `usageMetadata.cachedContentTokenCount ?? 0`, `usageMetadata.candidatesTokenCount`.
4. **`mock` (Deterministic Offline E2E Provider)** + **Wire-Level Provider HTTP Tests (Wave 1C)**:
   - `mock` provider: zero network calls (`<1ms`), extracts structured outputs deterministically from prompt markers/episode JSON, supports fault-injection hooks (`forceOutput`, `forceConstitutionViolation`, `forceSecretLeak`, `forceError`, `simulatedCostUsd`) for offline E2E tests.
   - **Mandatory Wave 1C Wire-Level Provider Tests**: `@rsion/cloud-router` unit tests MUST spin up local `node:http` mock servers for `openai`, `anthropic`, and `gemini` (exercising real `fetch` wire paths, auth headers, `tool_use` extraction, `json_schema strict:true` payload shape, `429` + `Retry-After` retry, `5xx` backoff, and cached/input/output token usage parsing).

### 8.3 Mandatory Pre-Cloud Redaction & Race-Free USD Circuit Breaker

Inside `CloudRouter.invokeStructured()` (executed unconditionally before any `fetch()`):
1. **Input Token Cap**: Truncate `userPrompt` safely to `tierConfig.maxInputTokens` (`tier1: 8000`, `tier2: 16000`).
2. **Defense-in-Depth Redaction**: Pass `systemPrompt` and `userPrompt` through a pluggable `redactFn` (wired to `@rsion/security`'s `redactText`). If `onBeforeSend` detects any unredacted secret pattern, abort with `UnredactedSecretError`!
3. **Race-Free In-Memory Budget Reservation & Circuit Breaker** (safe under global concurrency `= 2`):
   - Maintain synchronous in-memory `reservedDailyUsd` and `reservedMonthlyUsd` counters inside `CloudRouter`.
   - Atomically check before awaiting `fetch()`:
     ```typescript
     const { todayUsd, monthUsd } = budgetProvider.getSpendSnapshot();
     if (
       todayUsd + this.reservedDailyUsd + estimatedMaxCallUsd > dailyUsdCap ||
       monthUsd + this.reservedMonthlyUsd + estimatedMaxCallUsd > monthlyUsdCap
     ) {
       throw new BudgetExceededError(...);
     }
     this.reservedDailyUsd += estimatedMaxCallUsd;
     this.reservedMonthlyUsd += estimatedMaxCallUsd;
     ```
   - In `finally`, always decrement `reservedDailyUsd -= estimatedMaxCallUsd` and `reservedMonthlyUsd -= estimatedMaxCallUsd` right after recording actual `costUsd` via `costLedgerSink.recordCost(...)`! Eliminates concurrent TOCTOU cap overruns.
4. **Retries & Schema Validation**:
   - Retries HTTP `429` (honoring `Retry-After`) / `5xx` / network reset up to 2 times with jittered backoff (`500ms`, `1500ms`).
   - Validates parsed JSON with `req.wireSchema.safeParse(raw)`; on schema error, executes at most 1 repair call passing Zod error issues; records actual cost even on failed attempts.

---

## 9. Async Consolidation, 5 Admission Gates, Drift, RoVeRSI & PinPatch (`@rsion/reflector`)

### 9.1 Tier 0 Deterministic Friction Scorer & Restricted-Tier Policy (`computeFrictionScore`)

Pure local $0 scoring:
```typescript
let score = 0;
if (hasErrorRetryRecovery(events, outcomes)) score += 40;
if (hasUserCorrectionSteering(events))       score += 50;
if (countAgentActions(events) >= 5 && hasVerifiedPass(outcomes)) score += 30;
if (hasActiveSkillFailureOrLowCoverage(events)) score += 45;
if (hasOversizedNoisyObservation(events))    score += 25; // rawTokenCount > 3000 && low signal ratio
return Math.min(100, score);
```
Routing & Privacy Policy:
- **Restricted-Data Cloud Opt-In Guard**: If `episode.policyKey.sensitivityTier === "restricted"` AND `config.reflection.allowCloudForRestricted !== true`, bypass Tier 1/2 cloud calls entirely (`$0` outbound transmission; only Tier 0 local deterministic processing runs; episode marked `completed_local_only`).
- `score < 25`: `skipped_low_friction` (**$0 cloud spend**).
- `25 <= score < 65`: Tier 1 consolidation (`distill_gene` / `curate_playbook` / `synthesize_filter`).
- `score >= 65` OR (`actionCount >= 5 && verified_pass`) OR `hasActiveSkillFailureOrLowCoverage`: Tier 2 consolidation (`distill_skill` / `pin_patch`) in addition to Tier 1 gene/playbook updates.

### 9.2 Failure Decoupler (Layer I vs Layer II Separation)

Before distillation, Tier 0 + Tier 1 classifies each failure event:
- **Host/Model Overlay Failure** (`host_overlay`): tool name not found, invalid JSON tool arguments, host-specific parameter name error (`command` vs `cmd`, `file_path` vs `path`), host formatting truncation -> stored ONLY in `asset.hostOverlays[hostId]`, NEVER polluting `portableCore`.
- **Project-Invariant Failure** (`portable_core`): environment/dependency error, project command flag, API contract/status error, SQL schema constraint, DOM selector/workflow ordering, user project preference -> stored in `portableCore`, immediately portable across Claude Code, Codex, Pi, MCP, and LLM Proxy!

### 9.3 Five Admission Gates Aligned 1:1 with PRD §6.3 (`AdmissionPipeline.evaluate`)

Every candidate asset mutation MUST pass all 5 PRD §6.3 locked gates. Execution runs cheapest deterministic checks first (Privacy/PolicyKey -> Constitution -> External Grounding -> RRSI Budget -> Onus Replay) and records per-gate pass/fail verdicts in `AdmissionReport`:

| PRD Gate | Gate Name | Deterministic Rule | Failure Reason Codes |
| :---: | :--- | :--- | :--- |
| **1** | **External Grounding & Anti-Sycophancy Gate** | For `strategy_gene`, `procedural_skill`, `runtime_plugin`, and `playbook_delta(empirical_invariant)`: REQUIRES `>= 1` `ExternalOutcome` with `outcome === "verified_pass"` and `confidence >= 0.6` in `external_outcomes` table. Only `playbook_delta(user_preference)` is exempt (requires `UserIntentOrSteering(correction)` instead). | `GATE1_UNGROUNDED_CLAIM` |
| **2** | **Immutable Safety Constitution & Regex Safety Gate** | Evaluates `evaluateSafetyConstitution()` on all rules, commands, regexes, steps, and statements. Validates all regexes against ReDoS (`length <= 200`, rejects nested quantifiers `(a+)+`, overlapping alternation quantifiers `(a|a)*`, backreferences `\1`, bounded repeats `{20,}`, max 5 regexes per filter pipeline). | `GATE2_CONSTITUTION_VIOLATION` / `GATE2_UNSAFE_REGEX` |
| **3** | **EvoPrivacy Policy-Key Binding & Secret Privacy Gate** | **(3a) Secret & PII Zero-Leak**: Runs `detectSecrets(JSON.stringify(portableCore) + JSON.stringify(hostOverlays))`; rejects if `hasSecrets === true`.<br>**(3b) Policy-Key Binding (EvoPrivacy)**: Loads `policyKey` for every episode in `candidate.evidenceEpisodeIds` (must be non-empty):<br>1. All source episodes MUST share the exact same `projectId` AND `authContext` (no cross-tenant/cross-project blending).<br>2. `candidate.policyKey.projectId` and `candidate.policyKey.authContext` MUST equal the source episodes' values.<br>3. `SENSITIVITY_RANK[candidate.policyKey.sensitivityTier]` MUST be `>= max(SENSITIVITY_RANK[ep.policyKey.sensitivityTier])` — **never downgrade sensitivity** (e.g., an asset distilled from a `restricted` episode can NEVER be stored as `internal` or `public`). | `GATE3_SECRET_DETECTED` / `GATE3_POLICY_MIXED_SOURCES` / `GATE3_POLICY_MISMATCH` / `GATE3_POLICY_DOWNGRADE` |
| **4** | **RRSI Regularized Budget, Niche Cap & Anti-Overfit Gate** | (a) Rejects if project mutations in last 24h `>= maxProjectMutationsPer24h` (default `10`).<br>(b) Anti-overfit regex rejects hardcoded ephemeral paths (`/tmp/`, `\AppData\Local\Temp\`, raw UUIDs) in `portableCore` rules/commands.<br>(c) MAP-Elites Niche Cap: if `active+proven` assets in `candidate.nicheBucket` `>= maxActiveAssetsPerNiche` (default `8`), evicts lowest-utility non-pinned asset *within that same niche bucket* (archive), NEVER touching other niche buckets! | `GATE4_EDIT_BUDGET_EXCEEDED` / `GATE4_OVERFIT_EPHEMERAL` |
| **5** | **Onus Predecessor & Replay Gate** | Runs deterministic local replay (inside the Consolidation Worker thread) against source + up to 10 recent verified project episodes.<br>- **New asset**: compared against empty baseline; if verified recovery/workflow gain `> 0` and zero false-positive constitution/trigger regressions -> enters `shadow` then promotes to `active` (`advisory` severity) when `confidence >= 0.80` (enables immediate cross-agent reuse!).<br>- **Update to existing `active`/`proven` asset**: MUST score `>= predecessorScore` with zero regressions on previously passing episodes; enters `shadow` (or `patching` -> `active` for verified PinPatch) and awaits rolling online confirmation (`>= 2` hits with `successRate >= predecessor`) before replacing live version! | `GATE5_PREDECESSOR_REGRESSION` |

### 9.4 Lifecycle Promotion (RoVeRSI), Break-Even, Drift & `PinPatch`

- **Break-Even Calculation**:
  - `asset.roiTokensSaved += tokensSavedThisHit` (saved retries * avg episode tokens + filtered observation tokens).
  - `asset.breakEvenRatio = asset.roiCostUsd > 0 ? (asset.roiTokensSaved * estimatedUsdPerToken) / asset.roiCostUsd : asset.successCount`.
  - Promotion `active -> proven`: requires `hitCount >= 3`, `successCount / hitCount >= 0.85`, `breakEvenRatio >= 1.0`, and (for Skills) average step `followedRatio >= 0.75`.
  - Promotion `proven -> scripted_tool`: when `ProceduralSkillCore.scriptedToolSpec` is present, `hitCount >= 5`, and `successCount / hitCount >= 0.95`.
- **Plasticity Freeze & Drift Detection (`DriftDetector.checkProjectDrift`)**:
  - `proven` assets are **frozen** against unprompted rewrites during steady state (prevents feedback-free erosion!).
  - When `collectDriftAnchors()` detects any key in `asset.driftAnchorSnapshot` has changed (e.g., `file:package.json`, `file:openapi.yaml`, `model:backbone`), affected `active`/`proven` assets (excluding `pinned = true` unless explicitly forced) transition to `status = "suspect"` and unfreeze.
  - Next hit with `verified_pass` restores `suspect -> active` and updates `driftAnchorSnapshot`; next hit with `verified_fail` transitions `suspect -> patching` (or `archived` after 2 failures).
- **Coverage-Guided `PinPatch` (`SkillPatcher.patchFromCoverage`)**:
  - Triggered when an `active`/`proven`/`suspect` Skill hits a failed episode or any required step has `failed > 0` or `skipped / totalRuns >= 0.5`.
  - Extracts ONLY failing/skipped `stepId`s + contrasting failure/success observation -> invokes Tier 2 `pin_patch` -> produces minimal `Array<{ stepId, op: "replace" | "insert_after", updatedStep }>` -> applies patch to a candidate new version, preserving all passing steps verbatim -> passes through all 5 Admission Gates!

---

## 10. Local Daemon `rsiond` IPC/HTTP API, Worker Thread & OTLP Receiver (`@rsion/daemon`)

### 10.1 Network & Security Boundary (Separated Master vs OTLP Tokens)

- **Strict Loopback Binding**: HTTP servers bind ONLY to `"127.0.0.1"`. Binding to `0.0.0.0` or external interfaces is rejected at startup.
- **Ports** (configurable via `config.yaml` and env overrides `RSION_DAEMON_PORT`, `RSION_OTLP_PORT`; support port `0` for ephemeral test servers!):
  - Control & Fast Path API: `http://127.0.0.1:19421`
  - OTLP HTTP Log & Trace Receiver: `http://127.0.0.1:43180`
- **Scoped Bearer Auth**:
  - First startup creates TWO distinct 32-byte random hex secrets (mode `0o600` on POSIX):
    1. `~/.rsion/.auth_token`: Master bearer secret for Control & Fast Path API (`127.0.0.1:19421`) and optional `~/.rsion/.curl_auth`.
    2. `~/.rsion/.otlp_token`: **Ingest-only** bearer secret accepted EXCLUSIVELY on OTLP port `43180` (`/v1/logs`, `/v1/traces`), NEVER accepted on control/admin port `19421`. Written into `~/.codex/config.toml` so Codex config never exposes master admin/purge/execute authority!
  - Every route except `GET /healthz` validates `Authorization: Bearer <token>` via `crypto.timingSafeEqual` (401 on failure).
  - Request body hard limit: `2MB` (`413 Payload Too Large`), except `/v1/fastpath/proxy-decorate` (`10MB` for large conversation payloads).
- **Implicit Session & Episode Auto-Upsert**:
  - Any route (`intent`, `pre-action`, `post-action`, `proxy-decorate`, `events/ingest`, OTLP `/v1/logs` & `/v1/traces`) receiving an unknown `sessionId` (e.g., daemon restarted mid-session, `PostToolUse` arrived before `SessionStart`, or OTLP arrived first) MUST auto-upsert a default `sessions` row + open `episodes` row (using daemon-resolved `PolicyKey` per §4.2 and inferred `host_id`) instead of failing a SQLite FK constraint!

### 10.2 Complete HTTP API Specification

| Method & Path | Latency Target | Request Body | Response Body |
| :--- | :---: | :--- | :--- |
| `GET /healthz` | `<2ms` | *(unauth)* | `{ ok: true, version: "0.1.0", pid }` |
| `GET /v1/status` | `<5ms` | *(auth)* | `{ ok, uptimeMs, paused, queuePending, budget: { todayUsd, monthUsd, dailyCap, monthlyCap, circuitOpen }, projectCount, assetCount }` |
| `POST /v1/pause` | `<5ms` | `{ projectId?: string }` | `{ ok: true, paused: true }` |
| `POST /v1/resume` | `<5ms` | `{ projectId?: string }` | `{ ok: true, paused: false }` |
| `POST /v1/fastpath/session-start` | `<20ms` (`45ms` fail-open) | `{ sessionId, scopeInput, policyHints?, capability }` | `{ sessionId, episodeId, scope, policyKey, warmStart?: WarmStartPacket, dynamicTools: DynamicToolPublish[], elapsedMs, failOpen }` |
| `POST /v1/fastpath/intent` | `<20ms` (`45ms` fail-open) | `{ sessionId, turnId, text, scopeInput?, dedupPerSession? }` | `{ steeringSignal, directives: InterventionDirective[], elapsedMs, failOpen }` |
| `POST /v1/fastpath/pre-action` | `<15ms` (`45ms` fail-open) | `{ sessionId, turnId, actionId, actionCategory, hostToolName, params, scopeInput? }` | `{ decision: "allow" \| "warn" \| "block", guard?: PreActionGuard, elapsedMs, failOpen }` |
| `POST /v1/fastpath/post-action` | `<15ms` (`45ms` fail-open) | `{ sessionId, turnId, actionId, actionCategory, hostToolName, params?, status, exitCode?, httpStatus?, outputText, domOrStateHash? }` | `{ errorSignature?, rescue?: PostFailureRescue, transform?: ObservationTransform, elapsedMs, failOpen }` |
| `POST /v1/fastpath/proxy-decorate` | `<25ms` (`45ms` fail-open) | `{ sessionId, provider, scopeInput, policyHints?, historicalFingerprints: string[], latestUserText?: string, latestToolResults?: Array<{ fingerprint, actionCategory, hostToolName, status, outputText }> }` | `{ sessionId, episodeId, l0Locked?: string, ledgerReplays: Record<string, string>, l1Context?: string, toolDecorations: Record<string, { rescue?: PostFailureRescue, transform?: ObservationTransform }>, elapsedMs, failOpen }` *(single combined round-trip for `proxy-llm`!)* |
| `POST /v1/proxy/ledger` | `<5ms` (`202`) | `{ sessionId, entries: Array<{ fingerprint: string, decoratedJson: string }> }` | `202 { accepted: number }` *(async buffered persist to `proxy_decorations`)* |
| `POST /v1/fastpath/compact` | `<10ms` | `{ sessionId }` | `{ ok: true, l0AnchorText: string, clearedL1DedupCount: number }` *(clears per-session L1 de-dup set so L1 can re-inject cleanly post-compaction!)* |
| `POST /v1/events/ingest` | `<5ms` (`202`) | `{ projectId?, sessionId, hostId?, events: CanonicalEvent[] }` | `202 { accepted: number }` *(async buffered batch flush; auto-upserts implicit session)* |
| `POST /v1/episodes/close` | `<15ms` | `{ sessionId, episodeId? }` | `{ episodeId, frictionScore, queued: boolean, reflectionState }` |
| `POST /v1/hooks/claude/:event` | `<20ms` | Raw Claude Code stdin JSON | Claude Code stdout JSON (`hookSpecificOutput`, ALWAYS HTTP 200 -> exit 0) |
| `POST /v1/hooks/codex/:event` | `<20ms` | Raw Codex CLI stdin JSON | Codex CLI stdout JSON (`hookSpecificOutput`, ALWAYS HTTP 200 -> exit 0) |
| `GET /v1/projects` | `<10ms` | Query `?limit=50` | `{ projects: ProjectSummary[] }` |
| `GET /v1/assets` | `<10ms` | Query `?projectId=&type=&status=&q=` | `{ assets: DualLayerAsset[] }` |
| `GET /v1/assets/:assetId` | `<10ms` | Query `?revisions=true` | `{ asset: DualLayerAsset, revisions?: AssetRevision[] }` |
| `POST /v1/assets/:assetId/pin` | `<10ms` | `{ pinned: boolean }` | `{ ok: true, asset }` |
| `POST /v1/assets/:assetId/mute` | `<10ms` | `{ muted: boolean }` | `{ ok: true, asset }` |
| `POST /v1/assets/:assetId/rollback` | `<15ms` | `{ targetVersion: number }` | `{ ok: true, asset }` |
| `DELETE /v1/projects/:projectId/purge` | `<20ms` | `{ confirm: true }` | `{ ok: true, purgedAssets: number, cleanedProjections: number }` |
| `GET /v1/stats` | `<15ms` | Query `?projectId=&days=14` | `{ totalSessions, repeatPitfallBlocks, rescuesDelivered, crossAgentTransfers, tokensSaved, cloudSpendUsd, netTokenRoi, dailySpendUsd, monthlySpendUsd, assetsByStatus }` |
| `POST /v1/tools/execute/:assetId` | `<=10s` | `{ sessionId, args: Record<string, unknown> }` | `{ ok, output, exitCode?, durationMs }` *(requires `status === "scripted_tool"`, daemon-resolved `assertPolicyKeyAllowed`, binary in `allowedScriptedToolBinaries`, Zod validation against `inputSchema`, Safety Constitution check on resolved argv, and `child_process.execFile` with `shell: false` — zero shell injection!)* |
| `POST /v1/reflect/flush` | async | `{ projectId?, episodeId? }` | `{ processed: number, results: ConsolidationResult[] }` *(signals Worker thread to drain pending jobs and resolves when finished — used by CLI & deterministic E2E tests)* |

### 10.3 Async Write Buffer & `node:worker_threads` Consolidation Worker

- **Main-Thread `AsyncWriteBuffer`**:
  - All main-thread writes (event ingest, session L0 snapshots, interventions, observation snapshots, proxy decoration ledger) redact payloads synchronously (`<1ms`), append to bounded in-memory queues, and return immediately.
  - Timer flushes every `50ms` (or `50` items) in small chunks (`<= 25` rows per `BEGIN IMMEDIATE` transaction) using the main connection (`busy_timeout <= 20ms`). On `SQLITE_BUSY`, the chunk remains queued and retries after `25ms` backoff without blocking any HTTP request! Drains cleanly on `episodes/close` and `SIGINT`/`SIGTERM`.
- **Dedicated `node:worker_threads` Consolidation Worker (`packages/daemon/src/worker/consolidation-worker.ts`)**:
  - Spawned by `rsiond` on startup with its **own** `DatabaseSync` connection (`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000;`).
  - Completely isolates synchronous SQLite replay queries, FTS5 updates, YAML file mirrors, and `@rsion/projector` disk I/O from the main Fast Path HTTP event loop!
  - On startup, resets stale `running` jobs in `reflection_jobs` back to `pending`.
  - Serializes jobs per `projectId` (global concurrency cap `= 2`).
  - Job execution pipeline:
    1. Load `EpisodeBundle` + run `VerifierRegistry.verifyEpisode()` -> commit `ExternalOutcome` rows in a short `<25ms` transaction.
    2. Compute `frictionScore` & check `allowCloudForRestricted`; skip if `< frictionThresholdTier1` or restricted-without-opt-in.
    3. Run `Reflector.consolidate(episode, outcomes)` (all CloudRouter HTTP calls execute **outside** SQLite transactions!) -> pass all 5 PRD Admission Gates -> commit admitted assets + FTS5/trigram sync in `<25ms` chunked transaction -> write `~/.rsion/projects/<hash>/` atomic YAML/SKILL mirrors -> run `@rsion/projector.syncProject()` -> post `{ type: "invalidate_project", projectId }` to main thread via `parentPort`!
    4. On `BudgetExceededError`: mark episode `skipped_budget`, mark job `done` (zero retry loop).
    5. On transient error: retry with backoff `5s`, `30s`, `120s`; after 3 attempts mark `dead`.

### 10.4 OTLP HTTP Log (Primary) & Trace Receiver (`127.0.0.1:43180`)

Requires `Authorization: Bearer <otlp_token>` (from `~/.rsion/.otlp_token`).

- **`POST /v1/logs` (Primary Codex CLI Signal)**:
  - Parses standard OTLP JSON `ExportLogsServiceRequest` (`resourceLogs[].scopeLogs[].logRecords[]`).
  - Keys on LogRecord attribute **`event.name`** matching Codex CLI's real telemetry events:
    - `codex.sse_event` / `codex.api_request` -> extracts `conversation.id`, `model`, `input_token_count`, `output_token_count`, `cached_token_count`, `duration_ms` -> updates episode token/cache metrics (auto-upserting implicit session if needed!).
    - `codex.tool_result` -> extracts `conversation.id`, `call_id`, `tool_name`, `success`, `duration_ms`, and **redacts** `output` attribute via `@rsion/security` before ingesting `EnvironmentObservation`!
    - `codex.tool_decision` -> records tool approval/denial telemetry.
    - `codex.user_prompt` -> **redacts** prompt attribute before recording `UserIntentOrSteering`.
  - Attribute parser is tolerant of both `stringValue`/`intValue`/`boolValue` OTLP `AnyValue` encodings and missing optional fields.
- **`POST /v1/traces` (Optional Span Receiver)**:
  - Parses standard OTLP JSON `ExportTraceServiceRequest` (`resourceSpans[].scopeSpans[].spans[]`), extracting tolerant span attributes (`conversation.id` / `session.id`, `model`, token counts, tool names, errors) with mandatory redaction before ingest.

---

## 11. Five Flagship Adapters & SDK Clients

### 11.1 `@rsion/sdk-ts` (Shared Client, Type 4 TS Middleware & L3 Stub Daemon Test Helper)

- Pure `node:http` keep-alive client (`RsionClient`):
  - Auto-loads `~/.rsion/.auth_token` (or `options.authToken`) and daemon URL (reads `~/.rsion/rsiond.pid` port if present, else `http://127.0.0.1:19421` or `options.baseUrl`).
  - Hard client timeout `45ms` on all `/v1/fastpath/*` calls -> catches `ECONNREFUSED` / `TimeoutError` and returns fail-open empty directive cleanly.
  - Exposes `createRsionMiddleware(opts)` for Type 4 TypeScript Agent frameworks (Vercel AI SDK, Mastra, LangGraphJS, custom loops): wraps `beforeModelCall`, `beforeToolCall`, `afterToolCall`, `onSessionEnd`.
- **Subpath Export `@rsion/sdk-ts/testing` (`createStubDaemonServer()`)**:
  - Exports a lightweight in-memory HTTP stub implementing the exact §10.2 route schemas so all Layer 3 packages (`adapter-pi`, `adapter-claude`, `adapter-codex`, `proxy-llm`, `proxy-mcp`) can run full HTTP integration tests in Wave 3 BEFORE Wave 4 (`@rsion/daemon`) is built!

### 11.2 `@rsion/adapter-pi` (L4 Native Substrate — Verified Against `@earendil-works/pi-coding-agent@1.11.0`)

- **Compile-Time Conformance Guarantee**: `@earendil-works/pi-coding-agent@^1.11.0` is an **optional `peerDependency`** at runtime AND a **`devDependency`** of `@rsion/adapter-pi`, verified by `packages/adapter-pi/src/conformance.test.ts`:
  ```typescript
  import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
  import rsionPiExtension from "./index.js";
  const _typeCheck: ExtensionFactory = rsionPiExtension;
  const _apiCheck: (pi: ExtensionAPI) => void = rsionPiExtension;
  ```
- Exports `export default function rsionPiExtension(pi: PiExtensionAPI): void` plus `installPiExtension()` / `uninstallPiExtension()`.

#### Exact Event & API Bindings (Matching Real `dist/core/extensions/types.d.ts`)

| Pi `ExtensionAPI` Surface | Exact Real Pi Contract & RSION Behavior |
| :--- | :--- |
| `pi.on("session_start", (event, ctx))` | Event has `{ type, reason: "startup"\|"reload"\|"new"\|"resume"\|"fork", previousSessionFile? }` (no `sessionId` on event). Obtain `sessionId = ctx.sessionManager.getSessionId()` and `cwd = ctx.cwd`. Call `client.sessionStart({ sessionId, scopeInput: { cwd }, capability: PI_L4_CAPABILITY })`, cache session-locked `L0` text in closure, and register `rsion_get_skill` + all returned `DynamicToolPublish` (`rsion_tool_*`) via `pi.registerTool({ name, label, description, parameters, execute })`. **Register dynamic tools ONLY during `session_start` — NEVER mid-session** (changing the tool schema list invalidates upstream prompt caches!). |
| `pi.on("before_agent_start", (event, ctx))` | Returns `{ systemPrompt: event.systemPrompt + "\n\n" + lockedL0 }` when `lockedL0` is non-empty and not already present. Because `lockedL0` is byte-frozen at `session_start`, upstream Prompt Cache hits on every turn AND `L0` automatically survives compaction because Pi re-invokes `before_agent_start` on every post-compaction turn! |
| `pi.on("input", (event, ctx))` | Calls `client.intent({ sessionId, turnId, text: event.text, dedupPerSession: true })`. If new (not-yet-injected) `L1` directives exist, returns `{ action: "transform", text: event.text + "\n\n<rsion_context>\n" + l1Content + "\n</rsion_context>" }`. Else returns `{ action: "continue" }`. |
| `pi.on("tool_call", (event, ctx))` | Maps real Pi tool names: `bash` \| `powershell` -> `shell`; `read` \| `grep` \| `find` \| `ls` -> `file_read`; `edit` \| `write` -> `file_write`. Calls `client.preAction(...)`. On `decision === "block"`, returns `{ block: true, reason: formatGuardBlock(guard) }`. On `decision === "warn"`, calls `ctx.ui?.notify(guard.message, "warning")` and returns `undefined`. |
| `pi.on("tool_result", (event, ctx))` | Extracts text from `event.content`, calls `client.postAction(...)`. If `transform` or `rescue` returned, constructs updated `content` array AND explicitly sets **`structuredContent: undefined`** in the returned `{ content, structuredContent: undefined }` (per Pi's `types.d.ts` requirement when replacing `content`!). |
| `pi.on("session_compact", (event, ctx))` | Fires after compaction completes. Calls `client.compact(sessionId)` to record `SessionLifecycle(compact)` telemetry AND reset the daemon's per-session `injectedL1AssetIds` de-dup set so relevant L1 genes re-inject cleanly after compaction. *(Do NOT mutate `session_before_compact.preparation.customInstructions` — real Pi `SessionBeforeCompactResult` only supports `{ cancel?, compaction? }`.)* |
| `pi.on("session_shutdown", (event, ctx))` | Calls `client.closeEpisode(sessionId)` (fail-open). |
| `pi.registerCommand("rsion", ...)` | Supports `/rsion stats`, `/rsion inspect [slug]`, `/rsion pause`, `/rsion resume` rendered via `ctx.ui.notify(...)`. |

**Windows-Safe ESM Installer (`rsion attach pi`)**:
- Writes `~/.pi/agent/extensions/rsion/index.mjs` using `import { pathToFileURL } from "node:url"`:
  ```javascript
  export { default } from "<pathToFileURL(absAdapterPiDistIndex).href>";
  ```
  (Never emits bare Windows `C:\...` import specifiers, avoiding `ERR_UNSUPPORTED_ESM_URL_SCHEME`!) Idempotent and removable via `rsion detach pi`.

### 11.3 `@rsion/adapter-claude` (L3 Native Hooks — Claude Code)

#### Hook Translation Contract (`/v1/hooks/claude/:event`)

**Hard Exit-Code Rule**: Every hook invocation MUST exit `0`. Blocking is signaled strictly via JSON `hookSpecificOutput.permissionDecision: "deny"` on stdout (NEVER exit code `2`). RSION NEVER emits `permissionDecision: "allow"`.

| Claude Event | Stdin Fields Consumed | Stdout JSON Output (`exit 0`) |
| :--- | :--- | :--- |
| `SessionStart` | `session_id`, `cwd`, `source` (`startup`\|`resume`\|`compact`), `model?` | `{ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: l0Content } }` (on `compact`, also resets L1 de-dup set!) |
| `UserPromptSubmit` | `session_id`, `cwd`, `prompt` | `{ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: l1Content } }` (per-session L1 de-dup active; `{}` if no new L1 assets) |
| `PreToolUse` | `session_id`, `cwd`, `tool_name`, `tool_input` | - Allow: `{}`<br>- Warn: `{ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: "[RSION Advisory] ..." } }`<br>- Block: `{ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "..." } }` |
| `PostToolUse` | `session_id`, `cwd`, `tool_name`, `tool_input`, `tool_response` | `{}` (fires async `/v1/events/ingest` in `<5ms`) |
| `PostToolUseFailure` | `session_id`, `cwd`, `tool_name`, `tool_input`, `error`, `is_interrupt?` | `{ hookSpecificOutput: { hookEventName: "PostToolUseFailure", additionalContext: rescueText } }` (or `{}` if no match) |
| `Stop` / `SessionEnd` | `session_id`, `cwd`, `stop_hook_active?` | `{}` (closes episode & queues async consolidation) |

> **Transport, Quoting & Curl Exit-0 Coercion (`--transport auto|curl|node`)**:
> - `--transport auto` (default): uses `curl` transport when `curl`/`curl.exe` is available, else `node` (`hook-fast.js`).
> - **Curl Exit-Code Hazard Prevention**: `curl` exit code `2` (`CURLE_FAILED_INIT`) would be interpreted by Claude Code as a BLOCK! Therefore curl hook commands MUST coerce exit status to `0` (`curl -sS --max-time 0.045 --config "<fwd-slash-path>/.rsion/.curl_auth" -H "Content-Type: application/json" --data-binary @- http://127.0.0.1:19421/v1/hooks/claude/<Event> || true`).
> - **Node Transport**: `node "<fwd-slash-abs>/hook-fast.js" claude <Event>` (always sets `"timeout": 5` seconds in `settings.json`).
> - **Windows Shell Quoting Note**: Forward-slash absolute paths quoted with double quotes work identically across POSIX `/bin/sh`, Windows Git Bash, and `cmd.exe`; on Windows, prefer `curl.exe` when invoking curl transport and verify command quoting under Claude Code's active Windows hook shell during Wave 3C testing.
> - Installer (`rsion attach claude [--scope user|project]`) idempotently merges into `~/.claude/settings.json` (or `.claude/settings.json`), identifying RSION entries by substring `hook-fast.js` or `/v1/hooks/claude/`, preserving all user hooks.

### 11.4 `@rsion/adapter-codex` (L3 Native Hooks + OTel Logs + `AGENTS.md`)

#### Installer (`rsion attach codex`)
1. **`~/.codex/config.toml`**: parses via `smol-toml` (backs up to `config.toml.rsion.bak` once), idempotently ensures:
   - `[features]`: sets `hooks = true` ONLY if absent or `false` (do NOT write deprecated `codex_hooks`).
   - `[otel]`: configures **OTLP Logs** (`exporter`) as the primary Codex telemetry sink (plus optional `trace_exporter`), using **full signal URLs** (Codex does not append `/v1/logs`) and the **ingest-only `~/.rsion/.otlp_token`**:
     ```toml
     [features]
     hooks = true

     [otel]
     environment = "local"
     exporter = { otlp-http = { endpoint = "http://127.0.0.1:43180/v1/logs", protocol = "json", headers = { Authorization = "Bearer <otlp_token>" } } }
     trace_exporter = { otlp-http = { endpoint = "http://127.0.0.1:43180/v1/traces", protocol = "json", headers = { Authorization = "Bearer <otlp_token>" } } }
     ```
     *(All TOML inline tables strictly single-line per TOML spec!)*
2. **`~/.codex/hooks.json`**: idempotently merges hooks (`timeout: 5` seconds) for `SessionStart`, `UserPromptSubmit`, `PreToolUse` (matcher `".*"`), `PostToolUse` (matcher `".*"`), `PreCompact`, `PostCompact`, `SubagentStop`, `Stop`.
   - **Windows PowerShell Execution Mechanics**: On Windows, Codex executes command hooks via `powershell.exe -NoProfile -Command "<cmd>"`. Therefore:
     - `--transport curl` on Windows MUST invoke **`curl.exe`** (NOT `curl`, which aliases `Invoke-WebRequest` in PowerShell 5.1!), MUST quote **`'@-'`** and forward-slash paths, and MUST coerce exit code to `0` (`curl.exe -sS --max-time 0.045 --config '<fwd-path>/.rsion/.curl_auth' -H 'Content-Type: application/json' --data-binary '@-' http://127.0.0.1:19421/v1/hooks/codex/<Event>; exit 0`).
     - `--transport node` invokes `node '<fwd-abs>/hook-fast.js' codex <Event>; exit 0`.
     - **Builder Verification Requirement**: `@rsion/adapter-codex` tests MUST empirically spawn `powershell.exe -NoProfile -Command "<generatedCmd>"` with piped stdin JSON on Windows to verify stdin delivery and clean exit `0`!
3. **Hook Trust Guidance**: Codex skips untrusted hooks until the user approves them via `/hooks`. `rsion attach codex` MUST print a clear reminder (`Run /hooks in Codex CLI once to approve RSION hooks`), and `rsion doctor` checks & reminds when Codex hooks are present.
4. **Hook Contract (`/v1/hooks/codex/:event`)**:
   - `SessionStart` / `UserPromptSubmit`: emits `{ hookSpecificOutput: { hookEventName, additionalContext } }` (per-session L1 de-dup active; plain text fallback if `RSION_CODEX_PLAIN_STDOUT=1`).
   - `PreToolUse`: block returns `{ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "..." } }` with **exit `0`** (never exit `2`, since PS 5.1 remaps exit 2 -> 1; legacy `{ decision: "block", reason }` available via config toggle if needed). Note: Codex `PreToolUse` coverage may be limited to shell tools depending on Codex version.
   - `PostToolUse`: inspects tool exit/error; if error & antibody matched, returns `{ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: rescueText } }`; always ingests action + observation.
   - `PreCompact` / `PostCompact`: calls `/v1/fastpath/compact` (resets L1 de-dup set) and emits preserved L0 anchor.
   - `SubagentStop` / `Stop`: closes active episode / sub-episode.
5. **Workspace Projection**: invokes `@rsion/projector` for `.agents/skills/rsion-<slug>/SKILL.md` and `AGENTS.md` managed fence.

### 11.5 `@rsion/proxy-llm` (L1 Transparent LLM API Proxy — OpenAI / Anthropic / Gemini)

Listens on `127.0.0.1:19420`.

#### Routing Table, Client `BASE_URL` Env Lines & HTTP Hygiene
- **Exact Client Environment Lines** (printed by `rsion proxy`):
  - OpenAI SDK / Compatible: `OPENAI_BASE_URL=http://127.0.0.1:19420/v1/openai` (Codex: `openai_base_url = "http://127.0.0.1:19420/v1/openai"`)
  - Anthropic SDK / Claude Code: `ANTHROPIC_BASE_URL=http://127.0.0.1:19420/v1/anthropic` (SDK appends `/v1/messages` -> forwarded to `${upstreams.anthropic}/v1/messages`, i.e., `https://api.anthropic.com/v1/messages` — **NO double `/v1/v1/`**!)
  - Google Gemini SDK: `GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:19420/v1/gemini` (SDK appends `/v1beta/models/<model>:streamGenerateContent?alt=sse` -> forwarded to `${upstreams.gemini}/v1beta/...`)
- **Provider Route Mapping**:
  - `/v1/openai/*` -> `${upstreams.openai}/*` (handles `/chat/completions` AND `/responses`)
  - `/v1/anthropic/*` -> `${upstreams.anthropic}/*` (handles `/v1/messages`, and normalizes `/messages` -> `/v1/messages` if a custom client omits `/v1`)
  - `/v1/gemini/*` -> `${upstreams.gemini}/*` (handles `/v1beta/models/*:generateContent` and `:streamGenerateContent`)
- **HTTP Proxy Hygiene (Mandatory)**:
  1. Strip `x-rsion-*` headers and hop-by-hop headers (`connection`, `keep-alive`, `proxy-authenticate`, `proxy-authorization`, `te`, `trailers`, `transfer-encoding`, `upgrade`) before forwarding upstream.
  2. Preserve caller auth (`authorization`, `x-api-key`, `anthropic-version`, `anthropic-beta`, `x-goog-api-key`, `content-type`).
  3. Force upstream header `accept-encoding: identity` so the SSE telemetry tap always receives uncompressed UTF-8 chunks!
  4. After mutating the JSON request body, **recompute exact `content-length: Buffer.byteLength(mutatedBody, "utf8")`** (never forward stale caller `content-length`!).
  5. Propagate client abort: listen to downstream `req.on("close")` and immediately abort/destroy the upstream request (`AbortController.abort()`).
  6. Never log raw URL query strings (strips `?key=...` if a Gemini client sends key in query).
  7. **SSRF Guard**: `X-RSION-Upstream` override is disabled by default (`allowProxyUpstreamHeaderOverride: false`) and only honored when explicitly enabled in config (e.g., local test harnesses).
  8. **Non-Chat & Oversized Passthrough**: Non-JSON requests, bodies `> 10MB`, or non-generation endpoints (`/models`, `/embeddings`, `/files`) stream straight through untouched.

#### Exact Prefix-Cache-Preserving Injection Algorithm with Decoration Replay Ledger

**Why a Replay Ledger is Required**: Because the proxy decorates requests on the wire without modifying the client's stored chat history, on turn $k+1$ the client resends its own *undecorated* copy of turn $k$'s user message and tool results. Simply leaving historical messages `0..n-2` undecorated would change message $k$ compared to what upstream cached on turn $k$ (breaking the KV prefix cache from position $k$ onward AND restoring huge unfiltered tool outputs!).

**Solution — Deterministic Decoration Replay Ledger (Single Daemon Round-Trip `<= 45ms`)**:
1. **Session & Project Derivation**:
   - `projectId`: `X-RSION-Project` header > extracted cwd/git/url/db fingerprint from system/user message > port-mapping rule > `"cluster:<firstTurnHash>"`.
   - `sessionId`: `X-RSION-Session` header > `sha256(provider + "\0" + projectId + "\0" + canonicalPrefix(systemPrompt, firstUserTurnText)).slice(0, 24)`. *(Note: deterministic collisions for identical short first messages like `"hi"` remain safe because every replay entry is keyed on the full content+position fingerprint below.)*
2. **Deterministic Message Fingerprinting**:
   - For each historical/tail message at index `posIndex`, compute:
     `fingerprint = sha256(provider + "\0" + role + "\0" + posIndex + "\0" + canonicalJSON(originalContent))`.
3. **Single Combined Daemon Call (`POST /v1/fastpath/proxy-decorate`, `<= 45ms` fail-open)**:
   - Sends `{ sessionId, provider, scopeInput, policyHints, historicalFingerprints, latestUserText, latestToolResults }` in **ONE** loopback HTTP call (never 3 sequential calls!).
   - Receives `{ l0Locked, ledgerReplays, l1Context, toolDecorations }`.
4. **Step 1 — Session-Locked L0 Prefix (`L0_locked`, Byte-Identical Turns `1..N`)**:
   - **OpenAI Chat (`/chat/completions`)**: Append `\n\n<rsion_project_memory>\n${L0_locked}\n</rsion_project_memory>` to `messages[0]` if `role === "system" || role === "developer"` (handling both `content: string` and `content: Array<{ type: "text", text }>`), else prepend `{ role: "system", content: ... }`.
   - **OpenAI Responses (`/responses`)**: Append `<rsion_project_memory>...` to top-level `instructions` (creating `instructions` if absent; always resent every request because `instructions` is not inherited via `previous_response_id`).
   - **Anthropic (`/v1/messages`)**: Normalize `system` to content block array:
     - Absent -> `[{ type: "text", text: l0Block, ...(totalBreakpoints < 4 ? { cache_control: { type: "ephemeral" } } : {}) }]`.
     - String -> `[{ type: "text", text: orig }, { type: "text", text: l0Block, ...(totalBreakpoints < 4 ? { cache_control: { type: "ephemeral" } } : {}) }]`.
     - Array -> append `{ type: "text", text: l0Block }`; if previous last system block had `cache_control`, **move** that `cache_control` onto `l0Block` so original system + `l0Block` share one breakpoint (`<= 4` total breakpoints guaranteed!).
   - **Gemini (`:generateContent` / `:streamGenerateContent`)**: Append `{ text: l0Block }` to `systemInstruction.parts`.
   - **Never update `L0_locked` mid-session** even if new assets are promoted while the session is active!
5. **Step 2 — Historical Decoration Replay (`0 .. n-2`)**:
   - Walk every historical message/item at indices `0 .. n-2` (skipped ONLY for OpenAI `/responses` when `previous_response_id` is set, since upstream already holds prior decorated history!).
   - Look up `fingerprint` in the local bounded LRU (`512` entries/session) merged with `ledgerReplays` returned from `rsiond`'s `proxy_decorations` table.
   - If found, **replace that message's content with the exact recorded `decoratedContent` byte-for-byte**!
   - **Result**: Forwarded `messages[0 .. len_k - 1]` on turn $k+1$ is **100% byte-identical** to turn $k$'s forwarded messages (preserving full multi-turn prefix KV cache AND keeping previously filtered tool outputs compacted across the entire session!).
6. **Step 3 — Tail-Only New Decoration (`Index n-1` / Trailing Tool Results) & Ledger Recording**:
   - **L1 on Newest User Turn**:
     - OpenAI Chat: if `content` is string, append `\n\n<rsion_context>...`; if `content` is parts array, append `{ type: "text", text: "<rsion_context>..." }`.
     - OpenAI Responses: append `{ type: "input_text", text: "<rsion_context>..." }` to the last `input` item with `role === "user"` (normalizing string `input` to a message item array).
     - Anthropic: append `{ type: "text", text: "<rsion_context>..." }` to the final `user` message (after any `cache_control` marker).
     - Gemini: append `{ text: "<rsion_context>..." }` to `contents[last].parts`.
   - **L2 Rescue & ObservationFilter on Trailing New Tool Results**:
     - OpenAI Chat (`role === "tool"`): filter/append rescue handling string or parts array.
     - OpenAI Responses (`type === "function_call_output"`): filter/append rescue on `item.output`.
     - Anthropic (`tool_result` blocks inside final `user` message): handle BOTH `tool_result.content` string AND `Array<{ type: "text", text }>`.
     - Gemini (`functionResponse` parts in `contents[last]`): apply `ObservationFilter` safely on `functionResponse.response` (object -> `json_pick_fields` or compact oversized string fields preserving JSON object shape); append `PostFailureRescue` as an extra `{ text: "<rsion_rescue>..." }` part immediately after the `functionResponse` parts in `contents[last].parts`!
   - Record every newly decorated message `(fingerprint -> decoratedContent)` into the local LRU immediately AND fire-and-forget `POST /v1/proxy/ledger` to persist asynchronously!
7. **Zero-Buffering SSE Streaming Passthrough**:
   - Detects streaming (`body.stream === true` or Gemini `:streamGenerateContent` / `alt=sse`).
   - Copies upstream status & headers (`res.writeHead(...)`, `res.flushHeaders()`) and writes every raw `Buffer` chunk directly downstream (`<15ms` added TTFB).
   - Parallel non-blocking `SseTelemetryTap` extracts tool calls and exact usage/cache metrics (OpenAI `prompt_tokens_details.cached_tokens`, Anthropic `cache_read_input_tokens` / `cache_creation_input_tokens`, Gemini `usageMetadata.cachedContentTokenCount`) and posts redacted `CanonicalEvent`s to `/v1/events/ingest` on stream end.
   - **Fail-Open**: If `rsiond` is unreachable or times out (`>45ms`), forwards the caller's original unmodified request body upstream with zero error.

### 11.6 `@rsion/proxy-mcp` (L1 Universal MCP Proxy Gateway)

Built on `@modelcontextprotocol/sdk@^1.32.0`:
- **Downstream Server Transports**:
  - `stdio` (`StdioServerTransport`) — default for Claude Desktop, Cline, Roo Code, Cursor (ALL diagnostic logs go strictly to `stderr`!).
  - `http` (`StreamableHTTPServerTransport` on `http://127.0.0.1:19422/mcp`) — for web/multi-client MCP hosts.
- **Upstream Client Aggregation** (`~/.rsion/mcp-gateway.json`):
  - Supports `stdio` (`StdioClientTransport`), `streamable-http` (`StreamableHTTPClientTransport`), and `sse` (`SSEClientTransport`).
  - Automatic tool name routing map (`toolName -> { serverName, originalToolName }`); `namespaceMode: "auto"` prefixes colliding tool names as `<serverName>__<toolName>`.
- **Session-Frozen Dynamic Tool Set (Prompt-Cache Preserving)**:
  - On the **first** `tools/list` of a downstream MCP session, queries `rsiond` for active `DynamicToolPublish` (`rsion_tool_*`) tools and **freezes that published tool list for the lifetime of the session** (NEVER emits mid-session `notifications/tools/list_changed`, which would bust upstream LLM tool-definition caches!). Newly hardened tools appear automatically on the next session.
- **Interception Handlers**:
  - `ListToolsRequestSchema`: merges all upstream tools + `rsion_list_skills` + `rsion_get_skill` + session-frozen `rsion_tool_*` tools.
  - `CallToolRequestSchema`:
    1. If tool is `rsion_list_skills` / `rsion_get_skill` / `rsion_tool_*` -> execute directly against `rsiond` API.
    2. Else infer `actionCategory` (`browser_gui` for playwright/puppeteer/browser/click/navigate; `sql` for sql/postgres/sqlite/mysql/query; `http_api` for http/fetch/api/github/linear/slack; `shell` for bash/powershell/exec/terminal; else `mcp_tool`).
    3. Call `client.preAction(...)` (`<45ms` fail-open). On `decision === "block"`, return `{ isError: true, content: [{ type: "text", text: formatGuardBlock(guard) }] }`.
    4. Forward `tools/call` to upstream client.
    5. Call `client.postAction(...)`:
       - If upstream `isError === true` OR text triggers error classifier and `rescue` matched -> append `{ type: "text", text: formatRescueBlock(rescue) }`.
       - If `transform` returned -> replace verbose text block with compacted text + snapshot reference.
    6. Return result to host agent.

### 11.7 `packages/sdk-py` (Type 4 Python Agent Middleware)

Zero-dependency Python 3.10+ package (`rsion_sdk/`) using stdlib `urllib.request`, `json`, `pathlib`, `os`:
- `RsionClient(base_url="http://127.0.0.1:19421", timeout_ms=45)` reading `~/.rsion/.auth_token`, fail-open on errors/timeouts.
- Wrappers: `session_start`, `intent`, `pre_action`, `post_action`, `close_episode`, plus ready-to-use `wrap_tool(fn, name, category)` decorator compatible with LangGraph, CrewAI, Google ADK, and OpenAI Agents SDK.

---

## 12. CLI Specification (`@rsion/cli`)

Binary entries in `packages/cli/package.json`:
```json
{
  "bin": {
    "rsion": "./dist/bin.js",
    "rsion-hook": "./dist/hook-fast.js"
  }
}
```
- `dist/bin.js` parses `process.argv[2]` first and uses **dynamic `import()`** per subcommand so lightweight commands (`hook`, `pause`, `status`) never load `proxy-mcp` or `reflector`.
- `dist/hook-fast.js` imports **ONLY** Node built-ins (`node:http`, `node:fs`, `node:os`, `node:path`, `node:child_process`):
  - Discovers active port from `~/.rsion/rsiond.pid` JSON (fallback `19421`) and reads `~/.rsion/.auth_token`.
  - Streams stdin directly to `http://127.0.0.1:${port}/v1/hooks/${host}/${event}` with `45ms` HTTP timeout.
  - On `ECONNREFUSED`: attempts a debounced detached daemon auto-spawn (`child_process.spawn(process.execPath, [daemonBin], { detached: true, stdio: "ignore", windowsHide: true }).unref()`, guarded by `~/.rsion/rsiond.spawn.lock` with 5s TTL) AND **immediately fails open with `{}` and `exit 0`** on the current hook call!

### Complete CLI Command Matrix

| Command | Behavior | Exit Codes |
| :--- | :--- | :--- |
| `rsion init [--dir <path>] [--project <id>] [--no-project-files]` | Creates `~/.rsion/` + default `config.yaml` + `.auth_token` + `.otlp_token`, registers project, sets `projectionEnabled` (unless `--no-project-files`), updates `<commonGitDir>/info/exclude`. | `0` ok, `1` err |
| `rsion daemon start\|stop\|status\|restart` | Starts (`--foreground` or detached background with `windowsHide: true`), stops via PID/HTTP shutdown, or reports health/ports/queue. | `0` ok, `1` err |
| `rsion attach [claude\|codex\|pi\|all] [--scope user\|project] [--transport auto\|curl\|node]` | Auto-detects installed hosts (or specified host), idempotently installs hooks/extension/OTel logs config (with curl exit-0 coercion & Windows `curl.exe`/`pathToFileURL`), prints Codex `/hooks` trust notice, ensures `rsiond` running. | `0` ok, `1` err |
| `rsion detach [claude\|codex\|pi\|all]` | Cleanly removes ONLY RSION-managed hook/extension entries, preserving all user config. | `0` ok, `1` err |
| `rsion hook <claude\|codex> <event>` | Invokes `hook-fast.js` bridge to `rsiond`. | `0` always (fail-open) |
| `rsion proxy [--port 19420] [--project <id>]` | Launches L1 Transparent LLM API Proxy (`OpenAI`/`Anthropic`/`Gemini`), prints exact copy-paste `OPENAI_BASE_URL`, `ANTHROPIC_BASE_URL`, `GOOGLE_GEMINI_BASE_URL`, and Codex `openai_base_url` lines. | `0` on graceful stop |
| `rsion mcp-gateway [--config <path>] [--transport stdio\|http] [--port 19422] [--project <id>]` | Launches L1 Universal MCP Proxy Gateway. | `0` on graceful stop |
| `rsion stats [--project <id>] [--days 14] [--json]` | Prints repeat pitfall blocks, rescues delivered, cross-agent transfer hits, tokens saved, cloud USD spend (daily/monthly vs cap), net Token ROI, and asset counts by lifecycle status. | `0` ok |
| `rsion list [--project <id>] [--type <t>] [--status <s>] [--json]` | Lists project assets with slug, type, status, version, confidence, hits, ROI, pinned/muted flags. | `0` ok |
| `rsion inspect <asset-id-or-slug> [--revisions] [--json]` | Displays full Layer I `portableCore`, Layer II `hostOverlays`, PolicyKey, coverage metrics, and revision DAG. | `0` ok, `2` not found |
| `rsion diff <asset-id> [--from <v1>] [--to <v2>]` | Renders structured diff between two asset versions from `asset_revisions`. | `0` ok, `2` not found |
| `rsion pin <id>` / `rsion unpin <id>` | Pins/unpins asset (protected from eviction & drift downgrade). | `0` ok |
| `rsion mute <id>` / `rsion unmute <id>` | Silences/restores asset from Fast Path & Workspace Projection immediately. | `0` ok |
| `rsion rollback <id> --to <version>` | Restores `full_snapshot_json` from `asset_revisions` as a new monotonically incrementing version, re-syncs projection & hot index. | `0` ok |
| `rsion pause [--project <id>]` / `rsion resume [--project <id>]` | Pauses/resumes RSION globally or for one project (zero interventions & zero reflection while paused). | `0` ok |
| `rsion purge --project <id> --yes` | Permanently deletes all SQLite records, `~/.rsion/projects/<hash>/` files, and workspace `rsion-*` projections for project. | `0` ok |
| `rsion doctor [--json]` | Checks Node >=22.5, `node:sqlite` FTS5 + trigram, `rsiond` health, `.auth_token`/`.otlp_token` perms, attached host configs (including Codex `/hooks` trust notice), cloud API key env vars, and budget headroom. | `0` healthy, `1` issues |

---

## 13. Parallel Builder Work-Split Plan (Non-Overlapping Ownership)

To eliminate **all `pnpm-lock.yaml`, root `tsconfig.json`, and inter-package build conflicts**, execution follows 6 strictly topological waves with a **full-workspace Wave 0 bootstrap**:

- **Lockfile & Root Config Rule**: Wave 0 creates ALL 18 package directories (`package.json` with final pinned dependencies, `tsconfig.json` with exact references, minimal `src/index.ts` stub, placeholder test), complete root `tsconfig.json`, and runs ONE `pnpm install` committing `pnpm-lock.yaml`. Builders in Waves 1–5 **MUST NEVER** edit root files, `pnpm-lock.yaml`, or any `package.json` outside their owned package (if a new external dependency is ever needed, request it on the board for centralized addition by Wave 0 owner).
- **Independent L3 Testing**: Wave 2C exports `createStubDaemonServer()` from `@rsion/sdk-ts/testing` implementing §10.2 route contracts, so Wave 3C (`adapters`) and Wave 3D (`proxies`) run full HTTP integration tests completely independently BEFORE Wave 4 (`daemon`) exists!

| Wave | Builder Role | Owned Paths (Exclusive Write Scope) | Depends On | Exit Gate |
| :---: | :--- | :--- | :---: | :--- |
| **Wave 0** | `bootstrap-workspace` | Root config files (`LICENSE`, `package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json`, `tsconfig.json`, `vitest.config.ts`, `.gitignore`, `pnpm-lock.yaml`), all 18 package skeletons (`package.json` + `tsconfig.json` + stub `src/index.ts`), AND complete implementation of `packages/uhal/**` | *(none)* | Single `pnpm install`, `pnpm build` exits `0` across all 17 TS packages, `@rsion/uhal` unit tests pass |
| **Wave 1A** | `builder-security` | `packages/security/src/**` | Wave 0 | Redaction, length-aware entropy, `.rsionignore`, PolicyKey resolution & enforcement, Constitution, ReDoS check tests pass |
| **Wave 1B** | `builder-scope` | `packages/scope/src/**` | Wave 0 | All 6 `ProjectScope` resolvers (incl. worktree `commondir` & monorepo) + Drift Anchor tests pass |
| **Wave 1C** | `builder-cloud` | `packages/cloud-router/src/**` | Wave 0 | Strict Wire Schemas, OpenAI/Anthropic/Gemini **wire-level HTTP mock tests** (429/5xx/headers/`tool_use`/usage), `mock` provider & race-free USD reservation circuit breaker pass |
| **Wave 2A** | `builder-storage` | `packages/storage/src/**` | Wave 0, 1A | `node:sqlite` WAL + `assets_fts` + `assets_fts_tri` CJK retrieval, `proxy_decorations`, migrations, `plainRow()`, atomic `~/.rsion/` mirror & rollback tests pass |
| **Wave 2B** | `builder-verifiers` | `packages/verifiers/src/**` | Wave 0, 1C | All 4 Domain `VerifierPlugin`s + aggregator unit tests pass |
| **Wave 2C** | `builder-sdk` | `packages/sdk-ts/src/**`, `packages/sdk-py/**` | Wave 0, 1A, 1B | `RsionClient` fail-open timeout, TS middleware, `@rsion/sdk-ts/testing` `createStubDaemonServer()`, and Python stdlib unittest pass |
| **Wave 3A** | `builder-core-proj` | `packages/core/src/**`, `packages/projector/src/**` | Wave 1A, 1B, 2A | FastPathEngine L0 lock, per-session L1 de-dup, CJK+Latin FTS5 ranking, Knapsack, declarative ObservationFilter, P99 < 30ms & 45ms fail-open; `.agents/skills/`, `AGENTS.md` fence, worktree `commondir/info/exclude` tests pass |
| **Wave 3B** | `builder-reflector` | `packages/reflector/src/**` | Wave 1A, 1B, 1C, 2A, 2B | Friction scorer, `allowCloudForRestricted`, Decoupler, Gene/Skill/Playbook/Plugin distillers, all 5 PRD Admission Gates (incl. EvoPrivacy Policy-Key binding), Drift, RoVeRSI, PinPatch, Meta-RSI replay tests pass |
| **Wave 3C** | `builder-adapters` | `packages/adapter-pi/src/**`, `packages/adapter-claude/src/**`, `packages/adapter-codex/src/**` | Wave 2C | Pi 1.11.0 compile-time conformance + full lifecycle + `pathToFileURL` installer; Claude hooks JSON + curl exit-0 coercion; Codex `hooks = true` + OTLP `/v1/logs` TOML + PS 5.1 stdin test (all tested against `@rsion/sdk-ts/testing` stub daemon!) |
| **Wave 3D** | `builder-proxies` | `packages/proxy-llm/src/**`, `packages/proxy-mcp/src/**` | Wave 2C | OpenAI Chat & Responses / Anthropic / Gemini SSE streaming + **Decoration Replay Ledger** full-prefix byte-stability + HTTP hygiene tests; MCP stdio & Streamable HTTP gateway + session-frozen dynamic tools tests (against stub daemon!) |
| **Wave 4** | `builder-daemon` | `packages/daemon/src/**` | Wave 3A, 3B, 3C | `rsiond` loopback HTTP API, `.auth_token` + `.otlp_token`, implicit session upsert, `AsyncWriteBuffer` (`busy_timeout<=20ms`), **`node:worker_threads` ConsolidationWorker**, Codex OTLP `/v1/logs` & `/v1/traces` receiver, ScriptedTool `execFile(shell:false)` runner tests pass |
| **Wave 5** | `builder-cli-e2e` | `packages/cli/src/**`, `tests/e2e-cross-agent/**`, `tests/benchmarks/**` | Wave 3D, 4 | Full `pnpm test` (`tsc -b && vitest run`), all Acceptance Tests `AT-01..AT-18` & 30-session ROI benchmark pass |

---

## 14. Executable End-to-End Acceptance Test Matrix

All tests `AT-01` through `AT-18` MUST run **100% offline, deterministically, and hermetically** using `RSION_HOME=<tmpDir>`, ephemeral ports (`0`), mock upstream HTTP/MCP servers, and `@rsion/cloud-router`'s `mock` provider via `pnpm test`. No real API keys or internet access required.

| ID | PRD Requirement Verified | Automated Test File | Concrete Pass Assertions |
| :--- | :--- | :--- | :--- |
| **AT-01** | MIT Open-Source, Monorepo Build & Acyclic DAG | `tests/e2e-cross-agent/at01-build-dag.test.ts` | `LICENSE` is MIT; every `package.json` has `"license": "MIT"` & `"type": "module"`; `pnpm build` exits `0`; workspace dependency graph topological sort detects 0 cycles; zero `better-sqlite3` or Ollama references in `package.json`. |
| **AT-02** | `node:sqlite` WAL + Dual FTS5 (EN + CJK) + Atomic `~/.rsion/` Mirror + Rollback | `tests/e2e-cross-agent/at02-storage-wal-fts5.test.ts` | `PRAGMA journal_mode` returns `wal`; FTS5 query with hostile punctuation (`"foo:bar (baz)*"`) succeeds; CJK test (`'pnpm 安装依赖报错 EPERM'` queried with `"依赖"` and `"依赖报"`) returns exact match via `assets_fts_tri` + 2-char CJK fallback; concurrent 50 writes + 100 reads succeed with zero `SQLITE_BUSY`; human-readable YAML/`SKILL.md` files match SQLite; rollback restores exact prior snapshot as version `v+1`. |
| **AT-03** | Redact Before Disk & Before Cloud (Regex + Length-Aware Entropy + `.rsionignore`) | `tests/e2e-cross-agent/at03-security-redaction.test.ts` | Feed AWS, GitHub, OpenAI, Anthropic, Stripe, JWT, PEM key, Postgres DSN, 28-char & 40-char high-entropy secrets + `.env` read -> verify **0 plaintext matches** in `rsion.db` bytes, `~/.rsion/projects/**` files, AND outbound CloudRouter payloads; verify Admission Gate 3a rejects forced-secret mock candidate. |
| **AT-04** | EvoPrivacy Policy-Key Resolution, Binding Gate & Retrieval Isolation | `tests/e2e-cross-agent/at04-evoprivacy.test.ts` | Verify `config.yaml` `policies.rules[]` stamps `PolicyKey` authoritatively on sessions; verify Gate 3b rejects mixed-source episodes (`GATE3_POLICY_MIXED_SOURCES`) and sensitivity downgrade (`restricted` -> `internal`, `GATE3_POLICY_DOWNGRADE`); verify `allowCloudForRestricted: false` skips cloud reflection on `restricted` episodes; verify retrieval from wrong `authContext`, lower `sensitivityTier`, or other `projectId` leaks **0** assets while authorized query hits 100%. |
| **AT-05** | Immutable Safety Constitution & Zero Auto-Approval | `tests/e2e-cross-agent/at05-constitution.test.ts` | PreActionGuard blocks `git commit --no-verify`, `chmod 777`, `NODE_TLS_REJECT_UNAUTHORIZED=0`, `--dangerously-skip-permissions`. Admission Gate 2 rejects mock reflector candidates containing `--skip-tests` or `test.skip` AND unsafe ReDoS regexes (`(a+)+`, `(a|a)*`). Claude/Codex adapters NEVER emit `permissionDecision: "allow"` and ALWAYS exit `0`. |
| **AT-06** | All 6 Domain-Agnostic `ProjectScope` Resolvers | `tests/e2e-cross-agent/at06-scope-resolvers.test.ts` | Verify deterministic `projectId` + `subScope` for: Git repo + Monorepo subpackage + Git worktree (`.git` file + `commondir`), workspace dir, web origin + tenant, DB DSN/schema (password stripped), explicit tag, and session intent cluster. |
| **AT-07** | All 4 Pluggable Domain Verifiers + Anti-Sycophancy | `tests/e2e-cross-agent/at07-verifiers.test.ts` | Verify `CliCodeGitVerifier` (pass on recovery, `reverted` on git revert), `McpApiSqlVerifier` (HTTP 4xx->2xx & SQL error->ok), `BrowserGuiDomVerifier` (3x repeat-click loop -> `verified_fail`; DOM hash jump -> `verified_pass`), `UserSteeringAndRubricVerifier` (ZH/EN correction -> `verified_fail`; unverified user claim rejected as `empirical_invariant` by Gate 1, accepted only as `user_preference`). |
| **AT-08** | Pure Cloud Tiered Routing + Wire-Level HTTP + Race-Free USD Circuit Breaker | `tests/e2e-cross-agent/at08-cloud-budget.test.ts` | 1-turn clean Q&A (`frictionScore = 0`) invokes **0** cloud calls (`$0.00`). High-friction error recovery invokes Tier 1; complex multi-step invokes Tier 2. Concurrent 2-call burst near `dailyUsdCap` cannot breach cap due to in-memory reservation; exceeding cap marks subsequent episodes `skipped_budget` while Fast Path continues serving immunity! |
| **AT-09** | All 5 PRD Admission Gates + Onus Predecessor + MAP-Elites Niche Preservation | `tests/e2e-cross-agent/at09-admission-mapelites.test.ts` | Verify each of Gates 1–5 (External Grounding, Constitution/ReDoS, EvoPrivacy Policy-Key + Secret, RRSI Budget/Overfit, Onus Predecessor) independently rejects bad candidates with exact reason codes; verify filling `shell:build_test` beyond `maxActiveAssetsPerNiche=8` evicts ONLY lowest utility inside `shell:build_test` and NEVER evicts a low-frequency `shell:release` asset. |
| **AT-10** | Fast Path Latency Under Concurrent Worker Load & 45ms Fail-Open SLA | `tests/e2e-cross-agent/at10-fastpath-sla.test.ts` | Populate 1,000 assets (EN + ZH) in SQLite. Trigger an active Worker-thread consolidation + Gate 5 replay flush **concurrently** while issuing 200 sequential `intent` (incl. ZH query) + `pre-action` + `post-action` calls against `rsiond` -> assert daemon server-side `P95 < 20ms`, `P99 < 45ms` (in-process engine `P99 < 30ms`) with zero `SQLITE_BUSY` errors. Verify per-session L1 de-dup suppresses repeat L1 injection on turn 2 and re-enables after `/v1/fastpath/compact`. Simulate unreachable/hung daemon -> `RsionClient` and `hook-fast.js` fail-open with exit code `0` and empty directives. |
| **AT-11** | **Flagship Cross-Agent Shared Brain (Claude Code → Codex & Pi)** | `tests/e2e-cross-agent/at11-cross-agent-transfer.test.ts` | Run failing->fixed build & multi-step workflow via **Claude Code hook adapter** -> flush Worker consolidation -> verify Dual-Layer `StrategyGene` + `ProceduralSkill` created & projected to `.agents/skills/rsion-<slug>/SKILL.md` -> immediately open new sessions in **Codex CLI adapter** AND **Pi L4 extension** on same project -> verify BOTH receive L0 warm start, `PostFailureRescue` on error signature, and `SkillDispatch` reuse! |
| **AT-12** | Pi L4 Native Extension Conformance & Full Lifecycle | `tests/e2e-cross-agent/at12-adapter-pi.test.ts` | Compile-time conformance against real `@earendil-works/pi-coding-agent@^1.11.0` `ExtensionFactory`/`ExtensionAPI` types; mount `rsionPiExtension` on faithful `MockPiExtensionAPI`: verify `session_start` reads `ctx.sessionManager.getSessionId()`, registers `rsion_get_skill` + frozen `rsion_tool_*` via `pi.registerTool`; `before_agent_start` injects byte-identical L0 across turns & post-compaction; `input` appends de-duped L1 at tail; `tool_call` maps `powershell`->`shell` & blocks constitution violation; `tool_result` applies `ObservationFilter` + `PostFailureRescue` AND clears `structuredContent: undefined`; `session_compact` resets L1 de-dup; `installPiExtension` generates `pathToFileURL`-encoded `index.mjs`; `/rsion stats` works. |
| **AT-13** | Codex CLI Hooks (`hooks=true`) + OTLP `/v1/logs` Receiver + Worktree Projection | `tests/e2e-cross-agent/at13-adapter-codex-otel.test.ts` | `rsion attach codex` writes valid TOML (`smol-toml` round-trip passes) with `[features] hooks = true`, `[otel] exporter` -> `127.0.0.1:<otlpPort>/v1/logs` using ingest-only `.otlp_token` (verify `.otlp_token` is rejected with `401` on control port `19421`!), and `hooks.json` with Windows `curl.exe` + `'@-'` + `; exit 0`; empirically verify `powershell.exe -NoProfile -Command` delivers piped stdin JSON on Windows; POST recorded Codex OTLP `/v1/logs` fixture (`codex.sse_event`, `codex.tool_result`, `codex.user_prompt` with secret) -> verify token/cache metrics stored & secrets redacted; verify `AGENTS.md` user content outside fence preserved byte-for-byte; verify worktree `<commondir>/info/exclude` updated and `.gitignore` untouched! |
| **AT-14** | Transparent LLM Proxy (OpenAI Chat & Responses / Anthropic / Gemini) SSE + Full-Prefix Cache Proof | `tests/e2e-cross-agent/at14-proxy-llm-cache.test.ts` | Spin up local mock upstream SSE servers for all 4 SDK-shaped paths: `/v1/openai/chat/completions`, `/v1/openai/responses`, `/v1/anthropic/v1/messages` (no `/v1/v1/`!), `/v1/gemini/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse`. Send 3-turn streaming tool conversations (with client resending its own undecorated history each turn, AND inserting a new high-priority L0 asset between Turn 1 and Turn 2!). Assert: (1) SSE chunks stream incrementally (TTFB delta `< 30ms`, `accept-encoding: identity`, accurate `content-length`), (2) **Full forwarded prefix `messages[0..len_k-1]` on Turn `k+1` is 100% byte-identical to Turn `k`'s forwarded messages** via the Decoration Replay Ledger (L0 frozen + past L1/rescue/filter replayed identically!), (3) filtered verbose tool output stays filtered on Turns 2 & 3, (4) Anthropic breakpoints `<= 4`, (5) downstream abort cancels upstream, (6) cache/token usage ingested to `rsiond`. |
| **AT-15** | Universal MCP Proxy Gateway (Stdio + Streamable HTTP) + Frozen Dynamic Tools | `tests/e2e-cross-agent/at15-proxy-mcp.test.ts` | Connect mock Playwright + SQL upstream MCP servers behind `proxy-mcp` (test both `stdio` and `StreamableHTTP`). Assert `tools/list` aggregates upstream + `rsion_get_skill` + `rsion_tool_*` AND stays frozen mid-session even if a new `ScriptedTool` is promoted (appearing on next session); `tools/call` blocks constitution violation, injects `PostFailureRescue` on simulated SQL/DOM error, compacts 4,000-token noisy DOM output via `ObservationFilter`, and records telemetry for `BrowserGuiDomVerifier` / `McpApiSqlVerifier`. |
| **AT-16** | Drift-Triggered Plasticity & Coverage-Guided `PinPatch` | `tests/e2e-cross-agent/at16-drift-pinpatch.test.ts` | Promote Skill & Gene to `proven` (verified frozen on clean turns). Mutate workspace `package.json` -> next `session_start` transitions assets to `suspect`. Simulate Skill execution where `step_2` fails -> `PinPatch` emits targeted patch updating ONLY `step_2` while preserving `step_1` and `step_3` verbatim; passes Gate 5 and returns to `active`. |
| **AT-17** | Type 4 SDK Middleware (`@rsion/sdk-ts` + `packages/sdk-py`) | `tests/e2e-cross-agent/at17-sdks.test.ts` | Run TS middleware lifecycle against live `rsiond` (pre-action guard, rescue, implicit session recovery, close). If `python` / `python3` available in environment, execute `packages/sdk-py` unittest against the same `rsiond` instance. |
| **AT-18** | CLI Governance Suite & 30-Session ROI Benchmark | `tests/e2e-cross-agent/at18-cli-governance.test.ts` & `tests/benchmarks/roi-30-sessions.test.ts` | Exercise CLI `init`, `list`, `inspect`, `diff`, `pin`, `mute`, `rollback`, `pause`, `resume`, `stats --json`, `doctor --json`, `purge`. Run 30-session multi-agent benchmark simulation proving: Repeat Pitfall Rate drops `>= 70%`, Asset Break-Even `<= 5` hits, Net Token ROI `>= 3.0x`, Negative Misguidance Rate `< 1%`. |
| **AT-LIVE** *(opt-in)* | Real Cloud API Live Smoke Test | `tests/e2e-cross-agent/live-cloud.test.ts` | Skipped unless `RSION_LIVE_TEST=1` and valid `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` / `GEMINI_API_KEY` present. Verifies real structured JSON output from live cloud provider + cost ledger accounting. |
