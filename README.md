# xxj-design 工作区

本地优先、Provider 中立的 DSH 商品页设计师 Agent。目标是由 AI 根据用户需求与商品证据自主策划、生成、审查和交付；固定代码负责契约、执行、校验与追溯，不替代 AI 决策。

## 目录

| 目录 | 职责 |
| --- | --- |
| `dsh-xxj-design/` | 平台无关核心引擎、CLI、Provider、状态机、学习、SKU、交付与测试 |
| `dsh-xxj-design-host/` | DSH Cordis 宿主、15 个 Agent 工具、状态存储、Provider 路由与冻结 GUI |
| `dsh-xxj-design-preset/` | 独立“商品页设计”preset、persona 与 skill；不复制 Host 业务 |
| `.dsh-test-loader.mjs` | 当前 Windows 环境下运行 TypeScript 测试的临时 loader |
| `.e2e/` | 真实环境验收证据；位于宿主包内，不属于源码交付物 |

后续计划在同一工作区增加：

- `adapters/zcode/`：可选 ZCode 适配层。

## 当前验收状态

- 阶段 2 阻断问答与显式重分析已在 DSH Desktop 真实模型下验收。
- 最小完整商品页 Demo 已用本机 ComfyUI 与自行编写的场景工作流跑通：真实三方向样张 → 自动选向 → 本机生产 → 审稿通过 → 发布就绪 → 完整目录交付。证据见 `dsh-xxj-design-host/.e2e/DEMO_REAL_RUN_20261208.md`。
- 云端与 mixed 生成尚未执行；前端与 ZCode 适配尚未开始。

## 运行边界

- DSH 优先，核心引擎与宿主解耦；ZCode 接入不得复制业务逻辑。
- 新交付链只输出完整文件夹，不输出 ZIP；旧 ZIP API 仅兼容保留。
- GUI 当前冻结，不再修改；未来前端由独立阶段实施。
- 默认本地优先；真实 mixed/cloud 调用必须另行明确授权。
- cloud-only 已纳入正式路线：本地负责商品提取、蒙版、提示词与后处理，云端负责最终成品图。
- mixed 目标为本地预处理→云端最终生成→本地后处理的互补流水线，不再采用静默失败替换。
- 不自动启动或修改 ComfyUI，不采集淘宝，不自动上传或发布；未经用户明确授权不执行 Git 提交或推送。

## 文档

- `IMPLEMENTATION_PLAN.md`：**唯一执行计划**（§8 决策落地、§9 下一步）。
- `NEXT_SESSION_HANDOFF.md`：会话交接、当前基线与已知问题。
- `WORK_PLAN.md`：阶段级路线与质量门槛（与 §8 对齐，不重复决策细节）。
- `dsh-xxj-design/docs/TECHNICAL_MANUAL.md`：技术契约与验收边界。
- `docs/archive/2026-12-10-superseded/`：已归档的旧交接与旧说明，不再作为开发入口。
- `dsh-xxj-design-host/docs/DSH_PLUGIN_STANDARDS.md`：DSH 官方插件开发规范。
- `dsh-xxj-design-host/docs/FRONTEND_BACKEND_BOUNDARY.md`：前后端职责、Host service 与交互边界。

## 开发命令

```bash
cd dsh-xxj-design
npm ci
npm run typecheck
npm run build

cd ../dsh-xxj-design-host
npm ci
npm test
```

当前 Windows 测试环境使用工作区根目录的 loader：

```bash
cd dsh-xxj-design
node --import ../.dsh-test-loader.mjs --test --test-isolation=none tests/<file>.test.ts
```

## 当前阶段

阶段 2 代码与离线验收已完成：核心 566/566、Host 205/205、preset 4/4，均 0 skip。2026-12-08 已修复 local-only 授权语义与候选 Schema：local-only 可完成当前会话商品理解，但 `cloudProcessing=false` 仍禁止后续云端图像生成。已实现需求契约、当前 DSH 会话视觉理解、自动/显式分组、去重与身份冲突建议、阻断问题聚合、答案后显式重分析、schema 14 迁移及独立复审 GO。2026-12-08 全模式改造后，Host 注册 15 个业务工具加 1 个全局技能加载工具，preset 改为标准模式增强版。

