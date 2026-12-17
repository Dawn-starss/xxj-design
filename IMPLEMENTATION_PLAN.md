# 商品页设计插件完整实施计划

更新：2026-12-09（按用户确认的产品定位与 DSH 插件形态调优，不另起炉灶）

## 1. 目标

在现有本地优先、Provider 中立、证据可追溯的后端基础上，建设完整的商品页生产系统：

```text
商品图 + 用户需求
→ 商品理解与事实提取
→ SKU 确认
→ 详情模块与资产矩阵规划
→ 动态视觉方向与结构化提示词
→ 本地预处理
→ 分模块生成
→ 模块审稿
→ 长图/套图合成
→ 发布就绪与完整目录交付
```

核心原则：

- **AI 优先，规则兜底（AI-first）。** 需求补全、模块大纲、方向、文案、提示词默认由 AI 产出；本地规则只在 AI 不可用、超时或校验失败时接替，且只回退被拒部分。禁止「先算规则模板再让 AI 覆盖」的实现。
- **用户显式输入的要求是第一位的。** 用户指定的风格、平台、比例、卖点、文案口径、素材数量等，是硬约束而非建议；AI 只能在用户未指定的范围内自主决策。冲突时必须显式询问或记录冲突，不得静默改写、降级或忽略。用户输入与 `source:"user"` 事实仍必须走答案提交链，保证可追溯。
- **本项目是 DSH 插件，全部交互发生在 DSH 会话内。** 用户提问、需求澄清、AI 帮写、计划确认都优先使用 DSH 原生能力（`ask_agent_user_once` / `submit_agent_user_answers` / 会话内模型），不另建等价模块。
- **后端契约优先于界面形态。** 本阶段只定义可校验的后端对象与门禁，不为界面交互（按钮文案、弹窗、上传控件、进度展示）预留实现；前端在阶段 9 之后单独设计。
- AI 负责理解、策划、方向、文案和提示词；固定代码负责契约、权限、执行、校验、签名和追溯。
- 先生成可审查的模块资产，再确定性合成长图；不让扩散模型直接生成大段中文和超长图。
- 商品事实只来自上传图、用户明确数据和可核验参考；低置信度进入不确定项。
- 不弱化 revision、哈希、签名、审稿、readiness 和打包门禁。
- 不开始前端，不提交未授权云调用，不自动启动或安装 ComfyUI/模型/节点。
- 每个纵向切片只做定向测试、类型/构建和一条真实冒烟；阶段 8 集中全量回归与独立复审。
- 借鉴外部产品只取**后端契约层面的结构性缺口**，不复制其界面、交互与技能数量。

## 2. 当前基线

已完成：

- 阶段 0～2：文档、DSH 宿主、商品理解、阻断问答、两阶段重分析、SKU 确认。
- 最小完整 Demo：本机 ComfyUI 真实三方向样张、自动选向、生产、审稿、发布就绪、`complete-v1` 目录交付。
- 全模式技能：Host 全局注册 `product-page-designer`；standard/PTC/Cordis 用原生 `skill`，minimal 用 `load_product_page_designer`。
- 工程底座：schema 14 签名状态机、revision CAS、Provider 路由、Sharp 图像子进程、发布回执、失败回滚、包哈希与 artifacts 校验。
- **商品信息收集已由 DSH 原生提问链承担**：`ask_agent_user_once` 聚合阻断问题 → 用户在 DSH 问题卡作答 → `submit_agent_user_answers` 逐条校验提交 → 显式两阶段重分析。答案与 `source:"user"` 事实强绑定，无需另建采集模块。
- 当前回归（2026-12-12，方向候选状态三个缺陷已修）：核心 typecheck/build 通过；核心方向/状态关键回归 **184/184**（10 个文件；全量未重跑，上次全量 622/623，唯一失败为已修正旧断言）；Host 全量 **237/237**；preset 4/4；无产品代码失败。

尚未完成：

- D1 策划链（方向/文案/模块）与 D2 事实锁分层的 DSH Desktop 真实模型实跑验证；按用户要求，等项目整体完成后统一执行。
- AI 直出完整 `PromptContract`（当前为 AI 描述字段 patch + 本地硬锁，硬约束不外推）。
- 受控自适应 ComfyUI 工作流（当前 `workflowMode=adaptive` 只是配置项）。
- 正式本地预处理流水线。
- cloud-only、互补型 mixed。
- 最终全链 E2E、独立复审与后端冻结。
- 前端与 ZCode 适配。

> D2 未包含的输出侧检测、负向分档权重，D1 的需求/风格独立 adapter 与完整 PromptContract 直出，以及 D1/D2 真实桌面验收，统一登记在 `NEXT_SESSION_HANDOFF.md` §8.5，后续不得丢失。


### 2.1 当前 MVP 范围（用户确认，2026-12-17）

**产品目标不是生成单张素材，而是把一张或多张普通商品照片转化为专业策划、排版、审核并可直接用于电商商品页的一套主图与详情图。** AI 负责视觉理解与创意策划，固定代码负责事实、权限、执行、校验、签名与交付。

目标主链：

```text
商品原图（1 张或多张）
→ 多模态 AI 理解商品、区分角度/SKU/细节并提出必要澄清
→ 策划主图与详情模块、版式和文案
→ AI 生成描述商品与目标画面的正向/负向提示词
→ 默认优先评估原图直入已验证生成工作流（用户当前验证方向：Qwen-Image-2.1 + ComfyUI）
→ 需要时才调用 ComfyUI 现成且已验证的抠图节点
→ 设计排版、合成、质量审核与完整资产交付
```

执行边界：

- **单张生成图不等于交付完成**：MVP 至少要验证一张主图与详情图/长图的成套策划、排版、审核及交付。
- 默认不强制插件自制抠图、预裁切、蒙版重绘、商品回贴或多轮生成；具体处理必须由目标工作流确实需要且经样本验证后启用。现成抠图节点应在 ComfyUI 工作流内真正连线执行，不能仅因节点已安装就视为已用。
- Qwen 直出是待接入与验收的目标，不是当前插件已支持的能力。用户在 DeepSeek App/ComfyUI 中验证的提示词和工作流尚未作为插件支持契约；`workflowMode=adaptive` 当前仍不改变执行路径。优先接入已验证的人工工作流，不以自由生成节点图作为前置条件。
- 外部生图供应商仅在明确授权、预算与凭据门禁下接入；不得静默切换 Provider。
- **暂缓扩大范围**：adaptive 图结构生成、D6 可读配方库、额外模型族、cloud-only/mixed 扩展及前端/ZCode 适配不纳入本轮 MVP 验收。D2-OUT 等质量检查须单独排序，不得把尚未实现的检测宣称为能力。
- 继续保留现有任务签名/revision/CAS、商品事实与提示词锁、云授权/预算、任务删除与 staging 所有权、确定性审稿、readiness、打包哈希和失败恢复门禁。缩小默认产品范围不等于删除安全/兼容能力。
- 当前用户报告的 Desktop 冒烟仅确认插件加载、同输入任务隔离/常规删除及本地生成；未确认完整主图+详情交付，也未执行 Host 中断后的 staging 恢复测试。

建议执行顺序：先缩短开发测试反馈；随后以一款真实商品跑通“原图理解 → 主图+详情策划 → 已验证工作流生成 → 排版 → 审核 → 交付”的纵向样板；样板通过用户验收后再扩充工作流选择、抠图分流或学习记忆。

## 3. 总体能力模型

后续开发统一围绕以下对象展开：

```text
ProductFacts      商品事实与证据
SkuPlan           已确认 SKU 与属性
PlatformProfile   平台尺寸、比例、数量、文字与导出规范
DetailModuleSpec  详情页内容模块
AssetMatrix       套图资产数量与槽位
DirectionSpec     视觉方向、配色、构图、灯光与参考
PromptContract    结构化提示词、事实锁、禁止声明与版本
GenerationAsset   生成资产、Provider、源图与哈希
ReviewReport      模块审稿与整页审稿
DeliveryPackage   长图、套图、文案、证据与完整目录
```

关键流水线：

```text
Facts + SKU + Platform
→ ModulePlan / AssetMatrix
→ DirectionPlan
→ PromptContract
→ Preprocess
→ Generate
→ Review
→ Compose
→ Deliver
```

### 批次与 WORK_PLAN 阶段的对应关系

本计划是执行细化；各批次必须能映射回 `WORK_PLAN.md` §3 的分层与 §4 的执行顺序：

| 批次 | 对应 WORK_PLAN | 说明 |
| --- | --- | --- |
| 0 评分器修正 | §4 第 1 步前置 | 已完成（评分器 v3） |
| 1 详情模块与平台规范 | §4 第 2 步 | `plan_agent_delivery` 已有动态主图/详情图规划，本批次把模块契约显式化 |
| 2 AI 大纲、动态方向与自适应提示词 | §4 第 2 步 | 核心增量（D1） |
| 3 风格与版式分离 | §4 第 2 步 | 风格/版式是方向的输入，不改变「方向由 AI 提、样张自动选优」的既定决策 |
| 4 资产矩阵规划器 | §4 第 2 步 | 对既有交付计划的资产槽位深化 |
| 5 长图合成器 | §4 第 2 步 | 确定性合成，不用扩散模型画长图 |
| 6 本地预处理 | §5（未排期） | 进入前需用户确认 |
| 7 cloud-only 与 mixed | §5（未排期） | 按 §5 的授权/预算/隐私边界执行 |
| 8 受控自适应工作流 | §5（未排期） | 白名单 + `/object_info` + 审批回滚 |
| 9 全链 E2E 与冻结 | §6 | 真实 DSH/ComfyUI 验收与基线重冻 |
| 10 前端与 ZCode | §5（未排期） | 后端冻结后 |

既有状态机（`intake→analysis→sku-confirmation→direction-sampling→direction-selection→production→review→packaging→completed`）、15 个业务工具、签名与门禁全部保持不变；新批次只在其上增加契约对象，不替换状态机。

### Schema 变更规则

新批次会新增契约对象（`DetailModuleSpec`、`PlatformProfile`、`StyleProfile`、`LayoutTemplate`、`AssetMatrix` 等）与少量状态字段。统一遵守：

