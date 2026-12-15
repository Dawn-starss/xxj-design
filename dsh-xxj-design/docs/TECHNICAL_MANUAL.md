# dsh-xxj-design 技术手册

> 文档原始基线为 2026-12-10。2026-12-14 补充 Bug 修复口径，当前回归结果与待验收边界见根目录 `BUG-REPORT.md` 的修复进展。后文保留的旧测试计数属于历史证据。适用于 `D:/xxj-design` 工作区内的核心、宿主与 preset 包。“云朵配置台”是桌面 GUI 工作台的设计代号。
> 本文描述实现与契约，不替代运行验收。未实现、未运行、未人工确认的事项均单独标注。
> 当前开发阶段：用户已明确取消 GUI 制作，先完成并冻结后端，再由另一个 Agent 单独制作前端。现有 GUI 代码冻结保留，不再继续修改；后端验收不依赖 GUI。主交互以 DSH 会话为中心，侧边栏只作为辅助。执行计划以根目录 `IMPLEMENTATION_PLAN.md` 为准，交接与基线以 `NEXT_SESSION_HANDOFF.md` 为准，本文是技术契约；阶段级路线见根目录 `WORK_PLAN.md`。历史交接与旧说明已归档到 `docs/archive/2026-12-10-superseded/`，不再作为开发入口。

## 1. 项目定位

本项目由三个包组成。

| 包 | 路径 | 职责 |
| --- | --- | --- |
| `dsh-xxj-design` | `D:/xxj-design/dsh-xxj-design` | 本地优先核心：商品图分析、规划、Provider、状态机、持久化、生产与交付契约 |
| `dsh-xxj-design-host` | `D:/xxj-design/dsh-xxj-design-host` | DSH 桌面插件宿主：工具注册、GUI/API、凭据代理、上传、执行设置与混合路由 |
| `dsh-xxj-design-preset` | `D:/xxj-design/dsh-xxj-design-preset` | 独立“商品页设计”preset、persona 与 skill；不复制 Host 业务或 TaskStore |

产品目标是商品页设计师：接收 1～N 张商品源图，完成语义分组、商品分析、三方向样张与自动选优、完整商品页交付计划、生产、审查及完整交付，并在每次工作完成后学习、归纳总结并反哺后续任务；同时加强 SKU 识别、属性、规格矩阵、源图映射、冲突检测与学习回流。完整交付按用户最新口径采用目录交付：正式目录内包含资产、来源图、交付计划、SKU 矩阵、预览联系表与文案/审查/来源/Provider 用量四类证据，不输出 ZIP。当前代码已实现新 Agent 学习闭环、SKU 核心链路、发布就绪门禁、审稿失败的多 attempt 全量修订与完整目录交付；真实 ComfyUI/DSH 桌面端到端验收仍需继续完成。

默认策略是本地优先。云端能力必须显式授权；ComfyUI 仅允许连接本机 loopback 服务。项目不自动采集淘宝，不自动上传或发布，不修改旧应用 `taobao-listing-studio`，不执行 git commit。

## 2. 当前完成度

### 2.1 已实现

- 1～N 图上传、魔数/尺寸/像素数校验、安全落盘与任务创建。
- 任务列表、任务详情与经鉴权的源媒体读取。
- 设置、模型发现、工作流校验与保存。
- 商品分组、商品分析、阻断问题一次性提问与答案恢复。
- 每商品每轮恰好 3 份真实方向样张、六维确定性评分、保真门槛与自动选优。重采轮次按商品独立计数。
- 不可变的完整交付计划：动态主图/详情图、标题候选、卖点、属性、SKU、物流、发布检查与 SKU 源图映射。
- local 生产、配置级云授权、逐资产路由证据；现有 mixed 仍为“云端失败后暂停或回退本地”，正在按用户新决策重构为本地预处理→云端最终生成→本地后处理的互补流水线。
- 资产审查、交付文件夹、目录成员与字节复验、已完成任务冷恢复。
- 只写不读的 recipe 观测：`recipe_observations` 表、终态写入、无读取 API；写库失败只告警，不阻断交付。
- 文件状态签名、单调 revision 锚点、跨进程 SQLite 租约、CAS 提交与发布回执恢复。

### 2.2 尚未实现或尚未验收

| 项目 | 状态 | 说明 |
| --- | --- | --- |
| cloud-only 执行 | 已提上正式日程，未实现 | 本地仍负责商品提取、蒙版与提示词编写，云端负责最终成品图生成；不再要求本机 ComfyUI 参与最终生成 |
| mixed 互补流水线 | 已确定架构，待重构 | 本地预处理→云端最终生成→本地后处理/质检；默认失败暂停，禁止静默本地 fallback |
| AI 工作流生成/商品自适应工作流 | planned，正式保留 | 不执行任意节点，不冒充可用；不得在纠偏中删除 |
| draft/publish-ready 与发布门禁 | 代码/离线已实现，真实链路未验 | `evaluate_agent_publish_readiness` 强制 checklist、preflight 与完整逐资产审核；只有 publish-ready 才可打包或完成，draft/legacy-unverified 拒绝 |
| review failed 修订回路 | 代码/离线已实现，真实链路未验 | failed 通过 `production-restarted` 归档失败证据并进入新 attempt 全量重生成；needs-human/generic failed 继续失败关闭 |
| 完整交付包 | 代码/离线已完成，真实链路未验 | 仅输出完整目录：资产、来源图、delivery/SKU 矩阵、预览联系表与四类证据；不输出 ZIP。业务失败已清零，第二轮复审 P0/P1 关闭，核心 538/538、宿主 142/142，最新基线零漂移；真实 ComfyUI/DSH E2E 未执行 |
| Agent 自我学习闭环 | 代码/离线已实现，真实宿主未验 | 新 Agent 工具/宿主已接 Outbox、投影回执、失败恢复与上下文复用；旧 orchestrator 能力保留。真实 ComfyUI/DSH 桌面端到端验收未完成 |
| SKU 核心能力 | 代码/离线已实现，真实链路未验 | 候选提出、显式确认、稳定 ID、规格矩阵、源图哈希映射、冲突检测、SKU 学习回流与 `sku-matrix.json` 已实现；3A 已接入发布就绪门禁，真实 E2E 未完成 |
| AI 商品理解/需求/分组/阻断/重分析 | 主链桌面实测通过，分支待验 | schema 14、当前会话视觉适配、自动分组、去重建议、身份冲突、阻断聚合与显式重分析；Sharp 已移入独立图像子进程；真实任务已到达 `sku-confirmation`；技能已改为 Host 全局注册 | 全模式技能加载、阻断问答、答案回写与两阶段重分析的桌面 E2E；重复组自动排除（当前要求显式重新分组） |
| GUI 制作 | 已取消，代码冻结 | 用户明确先完成后端、再由另一个 Agent 单独制作前端；本轮不得修改 GUI 或把只读侧栏当完整交互 |
| 会话优先交互 | preset/persona/skill 已创建；全模式技能已接线，桌面复验待完成 | 独立 preset bundle 与 skill 契约通过；历史真实 Session 已验证 preset/persona/skill 与工具发现；全模式技能加载、三方向选择回传与会话审核修订尚未完成 |
| 真实淘宝采集、千牛上传/发布 | 未实现 | 仅保留离线缓存与发布前检查 |
| 真实云生成验收 | 未完成 | mixed 目前通过 mock 云 Provider 与真实持久化回归 |
| 运行中 Electron 插件加载/热加载 | 未完成 | GUI 已取消，本项不再阻塞后端；未来前端阶段需单独验收 |
| 完整交付层真实 ComfyUI E2E | 未完成 | `dsh-xxj-design-host/tests/real-comfy-e2e.mjs` 已提供完整交付计划链脚本，但本轮未执行；历史 N=1 E2E 早于 `plan_agent_delivery`，不能替代 |

### 2.3 当前完成度矩阵

| 维度 | 状态 | 当前证据 | 未覆盖边界 |
| --- | --- | --- | --- |
| 核心 Agent 引擎 | 学习闭环、SKU P0、发布就绪、审稿失败修订、完整目录交付、D7 方向/风格接线、D1 AI 方向/文案/模块大纲、D2 四层事实锁与 prompt-v6 字段级回退、D4 看图打磨证据与字段级重生门禁、D4.5 六维 realism 与版本化外观清单、D5 外观账本与撞车提示、D3 模型档案与 object_info 预检、阶段 2 理解契约代码/离线完成 | 核心 D3 相关回归 87/87（D3 后未重跑全量；上次全量 622/623，唯一失败为已修正的旧 controlHints 断言；含 D1/D2/D3/D4/D4.5/D5 契约、交付接线、详情契约、长图合成与 scene AI 正向词）；阶段 2 独立复审 GO | 真实视觉/ComfyUI E2E（AI 提示词分支）、AI 策划链/D2/D3/D4/D4.5/D5 桌面实跑、自适应工作流 |
| DSH 宿主集成 | 已接线 16 个业务工具、全局技能加载工具、Host service、配置/凭据、完整目录交付、schema 14 迁移、三个会话模型策划适配器与 D4 视觉打磨链路 | 宿主全量 237/237/0/0（含 D4 polish-review/polish-loop、方向/文案/模块适配器、提示词适配器、方向/风格接线与用户风格优先级）；桌面真实任务已完成原生上传、intake、分组、需求与候选理解并到达 `sku-confirmation`；`get_agent_source_images` Schema 已修复；技能与加载工具全局注册；父进程零 Sharp/libvips | 全模式与问答/两阶段重分析桌面复验；AI 策划链/D4 桌面实跑、模型生成停止路径与真实 ComfyUI E2E |
| 方向采样 | 已实现 | 健康检查、ProviderContext、超时 abort、发布锁与失败路径回归通过 | 当前版本真实 ComfyUI 全链 |
| 生产与交付 | local 与现有 mixed 代码/离线已完成；互补型 mixed 与 cloud-only 待实现 | taskId/attempt 隔离、失败关闭、package 恢复、completed 幂等、publish-ready 门禁；完整目录含资产/来源/预览/证据 | 本地预处理流水线、cloud-only、互补型 mixed、真实 ComfyUI/云端 E2E |
| Agent 自我学习 | 代码/离线已实现，真实宿主未验 | 新 Agent Outbox、applied 回执、weak/strong 分流、类目/商品隔离、包事件对账、恢复与 legacy v8 迁移回归通过 | 真实 ComfyUI/DSH 会话与生产验收 |
| SKU 能力 | 代码/离线已实现，真实链路未验 | 候选、确认、稳定 ID、规格矩阵、来源映射、冲突检测、学习回流与默认复用源图；3A 已接入发布就绪门禁 | 真实 ComfyUI/DSH 会话/平台发布验收 |
| GUI | 已取消，现有代码冻结 | 历史隔离浏览器与静态/HTTP 回归仅作历史证据 | 由另一个 Agent 在未来前端阶段单独实现；本轮不得修改 |
| 会话优先交互 | preset/persona/skill 已真实安装并验证 | 独立 preset 与 skill 静态契约 3/3；真实 Session 已验证工具发现与主链调用；skill 仅在“商品页设计”preset 下可用 | 结构化侧栏回传、三方向选择、会话内审核修订与交付说明 |
| 自适应工作流 | planned，正式保留 | 设置项、固定工作流回退与工作流证据 | 决策器、参数适配、`/object_info` 校验、版本审批、采样/生产接入；不得删除或冒充完成 |
| 视觉质量 | 用户验收不通过 | 阶段 3.2 失败记录 | 场景融合视觉修复与人工复验 |
| 生产就绪 | 后端离线切片完成，桌面真实验收部分完成 | Host 188/188；桌面真实模型已完成 intake/分组/需求/候选理解并到达 `sku-confirmation`；Sharp 已隔离到独立子进程 | 原生 Session 问答/两阶段重分析、ComfyUI/云 Provider、cloud-only、互补型 mixed、AI 自主生产与视觉验收 |

