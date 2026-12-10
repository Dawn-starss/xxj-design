# dsh-xxj-design 开发交接文档

> 生成时间：2026-12-06 23:15（Asia/Shanghai）
> 本文用于迁移到其他 Agent 平台后继续开发。内容只记录当前工作区、会话和工具结果中可确认的事实；未知项已明确标注。
> 本文不是最终验收证明，不能把代码/离线证据、mock、历史证据或范围化 GO 外推为真实生产验收。

---

## 1. 插件名称与目标

- 核心包：`dsh-xxj-design`，版本 `0.1.0`，`private: true`，ESM。
- 宿主包：`dsh-xxj-design-host`，版本 `0.1.0`，`private: true`，ESM。
- 产品定位：本地优先、DSH 桌面版“商品页设计师”Agent，不是单纯生图工具，也不是淘宝采集工具。
- 核心价值：让顾客快速看懂商品、提炼可信卖点、建立购买信任、降低规格与使用疑虑，形成统一、专业、有吸引力的商品页，并输出可编辑、可复现、可发布的素材合集。“吸引顾客”不等于保证销量。
- 目标：实现本地优先、Provider 中立的商品页设计师 Agent，覆盖：
  - 1～N 张源图 intake、商品分组、事实分析、类目发布 Schema、属性确认；
  - SKU 候选/确认/规格矩阵/来源映射/冲突检测；
  - 三方向真实样张、确定性五维评分与自动选优；
  - 完整商品页交付计划、生产、结构化逐资产审查；
  - 发布就绪门禁、审稿失败后的全量生产修订与多 attempt 证据归档；
  - 本地学习库、Outbox 投影、回执、失败恢复与上下文复用；
  - 完整交付**文件夹**（目录、联系表、证据、manifest、内容哈希）；
  - 后续当前版本真实 ComfyUI / DSH 桌面 E2E。
- 当前用户明确口径：**不需要 ZIP 输出，直接输出文件夹**。旧 ZIP helper 仅保留兼容，不进入新交付链。
- 交互方向：参照 huashu-design 与 dsh-design-studio，主交互发生在 DSH 会话，侧边栏只作辅助；当前插件尚未实现完整会话优先交互。
- GUI 当前暂停修改；真实 mixed/cloud 调用必须另行取得明确授权。

---

## 2. 项目目录和技术栈

### 2.1 目录

| 目录 | 用途 |
|---|---|
| `D:/dsh工作区/dsh-xxj-design` | 核心 TypeScript 库、CLI、工具工厂、测试、构建产物 |
| `D:/dsh工作区/dsh-xxj-design-host` | Cordis/DSH 宿主包、工具注册、GUI/API 接线、宿主测试 |
| `D:/dsh工作区/dsh-xxj-design-HANDOFF.md` | 工作区级历史交接文档 |
| `D:/dsh工作区/.handoff-final-baseline-78.txt` | 3A/3B 完成时点的 78 文件冻结基线 |
| `D:/dsh工作区/.handoff-final-dist-sha256-readiness.txt` | 3A/3B dist 哈希清单 |
| `D:/dsh工作区/.handoff-delivery-package-scope.md` | 3C directory-only 范围与验收口径 |
| `D:/dsh工作区/.handoff-delivery-package-baseline.txt` | 3C 起始 13 文件基线 |
| `D:/dsh工作区/.dsh-test-loader.mjs` | 沙箱内替代 tsx/esbuild 的临时 TypeScript loader，**不在项目仓库内** |

### 2.2 技术栈

- TypeScript `5.9.3`，目标 `ES2022`，`NodeNext`，严格模式，`noUncheckedIndexedAccess`，`exactOptionalPropertyTypes`。
- Node.js `v26.13.0`；npm `11.20.0`。
- 核心依赖：`sharp ^0.34.5`、`zod 4.1.12`。
- 开发依赖：`tsx 4.20.6`、`@types/node 24.10.1`。
- 宿主依赖：`@deepseek-ai/schemastery 3.19.0`（peer `^3.19.0`）。
- 本地存储：`node:sqlite`。
- 宿主：Cordis `apply(ctx, config, dependencies)` 插件入口，plain JavaScript + 原生浏览器 client。
- Provider：Fake、Sharp、ComfyUI、Cloud/Seedream、Routed；默认本地，云调用双授权。

### 2.3 版本信息

- 核心/宿主包版本：`0.1.0`。
- DSH 运行时版本：**未知**。当前 shell 中 `dsh` 命令不存在；运行中的 Web GUI 为 `http://127.0.0.1:50033`。
- DSH 插件 SDK 版本：**未知**；仅能确认宿主使用 `@deepseek-ai/schemastery 3.19.0`。
- pnpm：当前环境不可用；不要假设存在。

---

## 3. 插件入口、配置和关键源码

### 3.1 核心包