- **向后兼容的可选字段**（如 `userRequirementsSchema` 增加可选 `preferredStyleId`）不递增 `schemaVersion`、不写迁移；旧状态缺少该字段即视为未指定。
- 注意 `userRequirementsSchema` 是 `.strict()`，未知字段会被拒绝；新增字段必须显式声明，不能依赖透传。
- **改动必填字段、默认语义或既有字段含义**才递增 `schemaVersion` 并提供 `migrateVnnTask`；迁移必须保留 `migrationBase`、`revision`、`stateHash` 与锚点校验。
- 新对象优先作为独立契约模块引入，不塞进 `agentTaskStateSchema`；只有确需跨阶段持久化的证据才进入状态。
- 任何 schema 变更都必须补充正反用例：旧状态可读、非法字段被拒、哈希与签名仍可验证。

## 4. 实施批次

### 批次 0：评分器修正与可信基线（已完成）

目标：消除已知 `edgeDensity` 量纲错误，避免阶段 3 的动态方向被错误评分阻断。

工作：

- 统一 `edgeDensity` 语义，推荐归一化为 0～1 比率。
- 重新标定 readability 与 differentiation 公式。
- 增加专项测试，覆盖真实样张、低对比度、高边缘密度和边界值。
- 使用现有 Demo 的三张真实样张回归，确认至少一个方向仍合法通过。
- 更新评分器版本、证据文档与测试基线。

验收：

- 边缘项不再恒为 0。
- 70/80 阈值不降低。
- 现有 Demo 不回归失败。
- 定向测试、typecheck、build 通过。

### 批次 1：详情模块与平台规范契约

目标：把“生成一张详情图”升级为“规划一个内容模块”。

**状态（2026-12-09）**：契约与测试已落地——`src/strategy/platformProfile.ts`、`src/strategy/detailModules.ts`，`tests/detail-contracts.test.ts` 8/8 通过。

工作：

- 新增 `DetailModuleSpec`，字段包括模块类型、营销目标、必需事实、源图、文案计划、布局计划、Provider 计划、审稿策略。
- 模块分类采用**可扩展注册表**，按本项目电商语义定义，不照搬外部产品的分类命名：
  - 首期实现六类：首屏主视觉、核心卖点、商品细节、使用场景、规格参数、SKU 展示。
  - 其余类型登记为已知但未实现，调用时显式返回“未支持”，禁止静默降级。
  - 每个模块类型必须声明：营销目标、必需事实键、缺事实时的阻断行为、默认版式、默认审稿策略。
- 新增 `PlatformProfile`：主图/详情图尺寸、比例、数量、长图最大高度、文字安全区、最小字号、格式与文件大小，并包含**地区、语言、分辨率档位**三个维度；平台与地区组合决定规范，语言决定文案与文字层规则。
- 模块 Schema 与平台规范使用严格校验，失败关闭。

验收：

- 每个模块都能追溯到商品事实与源图。
- 缺少必需事实时阻断，不静默生成。
- 平台规范可被规划器与审稿器共同执行。
- 未实现模块类型必须显式返回“未支持”，不得静默降级为其他模块。

### 商品信息收集：不新增模块

用户卖点与需求澄清**由 DSH 会话原生承担**，本阶段不实现独立的卖点输入契约：

- 缺失的商品事实由 `blockingQuestionsFromUnderstanding` 推导为阻断问题，经 `ask_agent_user_once` 一次性聚合提交。
- 用户在 DSH 问题卡作答，答案经 `submit_agent_user_answers` 逐条校验后写入状态。
- AI 帮写等价能力由会话内模型直接完成；插件只需保证 **AI 建议不得成为 `source:"user"` 事实**——现有校验已要求 `source:"user"` 事实必须绑定 `answer:<questionId>` 且值完全一致。

后端唯一需要补强的是：规划器必须能读取 `answers` 与 `uncertainties`，据此判定各模块的必需事实是否满足。



### 批次 2：AI 内容大纲、动态方向与自适应提示词

目标：让 AI 根据商品与需求自主提出模块组合、视觉方向和生图提示词，固定规则降级为 fallback。这是本项目后端的核心增量能力。

**状态（2026-12-09）**：提示词链路已接入生产——`dsh-xxj-design-host/prompt-adapter.js`（复用 DSH 会话模型，输出经 `AIStructuredPromptPatch` 收窄）已接到 `complete_agent_production` 的 ComfyUI 分支；adapter 不可用或校验失败时回退本地规则并在 `uncertaintyFlags` 标记。`tests/prompt-adapter.test.mjs` 6/6 通过。AI 路径的真实效果需在 DSH 会话内验证（脚本 E2E 无 `ctx.llm`，走 fallback）。

工作：

- 新增 AI 模块大纲与方向候选 Schema：模块组合、构图、灯光、背景、配色、叙事、保真约束、理由。
- **AI 自主决策的边界**：用户已显式指定模块、数量、比例、平台、卖点或风格时，AI 必须作为硬约束遵守；AI 只在用户未指定的维度自主规划，并把自主决策的理由写入候选，供审稿与用户复核。
- **AI 自适应生图提示词**：由 AI 依据模块类型、方向、版式、商品事实与 Provider 能力生成 `PromptContract`，替换当前 Host 直接调用 `buildStructuredPrompt` 的固定规则拼装。
  - 提示词必须携带事实锁、禁止声明、文字安全区约束与负面约束。
  - 提示词与模块、方向、版式、资产角色、源图哈希强绑定；任一输入变化必须产生新版本。
  - 保存模型、提示词版本、输入哈希、seed、工作流版本与修订链。
- 接入现有 `PromptAIAdapter`，输出经严格 Schema 校验后落库，失败关闭。
- AI 输出必须通过事实锁、禁止声明、文字安全区和 Provider 能力校验；校验失败回退或阻断，不静默通过。
- 固定六方向卡与固定提示词模板作为保守回退，并明确标记 fallback 来源。

验收：

- 不同商品/需求能产生不同模块大纲、方向与提示词。
- AI 不可用时明确回退或阻断，回退来源在状态中可见。
- 提示词与商品事实、模块、方向、版式和资产角色绑定。
- 篡改提示词或输入哈希能被检出；同一输入可复现同一提示词版本。


### 批次 3：风格与版式分离

目标：把“视觉气质”和“信息排布”拆成两个可独立版本化、可独立替换的后端维度。

**状态（2026-12-09）**：`src/strategy/styles.ts`（3 个内置方向 + 2 个扩展风格，`preferredStyleId` 语义）与 `src/strategy/layouts.ts`（6 套版式）已落地并有测试。用户指定风格的字段尚未加入 `userRequirementsSchema`（批次 3 剩余项）。

工作：

- **在既有 `styleDirectionId` / `preferredStyleDirectionId` 契约上扩展，不另立并行体系**：`AssetSpec.styleDirectionId` 已在 `assetPlanner` → `delivery` → `prompt` 全链流转，当前取值为固定方向卡 ID（默认 `sharp-clean-editorial`），学习上下文也已能给出 `preferredStyleDirectionId`。本批次把它从“方向卡 ID”升级为可版本化的 `StyleProfile` 引用，保持同一字段与同一优先级语义。
- 建立可版本化的 `StyleProfile`：色彩、材质、光线、构图、氛围、适用类目与禁用项。
- 新增独立 `LayoutTemplate`（版式）：信息层级、标题位置、卖点排布、参数表结构、文字安全区占用。
  - 风格回答“看起来什么气质”，版式回答“信息怎么排”。
  - 同一风格可配多套版式，同一版式可用于多种风格；两者不得互相覆盖。
  - 需要精确信息排布的资产必须绑定版式，未绑定时阻断而非使用默认版式静默生成。
- **用户显式指定的风格是第一位的硬约束**。用户可在 DSH 会话中直接指定风格（作为需求输入，或经 `ask_agent_user_once` 收集确认）；AI 必须尊重用户指定的风格，不得静默替换、忽略或降级。用户指定风格与商品事实、平台规范或 Provider 能力冲突时，走既有阻断问题机制显式询问并记录冲突，不静默改写。
- 用户未指定风格时，由 AI 推荐；「换一批」必须确定性轮换或带 seed 抽样，并记录候选与拒绝原因。
- 边界澄清：风格是方向的**输入**，不是方向本身。既定决策不变——**方向**由 AI 提出、真实样张验证后自动选优；用户指定风格不等于用户选方向。
- 风格分析只描述公开可见视觉特征，不复刻受版权保护的具体素材。
- 风格与版式选择必须与商品事实、平台规范和 Provider 能力兼容。

验收：

- 同一商品可产生多组可解释的风格候选。
- 换一批结果可复现、可追溯。
- 不把风格参考当作商品事实。
- 风格与版式在状态中分别记录、可分别替换；更换版式不改变风格评分，反之亦然。

### 批次 4：资产矩阵规划器

目标：把“生成 N 张图”变成“N 个有明确职责的资产计划”。

**状态（2026-12-09）**：`src/strategy/assetMatrix.ts` 已落地（四类槽位、源图证据、平台上限校验、确定性轮转），`tests/detail-contracts.test.ts` 覆盖。尚未接入 `plan_agent_delivery` 的槽位来源（批次 4 剩余项）。

工作：

- 新增 `AssetMatrix`，四类资产各自独立配置数量：白底图、卖点图、场景图、其他（AI 智能匹配）。
  - “其他”由 AI 根据剩余卖点与源图自动决定模块类型，必须记录分配理由。
  - 四类数量之和即总资产数，必须在计划摘要中可校验，供用户确认。
- 支持多张商品源图；规划器必须记录每张源图的使用证据，禁止同一源图无理由重复占用。
- 新增槽位规划器：AI 为每个槽位分配源图、卖点、模块类型、方向、版式、比例和 Provider。
- 支持“上架文案生成”开关；文案与图片共用事实和卖点规划。
- 规划结果先生成待确认计划，再进入方向采样或生产。


验收：

