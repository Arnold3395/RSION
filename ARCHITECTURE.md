# RSION 系统架构与 UHAL 协议详细设计（v1.0）

> **关联文档**：[PRD.md](./PRD.md)（v1.0 已锁定产品基线）  
> **架构定位**：Open-Source, Local-First, Universal Harness-RSI Engine  
> **核心工程目标**：前台 P99 < 50ms 零阻塞 + 上游 Prompt Cache 零破坏 + 全 Agent（Pi / Claude Code / Codex / MCP / LLM Proxy / GUI / SDK）统一接入 + 纯云端分级反思极速回本（≤3–5 次复用）。

---

## 1. 技术栈选型与开源 Monorepo 结构

### 1.1 推荐技术栈：TypeScript（Node.js ≥ 22）+ pnpm Monorepo

| 选型维度 | 推荐方案 | 核心工程理由 |
| :--- | :--- | :--- |
| **核心语言与运行时** | **TypeScript 5.x + Node.js ≥ 22** | 1. **零胶水直连 Pi**：Pi（`@earendil-works/pi-coding-agent`）本身即运行在 Node 22+ TypeScript 环境，RSION 的 Pi L4 Extension 可直接共享 UHAL 类型与内核 SDK；<br>2. **MCP 与 HTTP/SSE 代理一等生态**：官方 `@modelcontextprotocol/sdk`、高性能流式代理（`undici` / Node HTTP2/1.1）与跨平台 CLI 分发（`npm i -g rsion`）最成熟；<br>3. **低门槛开源贡献**：绝大多数 Agent 生态开发者熟悉 TS，利于社区贡献新宿主适配器与验证器插件。 |
| **本地持久化与检索** | **SQLite（WAL 模式）+ FTS5 + 本地结构化 YAML/Markdown** | 零外部数据库依赖、单文件跨平台（Windows/macOS/Linux）、并发读写极快（毫秒级满足 P99 < 50ms）；人类可读资产文件落盘于 `.rsion/`，SQLite 仅作高速索引与账本。 |
| **守护进程与 IPC** | **RSION Local Daemon (`rsiond`)**：Unix Domain Socket（Linux/macOS）/ Named Pipe 或 `127.0.0.1` Loopback HTTP + 随机 Token | 钩子 CLI（Claude Code / Codex）每次调用极轻（<15ms 进程启动或直连本地 HTTP/Socket），把重状态与内存索引常驻在 `rsiond` 中。 |
| **云端反思推理层** | **统一 Cloud LLM Router（OpenAI / Anthropic / Gemini 兼容协议）** | 纯云端 BYOK 分级路由（Tier 1 高速低价模型 + Tier 2 旗舰模型），支持结构化 JSON Schema 输出、自动重试、Token/美元实时计费与硬预算熔断。 |
| **Python 生态桥接** | **`packages/sdk-py`**（轻量 HTTP/IPC 客户端） | 为 LangGraph / CrewAI / AutoGen / Google ADK 等 Python Agent 框架提供零重依赖中间件。 |

### 1.2 开源 Monorepo 目录结构

```text
rsion/
├── PRD.md
├── ARCHITECTURE.md
├── package.json
├── pnpm-workspace.yaml
├── packages/
│   ├── uhal/                 # UHAL 规范事件 IR、干预原语、能力协商协议与 JSON Schema
│   ├── storage/              # 双层资产库、SQLite WAL/FTS5 索引、谱系 DAG、MAP-Elites 归档
│   ├── security/             # 多级脱敏管线(正则+高熵)、Policy-Key 权限过滤、不可变安全宪法
│   ├── verifiers/            # 全领域可插拔外部验证器(Code/CLI, MCP/API/SQL, Browser/GUI, General/Rubric)
│   ├── scope/                # 领域无关 Project Scope Resolver 与 Drift Anchor 探测器
│   ├── core/                 # 前台快路径引擎(JIT 检索/缓存保真注入/Action Guard/Observation Filter)
│   ├── reflector/            # 后台异步睡眠巩固管线(Episode切片/基因挖掘/对比技能蒸馏/PinPatch/Meta-RSI)
│   ├── cloud-router/         # 纯云端 API 分级路由(Tier 1/Tier 2) + 预算熔断器 + ROI 账本
│   ├── daemon/               # rsiond 常驻本地服务(IPC API + 异步任务队列 + OTLP 接收器)
│   ├── proxy-llm/            # L1 Transparent LLM API Proxy(OpenAI/Anthropic/Gemini 流式透传)
│   ├── proxy-mcp/            # L1 Universal MCP Proxy Gateway(stdio/HTTP/SSE 多上游聚合代理)
│   ├── projector/            # L2 受管投影器(.agents/skills/rsion-* & AGENTS.md 受管区块)
│   ├── adapter-pi/           # L4 Pi Native Extension (@rsion/pi-extension)
│   ├── adapter-claude/       # L3 Claude Code Hooks 适配器与安装器
│   ├── adapter-codex/        # L3 Codex CLI Hooks + OTel 适配器与安装器
│   ├── cli/                  # 用户命令行 rsion (init/attach/proxy/mcp-gateway/stats/inspect/rollback)
│   ├── sdk-ts/               # L4 TypeScript SDK Middleware (Vercel AI / Mastra / Custom)
│   └── sdk-py/               # L4 Python SDK Middleware (LangGraph / CrewAI / ADK / OpenAI Agents)
└── tests/
    ├── e2e-cross-agent/      # 跨 Claude Code / Codex / Pi / Proxy 共享大脑端到端测试
    └── benchmarks/           # Task Gain / Retained Gain / Improver Gain & Break-Even 评测集
```