- 入口：`dsh-xxj-design/src/index.ts`
- CLI：`dsh-xxj-design/src/cli.ts`
- 工具入口：`dsh-xxj-design/src/tools/index.ts`
- 构建配置：`dsh-xxj-design/tsconfig.json`、`dsh-xxj-design/tsconfig.build.json`
- 包配置：`dsh-xxj-design/package.json`
- 产物入口：`dsh-xxj-design/dist/index.js`、`dsh-xxj-design/dist/tools/index.js`

关键源码：

| 文件 | 职责 |
|---|---|
| `src/agent/interaction.ts` | Agent schema13 状态机、事件、迁移、readiness/attempt/complete package 验证 |
| `src/agent/taskStateStore.ts` | 签名状态、原子写、revision 锚点、显式迁移、崩溃恢复 |
| `src/agent/fileAgentTaskStateAnchor.ts` | 跨进程单调 revision 锚点、受控同 revision schema 迁移 |
| `src/agent/learningProjection.ts` | 方向/SKU/生产/审稿/包事件投影，多 attempt 历史证据 |
| `src/learning/agentLearning.ts` | Agent 学习库、Outbox、回执与上下文 |
| `src/agent/publishReadiness.ts` | draft / publish-ready / legacy-unverified 契约 |
| `src/publish/skuContract.ts` | SKU 候选、确认、矩阵、冲突与来源映射 |
| `src/agent/packageArchive.ts` | legacy/complete 包成员、证据、预览、同步/异步验证 |
| `src/agent/packageDirectory.ts` | 目录原子发布、父链安全、已有目录采纳 |
| `src/agent/packageDelivery.ts` | directory-only 完整包编排与按 token 清理 |
| `src/agent/packagePreview.ts` | 联系表生成 |
| `src/agent/packageZip.ts` | 旧 ZIP helper，仅兼容保留 |
| `src/tools/agentProduction.ts` | start/complete/review/package 工具工厂 |
| `src/tools/agentReadiness.ts` | `evaluate_agent_publish_readiness` |
| `src/tools/agentSku.ts` | SKU propose/confirm 工具 |
| `src/providers/comfyProvider.ts` | 本机 ComfyUI Provider |

当前核心常量：

- `AGENT_TASK_SCHEMA_VERSION = 13`
- `AGENT_DELIVERY_PACKAGE_STATE_SCHEMA_VERSION = 12`
- `AGENT_PRODUCTION_ATTEMPT_STATE_SCHEMA_VERSION = 11`
- 历史 schema 支持：6/7/8/9/10/11/12 → 13 的显式迁移。

### 3.2 宿主包

- 插件入口：`dsh-xxj-design-host/index.js`
- 工具注册与宿主逻辑：`dsh-xxj-design-host/host.js`
- Cordis patch：`dsh-xxj-design-host/cordis.patch.yml`
- 宿主配置：`dsh-xxj-design-host/package.json`
- GUI/API：`client/gui-server.js`、`client/gui.html`、`client/app.js`、`client/detail-view.js`、`client/create-view.js`
- GUI 页面设置：`client/page-settings.json`
- 真实 ComfyUI E2E 脚本：`tests/real-comfy-e2e.mjs`

宿主配置项（`index.js`）：

- `stateDirectory`
- `outputDirectory`
- `packageDirectory`
- `workflowPath`
- `comfyBaseUrl`（默认 `http://127.0.0.1:8188`）
- `categoryId`
- `storageKey`
- `allowedSourceRoots`
- `guiEnabled`

宿主当前注册 14 个 Agent 工具，包括 intake、analysis、SKU propose/confirm、direction sampling、delivery、questions、production start/complete、review、readiness、package。

---

## 4. 已完成工作

### 4.1 学习闭环

- 学习库 Outbox、稳定事件 ID、payloadHash、applied-only 上下文。
- Agent schema9 时期完成学习回执、方向/SKU/生产/审稿/包事件投影。
- 失败恢复、pending/failed 重试、孤儿事件对账、产品/类目隔离。
- 自动五维选优只写 weak 证据；显式用户覆盖才写 strong 偏好。
- 旧 completed 状态迁移为 `legacy-unverified`，不伪造学习成功。

### 4.2 SKU P0

- `sku-confirmation` 阶段、`propose_agent_skus` / `confirm_agent_skus`。
- 稳定 candidateKey/skuId、confirmed-only delivery、`sku-matrix.json`。
- 重复规格、同源多 SKU、跨组/未知候选、非法类目、必填/allowedValues 冲突检测。
- SKU 学习事件不污染方向偏好。

### 4.3 3A 发布就绪门禁

- schema11、`evaluate_agent_publish_readiness`。
- `draft` / `publish-ready` / `legacy-unverified`。
- checklist、preflight、review、逐资产报告、evidenceHash/reportHash。
- 非 passed 聚合审核必须覆盖全部计划资产；缺失、重复、未知报告 fail-closed。
- package 前强制 publish-ready。
- 独立复审：P0=0、P1=0；剩余 P2 为 draft readiness 恢复出口/提示不足，已留档。