- 配置 7 张图时输出 7 个明确资产计划，不是 7 次无规划生成。
- 卖点不重复、不遗漏；源图使用有证据。
- 文案开关关闭时不生成上架文案。
- 源图数量不设外部产品式的硬上限；既有 `1～N 张源图` 契约保持不变，每张源图的使用必须留证据，未使用也需说明原因。


### 批次 5：详情页长图合成器

目标：把已通过审稿的模块资产确定性组织成详情页长图。

**状态（2026-12-09）**：已落地并接入交付——`src/image-runtime/operations/detailPageComposer.ts`（Sharp 子进程内渲染）、`src/agent/detailPageComposer.ts`（审稿通过后才合成、校验资产哈希）、`package_agent_assets` 在打包提交后合成到 `outputDirectory/detail-pages/<taskId>/`。`complete-v1` 包契约未改动，合成失败只回报 `detailPage.status=failed`，不影响已验包。`tests/detail-page-composer.test.ts` 2/2 通过。

工作：

- 新增 `DetailPageComposer` 与布局 DSL。
- 支持模块顺序、尺寸、间距、背景、标题、卖点、参数表和安全区。
- 优先使用 SVG/HTML 本地渲染，保证中文排版稳定。
- 输出长图、模块清单、布局版本、预览图和审查证据。

验收：

- 单模块失败只重试该模块，不破坏其他模块。
- 长图文字不由扩散模型生成。
- 平台尺寸、安全区和导出规范通过校验。

### 批次 6：正式本地预处理流水线

目标：把当前场景工作流中的抠图、蒙版、商品层保护和背景处理抽成可复用阶段。

工作：

- 商品分割/蒙版生成。
- 边缘细化与羽化。
- 商品层保护。
- 背景处理与场景画布。
- 预处理证据、版本与失败关闭。

验收：

- 预处理失败不得进入本地或云端最终生成。
- 商品像素保护可验证。
- 为 cloud-only 与 mixed 提供统一输入。

### 批次 7：cloud-only 与互补型 mixed

目标：在授权、预算、隐私和失败证据完整的前提下扩展 Provider。

工作：

- cloud-only：本地预处理 → 云端最终生成 → 本地后处理。
- mixed：按资产角色分工，本地负责白底/尺寸/SKU，云端负责场景/英雄图。
- 取消静默 fallback；任何 Provider 切换必须显式授权并留痕。
- 密钥只通过凭据服务，不进入配置、日志或文档。

验收：

- 未授权时明确阻断。
- 预算与云调用计数准确。
- 失败不伪装成功，不静默替换 Provider。

### 批次 8：受控自适应 ComfyUI 工作流

目标：让 `workflowMode=adaptive` 真正改变执行行为——AI 能在白名单范围内调整工作流结构，而不是只选两套固定 JSON。

前置依赖：批次 2 的 `PromptContract`（提示词已结构化并可校验）、批次 6 的预处理输出（画布/蒙版/商品层规范）、既有 `comfyWorkflow.ts` 的 `meta` 契约（`id`/`bindings`/`outputNodeId`/`denoise` 上限）。

工作：

- **AI 提出工作流方案**：根据模块类型、资产角色、商品特征与 Provider 能力，输出候选工作流结构（节点选择、连线、参数），而不是只做参数微调。
- 白名单模板/节点：可用的 `class_type`、可用模型、允许的 `denoise`/`steps`/`cfg` 区间必须显式声明；白名单外一律拒绝。
- `/object_info` 实时校验：节点与输入字段必须在本机 ComfyUI 实例中真实存在，避免生成不可执行图。
- 参数适配与版本绑定：工作流定义、AI 方案、最终绑定参数三者分别留存哈希，资产必须能追溯到具体版本。
- 审批、回滚与执行证据：新结构首次使用需显式确认；失败可回退到已验证工作流，且回退本身留痕。
- 现有 `product-fidelity-v1`（denoise ≤ 0.35）与 `product-scene-variants-v2`（蒙版重绘 + 局部回贴）保留为已验证基线，自适应不得绕过其商品保真约束。

验收：

- 未校验节点不得执行；白名单外结构被拒绝且不产生副作用。
- 工作流版本与生成资产绑定；篡改任一版本哈希可被检出。
- 失败可回滚到已验证工作流，且回退原因与证据写入状态。
- 自适应路径产出的资产仍能通过既有审稿、readiness 与打包门禁。

### 批次 9：全链 E2E、独立复审与后端冻结

工作：

- 全量核心、Host、preset 回归。
- 独立代码与安全复审。
- 取消、重试、崩溃恢复、并发和失败证据检查。
- 真实 DSH Desktop 验收。
- 文档、证据与基线重冻。

验收：

- P0/P1 问题清零。
- 全链真实运行通过。
- 基线零漂移后才冻结后端。

### 批次 10：前端与 ZCode 适配

仅在阶段 9 后端冻结后启动：

- 前端展示任务、模块、资产矩阵、审稿与交付。
- 不绕过后端状态机、签名和门禁。
- ZCode 适配层作为可选入口，不复制业务逻辑。

### 批次 1～4 落地分解（当前迭代）

以下为可直接开工的分解，按依赖顺序排列。所有路径相对 `dsh-xxj-design/src` 与 `dsh-xxj-design-host`。

#### 批次 1：详情模块与平台规范（纯契约）

新增 `src/strategy/detailModules.ts`：

- `DETAIL_MODULE_TYPES` 注册表：六类已实现 + 其余登记为 `implemented: false`。
- 每类声明 `marketingGoal`、`requiredFactKeys`、`onMissingFact: 'block' | 'degrade'`、`defaultLayoutId`、`reviewPolicy`。
- 导出 `resolveDetailModule(type)`；未实现类型抛明确错误，不返回兜底模块。

新增 `src/strategy/platformProfile.ts`：

- `PlatformProfile` 契约：尺寸、比例、数量上限、长图最大高度、文字安全区、最小字号、格式、文件大小、**地区、语言、分辨率档位**。
- `resolvePlatformProfile(platform, region, language, ratio, resolution)`；未支持组合显式报错。

测试：`tests/detail-modules.test.ts`、`tests/platform-profile.test.ts`（契约严格性、未知类型拒绝、地区/语言组合）。

#### 批次 2：AI 自适应提示词接入生产链（核心增量）

现状：`src/prompt/` 已有 `buildPrompt`、`PromptAIAdapter`、`AIStructuredPromptPatch`（AI 只可写描述性字段，事实锁本地权威），但只在 `agent/orchestrator.ts` 使用；Host 生产链仍直接调 `buildStructuredPrompt`（`src/prompt/builder.ts`）。

改造：

- 在 `dsh-xxj-design-host/host.js` 生产循环中，把 `prompt: buildStructuredPrompt(spec, facts, categoryProfile)` 替换为 `buildPrompt(...)` + 注入 adapter（AI 可用时）与 `revisionInstructions`。
- adapter 输出必须经 `AIStructuredPromptPatch` 收窄 + `validatePromptFacts` 校验；失败按 `attributePromptFailure` 归因（`prompt`/`facts`/`provider`/`workflow`/`needs-human`），不可静默通过。
- 保留 `buildStructuredPrompt` 作为 adapter 不可用/校验失败时的显式 fallback，并在资产上标记 `promptSource: 'ai' | 'fallback'`。
- 新增方向候选 Schema：`src/strategy/directionCandidates.ts` 增加 AI 产出入口，输出构图/灯光/背景/配色/叙事/保真约束/理由；固定六卡保留为 fallback。
- 提示词版本链：复用 `src/prompt/revision.ts` 的 `parentRunId`/`parentRevision`，把模型、输入哈希、seed、工作流版本、提示词哈希写入资产 provenance。

测试：`tests/prompt-ai-production.test.ts`（AI 路径、fallback 路径、校验失败阻断、哈希绑定、篡改检出）。

#### 批次 3：风格与版式（在既有 `styleDirectionId` 上扩展）

- `src/strategy/styles.ts`：`StyleProfile`（色彩/材质/光线/构图/氛围/适用类目/禁用项），版本化；`AssetSpec.styleDirectionId` 继续作为唯一入口，值从固定卡 ID 扩展为 `StyleProfile.id`。
- `src/strategy/layouts.ts`：`LayoutTemplate`（信息层级、标题位置、卖点排布、参数表结构、安全区占用）。
- 用户指定风格：`userRequirementsSchema`（`src/agent/understanding.ts`）新增**可选** `preferredStyleId`（`.strict()`，必须显式声明）；未指定时由 AI 推荐。冲突走既有阻断问题机制。
- 需要精确排布的资产在 `assetPlanner` 中强制要求 `layoutId`，缺失即阻断。

测试：`tests/style-layout.test.ts`（风格/版式正交、分别替换、用户指定优先级、冲突阻断、可选字段向后兼容）。

#### 批次 4：资产矩阵

- `src/strategy/assetMatrix.ts`：四类槽位（白底/卖点/场景/其他=AI 智能匹配）数量配置 + 槽位分配，输出待确认计划。
- 与既有 `agent/delivery.ts` 的 `rolePlan` 衔接：矩阵为输入，`rolePlan` 仍负责角色到 AssetSpec 的映射，不重复实现。
- 每个槽位记录源图 ID 与使用证据；未使用源图需注明原因。
- 文案开关关闭时不产生文案资产。

测试：`tests/asset-matrix.test.ts`（数量守恒、卖点不重复、源图证据、开关生效）。

#### 迭代验收

每批次：新增定向测试 → `npx tsc -p tsconfig.json --noEmit` → `npm run build` → 相关定向测试 → 一条真实冒烟。批次 2 与 4 各做一次真实 ComfyUI 冒烟；全量回归留到阶段 8。

## 5. 建议里程碑

### 里程碑 A：可信评分基线

完成批次 0，现有 Demo 回归通过。

### 里程碑 B：模块化详情页 Demo

```text
商品图 → SKU → 模块大纲 → 动态方向
→ 六类模块生成 → 审稿 → 长图合成 → 目录交付
```

### 里程碑 C：商品套图 Demo

```text
资产矩阵配置 → AI 分配卖点/场景/源图
→ 批量规划 → 分模块生成 → 套图与文案交付
```

### 里程碑 D：Provider 与工作流扩展