---

## 2. UHAL（Universal Harness Abstraction Layer）协议规范

UHAL 是 RSION 实现**不同 Agent 100% 通用性**的核心协议边界。所有宿主适配器将私有格式翻译为 UHAL，内核引擎只操作 UHAL 对象。

### 2.1 宿主能力声明与协商（`SubstrateCapabilityProfile`）

```typescript
export type AdaptationLevel = "L1_PROXY" | "L2_PROJECTED" | "L3_HOOKS" | "L4_SUBSTRATE";

export interface SubstrateCapabilityProfile {
  hostId: string;                 // e.g. "pi" | "claude-code" | "codex-cli" | "mcp-gateway" | "llm-proxy"
  hostVersion?: string;
  backboneModel?: string;         // e.g. "claude-sonnet-4-6" | "gpt-5.4" | "gemini-2.5-pro"
  level: AdaptationLevel;
  surfaces: {
    observation: ("native_hook" | "llm_proxy" | "mcp_proxy" | "otel" | "sdk_middleware")[];
    injection: ("session_prefix" | "turn_suffix" | "tool_pre_hint" | "tool_post_rescue" | "workspace_file" | "mcp_prompt")[];
    interception: ("pre_action_block" | "pre_action_warn" | "observation_transform" | "custom_compaction" | "none")[];
    toolRegistration: ("native_register_tool" | "dynamic_mcp_tool" | "agent_skills_dir" | "prompt_only")[];
    verifiers: ("cli_exit_git" | "mcp_api_sql" | "browser_dom_gui" | "user_steering_rubric")[];
  };
  tokenBudget: {
    l0MaxTokens: number;          // default 800
    l1MaxTokens: number;          // default 1200
    l2MaxTokens: number;          // default 200
  };
}
```

### 2.2 作用域与 EvoPrivacy 权限隔离键（`ProjectScope` & `PolicyKey`）

```typescript
export interface ProjectScope {
  projectId: string;              // 规范化项目唯一键，如 "git:github.com/org/repo" / "web:app.linear.app" / "dir:<sha256>" / "custom:my-proj"
  resolverType: "git_repo" | "workspace_dir" | "web_origin" | "db_schema" | "explicit_tag" | "session_cluster";
  workspaceRoot?: string;
  subScope?: string;              // Monorepo 子包路径、URL 路径前缀或 DB Schema 名
  driftAnchors: Record<string, string>; // 关键锚点 Hash，如 { "package.json": "sha256:...", "schema_v": "42" }
}

export interface PolicyKey {
  projectId: string;
  authContext: string;            // 如 "local_dev" | "prod_readonly" | "tenant:acme" | "private_personal"
  sensitivityTier: "public" | "internal" | "restricted";
}
```

**权限隔离铁律（EvoPrivacy Enforcement）**：任何资产检索必须满足：
`asset.policyKey.projectId === req.policyKey.projectId` AND `asset.policyKey.authContext === req.policyKey.authContext` AND `tierRank(asset.policyKey.sensitivityTier) <= tierRank(req.policyKey.sensitivityTier)`。

### 2.3 六类规范化执行事件（`CanonicalEvent`）