### 4.4 3B 审稿失败修订

- schema12、`productionAttempt`、不可变 `attempts`。
- `production-restarted` 仅允许：
  - `phase=failed`
  - `failure.code=review-failed`
  - `review.status=failed`
  - 存在 productionRun 与非空 assets
- 全量重生成，不做部分资产重做。
- 失败 attempt 的 productionRun、assets、review、failure、delivery 状态与证据哈希完整归档。
- 宿主 attempt 目录、幂等键、pending receipt、租约内 revision/phase/attempt 校验。
- readiness 绑定 productionAttempt + assetHashes。
- 冷恢复逐 attempt 校验归档资产字节。
- v11→v12 显式迁移；受控同 revision schema 迁移支持真实 FileAnchor。
- 独立核心/宿主复审：P0=0、P1=0；仅测试加固 P2。

### 4.5 3C 已完成的主要实现（尚未最终收口）

- schema13、`packageFormat: 'complete-v1'`。
- directory-only 完整包：
  - `assets/`
  - `sources/`
  - `delivery.json`
  - `sku-matrix.json`
  - `package-contents.json`
  - 联系表
  - `copy.json`
  - `review.json`
  - `source-manifest.json`
  - `provider-usage.json`
- manifest artifacts：
  - `directory`
  - `previews`
  - `evidence`
  - `contentsHash`
- 同步验证目录/元数据/哈希；异步从包内资产重建联系表并逐字节比较。
- package-created 与冷恢复均按 complete-v1 验证。
- 旧 ZIP helper 保留，但 `package_agent_assets` 不再产生 ZIP。
- v12→v13 显式迁移保持 revision。

### 4.6 参照插件学习结论：会话优先交互

已实际读取本机 huashu-design `3.5.0` 与 dsh-design-studio `2.3.0` 的 skill、workflow、tool、preset 与相关文档，确认两者的主交互都不是传统 GUI，而是 DSH 会话：

- 通过 preset/persona/skill 设定角色、工作流程与输出规范；
- 会话一次只问最多 2～3 个关键问题，避免长表单；
- 方向阶段给出真实预览与推荐理由，等待用户明确选择后再继续；
- 审核阶段在会话中展示问题、原因与修订建议，用户确认后进入新 attempt；
- 侧栏只用于点选、标注、样式/滑块等结构化上下文回传，不承担完整业务流程；
- 模型在每次修改前重读当前文件/状态，完成后执行检查、看稿与还原度对比；
- 交付说明极简，只给路径、内容摘要、未决项与下一步。

当前 `dsh-xxj-design-host` 仅注册工具与 client，尚无 preset/persona/skill，也没有三方向选择、侧栏标注回传、会话内审核修订等结构化消息；侧栏仍为只读工作台。因此会话优先交互属于后续独立切片，不得标记为已完成。

交互语言口径：用户侧交互、提问、报告与 GUI 文案以中文为主；图像场景、灯光、构图与正负向提示词使用英文；中文用于本地文字叠加与报告；代码、JSON 与 Provider 标识使用英文。

---

## 5. 当前正在进行的任务

### 5.1 3C 最终收口

当前状态：

1. directory-only 完整包主实现已完成；用户已明确取消 ZIP 输出。
2. `package-complete-review` 第一轮复审提出 4 个 P0、1 个 P1、3 个 P2；恢复/迁移修复已落地，但尚未复审关闭。
3. 最新 `tsc --noEmit` 与 `tsc -p tsconfig.build.json` 均通过。
4. 最新宿主聚焦回归：55/55 通过。
5. 最新核心聚焦回归：115 tests / 113 pass / 2 fail：
   - 1 个业务失败：`Package creation requires an applied learning receipt`，位于 `tests/agent-production-execution.test.ts:195`，尚未修复；
   - 1 个环境失败：`npm pack` 触发 `spawnSync D:\Node\node.exe EPERM`。
6. 恢复修复后的核心全量、宿主全量尚未重跑。
7. README、SKILL、技术手册、HANDOFF、宿主 README 尚需按最终结果同步。
8. 最终基线尚未重冻；预计在旧 78 文件基础上增加：
   - `src/agent/packageDelivery.ts`
   - `src/agent/packagePreview.ts`
   - `tests/agent-package-complete.test.ts`
   - 最终预计 **81 文件**，但尚未生成/核验最终 manifest。

### 5.2 最近已修复问题

`tests/agent-learning-integration.test.ts` 的 legacy signed v8 测试此前失败：

```text
ZodError: [
  { "path": ["packageManifest","schemaVersion"],
    "message": "Complete package manifests require the current task schema" },
  { "path": ["packageManifest","artifacts","directory","path"],
    "message": "Complete package directory must match the manifest package path" },
  { "path": ["packageManifest","artifacts","directory","treeHash"],
    "message": "Complete package directory hash must match the manifest package hash" },
  { "path": ["packageManifest","packagePath"],
    "message": "Package manifest path must match the completed package path" }
]
at migrateAgentTaskStateFromV8 (src/agent/interaction.ts:2063)
```