完成本地预处理、cloud-only、mixed 与受控自适应工作流。

### 里程碑 E：后端冻结

完成全链 E2E、独立复审与基线重冻。

## 6. 测试与验收策略

每个批次：

1. 先补契约与失败关闭测试。
2. 再补实现。
3. 跑相关定向测试。
4. 跑 typecheck/build。
5. 执行一条真实冒烟。
6. 更新证据文档。

禁止：

- 用 mock、历史证据或静态检查替代真实验收。
- 为通过而降低阈值或删除拒绝路径。
- 把环境失败写成通过。
- 在长链路失败未归因前反复全量重跑。

## 7. 风险与非目标

风险：

- 动态方向会放大评分器错误，因此批次 0 必须先完成。
- 长图合成涉及中文排版，需要确定性渲染与平台规范。
- 多模块规划容易产生卖点重复、源图滥用和事实漂移。
- 云端与 mixed 会扩大授权、隐私和成本风险。
- 版式与风格分离后，组合数量上升，需防止“风格通过但版式不可用”的静默降级。
- 多图源输入会放大分割与商品层保护的不确定性，必须有源图级证据。

非目标：

- 不做通用设计平台。
- 不进入视频生成主线。
- **不做“高度复刻”能力**：参考图只能提取公开可见的风格与结构特征，不得替换其具体素材、文案或像素结构。
- 不采集第三方平台商品图；参考图必须由用户显式上传，且仅用于风格/版式特征提取。
- 不复制 DesignKit 的全部技能数量；服饰穿戴、品牌设计、海报、自媒体、办公、图像处理等非电商主线能力不纳入。
- 不做竞品分析、关键词分析等平台数据抓取类能力。
- 不在后端冻结前开发前端。

## 8. 决策落地计划（2026-12-10 确认）

用户已就 9 项事项作出决策，本节为可执行版本。**执行顺序：先修断裂，再 AI 化。**

### 8.0 核对时发现的两个真实缺陷（必须先修，已修 2026-12-10）

**缺陷 A：AI 写的 `positivePrompt` 在 scene 工作流下不生效。**

`ComfyProvider.generate` 对 `sceneVariant` 分支重建正向提示词：

```js
const positive = sceneVariant ? [
  parsed.prompt.sceneBrief,
  parsed.prompt.lightingBrief,
  parsed.prompt.compositionBrief,
  'Bright high-key airy background only; ...',
  'Do not render any text, ...',
].join(' ') : [...]
```

即：AI 通过 `applyAIPatch` 改写的 `positivePrompt` 被丢弃，只有 `sceneBrief` / `lightingBrief` / `compositionBrief` 生效；负面提示词则经中文检测后被压缩为固定短语。**结果是 AI 提示词能力在主力路径上大半失效。** 修复方式：scene 分支改为「结构化 brief + AI 正向补充」组装，并保留 AI 负面提示词的分层结构。

**缺陷 B：方向与风格从未进入提示词。**

`AssetSpec.styleDirectionId` 存的是方向 ID，且 `buildPrompt` 调用时未传 `direction`。选中方向只用于资产标记，不影响生成。

### 8.0.5 2026-12-12 核对时发现的三个缺陷（已修）

三个缺陷同源：`agentTaskStateSchema` 用“候选必须与 `buildDirectionCandidates` 的当前输出逐字节相等”来保证候选绑定分析与类目。候选的形态一旦变化（规划时加字段、提交时回写记录、或根本不来自卡池），这条规则就误伤。

**缺陷 C：真实样张提交后，候选的 `sampleState` 仍写 `not-generated`。**

`directionSampleStateSchema` 只允许 `not-generated`，`produceVerifiedAgentDirectionSampleSet` 生成三张真实样张后也从不回写候选，签名状态里每个候选都带着一句“未生成真实样张”。

修复（`c14ffb6`）：

- 候选样张记录增加 `generated` 形态（`sampleSetId` + `imageHash`，不写文件路径），只能由 `generatedSampleState` 在 `direction-samples-reviewed` reducer 内从已验证评审构造
- `candidatesHash` 改为对候选的规划内容取哈希（`sampleCandidatesHash`，不含 `sampleState`），回写样张记录后证据仍绑定同一批候选
- 校验兼容两种哈希：旧签名状态的“采样前候选精确哈希”继续有效；修复前已签名的在途任务保持 `not-generated`，不改写
- 门禁：`generated` 记录必须与该候选的评审一致；规划哈希证据下不得残留 `not-generated`；改写采样后的规划文本仍被拒绝

**缺陷 D：AI 规划的方向候选提交不进状态。**

D1 第 1 批加了 `planDirectionCandidates` 和 Host 的 `directionPlan` 注入，但状态门禁仍要求候选与卡池逐字节相等。实测：注入合法 `directionPlan` 后工具真实生成 3 张样张，随后 `transitionAgentTask` 抛出 `Direction candidates must match the bound product analysis and category profile`。桌面会话只要会话模型可用，Host 就会注入计划，所以 `sample_agent_directions` 每次都先消耗 3 次真实生成再失败。此前没有任何测试把 AI 候选提交进状态，离线测试因此全绿。

**缺陷 E：D1 第 1 批之前签名的任务无法再解析。**

同一批次给卡池候选加了 `source` 字段，旧状态的候选没有它。用工作区 11 份真实签名状态（`.e2e/demo-*/state/*.json`，含 D7 冒烟 `demo-2026-12-10-d7c` 的完成态）只读复核：修复前 **0/11** 通过 `agentTaskStateSchema`，即这些任务都不能冷恢复。逐键对比确认唯一差异就是 `source`。

**修复 D、E（`32dab38`、`5efd9c4`）：** 候选与卡池不一致时，改为接受与该商品已验证采样证据 `candidatesHash` 一致的候选，不限来源。采样证据另行绑定任务、商品、分析哈希、类目哈希与源图哈希，所以“候选绑定分析与类目”的保证没有放松；改写采样后的规划文本仍因哈希不符被拒绝。没有采样证据时规则不变。`SampleAgentDirectionsToolInput` 补上 `directionPlan` 声明。

**验证：** 11 份真实状态修复后 **11/11** 通过 schema 解析并复验样张文件（只读检查，未做签名校验，那需要存储密钥）；新增离线测试 7 项；核心方向/状态关键回归 184/184、Host 237/237、preset 4/4。真实 DSH Desktop 未跑。

**后续约束：** 今后再改候选形态，不要只改 `buildDirectionCandidates`；同时确认已签名状态仍能解析。

### 8.1 D7：修复断裂（第一优先级，已完成 2026-12-10）

| 改动 | 位置 | 说明 |
| --- | --- | --- |
| 需求加 `preferredStyleId` | `src/agent/understanding.ts` `userRequirementsSchema` | 可选字段，`.strict()` 下显式声明；向后兼容，不升 schemaVersion |
| 方向加 `styleId` / `styleVersion` | `src/strategy/directionCandidates.ts` | 可选字段，旧数据可读 |
| `AssetSpec` 加 `directionId` | `src/core/types.ts` + `src/core/schemas.ts` | 保留 `styleDirectionId` 兼容；语义分离 |
| 交付计划写入方向与风格 | `src/agent/delivery.ts` `rolePlan` | 从 `selectedDirections` 与 `requirements.preferredStyleId` 取值 |
| 生产链读取方向与风格 | `dsh-xxj-design-host/host.js` | `buildPrompt` 传入 `direction` 与 `styleDirection` |
| 资产矩阵接入交付 | `src/agent/delivery.ts` | 矩阵作为槽位来源，`rolePlan` 保留为 fallback |

验收：同一商品改风格或改方向后，提示词哈希必须变化；资产 evidence 能追溯到 `styleId` 与 `directionId`。

**落地记录（2026-12-10）**

- `PromptBuildInput` 新增可选 `direction`（方向上下文），`buildLocalPrompt` 透传给 `buildStructuredPrompt`；`hashPromptInput` 因此包含方向；`PROMPT_VERSION` 升至 `prompt-v5`
- `assetSpecSchema` 新增可选 `directionId` / `moduleId` / `layoutId`；交付条目由 `selectedDirections` 的候选 ticket 解析出语义方向与真实风格
- `plan_agent_delivery` 新增可选 `assetMatrix` / `platform` / `seed`；未传矩阵时 `rolePlan` 保持原行为
- 生产链按 `spec.directionId` 从任务状态解析完整方向并传给 `buildPrompt`；风格按 `getStyle(styleDirectionId)` 解析
- scene 分支改为使用 `positivePrompt` + 固定背景安全后缀，不再用 brief 重建正向词
- 长图编排优先使用交付条目的 `moduleId` / `layoutId`，旧交付无字段时回退角色推导
- 回归：`tests/delivery-wiring.test.ts` 5 项；`tests/comfy-provider.test.ts` 新增 scene AI 正向词 1 项；Host `prompt-adapter` 增加方向断言

### 8.1.5 AI 优先原则（AI-first，不可动摇）

**这是本项目的第一原则，优先于任何实现细节。**

```text
AI 是默认生产者                 本地规则是兜底，不是默认
需求补全 / 模块大纲 / 方向 / 文案 / 提示词   → 默认由 AI 产出
AI 不可用、超时、输出不合规、或校验未通过     → 才回退本地规则
门禁（事实锁 / Schema / 评分 / 审稿 / 打包）  → 永远本地确定性
```

三条硬性要求：

1. **默认路径必须是 AI。** 代码里不得存在「先算规则模板，再让 AI 覆盖」这种以规则为基线的实现；应由 AI 直接产出完整候选，规则只在失败时接替。
2. **回退必须局部化。** 校验失败只回退被拒字段，其余 AI 表达保留；禁止整份丢弃导致输出趋同。
3. **回退必须可见。** 回退来源写入资产证据（`source: 'ai' | 'fallback'` + 失败原因），供审稿与用户识别。

对应的代码基线（当前是反的，必须改）：

