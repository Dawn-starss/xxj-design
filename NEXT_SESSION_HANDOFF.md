# 模型切换交接：从这里继续

更新：2026-12-08

## 1. 先读这段

项目已经迁移到 `D:/xxj-design`，请直接在当前工作区继续，不要重新初始化项目，不要修改原 `D:/dsh工作区`。

用户最新要求：**Demo 优先，不要反复跑冗长全量测试。** 每个纵向切片只做相关定向测试、类型检查/构建和一条真实冒烟；完整 Demo 形成后，再集中做全量回归、独立复审与验收。不得弱化生产门禁，也不得把未测项写成已通过。

当前主任务：阶段 2 与最小完整商品页 Demo 均已完成；下一步按计划进入阶段 3，但先处理 Demo 中记录的已知评分器缺陷。不要开始前端，不要继续扩建零散后端能力。

## 2. 项目结构

- `D:/xxj-design/dsh-xxj-design`：核心引擎、状态机、Provider、SKU、交付与测试。
- `D:/xxj-design/dsh-xxj-design-host`：DSH Cordis Host、15 个业务工具、技能、附件、GUI API。
- `D:/xxj-design/dsh-xxj-design-preset`：可选“商品页设计”增强 preset，保留标准模式完整工具与配置。
- `D:/xxj-design/WORK_PLAN.md`：完整阶段计划。
- `D:/xxj-design/dsh-xxj-design/BACKEND_HANDOFF.md`：详细后端交接。
- `D:/xxj-design/dsh-xxj-design/docs/TECHNICAL_MANUAL.md`：技术契约与安全边界。

## 3. 当前进度

### 已完成

- 阶段 1：真实 DSH 安装、preset/persona/skill、工具发现、配置与凭据验收。
- 阶段 2 主体：需求契约、商品理解、自动/显式分组、去重建议、阻断问题、答案回写、显式两阶段重分析、schema 14 迁移。
- 真实桌面主链：原生图片上传 → intake → 分组 → 需求 → 候选理解 → `sku-confirmation`。
- 全模式可用：技能由 Host 全局注册；standard/PTC/Cordis 用原生 `skill`，minimal 等模式用 `load_product_page_designer`。
- local-only 授权语义修复：`privacyAcknowledged` 确认当前会话处理图片；`cloudProcessing` 只授权后续云端图像生成。
- `analyze_agent_products` 暴露完整 candidate Schema，模型不再需要猜测结构。
- Sharp/libvips 全部移入独立图像子进程，Host 父进程不加载原生图像模块。
- Cordis callable-thenable disposer 自死锁修复；图像 runtime lease 泄漏修复。
- 插件管理器真实恢复验证：Host/preset 停用与启用、其他插件安装、探针安装/移除均成功。

### 已完成最小完整 Demo（2026-12-08）

- 本机 ComfyUI + 自编 `xxj-authored-scene-20261208.json`（`product-scene-variants-v2`）跑通三方向真实样张、五维评分与自动选优。
- `plan_agent_delivery` → `start_agent_production` → `complete_agent_production` → `review_agent_assets` → `evaluate_agent_publish_readiness` → `package_agent_assets` 全链跑通并交付完整目录。
- 证据：`dsh-xxj-design-host/.e2e/DEMO_REAL_RUN_20261208.md`；运行目录 `.e2e/demo-2026-12-08T09-32-15-451Z`；任务 `agent_task_f7867430a493b1ac47b64698`，revision 12 / `completed`。

### 尚未完成

- 阶段 3：AI 动态方向与结构化提示词。
- 阶段 4：本地预处理流水线。
- 阶段 5：cloud-only。
- 阶段 6：互补型 mixed。
- 阶段 7：受控自适应工作流。
- 阶段 8：真实全链 E2E、最终复审与后端冻结。
- 阶段 9：前端。
- ZCode 适配层。

## 4. 真实桌面已验与未验

### 已验