根因：legacy 夹具从 complete-v1 状态继承 `packageFormat`、`artifacts`、`contentsHash`，且 top-level `packagePath` 与 legacy manifest 路径不一致。

修复：

- 从 legacy manifest 与 legacy unsigned state 删除 complete-v1 字段；
- 使用独立 `legacy-package` 目录；
- 同步设置 `legacyUnsigned.packagePath = legacyPackagePath`；
- 用 legacy 成员构建并验证目录。

当前结果：

- legacy 定向测试：`1/1` 通过；
- `agent-learning-integration.test.ts`：`13/13` 通过，duration `41784.3992ms`。

### 5.3 当前未闭合项

- `tests/agent-production-execution.test.ts:195` 仍有 1 个业务失败：`Package creation requires an applied learning receipt`。
- 恢复修复后的核心全量、宿主全量尚未重跑。
- 第一轮复审 P0/P1 的修复尚未获得独立复审关闭。
- 3C 文档与最终 81 文件基线尚未冻结。
- 当前版本真实 ComfyUI / DSH 桌面 E2E 尚未执行。
- 真实 mixed/cloud 未授权，未执行。

### 5.4 第一轮独立复审结论（2026-12-06，修复前）

`package-complete-review` 第一轮返回 **NO-GO**：当时 3C 有 4 个 P0、1 个 P1、3 个 P2。以下为修复前证据；后续修复状态见本节末尾。第一轮范围化 GO 仅限“全新 schema13、原文件始终存在、首次打包成功、无崩溃/同 revision 重试、不涉及 v12→v13 迁移、不验完成态冷恢复”的边界。

#### P0

1. **完成态冷恢复/同租约恢复仍依赖原始文件**
   - `src/agent/interaction.ts:2265–2359` 在验包前无条件读取原始来源图、方向样张、当前资产和失败 attempt 资产。
   - 包内虽有来源图和资产，但恢复路径未从包内字节重建引用。
   - 最小修复：完成态恢复以签名状态、learning receipt、manifest、目录/contentsHash/成员校验为准，跳过原路径 I/O；需要时从包内成员重建。同租约恢复先识别已存在完整包。

2. **同 revision 重试采用旧目录时使用新 `now`**
   - `src/agent/packageDelivery.ts:45–94` 采用已存在目录，却从本次新建 entries 派生 artifacts/contentsHash，并传新 `now`。
   - 目录已发布但状态保存失败后，重试会用新 `createdAt/contentsHash` 验旧字节。
   - 最小修复：目标目录存在时先读取并验证磁盘 `package-contents.json`，使用其 `createdAt`、entries、contentsHash 和成员构建 manifest；仅目录不存在时用新 `now`。

3. **v12 正常 `publish-ready` 完成包迁移到 schema13 后无法复验**
   - `src/agent/packageArchive.ts:90–115` 旧包 contents schema 默认取当前状态 schema；legacy 验包按当前状态重建并逐字节比较。
   - v12→v13 迁移保留旧 manifest/readiness，但 contents 期望从 12 变 13。
   - 最小修复：legacy 包 contents schema 绑定 manifest/原包 schema，而不是迁移后的当前状态 schema；补正常 publish-ready v12 completed 原包不重写的 ZIP/目录迁移测试。

4. **宿主没有 v12→v13 迁移入口**
   - 显式迁移方法存在：`src/agent/taskStateStore.ts:642–669`。
   - 普通 load 拒绝非 schema13 anchor：`src/agent/taskStateStore.ts:869–890`。
   - 宿主直接注册打包工具，无迁移 hook：`dsh-xxj-design-host/host.js:1172–1183`、`:1305`。
   - 最小修复：在宿主/生产工具加载前提供显式迁移入口，复用精确 head/anchor/hash 校验；不要在普通 load 自动迁移。

#### P1

1. **清理令牌创建失败会泄漏 staging，并可能毒化目标目录**
   - `src/agent/packageDirectory.ts:264–269`、`:297` staging 创建后令牌创建在 `try` 之前。
   - `:303–309` 目标目录 mkdir 后设 `reservedByThisCall=true`，随后创建目标令牌；失败时 catch 因无 token 保留空目录。
   - 重试进入采用分支后读取不存在的 `package-contents.json`。
   - 最小修复：把令牌创建纳入 `try/finally`；失败时仅清理本次新建且身份已确认的 staging/空 reservation；补 mkdtemp/mkdir 成功后令牌创建失败的注入测试。

#### P2