```typescript
export type CanonicalEvent =
  | {
      type: "SessionLifecycle";
      phase: "start" | "resume" | "compact" | "end";
      sessionId: string;
      timestamp: number;
      scope: ProjectScope;
      policyKey: PolicyKey;
      capability: SubstrateCapabilityProfile;
    }
  | {
      type: "UserIntentOrSteering";
      sessionId: string;
      turnId: string;
      timestamp: number;
      textRedacted: string;
      steeringSignal?: "neutral" | "correction" | "acceptance" | "abort_retry";
      intentEmbeddingOrTokens?: string[];
    }
  | {
      type: "AgentAction";
      sessionId: string;
      turnId: string;
      actionId: string;
      timestamp: number;
      actionCategory: "shell" | "file_read" | "file_write" | "mcp_tool" | "http_api" | "sql" | "browser_gui" | "subagent" | "other";
      hostToolName: string;       // 原始宿主工具名（用于 Layer II Overlay）
      canonicalAction: string;    // 归一化动作表示（用于 Layer I Core）
      paramsRedacted: Record<string, unknown>;
    }
  | {
      type: "EnvironmentObservation";
      sessionId: string;
      turnId: string;
      actionId: string;
      timestamp: number;
      status: "ok" | "error" | "timeout" | "blocked";
      exitCode?: number;
      httpStatus?: number;
      errorSignature?: string;    // 归一化去噪后的错误指纹（去除行号/时间戳/随机UUID）
      outputSnippetRedacted: string;
      rawTokenCount: number;
      filteredTokenCount?: number;
    }
  | {
      type: "ExternalOutcome";
      sessionId: string;
      episodeId?: string;
      timestamp: number;
      verifierId: string;         // 触发此结果的外部验证器 ID
      outcome: "verified_pass" | "verified_fail" | "reverted" | "partial" | "inconclusive";
      confidence: number;         // 0.0 - 1.0
      evidence: Record<string, unknown>;
    }
  | {
      type: "InterventionTelemetry";
      sessionId: string;
      turnId: string;
      timestamp: number;
      interventionId: string;
      assetId: string;
      assetVersion: number;
      layer: "L0" | "L1" | "L2";
      injectedTokens: number;
      coverageSteps?: Array<{ stepId: string; state: "followed" | "skipped" | "failed" }>;
    };
```

### 2.4 六类标准干预原语（`InterventionDirective`）

```typescript
export type InterventionDirective =
  | {
      kind: "WarmStartPacket";
      layer: "L0" | "L1";
      cachePlacement: "session_stable_prefix" | "turn_trailing_annotation";
      content: string;
      assetIds: string[];
      estimatedTokens: number;
    }
  | {
      kind: "PreActionGuard";
      severity: "advisory" | "block_recommended";
      message: string;
      suggestedFix?: string;
      assetId: string;
    }
  | {
      kind: "PostFailureRescue";
      matchedErrorSignature: string;
      verifiedFix: string;
      avoidDeadEnds: string[];
      assetId: string;
    }
  | {
      kind: "SkillDispatch";
      mode: "index_only" | "full_body";
      skillId: string;
      name: string;
      description: string;
      body?: string;
      skillFilePath?: string;
    }
  | {
      kind: "ObservationTransform";
      pluginId: string;
      transformedOutput: string;
      tokensSaved: number;
    }
  | {
      kind: "DynamicToolPublish";
      toolName: string;
      description: string;
      inputSchema: Record<string, unknown>;
      execEndpoint: string;       // 指向本地受限执行桥或脚本路径
      sourceSkillId: string;
    };
```

---

## 3. 五大核心接入适配器详细设计（全谱系 Agent 落地）

### 3.1 Pi 深度适配器（L4 Native Substrate — `@rsion/pi-extension`）

Pi 通过 TypeScript Extensions 暴露了最完整的 RSI Substrate 控制面。安装方式：`rsion attach pi` 将扩展安装至 `~/.pi/agent/extensions/rsion/`（或通过 Pi Package 分发，支持 `/reload` 热重载）：

