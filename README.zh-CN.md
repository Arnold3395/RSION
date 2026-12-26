<div align="center">

# RSION

### 面向所有 AI Agent 的开源、本地优先、无感知 Harness-RSI 自我进化引擎

**让任意 AI Agent（Claude Code、Codex CLI、Pi、MCP 客户端、透明 LLM 代理与 TS/Python 自研框架）在不破坏上游 Prompt Cache、不阻塞前台交互的前提下，针对具体项目越用越聪明，并跨 Agent 共享同一颗进化的项目大脑。**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >=22.5](https://img.shields.io/badge/Node.js-%3E%3D22.5-339933.svg)](https://nodejs.org/)
[![TypeScript 5.9](https://img.shields.io/badge/TypeScript-5.9-3178C6.svg)](https://www.typescriptlang.org/)
[![SQLite Built-in](https://img.shields.io/badge/Storage-node%3Asqlite%20WAL%20%2B%20FTS5-003B57.svg)](https://nodejs.org/api/sqlite.html)
[![Offline Suite](https://img.shields.io/badge/Acceptance%20Suite-206%20TS%20%2B%204%20Py%20Passed-brightgreen.svg)](#测试验证与基准表现)

[English](./README.md) | **简体中文**

[解决什么问题](#为什么需要-rsion) · [系统架构](#系统架构) · [快速开始](#快速开始) · [全宿主接入指南](#全宿主接入指南) · [安全与治理](#安全隐私与透明治理) · [测试与基准](#测试验证与基准表现) · [设计文档](#设计文档)

</div>

---

## 为什么需要 RSION？

如今的 AI Agent 在单次对话中能力极强，但在面向**具体项目的长期协作**中依然像“无状态临时工”，频繁带来四大痛点：

| 核心痛点 | 现实困境 | RSION 的解法 |
| :--- | :--- | :--- |
| **1. 同一个问题反复碰壁** | 环境配置坑、依赖/权限报错、API/SQL 异常或 UI 死循环，换个 Session 又重踩一遍，白烧 Token。 | **原子策略基因与踩坑抗体（Strategy Genes）** — 自动提炼经外部验证的「失败 → 修复」因果链，通过 `PreActionGuard` 事前防呆与毫秒级 `PostFailureRescue` 首错瞬时止损。 |
| **2. 流程工作无法沉淀为 Skill** | 发版、新建模块、联调排查、浏览器/SaaS 流程每次都要重新探索试错 5–10 轮。 | **自主技能结晶器（`SKILL-KD` + `SkillPlumber` + `PinPatch`）** — 对比轨迹去噪蒸馏出开放标准 `.agents/skills/rsion-*/SKILL.md`，追踪指令级覆盖率精准外科修补，并将高频稳定流程硬化为确定性 `ScriptedTool`。 |
| **3. 跨 Session 失忆变笨** | 上次刚磨合好的项目约定、易碎区认知和个人偏好，新开一个 Session 瞬间清零。 | **ACE 增量项目剧本 + 前缀缓存保真热启动** — 以原子 Delta 演进项目画像（防 Context Collapse），物理隔离客观事实与主观偏好，会话级字节锁定 `L0` 基座且绝不破坏上游 Prompt Cache。 |
| **4. 多 Agent 经验割裂** | 上午用 Claude Code、下午切 Codex 或 Pi、再用浏览器/MCP Agent，经验锁死在各自宿主里。 | **通用 Harness 抽象层（UHAL）+ 双层可迁移 IR** — 严格解耦跨宿主 100% 共享的 `portableCore` 与宿主/模型专属的 `hostOverlays`，一次踩坑全 Agent 免疫。 |

### 源于 `awesome-rsi` 的严格 Harness-RSI 工程原则

RSION 充分吸收 [`lobehub/awesome-rsi`](https://github.com/lobehub/awesome-rsi) 中 *Harness-level RSI* 与 *Evolutionary Safety* 的实证教训：

- **绝不轻信 Agent 自报“完成”**：客观项目事实必须绑定独立外部验证器（内置 CLI/Code/Git、MCP/API/SQL、Browser/GUI AnchorGUI、User Steering + Rubric 四大领域验证器），根治无验证反思反而退化与持久化迎合问题。
- **绝不无反馈盲目重写 Skill**：基于指令覆盖率实施 `PinPatch` 局部手术修补，经 `Onus` 前驱回归检查与 `RoVeRSI` 滚动验证方能晋升。
- **稳态冻结 + 漂移触发可塑性**：高置信 `proven` 资产在稳态期保持冻结防掉分，仅当依赖清单、Schema 或模型等漂移锚点变更时自动标记 `suspect` 解冻重验；同时对 `MSYS_NO_PATHCONV`、`/testbed` 等运行时 Shell/容器环境约束豁免清单漂移，确保跨 Commit 环境规则持续生效。
- **纯云端统一两阶段巩固与低开销演化**：后台采用统一两阶段反思（`reflect_plan` + 受门控 Tier-2 `distill_skill`/`pin_patch`），仅调用云端 API（BYOK 分级路由，零本地模型/Ollama 门槛）；低信号噪声失败延迟至 2-Hit 确认后介入，简单问答及已覆盖热稳态轮次按 `$0.00` 直接跳过（同时对未覆盖的新编辑源码文件保留持续学习），合成 `ScriptedTool` 自动清洗十六进制哈希错误并按 3 次零失败命中晋升，配合每日/每月美元硬预算熔断器大幅压缩演进成本。

---

## 系统架构

RSION 采用 **前台纯本地快路径（P99 < 50ms）** 与 **基于 `node:worker_threads` 的双时间尺度异步 RSI 进化闭环** 完全解耦的架构：

```mermaid
flowchart TD
    Hosts["全谱系 AI Agent 宿主\nPi (L4) · Claude Code (L3) · Codex CLI (L3) · LLM 代理 (L1) · MCP 网关 (L1) · TS/Py SDK"] <--> UHAL["UHAL 通用 Harness 抽象层\nL1-L4 能力协商 · 规范事件 IR · 缓存保真干预原语"]

    subgraph FastPath["前台快路径 (纯本地, P99 < 50ms, 45ms Fail-Open)"]
        UHAL --> L01["Prefix-Cache 保真 L0/L1 注入\n(会话级 L0 字节锁 + L1 去重)"]
        UHAL --> Guard["PreActionGuard 事前防呆 & O(1) 首错救援"]
        UHAL --> Filter["声明式 ObservationFilter (零 eval)"]
        UHAL --> Tools["动态 Skill 与 ScriptedTool 分发"]
        L01 & Guard & Filter & Tools --> UHAL
    end

    UHAL -.->|"异步脱敏事件流 + 覆盖率 + OTLP"| Security["落盘前与出云前双重脱敏\n+ EvoPrivacy Policy-Key + 6 类项目解析器"]

    subgraph Inner["快内环：worker_threads 睡眠巩固 (纯云端 Tier 1/2 API)"]
        Security --> Verifiers["4 大领域可插拔外部验证器\n(CLI/Git · MCP/API/SQL · Browser/GUI · 纠偏/Rubric)"]
        Verifiers --> Distill["摩擦门控蒸馏器\n(策略基因 · SKILL-KD · ACE Delta · 运行时插件)"]
        Distill --> Gates["5 道锁定准入闸门\n(外部验证 · 安全宪法 · EvoPrivacy · RRSI/MAP-Elites · Onus)"]
        Gates --> Store[("内置 node:sqlite WAL + 中英文双 FTS5\n+ ~/.rsion/ 人类可读镜像")]
    end

    Store --> FastPath

    subgraph Outer["慢外环：Meta-RSI 元进化"]
        Store --> Drift["漂移可塑性 + RoVeRSI + PinPatch"]
        Store --> Meta["5 组件影子回放优化器\n(Analyzer · Distiller · Retriever · Verifier · Patcher)"]
        Drift --> Store
        Meta --> Inner
    end
```

---

## 环境要求

- **Node.js `>= 22.5.0`**（已在 `v24.22.3` 验证，直接使用内置 `node:sqlite` WAL + 中英文 FTS5，零 C++ 原生编译依赖）
- **pnpm `11.x`**
- **Python `>= 3.10`** *（可选，仅在使用 `packages/sdk-py` 时需要，纯标准库零 pip 依赖）*
- 任意云端 LLM API Key（`OPENAI_API_KEY`、`ANTHROPIC_API_KEY` 或 `GEMINI_API_KEY`）用于后台 Tier 1/2 异步反思 *（Tier 0 本地快路径可完全离线 `$0` 运行）*。

---

## 快速开始

```bash
git clone https://github.com/Arnold3395/RSION.git
cd RSION
pnpm install
pnpm build

# 1. 初始化 ~/.rsion/config.yaml、本地鉴权 Token 与当前项目作用域
node packages/cli/dist/bin.js init

# 2. 启动本地常驻守护进程（rsiond + worker_threads 异步巩固线程）
node packages/cli/dist/bin.js daemon start

# 3. 全面体检（Node 版本、node:sqlite FTS5+trigram、Token、宿主挂载与云端配置）
node packages/cli/dist/bin.js doctor
```

*（建议执行 `pnpm --filter @rsion/cli link --global`，即可在任意目录直接运行 `rsion`。）*

---

## 全宿主接入指南

### 1. 三大旗舰宿主：Pi（L4）、Claude Code（L3）、Codex CLI（L3）

```bash
# 一键自动探测并挂载全部已安装的旗舰宿主
rsion attach all --transport auto

# 或单独挂载：
rsion attach pi                                      # L4 原生扩展 (~/.pi/agent/extensions/rsion)
rsion attach claude --scope user --transport auto    # L3 原生 Hooks (~/.claude/settings.json)
rsion attach codex --transport auto                  # L3 hooks.json + [features] hooks=true + OTLP /v1/logs
```

- **Pi（`@rsion/adapter-pi`）**：直连真实 `@earendil-works/pi-coding-agent@^1.11.0` 扩展接口，仅在 `session_start` 冻结注册 `pi.registerTool()`，通过 `pendingWarnAdvisories` 将 `PreActionGuard` 的 `warn` 建议内联透传至匹配的 `tool_result` 中使其真正触达交互与无头上下文，支持 `/rsion` TUI 命令，并在重写 `tool_result` 时自动清理 `structuredContent`。
- **Claude Code（`@rsion/adapter-claude`）**：幂等合并 8 大生命周期钩子，零第三方依赖极速入口 `rsion-hook`，严格遵循零自动批准红线（绝不输出 `permissionDecision: "allow"`）。
- **Codex CLI（`@rsion/adapter-codex`）**：自动配置 `[features] hooks = true`、Windows PowerShell 5.1 安全的 `curl.exe` 钩子与专用只写 `~/.rsion/.otlp_token` 鉴权的 OTLP `/v1/logs` 遥测；挂载后在 Codex CLI 中执行一次 `/hooks` 授权即可。
- **L2 开放标准投影**：活跃/成熟技能自动原子投影至 `.agents/skills/rsion-<slug>/SKILL.md`（及 `.claude/skills/`），受管 `AGENTS.md` 围栏块与 worktree 安全的 `<commonGitDir>/info/exclude` 绝不污染仓库 `.gitignore`。

### 2. 透明 LLM API 代理（L1 — 覆盖任意封闭/第三方 Agent）

```bash
rsion proxy --port 19420
```

只需将任意支持 OpenAI / Anthropic / Gemini 协议的客户端 `BASE_URL` 指向本地回环代理：

```bash
OPENAI_BASE_URL=http://127.0.0.1:19420/v1/openai
ANTHROPIC_BASE_URL=http://127.0.0.1:19420/v1/anthropic
GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:19420/v1/gemini
```

- 完整支持 **OpenAI Chat Completions**、**OpenAI Responses API**、**Anthropic Messages** *（故意不带尾部 `/v1`，避免 SDK 拼接出 `/v1/v1/messages`）* 与 **Gemini GenerateContent** 的零缓冲 SSE 流式透传。
- 内置 **Decoration Replay Ledger（装饰重放账本）**：按客户端原始消息索引精确重放 `0..n-2` 历史轮次装饰，保障跨多轮转发消息前缀 **100% 字节级一致**，彻底保住上游 Prompt Cache 命中率。

### 3. 通用 MCP 代理网关（L1 — Claude Desktop / Cline / Roo Code / 浏览器与数据库 MCP）

在 `~/.rsion/mcp-gateway.json` 配置上游 MCP Server（支持 `stdio`、Streamable HTTP 与 SSE）后启动：

```bash
# stdio 下游模式（严格仅向 stderr 输出日志）
rsion mcp-gateway --stdio

# 本地回环 Streamable HTTP 下游模式 (http://127.0.0.1:19422/mcp)
rsion mcp-gateway --http --port 19422
```

### 4. TypeScript & Python SDK 中间件（L4 — LangGraph / CrewAI / Google ADK / OpenAI Agents）

```typescript
import { createRsionMiddleware } from "@rsion/sdk-ts";

const rsion = createRsionMiddleware({ scopeInput: { cwd: process.cwd() } });
const turn = await rsion.beforeModelCall({
  systemPrompt: "You are a helpful engineering agent.",
  userPrompt: "运行测试并修复失败断言"
});
const safeShell = rsion.wrapTool("bash", async ({ command }: { command: string }) => runCmd(command));
```

```python
from rsion_sdk import RsionMiddleware

mw = RsionMiddleware(scope_input={"cwd": "."})

@mw.wrap_tool(name="postgres_query", category="sql")
def query_db(sql: str) -> str:
    ...

# 内置零依赖框架适配器：
# mw.as_langgraph_node(node_fn) / mw.as_crewai_tool_hooks()
# mw.as_adk_callbacks()         / mw.as_openai_agents_hooks()
```

---

## 安全、隐私与透明治理

- **纯本地优先与回环隔离**：所有守护进程与代理严格绑定 `127.0.0.1`；控制接口校验 `0600` 权限 `~/.rsion/.auth_token`，OTLP 遥测隔离使用只写 `~/.rsion/.otlp_token`。
- **落盘前与出云前双重脱敏**：12 类密钥规则 + 长度感知 Shannon 高熵检测 + `.rsionignore` 强制在写入 SQLite 和发送云端 API 前完成替换。
- **EvoPrivacy Policy-Key 权限围栏**：每条资产强绑定 `(projectId, authContext, sensitivityTier)`，严禁跨权限上下文泄露与降级；受限上下文默认禁止出云反思（`allowCloudForRestricted: false`）。
- **不可变安全宪法与完全可控**：深度冻结的规则拦截 `--no-verify`、删/跳测试、关闭校验、`chmod 777` 等作弊捷径；支持 `rsion stats / list / inspect / diff / pin / mute / rollback / pause / purge` 全套透明治理（`rsiond` 停止时自动降级只读 SQLite 查看）。

---

## 测试验证与基准表现

```bash
pnpm build                                # 全仓 18 个 TS 包按 DAG 拓扑编译（共 19 个包，含 packages/sdk-py）
pnpm typecheck                            # 全仓项目引用类型检查 (tsc -b --force)
pnpm --filter @rsion/adapter-pi typecheck # 对齐真实 Pi 1.11.0 类型的编译期校验
pnpm test                                 # 全量离线单测 + E2E (AT-00..AT-17) + 基准 (AT-18, AT-19)
RSION_LIVE_TEST=1 pnpm test:live          # 可选联网云端 API 冒烟测试（需配置真实 Key）

# 生产环境 A/B 与官方 SWE-Bench-CL 评测框架 (@rsion/eval-ab)
pnpm eval:ab:dry                          # 9 大生产场景 A/B 干跑校验
pnpm eval:ab:live                         # 9 大多技术栈生产环境实时 A/B 对照实验
pnpm eval:swebench-cl:dry                 # SWE-Bench-CL 持续学习框架干跑校验
pnpm eval:swebench-cl:live                # Docker 官方裁判实时 SWE-Bench-CL 持续学习测评

cd packages/sdk-py && python -m unittest discover -s tests -v
```

- **全量回归门禁**（Windows / Node.js `v24.22.3` / pnpm `11.21.0`）：Vitest 27 个测试文件中 **26 通过 \| 1 跳过**，测试用例 **206 通过 \| 1 跳过 \| 0 失败**（仅未设置 `RSION_LIVE_TEST=1` 时按条件跳过的 `tests/e2e-cross-agent/live-cloud.test.ts`）+ Python `unittest` **4/4 通过**，`0` 泄漏常驻进程，`0` 临时文件残留。
- **守护进程服务端 Fast Path SLA**（`AT-18`，180 次调用，`failOpen=0`，真实 `rsiond` + `worker_threads` 并发巩固 + `node:sqlite` WAL/FTS5）：`P50 = 0.558ms`、`P95 = 3.304ms`（目标 `<30ms`）、`P99 = 17.661ms`（目标 `<50ms`，max `22.249ms`）、`0` 丢写、`0` 错。
- **Windows 本地 Hook 进程冷启动开销** *（独立于守护进程 SLA，退出码 100% 为 `0`）*：Keep-Alive HTTP `P50 = 0.813ms / P95 = 4.668ms`、`curl.exe` `P50 = 58.861ms / P95 = 61.663ms`、原生二进制 `rsion-hook.exe` `P50 = 95.012ms / P95 = 101.819ms`（`AT-19` 实测 `101.757ms / 103.266ms`）、`node hook-fast.js` `P50 = 153.74ms / P95 = 158.986ms`、PowerShell 5.1 封装 `P50 = 347.592ms / P95 = 349.416ms`。
- **`AT-18` 36-Session 纵向 ROI 基准（Mock-Provider 仿真）**：在真实 `rsiond + worker_threads + SQLite` 上跨 2 个项目与全部 5 类宿主运行确定性 `MockCloudProvider` 仿真：重复踩坑率 `-100%`、流程步数 `-64.71%`（`5.67 -> 2` 步）、冷启动纠偏 `-100%`、冻结 Skill 一次通过率 `100%`、跨宿主迁移留存 `100%`、负向误导 `0%`、单资产平均/最大回本 `0.94 / 1.92` 次、净 Token ROI **`6.78x`**（节省 `142,764`，注入 `9,064`，模拟反思 `11,979`，`$0.002445`）。*（真实云端大模型蒸馏效果请通过 `RSION_LIVE_TEST=1 pnpm test:live` 独立验证。）*
- **`AT-19` 60-Episode 长周期 Meta-RSI 基准（Mock-Provider 仿真）**：全链路覆盖 2-Hit Tier-1 延迟干预、`ParameterGuard` 参数守卫拦截（`26` 次）、`ObservationFilter` 压缩（`13` 次变换、节省 **`70,904`** Token）、`ScriptedTool` 自动曝光、Co-Change 联合召回、Meta-RSI 影子回放自调优、ROI 盈亏穿越及 `win32` 原生 Hook 时延（`P50 = 101.757ms`、`P95 = 103.266ms`、`mockCostUsd = $0.0096`）。

### 真实生产环境 A/B 与官方 `SWE-Bench-CL` 实测结果

| 评测轨道 | 样本规模 | 核心正收益（Ctrl -> RSION） | 权衡、优化变化与边界说明 |
| :--- | :--- | :--- | :--- |
| **Track 1：多技术栈生产 A/B（`@rsion/eval-ab` v5）** | 9 套件 × 2 轮（**70 对配对** / 稳态 `n=50` + 6 次 L2 消融 = 146 次实时运行） | 隐性规范遵守率全周期 **`85.71% -> 100%`**（+14.29pp）、热态 **`80% -> 100%`**（+20pp）；跨宿主 `Pi -> Claude` (`n=6`) **`33.33% -> 100%`**；热态 Uncached Token **`-14.78%`**（`21,567 -> 18,379`，优化前为 `-4.48%`）；热态工具调用 **`-4.64%`**（`7.32 -> 6.98`）；L2 Guard 拦截 `4` 次 / Rescue `3` 次 / Filter `6` 次（裁去 `52,683` tok）、洁净 QA `$0` 跳过 `2/2`；负迁移 **`0/50`**、宿主机 `0` 污染 | 优化后云端反思支出大降 **`-67.57%`**（`$0.3597 -> $0.1166`），净有效成本溢价由 `+47.65% / +30.54%` 压低至全周期 **`+9.93%`** / 热态 **`+3.24%`**（纯 Agent 推理成本已降至 Control `$0.8260` vs RSION `$0.7914`）；全周期耗时 `+19.72%`（`p=0.012`）、热态失败 `0.20 -> 0.24`、热态陷阱持平（`0.14 -> 0.14`） |
| **Track 2A：官方 `SWE-Bench-CL`（`pytest-dev/pytest` v4）** | 19 道官方 Issue / 48 次 Docker 测评（流 `12` / Held-Out `n=7` / Retention `3`） | 工具使用效率 **`85.61% -> 91.51%`**（Held-Out `83.0% -> 90.5% [M6] -> 94.1% [M12]`）；Held-Out `M0→M12` 工具调用 **`-22.2%`**（`21.86 -> 17.00`，M6 为 `-37.9%` `13.57`）、有效成本 **`-23.3%`**（`$0.0480 -> $0.0368`，M6 为 `-42.5%` `$0.0276`）；Stream **`12/12` (100%)**、M6 Held-Out **`7/7` (100%)**、抗遗忘 **`0%` (3/3)**；云反思费较 v3 降 **`-64.2%`**（`$0.1380 -> $0.0493`），全量消除无意义联网/禁测噪声资产（`26 -> 14`） | M12 独立题 `pytest-dev__pytest-10356` 未过（Held-Out `6/7`，总通过率 `94.7%` vs `100%`，`CL Score 0.8561 -> 0.8050`） |
| **Track 2B：官方 `SWE-Bench-CL`（`django/django` v2）** | 20 道官方 Issue / 51 次 Docker 测评（流 `12` / Held-Out `n=8` / Retention `3`） | Held-Out Uncached Token **`-21.5%`**（`30,557 -> 23,978`，全量 20 题 **`-24.3%`, Wilcoxon `p=0.021`**）；Held-Out 有效成本 **`-27.5%`**（`$0.0380 -> $0.0276`）；Pass@1 `90% -> 90%`（Held-Out `7/8 -> 7/8`）、工具效率 `83.33% -> 86.76%`（Held-Out `83.1% -> 89.0%`）；**`CL Score` 由负转正（`0.7500 -> 0.7808`, `+0.0308` vs v1 `-0.0245`）**；抗遗忘 **`0%` (3/3)**；云端费 `$0.0454`；自动习得 `django-test-output-progress-filter`（`runtime_plugin/proven`） | **两库合并统计（39 题 / `n=15` Held-Out，10k Bootstrap & Wilcoxon）**：`M0→Final` 单题有效成本 **`-25.29%`**（`$0.0427 -> $0.0319`, **`p=0.0356`**；`M0→Mid -31.8%, p=0.0409`；依赖子集 `n=12` `-29.4%, p=0.0414`），工具效率 **`+12.65%` / `+10.47pp`**（`82.77% -> 93.24%`, **`p=0.0090`**），跨库遗忘率 **`0.0%` (6/6)**，云反思总花费 `$0.0948`；工具调用 `-8.65%`（`p=0.8251`）、耗时 `-13.52%`（`p=0.6909`）、解决率 `93.33% -> 86.67%`（`pytest-10356` 1 题差）。*（原计划第 3 库 `pydata/xarray` 因 17/22 个数 GB 镜像未预缓存且拉取触发 `1200s` 超时暂缓）* |

---

## 设计文档

- [PRD.md](./PRD.md) — v1.0 锁定产品需求文档与量化验收标准
- [ARCHITECTURE.md](./ARCHITECTURE.md) — 系统架构与 UHAL 协议详细设计
- [TECH_SPEC.md](./TECH_SPEC.md) — 工程级技术实现规范与 `AT-00..AT-18` 验收矩阵
- [跨仓库 & 多技术栈联合总报告 (HTML)](./docs/rsion-production-ab-master-report.html) — `SWE-Bench-CL` + 多技术栈 A/B 联合交互式报告
- [9 大生产环境 A/B 评估报告 (HTML)](./docs/rsion-evaluation-report.html) — 70 对配对实验与 L2 消融详细报告
- [`pytest-dev/pytest` `SWE-Bench-CL` 报告 (HTML)](./docs/rsion-swebench-cl-pytest-v4-report.html) — 19 题 / 48 次 Docker 持续学习交互式报告
- [`django/django` `SWE-Bench-CL` 报告 (HTML)](./docs/rsion-swebench-cl-django-v2-report.html) — 20 题 / 51 次 Docker 持续学习交互式报告
- [README.md](./README.md) — English Documentation
- [LICENSE](./LICENSE) — MIT 开源协议