- Session：`session-f695ba0b-eecf-4776-9bce-8cbc17236506`
- 任务：`agent_task_90c7b8993ff7fcce35e854ee`
- 结果：revision 4，`sku-confirmation`，understandingRevision 1。
- 源图 ID：`native-upload-1`
- 源图 SHA-256：`66fb0de13f26f438d35986933e10835941697961fc7c6a53d390cb2b45c00475`

### 阶段 2 问答与两阶段重分析

- Session：`session-9994911c-3e43-44e8-bc24-59e291abd673`
- 任务：`agent_task_b272cc568274ee24269ab9a5`
- 结果：revision 7，`sku-confirmation`，understandingRevision 2。
- 第一次 analyze 返回 1 个真实阻断问题；用户在 DSH 问题卡选择“未知，不作材质声明”并提交。
- 已执行 `answers-requested` → `answers-submitted` → `reanalysis-requested` → `analysis-completed`。
- `cloudProcessing=false`、`budgetCny=0`，未调用云端生成。
- 证据：`dsh-xxj-design-host/.e2e/STAGE2_QUESTION_REANALYSIS_ACCEPTANCE_20261208.md`
- 该次验收还验证了：首次 analyze 输出已修复为合法 JSON；`source:"user"` 事实必须绑定已提交答案。

### 历史任务说明

- `agent_task_90c7b8993ff7fcce35e854ee` 无阻断问题，是阶段 2 主链历史证据。
- `agent_task_b03025461b93259842b2fd2b` 与 `agent_task_2245ed27fc4ba4c43dafbc82` 是修复过程中的真实桌面运行，保留为回归和缺陷证据；最终验收以 `agent_task_b272...` 为准。

## 5. 下一步执行顺序

### 第一切片：最小完整 Demo

```text
上传商品图
→ 商品理解
→ 必要提问
→ 回答后两阶段重分析
→ SKU 确认
→ 方向样张
→ 方向选择
→ 素材生成
→ 审查
→ 完整文件夹交付
```

先用本机 ComfyUI 路径，不做真实云调用。若 ComfyUI 未启动或未授权，只报告阻塞，不自动启动、不安装模型或节点。

当前 Demo 进度（2026-12-08）：

- 已在 `agent_task_b272cc568274ee24269ab9a5` 上完成上传、理解、阻断问答、答案提交、两阶段重分析、SKU 确认，当前 revision 9、phase `direction-sampling`。
- 本机 ComfyUI `127.0.0.1:8188` 未运行，按约束停止，未生成样张、未启动 ComfyUI、未安装模型或节点。
- 该任务在 SKU 确认时使用了 `size:"未知"`、`material:"未知"` 占位值。已新增 `placeholder-attribute-value` 门禁，后续任务不得再用未知占位值确认必填 SKU 属性；该已确认任务只能作为链路证据，不应作为最终可发布 Demo。
- 恢复 Demo 时需新建任务，用户明确提供尺寸/材质（或接受保守不写），并在 ComfyUI 可用后继续方向样张、选择、生产、审查和目录交付。

### Demo 完成后

- 集中全量回归与独立代码/安全复审。
- 检查取消、重试、崩溃恢复、并发和失败证据保留。
- 真实 DSH Desktop 验收。
- 更新文档并重冻基线。

## 6. 最近的关键修复，避免回退