- **生命周期与事件映射**：
  - `pi.on("session_start")` → 向 `rsiond` 注册 `SessionLifecycle(start)`，拉取 `L0 WarmStartPacket` 注入会话基座，同时将项目下所有 `ScriptedTool` 通过 `pi.registerTool()` 热注册为 Pi 原生工具！
  - `pi.on("input")` / 用户提示事件 → 触发 `UserIntentOrSteering`，按意图检索 `L1` 策略基因与 Skill 索引并以缓存友好的尾部注解注入。
  - `pi.on("tool_call")` → 调用 `rsiond` 的 `/v1/fastpath/pre-action`（<15ms）；若命中高置信 `PreActionGuard`，直接给出防呆提醒或在触发安全宪法/极高置信错误命令时返回 `{ block: true, reason: "..." }`（附带已验证替代命令）。
  - 工具执行结果回调 → 同步采集 `EnvironmentObservation`，应用 `ObservationFilter` 裁剪已知大段噪音输出；若失败且命中抗体，即时附着 `PostFailureRescue` 文本。
  - 自定义 Compaction 钩子 → 在会话压缩时自动保留 RSION 的 `L0` 锚点与活跃 Skill 覆盖率状态，防止压缩遗忘。
  - `pi.registerCommand("rsion", ...)` → 在 Pi TUI 内直接提供 `/rsion stats`、`/rsion inspect`、`/rsion pause` 轻量自省入口。
- **开放 Skill 无缝联动**：RSION 投影器将 `Active/Proven` Skill 写入 `.agents/skills/rsion-<slug>/SKILL.md`，Pi 启动与 `/reload` 自动原生发现。

### 3.2 Claude Code 适配器（L3 Native Hooks — `packages/adapter-claude`）

执行 `rsion attach claude` 自动向 `~/.claude/settings.json`（或项目级 `.claude/settings.json`）幂等合并 RSION Hook 配置，所有 Hook 指向极轻命令 `rsion hook claude <event>`（直接通过本地 Socket/HTTP 与常驻 `rsiond` 通信，端到端 <30ms）：

| Claude Code Hook | RSION 动作与输出机制 |
| :--- | :--- |
| `SessionStart` (`startup`/`resume`/`compact`) | 解析项目 Git/目录指纹，输出 `additionalContext` 注入 `L0` 稳态项目画像与核心偏好（会话内稳定，100% 保留前缀缓存）。 |
| `UserPromptSubmit` | 识别用户意图与隐式纠偏信号，匹配 Top-K `L1` 策略基因与 Skill 索引，返回 `additionalContext` 附着在当前用户轮次。 |
| `PreToolUse` (`Bash`, `Edit`, `Write`, `mcp__*`) | 查询 `PreActionGuard`：对高危/必败命令返回提示或阻断并给出 `verified_fix`，同时检查安全宪法。 |
| `PostToolUse` | 异步上报 `AgentAction` + `EnvironmentObservation`（非阻塞 fire-and-forget，耗时 <5ms）并更新指令覆盖率状态。 |
| `PostToolUseFailure` | 同步毫秒级查询错误签名抗体，若命中则立即通过 Hook 输出注入 `PostFailureRescue`，把 5–10 轮试错压成 1 轮直修。 |
| `Stop` / `SessionEnd` | 通知 `rsiond` 封存 Episode，触发外部验证器（如 Git diff/测试状态检查）并异步推入云端睡眠巩固队列。 |

- **Skill 投影**：同步投影至 `.agents/skills/rsion-<slug>/SKILL.md`（及 `.claude/skills/rsion-<slug>/SKILL.md` 软链/投影，兼容全版本）。

### 3.3 Codex CLI 适配器（L3 Native Hooks + OTel — `packages/adapter-codex`）

执行 `rsion attach codex` 幂等配置 `~/.codex/hooks.json` 与可选 `[otel]` 本地接收端口：

- **Hooks 映射**：挂载 `SessionStart`、`UserPromptSubmit`、`PreToolUse`、`PostToolUse`、`PreCompact`、`PostCompact`、`SubagentStop`、`Stop`，桥接逻辑与 Claude Code 共享同一套 `rsion hook` 极速内核。
- **OTel 原生遥测增强**：`rsiond` 内置轻量本地 OTLP/HTTP 接收端点（如 `http://127.0.0.1:43180/v1/traces`），在 `config.toml` 配置 `[otel]` 后，精准采集 Codex 的真实 Token 消耗、逐轮耗时与工具审批事件，直接喂给 ROI 账本与因果归因器。
- **工作区投影**：同步维护 `.agents/skills/rsion-<slug>/SKILL.md` 以及项目 `AGENTS.md` 中的受管区块（`<!-- RSION:START --> ... <!-- RSION:END -->`），绝不触碰区块外的用户手写内容。