| 环节 | 当前实现 | 目标实现 |
| --- | --- | --- |
| 提示词 | `buildLocalPrompt` 先算 baseline，`applyAIPatch` 再覆盖 | AI 直接产出完整 `PromptContract`，规则仅在失败时生成 |
| 方向 | 六卡池参数化 | AI 产出 3 候选，卡池仅 fallback |
| 文案 | `buildSalesStrategy` 模板拼接 | AI 产出候选，规则仅 fallback |
| 需求补全 | 规则默认值 | AI 从模糊描述推导 + 提问确认 |
| 风格 | 常量注册表 | AI 从风格参考图/描述派生 `StyleProfile`，内置风格只作种子 |

### 8.2 D1：AI 主导策划全链（核心增量）

**D1 不是只做方向，而是把内容决策整层交给 AI。** 五个层面全部 AI 默认：

| 层面 | 当前 | 目标 |
| --- | --- | --- |
| 需求补全 | 规则默认值 + 少量假设 | AI 从模糊描述推导，缺口走提问 |
| 风格 | 5 条常量注册表 | AI 从风格参考图/描述派生 `StyleProfile`，内置只作种子 |
| 模块大纲 | `rolePlan` 固定角色 | AI 规划模块组合与顺序，`rolePlan` 仅 fallback |
| 方向 | 六卡池参数化 | AI 产出 3 候选，卡池仅 fallback |
| 文案 | `buildSalesStrategy` 模板 | AI 产出标题/卖点/详情文案，模板仅 fallback |

#### 8.2.1 两种策划模式

```text
用户主导（user-directed）
  触发：有商品图 + 满足 3 项以上（风格参考图或明确风格词 / 平台 / 数量配置 / 文案或卖点 / 场景）
  行为：按用户要求执行；AI 只补全未指定部分，并对关键缺口提问确认

AI 自主（ai-autonomous）
  触发：只有商品图，或描述模糊（"轻奢质感""高级一点"）
  行为：
    图片理解
    → AI 推导商品类型、材质线索、适用场景、目标人群
    → 生成待确认的模块大纲 + 风格建议 + 3 个方向候选
    → 对会改变交付范围的点提问（≤3 个）
    → 样张验证 + 自动选优
    → 生产与交付
```

模式判定：新增 `planningMode` 字段（`user-directed` | `ai-autonomous`），按需求完整度打分，记录判定依据。

**两种模式都保留提问环节与全部门禁**，区别只在「谁做初始决策」。

#### 8.2.2 AI 方向生成

```text
新增 src/agent/directionPlanning.ts
  AiDirectionPlanSchema：3 候选 ×
    { directionId, name, styleId, composition, lighting, backgroundGuidance,
      palette, narrative, fidelityConstraints, reasoning }
  严格校验：与 StyleProfile 兼容；不引入未确认事实；不与禁用项冲突；3 个候选必须真正不同（防换皮）
  失败回退内置六卡池，标记 source: 'ai' | 'fallback'
Host 端新增 adapter（复用会话模型，与 prompt-adapter 同构）
sample_agent_directions 调用前先生成候选并落库
```

落地补充（2026-12-12）：候选进入签名状态的条件是“与当前卡池一致，或与采样证据哈希一致”，不是只与卡池比较；禁用宣称、未确认事实与风格适用性在规划时由 `planDirectionCandidates` 校验。详见 §8.0.5 缺陷 D、E。

#### 8.2.3 AI 文案生成

```text
新增 src/agent/copyPlanning.ts
  AiCopyPlanSchema：标题候选（含字符数）、卖点候选（含对应事实键）、详情段落
  硬约束：
    - 只能引用已确认事实；`source:"user"` 事实需 answer 证据
    - 禁止类目禁用词与未确认宣称
    - 字符数必须满足 PlatformProfile 的标题上限
  校验失败：只回退被拒条目，其余保留；整体失败才回退 buildSalesStrategy
  文案开关关闭时跳过，不产生文案资产
```

#### 8.2.4 AI 需求补全与风格派生

```text
需求补全：
  输入：用户原话 + 商品理解结果
  输出：结构化 requirements + 缺失项清单
  缺失项：走 ask_agent_user_once（≤3 问），或写入 assumptions 并标注 confidence

风格派生（当前版本只做「从描述派生」，参考图解析留到后续）：
  输入：用户风格描述（"轻奢质感"）+ 商品事实
  输出：StyleProfile 候选（palette / material / lighting / composition / mood / forbidden）
  校验：派生风格必须与内置风格不矛盾；与平台规范兼容
  内置 5 个风格只作种子与 fallback，不再是唯一来源
```

#### 8.2.5 验收

- 同一商品、不同模糊描述，必须产出不同的需求补全、风格、方向、文案
- AI 不可用时可见 `source: 'fallback'` 标记与原因
- 三个方向必须真正不同（换骨架，不是换颜色）
- 文案不得出现未确认事实
- 每个产物带模型、seed、输入哈希、版本

### 8.3 D2：事实锁分层（C 方案）

四层模型：

```text
L1 商品层（硬锁） 形态/颜色/材质/比例/像素来源   AI 不得改动
L2 事实层（硬锁） 已确认事实可写，未确认不可写
L3 场景层（软约束） 氛围/光线/道具/背景叙事      AI 自由
L4 风格层（软约束） 色板/质感/构图倾向           风格内自由
```

具体改动：

1. **硬锁移出正向提示词**：`subjectLocks` 不再拼进 `positivePrompt`，改写入 `negativePrompt` 的否定句式与 `controlHints`。
2. **敏感词分级**：新增 `ASSERTIVE_TERM_PATTERNS`，仅在「是/为/纯/真/天然/100%/认证」等断言语境下拦截；描述性用法（「银色光泽感」）放行。
3. **低风险白名单**：氛围词、光线词、构图词不设敏感词限制。
4. **修复缺陷 A**：scene 分支组装改为 `sceneBrief + lightingBrief + compositionBrief + aiPositiveSupplement`；负面提示词改为结构化拼接（保留 AI 负向片段 + 本地硬约束）。
5. **回退降噪**：校验失败时记录具体被拒项，并只回退被拒字段，不再整份丢弃。

#### 8.3.1 软约束与 AI-first 的关系

L3/L4 是**给 AI 的输入引导**，不是事后拦截：

```text
L3/L4 → 写进 AI 的 system/user 指令，告诉它"可以自由发挥什么"
L1/L2 → 对 AI 输出做硬校验，失败时拦截或局部回退
```

不得把 L3/L4 也做成"AI 写完再过滤"，否则等于把软约束退化成硬锁，画面会重新变僵。

#### 8.3.2 敏感词分层

按词性分类维护，不同类别用不同策略：

| 类别 | 例子 | 策略 |
| --- | --- | --- |
| 材质 | 纯银、牛皮、合金 | 未确认即拦截（断言性） |
| 工艺 | 手工、镀金、镂空 | 未确认即拦截 |
| 颜色 | 银色、金色 | 仅断言性拦截，描述性放行 |
| 功效 | 防水、抗菌、修复 | 未确认即拦截，且优先级最高 |
| 认证 | 3C、FDA、检测报告 | 未确认即拦截 |
| 医疗 | 治疗、消炎 | 一律拦截 |
| 绝对化 | 最好、第一、100% | 一律拦截 |

#### 8.3.3 语义归一后再匹配

避免同义改写绕过校验：

```text
简繁统一 → 全角半角归一 → 同义词映射 → 中英对照 → 连字符/空格归一
```

示例：「銀色光澤」「银色光泽」「silver tone」必须命中同一词条族。

#### 8.3.4 双向锁：提示词锁 + 输出侧检测

现在只锁提示词，无法防止模型在图上生成未确认元素。补输出侧检测：

| 检测项 | 方法 |
| --- | --- |
| 图内文字 | OCR，白名单仅允许本地排版层写入的文案 |
| 主色偏移 | 与已确认颜色事实做直方图对比 |
| 禁用元素 | 与禁用项清单做物体检测或视觉模型复核 |
| 品牌标识 | 检测是否出现未确认 logo |

输出侧检测只做**告警与阻断**，不做自动修补。

#### 8.3.5 事实来源分级

| 来源 | 可作断言 | 说明 |
| --- | --- | --- |
| `user`（已提交答案） | ✅ | 需 `answer:<questionId>` 证据 |
| `image` 高置信 | ✅ | 仅限可直接观察的属性 |
| `image` 中低置信 | ❌ | 进不确定项 |
| `reference` | ❌ | 只能作为风格参考 |
| `inferred` | ❌ | 一律不可断言 |

#### 8.3.6 必须避免的三种退化

| 风险 | 表现 | 对策 |
| --- | --- | --- |
| 提示词被锁「写窄」 | 只能写中性词 | 软约束层放行氛围/光线/构图 |
| 回退过多 | 输出趋同 | 只回退被拒字段，保留其余 AI 表达 |
| 负向提示词过强 | 画面保守 | 负向分「硬约束」与「风格建议」两档 |

### 8.4 D4：看图打磨环（A 方案）

```text
生成资产 → 逐张缩略图 → 会话视觉模型审图
→ 输出「最伤的三处」+ 修改建议
→ 仅对这三处定点重生成
→ 最多 2 轮，第 2 轮仍不通过则保留原资产并标记 needs-human
```

沿用流程最初的会话视觉模型（与商品理解同一条链路），不引入新依赖。

审稿记录新增：`polishRounds`（次数）、`polishFindings`（每轮三处问题）、`polishAccepted`（是否采纳）。

约束：不得用看图结果替代像素统计门禁；两者是叠加关系。

### 8.4.5 真实感维度（新增评分维度，去 AI 味的量化落点）

**现状缺口**：五维评分衡量保真、品牌、可读性、构图、差异化，**没有一项直接衡量「像不像真实商业摄影」**。所以在构图 83 分、可读性 77 分的情况下，背景仍可能是「标准 AI 渐变灰」，商品边缘仍有光晕。

新增第六维度 `realism`，先做可测量的代理指标：

| 指标 | 含义 | 方向 |
| --- | --- | --- |
| 高频能量比 | 纹理是否被过度抹平 | 过低 = 塑料感 |
| 噪声底估计 | 是否完全没有摄影颗粒 | 零噪声 = AI 味 |
| 阴影梯度连续性 | 阴影是否自然过渡 | 断裂 = 贴图感 |
| 饱和度分布 | 是否塑料感过强 | 过饱和 = AI 味 |
| 边缘光晕 | 复用现有 `edgePollution` | 越高越差 |
| 透视与落地一致性 | 复用 `bottomRatio` / `scaleReasonableness` | 越低越差 |