1. **不要 `await` Cordis disposer 本身。** `ctx.tools.register()`、`skills.registerProvider()`、`systemPrompt.section()`、`connection.fetch.register()` 返回 callable thenable；错误 await 会立即注销并造成卸载自死锁。统一使用 `dsh-xxj-design-host/lifecycle.js`。
2. **Host 父进程不要导入 Sharp。** 所有图像操作走 `src/image-runtime/` 独立子进程。
3. **local-only 不要等于禁止商品理解。** 只禁止后续云端生图，当前会话分析应可继续。
4. **candidate 是严格 Schema。** 五个顶层数组必须齐全：`observations`、`facts`、`grouping`、`conflicts`、`questions`；不得自行填写 requirements、model、source、哈希或答案 revision。
5. **技能不能只挂在专用 preset。** canonical skill 由 Host 全局提供；专用 preset 只是标准模式增强版。
6. **不要修改冻结 GUI。** 前端阶段尚未开始。
7. **阻断分支不得输出空的 `categoryProfile`。** 首次 analyze 只记录 understanding 时没有 profile；输出必须省略该字段，否则 DSH 会判定 `value is not lossless JSON`。
8. **用户事实必须有答案证据。** `source:"user"` 的 fact 必须带 `answer:<questionId>`，且值等于已提交答案；没有答案不得写入。
9. **提问只用 `ask_agent_user_once`。** 超时已提高到 30 分钟；不要改用通用 `ask_user_question`，否则答案无法进入任务状态。
10. **SKU 必填属性不得用占位值。** `未知`、`未提供`、`unknown` 等不能通过 `confirm_agent_skus`；未知的尺寸/材质必须先问用户，不能只为了通过分类门禁而写入。
11. **方向评分器已升级 version 3。** `edgeDensity` 在 version 3 中按 `/255` 归一化，边缘项参考线为 0.15；展示指标不再被钳制到 1。version 2 仅用于历史证据复核，不要删除旧公式兼容分支。证据见 `dsh-xxj-design-host/.e2e/DIRECTION_SCORER_V3_20261208.md`。

## 7. 验证与命令

开发中不要默认跑全量。优先：

```bash
cd D:/xxj-design/dsh-xxj-design
node node_modules/typescript/bin/tsc --noEmit --pretty false
node node_modules/typescript/bin/tsc -p tsconfig.build.json --pretty false
node --import ../.dsh-test-loader.mjs --test --test-isolation=none tests/agent-understanding.test.ts
```

```bash
cd D:/xxj-design/dsh-xxj-design-host
node --test --test-isolation=none tests/native-session-flow.test.mjs
node --test tests/lifecycle.test.mjs
```

```bash
cd D:/xxj-design/dsh-xxj-design-preset
npm test
```

当前最近一次离线基线（不是本次切换后重新执行）：

- 核心：566/566，0 fail、0 skip。
- Host：205/205，0 fail、0 skip。
- preset：4/4。
- 基线：`D:/xxj-design/.handoff-final-backend-fixes-20261208.txt`
- 808 文件，零漂移。
- Manifest SHA-256：`181bfa955c45ad468345b625f9617eb6315b8262a38d88cf0504fc4874c29cfb`

## 8. 必须遵守

- 不提交 Git commit。
- 不修改 DSH 安装目录、Sharp 二进制或活动 profile；插件安装/启用走官方管理器。
- 不执行未授权的 ComfyUI、cloud-only、mixed 真实生成。
- 不采集淘宝，不上传或发布。
- 不保存密钥到配置、日志、locale 或文档。
- 不扩大 allowed source roots。
- 不弱化 revision、哈希、签名、readiness、review、package 门禁。
- 最终验收必须回归 DSH Desktop 与已配置真实模型，不用 Web/mock 替代。

## 9. 证据索引

- `dsh-xxj-design-host/.e2e/STAGE2_DESKTOP_NATIVE_ACCEPTANCE_20261208.md`
- `dsh-xxj-design-host/.e2e/LOCAL_ONLY_ANALYSIS_FIX_20261208.md`
- `dsh-xxj-design-host/.e2e/CORDIS_DISPOSER_DEADLOCK_FIX_20261208.md`
- `dsh-xxj-design-host/.e2e/ALL_MODES_SKILL_EVIDENCE.md`
- `dsh-xxj-design-host/.e2e/IMAGE_RUNTIME_ISOLATION_EVIDENCE.md`

## 10. 新模型第一条回复要求

先简要说明：

1. 你读取到的当前阶段与未完成项；
2. 你准备先做哪一个纵向切片；
3. 该切片如何用最轻量的真实冒烟验证。

然后直接开始，不要重新做长篇项目审计，不要先跑全量测试。