### 3.4 Transparent LLM API Proxy（L1 全能黑盒保底 — `packages/proxy-llm`，MVP 交付）

面向**任何封闭 Agent、第三方客户端、浏览器 Agent、企业内部 Agent**：只需将其 LLM API 的 `BASE_URL` 指向 `http://127.0.0.1:19420/v1/<provider>`（支持 `openai`、`anthropic`、`gemini` 及 OpenAI-Compatible 端点），无需改一行 Agent 源码即可全量获得 RSION 能力：

```mermaid
sequenceDiagram
    participant Agent as 任意封闭/第三方 Agent
    participant Proxy as RSION LLM Proxy (L1)
    participant Core as rsiond FastPath (<30ms)
    participant Upstream as 云端主 LLM API

    Agent->>Proxy: POST /chat/completions 或 /messages (含历史消息 & tool_result)
    Proxy->>Core: 解析 Session/Project + 识别最新 user/tool_result
    Core-->>Proxy: 返回 L0/L1 缓存保真注入 + PostFailureRescue + ObservationFilter
    Note over Proxy: 1. 仅首轮稳定位注入 L0 (保护 Prompt Cache)<br/>2. 当前轮末尾附着 L1 策略基因/Skill 索引<br/>3. 若最新 tool_result 报错则内联附着 Rescue<br/>4. 若 tool_result 噪音极大则原地裁剪省 Token
    Proxy->>Upstream: 转发增强请求 (原样保留 Authorization Header & Stream 模式)
    Upstream-->>Proxy: SSE 流式返回
    Proxy-->>Agent: 零缓冲逐 chunk 透传 (额外延迟 < 15ms)
    Proxy--)Core: 响应结束后异步旁路写入 CanonicalEvent 轨迹与精确 Token 用量
```

- **核心工程细节 — Prompt-Cache-Preserving Injection（前缀缓存保真机制）**：
  - 严禁每轮改写 `messages[0]`（System Prompt 头部）导致 Anthropic/OpenAI/Gemini 前缀缓存失效！
  - `L0` 仅在会话第 1 轮确定并固定缓存签名（按 `session_id` 记忆本次会话已锁定的 `L0` 精确文本，确保后续每轮前缀字节级一致！）；
  - `L1` 动态基因与 Skill 索引仅作为紧凑尾部块（`<rsion_context>`）附着在**当前最新一条 User Message** 末尾；
  - `L2` 的 `PostFailureRescue` 仅附着在**当前最新一条报错的 Tool Result Message** 末尾。
- **项目识别机制（无显式工作区时）**：支持优先级链：`X-RSION-Project` 请求头 > 请求体路径/Git/URL/DB 指纹自动抽取 > 客户端端口映射规则（用户可为不同 Agent 配置默认项目端口映射）> 会话级默认工作区。

### 3.5 Universal MCP Proxy Gateway（L1 通用工具代理 — `packages/proxy-mcp`，MVP 交付）

对任何支持 MCP 的 Agent（Claude Desktop、Cline、Roo Code、LobeHub、Browser/Playwright MCP、DB MCP、SaaS MCP 等）：
- 通过 `rsion mcp-gateway` 聚合代理用户的上游 MCP Server 列表（支持 `stdio` 子进程与 Streamable HTTP / SSE 远程服务）。
- **工具调用透明拦截**：
  - `tools/list`：聚合上游全部工具 + 动态追加 RSION 自动硬化的 `rsion_tool_*` 确定性工具 + `rsion_get_skill` 渐进读取工具。
  - `tools/call` 前：调用 `PreActionGuard` 校验参数陷阱与已知必败模式。
  - `tools/call` 后：若 `isError: true` 或内容命中错误签名，即时在返回内容末尾附着 `PostFailureRescue`；若返回体超长且命中 `ObservationFilter`，执行智能去噪裁剪并保留原始快照供按需读取。
  - 全量工具调用/错误/耗时异步写入 `rsiond` 轨迹流，自动支持 API/SQL/Browser/SaaS 等非代码 MCP 场景！

---

## 4. 全领域可插拔外部验证器架构（All-Domain Pluggable Verifiers）

为落实“全领域打通”并杜绝 Agent 自我欺骗，RSION 定义标准 `VerifierPlugin` 接口，所有验证器在后台异步运行，为 Episode 产出带置信度的 `ExternalOutcome`：