- complete wrapper 丢弃目录 warnings：`packageDelivery.ts:92` 固定传 `[]`，应透传 `directoryManifest.warnings ?? []`。
- 同步 artifact 验证存在双读 TOCTOU：`packageArchive.ts:841–860` 先验树再重读 descriptors，应从同一字节快照验证 treeHash、成员哈希、contentsHash 和 descriptors。
- 导出的 `buildAgentPackageManifest(complete=true)` 仍返回 legacy manifest：`interaction.ts:1873–1900` 的 `complete` 只控制验证，不改变返回 shape；应返回 complete-v1 manifest，或改为内部/明确 legacy 命名。

复审确认非问题：完整成员集合、联系表确定性、manifest/contentsHash 绑定、失败不 completed、新交付链无 ZIP 泄漏、lease/fence/CAS 与清理令牌身份复核总体扎实。

#### 修复状态（截至 2026-12-06 23:15）

- P0-1 完成态冷恢复：已修改 `restoreAgentTaskState`，先验签/receipt/manifest/包内字节，再跳过原 source、direction sample、当前/归档 attempt 资产读取；非 completed 保留原文件校验。
- P0-2 同 revision 采纳旧目录：已增加目录 snapshot，`packageDelivery` 使用磁盘 `createdAt/entries` 构建 artifacts 与 complete manifest；warnings 透传。
- P0-3 legacy contents schema：builder/verifier 增加 `contentsSchemaVersion`；legacy completed 按原 `manifest.schemaVersion` 验证，避免 v12 包迁移后按 schema13 重建。
- P0-4 宿主迁移入口：核心新增 `FileAgentTaskStateStore.schemaVersion(taskId)`；宿主新增 `ensureCurrentSchema/loadTaskForTool`，仅 schema12 显式迁移后 load，普通 load 不自动迁移。
- P1 清理令牌失败泄漏：staging/reservation token 创建纳入 `try`；失败时仅清理可确认身份的空目录，否则保留并聚合报错；已补注入测试。
- P2：warnings 透传、同步 artifact 单读 snapshot、`buildAgentPackageManifest(complete=true)` 返回真正 complete-v1 已由实现代理报告落地，待独立复审确认。
- 上述修复已通过 typecheck/build 与宿主聚焦 55/55；核心聚焦仍有 1 个业务失败（见 7.2），且恢复修复后的独立复审尚未执行。因此当前仍为 **NO-GO**。

---

## 6. 尚未开始的工作

- 当前版本真实 ComfyUI E2E：
  - 完整 intake → 分析 → SKU → 方向 → delivery → production → review failed/restart → review passed → readiness → directory package；
  - 必须覆盖真实 Provider、真实文件、真实宿主工具分派。
- DSH 桌面重载与 renderer/认证 API/Peer/Connection Provider 验收。
- 会话优先交互集成：preset/persona/skill、三方向会话选择、侧栏结构化回传、会话内审核修订与工具发现；当前均未实现。
- GUI 写操作当前暂停；未来前端由另一个 Agent 在会话优先模型下单独完成。
- 真实平台发布、上传、回滚。
- 真实 mixed/cloud 调用（需另行明确授权）。
- 自适应工作流正式目标、自我学习闭环中的剩余 P0 能力（按历史文档记录仍未完成）。
- 部分资产重生成、needs-human 裁决、producer 失败原因注入、成本预算、旧 attempt 资产自动清理（3B 明确 P1 延后）。

---

## 7. 当前问题、复现步骤与日志

### 7.1 沙箱环境限制（非产品缺陷）

当前沙箱中：

- `tsx --test` 触发 esbuild `spawn EPERM`；
- Node test runner 默认 isolation 触发 `Error: spawn EPERM`；
- 通过 PowerShell 捕获逐文件 node 输出可能触发命名管道拒绝：
  - `Access to the path '\\.\pipe\LOCAL\dotnet_...' is denied`
- `npm pack` 可能触发 `spawnSync ... EPERM`。

已验证可用的绕行：

```bash
node --import ../.dsh-test-loader.mjs --test --test-isolation=none tests/<file>.test.ts
```

核心全量：

```bash
node --import ../.dsh-test-loader.mjs --test --test-isolation=none tests/*.test.ts
```

宿主逐文件：

```bash
status=0
for file in tests/*.test.mjs; do
  echo "=== $file ==="
  node --test --test-isolation=none "$file" || status=1
done
exit $status
```

注意：单进程全量存在跨文件 DOM/原型污染风险；必须结合逐文件结果判断。

### 7.2 最近业务失败（已修复）

- 现象：complete package 验证在 package-created / cold restore 阶段按 legacy 成员校验，报：
  - `Package directory entries do not match the agent task assets`
- 修复：两处验证调用显式传 `complete=true`。
- 现象：ZIP cleanup token 在临时硬链接删除前签发，nlink 从 2 变 1，报：
  - `Agent complete package ZIP changed after its cleanup token was issued`
- 修复：先删除临时硬链接，再签发 token。当前 directory-only 已不再走 ZIP 交付链。
- 现象：旧测试 producer 只返回 assets，无 execution evidence，报：
  - `Complete package requires production execution evidence`
