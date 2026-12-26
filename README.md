<div align="center">

# RSION

### Universal, Local-First Harness-RSI Engine for AI Agents

**Make any AI agent — Claude Code, Codex CLI, Pi, MCP clients, LLM Proxy users, and custom TS/Python agents — compound intelligence per project without breaking prompt caches or blocking the foreground loop.**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >=22.5](https://img.shields.io/badge/Node.js-%3E%3D22.5-339933.svg)](https://nodejs.org/)
[![TypeScript 5.9](https://img.shields.io/badge/TypeScript-5.9-3178C6.svg)](https://www.typescriptlang.org/)
[![SQLite Built-in](https://img.shields.io/badge/Storage-node%3Asqlite%20WAL%20%2B%20FTS5-003B57.svg)](https://nodejs.org/api/sqlite.html)
[![Offline Suite](https://img.shields.io/badge/Acceptance%20Suite-206%20TS%20%2B%204%20Py%20Passed-brightgreen.svg)](#verification--benchmarks)

**English** | [简体中文](./README.zh-CN.md)

[Why RSION](#why-rsion) · [Architecture](#architecture) · [Quickstart](#quickstart) · [Host Integrations](#host-integrations) · [Safety & Privacy](#safety-privacy--governance) · [Benchmarks](#verification--benchmarks) · [Docs](#documentation)

</div>

---

## Why RSION?

Modern AI agents are remarkably capable within a single session, yet they remain **stateless contractors** across sessions and across tools:

| Pain Point | What Happens Today | How RSION Solves It |
| :--- | :--- | :--- |
| **1. Repeated Failure Loops** | Agents hit the same environment pitfalls, dependency/permission traps, API/SQL errors, or UI dead-ends session after session. | **Atomic Strategy Genes & Pitfall Antibodies** — distills verified *failure → recovery* chains into compact, provenance-backed guards delivered via `PreActionGuard` or millisecond `PostFailureRescue`. |
| **2. Workflows Never Become Skills** | Multi-step workflows (scaffolding, releases, test suites, debugging, SaaS/browser flows) require 5–10 exploratory retries every time. | **Contrastive Skill Crystallizer (`SKILL-KD` + `SkillPlumber` + `PinPatch`)** — strips dead-ends into portable `.agents/skills/rsion-*/SKILL.md`, tracks instruction-level coverage, repairs failing steps surgically, and hardens stable workflows into deterministic `ScriptedTool`s. |
| **3. Cold-Start Amnesia** | Every new session forgets project conventions, fragile files, and corrections you already gave yesterday. | **ACE Incremental Project Playbook + Budgeted Warm-Start** — maintains delta-curated project invariants (preventing context collapse), separates verified facts from user preferences, and injects a session-locked `L0` prefix without busting prompt caches. |
| **4. Cross-Agent Fragmentation** | Switching between Claude Code, Codex CLI, Pi, Cursor/MCP, or custom SDK agents resets everything. | **Universal Harness Abstraction Layer (UHAL) + Dual-Layer Asset IR** — separates portable project-invariant `portableCore` from host/model-specific `hostOverlays` so lessons learned in Claude Code transfer immediately to Codex, Pi, MCP, and LLM Proxy. |

### Built on Harness-Level RSI Principles

Grounded in the empirical findings mapped in [`lobehub/awesome-rsi`](https://github.com/lobehub/awesome-rsi), RSION avoids the classic failure modes of naive RAG memory and unverified self-rewriting:

- **No unverified reflection**: Empirical invariants require external machine/domain verification (4 pluggable domain verifiers: CLI/Code/Git, MCP/API/SQL, Browser/GUI AnchorGUI, User Steering + Rubric) — never trusting an agent's self-reported *"Done!"*.
- **No blind skill erosion**: Skills evolve via coverage-guided surgical patches (`PinPatch`) checked against predecessors (`Onus` / `RoVeRSI`) rather than destructive feedback-free rewrites.
- **No steady-state regression**: Proven assets freeze in steady state and unfreeze selectively when drift anchors (manifests, lockfiles, schemas, models) change, while OS/container runtime safeguards (`MSYS_NO_PATHCONV`, `/testbed`) stay exempt from manifest drift across commits.
- **Zero-rollout cloud economics & low-overhead evolution**: Unified Two-Stage reflection (`reflect_plan` + gated Tier-2 `distill_skill`/`pin_patch`) runs asynchronously on pure Cloud LLM APIs (BYOK — zero local models/Ollama required), defers noisy low-signal failures until 2-Hit confirmation, skips clean covered warm runs at `$0.00` (while preserving continual learning on uncovered source edits), strips hex error hashes safely during `ScriptedTool` synthesis, promotes zero-failure skills directly at 3 hits, and enforces daily/monthly USD circuit breakers.

---

## Architecture

RSION runs a **Local-First Fast Path (<50ms)** decoupled from a **Two-Timescale Async Harness-RSI Loop** inside `node:worker_threads`:

```mermaid
flowchart TD
    Hosts["Any AI Agent Host\nPi (L4) · Claude Code (L3) · Codex CLI (L3) · LLM Proxy (L1) · MCP Gateway (L1) · TS/Py SDK"] <--> UHAL["UHAL — Universal Harness Abstraction Layer\nCapability Negotiation (L1-L4) · Canonical Events · Cache-Safe Directives"]

    subgraph FastPath["Foreground Fast Path (Pure Local, P99 < 50ms, 45ms Fail-Open)"]
        UHAL --> L01["Cache-Preserving L0/L1 Injection\n(Byte-Frozen L0 + Session L1 De-dup)"]
        UHAL --> Guard["PreActionGuard & O(1) PostFailureRescue"]
        UHAL --> Filter["Declarative ObservationFilter (Zero eval)"]
        UHAL --> Tools["Dynamic Skill & ScriptedTool Dispatch"]
        L01 & Guard & Filter & Tools --> UHAL
    end

    UHAL -.->|"Async Redacted Events + Coverage + OTLP"| Security["Pre-Disk & Pre-Cloud Redaction\n+ EvoPrivacy Policy-Key + Scope Resolver"]

    subgraph Inner["Fast Inner Loop (worker_threads + Pure Cloud Tier 1/2 APIs)"]
        Security --> Verifiers["4 Pluggable External Verifiers\n(CLI/Git · MCP/API/SQL · Browser/GUI · Steering/Rubric)"]
        Verifiers --> Distill["Friction-Gated Distillers\n(Strategy Genes · SKILL-KD · ACE Delta · Plugins)"]
        Distill --> Gates["5 Locked Admission Gates\n(Grounding · Constitution · EvoPrivacy · RRSI/MAP-Elites · Onus)"]
        Gates --> Store[("node:sqlite WAL + Dual EN/CJK FTS5\n+ ~/.rsion/ Human-Readable Mirror")]
    end

    Store --> FastPath

    subgraph Outer["Slow Outer Loop (Meta-RSI)"]
        Store --> Drift["Drift Plasticity + RoVeRSI + PinPatch"]
        Store --> Meta["5-Component Shadow Replay Optimizer\n(Analyzer · Distiller · Retriever · Verifier · Patcher)"]
        Drift --> Store
        Meta --> Inner
    end
```

### How RSION Compares

| Capability | Generic Memory Layers *(Mem0 / Zep)* | Single-Host Self-Evolving Agents | Static Rules *(`CLAUDE.md` / `.cursorrules`)* | **RSION** |
| :--- | :--- | :--- | :--- | :--- |
| **Works with Existing Agents** | Explicit SDK/MCP calls | Requires switching runtime | Fragmented per host | **L1–L4 drop-in (Pi, Claude Code, Codex, LLM Proxy, MCP, TS/Py SDK)** |
| **Prompt-Cache Preservation** | Often mutates system prefix | Host-specific | Static only | **Byte-frozen L0 + Decoration Replay Ledger across turns `0..n-2`** |
| **Experience Representation** | Flat text snippets | Host-coupled | Bloated static prose | **Strategy Genes + Coverage-Tracked Skills + ACE Playbook + Runtime Plugins** |
| **Cross-Agent Brain Sharing** | Partial | No | No | **Dual-Layer IR (`portableCore` + `hostOverlays`)** |
| **Anti-Degradation & Safety** | Weak | Basic | Manual only | **5 Admission Gates, EvoPrivacy Policy-Key, Immutable Safety Constitution, Drift Plasticity** |
| **Compute & Zero Native Deps** | Often vector DB + local setup | Varies | None | **Built-in `node:sqlite` (zero C++ builds) + pure Cloud BYOK with USD circuit breaker** |

---

## Prerequisites

- **Node.js `>= 22.5.0`** *(verified on `v24.22.3`; uses built-in `node:sqlite` WAL + FTS5 with zero C++ native compilation)*
- **pnpm `11.x`**
- **Python `>= 3.10`** *(optional — only for `packages/sdk-py`, zero pip dependencies)*
- A Cloud LLM API key (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or `GEMINI_API_KEY`) for background Tier 1/2 consolidation *(Tier 0 local Fast Path runs offline at `$0.00`)*.

---

## Quickstart

```bash
git clone https://github.com/Arnold3395/RSION.git
cd RSION
pnpm install
pnpm build

# 1. Initialize ~/.rsion/config.yaml, tokens, and current project scope
node packages/cli/dist/bin.js init

# 2. Start the local loopback daemon (rsiond + worker_threads)
node packages/cli/dist/bin.js daemon start

# 3. Verify environment, node:sqlite FTS5+trigram, tokens, and cloud keys
node packages/cli/dist/bin.js doctor
```

*(Tip: link the CLI globally with `pnpm --filter @rsion/cli link --global` to invoke `rsion` directly from any directory.)*

---

## Host Integrations

### 1. Flagship Hosts: Pi (L4), Claude Code (L3), Codex CLI (L3)

```bash
# Auto-detect and attach all installed flagship hosts
rsion attach all --transport auto

# Or attach individually:
rsion attach pi                                      # L4 native Extension (~/.pi/agent/extensions/rsion)
rsion attach claude --scope user --transport auto    # L3 native hooks (~/.claude/settings.json)
rsion attach codex --transport auto                  # L3 hooks.json + [features] hooks=true + OTLP /v1/logs
```

- **Pi (`@rsion/adapter-pi`)**: Subscribes directly to Pi's `ExtensionAPI` (`session_start`, `before_agent_start`, `input`, `tool_call`, `tool_result`, `session_compact`, `session_shutdown`), freezes `pi.registerTool()` registrations at `session_start`, clears `structuredContent` cleanly on output transforms, delivers `PreActionGuard` `warn` advisories inline inside matching `tool_result` blocks (`pendingWarnAdvisories`) so warnings reach headless and interactive LLM contexts alike, exposes `/rsion` TUI commands, and loads projected `.agents/skills/rsion-*` natively.
- **Claude Code (`@rsion/adapter-claude`)**: Idempotently merges all 8 lifecycle hooks using a zero-third-party-dep runner (`rsion-hook`) with `45ms` fail-open and strict Zero Auto-Approval (`permissionDecision: "allow"` is never emitted).
- **Codex CLI (`@rsion/adapter-codex`)**: Configures `[features] hooks = true`, `hooks.json` (with Windows PowerShell 5.1 safe `curl.exe` quoting and forced exit-0 fail-open), and OTLP `/v1/logs` telemetry authenticated with an isolated ingest-only `~/.rsion/.otlp_token`. Run `/hooks` once inside Codex CLI to trust the installed hooks.
- **Workspace Projection (L2)**: Active/Proven skills project atomically into `.agents/skills/rsion-<slug>/SKILL.md` (plus `.claude/skills/`), and managed `AGENTS.md` fences never touch user-authored text or `.gitignore` (managed exclusions go to worktree-safe `<commonGitDir>/info/exclude`).

### 2. Transparent LLM API Proxy (L1 — Any Closed or 3rd-Party Agent)

```bash
rsion proxy --port 19420
```

Point any OpenAI, Anthropic, or Gemini client at the local loopback proxy:

```bash
OPENAI_BASE_URL=http://127.0.0.1:19420/v1/openai
ANTHROPIC_BASE_URL=http://127.0.0.1:19420/v1/anthropic
GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:19420/v1/gemini
```

- Supports **OpenAI Chat Completions**, **OpenAI Responses API**, **Anthropic Messages API** *(intentionally omits trailing `/v1` because Anthropic SDKs append `/v1/messages`)*, and **Gemini GenerateContent** with zero-buffering SSE passthrough.
- Maintains a **Decoration Replay Ledger** (`proxy_decorations` + per-session LRU) keyed by original client message index so turns `0..n-2` stay **100% byte-identical** across turns — preserving upstream KV/prefix prompt caches while keeping `ObservationFilter` token savings intact.

### 3. Universal MCP Proxy Gateway (L1 — Claude Desktop, Cline, Roo Code, Browser/DB MCP)

Configure upstream MCP servers (`stdio`, Streamable HTTP, or SSE) in `~/.rsion/mcp-gateway.json`, then run:

```bash
# Stdio downstream (strictly stderr-only logs)
rsion mcp-gateway --stdio

# Loopback Streamable HTTP downstream (http://127.0.0.1:19422/mcp)
rsion mcp-gateway --http --port 19422
```

Wraps `tools/call` with `PreActionGuard`, `PostFailureRescue`, and `ObservationFilter`, and freezes dynamically exposed `rsion_tool_*` / `rsion_get_skill` schemas per session so tool definitions never churn mid-conversation.

### 4. TypeScript & Python SDK Middleware (L4 — LangGraph, CrewAI, Google ADK, OpenAI Agents)

**TypeScript (`@rsion/sdk-ts`)**:

```typescript
import { createRsionMiddleware } from "@rsion/sdk-ts";

const rsion = createRsionMiddleware({ scopeInput: { cwd: process.cwd() } });
const turn = await rsion.beforeModelCall({
  systemPrompt: "You are a helpful engineering agent.",
  userPrompt: "Run the test suite and fix failing assertions"
});
const safeShell = rsion.wrapTool("bash", async ({ command }: { command: string }) => runCmd(command));
// ...
await rsion.onSessionEnd();
rsion.close();
```

**Python (`packages/sdk-py`, Python 3.10+ stdlib only, zero pip dependencies)**:

```python
from rsion_sdk import RsionMiddleware

mw = RsionMiddleware(scope_input={"cwd": "."})

@mw.wrap_tool(name="postgres_query", category="sql")
def query_db(sql: str) -> str:
    ...

# Built-in duck-typed framework adapters (zero extra deps):
# mw.as_langgraph_node(node_fn)
# mw.as_crewai_tool_hooks()
# mw.as_adk_callbacks()
# mw.as_openai_agents_hooks()
```

---

## Cloud API BYOK Configuration

RSION uses pure Cloud API tiered routing in `~/.rsion/config.yaml` (no local models / Ollama):

```yaml
version: 1
daemon:
  host: "127.0.0.1"
  port: 19421
  otlpPort: 43180
  fastPathTimeoutMs: 45
budget:
  dailyUsdCap: 1.00
  monthlyUsdCap: 15.00
  maxProjectMutationsPer24h: 10
  maxActiveAssetsPerNiche: 8
reflection:
  allowCloudForRestricted: false
  frictionThresholdTier1: 25
  frictionThresholdTier2: 65
  tier1:
    provider: "openai"       # openai | anthropic | gemini | mock
    model: "gpt-4o-mini"
    apiKeyEnv: "OPENAI_API_KEY"
  tier2:
    provider: "anthropic"
    model: "claude-sonnet-4-6"
    apiKeyEnv: "ANTHROPIC_API_KEY"
```

---

## Safety, Privacy & Governance

RSION treats evolutionary safety as a non-negotiable invariant:

- **Local-First & Loopback-Only**: All daemons and proxies bind strictly to `127.0.0.1`. Master IPC requires `~/.rsion/.auth_token` (`0600`); Codex OTLP uses an isolated ingest-only `~/.rsion/.otlp_token`.
- **Pre-Disk & Pre-Cloud Redaction**: 12 secret categories (AWS, GitHub, OpenAI, Anthropic, Google, Stripe, Slack, JWT, PEM keys, credentialed DSNs, auth headers, inline secrets) + length-aware Shannon entropy detection + `.rsionignore` masking run **before** writing to SQLite or calling any cloud API.
- **EvoPrivacy Policy-Key Isolation**: Every learned asset is bound to `(projectId, authContext, sensitivityTier)`. Gate 3b rejects mixed-source or tier-downgraded candidates, and `allowCloudForRestricted` defaults to `false`.
- **Immutable Safety Constitution & Zero Auto-Approval**: Deeply frozen rules reject shortcut hacks (`--no-verify`, `--force`, test skipping/deletion, TLS/auth disabling, `chmod 777`, sandbox bypasses). RSION never auto-approves host tool prompts.
- **Full Transparency & Rollback**: All assets mirror as human-readable YAML/Markdown under `~/.rsion/projects/<hash>/` and can be governed via CLI (with read-only SQLite fallback even when `rsiond` is stopped):

| Command | Purpose |
| :--- | :--- |
| `rsion status [--json]` / `rsion doctor [--json]` | Check daemon health, budget headroom, `node:sqlite` FTS5, tokens, and attached hosts |
| `rsion stats [--project <id>] [--days 14] [--json]` | Inspect pitfall blocks, rescues, cross-agent hits, break-even ratio, and USD/Token ROI |
| `rsion list [--project <id>] [--type <t>] [--status <s>] [--q <query>]` | Search and browse evolved Strategy Genes, Skills, Playbook Deltas, and Plugins |
| `rsion inspect <id-or-slug> [--revisions]` / `rsion diff <id> [--from v1 --to v2]` | Inspect Layer I `portableCore`, Layer II `hostOverlays`, PolicyKey, and revision DAG |
| `rsion pin\|unpin <id>` · `rsion mute\|unmute <id>` | Lock critical assets against drift/eviction or silence an asset immediately |
| `rsion rollback <id> --to <version>` | Roll back an asset revision monotonically |
| `rsion pause\|resume [--project <id>]` · `rsion reflect flush` | Pause/resume interventions or flush background consolidation immediately |
| `rsion purge --project <id> --yes` | Permanently erase SQLite records, local mirrors, and projected `rsion-*` files |

---

## Verification & Benchmarks

RSION ships with a deterministic offline acceptance suite (`AT-00` through `AT-19`) plus an opt-in live cloud smoke test (`AT-LIVE`):

```bash
pnpm build                                # Topological build across all 18 TS packages
pnpm typecheck                            # Full tsc -b --force check
pnpm --filter @rsion/adapter-pi typecheck # Compile-time check against real Pi 1.11.0 types
pnpm test                                 # Full offline unit + E2E (AT-00..AT-17) + benchmarks (AT-18, AT-19)
pnpm test:e2e                             # Cross-agent E2E acceptance suite only
pnpm test:bench                           # Longitudinal ROI & Meta-RSI benchmark
RSION_LIVE_TEST=1 pnpm test:live          # Opt-in live Cloud API smoke test (requires real API key)

# Multi-environment A/B & SWE-Bench-CL evaluation harnesses
pnpm eval:ab:dry                          # Dry-run 9-suite multi-stack A/B harness
pnpm eval:ab:live                         # Live 9-suite production A/B experiment
pnpm eval:swebench-cl:dry                 # Dry-run SWE-Bench-CL continual learning harness
pnpm eval:swebench-cl:live                # Live Docker-graded SWE-Bench-CL evaluation

# Python stdlib SDK tests
cd packages/sdk-py && python -m unittest discover -s tests -v
```

### Verified Baseline (Windows / Node.js `v24.22.3` / pnpm `11.21.0`)

- **Test Suite**: **206 passed | 1 skipped** (only opt-in `AT-LIVE` in `tests/e2e-cross-agent/live-cloud.test.ts` when `RSION_LIVE_TEST !== "1"`) across **27 Vitest files** (`26 passed | 1 skipped`) + **4/4** Python `unittest` cases (`packages/sdk-py`).
- **Daemon Server-Side Fast Path SLA** (`AT-18`, 180 calls, `failOpen=0`, real `rsiond` + concurrent `worker_threads` consolidation + `node:sqlite` WAL/FTS5): `P50 = 0.558ms`, `P95 = 3.304ms` *(target `<30ms`)*, `P99 = 17.661ms` *(target `<50ms`, max `22.249ms`)*, `0` dropped writes, `0` surfaced errors.
- **Empirical Windows Hook Subprocess Overhead** *(measured separately from daemon server SLA, 100% exit code `0`)*: Direct keep-alive HTTP `P50 = 0.813ms / P95 = 4.668ms`, `curl.exe` `P50 = 58.861ms / P95 = 61.663ms`, `rsion-hook.exe` native binary `P50 = 95.012ms / P95 = 101.819ms` (`101.757ms / 103.266ms` in `AT-19`), `node hook-fast.js` `P50 = 153.74ms / P95 = 158.986ms`, PowerShell 5.1 wrapper `P50 = 347.592ms / P95 = 349.416ms`.
- **`AT-18` 36-Session Longitudinal ROI Benchmark *(Mock-Provider Simulation)***: Across 36 sessions (`6` learning + `30` cross-agent eval across 2 projects, 5 hosts: `claude-code`, `codex-cli`, `pi`, `llm-proxy`, `mcp-gateway`) running real `rsiond + worker_threads + SQLite` with deterministic `MockCloudProvider`: Repeat Pitfall `-100%`, Procedural Steps `-64.71%` (`5.67 -> 2` steps), Cold-Start Corrections `-100%`, Frozen Skill First-Pass `100%`, Cross-Agent Transfer `100%`, Negative Mislead `0%`, Break-Even `avg = 0.94 / max = 1.92` reuses, Net Token ROI **`6.78x`** (`saved = 142,764`, `injected = 9,064`, `mockReflection = 11,979`, `mockUsd = $0.002445`). *(Real cloud model extraction quality is validated independently via `RSION_LIVE_TEST=1 pnpm test:live`.)*
- **`AT-19` 60-Episode Longitudinal Meta-RSI Benchmark *(Mock-Provider Simulation)***: Validates 2-Hit Tier-1 deferral, `ParameterGuard` blocks (`26`), `ObservationFilter` compression (`13` transforms, **`70,904`** tokens saved), `ScriptedTool` surfacing, Co-Change retrieval, automated Meta-RSI shadow replay sweeps, ROI crossover, and Windows `rsion-hook.exe` latency (`P50 = 101.757ms`, `P95 = 103.266ms`; `mockCostUsd = $0.0096`).

### Live Production A/B & Official `SWE-Bench-CL` Results

- **Track 1 — Multi-Stack Production A/B (`@rsion/eval-ab`, 9 suites × 2 trials, `n=70` paired / `n=50` warm + 6 L2 ablation = 146 live runs)**:
  - **Pass & Convention Compliance**: Pass Rate `100% -> 100%`; Implicit Convention Compliance **Full `85.71% -> 100%` (`+14.29pp`)**, **Warm `80% -> 100%` (`+20pp`)**; Cross-Agent Transfer (`Pi -> Claude Code`, `n=6`): **`33.33% -> 100%`** (`+66.7pp`).
  - **Efficiency & Cost Amortization (`v4 -> v5` Optimization Gain)**: Warm Uncached Input Tokens **`-14.78%`** (`21,567 -> 18,379`, vs pre-optimization `-4.48%`), Warm Tool Calls **`-4.64%`** (`7.32 -> 6.98`, `p = 0.2754`), Negative Transfer **`0/50` (`0%`)**, Clean Q&A `$0` Skip `2/2`, Host Contamination `0` diffs / `0` secret leaks. Total cloud spend dropped **`-67.57%`** (`$0.3597 -> $0.1166`), reducing net effective cost overhead from `+47.65%` full / `+30.54%` warm down to **`+9.93%` full / `+3.24%` warm** (with pure agent inference spend lower in RSION: Control `$0.8260` vs RSION `$0.7914`).
  - **Multi-Layer Telemetry & Honest Caveats**: `l0Injections=83`, `l1Injections=33`, `l2GuardBlocks=4`, `l2Rescues=3`, `l2ObservationFilters=6` (`52,683` tokens trimmed), `scriptedToolPromotions=1` (`calls=0`). *Caveats*: Full wall time increased `+19.72%` (`22.01s -> 26.35s`, `p = 0.012`), Warm real failures were `0.20 -> 0.24` (`p = 0.617`), and warm trap hits tied (`0.14 -> 0.14`).
- **Track 2 — Official Docker-Graded `SWE-Bench-CL` (`pytest-dev/pytest` v4 + `django/django` v2, 39 official GitHub issues / 99 live Docker runs, `n=15` Held-Out)**:
  - **Pooled Across Both Repos (`n=15` Held-Out, 10k Bootstrap CI & Wilcoxon Signed-Rank)**:
    - **Effective Cost per Issue (`M0 -> Final`)**: **`-25.29%`** (`$0.0427 -> $0.0319`, **Wilcoxon `p = 0.0356`**; `M0 -> M_mid` `-31.8%`, `p = 0.0409`; Dependent `n=12` `-29.4%`, `p = 0.0414`).
    - **Tool Use Efficiency (`M0 -> Final`)**: **`+12.65%` relative / `+10.47pp`** (`82.77% -> 93.24%`, 95% CI `[+4.97, +15.91]`, **Wilcoxon `p = 0.0090`**; Full `n=39` TUE `84.58% -> 89.22%`).
    - **Retention & Cloud Spend**: Forgetting Rate **`0.0%` (`6/6`)**, Total CL Cloud Spend **`$0.0948`**.
    - *Other Metrics & Caveats*: Tool Calls `-8.65%` (`19.27 -> 17.60`, `p = 0.8251`), Wall Time `-13.52%` (`91.94s -> 79.51s`, `p = 0.6909`), Uncached Tokens `+9.06%` (`p = 0.2115`), Held-Out Resolved Rate `93.33% -> 86.67%` (a 1-issue gap from `pytest-dev__pytest-10356` at M12).
  - **`pytest-dev/pytest` (`v4`, 19 issues / 48 runs, `n=7` Held-Out)**: Tool Use Efficiency `85.61% -> 91.51%` (Held-Out `83.0% -> 90.5% [M6] -> 94.1% [M12]`); Held-Out `M0 -> M12` Tools **`-22.2%`** (`21.86 -> 17.00`; M6 `-37.9%` `13.57`), Cost **`-23.3%`** (`$0.0480 -> $0.0368`; M6 `-42.5%` `$0.0276`); Stream `12/12` (`100%`), M6 `7/7` (`100%`), Retention `3/3` (`0%` forgetting), cloud spend dropped **`-64.2%`** vs v3 (`$0.1380 -> $0.0493`) with noisy web/anti-testing skills eliminated (`26 -> 14` assets). *Caveat*: Independent issue `pytest-dev__pytest-10356` failed at M12 (`6/7`; CL Score `0.8561 -> 0.8050`).
  - **`django/django` (`v2`, 20 issues / 51 runs, `n=8` Held-Out)**: Held-Out Uncached Input Tokens **`-21.5%`** (`30,557 -> 23,978`; Full `n=20` `-24.3%`, **Wilcoxon `p = 0.021`**), Held-Out Cost **`-27.5%`** (`$0.0380 -> $0.0276`), Pass@1 `90% -> 90%` (`7/8 -> 7/8` Held-Out), Tool Use Efficiency `83.33% -> 86.76%` (Held-Out `83.1% -> 89.0%`), **`CL Score` flipped positive (`0.7500 -> 0.7808`, `+0.0308`)** vs v1 (`0.7268 -> 0.7023`), Retention `3/3` (`0%` forgetting), first learned proven runtime filter `django-test-output-progress-filter`, cloud spend `$0.0454`. *(A planned 3rd sequence, `pydata/xarray`, was deferred because 17 of 22 multi-GB Docker images were not pre-cached locally and pulls hit the `1200s` timeout.)*

---

## Monorepo Layout

All 19 packages (18 TypeScript packages + 1 zero-dependency Python SDK) follow a strict 6-layer acyclic dependency graph:

| Layer | Packages | Responsibility |
| :--- | :--- | :--- |
| **L0** | `@rsion/uhal` | Canonical events, intervention directives, Dual-Layer Asset IR, Zod v4 & strict LLM wire schemas |
| **L1** | `@rsion/security`, `@rsion/scope`, `@rsion/cloud-router` | Redaction/PolicyKey/Constitution, 6-domain ScopeResolvers & git worktree/runtime drift, Cloud Tier 1/2 router & USD breaker |
| **L2** | `@rsion/storage`, `@rsion/verifiers`, `@rsion/sdk-ts`, `packages/sdk-py` | `node:sqlite` WAL + long-query EN/CJK FTS5 symbol/noise handling + mirror, 4 external domain verifiers, TS/Python SDKs & stub daemon |
| **L3** | `@rsion/core`, `@rsion/projector`, `@rsion/reflector`, `@rsion/adapter-pi`, `@rsion/adapter-claude`, `@rsion/adapter-codex`, `@rsion/proxy-llm`, `@rsion/proxy-mcp` | Fast Path engine & L0 priority packing, `.agents/skills` projector, Two-Stage sleep consolidation + Meta-RSI, all 5 flagship host & proxy adapters |
| **L4** | `@rsion/daemon` | `rsiond` loopback HTTP/IPC daemon, `node:worker_threads` consolidation worker, OTLP `/v1/logs` receiver |
| **L5** | `@rsion/cli`, `@rsion/eval-ab` | `rsion` CLI + zero-dep `rsion-hook`, and production multi-environment A/B & Docker-graded `SWE-Bench-CL` evaluation harness |

---

## Documentation

- [PRD.md](./PRD.md) — Locked v1.0 product requirements, RSI evidence hierarchy, and quantitative gates
- [ARCHITECTURE.md](./ARCHITECTURE.md) — System architecture, UHAL protocol, and prefix-cache-preserving injection design
- [TECH_SPEC.md](./TECH_SPEC.md) — Implementation-ready engineering specification and acceptance matrix (`AT-00..AT-18`)
- [Production A/B Master Report (HTML)](./docs/rsion-production-ab-master-report.html) — Combined multi-repo `SWE-Bench-CL` + multi-stack A/B dashboard
- [Multi-Stack Production A/B Report (HTML)](./docs/rsion-evaluation-report.html) — 9-suite, 70-pair live A/B & L2 ablation report
- [`pytest-dev/pytest` `SWE-Bench-CL` Report (HTML)](./docs/rsion-swebench-cl-pytest-v4-report.html) — 19-issue / 48-run Docker-graded continual learning report
- [`django/django` `SWE-Bench-CL` Report (HTML)](./docs/rsion-swebench-cl-django-v2-report.html) — 20-issue / 51-run Docker-graded continual learning report
- [README.zh-CN.md](./README.zh-CN.md) — 中文完整文档

## Acknowledgements & License

RSION's Harness-RSI design draws inspiration from the research map curated in [lobehub/awesome-rsi](https://github.com/lobehub/awesome-rsi), the open [Agent Skills specification](https://agentskills.io/specification), [Model Context Protocol (MCP)](https://modelcontextprotocol.io/), and [Pi](https://github.com/earendil-works/pi).

Released under the [MIT License](./LICENSE).