规则：

- 阈值建议 `realism ≥ 70`
- **按风格设定基线**：高调纯白与深色棚拍的噪声/纹理基线不同，不能用同一套数
- 只在 AI 生成资产上计算；Sharp 白底图不参与

必须避免的陷阱：

1. 不能靠「加噪点」骗分——噪声底只是众多指标之一
2. 不能把「干净的高调商业摄影」判为 AI 味
3. 像素启发式只能做筛子，**最终真实性仍需人工复核兜底**

### 8.4.6 AI 图像默认外观清单（版本化管理）

参考 huashu-design 的做法：AI 默认外观会随时代变化，只禁上一代的 slop 等于打上一场仗。需要一份**版本化清单**，供方向规划与审稿共同引用。

2026 年当前需要避开的图像默认外观（初始版本，需持续更新）：

| 外观 | 表现 |
| --- | --- |
| 完美渐变背景 | 无纹理、无噪点、中心亮四周暗的标准影棚光 |
| 过度平滑商品 | 材质细节被抹平，失去织物/金属微结构 |
| 塑料高光 | 金属反光均匀、无环境映射变化 |
| 假散景 | 背景虚化规律、光斑大小一致 |
| 居中对称构图 | 所有资产都是商品正中、背景对称 |
| 蓝橙分级 | 通用的电影感调色 |
| 悬浮无阴影 | 商品没有接触阴影或落地感 |
| 完美留白 | 页面大面积纯色，缺少层次 |

使用方式：

- **方向规划时**：作为负向约束传给 AI，避免三方向都落进同一族
- **审稿时**：作为「模板装饰」类提示，不直接判 failed
- **外观账本**：跨任务累计，识别「这个工具产出的东西都长一样」

维护规则：清单本身版本化；新增条目必须附一个真实反例；不删除历史条目，只标记为「已过时」。

### 8.5 D5：外观账本（A 方案）

```text
新增 src/strategy/appearanceLedger.ts
指纹维度：主色板、背景类型、构图骨架、光照方向、纹理特征
存储：<outputDirectory>/appearance-ledger.jsonl（本机）
生成前：比对最近 N 条，撞车则提示「换骨架或换来源，不是换颜色」
交付后：写入本次资产指纹
```

与 huashu-design 的 `ledger` 同构，防止「这个工具产出的所有东西都长一样」。

### 8.6 D3：多模型先支持 SDXL（B 方案）

第一阶段只做 SDXL：

```text
新增 ModelProfile（family: 'sdxl'）
  promptLanguage: 'en'
  promptStyle: 'tags'
  supportsNegative: true
  defaultCfg: 7
  nativeResolution: [1024, 1024]
提交前用 /object_info 校验 checkpoint 与节点存在
提示词按族编译：英文标签 + 必需负向词
```

Flux / Qwen-Image / Seedream 4.0 / 5.x 留到开发末期，档案结构预留。

### 8.7 D6：配方库（C 方案，延后但保留完整技术路径）

**本节只归档设计，不在本阶段实现。**

```
配方 = 某个类目 × 某个模块 × 某个风格 × 某个 Provider × 某个工作流
      → 一次通过审稿的表达方式与参数
```

数据结构：

```ts
interface Recipe {
  id: string
  scope: {
    categoryId: string
    moduleId: string        // hero / selling-points / product-detail ...
    styleId: string
    providerId: string
    workflowId: string
  }
  kind: 'direction' | 'prompt' | 'copy' | 'layout' | 'params'
  payload: {
    // 只存表达与参数，不存商品事实
    compositionHint?: string
    lightingHint?: string
    promptFragments?: string[]
    negativeFragments?: string[]
    params?: { denoise?: number; cfg?: number; steps?: number }
    copyPattern?: string
  }
  evidence: {
    taskId: string
    assetIds: string[]
    scores: Record<string, number>
    reviewStatus: 'passed'
  }
  stats: {
    uses: number
    passed: number
    failed: number
    lastUsedAt: string
  }
  version: number
}
```

一次任务的完整流程：

```text
① 任务开始
   → 按 scope 检索 top-K 配方
   → 作为 AI few-shot 参考；规则兜底时作为模板起点（不是默认路径）
② AI 生成
   → 方向候选 / 文案 / 提示词
   → 配方只作参考，不照抄
③ 生产与审稿
   → 真实生成
   → 五维评分 + 资产审稿
④ 结果回流
   → 通过：uses+1, passed+1，记录分数
   → 失败：记录失败归因（哪个维度、什么原因）
⑤ 淘汰与降权
   → 连续失败或分数下降 → 降权 / 停用
   → 保留探索比例，避免固化
```

真正起作用的前提（缺一即退化为日志）：

| 条件 | 说明 |
| --- | --- |
| 必须进入生成输入 | 配方要作为 AI few-shot 参考，否则只是记录 |
| 必须有反馈闭环 | 审稿结果与评分要回写，否则不会变好 |
| 必须有淘汰机制 | 否则坏配方会长期占据 top-K |
| 必须可复现 | 配方版本 + seed + prompt hash 一起留痕 |
| 必须类目隔离 | 配饰的配方不能污染家具 |
| 必须保留探索 | 一定比例使用非最优配方，避免自我强化偏差 |

冷启动：不预置几百张卡；只预置少量高质量种子配方（每个类目 × 核心模块 2～3 条），其余靠任务积累。

#### 8.7.1 最小只写版（本阶段先做，只写不读）

D6 正式实现前，先落地一个**只写不读**的观测层，让历史数据从现在开始积累。

核心约束：**只写不读、只存结构不存文本、只记终态、显式标记来源。**

**存储：接入现有学习库，不新建第二套系统**

观测写入现有 `agent-learning.sqlite` 的新表 `recipe_observations`，通过 `LearningStore` 新增的**唯一**方法 `recordRecipeObservation()` 落库。不新建 JSONL，也不新建第二个数据库——这正是「接入现有 `src/learning/`」的落地方式。

表结构（`src/learning/schema.ts` 迁移新增）：

```sql
CREATE TABLE recipe_observations (
  observation_id TEXT PRIMARY KEY,   -- taskId + attempt + assetId 派生，天然幂等
  task_id TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  category_id TEXT NOT NULL,         -- 空值直接拒绝写入
  module_ids TEXT NOT NULL,          -- JSON 数组，元素必须是模块注册表内 ID
  style_id TEXT, style_version INTEGER,
  direction_id TEXT,
  provider_id TEXT NOT NULL,
  workflow_id TEXT NOT NULL,
  workflow_hash TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('ai','fallback')),
  model TEXT, seed INTEGER,
  prompt_hash TEXT NOT NULL,
  prompt_version TEXT,
  copy_hash TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('passed','failed')),
  review_status TEXT NOT NULL,
  scores TEXT,                       -- JSON 对象，数值
  failure_code TEXT, failure_dimension TEXT,
  asset_hashes TEXT,                 -- JSON 数组
  reliability TEXT NOT NULL CHECK (reliability IN ('verified','unverified'))
);
```

字段定义：

```ts
interface RecipeObservation {
  observationId: string        // 主键；由 taskId + attempt + assetId 派生
  taskId: string
  recordedAt: string

  // scope：全部是枚举、ID 或版本号，不含自由文本
  categoryId: string
  moduleIds: string[]          // 本次任务实际使用的模块
  styleId?: string
  styleVersion?: number
  directionId?: string
  providerId: string
  workflowId: string
  workflowHash: string

  // 来源：AI 直出与规则回退必须分开统计，不得混记
  source: 'ai' | 'fallback'
  model?: string
  seed?: number
  promptHash: string
  promptVersion?: string
  copyHash?: string

  // outcome：通过与失败同表不同 outcome，查询时按列过滤
  outcome: 'passed' | 'failed'
  reviewStatus: 'passed' | 'needs-human' | 'failed'
  scores: Record<string, number>
  failureCode?: string
  failureDimension?: string
  assetHashes?: string[]

  // reliability：正式配方库只把 verified 当高权重种子
  reliability: 'verified' | 'unverified'
}
```

**禁止写入的字段（硬规则）**

| 禁止 | 原因 |
| --- | --- |
| 商品事实值（材质/尺寸/颜色等） | 跨任务泄漏，会污染下游 |
| 用户答案原文 | 隐私 |
| 生成文案全文 | 会被当模板复用，导致同质化 |
| 提示词全文 | 含商品特定描述，跨类目有害 |
| 源图绝对路径、文件名 | 隐私与路径泄漏 |
| 模型原始回复 | 不可控，可能含幻觉 |

**只允许写入**：枚举、ID、版本、哈希、分数、归因码。**没有自由文本，就无法被当作模板直接复用。**

**写入前置条件（任一不满足即不写）**

1. 任务处于终态（`completed` 或 `failed`）
2. 资产具备完整 provenance（`workflowHash` / `promptHash` / `providerId`；AI 资产还须 `model` 与 `seed`）
3. `categoryId` 非空
4. 未重复（`INSERT OR IGNORE`，按 `observationId` 幂等）
5. 走 fallback 路径产生的资产必须 `source: 'fallback'`，不得记为纯 AI 成功

**写入失败不得阻断交付**：观测层是旁路记录，写库异常只记警告（含 `taskId` 与错误码），不得让已通过审稿的交付失败；也不得静默吞掉。

**代码层只写不读**

- 模块只导出 `recordRecipeObservation(...)`
- **不得导出任何** `list / find / query / select / pick / match` 类 API
- `LearningStore` 接口为该表只增加写入方法，不增加读取方法
- 单元测试断言：模块导出集合与该表的方法集合中不存在读取函数
- 任何读取路径必须等 D6 正式实现，并经过独立复审

**删除是安全的**

- `DROP TABLE recipe_observations` 或按 `task_id` 删除，不影响任何既有任务、证据与其它学习表
- 测试断言：清空该表后，全部既有功能与测试不受影响