### 2.4 图像运行时隔离

Sharp/libvips 原生模块不再加载到 DSH Host 进程。核心通过 `src/image-runtime/` 的 JSON RPC 客户端调用独立子进程；子进程使用宿主 `process.execPath` 与 `ELECTRON_RUN_AS_NODE=1`，从插件私有 runtime 加载精确版本的 Sharp。子进程依赖 `module.registerHooks`，缺失时返回 `startup_failed`。目标 Electron 冷启动仍待桌面验收。父进程保留路径校验、哈希、状态签名、可信品牌、审稿与发布门禁。

- 私有 runtime 默认位于 `~/.dsh/data/dsh-xxj-design-host/image-runtime`，可通过 `imageRuntimeDirectory` 或 `DSH_XXJ_DESIGN_DATA_ROOT` 调整。
- 子进程惰性启动、复用、空闲回收；Host 关闭时按 lease 引用计数释放。
- 超时、取消或崩溃会终止子进程；写操作不会在不明确失败后自动重放。
- GUI 上传、原生附件、源图/资产复验、方向评分、渲染、场景合成、审核与联系表均走该运行时。
- `get_agent_source_images` 使用工具自定义输出 Schema，返回 `taskId`、`revision`、`phase`、`nextAction` 与原生图片块；模型可见文本包含真实 `sourceImageIds`，不得虚构源图 ID。
- canonical `product-page-designer` 由 Host 包打包并通过 `ctx.skills.registerProvider()` 全局注册。标准、PTC、Cordis 使用各自原生 `skill`；minimal 等没有 `skill` 的模式使用唯一命名 `load_product_page_designer`。Host 不注册第二个同名 `skill`，避免 DSH exact-identity 目录竞争。
- Host 全局提示词提供商品任务路由；minimal 的 complete persona 会抑制全局提示词，因此加载工具描述本身也包含完整路由条件。
- “商品页设计”preset 显式保留标准模式完整插件清单与配置，并追加商品设计 persona；DSH preset 不支持 `extends`，升级时需对照标准清单回归。
- 授权语义：`privacyAcknowledged` 确认当前 DSH 会话可处理商品图；`cloudProcessing` 只授权后续云端图像生成。native-session candidate 使用受信 `source='native-session'`，local-only 可完成理解但不得触发云生成。dsh-llm 适配器与自动分组要求处理选择确认；未确认时在模型调用前失败。
- `analyze_agent_products` 暴露完整 candidate JSON Schema；核心 Zod Schema 仍是最终边界，候选不得填写 requirements、model、source、哈希或答案 revision。
- 2026-12-08 真实桌面证据：`dsh-xxj-design-host/.e2e/STAGE2_DESKTOP_NATIVE_ACCEPTANCE_20261208.md`。主链已到达 `sku-confirmation`，全模式技能加载、问答与两阶段重分析仍未覆盖。

## 3. 架构总览

```text
DSH 会话（主交互入口，未来由 preset/persona/skill 驱动）
            │
            ▼
dsh-xxj-design-host/index.js
  ├─ registerHostTools() ───────────────┐
  │    ├─ FileAgentTaskStateAnchor      │
  │    ├─ FileAgentTaskStateStore       │
  │    ├─ intake/group/analyze tools     │
  │    ├─ direction/delivery/questions   │
  │    └─ production/review/package     │
  │                                     │
  └─ registerAgentGui()                  │
       ├─ client/gui-server.js           │
       ├─ gui-service.js                 │
       ├─ gui-task-upload.js             │
       └─ client/*.js + gui.html         │
                                         ▼
                          dsh-xxj-design 库级契约与 Provider
```

宿主工具与 GUI 必须共享同一个 `FileAgentTaskStateStore` 实例。`index.js` 在注册后断言 `gui.taskStore === disposeTools.taskStore`，防止 GUI 与工具读写不同任务库。GUI 代码目前冻结保留，不参与后端验收；后续前端 Agent 必须复用同一 TaskStore/learning guard，不得另建状态源。

历史运行态核对曾证明宿主工具与客户端 slot 已加载，但该证据不覆盖当前 schema 14 后端，也不证明 GUI 连接、认证路由、renderer、Desktop Peer 或完整桌面交互。当前后端验收只要求工具注册、DSH 会话可发现并调用、状态与交付契约正确；GUI 验收留待未来独立前端阶段。

## 4. 代码地图

### 4.1 核心包

| 路径 | 主要职责 |
| --- | --- |
| `src/core/` | 核心类型、Schema、稳定 ID、哈希与 Result |
| `src/product/` | 本地商品图分析、尺寸/颜色/背景/边缘与不确定性 |
| `src/category/` | 类目路径、属性词典、发布 Schema 与类目快照 |
| `src/strategy/` | 销售策略、方向候选、素材规划与生成前方向门禁 |
| `src/prompt/` | 结构化提示词、AI 适配、事实校验、失败归因与父子修订审计 |
| `src/render/` | Sharp 合成、场景画布、商品保护层与本地文字层 |
| `src/providers/` | Fake/Sharp/Comfy/Cloud/Routed Provider、批量编排、工作流解析与队列预检 |
| `src/agent/` | 1～N 图 intake、分组、分析、状态机、方向样张、交付、生产与打包 |
| `src/agent/packageDirectory.ts` | 包目录原子保留、成员复验、暂存提交、既有目录采纳与回滚 |
| `src/review/` | 本地规则审查 |
| `src/publish/` | 属性候选、SKU 分类与发布前审查 |
| `src/learning/` | SQLite 学习存储、迁移、幂等事件、规划偏好与提示词审计 |
| `src/collection/` | 离线采集缓存、不可变快照、新鲜度、队列与冷却 |
| `src/tools/` | 13 个旧工具与 15 个 Agent 宿主工具工厂（含 `update_agent_requirements` 与 `evaluate_agent_publish_readiness`） |
| `src/agent/publishReadiness.ts` | 发布就绪证据、逐资产审核、attempt/资产哈希绑定 |
| `src/agent/packageArchive.ts` | 目录成员、完整 evidence、preview、目录/ZIP 兼容验证 |
| `src/agent/packageDelivery.ts` | directory-only 完整包编排、同 revision 采纳与清理 |
| `src/agent/packagePreview.ts` | 从包内资产确定性生成联系表 |
| `src/agent/packageZip.ts` | 旧 ZIP helper 与 cleanup token，仅兼容保留，不进入新交付链 |
| `src/cli.ts` | 旧单图 CLI 主流程 |
| `tests/` | Node 原生测试与真实文件/离线 Provider 回归 |
| `tests/agent-direction-samples.test.ts` | 方向采样、healthcheck 失败关闭、超时取消、发布锁与 staging 清理 |
| `tests/agent-e2e.test.ts` | 完整 Agent 链、legacy ZIP helper 兼容、完整目录生产回滚、package 保存前/后抛错恢复与 completed 幂等 |

核心公开入口：

- `dsh-xxj-design`：核心、Provider、商品、类目、策略、提示词、渲染、采集、审查、发布、学习、Agent 与评估。
- `dsh-xxj-design/tools`：旧工具与 Agent 工具工厂。
- `dsh-xxj-design/collection`：离线采集入口。
- `dsh-xxj-design/package.json`：包元数据。

### 4.2 宿主包

| 路径 | 主要职责 |
| --- | --- |
| `index.js` | Cordis 配置、工具/GUI 注册、共享 store 断言、幂等释放 |
| `host.js` | 配置解析、状态存储、工具闭包、Provider 路由、发布回执恢复 |
| `gui-service.js` | GUI API、设置/密钥代理、模型与工作流、任务列表/详情/创建 |
| `gui-task-upload.js` | 有界上传、图片复验、安全目录、原子写入、失败清理 |
| `gui-detail.js` | 任务详情投影与脱敏 |
| `client/gui-server.js` | `connection.fetch.register` exact Fetch routes、同源校验、有界 body、方法白名单、静态资源与媒体 |
| `client/ui-core.js` | 前端纯状态、能力声明、设置门禁与 reducer |
| `client/app.js` | GUI 引导、事件、异步代次保护与页面切换 |
| `client/create-view.js` | 新建任务向导与上传交互 |
| `client/detail-view.js` | 任务详情渲染 |
| `client/gui.html` | 完整 GUI 页面 |
| `client.js` | DSH 右侧栏工作台外壳、tab 注册、mounted 订阅自动打开、Guide 手动重开入口、同源 iframe、主题/上下文桥接与完整 GUI 入口 |
| `tests/host-production-isolation.test.mjs` | 多任务生产目录隔离、CAS 失败不回滚其他任务 |
| `tests/real-comfy-e2e.mjs` | 当前完整交付计划链的真实 ComfyUI E2E 脚本；已存在但本轮未执行 |

右侧栏外壳使用稳定 tab id `dsh-xxj-design-host`、`keepMounted: true` 与 `sidebar.right.pane.tab` slot，注入 `sessionId/sid` 作为 UI 上下文而非后端授权。父子页面通过同源 `postMessage` 传递主题、上下文、booting、ready、error、sync-request 与 open-full；消息必须同时通过 origin、source、protocol、精确字段白名单与 plain-object 校验，上下文 revision 必须单调不降。子页在 bootstrap 开始时发送 `booting`，仅在 capabilities、settings 与首页 tasks.list 成功后发送 `ready`，失败时发送 `error`；父页 iframe load 只进入连接中状态，不提前显示已连接。为恢复子页先就绪、父页后安装 listener 的竞态，父页在 effect 安装 listener 后和 iframe load 时发送严格 schema 的 `sync-request`；子页仅在当前状态非 idle 时回报状态，context 消息不回报，避免 ready → syncContext → ready 回环。测试覆盖 ready/error 恢复、非法 sync-request 拒绝与 context 不回环。iframe 加载 `/api/__dsh_xxj_design/gui?surface=sidebar`，复用同一 API、状态机与 TaskStore，不引入第二套业务数据源。插件友好名由 `locale/en.json` 与 `locale/zh.json` 的 `meta.title`/`meta.description` 提供；`client.js` 订阅 `sidebarRight.mounted`，在会话 surface adopt 后自动打开 `listing-design` tab，失败按 0/50/250/1000 ms 有界重试，dispose 时清理订阅与定时器；tab 定义同时提供 Guide 条目，使用户关闭 tab 后可在同一会话中手动重开。

## 5. 两条执行链路

### 5.1 旧单图链路

保留兼容入口：

`analyze_product → plan_assets → build_prompt → select_workflow → run_generation → review_output → publish_preflight`

生产模式仍要求显式方向选择。探索模式只产出策略与候选，不调用 Provider。精修模式必须指定既有资产与方向。

### 5.2 新 Agent 链路

1. `intake_agent_images`：宿主限制允许根目录，复验图片 ID/路径唯一性、SHA-256、尺寸并保存 revision 0。每次新建分配独立任务 ID，同源图再次导入也创建新任务。
2. `group_agent_images`：可提交显式语义分组，或在需求授权后调用当前会话视觉模型自动分组；两种路径都由状态机强制完整分区，不能按文件名或颜色相似度冒充自动分组。
3. `analyze_agent_products`：视觉适配器只读私有快照，返回证据化观察、事实、分组冲突与最多三个阻断问题；调用前后复验原图和快照，取消或文件变化均不提交。低置信度、待确认与敏感声明不能进入事实锁，重复组只形成建议，必须显式重新分组。
4. `propose_agent_skus` / `confirm_agent_skus`：提出 low/pending 候选，必须由用户显式确认/拒绝；生成稳定 SKU、规格矩阵与来源映射，未确认不得进入方向采样。
5. `sample_agent_directions`：仅 loopback、非批量 ComfyUI Provider；创建 staging、生成或提交状态前执行默认 10 秒有界 healthcheck，复用同一 ProviderContext/workflow；不健康、抛错或超时均零生成、零 revision 变化、零 staging 残留，超时主动 abort 在途请求。每商品恰好 3 份真实样张，证据绑定工作流、请求哈希、输入/输出哈希、execution ID 与零云调用；确定性五维评分选优。
6. `plan_agent_delivery`：方向选定后冻结不可变交付计划。
7. `ask_agent_user_once` / `submit_agent_user_answers`：一次性阻断提问与恢复；提交答案不自动重分析或重规划。理解答案后第一次调用分析工具登记 `reanalysis-requested`，第二次才执行视觉重分析，旧理解历史不可覆盖。
8. `start_agent_production` / `complete_agent_production`：所有商品选向达标后进入生产；长耗时生成不持状态锁，完成后 CAS 提交。review-failed 时通过 `production-restarted` 归档失败 attempt 并全量重生成。
9. `review_agent_assets`：先复验资产，再由宿主 reviewer 判定；模型不能直接提交 verdict。宿主返回完整聚合与逐资产报告。
10. `evaluate_agent_publish_readiness`：review 通过后显式评估 checklist、preflight、类目、逐资产审核、attempt 与资产哈希；只有 publish-ready 才可打包。
11. `package_agent_assets`：要求 publish-ready 后生成完整交付文件夹并完成任务；目录包含预览联系表与四类证据，按用户最新口径不输出 ZIP。