- 修复：测试 helper `localProductionOutputForTest(assets)` 返回 assets + local/comfyui execution routes；未放宽产品契约。
- 现象：legacy signed v8 夹具继承 complete-v1 字段，触发第 5.2 节 ZodError。
- 修复：见第 5.2 节，当前 13/13 通过。
- 当前未修复业务失败：`tests/agent-production-execution.test.ts:195` 调用 `transitionAgentTask(..., { type: 'package-created', ... })` 时报：
  ```text
  Error: Package creation requires an applied learning receipt
      at transitionAgentTask (src/agent/interaction.ts:1740:23)
  ```
  复现命令：
  ```bash
  cd D:/dsh工作区/dsh-xxj-design
  node --import ../.dsh-test-loader.mjs --test --test-isolation=none tests/agent-production-execution.test.ts
  ```
  初步判断：新增 complete-v1 冷恢复测试夹具在 package-created 前未生成/注入 applied learning receipt；需确认是夹具遗漏还是产品路径缺回执，不得直接放宽门禁。

### 7.3 最新日志与待收集项

- 恢复修复后 typecheck/build：通过（job `bash-a4f03f8fcfec4af6`，exit 0）。
- 恢复修复后核心聚焦：115 tests / 113 pass / 2 fail（job `bash-e9a3ef1582604d5b`）；业务失败见 7.2，另一项为 npm pack `spawnSync ... EPERM`。
- 恢复修复后宿主聚焦：55/55 通过（job `bash-4b9d9b9610c04dd7`）。
- 恢复修复后的核心全量、宿主全量：尚未重跑。
- `package-complete-review` 对恢复修复的复审：尚未执行。
- 最终 81 文件基线核验日志：尚未生成。

---

## 8. 已尝试但失败的方案及结果

| 方案 | 结果 | 结论 |
|---|---|---|
| 最初实现目录 + ZIP 双产物 | 用户明确不需要 ZIP | 已改为 directory-only；ZIP helper 仅兼容 |
| complete-v1 包验证未传 complete 标志 | package-created/cold restore 误按 legacy 校验 | 已修复 |
| ZIP 发布前签发 cleanup token | nlink 变化导致清理失败 | 已调整签发顺序；当前 ZIP 不在交付链 |
| 旧测试 producer 仅返回 assets | complete-v1 正确拒绝缺 execution evidence | 用测试 helper 补真实形状，未弱化契约 |
| legacy 测试复用 complete 目录/字段 | 额外 complete 成员与 schema 校验失败 | 改独立 legacy 目录并清除 complete 字段 |
| packaging 阶段强制要求已有 readiness | review→packaging 被 schema 拒绝 | 改为仅 completed 强制 readiness，package 前仍 fail-closed |
| review passed 但不提供逐资产报告 | 严格 readiness 契约拒绝 | 测试夹具补完整 passed assetReports |
| 仅 helper 合成 readiness 报告 | transition 用原 review 复验仍失败 | 改为签署 review 状态本身包含完整报告 |
| 默认 `tsx --test` / test isolation | 沙箱 spawn EPERM，0 执行 | 使用临时 loader + 单进程 |
| PowerShell 逐文件捕获 node 输出 | 命名管道拒绝 | 改用 Bash 循环直接执行 |
| 3B 同 revision 迁移严格 schema +1 | 旧 v6–v11 直接迁移到当前 schema 失败 | 改为任意旧 schema 受控迁移，仍要求 base/revision/hash 精确匹配 |

---

## 9. 下一步开发计划

### P0：完成 3C directory-only 收口

1. 先修复 `tests/agent-production-execution.test.ts:195` 的 `Package creation requires an applied learning receipt`：
   - 确认是测试夹具缺少 applied receipt，还是 complete-v1 package-created 路径缺少回执；
   - 若是夹具问题，补齐真实学习回执；若是产品问题，修复投影/回执链；
   - 不得通过放宽 package-created 门禁解决。
2. 重跑核心聚焦与全量：
   ```bash
   cd D:/dsh工作区/dsh-xxj-design
   node node_modules/typescript/bin/tsc --noEmit --pretty false
   node node_modules/typescript/bin/tsc -p tsconfig.build.json --pretty false
   node --import ../.dsh-test-loader.mjs --test --test-isolation=none tests/*.test.ts
   ```
3. 重跑宿主全量：
   ```bash
   cd D:/dsh工作区/dsh-xxj-design-host
   status=0
   for file in tests/*.test.mjs; do
     node --test --test-isolation=none "$file" || status=1
   done
   exit $status
   ```
4. 请 `package-complete-review` 对恢复修复做第二轮只读复审；P0/P1 必须为 0 才能范围化 GO。
5. 同步文档：
   - `dsh-xxj-design/README.md`
   - `dsh-xxj-design/SKILL.md`
   - `dsh-xxj-design/docs/TECHNICAL_MANUAL.md`
   - `dsh-xxj-design-HANDOFF.md`
   - `dsh-xxj-design-host/README.md`