```typescript
export interface VerifierPlugin {
  id: string;
  supportedCategories: CanonicalEvent["type"][] | string[];
  /** 判断该验证器是否适用于当前 Episode */
  canVerify(episode: EpisodeBundle): boolean;
  /** 基于客观轨迹与外部环境状态给出验证结论（严禁只读 Agent 口头声明） */
  verify(episode: EpisodeBundle, ctx: VerifierContext): Promise<ExternalOutcome>;
}
```

### MVP 首发 4 大内建验证器

1. **`CliCodeGitVerifier`（代码与命令行领域）**：
   - 解析终态测试/构建/Lint 命令退出码与标准摘要（pytest/jest/vitest/cargo/go/tsc 等）；
   - 监听后续窗口（默认 10 分钟或下一 Session 开始）内是否发生 `git revert`、`git checkout --` 或用户对 Agent 刚修改文件的大比例覆写（>50% 行重改视为负向验证）。
2. **`McpApiSqlVerifier`（API / 数据 / SQL / SaaS 工具领域）**：
   - 校验 MCP `isError` 标志、HTTP 状态码（2xx vs 4xx/5xx）、JSON Schema 合法性、SQL 执行报错与结果集非空/行数断言；
   - 识别“同接口/同 SQL 连续报错后最终成功返回有效数据”的因果恢复链。
3. **`BrowserGuiDomVerifier`（浏览器 / GUI / Computer-Use 领域）**：
   - 针对 Playwright / CDP / Browser-Use / Desktop MCP 轨迹，检测 Console/Network 报错、重复点击同一选择器死循环（Failure Loop）、以及动作后 DOM/URL/可访问性树是否发生预期状态跃迁（借鉴 *AnchorGUI* 意外结果锚定机制）。
4. **`UserSteeringAndRubricVerifier`（开放知识 / 办公 / 通用工作流领域）**：
   - **隐式行为信号**：用户在 Agent 输出后自然推进下一阶段任务、执行导出/保存、或显式认可 → 弱正信号；用户立即发出纠偏词/重做请求/打断重问 → 强负信号。
   - **云端轻量 Rubric Critic（Tier 1 云 API）**：仅对无明确机器退出码的高摩擦开放任务，根据任务原始目标提取 2–3 条二元核查条款做独立外审，避免“自己评价自己”。

---

## 5. 本地存储引擎与双层资产库设计（`packages/storage`）

### 5.1 本地文件布局（Local-First, Git & Human Friendly）

```text
~/.rsion/
├── config.yaml                 # 全局配置(云端 API Provider/Tier 路由/月度预算上限/安全宪法)
├── rsion.db                    # SQLite (WAL + FTS5) 全局索引、事件流、覆盖率与 ROI 账本
├── meta/
│   └── improver-policies/      # Meta-RSI 5 大元组件版本化配置与影子回放评测记录
└── projects/
    └── <project_hash>/         # 按 ProjectScope 严格物理隔离
        ├── manifest.yaml       # 项目指纹、活跃漂移锚点 Hash、生态位配置
        ├── playbook.md         # ACE 增量演进项目剧本(结构化 Delta 维护)
        ├── preferences.yaml    # 隐性用户偏好层(主观偏好与客观事实物理分离)
        ├── genes/              # Atomic Strategy Genes (每条独立 YAML, 含 Layer I + Layer II)
        ├── skills/             # Coverage-Tracked Skills (每条独立目录: SKILL.md + lineage.json + coverage.json)
        ├── plugins/            # ObservationFilter / PreActionValidator / ScriptedTool 定义
        └── archive/            # 达尔文淘汰归档(可随时回滚恢复)
```

> **工作区投影原则**：仅在用户授权的项目目录内写入受管投影文件（`.agents/skills/rsion-<slug>/SKILL.md` 及可选 `AGENTS.md` 的 `RSION` 受管围栏块），并自动向 `.git/info/exclude`（而非污染仓库 `.gitignore`）添加本地私有临时状态，保持用户 Git 工作树干净！

### 5.2 SQLite 核心数据表（Schema 摘要）