**为什么这样不会污染**

| 风险 | 防护 |
| --- | --- |
| 模板复用导致同质化 | 不存任何自由文本 |
| 失败被当成功种子 | `outcome` 与 `reliability` 显式分列 |
| AI 与回退混记 | `source` 必填 |
| 跨类目泄漏 | `categoryId` 必填，查询按类目隔离 |
| 影响当前生成 | 只写不读，无读取路径 |
| 重放产生重复 | `observationId` 主键 + `INSERT OR IGNORE` |

**落地记录（2026-12-10）**

- 迁移 v9：`src/learning/schema.ts` 新建 `recipe_observations`，`source` / `outcome` / `review_status` / `reliability` 均带 CHECK。
- 公共写入：`src/learning/recipeObservation.ts` 只导出 `recordRecipeObservation`；`src/learning/recipeObservationTask.ts` 为内部终态适配器，不导出到包入口。
- 存储：`LearningStore.recordRecipeObservation` 只做 `INSERT OR IGNORE`，无任何读取方法。
- 触发：`FileAgentTaskStateStore` 的统一保存路径（`save` 与 `withTaskLease`）仅在 `completed` / `failed` 成功落盘后调用；写库失败只告警，不影响任务与交付。
- Provenance：`agentProductionExecutionSchema` 路由新增可选 `workflowId` / `workflowHash` / `promptHash` / `promptVersion` / `promptSource` / `seed`；Host 生产链填充，ComfyProvider 结果补充 checkpoint 模型名。
- 测试：`tests/recipe-observation.test.ts` 5 项；`tests/agent-e2e`、`tests/agent-production-execution` 复跑通过；真实冒烟脚本新增 `recipe_observations` 行数断言。
- 真实验证：`.e2e/demo-2026-12-10-d7c` 通过（`ok: true`，phase `completed`，review `passed`），终态写入 2 条观测（hero / usage-scene，`source: fallback`，`reliability: verified`）。

## 9. 立即下一步

批次 0～5 的代码与契约已落地；2026-12-09 真实全链已跑通（核心 593/593、Host 212/212）。2026-12-10 的 D7 真实冒烟已通过：`.e2e/demo-2026-12-10-d7c`，phase `completed`，review `passed`，`preferredStyleId=bright-commerce` 生效，终态写入 2 条 `recipe_observations`。

### 9.0 审计轮次（2026-12-12，交付前的缺陷清查）

用户要求：审计插件、报告与正式交付的差距、找出并修复全部 bug、修完在 DSH 里真实测试。五个只读子代理加主代理探针完成审计，报告在 `%TEMP%/xxj-audit/reports/`。结论分三类：

**已确认并修复（`9d3e3fd`、`c513eb0`）**

1. 交付计划循环依赖：计划一次签署不可改，却要求传入签署时才生成的标题候选 id，会话模型不可能满足 → 改为 `preview: true` → 用户决定 → 一次签署；有待人工项时拒绝签署；Host 钉住预览候选（关键回归 `agent-delivery-preview`、`host-delivery-preview`）
2. AI 模块大纲把白底槽位角色改成 `main-square`，平台合规图被换成生成图 → 类别决定 `assetRole`
3. 带选项的问题，用户自拟答案被永久拒绝 → 答案不属于选项时去掉该题选项再提交，宿主仍逐字校验
4. 未知 `preferredStyleId` 到交付规划才报错（此时需求已不可改）→ 写需求时即拒绝
5. SKU 冲突只报代码、候选 id 不匹配不列可用值 → 报错带字段名与 id 列表
6. `ask_agent_user_once` 返回数组而提交要映射 → 新增 `answersToSubmit`
7. 模型可见文案写“五维”实为六维；能力参考文档称 AI 方向未接入 → 已更正
8. 方向发布恢复错误把本地绝对路径带进模型可见错误 → 改为只报任务与商品

**审计报告但未复现**

- “AI 方向启动生产必崩”：真实 ComfyUI 采样一份纯 AI 方向计划（`ai,ai,ai`）→ 预览 → 签署 → 启动生产全部成功，冷加载 phase=production

**需用户决策（未擅自改）**

1. 三个方向样张全部不过阈值是死路：重采被拒、`direction-overridden` 无工具暴露且不接受未过阈值样张，任务卡在非终态。建议允许有限次换种子重采，仍阻断则以明确代码失败
2. 交付时的人工确认（`attributeDecisions` / `logistics` / `userFacts` / 标题）不绑定真实用户答案，与 2026-12-08 修过的“模型伪造答案”同类
3. 已确认 SKU 离开 `sku-confirmation` 后无法更正（`agent_task_b272cc…` 可读但会在交付时被阻断）
4. `ask_agent_user_once` 对模型自拟问题无数量上限，SKILL 写的是最多 2～3 个

**已知但按决策延后**：D6 配方库、受控自适应工作流、cloud-only、互补型 mixed、本地预处理、前端、ZCode 适配、Flux/Qwen/Seedream 档案、`realism ≥ 70` 硬门槛。

**结构化风险（报告指出，未修）**：Provider 审计的 F-1/F-2 两个 P0——私有 Sharp 运行时按 lockfile 逐字节哈希判复用（npm 重新生成 lockfile 即强制重装，离网机器不可用）；dist 形态下图像子进程静态导入 `sharp` 早于钩子注册，真实 spawn 形态可能启动失败。真实桌面测试前应先核查这两点。

按 2026-12-10 决策，下一步严格按以下顺序推进：

**第 1 步｜修复断裂（D7，已完成 2026-12-10）**

1. `userRequirementsSchema` 增加可选 `preferredStyleId`
2. `DirectionCandidate` 增加 `styleId` / `styleVersion`
3. `AssetSpec` 增加 `directionId`，与 `styleDirectionId` 语义分离
4. 交付计划写入选中方向与用户指定风格
5. Host 生产链读取方向与风格并传给 `buildPrompt`
6. 资产矩阵接入交付槽位
7. 同时修复 §8.0 的两个缺陷（scene 分支丢弃 AI 正向提示词、方向从未进入提示词）

**验证（2026-12-10）**：核心 593/593、Host 212/212、preset 4/4；新增 `tests/delivery-wiring.test.ts` 5 项与 scene AI 正向词 1 项；真实 ComfyUI 冒烟通过（`.e2e/demo-2026-12-10-d7c`）。

**第 1.5 步｜只写不读观测层（已完成 2026-12-10）**

- 新建 `src/learning/recipeObservation.ts`，只导出 `recordRecipeObservation`
- 在现有 `agent-learning.sqlite` 增加 `recipe_observations` 表，不新建第二套存储
- 只记录终态任务的结构化结果：scope 枚举 + `source` + outcome + scores + 归因 + provenance + reliability
- **禁止自由文本**：不存商品事实、用户答案、文案全文、提示词全文、绝对路径
- 只写不读：不导出任何查询 API，`LearningStore` 不增加读取方法，测试断言导出集合无读取函数
- 按 `observation_id` 主键 + `INSERT OR IGNORE` 幂等；写库失败只记警告，不阻断交付

验证：核心全量 593/593；新增 `tests/recipe-observation.test.ts` 5/5；`agent-e2e` 与 `agent-production-execution` 复跑通过；真实冒烟结果见 §6 交接文档。

**第 2 步｜AI 主导策划全链（D1）**

按 AI-first 原则，五项全部改为「AI 直出、规则兜底」：

1. **需求补全**：AI 从用户原话 + 商品理解推导结构化需求，缺口走提问
2. **风格**：AI 从风格描述派生 `StyleProfile`，内置 5 个只作种子与 fallback
3. **模块大纲**：AI 规划模块组合与顺序，`rolePlan` 仅 fallback
4. **方向**：AI 产出 3 候选（含风格归属、保真约束、理由），六卡池仅 fallback；三方向必须真正不同
5. **文案**：AI 产出标题/卖点/详情，事实锁约束，模板仅 fallback
6. **提示词**：由「规则 baseline + AI 覆盖」改为「AI 直出完整 `PromptContract`」

两种模式：`user-directed`（有商品图 + 满足 3 项以上）/ `ai-autonomous`（只有商品图或描述模糊）。两种都保留提问与全部门禁。

**验收**：不同模糊描述必须产出不同的需求/风格/方向/文案；AI 不可用时可见 fallback 标记与原因。

**第 2 步第 1 批（已完成 2026-12-10）**

- 方向：`src/agent/directionPlanning.ts` 接收 AI 三候选，按风格注册表、禁用宣称、未确认事实与视觉差异校验；失败显式回退六卡池并带 `source` / `fallbackReason`。Host `direction-planning.js` 用当前会话模型注入 `directionPlan`。
- 文案：`planSalesCopy` 接收 AI 4 标题 + 1–8 卖点，校验标题意图/平台字数、factKeys、事实 grounding、禁用与未确认值；`plan_agent_delivery` 逐商品返回 `copySources`。Host `copy-planning.js` 注入。
- 模块：`planModuleOutline` 让 AI 决定 other 槽位模块与顺序，固定槽位、模块注册表与事实就绪度仍本地校验；`planAssetMatrix` 按已验 outline 落槽。Host `module-planning.js` 注入，工具返回 `moduleSources`。
- 规则兜底：三个 planner 均返回 `source: 'fallback'` + `fallbackReason`；无适配器、非法输出或事实冲突不阻断交付。方向工具边界改为接收 `unknown` 注入计划，非法计划进入 planner 回退而不是提前抛错；交付工具超时提高到 600s，容纳文案与模块两次会话模型调用。
- 边界说明：需求补全与风格选择继续由 DSH 会话模型经 `update_agent_requirements` 与方向候选承担，核心只做 schema 与事实门禁；提示词继续采用「AI 直出描述字段 + 本地硬锁」的 patch 机制，硬约束不外推给模型。
- 验证：核心新增 `tests/direction-planning.test.ts` 7 项、`tests/copy-planning.test.ts` 6 项、`tests/module-planning.test.ts` 5 项，`tests/delivery-wiring.test.ts` +2；Host 新增三个适配器测试各 5 项；`tests/agent-e2e.test.ts` 覆盖 AI 文案全链。核心全量 **613/613**、Host 全量 **226/226**、preset **4/4**。