历史任务可通过 `delete_agent_task` 删除。该工具使用 taskId 和 expectedRevision，并由会话向用户确认具体任务；删除协议校验状态和租约，保留防复活记录，并报告无法安全清理的文件。外部原图和全局共享账本保留。

## 6. Agent 状态机

工作阶段（`interaction.ts` `agentWorkPhaseSchema`）：

`intake → analysis → sku-confirmation → direction-sampling → direction-selection → production → review → packaging → completed`

另有 `awaiting-user` 中断态与 `failed` 终态。阶段间不是简单线性推进：

- **SKU 确认是 `analysis` 与 `direction-sampling` 之间的必经阶段**：`analysis-completed` 进入 `sku-confirmation`，不要写成直接进入 `direction-sampling`。
- 可进入 `awaiting-user`，由 `resumePhase` 记录恢复点；`resumePhase` 只允许 `analysis`、`sku-confirmation`、`direction-sampling`、`direction-selection`、`review`。
- `failed` 可从非终态进入；`completed` 与 generic failed 为终态。
- `review-completed=passed` 进入 `packaging`；`review-completed=failed` 或 `needs-human` 进入 `failed`。只有 `failure.code=review-failed` 且 `review.status=failed`、存在完整 productionRun/assets 时，才允许通过 `production-restarted` 从 failed 回到 production，开启新 attempt 全量重生成；needs-human 与 generic failed 继续失败关闭。

关键事件（与 `interaction.ts` 转换谓词一致）：

| 事件 | 允许转换 |
| --- | --- |
| requirements-updated | intake / analysis → 同阶段 |
| products-grouped | intake → analysis |
| understanding-recorded | analysis → analysis |
| analysis-completed | analysis → sku-confirmation |
| reanalysis-requested | analysis → analysis |
| answers-requested | analysis / sku-confirmation / direction-sampling / direction-selection / review → awaiting-user |
| answers-submitted | awaiting-user → resumePhase |
| skus-proposed | sku-confirmation → sku-confirmation（含 legacy 验证阶段同阶段转换） |
| skus-confirmed | sku-confirmation → sku-confirmation 或 direction-sampling（含 legacy 同阶段转换） |
| direction-samples-reviewed | direction-sampling → direction-sampling 或 direction-selection |
| direction-overridden | direction-sampling / direction-selection 之间 |
| delivery-planned | direction-selection → direction-selection |
| production-started | direction-selection → production |
| production-completed | production → review |
| review-completed | review → packaging 或 failed |
| production-restarted | failed → production；归档失败 attempt、递增 productionAttempt、清空当前运行/审核/就绪证据 |
| readiness-evaluated | packaging → packaging |
| package-created | packaging → completed |
| schema-migrated-v10-to-v11 / v11-to-v12 / v12-to-v13 / v13-to-v14 | 同阶段 |
| failed | 非 completed/failed → failed |

状态 Schema 为 strict。核心不变量包括：

- `revision === transitions.length`。
- 初始状态 `previousStateHash = null`，非初始状态必须非空。
- 源图 ID、源图路径、组 ID、商品 ID 唯一。
- 商品组必须精确划分全部源图，且主图属于本组。
- `awaiting-user` 使用 `resumePhase` 判断有效业务阶段。
- 方向、交付、生产、审查与包证据均绑定当前任务状态。

v6–v11 状态只能通过显式迁移入口升级到当前 schema 14；普通 load/save 不静默迁移，不补造分析、样张、审核或包证据。宿主在工具读取前通过 `schemaVersion` 与 `ensureCurrentSchema` 提供 `migrateV12Task`（v12→v13）和 `migrateV13Task`（v13→v14）两级精确迁移入口，migrationBase、revision、stateHash 与锚点必须匹配。

## 7. 状态存储与防回滚

### 7.1 FileAgentTaskStateStore

- 使用独立 `task-state-locks.sqlite` 租约。
- 租约包含 owner token、PID、heartbeat、fence 与 active 状态。
- 同进程目录队列串行化；跨进程使用 `BEGIN IMMEDIATE`、条件 UPDATE 与有限 busy 重试。
- 提交先复核租约，写 intent/state/head，COMMIT 释放 writer；再推进独立锚点；最后在独立 fenced 事务中删除 intent。
- 同 revision 同哈希保存可幂等重放；冲突不自动重试。
- 心跳写失败、租约被替换或 schema 不兼容时失败关闭。
- 旧 `.lock/owner.json` 文件锁协议直接拒绝。

### 7.2 FileAgentTaskStateAnchor

- JSON 单调记录是可恢复真相。
- SQLite 提供跨实例、跨进程互斥与 fencing。
- 缺失 SQLite 文件可从 JSON 高水位冷启动。
- 未来 `user_version` 或不兼容表结构拒绝打开。
- BEGIN 与 COMMIT 之间不跨 await。
- close/BEGIN 失败路径已有直接故障注入；事务开始后及正常提交路径尚无直接 close 故障注入证据。

### 7.3 备份与升级

升级前停止旧版本写进程。备份或复制运行目录时必须完整复制：

- SQLite 主库；
- `-wal`；
- `-shm`；
- JSON 状态与相关发布回执。

不能只复制单个 SQLite 主库，也不能在运行中直接复制后声称得到一致性快照。

## 8. 方向样张与发布锁

方向样张在独立 staging 中生成，商品 ID 目录段使用 SHA-256。CAS 通过后原子发布最终目录并复验真实文件。

采样前先校验 Provider 能力并解析 execution/workflow，再执行默认 10 秒的有界 healthcheck。调用方使用内部 AbortController 与定时器：超时立即拒绝并 abort 在途请求，`finally` 清理定时器与监听器；Provider 必须接收并传播同一 `ProviderContext.signal`。healthcheck 返回不健康、抛错或超时均在 `mkdir`/`mkdtemp` 之前失败关闭，因此不会生成样张、推进 revision 或留下 staging 条目。

同一 `outputDirectory + taskId + productId` 的发布由模块级队列跨工具实例串行。关键规则：

- abort 只拒绝当前调用方，不等于操作已 settle。
- operation 已开始时，abort 不得提前释放发布锁。
- 锁只能在 operation 最终 fulfill/reject 时释放。
- 未开始 operation 的 abort 可安全跳过并释放等待。
- 第二次同 key 执行必须等待第一次完全 settle，随后通常因 revision 冲突被拒绝。

Provider 原始输出只清理 `providerOutputRoot` 内的 regular file；越界路径不删。冷读结果按 committed / not-committed / unknown 三态处理。

### 8.1 候选样张记录与候选绑定（2026-12-12）

候选的 `sampleState` 有两种形态，均由本地代码写入：

| 形态 | 写入时机 | 字段 |
| --- | --- | --- |
| `not-generated` | `buildDirectionCandidates` 规划时 | `status`、`realSample: false`、`imagePath: null`、`reason` |
| `generated` | `direction-samples-reviewed` 提交时 | `status`、`realSample: true`、`sampleSetId`、`imageHash`、`reason` |

- `generated` 记录由 `generatedSampleState` 在 reducer 内从该候选的已验证评审构造，`sampleSetId` 与 `imageHash` 必须与 `directionReviews` 里的评审一致；不写文件路径。
- 集合级的 `sampleState` 只允许 `not-generated`：本地探索不调用 Provider。
- `candidatesHash` 是候选规划内容的哈希（`sampleCandidatesHash`，不含 `sampleState`），所以回写样张记录后证据仍绑定同一批候选。校验同时接受旧签名状态的采样前候选精确哈希；修复前签名的在途任务保持 `not-generated`，不改写。
- 候选进入签名状态有两条路：与 `buildDirectionCandidates` 的当前卡池结果一致（忽略学习提示与样张记录），或与该商品已验证采样证据的 `candidatesHash` 一致（不限来源）。后者覆盖 AI 规划的候选，以及卡池形态变化之前签名的任务（例如没有 `source` 字段的候选）；采样证据另行绑定任务、商品、分析哈希、类目哈希与源图哈希，所以该保证不依赖卡池比较。改写采样后的规划文本会因哈希不符被拒绝。AI 候选的禁用宣称、未确认事实与风格适用性在规划时由 `planDirectionCandidates` 校验。
- 约束：修改候选形态时必须同时确认已签名状态仍能解析。2026-12-12 之前，卡池加上 `source` 字段后，更早签名的任务全部无法解析（工作区 11 份真实状态 0/11），修复后 11/11。

## 9. 生产、回退与执行证据

### 9.1 local

- Provider 固定本机 ComfyUI。
- 每资产 attempts 为单次 `comfyui`。
- `fallbackUsed=false`，`cloudCalls=0`。

### 9.2 mixed（目标架构：本地与云端互补）

用户已明确 mixed 不再是“一个失败换另一个”的 Provider fallback，而是**按资产角色由本地与云端分工生成**：

1. **共享本地预处理**：商品提取/分割、蒙版、边缘与背景处理、事实与提示词编写、任务规划；
2. **按角色分配最终生成**：白底/尺寸/SKU 等资产由本地 ComfyUI 生成，场景/英雄/复杂创意资产由云端生成；
3. **本地统一后处理与质检**：尺寸、文字层、安全区、商品保真、哈希、审查与交付证据。

目标规则：

- 本地预处理失败不得进入任何最终生成；
- 按资产角色/任务类型与 Provider 能力决定路由，不按失败顺序切换；
- 某个资产的最终生成失败默认暂停并保留证据，不自动切换另一个 Provider 重绘；
- 如需 Provider 兜底，必须由用户显式授权，并记录为独立的 fallback attempt；
- 方向样张是否允许云端生成另行配置；当前仍固定本机 ComfyUI；
- 预处理产物、蒙版、提示词版本、云请求和最终资产必须建立可追溯绑定。

现有代码仍保留旧的 mixed fallback 语义，属于待重构实现，不代表目标架构已完成。

### 9.2.1 cloud-only（正式日程，未实现）

cloud-only 只表示**最终成品图由云端生成**，不代表整个流程都在云端：

- 本地：商品提取、蒙版、提示词编写、任务规划、后处理与质检；
- 云端：最终图像生成；
- ComfyUI：不作为 cloud-only 最终生成的必需组件；
- 失败策略：默认暂停/失败关闭，不静默切换本地生成；
- 验收：真实云 Provider、完整交付链、授权/预算/隐私、商品保真与人工视觉。

### 9.3 路由证据

每个资产记录：

- `assetId`；
- `assetHash`；
- `providerId`；
- `attempts`；
- `fallbackUsed`；
- `cloudCalls`；
- 可选 `model`。

校验规则：

- attempts 唯一，首尾 Provider 与路由字段一致。
- 云尝试必须计入至少一次 cloud call。
- 本地回退时 `cloudCalls` 必须包含已失败的云尝试，不能只记录最终本地调用的 0。
- local 模式必须单次本地调用且 `cloudCalls=0`。