6. 生成最终 81 文件基线与 dist 清单，逐项零漂移核验。
7. 更新 `.handoff-delivery-package-scope.md` 的完成状态与未验边界。

### P0：真实 ComfyUI / 桌面 E2E

仅在 3C 收口后推进：

1. 确认本机 ComfyUI 已由用户启动，不自动安装/启动服务。
2. 运行 `dsh-xxj-design-host/tests/real-comfy-e2e.mjs`，覆盖完整 directory-only 链路。
3. 记录真实 Provider 调用、资产哈希、审核、readiness、包成员与恢复证据。
4. 真实桌面重载、renderer、认证 API、Peer、工具发现另行验收。
5. 真实 mixed/cloud 必须再次取得明确授权。

### P1：会话优先交互集成（后端冻结后）

1. 新增 preset/persona/skill，把角色、工作流程、提问节奏与输出规范固化到 DSH 会话。
2. 会话一次最多问 2～3 个关键问题；方向阶段给出真实预览并等待用户明确选择。
3. 侧栏仅承担点选、标注、样式/滑块等结构化上下文回传，不另建状态源。
4. 审核失败在会话中展示原因与修订建议，确认后调用现有 `start_agent_production` 进入新 attempt。
5. 模型修改前重读当前文件/状态；完成后执行检查、看稿与还原度对比。
6. 交付说明只给路径、摘要、未决项与下一步；不得显示假任务、假进度或假通过。

---

## 10. 构建、测试和调试命令

### 10.1 核心

```bash
cd D:/dsh工作区/dsh-xxj-design

npm run typecheck
npm run build
npm test

# 沙箱推荐
node node_modules/typescript/bin/tsc --noEmit --pretty false
node node_modules/typescript/bin/tsc -p tsconfig.build.json --pretty false
node --import ../.dsh-test-loader.mjs --test --test-isolation=none tests/*.test.ts

# 定向
node --import ../.dsh-test-loader.mjs --test --test-isolation=none tests/agent-package-complete.test.ts
node --import ../.dsh-test-loader.mjs --test --test-isolation=none tests/agent-e2e.test.ts
node --import ../.dsh-test-loader.mjs --test --test-isolation=none tests/agent-state-migration.test.ts
node --import ../.dsh-test-loader.mjs --test --test-isolation=none tests/agent-learning-integration.test.ts
node --import ../.dsh-test-loader.mjs --test --test-isolation=none tests/agent-publish-readiness.test.ts
node --import ../.dsh-test-loader.mjs --test --test-isolation=none tests/agent-production-execution.test.ts
node --import ../.dsh-test-loader.mjs --test --test-isolation=none tests/package-contract.test.ts
```

### 10.2 宿主

```bash
cd D:/dsh工作区/dsh-xxj-design-host

node --check host.js
node --check index.js
node --check gui-service.js
node --test --test-isolation=none tests/host-registration.test.mjs
node --test --test-isolation=none tests/host-sku-e2e.test.mjs
node --test --test-isolation=none tests/host-state-path-hardening.test.mjs
```

### 10.3 CLI

```bash
cd D:/dsh工作区/dsh-xxj-design
npm run cli -- --help
```

### 10.4 真实 ComfyUI E2E

```bash
cd D:/dsh工作区/dsh-xxj-design-host
node tests/real-comfy-e2e.mjs
```

前置条件：本机 ComfyUI 已运行、工作流/模型已由用户确认、输出目录已配置。当前未执行，不代表通过。

---

## 11. 验收标准

### 11.1 代码/离线

- `tsc --noEmit` 通过。
- `tsc -p tsconfig.build.json` 通过。
- 核心全量无业务断言失败；沙箱 spawn EPERM 必须逐项披露，不能算通过。
- 宿主全量无业务断言失败；环境失败单独披露。
- 3C 完整包测试覆盖：
  - 目录成员完整；
  - contact sheet 可从包内资产重建；
  - 四类 evidence 形状正确；
  - manifest/contentsHash 绑定；
  - package-created 与 cold restore 复验；
  - 篡改成员/哈希/预览失败关闭；
  - 已有目录只采纳不覆盖；
  - 失败不进入 completed；
  - 不产生 ZIP。
- 独立复审 P0=0、P1=0。
- 最终基线逐项零漂移。

### 11.2 真实环境

- 当前版本真实 ComfyUI E2E 通过。
- DSH 桌面重载、renderer、认证 API、Peer、工具发现通过。
- 真实 mixed/cloud 仅在明确授权后验收。
- 未完成前不得写“生产验收通过”。

---

## 12. 必须特别注意的约束与未提交修改

### 12.1 约束