**第 3 步｜事实锁分层（D2，已完成 2026-12-11）**

- 四层锁：`src/prompt/locks.ts` 定义 L1 product / L2 fact / L3 scene / L4 style；审计写入 `PromptAuditRecord.lockLayers`。
- 硬锁移出正向：`comfyPromptAssembly.ts` 不再把 `subjectLocks` 拼进 positive；改为 negative 否定句与 `preserve-product-pixels` controlHint。
- 敏感词分级：`ASSERTIVE_TERM_PATTERNS` + 材质/工艺/颜色/功效/认证/医疗/绝对化分类；颜色仅断言拦截，描述性放行；否定、负向与软视觉语境放行；繁简与 NFKC 归一。
- 字段级回退：`validatePromptField` + engine 逐字段应用 AI patch；只回退被拒字段并记录 `rejectedFields`，部分回退有显式标记；仅当全部描述字段被拒才整体回退。
- 场景与负向组装：scene positive = 本地 scene/lighting/composition + AI supplement；negative = 本地硬约束 + AI 负向片段。
- 事实来源分级：`isConfirmedFact` 仅允许 `user` / `image` 高置信；`reference`、中置信、`inferred`、低置信均不可断言；文案 decision 记录 `reference-source` / `medium-confidence`。
- 负向分档：builder 以“硬约束 + 风格建议（可弱化）”标记分档；未引入 provider 权重字段。
- 边界：§8.3.4 输出侧检测（OCR / 主色直方图 / 禁用元素检测）仍是后续硬化项；本轮完成的是提示词侧四层锁。
- 验证：新增 `tests/prompt-locks.test.ts` 5 项、`tests/prompt-rollback.test.ts` 5 项；`prompt-loop`、`sales-strategy`、scene、Comfy 回归通过；核心全量 **622/623**（唯一失败为旧断言，修正后关键回归 108/108）、Host **226/226**、preset **4/4**。

**第 4 步｜看图打磨环（D4，已完成 2026-12-11）**

- 核心证据：`src/agent/polish.ts` 记录 `polishRounds` / `polishFindings` / `polishAccepted`；随 production output → run evidence → task state 传播；未接受时 `review-completed(passed)` 直接拒绝。
- 视觉审图：Host `polish-review.js` 用当前会话视觉模型逐张审图，每张最多 3 个「最伤」问题，严格 JSON、事实锁请求、图片哈希校验。
- 定点重生：Host `polish-loop.js` 纯函数循环，只对问题资产带 `revisionInstructions` 重生，最多 2 轮；重生资产与路由按 assetId 合并；审图失败不伪造证据。
- 生产接线：共享 staging，基础轮保持原幂等键，打磨轮追加轮次键；未接受时 Host reviewer 返回 `needs-human`。
- 验证：核心 `agent-polish` 3 项；Host `polish-review` 5 项、`polish-loop` 6 项；Host 全量 **237/237**、preset **4/4**；核心 D4 关键回归 **85/85**（D4 后未重跑全量；上次全量 622/623，唯一失败为已修正旧断言）。
- 边界：真实 DSH Desktop + 视觉模型未实跑；视觉审图是叠加证据，不替代确定性审稿门禁。

**第 4.5 步｜真实感维度（去 AI 味的量化落点，已完成 2026-12-11）**

- 新增第六维 `realism`：高频能量比、噪声底、阴影梯度连续性、过饱和比例、边缘光晕、落地比例；评分器升至 **v4**，v2/v3 历史证据仍可解析与复验。
- 基线按风格分档（high-key / neutral / dark-studio），纹理与噪声用三角窗评分，**加噪点不能骗分**；明确不把干净高调商业摄影判为 AI 味。
- `realism` 进入 `directionScoresSchema` 的可选字段、总分与 issues；**暂不作为强制通过门槛**——阈值 70 需用真实 AI 样张校准后再启用，合成夹具不得决定生产阈值。
- 决策方法新增 `automatic-six-dimension-score`；旧 `automatic-five-dimension-score` 保持可读。
- 版本化「AI 图像默认外观清单」：`src/strategy/appearanceDefaults.ts`，8 条初始条目，每条含真实反例与英文负向词；方向规划请求注入规避清单，打磨审图作为参考提示，不直接判 failed。
- 验证：核心关键回归 **146/146**（含新增 `realism-score.test.ts` 5 项、`appearance-defaults.test.ts` 3 项）、Host 全量 **237/237**、preset **4/4**；核心 typecheck/build 通过。D4.5 后未重跑核心全量（按用户要求只跑关键点）。

**第 5 步｜外观账本（D5，已完成 2026-12-11）**

- 指纹契约：`src/strategy/appearanceLedger.ts` 用「主色板、背景类型、构图骨架、光照方向、纹理」五个维度定义 `AppearanceFingerprint`；条目含 taskId/productId/assetId/role/styleId/directionId，`appearanceRecordSchema` 严格校验。
- 撞车判定：构图或光照重复 + 综合相似度 ≥0.82 才算撞车；**只换颜色不算新方案**，提示语明确「换构图骨架或换来源，不要只换颜色」。
- 存储：`<outputDirectory>/appearance-ledger.jsonl` 追加写；读取遇到损坏行失败关闭；按 `(taskId, assetId)` 去重。
- 指纹计算：新增图像子进程方法 `computeAppearanceFingerprint`（64×64 分析、调色板量化、边框背景统计、拉普拉斯高频、前景构图与光照方向），带哈希校验，Host 父进程仍零 Sharp。
- 接线：`plan_agent_delivery` 的 transform 在规划期用方向派生指纹比对最近 20 条并追加 `warnings`；`complete_agent_production` 的 transform 在提交后写入非白底资产指纹，账本失败只告警不阻断。
- 验证：核心 D5 相关回归 **74/74**（新增 `appearance-ledger` 6、`appearance-fingerprint` 3；Host e2e 增加账本落盘断言）、Host 全量 **237/237**、preset **4/4**；核心 typecheck/build 通过。D5 后未重跑核心全量（按用户要求只跑关键点）。
- 边界：规划期指纹是方向文本派生的粗判，真实指纹在交付后写入；账本目前只做提示与证据，不做跨任务硬阻断。

**第 6 步｜多模型（D3，SDXL 先行，已完成 2026-12-11）**

- 档案：`src/providers/modelProfiles.ts` 按 checkpoint 名解析族（SDXL / SD1.5 / generic）；SDXL 契约 `promptLanguage: en`、`promptStyle: tags`、`defaultCfg: 7`、`nativeResolution: 1024²`、必需负向词；Flux / Qwen-Image / Seedream 仅在族枚举中预留。
- 按族编译：`compilePromptForProfile` 只补齐族必需负向词并去重，**不改写**已生成的正面文本。
- 提交前校验：`src/providers/comfyObjectInfo.ts` 用 `/object_info` 校验工作流节点类与 checkpoint 已安装；缺失即失败，不排队。
- 接线：Host 的生产与方向采样 Provider 均开启 `verifyWorkflowObjects`；`/object_info` 按 Provider 实例缓存。
- 验证：核心 D3 相关回归 **87/87**（新增 `model-profiles` 3、`comfy-object-info` 3、Comfy 预检 2）、Host 全量 **237/237**、preset **4/4**；核心 typecheck/build 通过。D3 后未重跑核心全量（按用户要求只跑关键点）。
- 边界：当前只对 SDXL/SD1.5 与 generic 有行为；Flux/Qwen/Seedream 的档案与编译留到开发末期。真实 ComfyUI 的 `/object_info` 实跑未验。

**插叙｜方向候选状态三个缺陷（2026-12-12，已修）**

- 起因：处理待补清单里的 `sampleState` 陈旧项，复现时发现 AI 候选根本提交不进状态；再用真实 `.e2e` 状态复核兼容性，又发现 D1 第 1 批之前签名的任务全部无法解析。根因与修复见 §8.0.5 缺陷 C、D、E。
- 改动：`directionCandidates.ts`（`generated` 样张记录与 `generatedSampleState`）、`directionSampleEvidence.ts`（`sampleCandidatesHash`、双哈希兼容）、`directionSamples.ts`（规划内容哈希）、`interaction.ts`（reducer 回写与候选准入规则）、`agentDirectionSamples.ts`（工具输入类型补 `directionPlan`）。
- 测试：三处手工构造采样证据的夹具改用 `sampleCandidatesHash`，与真实采样器一致；旧状态兼容测试覆盖“采样时原样”和“没有 `source` 字段”两种历史形态。
- 真实数据复核：工作区 11 份真实签名状态只读检查，schema 解析与样张证据复验从 0/11 变为 11/11（未做签名校验）。
- 验证：核心方向/状态关键回归 **184/184**（10 个文件，新增 7 项：回写 1、伪造与陈旧记录被拒 1、旧签名状态兼容 1、`generated` 记录 2、AI 候选提交与篡改被拒 1、非法计划回退 1）、Host 全量 **237/237**、preset **4/4**；核心 typecheck/build 通过。全量未重跑（按用户要求只跑关键点）。
- 边界：真实 DSH Desktop + 真实模型下 AI 候选的采样与提交仍未跑。

**第 7 步｜配方库（D6，延后）**

- 依赖 AI 方向稳定后实现；完整设计已归档在 §8.7

### 每个切片的验收纪律

- 新增定向测试 → typecheck → build → 一条真实冒烟
- 全量回归留到阶段 8
- 不得为通过而降低阈值或删除拒绝路径
- 不得把环境失败写成通过

### 参考文档

- 对标调研：`dsh-xxj-design-host/.e2e/DESIGNKIT_BENCHMARK_20261209.md`
- 产线与待 debug：`dsh-xxj-design-host/.e2e/PIPELINE_FULL_RUN_20261209.md`
- 评分器：`dsh-xxj-design-host/.e2e/DIRECTION_SCORER_V3_20261208.md`
- 去 AI 味方法论：本文件 §8.4 / §8.5 与 huashu-design 的 lint + polish + ledger 三件套同构