真实 DSH Desktop 会话已使用当前配置的真实模型完成原生图片上传、intake、分组、需求记录和候选理解，任务 `agent_task_90c7b8993ff7fcce35e854ee` 到达 `sku-confirmation`（revision 4）。Sharp 原生模块冲突已改为长期方案：全部图像操作在独立子进程执行，DSH Host 父进程不加载 Sharp/libvips；私有 runtime、Electron 子进程、零 Sharp 父进程与官方附件保存/读取均已验证。验收暴露的 `get_agent_source_images` 输出 Schema 缺陷已修复。随后按用户要求改为全模式可用：Host 全局注册 `product-page-designer` 与 `load_product_page_designer`，标准/PTC/Cordis 使用原生 `skill`，minimal 等模式使用唯一命名加载工具；“商品页设计”preset 保留标准模式完整工具与配置，仅追加商品设计职责。2026-12-08 已在 DSH Desktop 标准模式用真实模型完成任务 `agent_task_b272cc568274ee24269ab9a5`：首次 analyze 产生真实阻断问题，在 DSH 问题卡答题并提交，第一次 analyze 登记重分析，第二次 analyze 完成重分析，最终 revision 7、`sku-confirmation`，全程 `cloudProcessing=false`。该次同时修复了阻断分支输出空 `categoryProfile` 导致的 `INVALID_TOOL_OUTPUT`，以及用户事实缺少答案证据的绕过路径。其他兼容模式的全链真实复验仍未执行，不能把静态或离线结果算作通过。证据见 `dsh-xxj-design-host/.e2e/STAGE2_QUESTION_REANALYSIS_ACCEPTANCE_20261208.md`。证据见 `dsh-xxj-design-host/.e2e/STAGE2_DESKTOP_NATIVE_ACCEPTANCE_20261208.md` 与 `IMAGE_RUNTIME_ISOLATION_EVIDENCE.md`。

## 当前进度（2026-12-12）

