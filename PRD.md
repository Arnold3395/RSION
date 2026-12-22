# RSION 产品需求文档（PRD）

> **文档版本**：v1.0（已确认产品基线版）  
> **项目名称**：RSION（Recursive Self-Improvement Engine for Agents）  
> **开源形态**：Open-Source, Local-First 核心引擎  
> **理论参考基座**：[lobehub/awesome-rsi](https://github.com/lobehub/awesome-rsi)（*Harness-level RSI*、*Scope & Terminology*、*Evidence Comparison* 与 *Evolutionary Safety*）  
> **配套技术文档**：[ARCHITECTURE.md](./ARCHITECTURE.md)（系统架构与 UHAL 协议详细设计）  
> **一句话定位**：面向所有 AI Agent 使用者的**开源、宿主无关、项目级无感知 Harness-RSI 引擎（Universal Project-Scoped Invisible Harness-RSI Engine）**——在零额外人工维护成本下，让任意 Agent 在具体项目上随使用时长呈复利变聪明，并在不同 Agent 之间共享同一颗“进化的项目大脑”。

---

## 1. 背景与核心痛点

当前 AI Agent 的底座模型能力已足够强，但在面向**具体项目的持续协作**中，依然处于“无状态临时工”模式。用户日常高频遭遇四大核心痛点：

| 痛点维度 | 现状表现 | 造成的真实损耗 | 根因诊断 |
| :--- | :--- | :--- | :--- |
| **1. 重复碰壁（Repeated Failure Loops）** | 同一个环境坑、依赖/权限报错、工具参数陷阱、API/DOM 异常，在不同 Session 甚至同一天内反复踩坑。 | Token 费用与时间双重浪费、上下文被试错日志污染、用户情绪损耗。 | 试错后的“失败→修复”因果链在 Session 结束后丢失，缺乏可持久化的前置防御与首错止损机制。 |
| **2. 流程无法沉淀为 Skill（No Procedural Crystallization）** | 流程化任务（新建模块、联调排查、发版、数据清洗、SaaS/浏览器操作、科研实验流）每次都要重新探索并重试多轮。 | 每个 Session 重复试错 5–10 轮；跑通即忘，无法自动结晶为可复用、可自修的技能或确定性工具。 | 只有原始执行轨迹，缺乏“对比轨迹蒸馏 → 外部验证 → 技能化 → 覆盖率自修复”的持久化闭环。 |
| **3. 跨 Session 失忆（Perceived Regression）** | 上次刚磨合好的项目约定、隐性偏好和结构认知，新开 Session 瞬间清零。 | 用户强烈感知“Agent 又变笨了”，被迫反复贴背景、重复纠偏（土拨鼠之日效应）。 | 缺乏增量演进的项目心智模型与预算感知的热启动机制，手动维护规则成本极高。 |
| **4. 多 Agent 经验孤岛（Cross-Agent Fragmentation）** | 用户同时在多个 Agent（Claude Code、Codex、Pi、桌面/浏览器 Agent、MCP Agent、自研框架）之间切换，经验锁死在单一宿主中。 | 上午在 Agent A 踩过的坑，下午切到 Agent B 重踩一遍；规则与技能格式彼此割裂。 | 缺乏与宿主解耦的统一 Harness 抽象层和跨宿主可迁移资产表示（IR）。 |

### 为什么现有方案无法真正解决？（来自 `awesome-rsi` 的实证警示）

结合 `lobehub/awesome-rsi` 汇总的实证研究，传统“外挂记忆 / 自动改 Prompt / 手写规则”方案存在五个致命陷阱：

1. **无外部验证的自我反思反而变笨**：*Reflexion* 消融实验显示，仅靠语言反思而不绑定测试/外部验证时，Pass@1 为 52%，**低于无反思基线的 60%**；只有结合外部验证才提升至 68%。
2. **无反馈的持续重写会侵蚀技能**：*How Feedback-Free Self-Evolution Reshapes Agent Skills* 证明，经过 30 轮无反馈自我改写，6 个被测模型在 SkillsBench 上的通过率全部下降。
3. **单次整体提分掩盖局部退化与遗忘**：*RecurSciBench* 显示一半演化状态整体退步、且所有状态均在至少 8/20 个任务上出现回归；*Can Coding Agents Sustain Continual Evolution without Forgetting?* 表明持续演化极易引发旧任务遗忘。
4. **纯文档型 Skill 难以承载失败控制历史**：*From Procedural Skills to Strategy Genes*（4,590 次对照实验）与 *LongWoF-Bench* 表明，紧凑、可编辑、带验证溯源的**策略基因（Strategy Genes）**在测试时控制力与承载历史失败经验方面显著优于冗长文档型 Skill。
5. **无约束自演化会放大隐私泄露与安全风险**：*EvoPrivacy* 证明无权限隔离的跨上下文经验复用使越权数据泄露放大 **1.7–3.2 倍**；*Persistent Sycophancy* 发现保存用户陈述后模型盲从率从 35.6% 飙升至 **68.1%**；*SEABench* 显示自演化 Agent 在 43.9% 的序列中诱发了基线不存在的内生安全失败。

> **核心结论**：RSION 绝不是“聊天记录向量库”或“自动往 `CLAUDE.md` 堆文本”，而是以**外部验证、防退化、隐私围栏、跨宿主可迁移与算力回本**为一等公民的开源 **Harness-level RSI 工程引擎**。

---

## 2. 理论基座：从 `awesome-rsi` 的 Harness-RSI 视角定义 RSION

### 2.1 四层概念界定（对齐 `awesome-rsi` Scope & Terminology）

| 概念层级 | 定义 | RSION 的定位与边界 |
| :--- | :--- | :--- |
| **Self-Refinement（单次自修补）** | 仅改进当前任务输出，不产生跨会话持久化变更。 | 仅作为单回合底座能力，**不是** RSION 的目标。 |
| **Persistent Self-Improvement（持久化自改进）** | 对记忆、策略基因、技能、上下文、插件或 Harness 逻辑的变更持续作用于后续任务。 | **RSION 快内环（MVP 核心交付）**：让任意 Agent 在具体项目上每次会话都继承并复用已验证增益。 |
| **Recursive Self-Improvement（递归自改进）** | **产生改进的机制本身**（分析器、蒸馏器、检索分配器、验证修补器）也成为被持续评估与改进的对象。 | **RSION 慢外环（Meta-RSI）**：让 RSION 自身越来越擅长“发现真问题、提炼高复用资产、精准投喂”。 |
| **RSI Substrate（可演化宿主基座）** | 将 Prompt、记忆、技能、工具、Hook、控制流暴露为可编程修改面的 Agent 运行时（如 **Pi**、OpenClaw、DeepSeek Harness、Agent Zero）。 | **RSION 的协作对象**：RSION 是**外挂于任意宿主之上的通用 Harness-RSI 引擎**；面对 Pi 等开放基座可直通 L4 深度演化，面对封闭 Agent 则通过代理层平滑降级至 L1 无感生效。 |

### 2.2 三层证据标准

1. **Task Gain（任务增益）**：单次任务借助事前拦截或首错救援取得更少重试与更高成功率。
2. **Retained Gain（留存增益）**：冻结 RSION 演化状态后，新会话、未见同类任务及跨 Agent 切换仍稳定保持增益。
3. **Improver Gain（改进器增益）**：在同等云端反思预算下，外环更新后的 RSION 改进器能比上一代改进器产出更高留存增益的资产。

### 2.3 Harness-RSI 前沿范式向 RSION 工程模块的映射

| `awesome-rsi` Harness-RSI 子方向与代表研究 | 核心洞见 | 在 RSION 中的工程落地 |
| :--- | :--- | :--- |
| **Experience Representation**<br>*(Strategy Genes, LongWoF-Bench, ACE, EvoGraph, AnchorGUI)* | 紧凑策略基因优于大段文档；增量 Playbook 防止 Context Collapse；项目作用域与谱系防跨项目污染。 | **四类分层资产库**：Atomic Strategy Genes + ACE 增量项目剧本 + 谱系化 Skill + 运行时插件。 |
| **Contrastive & Coverage-Guided Skill Evolution**<br>*(SKILL-KD, SkillPlumber, PinPatch, MUSE-Autoskill)* | 对比失败/成功轨迹提炼技能；追踪指令级覆盖率定位失效步骤；回放校验的局部补丁优于全量重写。 | **自主技能结晶器**：对比轨迹蒸馏 + 覆盖率埋点 + `PinPatch` 外科自修复。 |
| **Modular Harness & Plugin Evolution**<br>*(ModularRSI, MemoHarness, HookEvo, PluginRSI, SoL-Pi, AutoHarness, Alita-G)* | Harness 涵盖动作防呆、观察降噪、上下文压缩、委派读取与工具合成；模块化插件演化可降 45%+ Token。 | **UHAL 干预原语 & 模块化运行时插件** + 高频稳定 Skill 硬化为脚本/MCP 工具/Pi 原生工具。 |
| **Verification, Drift & Regularization**<br>*(Onus, GUARD, RoVeRSI, RRSI, SkillOpt, RSI-Drift)* | “未证明更好即有罪”；须对比直接前驱；在线滚动验证；编辑预算正则化；区分稳态与环境漂移。 | **五道验证准入闸门** + **漂移触发式可塑性（稳态冻结 / 漂移解冻）**。 |
| **Two-Timescale Meta-RSI**<br>*(MetaSkill-Evolve, MCE, Hyperagents, MemEvolve, MetaRSI/RSI2)* | 快环进化任务资产，慢环进化 Analyzer/Retriever/Allocator/Proposer/Evolver 元策略；元策略可跨项目迁移。 | **双时间尺度引擎**：Fast Inner Loop（云端异步睡眠巩固） + Slow Outer Loop（Meta-RSI 影子回放优化）。 |
| **Cross-Harness Transfer & Safety**<br>*(2611.29290, EvoPrivacy, SEABench, SAHOO, Persistent Sycophancy)* | 区分“宿主格式错”与“项目本质错”；经验绑定来源 Policy Key；防止迎合放大与内生安全越界。 | **双层可迁移 IR（Portable Core + Host Overlay）** + **Policy-Key 权限围栏** + **不可变安全宪法**。 |

---

## 3. 跨 Agent 全谱系通用性架构（Universal Cross-Agent Compatibility）

RSION 从 MVP 第一天起面向**全部 5 类 Agent 生态全链路打通**，绝不锁死在单一工具或单一编程场景。

### 3.1 全谱系目标 Agent 生态（全打通范围）

| Agent 类型 | 代表产品 / 框架 | 典型验证信号（Pluggable Verifiers） |
| :--- | :--- | :--- |
| **Type 1：可扩展 Harness / Hook 宿主（MVP 旗舰深度适配）** | **Claude Code**、**Codex CLI**、**Pi**（L4 开放基座，含 OpenClaw 生态）；以及 Cursor、Antigravity、OpenCode、DeepSeek Harness、Agent Zero | Shell Exit Code、单测/Lint/类型检查、Git Commit 留存与无回滚信号、原生工具结果。 |
| **Type 2：封闭 / 黑盒 MCP 与对话型 Agent** | Claude Desktop、Cline、Roo Code、LobeHub、Dify、Coze、各类闭源桌面/Web Agent | MCP JSON-RPC `isError`/返回结构、LLM Proxy 捕获的工具调用链与用户纠偏信号。 |
| **Type 3：GUI / 浏览器 / Computer-Use Agent** | Browser-Use、Playwright Agent、OSWorld / 桌面控制 Agent、RPA Agent | DOM/Accessibility Tree 状态跃迁、HTTP/Console 报错、重复点击死循环检测、AnchorGUI 预期外状态锚定。 |
| **Type 4：编程 SDK 与多 Agent 编排框架** | LangGraph、CrewAI、AutoGen、OpenAI Agents SDK、Google ADK、Vercel AI SDK、企业自研 Agent | SDK Middleware 钩子、自定义业务断言、状态机终态与评测 Rubric。 |
| **Type 5：垂直领域通用工作流 Agent** | 数据分析/SQL Agent、深度研究 Agent、SRE 运维排查 Agent、财务/SaaS 办公 Agent | SQL 语法与行数校验、HTTP 2xx/Schema 校验、用户推进采纳信号、云端轻量 Rubric Critic。 |

### 3.2 通用 Harness 抽象层（UHAL）与 L1–L4 能力协商降级矩阵

RSION 内核只与标准化的 **UHAL 协议**（6 类规范事件 IR + 6 类标准干预原语）通信。任何 Agent 通过适配器声明能力画像，自动协商至最高可用深度：

| 适配等级 | 接入方式 | MVP 首发覆盖对象 | 解锁能力 |
| :--- | :--- | :--- | :--- |
| **L1：全能通用保底层（MVP 必交付）** | **Transparent LLM API Proxy**（支持 OpenAI / Anthropic / Gemini 流式透传，仅改一行 `BASE_URL`）+ **Universal MCP Proxy Gateway**（透明代理 stdio/HTTP/SSE 上游 MCP） | **几乎所有 Agent**（涵盖封闭黑盒、GUI/Browser、数据/办公与自研 Agent） | 全轨迹采集、L0/L1 缓存友好热注入、工具报错瞬时救援、高噪音观察结果裁剪、动态暴露 Skill/ScriptedTool 为 MCP Tool。 |
| **L2：开放标准投影层（MVP 必交付）** | **Managed Artifact Projector**（受管投影，绝不破坏用户手写配置） | 所有支持开放 **Agent Skills 规范（`.agents/skills/`）** 与 `AGENTS.md` 的 Agent | 自动将高置信 Skill 投影至 `.agents/skills/rsion-<slug>/SKILL.md`，将项目基座同步至受管上下文区块。 |
| **L3：原生 Hook 协同层（MVP 旗舰适配）** | **Claude Code Hook Adapter**（`settings.json`）+ **Codex CLI Hook & OTel Adapter**（`hooks.json` + `[otel]`） | **Claude Code**、**Codex CLI** | 毫秒级 `PreToolUse` 事前拦截、`PostToolUseFailure` 首错瞬时止损、精确指令覆盖率与 Token/耗时遥测。 |
| **L4：开放 Substrate 深度协同层（MVP 旗舰适配）** | **Pi Native Extension（`@rsion/pi-extension`）** | **Pi**（及基于 Pi 的 OpenClaw 等扩展生态） | 直接订阅 `session_start` / `tool_call` / 工具结果 / 自定义 compaction，并通过 `pi.registerTool()` 将硬化后的确定性技能热注册为原生工具。 |

### 3.3 双层资产 IR 与泛化项目作用域

1. **双层可迁移 IR（解决跨 Agent / 跨模型负迁移）**：
   - **Layer I（Portable Project-Invariant Core）**：与宿主、工具名、底座模型完全无关的客观因果与工作流黄金路径，在 **Claude Code ↔ Codex ↔ Pi ↔ MCP/Proxy Agent** 之间 100% 无损共享。
   - **Layer II（Host & Model Adaptation Overlay）**：绑定具体宿主的工具名映射（如 `Bash` vs `bash` vs `shell_exec`）、特定模型的调用格式护栏与注入渠道配置，切换宿主/模型时自动切换而不污染 Layer I。
2. **领域无关 Project Scope Resolver**：
   - 统一支持：Git 仓库指纹（含 Monorepo 子包）、本地目录/知识库指纹、Browser/SaaS Origin + Tenant 指纹、数据库 DSN/Schema 指纹、HTTP 请求头 `X-RSION-Project` 或自动会话意图聚类，使所有领域 Agent 都能按“具体项目”独立进化。

---

## 4. 核心用户体验设计：“过程无感知，结果强感知，缓存友好，边界可控”

1. **零心智负担接入**：
   - `rsion attach` 一键自动检测并挂载本机的 **Claude Code / Codex / Pi**；
   - `rsion mcp-gateway` 一键托管任意 MCP 客户端配置；
   - `rsion proxy` 启动本地透明 LLM 代理，任意 Agent 改一行 `BASE_URL` 即可接入。
2. **前台零阻塞 + Prompt Cache 友好（关键体验与成本约束）**：
   - 前台热路径（检索、防呆拦截、观察过滤）纯本地内存/SQLite 执行，**P95 < 30ms、P99 < 50ms**；
   - **Prefix Cache 保真注入**：`L0` 项目基座在会话启动时一次性固定写入（整会话可缓存），`L1/L2` 动态内容仅附着于当前轮次尾部或工具返回体中，**绝不破坏上游 Claude/OpenAI/Gemini 的 Prompt Cache 命中率**。
3. **静默云端睡眠巩固**：
   - 反思、蒸馏、校验全在后台异步调用云端分级 API 完成，无本地模型下载/显存门槛，不弹窗打断对话。
4. **五个强感知“变聪明时刻”**：
   - **踩坑免疫**：新 Session 绕过历史暗坑一次通过；
   - **流程肌肉记忆**：同类多步任务第 2–3 次直接沿黄金路径跑通自检；
   - **冷启动默契**：新 Session 首轮即遵守项目习惯与历史纠偏偏好；
   - **跨 Agent 传承**：在 Claude Code 里踩过的坑和跑通的流程，切到 Codex、Pi 或浏览器/MCP Agent 瞬间继承；
   - **静默瘦身**：重试次数、噪音日志与 Token 账单肉眼可见下降（`rsion stats` 随时可查）。
5. **透明可控治理**：全部资产落盘于人类可读的本地结构化目录，支持 `list / inspect / diff / pin / mute / rollback / purge / pause`。

---

## 5. 总体架构：双时间尺度 Harness-RSI 闭环

```mermaid
flowchart TD
    Agents["全谱系宿主 Agent\n(Pi L4 / Claude Code L3 / Codex L3 / MCP Gateway L1 / LLM Proxy L1)"] <--> UHAL["UHAL 通用 Harness 抽象层\n(能力协商 L1-L4 + 规范事件 IR + 缓存友好干预原语)"]

    subgraph FastPath["前台快路径 (纯本地, P99 < 50ms, 零阻塞)"]
        UHAL --> R1["JIT 缓存友好注入\n(L0 稳态前缀 / L1 尾部意图 / L2 瞬时)"]
        UHAL --> R2["Action Guard 事前防呆\n& 首错瞬时救援"]
        UHAL --> R3["Observation Filter\n高噪音输出裁剪"]
        UHAL --> R4["Dynamic Skill & Scripted Tool\n渐进披露 / Pi与MCP工具热注册"]
        R1 & R2 & R3 & R4 --> UHAL
    end

    UHAL -.->|"异步事件流 + 覆盖率埋点 + 全领域外部验证信号"| Ingest["脱敏与作用域绑定引擎\n(Secret Redaction + Policy-Key + Scope Resolver)"]

    subgraph InnerLoop["快内环：云端分级异步睡眠巩固 (Persistent Self-Improvement)"]
        Ingest --> Seg["Episode 切片器 & 故障解耦器\n(分离项目不变量 vs 宿主/模型错误)"]
        Seg --> G1["策略基因与踩坑抗体挖掘器\n(Strategy Genes / Antibodies)"]
        Seg --> G2["对比轨迹技能结晶器\n(SKILL-KD + SkillPlumber + PinPatch)"]
        Seg --> G3["增量项目剧本更新器\n(ACE Delta Playbook + 偏好/事实分离)"]
        Seg --> G4["运行时插件与确定性脚本合成器\n(Observation Filter / Validator / ScriptedTool)"]
        G1 & G2 & G3 & G4 --> Gate["五道验证准入闸门\n(外部证据 / Onus前驱对比 / RRSI预算 / 不可变安全宪法 / EvoPrivacy)"]
        Gate --> Store[("项目级版本化双层资产库\n(Portable Core + Host Overlay + MAP-Elites 归档)")]
    end

    Store --> FastPath

    subgraph OuterLoop["慢外环：Meta-RSI 元进化环 (Recursive Self-Improvement)"]
        Ingest --> Eval["三层证据因果归因器\n(Task Gain / Retained Gain / Improver Gain & ROI)"]
        Store --> Eval
        Eval --> Drift["漂移探针与可塑性控制器\n(稳态冻结 / 漂移解冻重验 / 达尔文淘汰)"]
        Eval --> MetaOpt["元改进器优化器 (MetaSkill-Evolve)\n(影子回放优化 Analyzer / Distiller / Retriever / Verifier / Patcher)"]
        Drift --> Store
        MetaOpt --> InnerLoop
        MetaOpt --> FastPath
    end
```

---

## 6. 核心模块与资产模型详细设计

### 6.1 四类分层可演化 Harness 资产

1. **Atomic Strategy Genes & Pitfall Antibodies（原子策略基因与踩坑抗体 — 解决痛点 1）**
   - 短小、可独立编辑、带 `failure_history`、`dead_ends`、`action_policy`、`verification_contract` 与 `Policy-Key` 的结构化控制单元；
   - 支持双层 IR（`portable_core` + `host_overlays`），高置信事前拦截、中置信或 L1 宿主首错瞬时止损。
2. **Coverage-Tracked Procedural Skills & Scripted Tools（覆盖率感知技能与确定性硬化 — 解决痛点 2）**
   - 对比失败/成功轨迹蒸馏生成兼容开放规范的 `SKILL.md`（投影至 `.agents/skills/rsion-<slug>/SKILL.md`）；
   - 记录指令级覆盖率（`followed / skipped / failed`），失败时仅对未覆盖/出错步骤执行 `PinPatch` 最小补丁并经回放验证；
   - 高频稳定 `Proven` 流程支持硬化为确定性脚本、MCP Tool 或 Pi 原生 `registerTool` 工具。
3. **Incremental Project Playbook & Preference Model（ACE 增量项目剧本与偏好层 — 解决痛点 3）**
   - 增量 Delta 策展防止 Context Collapse；
   - 严格区分 `user_preference`（用户纠偏高权重生效）与 `empirical_invariant`（必须外部验证，防 68.1% 持久化迎合）；
   - 分层预算：`L0 ≤ 800 Tokens`、`L1 ≤ 1200 Tokens`、`L2 ≤ 200 Tokens`。
4. **Modular Runtime Harness Plugins（模块化运行时插件）**
   - 自动演化的 `ObservationFilter`（裁剪冗余编译日志/大段重复 DOM/无用 JSON）、`PreActionValidator` 与 `DelegatedReadingPolicy`，系统性削减无效上下文与 Token 账单。

```mermaid
stateDiagram-v2
    [*] --> Candidate: 高摩擦任务经外部验证成功\n对比蒸馏生成初版资产
    Candidate --> Shadow: 进入影子观察池\n等待二次命中或回放检验
    Shadow --> Active: 滚动验证优于直接前驱\n且通过编辑预算与安全宪法
    Active --> Proven: 连续稳定一次通过\n指令覆盖率高且已过回本点
    Proven --> ScriptedTool: 步骤高度确定且高频\n硬化为脚本 / MCP / Pi原生工具
    Active --> Patching: 命中后失败或用户纠偏\n基于覆盖率精准触发 PinPatch
    Patching --> Active: 补丁通过回归对比验证
    Active --> Suspect: 漂移探针触发\n(代码/Schema/页面/模型变更)
    Proven --> Suspect: 漂移探针触发
    Suspect --> Active: 真实执行重新验证通过
    Suspect --> Archived: 重验失败或长期未命中
    Candidate --> Archived: 超期未复用或效用衰减
```

### 6.2 全领域可插拔外部验证器（All-Domain Pluggable Verifiers）

严禁仅凭 Agent 自报“完成”就沉淀知识（规避 *RSI-Drift* 58.1% 错误自报完成问题），所有领域均通过统一 `VerifierPlugin` 接口锚定外部真实结果：

| 领域验证器（MVP 全打通） | 正向外部验证锚点 | 负向/失败强信号 |
| :--- | :--- | :--- |
| **Coding & CLI Verifier** | Exit Code = 0、单测/类型检查/Lint 通过、Git 变更留存无迅速回滚。 | 非零退出码、同错误签名重试、用户立即 `git revert`/`undo` 或大幅重写。 |
| **MCP / API / SQL Verifier** | MCP `isError=false`、HTTP 2xx + Schema 合法、SQL 无错且满足断言。 | 工具异常、4xx/5xx、超时、空结果循环重试。 |
| **Browser / GUI / DOM Verifier** | 目标 DOM/状态预期跃迁、表单确认、无 Console/页面错误。 | 连续重复点击/输入同一目标、报错弹窗、人工接管中断。 |
| **General / Workflow Verifier** | 用户自然推进至下一子任务、采纳导出结果、云端轻量 Rubric Critic 独立核查通过。 | 隐式/显式纠偏（“不对/重来/别这样”）、反复改写同意图、立即中断会话。 |

### 6.3 准入闸门、漂移触发可塑性与慢外环 Meta-RSI

1. **五道准入闸门**：外部证据绑定 → `Onus` 直接前驱不退化检验 → `RRSI` 编辑预算与容量上限 → 不可变安全宪法 → `EvoPrivacy` Policy-Key 绑定。
2. **漂移触发式可塑性**：稳态期冻结 `Proven` 资产防掉分；代码/依赖/API Schema/页面结构/模型版本变化触发漂移探针后，精准将关联资产置为 `Suspect` 并解冻重验。
3. **MAP-Elites 生态位归档**：按任务生态位分桶淘汰，防止高频日常任务挤占并遗忘低频关键流程（如发版、故障应急）。
4. **慢外环 Meta-RSI**：将自身拆解为 `Analyzer`、`Distiller`、`Retriever/Allocator`、`Verifier/Pruner`、`Patcher` 5 个版本化元组件，定期通过历史 Episode 影子回放评估 **Improver Gain**，自动晋升更优改进策略，并支持跨项目迁移元策略。

---

## 7. 进化安全性与隐私护栏

| 风险项 | 强制防护机制 |
| :--- | :--- |
| **跨上下文泄露漂移（*EvoPrivacy*）** | 每条资产强绑定 `(project_id, workspace_scope, auth_context, sensitivity_tier)`；检索注入阶段强制权限子集匹配。 |
| **持久化迎合放大（*Persistent Sycophancy*）** | `empirical_invariant` 必须具备外部实测证据，绝不将用户未验证的口头猜测固化为事实。 |
| **内生误演化与作弊捷径（*SEABench / SAHOO*）** | 不可变安全宪法硬拦截 `--no-verify`、删测试、绕审批、关校验、放宽权限等危险捷径；绝不绕过宿主权限控制。 |
| **凭据与 PII 泄露** | Local-First 默认本机存储；发往云端反思 API 前与落盘前均经过**正则 + 高熵值强制脱敏管线**，支持 `.rsionignore`。 |
| **无反馈重写侵蚀** | 严格事件驱动，无新外部反馈或漂移信号禁止重写成熟资产。 |

---

## 8. 科学评估体系与云端分级算力经济学

### 8.1 三层证据核心验收指标

| 证据层级 | 核心指标 | 目标（单项目 2 周 / ≥30 Sessions） |
| :--- | :--- | :--- |
| **L1：Task Gain** | 重复踩坑率 / 流程试错步数 / 冷启动纠偏率 | 分别下降 **≥70% / ≥50% / ≥60%** |
| **L2：Retained & Transfer** | 冻结态 Skill 一次通过率 / 跨 Agent 迁移留存率 / 负向误导率 | **≥80% / ≥70% / <1%** |
| **L3：Improver Gain** | Meta-RSI 元策略迭代在同预算影子回放中的胜率 | 持续正向 |
| **UX & 经济性** | 前台延迟 / 单资产回本复用次数 / 全局净 Token ROI | **P99 < 50ms / ≤3–5 次 / ≥3.0x** |

### 8.2 纯云端 API 分级反思经济学（告别本地模型负担）

为了避免本地小模型（如 Ollama）带来的硬件门槛、显存抢占与弱模型低质提取问题，RSION 全面采用 **“本地零成本确定性引擎 + 云端分级 API（BYOK）”** 架构：

- **Tier 0（本地 $0 确定性预处理）**：脱敏、错误签名归一化、Exit Code/HTTP/DOM 状态解析、摩擦评分、覆盖率统计、Git/Schema 漂移计算（全量零 API 消耗）。
- **Tier 1（云端高速低价模型 API — 如 Flash / Mini / Haiku / DeepSeek 级，兼容 OpenAI/Anthropic/Gemini 协议）**：仅对通过摩擦门控的高价值 Episode 执行切片、隐式纠偏识别、原子策略基因提取与观察过滤规则合成。单次反思成本控制在美分级以内。
- **Tier 2（云端旗舰模型 API）**：严格限额，仅用于高复用流程的对比 Skill 蒸馏、`PinPatch` 外科修补与低频 Meta-RSI 元策略评审。
- **零额外探索 Rollout + 硬预算熔断器**：仅利用用户真实工作轨迹学习，不跑合成探索；内置每日/每月美元与 Token 预算上限，超限自动暂停 Tier 1/2 反思而不影响前台快路径免疫。

---

## 9. 生态定位与竞品差异化

| 维度 | 通用记忆层<br>*(Mem0 / Zep / ReMe)* | 单宿主自进化 Agent<br>*(Letta Code / Hermes / OpenClaw)* | 学术 Harness-RSI<br>*(ACE / Raven / Gear)* | 静态规则<br>*(`CLAUDE.md`)* | **RSION（开源）** |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **跨 Agent 通用性** | 需显式接 SDK/MCP | 绑定自有 Runtime | 离线评测为主 | 格式割裂 | **L1–L4 全谱系打通（Pi/Claude Code/Codex + LLM/MCP Proxy）** |
| **全领域支持** | 弱验证 | 偏单一领域 | 偏特定 Benchmark | 仅文本 | **可插拔多领域外部验证器（代码/API/GUI/通用全打通）** |
| **资产表达与防退化** | 扁平文本 | 宿主私有 | 单一维度 | 静态膨胀 | **4 类分层资产 + 双层可迁移 IR + Onus/漂移/EvoPrivacy** |
| **成本与缓存友好** | 未优化缓存 | 耦合宿主 | 极高 Rollout 成本 | 无预算控制 | **Prefix-Cache 保真注入 + 云端分级 Zero-Rollout 极速回本** |

---

## 10. 开源分阶段演进路线

### Phase 1：MVP（开源核心引擎 + 5 大通用接入面 + 全领域验证闭环，6 周）
- **核心引擎 & CLI**：`rsion` Local Daemon、SQLite + FTS5 混合本地存储、脱敏管线、Policy-Key 围栏、云端分级反思路由与花费熔断器、`rsion init/attach/proxy/mcp-gateway/stats/inspect/pin/mute/rollback/pause`。
- **5 大接入面一次配齐**：
  1. **Pi Native Extension（L4）**
  2. **Claude Code Native Hook Adapter（L3）**
  3. **Codex CLI Native Hook & OTel Adapter（L3）**
  4. **Transparent LLM API Proxy（L1 — OpenAI/Anthropic/Gemini 全透传）**
  5. **Universal MCP Proxy Gateway（L1）** + **`.agents/skills/` 开放规范投影器（L2）**
- **核心 RSI 闭环与全领域打通**：Atomic Strategy Genes、对比轨迹 Skill 结晶 + 覆盖率追踪、ACE 增量剧本、4 大领域可插拔外部验证器（Code/CLI、MCP/API/SQL、Browser/GUI/DOM、General/Rubric）、泛化 Project Scope Resolver、双层可迁移 IR。

### Phase 2：V1.0（完整 Meta-RSI 慢外环 + 运行时插件自动进化 + 多语言 SDK）
- 5 大元组件影子回放与 **Improver Gain** 自动晋升；`PinPatch` 覆盖率自动修补；
- SoL-Pi 级 `ObservationFilter` / `PreActionValidator` 自动合成与热加载；
- 发布 `@rsion/sdk`（TypeScript）与 `rsion-sdk`（Python）直连 LangGraph / Google ADK / CrewAI / OpenAI Agents SDK；
- 轻量本地 Web Dashboard（可视化项目智商曲线、资产谱系 DAG 与费用 ROI）。

### Phase 3：V2.0（Team Collective RSI + 确定性工具硬化 + Model-Harness 协同接口）
- **Team Collective RSI**：脱敏且经 Policy-Key 审计的 Strategy Genes 与 Proven Skills 支持 Git PR / 加密同步包团队共享（“一人踩坑，全队所有 Agent 免疫”）；
- **Probabilistic → Deterministic 技能硬化编译器**：高频稳定 Skill 自动编译为确定性脚本/MCP/Pi 工具；
- **Model-Harness Co-Evolution 开放导出接口**：导出高质量验证对比轨迹对接 *HarnessDistill / Habitat / HELIX* 等权重进化流水线。

---

## 11. 已锁定产品决策基线（Locked Decisions v1.0）

以下 5 项核心产品决策已由项目发起人正式确认，作为《RSION 系统架构与 UHAL 协议详细设计》（[ARCHITECTURE.md](./ARCHITECTURE.md)）与 MVP 开发的刚性约束：

1. **开源路线**：核心引擎采用 **Open-Source, Local-First** 策略，构建宿主无关的通用 Harness-RSI 开放标准与生态。
2. **MVP 旗舰深度宿主**：首批深度适配 **Claude Code（L3 Hooks）+ Codex CLI（L3 Hooks & OTel）+ Pi（L4 Native Extension Substrate）**，全面验证跨 Agent 共享项目大脑。
3. **透明代理前置至 MVP**：**Transparent LLM API Proxy** 与 **Universal MCP Proxy Gateway** 同步纳入 Phase 1（MVP），实现第一天即覆盖任意闭源/第三方 Agent。
4. **纯云端分级反思算力**：后台异步反思全面采用 **云端 LLM API（BYOK 分级路由：高速低价云模型 Tier 1 + 旗舰云模型 Tier 2）**，明确移除本地模型（Ollama）依赖，确保反思精度、零硬件门槛与极速回本。
5. **全领域 Agent 端到端打通**：MVP 架构层面即打通全部 5 类 Agent 形态（Coding/CLI、MCP/黑盒、Browser/GUI、SDK 框架、通用/数据/工作流 Agent），通过统一 `VerifierPlugin` 与 `ScopeResolver` 实现全领域外部验证与项目隔离。