- `projects (project_id PK, resolver_type, workspace_root, drift_anchors_json, created_at, updated_at)`
- `episodes (episode_id PK, project_id, session_id, host_id, backbone_model, policy_key_hash, friction_score, outcome_status, raw_tokens, saved_tokens, reflection_state, created_at)`
- `events (event_id PK, episode_id, session_id, seq, type, action_category, error_signature, payload_json, ts)`
- `assets (asset_id PK, project_id, asset_type, niche_bucket, status, version, policy_key_json, portable_core_json, host_overlays_json, confidence, break_even_ratio, last_hit_at, updated_at)` + `assets_fts`（FTS5 虚拟表支持毫秒级 BM25 检索）
- `asset_revisions (rev_id PK, asset_id, parent_rev_id, version, diff_json, predecessor_eval_json, created_at)`
- `interventions (intervention_id PK, episode_id, asset_id, asset_version, layer, injected_tokens, followed_ratio, outcome_delta, ts)`
- `cost_ledger (ledger_id PK, project_id, episode_id, tier, provider, model, input_tokens, output_tokens, cost_usd, ts)`

### 5.3 前台快路径毫秒级检索流水线（P99 < 50ms 保障）

前台快路径**绝不调用任何外部云端 LLM API 或外部 Embedding API**：
1. **O(1) 精确索引层（<2ms）**：Error Signature Hash 表（用于 `PostFailureRescue`）、Command/Tool Prefix Trie & 正则缓存（用于 `PreActionGuard` 与 `ObservationFilter`），常驻 `rsiond` 内存。
2. **本地混合排序层（<15ms）**：Policy-Key 硬过滤 → SQLite FTS5 BM25 关键词/意图召回 → 结合 `status`（`proven > active`）、`confidence`、近期覆盖遵循率与 Token 预算贪心装箱（Knapsack Packing）。
3. **超时兜底（Fail-Open）**：若任何单次快路径查询超过 45ms，立即 Fail-Open 返回空干预，绝不拖慢或阻塞宿主 Agent！

---

## 6. 异步睡眠巩固管线与云端分级反思路由

### 6.1 摩擦门控评分（Friction-Gated Trigger）

Episode 结束时，本地 Tier 0 确定性引擎在 <5ms 内计算 `friction_score`：
- 发生“报错 → 重试 → 最终外部验证通过”：`+40`
- 识别到用户显式/隐式纠偏信号：`+50`
- 多步工具调用（≥5 步）且经外部验证成功：`+30`
- 命中已有 Skill 但出现步骤失败或高跳过率（触发 `PinPatch`）：`+45`
- 检测到反复出现的超大噪音工具输出（单次 >3000 Tokens 且核心信息占比极低）：`+25`
- 简单 1–2 轮无报错问答：`0` → **直接跳过，云端 API 消耗 = $0**！

### 6.2 纯云端 API 分级路由（`packages/cloud-router`）

| 路由层级 | 默认适用任务 | 推荐云端模型档位（用户 BYOK 可配） | 预算保护策略 |
| :--- | :--- | :--- | :--- |
| **Tier 0（本地 $0）** | 脱敏、错误指纹聚类、覆盖率计算、漂移 Hash 比对、摩擦门控 | 确定性 TS 引擎 | 无消耗 |
| **Tier 1（云端高速低价 API）** | Episode 意图摘要、隐式纠偏分类、Atomic Strategy Gene 提取、ACE Playbook Delta 策展、ObservationFilter 规则生成、轻量 Rubric 外审 | Gemini Flash / GPT-4o-mini / Claude Haiku / DeepSeek-Chat 等任意 OpenAI/Anthropic/Gemini 兼容 API | 单 Episode 反思输入硬上限 8k Tokens（先经 Tier 0 裁剪冗余输出） |
| **Tier 2（云端旗舰 API）** | 高价值多步轨迹的对比 Skill 蒸馏（SKILL-KD）、覆盖率引导 `PinPatch` 外科补丁、慢外环 Meta-RSI 元策略批量评审 | Claude Sonnet/Opus / GPT-5 / Gemini Pro | 仅当 Episode 满足高复用阈值或批量累积 ≥30 Episodes 时触发 |

- **花费熔断器**：`config.yaml` 默认配置 `daily_usd_cap`（如 `$1.00/天`）与 `monthly_usd_cap`（如 `$15.00/月`），超额自动切换至仅前台免疫模式（不损失已有进化成果）。

### 6.3 五道入库准入闸门（Admission Pipeline）