- GUI 当前暂停修改；GUI 连接状态不是插件核心缺陷或阻塞。
- 主交互必须保持 DSH 会话优先、侧栏辅助；不得把只读侧栏当作完整交互，也不得绕过后端工具与 TaskStore 另建状态源。
- 不执行 `git commit`。
- 不自动启动、安装或修改 ComfyUI 服务、节点、模型。
- 不采集淘宝、不自动上传或发布。
- 真实 mixed/cloud 必须另行明确授权。
- 不把 planned、mock、历史证据、helper 存在、测试计数写成完整能力。
- 不弱化断言、不删除拒绝路径、不吞错、不篡改 manifest。
- 旧契约原样接受，不补字段；别名与原始字节哈希按契约解析。
- 清理 token 必须核验 canonical parent、dev/ino、nlink、size、sha256；未知结果保留。
- 归档失败证据前不得清状态；不重复投影、不删除已应用证据。
- 宿主不是 Git 仓库，零漂移只能依赖文件哈希/manifest。

### 12.2 未提交修改

核心仓库：

- Git 根：`D:/dsh工作区/dsh-xxj-design`
- 当前 HEAD：`a15ffd1 snapshot: pre-sidebar workbench baseline`
- `git status --porcelain` 共 56 项：
  - 36 个已跟踪修改；
  - 20 个未跟踪文件（包含本 `HANDOFF.md`）。
- 3C 关键未跟踪文件：
  - `src/agent/packageDelivery.ts`
  - `src/agent/packagePreview.ts`
  - `tests/agent-package-complete.test.ts`
- 其他重要未跟踪文件：
  - `src/agent/learningProjection.ts`
  - `src/agent/publishReadiness.ts`
  - `src/learning/agentLearning.ts`
  - `src/publish/skuContract.ts`
  - `src/tools/agentReadiness.ts`
  - `src/tools/agentSku.ts`
  - 对应学习/SKU/readiness/package 测试。
- `dist/` 已重建，但通常被 Git 忽略；其他 Agent 接手后应先 build。

宿主仓库：

- `D:/dsh工作区/dsh-xxj-design-host` **不是 Git 仓库**。
- 当前有未提交/未跟踪的宿主实现与测试修改，至少包括：
  - `host.js`
  - `tests/host-registration.test.mjs`
  - `tests/host-sku-e2e.test.mjs`
  - `tests/host-state-path-hardening.test.mjs`
  - `tests/real-comfy-e2e.mjs`
- 不要用 Git 状态判断宿主零漂移。

### 12.3 基线状态

- 3A/3B 完成时点：
  - `.handoff-final-baseline-78.txt`：78/78，manifest
    `f477e0e7657177403894dce65746cf514dca0f949e5e6a5c4ff6609034bf8950`
  - `.handoff-final-dist-sha256-readiness.txt`：24/24，manifest
    `a3ca6205e7e4ca09bafea19a3b3ef467e2cea7b4105e6bb9ac3d9e1a564d763b`
- 3C 起始基线：
  - `.handoff-delivery-package-baseline.txt`：13/13，manifest
    `d1df481a47cf51e90d5d4ed4583db726a50e717dee849da0fc668024013a7751`
- 3C 修改后，上述 78 文件基线已过期；最终 81 文件基线尚未生成。

---

## 13. 当前证据摘要

| 范围 | 结果 | 边界 |
|---|---|---|
| 3B 核心全量 | 517 tests / 496 pass / 21 fail | 21 均为沙箱 spawn/spawnSync EPERM 或直接断言 |
| 3B 宿主逐文件全量 | 121 / 120 / 1 | 1 为 normalized-source spawn EPERM |
| 3C directory-only 聚焦（恢复修复前） | 46 / 45 / 1 | 1 为 npm pack spawnSync EPERM |
| 3C 宿主聚焦（恢复修复前） | 54 / 54 | 通过 |
| 恢复修复后 typecheck/build | 通过 | job `bash-a4f03f8fcfec4af6` |
| 恢复修复后核心聚焦 | 115 / 113 / 2 | 1 个业务失败 + 1 个 npm pack spawnSync EPERM |
| 恢复修复后宿主聚焦 | 55 / 55 | 通过，job `bash-4b9d9b9610c04dd7` |
| package-complete | 9 / 9 | 通过 |
| agent-e2e | 10 / 10 | 通过 |
| package-parent-chain | 22 / 22 | 通过 |
| state-migration | 27 / 27 | 通过 |
| production-execution（最新聚焦） | 4 / 3 / 1 | 业务失败：`Package creation requires an applied learning receipt` |
| publish-readiness | 19 / 19 | 通过 |
| learning-integration（最新） | 13 / 13 | 通过 |
| package-contract | 23 / 24 | 1 为 npm pack spawnSync EPERM |
| 3C 第一轮独立复审 | NO-GO | 4 个 P0、1 个 P1、3 个 P2；修复已落地，待复审 |
| 真实 ComfyUI / 桌面 E2E | 未执行 | 不得声称通过 |