- 阶段 0～2 已完成；最小完整商品页 Demo 已用本机 ComfyUI 与自编场景工作流真实跑通全链：三方向样张 → 自动选向 → 本机生产 → 审稿 `passed` → 发布就绪 → `complete-v1` 完整目录交付（任务 `agent_task_f7867430a493b1ac47b64698`，revision 12）。证据：`dsh-xxj-design-host/.e2e/DEMO_REAL_RUN_20261208.md`。
- 2026-12-10：D7 断裂接线完成——用户指定风格 `preferredStyleId` 优先于方向派生风格；交付条目写入语义 `directionId` 与真实 `styleDirectionId`；生产链把方向/风格传入 `buildPrompt`（当时 prompt-v5）；资产矩阵可经 `assetMatrix` + `platform` 接管交付槽位；scene 分支保留 AI 正向提示词，仅追加背景安全后缀。
- 2026-12-10：第 1.5 步只写不读观测层落地——`agent-learning.sqlite` 新增 `recipe_observations`，只在终态写入，无读取 API，写失败不阻断交付；provenance 字段由生产路由补齐。
- 2026-12-10：D7 真实全链冒烟通过——`.e2e/demo-2026-12-10-d7c`，phase `completed`，review `passed`，`preferredStyleId=bright-commerce` 生效，方向/风格分离断言通过，终态写入 2 条 `recipe_observations`（hero / usage-scene）。
- 2026-12-10：D1 第 1 批落地——AI 方向三候选、AI 标题/卖点、AI other 槽位模块大纲；三者均有严格事实/格式校验与显式 fallback；Host 新增 `direction-planning.js` / `copy-planning.js` / `module-planning.js` 三个会话模型适配器。
- 2026-12-11：D2 事实锁分层落地——L1 商品 / L2 事实 / L3 场景 / L4 风格四层锁；硬锁移出正向提示词；敏感词只拦断言性用法；AI patch 字段级回退；仅 `user` / `image` 高置信事实可断言；prompt 升至 v6。
- 2026-12-11：D4 看图打磨环落地——核心记录 `polishRounds` / `polishFindings` / `polishAccepted` 并阻止未接受的 passed review；Host 用会话视觉模型逐张审图，最多两轮只对问题资产定点重生，未接受强制 `needs-human`。
- 2026-12-11：D4.5 真实感维度落地——评分器升至 v4，新增第六维 `realism`（纹理/噪声/阴影/饱和/光晕/落地六项代理指标，按风格分档基线；加噪点不能骗分）；版本化「AI 图像默认外观清单」8 条，方向规划注入规避约束；`realism` 暂不计入强制门槛，待真实样张校准。
- 2026-12-11：D5 外观账本落地——五维指纹（主色板/背景/构图/光照/纹理）写入本地 `appearance-ledger.jsonl`；规划期对比最近 20 条，构图或光照重复即提示「换骨架不是换颜色」；指纹在图像子进程计算，Host 保持零 Sharp。
- 2026-12-11：D3 模型档案落地——按 checkpoint 解析 SDXL / SD1.5 / generic，按族补齐必需负向词；提交前用 ComfyUI `/object_info` 校验节点类与 checkpoint，缺失即失败不排队。
- 2026-12-12：修复方向候选状态的三个同源缺陷——(1) 三张真实样张提交后候选仍写 `not-generated`，现按已验证评审回写 `generated`，`candidatesHash` 改为规划内容哈希并兼容旧哈希；(2) AI 规划的方向候选提交不进状态（状态门禁只认六卡池，3 次真实生成后提交必败）；(3) D1 第 1 批给卡池加 `source` 字段后，更早签名的任务全部无法解析（工作区 11 份真实状态 0/11），修复后 11/11。(2)(3) 共用一条规则：候选与卡池一致，或与采样证据哈希一致。真实状态复核为只读检查，真实桌面未跑。
- 方向评分器已升级 version 4：在 v3 的量纲修正之上加入 `realism`，v2/v3 历史证据仍可复验。评分器 v3 证据：`.e2e/DIRECTION_SCORER_V3_20261208.md`。
- 当前测试基线：核心方向/状态关键回归 **184/184**（10 个文件；全量未重跑，上次全量 623 项中 622 通过，唯一失败为已修正旧断言）、Host 全量 **237/237**、preset 4/4；核心 typecheck/build 通过。
- 当前执行计划：`IMPLEMENTATION_PLAN.md` §8 决策落地（D1–D8）与批次 1～4；D7、D1 第 1 批、D2、D4、D4.5、D5 与 D3 已落地，下一步是 D6 配方库与阶段 8 验收准备；真实 DSH Desktop + 真实模型验收按用户要求整体完成后统一执行。`WORK_PLAN.md` 仍为阶段级路线与质量门槛。
- 商品套图/详情模块的外部产品结构对标（仅取后端契约缺口，不复制界面）：`.e2e/DESIGNKIT_BENCHMARK_20261209.md`。

后续阶段 2 验收直接使用 DSH Desktop 与真实模型，不再以 Web/mock 验收替代。当前冻结基线为 `D:/xxj-design/.handoff-final-backend-fixes-20261208.txt`。插件管理器真实桌面恢复已验证：preset 与 Host 的停用/启用均返回 `applied`，其他插件安装与探针安装/移除正常；全模式技能加载与 local-only 商品理解仍待桌面复验。

2026-12-08 另修复 Cordis disposer 自死锁：旧代码 `await ctx.tools.register()` 会触发 callable thenable disposer 的 `.then()`，导致注册后立即注销，并在停用时等待外层 unload 自身。该问题会进一步持有插件管理器 profile 写锁，阻断其他插件操作。详见 `dsh-xxj-design-host/.e2e/CORDIS_DISPOSER_DEADLOCK_FIX_20261208.md`。

阶段 1 真实 DSH 安装、preset Session、persona/skill、14 工具发现、configEditor 写回、凭据提供方与标准/PTC/Cordis 探针调用已完成，证据见 `dsh-xxj-design-host/.e2e/STAGE1_DSH_EVIDENCE.md`。

真实 ComfyUI、cloud-only、云端 Provider、互补型 mixed、完整业务 E2E、AI 自主生产能力与 ZCode 适配尚未完成，不得把 mock/离线结果外推为真实生产验收。