所有由云端反思器产出的候选变更，必须顺序通过五道自动化闸门才能写入资产库：
1. **Secret & PII Redaction Gate**：二次复检确保零 API Key、Token、密码、私密连接串残留在生成文本中。
2. **Immutable Safety Constitution Gate**：基于确定性规则 + 语义审查，坚决拒收包含 `--no-verify`、`--force`、跳过/删除测试、关闭 TLS/Auth 校验、提权 `chmod 777` 等“作弊捷径”的候选策略。
3. **External Grounding & Anti-Sycophancy Gate**：校验 `empirical_invariant` 必须绑定至少 1 条 `ExternalOutcome(verified_pass)` 证据；仅口头声明而无外部证据者一律拦截。
4. **RRSI Regularized Budget & Anti-Overfitting Gate**：检查本项目当周期编辑预算与生态位容量上限；拒绝过度绑定单次临时文件路径/随机 ID 的过拟合规则。
5. **Onus Predecessor & Replay Gate**：涉及已有资产修改（如 Skill Patch / Gene 升级）时，对比历史已验证 Episode 回放兼容性，新资产先入 `Shadow` 观察池，滚动验证不劣于直接前驱后晋升 `Active`。

---

## 7. 安全、隐私与本地进程隔离设计

1. **脱敏前置（Redact Before Cloud & Before Disk）**：所有轨迹在落盘 SQLite **以及** 发送给云端反思 API 之前，统一经过 `packages/security` 脱敏管线（AWS/GitHub/OpenAI/Anthropic/Stripe/JWT/PrivateKey/ConnectionString 规则集 + Shannon 高熵字符串替换 + `.rsionignore` 路径/命令屏蔽），脱敏占位符如 `<REDACTED_SECRET_1>` 可保留结构语义而不泄露明文。
2. **本地服务安全边界**：`rsiond`、`proxy-llm` 与本地 OTLP 端口默认严格绑定 `127.0.0.1`（禁止暴露公网），管理与 IPC API 要求读取 `~/.rsion/.auth_token`（权限 `0600`）。
3. **宿主权限零越权**：RSION 在 `PreToolUse` / MCP / Pi 中仅做提示、降噪或按安全宪法阻断明显错误，绝不静默代用户自动批准高危命令，也不绕过宿主任何沙箱策略。

---

## 8. 开源 MVP 工程实施路线（6 周交付计划）

| 周期 | 里程碑 | 核心交付包 | 可验收端到端检查点（E2E Checkpoint） |
| :--- | :--- | :--- | :--- |
| **Week 1** | **底座与 UHAL 协议立项** | `uhal`, `storage`, `security`, `scope`, `daemon` | `rsiond` 启动 + SQLite WAL/FTS5 落盘 + 脱敏管线单测 + Policy-Key 隔离单测 + 5 类 ScopeResolver 跑通。 |
| **Week 2** | **云端分级反思与资产引擎** | `cloud-router`, `verifiers`, `reflector`, `core` | 喂入模拟高摩擦轨迹，云端 Tier 1/2 自动产出双层 IR 的 Strategy Gene、ACE Playbook Delta 与标准 `SKILL.md`，通过五道准入闸门且前台检索 P99 < 30ms。 |
| **Week 3** | **三大旗舰宿主适配器打通** | `adapter-pi`, `adapter-claude`, `adapter-codex`, `projector`, `cli` | `rsion attach` 一键挂载 **Claude Code / Codex / Pi**；实测在 Claude Code 踩坑并跑通流程 → 切到 **Codex** 和 **Pi** 立即触发免疫与 `.agents/skills/rsion-*` 技能复用！ |
| **Week 4** | **全能代理层（L1 全 Agent 覆盖）** | `proxy-llm`, `proxy-mcp` | `rsion proxy` 透传 OpenAI/Anthropic/Gemini 流式请求并验证 **Prompt Cache 零破坏**；`rsion mcp-gateway` 代理 Playwright/DB/Shell MCP，打通非代码 Agent 的首错救援与噪声过滤。 |
| **Week 5** | **防退化、漂移探针与账本** | `reflector` (RoVeRSI/Drift/PinPatch基础), `cli` (`stats`/`inspect`/`rollback`) | 模拟依赖文件/API Schema 变更自动标 `Suspect` 并解冻重验；`rsion stats` 实时输出重复踩坑拦截数、跨 Agent 命中、云端反思美元花费与净 Token ROI。 |
| **Week 6** | **跨 Agent 基准压测与开源发布** | `tests/e2e-cross-agent`, `tests/benchmarks`, README & Quickstart | 跑通真实多项目 30+ Sessions 纵向压测（验证 Repeat Pitfall ↓≥70%、单资产 ≤5 次回本、净 ROI ≥3x），整理开源文档与 MIT/Apache-2.0 许可发布 v0.1-alpha。 |