真实云生成仍未验收；当前证据来自 mock 云 Provider、真实持久化与真实本地回退路径。

### 9.4 生产目录隔离与宿主生命周期

- attempt=1 发布到 `output/production/<taskId>/assets`；attempt>=2 发布到 `output/production/<taskId>/attempts/<n>/assets`，不同任务与不同 attempt 不共享可递归删除目录。旧 attempt 目录永不自动清理，包清单只绑定当前 attempt。
- 发布回执兼容旧 `output/production/assets` 与 attempt 目录，但旧共享目录未提交回滚无法证明排他所有权，因此失败关闭并保留资产与回执供人工恢复；已提交旧回执仍可只删除回执并保留资产。
- pending 回执以 taskId、productionAttempt、目录形状与 canonical 身份校验路径边界；pending 存在时拒绝 start/restart。publishAssets 遇不同 attempt pending 只报错，不 rollback、不删除。
- 回滚预检与实际删除共享租约，租约内再次核对 revision、phase 与 attempt；receipt 属于较早/较晚 attempt、状态或 ownership 变化时均保留 receipt 与资产。第二任务 CAS 失败不得回滚第一任务。
- 宿主 `ctx.tools.register` 与 disposer 均异步等待；注册失败时逆序清理工具与 GUI，清理错误以 AggregateError 保留注册主因。

## 10. 交付计划与完整目录交付（3C）

### 10.1 冻结的交付计划

`plan_agent_delivery` 在 direction-selection 阶段冻结（2026-12-12 起为两步签署）：

1. 先传 `preview: true`：只构建不签署，返回每个商品的 `titleCandidates`、`sellingPointCandidates`、`attributes`（类目全部重要属性，找不到的标 `missing`）、`requiredLogisticsFields`、`unresolvedChecks`，任务状态不变。
2. 用户决定后（`ask_agent_user_once` → `submit_agent_user_answers`），不带 `preview` 再调用，并在同一次调用里传入 `selectedTitleCandidateId`、`attributeDecisions`、`logistics`。

原因：标题候选 id（`title_<sha256 前 20 位>`）只在构建计划时生成，而计划一次签署不可改，会话模型在签署前无从得知。Host 把预览时生成的文案与模块计划按任务钉住（指纹取分析、类目版本、需求、选中方向），问答改变 revision 后签署仍复用同一批候选，签署后清除。

仍有待人工决定的检查项（`title.selected`、属性、物流；不含由生产与审稿结算的 `asset.role.*`）时拒绝签署并列出缺项；只有显式 `acceptUnresolvedChecks: true` 才签署，这种计划到不了 publish-ready。

冻结内容：

- 动态主图/详情图角色、数量、尺寸与比例；
- 每个资产的语义方向 `directionId` 与真实风格 `styleDirectionId`（二者语义分离，候选 ticket id 不等于方向 id）；
- 可选资产矩阵槽位：`moduleId` / `layoutId` / 源图与分配理由（传入 `assetMatrix` + `platform` 时）；槽位 `assetRole` 由类别决定（`white-background` / `selling-point` / `detail-story`），AI 大纲只能换模块，不能把白底合规图换成生成图；
- 标题候选与卖点，以及 `copySource` / `copyFallbackReason`（AI 直出或规则兜底，便于证据复核）；
- 已确认属性与拒绝决策；
- SKU 分类与规格；
- 物流与发布检查；
- SKU 到上传源图哈希的映射；
- `deliveryHash`；
- 提示词审计（D2，prompt-v6）：`lockLayers` 四层锁（L1/L2 硬锁、L3/L4 软约束）与 `rejectedFields` 字段级回退；硬锁只出现在 negative 与 `controlHints`。

计划签署后不可变。生产只能生成计划内资产 ID，最终资产必须精确覆盖 signed image plan。review failed 的修订采用全量重生成，不修改原计划，也不做部分资产替换。

### 10.2 当前完整目录成员

按用户 2026-12-06 最新口径，新 Agent 交付链**只输出完整文件夹，不输出 ZIP**。目录固定包含：

- 真实资产文件；
- `sources/` 来源图；
- `delivery.json`；
- `sku-matrix.json`；
- `package-contents.json`；
- `contact-sheet.jpg` 预览联系表；
- `evidence/copy.json`：按商品组织的标题、卖点与文案；
- `evidence/review.json`：完整聚合与逐资产审核结果；
- `evidence/source-manifest.json`：taskId、productionAttempt 与来源图哈希；
- `evidence/provider-usage.json`：真实执行路由、Provider 尝试、fallback 与云调用证据。

`package-contents.json` 绑定原包 schema、UTC 时间与完整成员字节；`contentsHash` 同时写入 manifest 与 `artifacts.contentsHash`。同步验证做结构/哈希/元数据检查，异步冷恢复优先逐字节重建并验证联系表，不依赖原始商品图仍存在。

### 10.3 发布就绪与恢复规则

- manifest 构建、完成转换与冷恢复均复验目录成员、文件类型、资产/来源图字节、四类 evidence、preview 与 contents。
- 先以 `mkdir` 原子保留目标路径，再提交暂存目录。
- 同 revision 重试只采纳已有目录的原始身份、时间戳、entries 与 contentsHash，不重新生成第二个包。
- 既有目录只验证采纳，绝不覆盖；非法既有目录保留且不得推进状态。
- 保存写入前抛错：目录保留，状态仍为 `packaging`；相同 revision 重试继续采纳。
- 保存已写入但返回抛错：旧 expectedRevision 重试先冲突；重新 load 后状态已为 `completed`，后续重试幂等返回并复验目录/manifest/contentsHash，不重新生产、审核或打包。
- completed 冷恢复只依赖签名状态、receipt、manifest 与目录字节，不读取原始来源图、方向样张、当前或归档 attempt 资产。
- 清理只使用绑定 canonical parent、dev/ino、nlink、size 与 SHA-256 的 token；令牌创建失败也必须清理 staging 并释放目标目录，未知结果保留现场。

### 10.4 兼容与当前验收状态

- 旧 stored ZIP API 与 `verifyAgentPackagePath` 的 ZIP 兼容能力保留，但不进入新 Agent 交付链；工具结果、宿主描述与新文档不得宣称生成 ZIP。
- v12 正常 publish-ready 完成包迁移到 schema 13 时，contents 必须按原 manifest 的 schemaVersion 验证，不能用当前 schema 重建旧包字节。
- 第一轮独立复审为 NO-GO：4 个 P0、1 个 P1、3 个 P2。后续修复已完成：业务失败清零，核心全量 538/538、宿主全量 142/142；第二轮复审 P0/P1 关闭，最新 config 基线 489/489 零漂移。真实 ComfyUI/DSH E2E 仍未执行。

## 11. GUI 与 HTTP 契约（冻结，未来前端阶段）

用户已取消本轮 GUI 制作。本章仅记录现有代码与历史契约，供未来前端 Agent 接手；本轮后端开发不得修改 GUI、侧栏或前端资源。未来主交互应以 DSH 会话为中心，侧栏只作为点选、标注、样式/滑块等结构化上下文的回传入口。

完整 GUI 地址：`/api/__dsh_xxj_design/gui`。右侧栏工作台地址：`/api/__dsh_xxj_design/gui?surface=sidebar`，由 `client.js` 的同源 iframe 承载；完整 GUI 仅作为宽屏增强。

### 11.1 路由与认证

- 所有路由通过 `connection.fetch.register` 注册为 exact path/method Fetch routes；DSH admission 在调用 route 前完成认证并注入 `Peer`。
- GUI 与静态资源路由可匿名访问；API 与媒体路由只允许 owner Peer 访问，未认证请求由 DSH 统一返回 401。
- 当前 DSH 的 `webServer.register` dispatch 只调用 `handler(req,res)`，不会提供旧 `auth`/`peer` 参数，因此不再依赖已过期的 WebServer auth selector，也不直接调用 Token 浏览器专用的 `browserAuth.isAuthenticated`。
- API 使用 GET/POST 方法白名单与 streaming request body；GUI/资源使用 buffered body；media 仅 GET。
- GUI 响应统一设置 CSP（`default-src 'self'`、`script-src 'self'`、`style-src 'self' 'unsafe-inline'`、`img-src 'self' data: blob:`、`connect-src 'self'`、`object-src 'none'`、`base-uri 'none'`、`form-action 'self'`、`frame-ancestors 'self'`）、`X-Frame-Options: SAMEORIGIN`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: same-origin` 与禁用相机/麦克风/地理位置的 Permissions-Policy；页面、静态资源与错误响应均覆盖。
- GET 白名单：`capabilities.get`、`settings.get`、`workflows.list`、`tasks.list`。
- 非白名单 GET 返回 405。
- 写操作使用 POST JSON：`{ "method": "...", "input": {...} }`。
- 媒体仅允许 GET。

历史运行态核对曾确认旧 GUI 路由返回 200、匿名 API 返回 401，并确认 `connection.fetch.register` exact routes 迁移与右侧栏 slot 加载。该证据早于当前 schema 14 后端，不覆盖当前工具注册、会话工具发现、renderer、Desktop Peer 或 Connection Provider 完整语义。GUI 已取消，这些项目不再阻塞后端；未来前端阶段须重新冻结范围并单独验收。

### 11.2 当前 API 方法

`capabilities.get`、`settings.get`、`settings.validate`、`settings.save`、`settings.reset`、`secrets.set`、`secrets.clear`、`models.list`、`comfy.health`、`workflows.validate`、`workflows.import`、`workflows.list`、`tasks.list`、`tasks.detail`、`tasks.create`。

宿主全局注册 16 个 Agent 业务工具（含 `delete_agent_task`、`update_agent_requirements` 与 `evaluate_agent_publish_readiness`），另有 1 个全局技能加载工具 `load_product_page_designer`；默认的 `productUnderstandingMode === 'native-session'` 模式额外注册 `get_agent_source_images`，因此该模式下业务工具为 17 个。现有 GUI 仍没有生产、方向选择、审核、readiness 或打包写 API。未来前端应优先通过 DSH 会话调用这些工具，侧栏只做辅助；不得仅凭工具工厂存在就宣称 GUI 已具备写操作。

### 11.3 上传限制

| 限制 | 值 |
| --- | --- |
| 最多图片数 | 12 |
| 单图上限 | 8 MiB |
| 总图片字节 | 32 MiB |
| HTTP body | 48 MiB |
| 单边最大像素 | 8192 |
| 最大像素数 | 40,000,000 |

接受 PNG/JPEG/WebP/GIF（GIF87a/GIF89a）。先校验魔数，再由独立图像子进程执行 Sharp metadata 复验；DSH Host 父进程不加载 Sharp。落盘使用安全随机目录、no-replace、身份复验与失败清理。浏览器不能传任意本地路径。

### 11.4 前端异步一致性

- 设置保存使用 expectedRevision。
- 任务选择/详情请求使用代次保护，避免陈旧响应覆盖新状态。
- 能力声明由 `ui-core.js` 表达，但安全门禁必须由服务层/宿主强制执行。
- 未实现能力标 planned/preview，不能只靠隐藏按钮表达。

## 12. 安全与隐私

- 密钥由 DSH credentials 代理保存，不写入设置 JSON、API 响应、日志或插件包。
- GUI 设置只存 secretRef，不存密钥值。
- 上传图片必须经宿主安全目录与核心 intake 复验。
- 媒体先鉴权再路由，并做路径边界检查。
- 包与目录发布使用白名单复验，拒绝符号链接、非法成员与越界路径。
- 清理错误不得吞掉；保留主因并尽可能附 cleanupError。
- 提交状态不确定时先冷读，不盲目 commit/rollback。

## 13. 开发与构建

### 13.1 推荐顺序

在核心目录：

```bash
npm install
npm run typecheck
npm run build
npm test
```

在宿主目录：

```bash
npm install
npm test
```

宿主依赖通过 `file:../dsh-xxj-design` 引用核心；依赖构建产物的测试前先构建核心。

### 13.2 常用命令

```bash
# 核心
npm run typecheck
npm run build
npm test
npm run check
npm run cli -- --help

# 宿主
npm test
node --check host.js
node --check gui-service.js
```

定向测试示例：

```bash
npx tsx --test --test-reporter=spec tests/agent-direction-samples.test.ts
npx tsx --test --test-reporter=spec tests/agent-production-execution.test.ts
node --test --test-reporter=spec tests/mixed-production.test.mjs
node --test --test-reporter=spec tests/gui-service.test.mjs
node --test --test-reporter=spec tests/host-registration.test.mjs
```

## 14. 测试基线与证据分层

### 14.1 当前基线

| 范围 | 结果 |
| --- | --- |
| 3A 核心全量 | 496/475/21/0；21 项均为沙箱 spawn/spawnSync EPERM 或其直接断言 |
| 3A 宿主逐文件全量 | 105/104/1/0；唯一失败为 normalized-source spawn EPERM |
| 3B 核心全量 | 517/496/21/0；21 项均为沙箱 spawn/spawnSync EPERM 或其直接断言 |
| 3B 宿主逐文件全量 | 121/120/1/0；唯一失败为 normalized-source spawn EPERM，ui-core 3/3 单独复跑通过 |
| 3C 新工作区核心聚焦 | 93/93/0/0；包含 applied learning receipt 夹具修复 |
| DSH 后端规范切片核心全量 | 538/538/0/0；含 60 秒压力测试计时修正 |
| DSH 后端规范切片宿主全量 | 128/128/0/0；含真实 DSH Schema 兼容、Host service、取消与生命周期回归 |
| 3C 新工作区宿主聚焦 | 55/55/0/0；P1 修复后 host-registration 20/20 |
| 3C 核心最终全量 | 538/538/0/0；文件锚点子进程夹具修复后通过 |
| 3C 宿主逐文件全量 | 123/123/0/0；元数据补齐后 `npm test` 124/124/0/0；包含恢复后的 normalized-source 1/1 |
| 核心 typecheck/build | 3C 新工作区通过 |
| 宿主 JS 语法与打包 | host.js、gui-service.js 与全部测试文件 `node --check` 通过；`npm pack --dry-run` 包含 icon、docs/DETAIL.md 与两个 locale |
| preset 静态契约 | 3/3/0/0；YAML 由 DSH 0.2.2-rc.5 安装内 parser 解析通过；真实 preset Session 未验 |
| 3C 第一轮独立复审 | NO-GO：P0=4、P1=1、P2=3 |
| 3C 第二轮独立复审 | P0=0；原 P1 已关闭；剩余 production warnings 持久化 P2 与少量 adopt 组合覆盖缺口 |
| 历史 mixed / Peer / 右侧栏审计 | 均为历史范围化结论，不覆盖当前 schema 14 后端；详见 `docs/archive/2026-12-10-superseded/dsh-xxj-design-HANDOFF.md` 与历史 manifest |
| 当前基线（2026-12-11，D3 完成） | 核心 D3 相关回归 87/87（D3 后未重跑全量；上次全量 622/623，唯一失败为已修正的旧 controlHints 断言）、Host 237/237、preset 4/4；核心 typecheck/build 通过；评分器 v4（六维，含 realism），v2/v3 历史证据仍可复验；D7 真实冒烟通过（`.e2e/demo-2026-12-10-d7c`）。D1 策划链、D2 事实锁、D3 模型档案、D4 打磨、D4.5 真实感与 D5 外观账本为代码与离线测试验证；`realism ≥ 70` 暂不作强制门禁，待真实样张校准；外观账本只做提示与证据，不做跨任务硬阻断；真实 ComfyUI `/object_info` 预检未实跑；按用户要求，真实 DSH Desktop + 真实模型验收等项目整体完成后统一执行。D3 变更后尚未重冻文件基线；此前最近一次冻结为 `D:/xxj-design/.handoff-final-backend-fixes-20261208.txt`（历史值）。未重冻前不得宣称零漂移。 |
| 当前基线（2026-12-12，方向候选状态三个缺陷已修） | 核心方向/状态关键回归 184/184（10 个文件，新增 7 项；全量未重跑，上次全量 622/623 的唯一失败为已修正旧断言）、Host 237/237、preset 4/4；核心 typecheck/build 通过。修复内容：提交样张后回写 `generated` 样张记录并兼容旧哈希；AI 规划的方向候选可提交（此前在 3 次真实生成后提交必败）；卡池形态变化之前签名的任务可再次解析（此前 11 份真实 `.e2e` 状态 0/11，修复后 11/11，只读检查，未做签名校验）。真实 DSH Desktop 未跑；文件基线仍未重冻。 |

历史 5 个 Windows 符号链接 skip 已改用 junction fallback 实际执行对应链接拒绝边界；当前核心与宿主全量均为 0 skip，不再把历史 skip 当作当前未覆盖状态。

核心测试 flake 调查未发现 `tests/prompt-loop.test.ts` 的产品缺陷证据；历史 worker 级失败未复现。可复现问题位于测试夹具：`tests/file-agent-task-state-anchor.test.ts` 的子进程超时后未在 `finally` 中终止并等待退出，Windows 清理因此可能 EPERM；`tests/agent-interaction.test.ts` 的 5 秒定时器会在并发负载下杀掉正常子进程，却仍断言 `signal === null`。两处已分别改为统一清理、30 秒明确超时与退出码/信号诊断；anchor 测试中剩余直接 `execFileAsync` 调用也改为显式 10/15/30 秒超时与 1 MiB 输出上限，避免夹具子进程无界等待。定向各 20 次、两套并发全量各 3 轮、prompt-loop 单文件 50 进程并行均通过。剩余直接 `execFileAsync` 有界化后再次执行：anchor 全量 20/20、核心 typecheck/build 通过；两套核心全量并发均为 378/375/0/3，duration 分别为 81295.2191 ms 与 79911.8183 ms；该轮宿主全量 71/69/0/2，duration 9082.1882 ms（随后新增父端恢复回归；历史最终 43 文件隔离审计为 72/70/0/2，duration 8890.8385 ms）；19/19 宿主 JS/MJS 语法检查通过。桌面显示修复后宿主全量 74/72/0/2，duration 9580.9386 ms；认证迁移后宿主全量 74/72/0/2，duration 10079.2457 ms；异步回滚修复后宿主全量 76/74/0/2，duration 9837.9311 ms。该历史轮次的 3 个核心 skip 与 2 个宿主 skip 单独披露，不算通过；当前 junction fallback 修复后核心与宿主全量均为 0 skip。

历史 WebServer auth selector 迁移的 P2 后经当前 DSH 实现复核升级为已确认契约缺陷：`webServer.register` dispatch 不注入 peer，旧 handler 的 `auth`/`peer` 参数不可用。产品已迁移到 `connection.fetch.register` exact Fetch routes，隔离回归通过；该迁移阶段运行中的 DSH 尚未重载，当前工具/slot 加载证据见 11.1，但真实认证 API、Connection Provider 完整错误语义、Desktop Peer 来源、Electron renderer 与客户端右侧栏仍未验收。现有 HTTP/浏览器夹具的合成 Peer 不能替代这些剩余证据。

### 14.2 证据优先级

真实桌面宿主 E2E > 真实桌面宿主 HTTP/路由 > 隔离浏览器 E2E > mock 单测 > 静态检查；隔离浏览器、HTTP 或 mock 结果不能替代真实桌面宿主验收。

以下结论不可互相替代：

- 代码存在；
- 类型检查通过；
- 离线测试通过；
- 真实 Provider 调用成功；
- 人工视觉验收通过；
- 平台发布合规通过。

### 14.3 历史证据边界

历史 N=1 真实 ComfyUI 宿主 E2E 位于：

`D:/dsh工作区/dsh-xxj-design-host/.e2e/2026-12-03T09-10-46-588Z/`

该证据早于完整交付计划层，且运行在模拟 DSH tools/userQuestions 上下文。它不证明：

- 当前 `plan_agent_delivery` 真实 E2E；
- 运行中 Electron 插件加载；
- GUI 会话内工具发现；
- 真实云生成；
- 淘宝采集或发布。

阶段 3.2 场景融合被用户评价为不通过，不得因代码或测试存在而改记为通过。

## 15. 故障恢复要点

### 15.1 方向发布

- 已提交但 staging 清理失败：返回 committed + warning。
- 未提交：聚合作业原始错误、冷读错误与清理错误。
- unknown：保留最终目录与回执，重试时对账。
- abort 在途：立即拒绝调用方，但继续持有发布锁直到 operation settle。

### 15.2 生产发布

- 发布前失败：discard staging。
- 发布后、保存前失败：冷读状态；仅确认未提交时 rollback。
- 保存结果 unknown：不 commit/rollback，保留 pending 回执并报告恢复错误。
- pending 回执以 taskId 隔离，tmp + rename 原子保存；重启时校验版本与路径边界。
- 新任务目录 rollback 先删资产，再删除回执；失败保留回执供重试。旧共享全局目录未提交回滚因无法证明排他所有权而拒绝自动删除，保留资产与回执供人工恢复。

### 15.3 状态恢复

- 签名、锚点、状态哈希必须同时成立。
- 错密钥、回滚、篡改、未知 intent 状态均失败关闭。
- 不自动重试 CAS 冲突。
- 不把内存锚点用于生产持久化。

## 16. 对抗审计机制

### 16.1 权威基线

当前后端权威基线分两层：

- 3A/3B 完成时点：`D:/dsh工作区/.handoff-final-baseline-78.txt`，配套 `.sha256` 为当时 78 文件快照。
- 3C 起点：`D:/dsh工作区/.handoff-delivery-package-baseline.txt`，冻结 13 个现有核心/宿主文件；后续复审修复已改变这些文件，因此该清单只用于追溯 3C 起点，不再代表当前树。
- 更早的 36/40/43/45/50/51/65/73 基线、SKU dist 清单与 3B 起点范围已移入 `D:/dsh工作区/.archive/dsh-xxj-design/handoff/`；阶段 0 临时脚本与历史云输入移入 `.archive/dsh-xxj-design/temp/`。归档不改变历史结论，也不代表当前验收。

manifest 自身 SHA-256 不写入本文，以避免 manifest 包含本文造成自引用；每次审计前读取 manifest 自身 revision/hash，并在审计报告中记录。3C 最终验收后必须重冻完整源码、宿主、dist 与文档清单；在重冻前，任何 3C GO 声明都无效。原 51/65/73/78 文件结论均为历史范围化证据，不覆盖当前 schema 14 directory-only 修复树。

### 16.2 审计流程

1. 明确审计范围、只读/授权回归边界与命令。
2. 核验权威 manifest 自身哈希。
3. 测前逐文件 SHA-256 比对；任何缺失或不匹配即停止。
4. 按白名单串行执行测试，共享资源不得并发构建/测试。
5. 记录命令、退出码、计数、skip 原因、临时产物与副作用。
6. 测后复验全部文件哈希。
7. 输出 P0/P1/P2、GO/NO-GO 与覆盖边界。
8. P0/P1 未清零不得 GO；skip 不算通过；漂移即结论失效。

### 16.3 PowerShell 只读校验示例

```powershell
$root = 'D:\dsh工作区'
$manifest = Join-Path $root '.handoff-final-baseline-78.txt'
$rows = Get-Content -LiteralPath $manifest | ForEach-Object {
  $p = $_ -split '\s+', 2
  [pscustomobject]@{ Path = $p[0]; Expected = $p[1] }
}
$bad = @()
foreach ($row in $rows) {
  $full = Join-Path $root $row.Path
  if (-not (Test-Path -LiteralPath $full -PathType Leaf)) { $bad += $row.Path; continue }
  $actual = (Get-FileHash -LiteralPath $full -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actual -ne $row.Expected) { $bad += $row.Path }
}
[pscustomobject]@{ Total = $rows.Count; Match = $rows.Count - $bad.Count; Bad = $bad } | ConvertTo-Json -Depth 4
```

## 17. 变更纪律

- 不删除旧入口、稳定 ID、历史字节契约；无证据不删，语义不同不合并。
- 修改任何冻结文件后，旧 GO 立即失效；必须重冻、重跑并独立复审。
- 新功能先补契约与失败关闭测试，再补真实运行证据。
- 不在测试中回填期望值来制造通过。
- 不把 abort 当作资源释放点。
- 不把模拟 Provider 结果当作真实云调用。
- 不把 plugin list/profile 登记、静态路由或隔离浏览器当作完整 Electron 验收；历史 GUI 200/API 401 只证明旧路由加载与匿名拒绝，不证明当前 `connection.fetch` 认证迁移、右侧栏 renderer、Desktop Peer 来源或 Connection Provider 完整语义。
- 临时文件必须披露路径与清理状态。

## 18. 推荐下一步

1. 完成真实 DSH 安装、preset Session、14 工具发现、configEditor 与 credential provider 验收。
2. 实现本地预处理流水线：商品提取、蒙版、提示词编写与产物证据绑定。
3. 实现 cloud-only 最终成品图生成；本地预处理与后处理保留，云端失败默认暂停。
4. 将 mixed 重构为本地预处理→云端最终生成→本地后处理/质检，移除静默 Provider fallback 语义。
5. 执行当前版本真实 ComfyUI、云端与 DSH 全链 E2E，记录授权、预算、哈希与人工视觉结论。
6. 补自动去重、身份冲突识别、阻断聚合与答案后重分析/重规划。
7. 实现自适应工作流第一切片：白名单模板适配、`/object_info` 校验、任务/方向绑定与版本回滚。
8. 后端冻结后，再由另一个 Agent 实施前端；现有 GUI 冻结，主交互放 DSH 会话，侧栏只做辅助。
9. 最后再评估 AI 节点图生成、真实采集与平台发布。

## 18.1 DSH 多模式与独立 preset（2026-12-07）

当前运行基线为 DSH `0.2.2-rc.5` / Cordis `4.1.0`。Cordis 是内置模式；标准、PTC、minimal 等 preset 由 `@deepseek-ai/dsh-agent-preset` 声明。

`dsh-xxj-design-host` 保持模式无关，安装后可在兼容模式中提供同一套 15 个业务工具、全局 `product-page-designer` provider 和 `load_product_page_designer`。`dsh-xxj-design-preset` 保留标准模式完整插件清单与配置，并在标准 persona 上追加商品页设计职责，不创建第二套 TaskStore，也不复制业务工具。

- preset 声明：`D:/xxj-design/dsh-xxj-design-preset/cordis.patch.yml`
- skill：`D:/xxj-design/dsh-xxj-design-host/skills/product-page-designer/SKILL.md`（Host canonical 文件，全局注册）
- 静态契约：3/3 通过；patch 由已安装 DSH 的 YAML parser 解析通过。
- 真实边界：尚未通过 `plugin_manager` 安装到活动 profile，尚未新建 Session 验证 persona、skill 目录、14 工具发现或提问链路。旧 Session 不能证明新 preset 已生效。

Host 元数据已补 `icon.svg`、`docs/DETAIL.md`、`meta.detail`、icon export 与 `learningDatabasePath` Config。GUI 仍冻结；iframe 与 handbook 的 React Slot 规范冲突继续作为后续前端技术债。

## 18.2 DSH 官方后端规范与前后端边界（2026-12-07）

用户已明确：先完成并冻结后端，再由另一个 Agent 使用更适合前端的模型开发前端。当前 GUI 冻结，不把前端实现混入本轮后端验收。

权威规范与边界文档：

- `dsh-xxj-design-host/docs/DSH_PLUGIN_STANDARDS.md`：DSH 0.2.2-rc.5 / Cordis 4.1.0 的 bundle、配置、凭据、工具、生命周期、preset/skill 与 UI 规范。
- `dsh-xxj-design-host/docs/FRONTEND_BACKEND_BOUNDARY.md`：前后端职责、Host service 契约、交互与验收边界。

### Host service

Host 插件注册 `ctx.xxjDesign`，提供 `listTools`、`getTool`、`execute`、`getTask` 与 `getConfig`。服务与工具共享 TaskStore、Provider、学习和门禁；`getTool` 只返回只读元数据，`getConfig` 不返回 storageKey 并脱敏 URL 凭据。`execute` 是 Host 内部复用入口，不替代 DSH 的 admission、guard、并发调度或输出校验；模型调用仍走注册工具。

### 工具 Schema 与取消

DSH 0.2.2-rc.5 不支持 `pattern`、`minimum`、`minItems` 等关键字，14 个工具已移除这些声明并通过真实运行时 Schema 校验；对应约束仍由 Zod 和业务执行层强制。工具默认串行，执行前拒绝取消；生产在发布与保存前检查 signal；方向采样仅未启动时立即取消，已启动操作 drain 并在提交前检查 signal；已提交操作返回真实结果，不因迟到信号改报取消。

### 工具错误与有界输出（2026-12-07）

`errors.js` 通过 `finalizeContent` 将模型可见失败投影为 `{ok:false,error:{code,message,retryable}}`，优先使用 DSH 的 `result.error.info.code` 与 `result.error.message`。错误码限制为安全大写格式；消息脱敏 URL 凭据、认证头、键值秘密和文件路径，最多 1,000 字符。成功结果渲染最多 65,536 字符，超限明确标记 `truncated`。Host `service.execute` 保留原始错误，不替代 DSH pipeline 的参数、输出、admission 或取消规范化。

错误契约 7/7、错误+宿主契约 31/31、宿主全量 133/133 通过；独立复核 SCOPED GO，两个 P1 关闭。残留 P2 为 service.execute 的 pipeline 等价边界。

### 配置与凭据规范（2026-12-07）

插件设置使用 `SettingsConfig`、`settingsRevision`、`settingsInitialized` 三个 volatile 字段。真实 DSH 中通过 `configEditor.edit()` 原子写回；旧 `gui-settings.json` 只在首次读取时作为迁移源，读取前复验真实目录链。`settingsInitialized` 区分默认值与显式配置，避免 revision=0 时覆盖用户刚保存的设置。

公开 Config 不再包含 `storageKey`；内部注入、环境变量和 state 密钥文件回退保留，既有任务可继续解密。云密钥使用 `credentialKey('dsh-xxj-design-host','cloud-api-key')`，通过 `modifyRecord` 串行写入、`readRecord` 按操作读取、`describeRecord` 提供无秘密状态。旧密钥迁移采用 `current => current ?? newRecord`，不覆盖已有或并发更新的新记录。无 `configEditor` 时继续使用旧文件与旧引用兼容；跨存储失败保留现场并返回 `STATE_UNKNOWN`，不冒险补偿覆盖。

配置/凭据测试 7/7、聚焦 58/58、宿主全量 142/142、核心全量 538/538 通过；独立复核确认 P0 关闭。残留 P1 为迁移后配置未落盘时的安全重复迁移，以及真实 local provider 跨进程并发用例。

### 后续规范整改

- timeout-policy 与长同步段取消验证；
- 真实 DSH 安装、新 Session、preset/skill 与 ComfyUI E2E。

## 19. 自适应工作流现状与实现路线

### 19.1 当前事实

自适应工作流是正式保留的产品目标，不因本次纠偏删除或降级为可选项；但它尚未真正实现。当前只有设置项、能力声明与 planned 占位；`workflowMode=adaptive` 可以保存，但运行时仍回退到固定 `product-fidelity-v1`，`client/ui-core.js` 明确提示 fixed workflow remains active。已有 `workflowId`、`workflowHash`、JSON Schema 校验、导入草稿与路径启用，只能证明工作流记录与固定执行证据，不能证明节点图适配或模型兼容。

### 19.2 缺失能力

- 根据商品类目、方向、资产角色、尺寸与比例选择或生成工作流的决策器；
- 白名单模板参数适配，以及 AI 节点图生成的隔离执行；
- ComfyUI `/object_info` 节点、模型、输入与版本兼容校验；
- 工作流版本、审批、任务/方向绑定与回滚；
- 方向采样与生产对自适应工作流的接入；
- GUI 配置、真实 ComfyUI 与真实云验收。

### 19.3 推荐实现顺序

1. 白名单模板自适应：只允许登记过的模板与参数映射，固定工作流继续作为默认回退。
2. 能力校验：读取 `/object_info`，验证节点类型、模型、输入名、必填项与版本兼容；不兼容时失败关闭。
3. 任务/方向绑定：把选定工作流版本与哈希写入方向或生产证据，禁止运行中静默换图。
4. 版本化审批与回滚：保留旧版本与审批记录，支持按任务恢复已知可用工作流。
5. 最后评估 AI 节点图生成：必须先做白名单节点与参数约束，不得执行任意节点图。

## 20. 插件功能完善切片总结（2026-12-05）

本轮插件功能切片已完成以下高影响修复：taskId 生产目录隔离；legacy 共享目录未提交回滚失败关闭；方向采样默认 10 秒 healthcheck、ProviderContext 透传与超时主动 abort；异步工具注册与逆序异步 disposer；package 保存前/后抛错恢复与 completed 幂等；默认交付计划门禁；local/mixed 条件化描述；schemastery peer dependency 与可移植相对依赖；Windows junction fallback 消除历史 symlink skip。

最终证据为核心 381/381/0/0、宿主 79/79/0/0、定向 32/32、21/21 宿主 JS/MJS 语法、pack 19 成员且含两个 locale 且不含 tests/.keep，以及 51 文件基线上代码/证据/文档三项 SCOPED GO。该切片不包含 GUI 写操作、真实完整 ComfyUI E2E、真实 mixed 云、阶段 3.2 视觉修复或完整真实桌面验收。

## 21. 产品计划对照与纠偏（2026-12-05）

对照基准：`D:/dsh工作区/taobao-comfy-plan-20261201.md`（v5.0，2026-12-02）。当前插件没有根本定位漂移：仍是本地优先、仅在 DSH 桌面版实现与验收的商品页设计师 Agent；现有 1～N 图 intake、商品分析、三方向样张与自动选优、一次性提问、冻结交付计划、local/mixed 与工程化恢复机制正向对齐。偏差主要在可验收交付与闭环，而不是推倒重做。

| 优先级 | 纠偏项 | 当前事实 | 目标契约 |
| --- | --- | --- | --- |
| P0 | 发布就绪门禁 | 已代码/离线实现 draft/publish-ready/legacy-unverified、逐资产审核与包前强制门禁；真实链路未验 | 保持只有 `publishChecklist=passed`、preflight passed 且完整逐资产审查通过才可打包或标记发布就绪 |
| P0 | 审稿修订回路 | 已代码/离线实现：review-failed 通过 production-restarted 归档失败证据并进入新 attempt 全量重生成；needs-human/generic failed 继续失败关闭 | 保持失败证据、目录、学习事件与 attempt 身份可追溯；真实链路未验 |
| P0 | 完整交付包 | directory-only 代码/离线已完成：资产、来源、delivery/SKU、联系表与四类 evidence；核心 538/538、宿主 142/142，复审 P0/P1 关闭，最新基线零漂移 | 只输出完整文件夹，不输出 ZIP；完成真实 ComfyUI/DSH E2E 与人工视觉验收 |
| P0 | 当前版本真实 E2E | 完整脚本已存在但未执行；历史 E2E 早于完整交付计划层 | 跑通当前版本真实 ComfyUI 与真实桌面宿主完整链 |
| P0 | Agent 自我学习闭环 | 代码/离线已实现；新 Agent 工具/宿主已接 Outbox、applied 回执、weak/strong 分流、类目/商品隔离与恢复，真实宿主未验 | 每次任务完成后自动归纳总结并原子/幂等写入，后续分析、策略、提示词与审稿反哺；失败不得静默跳过，不得覆盖事实证据 |
| P0 | SKU 核心能力 | 候选/确认、稳定 ID、规格矩阵、来源映射、冲突检测、学习回流与默认复用源图已代码/离线实现；3A 已接入发布就绪门禁 | 真实 ComfyUI/DSH 桌面/平台发布验收 |
| P1 | 分组与阻断 | 分组依赖宿主 Agent 显式语义分组；答案提交不自动重分析 | 补自动去重、身份冲突识别、阻断聚合与答案后重分析/重规划 |
| 保留 | 自适应工作流 | planned，运行时仍回退固定工作流 | 保留为正式目标；白名单模板适配、`/object_info` 能力校验、任务/方向绑定、版本审批与回滚，最后才评估 AI 节点图 |

执行顺序：学习闭环、SKU P0、发布就绪门禁（3A）与审稿失败修订（3B）均已完成代码/离线实现、独立复审与基线冻结。3C 已按用户最新口径改为 directory-only，当前处于复审修复收口。下一步先修复剩余业务失败、重跑全量、完成第二轮复审并重冻基线，再推进当前版本真实 ComfyUI/DSH 会话 E2E，最后补 P1 分组与阻断闭环；自我学习与 SKU 不得后置为可选 P1。自适应工作流继续保留在正式路线中，但不得用 fixed 回退冒充自适应成功。GUI 制作已取消，现有代码冻结；真实采集、云与平台发布继续后置。

## 22. Agent 自我学习闭环（核心必备）

自我学习不是可选优化，而是 `dsh-xxj-design` 的核心产品能力。最终必须实现原计划的“每次工作完成后学习、归纳总结并反哺以后工作”闭环。

### 22.1 触发与写入

- 每次任务到达 `completed` 前，必须原子或通过可恢复 outbox 幂等写入学习事件；写入失败不得静默跳过，必须重试或显式标记未完成学习。
- 重复完成、重放或冷恢复不得产生重复事件；学习记录使用稳定 ID 与版本号，保留审计历史。

### 22.2 学习内容

- 商品事实：类目、商品身份、源图哈希与已确认属性。
- 过程经验：方向候选、评分、自动选择、用户回答、审稿结果、修订原因、交付检查与 Provider/工作流/用量。
- 偏好与教训：用户明确偏好、负反馈、失败模式与可复用改进；必须区分事实、偏好、经验假设和负面教训。

### 22.3 归纳与反哺

- 学习结果必须带证据、置信度、适用范围与版本；不得覆盖商品事实，用户明确纠正优先于推断。
- 后续任务在分析、策略、提示词与审稿中读取相关学习，并说明实际采用了哪些经验。
- 正负反馈调整权重；方向选择或风格接受同一事件只计权一次；跨类目经验不得无条件套用。

### 22.4 存储与安全

- 使用本地 SQLite 与现有 `src/learning/` 迁移/幂等基础设施，保持版本化、可审计、可备份。
- 不得写入密钥、凭据或原始图片；不得把失败结果当作商品事实。

### 22.5 验收

- 完成任务自动产生学习记录；下一任务可追溯地应用学习；重复完成不重复写入；学习写失败不静默成功；类目与商品证据不串用。

### 22.8 当前实现与验收边界（2026-12-05）

代码与宿主工厂已实现学习闭环最小纵切：学习库迁移 v7 新增 `agent_learning_outbox` 与 `direction-selected`；方向样张、生产、审稿和包事件由已提交状态派生稳定 ID，apply 在同一 SQLite 事务内完成投影并标记 applied。方向样张事件只保留不可变 sample evidence，方向选择拆为独立事件；`automatic-five-dimension-score` 固定为 weak，`explicit-user-override` 固定为 strong，仅 strong 更新用户偏好并进入后续规划上下文。

状态 schema 9 的 completed 状态必须携带 `applied` learningReceipt，包含 eventIds、evidenceHash、projectionVersion=1、receiptHash 与 appliedAt。evidenceHash 绑定每条 Outbox 记录的 ID、taskId、eventType、sourceRevision、sourceStateHash、payloadHash、status 与 appliedAt；receiptHash 由宿主 storageKey 对 eventIds、evidenceHash、appliedAt 与 projectionVersion 计算。状态机、恢复与展示读取会重算 canonical payloadHash、evidenceHash 与 receiptHash，缺失、篡改或未 applied 即失败关闭。学习上下文读取同样重算 payloadHash，避免原始 JSON 被替换后污染后续规划。v8 completed 显式迁移为 `legacy-unverified`，不伪造历史学习事件。

GUI 使用的 `taskStore` 与 Agent 工具共享同一 learningStore，因此 list/detail/peek 也执行 completed 证据校验。方向样张的 latest 冷读、revision/hash 校验、reconcile、rename、transition 与 save 位于同一 task lease；包事件对账、包/方向失败回滚以及宿主 production receipt 回滚均在租约内冷读最新证据后决策，已提交或 completed 时保留，未知结果失败关闭。包目录、方向输出、宿主 state/output/storage-key、pending-publications 与 GUI settings 路径在写入、读取或删除前复验 canonical 父链、containment、链接与文件/目录身份，并使用 cleanup token 或 dev/ino 绑定防止真实目录替换。

第四轮独立只读复审对当前冻结树给出学习闭环切片 SCOPED GO（P0=0、P1=0、P2=6），覆盖核心学习存储/投影/回执、Agent 方向与生产工具、宿主 GUI taskStore 与发布路径安全；不得宣称 core/host 全量绿或全仓 GO。P2/未验边界为：① SQLite `DatabaseSync` 缺少 O_NOFOLLOW 式打开身份，仅有前后文件身份检查；② direction receipt 读取仍为 lstat + readFile，无打开身份/硬链接拒绝；③ `packageArchive` 读取在 lstat 后无打开身份；④ 宿主自定义 `learningDatabasePath` 仅 resolve，无独立完整父链验证；⑤ 旧 `getStylePlanningContext` 直连调用方绕过 strong/applied source 校验，超出本轮 Agent 工具路径；⑥ completed receipt/evidenceHash 绑定当前派生事件集合，不覆盖额外历史 Outbox 行，其不可变历史语义需在契约中明确；另披露 `packageDirectory.ts` 最终 check→delete 之间不可消除的 TOCTOU。上述项均不得表述为已完全关闭。

当前证据覆盖稳定事件、幂等冲突、产品/类目隔离、weak/strong 分流、completed 回执与 evidenceHash 完整性、包事件对账、崩溃窗口恢复、legacy v8 迁移、并发回滚、宿主设置/任务读取 guard，以及 Windows junction/运行时替换防护。最终核心全量为 437/416/21/0（21 项均为沙箱 spawn/spawnSync EPERM 或其直接断言），宿主全量为 103/91/12/0（12 项为 GUI 单进程跨文件 DOM 污染与 normalized-source spawn EPERM）；方向、包/E2E、状态与宿主定向回归分别为 22/22、25/25、34/34 与 64/64。该结论仅为代码/离线 SCOPED 证据，不等同于真实 ComfyUI、DSH Electron、认证、Desktop Peer 或完整桌面 E2E；这些真实环境验收仍未完成。

## 23. SKU 能力强化（核心必备）

### 23.1 当前实现

SKU 核心链路已在代码与离线契约层实现，但真实 ComfyUI、DSH 桌面与发布平台验收仍未完成。

- Agent 状态 schema 10 新增 `sku-confirmation` 阶段、`skuPlans` 与 `skuLegacyUnverified`。`analysis-completed` 后必须先提出并确认 SKU，才能进入方向采样；v9 状态通过显式迁移升级为 v10，历史非终态任务保留原阶段并标记 `skuLegacyUnverified`，不伪造确认。
- `propose_agent_skus` 按组内源图生成 low/pending 候选，候选键由商品 ID、源图 ID 与源图哈希确定；候选不写商品事实、不自动生成 SKU 记录。学习上下文只提供 `suggestedCategoryId`、`suggestedSpecKeys`、来源事件与证据引用，完全 inert。
- `confirm_agent_skus` 要求显式 confirm/reject 决策、正确 revision 与 `confirmationRevision`，生成稳定 SKU ID、规格矩阵与恰好一次源图哈希映射。相同 `confirmationRevision` 的完全一致重放幂等返回，冲突重放失败关闭。
- 冲突检测覆盖重复 SKU ID、重复规格组合、同源图多 SKU、未知/跨商品候选、源图哈希不符、非法类目、必填属性缺失与 `allowedValues` 越界。全部候选处理且至少一个有效 record 后，计划才进入 `confirmed`。
- `plan_agent_delivery` 只消费已确认 SKU 快照；存在 confirmed plan 时拒绝调用方绕过确认的手填 SKU/分类。交付分类由规格与属性按同一 `buildSkuClassifications` 口径合并，包内新增确定性 `sku-matrix.json`。新交付链只构建/复验完整目录；旧 ZIP helper 仅作兼容，不进入 `package_agent_assets`。
- 学习 schema v8 新增 `sku-confirmed` 与 `sku-corrected` 事件，只从 confirmed 计划派生，按类目/商品读取 applied 来源并复算 payloadHash；SKU 事件不产生方向偏好，也不得覆盖新商品事实。
- 宿主注册 15 个严格 Agent 工具，覆盖 requirements/grouping/understanding → propose SKU → confirm SKU → sample directions → delivery → production/review → evaluate publish readiness → package。GUI 与工具共享带 learning guard 的 TaskStore。

### 23.2 目标契约

- SKU 分类先于属性填写；默认不得为 SKU 生成新图，应整理名称/规格并复用用户上传照片。
- 自动识别候选 SKU、抽取属性并标注证据与置信度；不确定值必须进入显式确认，不得自主编造。
- 每个 SKU 必须有稳定 ID、规格矩阵与恰好一次源图哈希映射；检测重复、缺失、非法类目、必填属性缺失、源图不属于同组及身份冲突。
- 交付包必须包含 SKU 矩阵、分类结果与来源映射；发布前检查对 `needs-human`/`failed` 阻断发布就绪。当前生产前不要求 checklist 全部 passed，但 review 后、打包前必须通过发布就绪门禁；只有 checklist、preflight 与完整逐资产审核全部 passed 才可打包或完成。
- 已确认的 SKU 纠正与分类模式必须进入学习回流，供后续同类目任务复用，但不得把历史推断覆盖为新商品事实。

### 23.3 验收与边界

- 已覆盖 SKU 纯契约、pending/confirmed 状态、显式确认/拒绝、稳定 ID、规格矩阵、重复/身份/来源冲突、类目/必填/允许值校验、legacy v9 非终态原地确认、confirm 幂等重放、交付分类合并、`sku-matrix.json`、学习事件与应用上下文，以及宿主 14 工具闭环。
- 独立只读复审对源码给出安全核心 SCOPED GO（P0=0、P1=0）；完整 SKU P0 产品验收仍为 NO-GO，直到同版本核心/宿主全量、真实 ComfyUI、DSH 桌面与发布就绪链路完成。
- 保留 P2：propose 精确重放可能先报 revision 过期；legacy `awaiting-user` 的下一步提示可能过早；纯 delivery API 在无 plan 时仍接受 inline SKU，宿主 delivery schema 仍暴露兼容字段；旧 conflict 可能长期携带，`required=false` 时非空类目成员校验存在潜在缺口；学习上下文仅 advisory，尚未形成实际推荐；真实 Comfy E2E 与 GUI 仍未覆盖完整 SKU 交互。
- 不得把 Schema、定向测试或宿主 mock 闭环当作真实采集、真实生成、平台发布或桌面验收。

## 24. 发布就绪门禁（3A，代码/离线已实现）

### 24.1 当前实现

- Agent 状态升级为 schema 11，新增 `publishReadiness` 与 `readiness-evaluated` 事件。review 通过后进入 packaging，但此时尚无就绪回执；必须显式调用 `evaluate_agent_publish_readiness` 才能打包或完成。
- 就绪回执状态为 `draft` / `publish-ready` / `legacy-unverified`，绑定 checklist、preflight、类目、逐资产审核、blockers、evidenceHash 与 reportHash。构建与恢复均重算证据；缺失、篡改、陈旧输入或未知资产报告失败关闭。
- 只有 checklist、preflight 与 review 全部 passed，且每个计划资产都有 passed 报告时才可 `publish-ready`。聚合 review 为 needs-human/failed 时必须提供完整逐资产报告；缺失、重复或未知 assetId 均拒绝，不能用聚合状态替代资产证据。
- `package_agent_assets` 与 `package-created` 在创建目录或提交状态前强制 `assertPublishReadyForPackaging`，draft 与 legacy-unverified 均不可打包。completed 状态必须携带 publish-ready 回执。
- 宿主 reviewer 聚合全部资产报告，优先级 failed > needs-human > passed；工具注册数由 13 增至 14。GUI 与工具共享同一 TaskStore/learning guard。
- 3A 当时将 v10 packaging/completed 显式迁移为 schema 11 的 `legacy-unverified`，v6–v9 迁移输出 schema 11 时同样补 legacy 标记，不伪造历史发布就绪。后续 3B/3C 已继续升级到 schema 12/13；同 revision 意图恢复覆盖历史 schema，避免 anchor 已推进而 intent 未清理时永久失败。

### 24.2 验收与边界

- 定向回归：readiness 契约 16/16、状态迁移 16/16、SKU 状态 9/9、E2E 10/10、interaction 43/46（3 项沙箱 spawn EPERM）、学习集成 12/12、包路径 22/22、宿主聚焦 38/38。
- 核心单进程全量 496/475/21/0，21 项均为沙箱 spawn/spawnSync EPERM 或其直接断言；宿主逐文件全量 105/104/1/0，唯一失败为 normalized-source spawn EPERM，GUI 各文件均通过（gui-service 首次临时目录 ENOTEMPTY 清理失败后单文件 27/27 复跑通过）。类型检查与构建通过。
- 独立只读复审对代码切片给出 SCOPED GO（P0=0、P1=0、P2=1）。剩余 P2 为 draft readiness 的恢复出口/提示不足：当前下一动作仍提示 `resolve-publish-blockers`，但冻结 delivery/checklist 在 3A 中不可变。3B 只闭环 review failed 的多 attempt 修订，并未消除 draft readiness 的恢复出口问题；该 P2 仍须单独设计明确回路。
- 本切片只覆盖发布就绪门禁；review failed 修订与 directory-only 完整包由 3B/3C 单独验收。真实 ComfyUI、DSH 会话与平台发布未完成，不得把代码/离线 SCOPED GO 外推为完整产品 GO。

## 25. 审稿失败的多 attempt 全量修订（3B，代码/离线已实现）

### 25.1 状态机与失败证据归档

- Agent 状态升级为 schema 12，新增 `productionAttempt` 与不可变 `attempts`。首次生产从 direction-selection 进入 production 时 attempt=1；`production-restarted` 仅允许 `phase=failed && failure.code=review-failed && review.status=failed && productionRun存在 && assets非空` 的 failed→production。needs-human、generic failed、completed 及缺证据状态继续失败关闭。
- 重启先把当前 productionRun、assets、review、failure、delivery、sourceRevision/sourceStateHash、archivedAt/archivedBy 与 evidenceHash 归档为 attempts 的最后一项，再递增 attempt、清空当前运行/资产/review/readiness/failure，并通过 `bindAgentDeliveryAssets(..., [], 'not-started')` 重置资产检查。交付计划保持不可变，修订采用全量重生成，不覆盖旧目录。
- attempts 必须连续为 1..productionAttempt-1，归档 revision 必须早于当前状态，evidenceHash 与资产 SHA-256/尺寸在重启和冷恢复时复验。恢复时先验当前资产，再逐个验证归档 attempt 资产；删除或篡改归档资产均拒绝加载。
- 本轮不新增生产工具；复用 `start_agent_production`、`complete_agent_production` 与 `review_agent_assets`，但 productionRun 增加 attempt 绑定，producer context 必须显式提供有效 attempt，且 production-completed 必须匹配顶层 productionAttempt。

### 25.2 宿主 attempt 隔离与回执安全

- attempt=1 兼容既有 `production/<taskId>/assets` 与 legacy shared 目录；attempt>=2 必须使用 `production/<taskId>/attempts/<n>/assets`。producer 幂等键为 `agent-production:<taskId>:<attempt>:<spec.id>`，不同 attempt 或不同 spec 不共享写入身份。
- pending publication receipt 增加 `productionAttempt`，严格校验目录形状、任务身份与当前 productionRun attempt。pending 存在时拒绝 start/restart；publishAssets 遇到不同 attempt 的 pending 只报错、不 rollback、不删除。
- 回滚预检与实际删除共享租约，租约内再次核对 revision、phase 与 attempt；receipt 属于较早或较晚 attempt、状态 revision/phase 变化、ownership 变化时均保留 receipt 与资产。旧 attempt 目录永不自动清理，包清单只绑定当前 attempt。

### 25.3 学习、就绪与迁移

- 学习投影不新增 `production-restarted` 事件类型、不提升 projectionVersion；派生归档失败 attempt 与当前 attempt 的生产/审稿事件。attempt 1 保持旧事件 ID/hash/payload 字节兼容，attempt>=2 身份纳入 attempt，历史事件使用归档 sourceRevision/sourceStateHash/archivedAt，最终回执同时包含 failed 与 passed 证据。
- readiness 回执增加 `productionAttempt` 与 `assetHashes` 并纳入 evidenceHash；attempt 1 旧回执可兼容缺省，attempt>=2 必须显式绑定当前 attempt 与资产哈希。重启删除旧 readiness，重审通过后必须重新评估，旧 attempt 回执不得沿用。
- v11→v12 显式迁移保留 revision、transitions、previousStateHash、learningReceipt、package 与 readiness；已有 productionRun 初始化为 attempt=1、attempts=[]，旧 failed 首次重启时再归档 attempt 1。显式迁移拒绝旧数据已携带 v12 新字段。
- FileAgentTaskStateAnchor/MemoryAnchor 新增受控同 revision schema 迁移：migrationBase 必须与当前锚点完全匹配、目标为当前 schema、revision 不变且 schema 向前；普通 advance 仍拒绝同 revision 内容替换。真实 FileAnchor 显式迁移与 anchor 已推进后的崩溃恢复均有回归。

### 25.4 验收与边界

- 定向回归：状态迁移 22/22、readiness 19/19、生产执行 4/4、学习历史 1/1、宿主 review-revision E2E 2/2；核心 interaction 47/50（3 项沙箱 spawn EPERM）、E2E 10/10、包路径 22/22、file-anchor 13/14（1 项沙箱 spawn EPERM）。
- 核心单进程全量 517/496/21/0，21 项均为沙箱 spawn/spawnSync EPERM 或其直接断言；宿主逐文件全量 121/120/1/0，唯一失败为 normalized-source spawn EPERM，UI core 3/3 单独复跑通过。类型检查、构建与语法检查通过。
- 独立核心与宿主复审均为范围化 GO（P0=0、P1=0）。原真实 FileAnchor 同 revision 迁移 P0 与冷恢复不验归档资产 P1 已关闭；剩余仅为测试加固 P2（直接迁移负例、FileAnchor pre-advance crash、归档删除、固定 legacy ID 等）。
- 本切片不包含部分资产重生成、needs-human 自动裁决、producer 失败原因、成本预算、旧资产自动清理、真实 ComfyUI、DSH 会话或平台发布验收。完整目录交付由 3C 单独收口。

## 26. 后端优先、前后端分离与会话优先交互

### 26.1 当前开发边界

2026-12-06 用户明确：取消 GUI 制作，先把后端完全制作完成，再进行前端；前端与后端将分开制作，前端由另一个 Agent 完成，后端也交给其他 Agent。因此：

- 本轮只允许修改核心后端、宿主工具/状态/Provider/交付逻辑、后端测试与文档。
- `dsh-xxj-design-host/client/`、`client.js`、`gui.html`、GUI 样式与 GUI 写 API 冻结，不得继续修改。
- 后端验收不依赖 GUI；真实 DSH 验收要求会话能发现并调用 15 个 Agent 业务工具，状态、学习、审核与目录交付闭环正确。
- 执行计划以 `IMPLEMENTATION_PLAN.md` 为准，交接与基线以 `NEXT_SESSION_HANDOFF.md` 为准；历史交接与旧说明已归档到 `docs/archive/2026-12-10-superseded/`。
- 未来前端 Agent 必须复用后端工具与 TaskStore，不得另建状态源或绕过签名、revision、readiness、review 与 package 门禁。

### 26.2 会话优先交互契约

已学习本机 huashu-design 3.5.0 与 dsh-design-studio 2.3.0 的交互模型。两者主要交互都不是传统 GUI，而是 DSH 会话：

1. 通过 preset/persona/skill 设定角色、工作流程与输出规范；
2. 会话一次只问最多 2～3 个关键问题，避免长表单调；
3. 方向阶段给出真实预览与推荐理由，等待用户明确选择后再继续；
4. 审核阶段在会话中展示问题、原因与修订建议，用户确认后进入新 attempt；
5. 侧栏只用于点选、标注、样式/滑块等结构化上下文回传，不承担完整业务流程；
6. 模型在每次修改前重读当前文件/状态，完成后执行检查、看稿与还原度对比；
7. 交付说明极简，只给路径、内容摘要、未决项与下一步。

独立 `dsh-xxj-design-preset` 已创建并历史安装，真实 Session 已验证 preset/persona/skill 与工具发现。当前已改为标准模式增强版，canonical skill 由 Host 全局提供；全模式桌面复验尚未执行。三方向选择、侧栏标注回传、会话内审核修订仍未实现；不得把静态 bundle 当成真实宿主验收。

### 26.3 后端完成定义

后端只有同时满足以下条件才算完成：

- 3C 当前业务失败清零，核心全量与宿主逐文件全量无业务失败；沙箱 spawn EPERM 单独披露，不算通过也不算产品缺陷。
- 3C 第二轮独立复审 P0=0、P1=0；剩余 P2 有明确边界与后续计划。
- 重冻完整源码、宿主、dist 与文档基线，测前/测后零漂移。
- 当前版本真实 ComfyUI E2E 覆盖 intake → SKU → 方向 → delivery → production → review → readiness → 完整目录 → learning receipt。
- DSH 会话能发现并调用全部 15 个 Agent 业务工具；工具输入输出、错误、恢复与幂等语义符合契约。
- 不把 mock、历史 E2E、静态 SCOPED GO、GUI 200/401 或旧版本证据写成当前完成。

### 26.4 后续 Agent 接手顺序

1. 先读根 `IMPLEMENTATION_PLAN.md`、`NEXT_SESSION_HANDOFF.md` 与 `WORK_PLAN.md`，确认工作树、当前 schema 14、未提交修改与下一步。
2. 跑 `dsh-xxj-design` 的 typecheck/build 与 `dsh-xxj-design-host` 全量回归确认基线；`agent-production-execution.test.ts` 的 learning receipt 时序问题已修复并通过。
3. 按 `IMPLEMENTATION_PLAN.md` §9 推进；每批次只做定向测试加一条真实冒烟，不重复全量。
4. 进入验收阶段时做独立复审、全量回归与基线重冻，并同步 `IMPLEMENTATION_PLAN.md`、`NEXT_SESSION_HANDOFF.md` 与本文。
5. 真实 ComfyUI 与 DSH 会话 E2E：2026-12-09 已完成最小 Demo；2026-12-10 的 D7 冒烟因 ComfyUI 挂起阻塞，待重启后重跑。真实 mixed 云必须另行授权。
6. 后端冻结后，前端 Agent 按会话优先模型单独实施，不复用本轮未完成的 GUI 作为验收基线。
