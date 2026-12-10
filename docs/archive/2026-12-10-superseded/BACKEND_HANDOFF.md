# dsh-xxj-design 后端开发交接文档

> 交接基线：2026-12-08。工作区已迁移至 `D:/xxj-design`；本文接续历史 `HANDOFF.md`，但 `HANDOFF.md` 保持原样，不再修改。
> 当前用户指令：取消 GUI 制作；先完成并冻结后端，再由另一个 Agent 单独制作前端。主交互未来以 DSH 会话为中心，侧边栏只作为辅助。
> 统一工作计划见 `D:/xxj-design/WORK_PLAN.md`；本文记录当前状态，不重复维护阶段路线。
> 本文只记录真实存在的信息。未知项明确标注“未知”或“待确认”；不包含任何 API Key、Token、密码或密钥。

## 1. 插件名称与目标

- 核心包：`dsh-xxj-design`
- 宿主包：`dsh-xxj-design-host`
- 产品定位：本地优先、DSH 桌面版“商品页设计师”Agent。
- 核心价值：让顾客快速看懂商品、提炼可信卖点、建立购买信任、降低规格与使用疑虑、形成统一专业有吸引力的商品页，并输出可编辑、可复现、可发布的素材合集。“吸引顾客”不等于保证销量。
- 当前交付形态：只输出完整文件夹，不输出 ZIP。目录包含资产、来源图、交付计划、SKU 矩阵、预览联系表，以及文案、审查、来源、Provider 用量四类证据。
- 当前阶段：阶段 1 真实 DSH 验收已收口；阶段 2 主链已在 DSH Desktop 使用真实模型到达 `sku-confirmation`。技能与工具已改为全模式可用，“商品页设计”preset 保留标准配置作为增强模式；问答、两阶段重分析与全模式桌面复验待完成。
- GUI 状态：用户已取消本轮 GUI 制作，现有 GUI 代码冻结保留，不再继续修改。
- 交互状态：huashu-design 与 dsh-design-studio 的主要交互在 DSH 会话，侧栏只是辅助。xxj-design 尚未实现完整的会话优先交互，该能力属于后续会话集成切片。

## 2. 项目目录和技术栈

### 2.1 目录

| 路径 | 说明 |
| --- | --- |
| `D:/xxj-design/dsh-xxj-design` | 核心包：状态机、契约、Provider、学习、SKU、交付与测试 |
| `D:/xxj-design/dsh-xxj-design-host` | DSH 宿主包：工具注册、状态存储、凭据代理、Provider 路由、发布回执与冻结 GUI |
| `D:/xxj-design/dsh-xxj-design/docs/TECHNICAL_MANUAL.md` | 当前详细技术手册，已按 2026-12-07 后端优先口径更新 |
| `D:/xxj-design/dsh-xxj-design/HANDOFF.md` | 历史交接快照，保持原样，不再修改 |
| `D:/xxj-design/dsh-xxj-design/BACKEND_HANDOFF.md` | 本文，后端 Agent 继续开发的主交接文档 |

### 2.2 技术栈与版本

| 项目 | 当前值 |
| --- | --- |
| 核心包版本 | `0.1.0` |
| 宿主包版本 | `0.1.0` |
| 模块系统 | ESM |
| Node.js | `v26.13.0` |
| npm | `11.20.0` |
| TypeScript | `5.9.3` |
| tsx | `4.20.6` |
| sharp | `0.35.5`（固定于插件私有图像子进程 runtime；DSH Host 父进程不加载 Sharp/libvips） |
| zod | `4.1.12` |
| schemastery | `3.19.0` |
| DSH 版本 | `0.2.2-rc.5`（已从本机安装运行时与官方 CLI 核实） |
| Cordis | `4.1.0` |
| Git | 核心仓库 HEAD=`a15ffd1`；宿主目录不是 Git 仓库 |

### 2.3 已学习的参照插件

| 插件 | 版本 | 已阅读内容 |
| --- | --- | --- |
| huashu-design | `3.5.0` | `SKILL.md`、workflow、experience 等会话优先设计流程 |
| dsh-design-studio | `2.3.0` | README、`cordis.patch.yml`、`lib/tool.js`、`lib/skill.js`、`lib/preset.js`、`skills/ui-design/SKILL.md` |

共同交互模型：preset/persona/skill 驱动会话；一次最多问 2～3 个关键问题；三方向真实预览后等待选择；侧栏点选/标注/样式/滑块以结构化消息回传会话；模型修改前重读当前文件；检查、看稿、还原度对比形成闭环；交付说明极简。

## 3. 插件入口、配置和关键源码

### 3.1 核心包入口与配置

| 路径 | 职责 |
| --- | --- |
| `src/index.ts` | 核心公开导出，含 agent、tools、packageArchive、packageDelivery、packagePreview、packageZip |
| `package.json` | 脚本、依赖、`prepack` 自动构建 |
| `tsconfig.json` / `tsconfig.build.json` | 类型检查与构建配置 |
| `src/agent/interaction.ts` | schema 14 状态机、15 工具对应事件、迁移、completed 冷恢复与完整包验证 |
| `src/agent/taskStateStore.ts` | SQLite 租约、intent/state/head、显式 schema 迁移与同 revision 崩溃恢复 |
| `src/agent/fileAgentTaskStateAnchor.ts` | 单调 JSON 锚点、受控同 revision schema 迁移 |
| `src/agent/publishReadiness.ts` | draft/publish-ready/legacy-unverified、逐资产审核、attempt/资产哈希绑定 |
| `src/agent/packageArchive.ts` | 完整目录成员、evidence、preview、contentsHash、同步/异步验证与 legacy ZIP 兼容 |
| `src/agent/packageDirectory.ts` | 原子目录保留、snapshot 读取、既有目录采纳、清理令牌与 staging 清理 |
| `src/agent/packageDelivery.ts` | directory-only 完整包编排、artifacts/contentsHash、同 revision 恢复与清理 |
| `src/agent/packagePreview.ts` | 从包内资产确定性生成联系表 |
| `src/agent/packageZip.ts` | 旧 ZIP helper 与 cleanup token，仅兼容保留，不进入新交付链 |
| `src/agent/learningProjection.ts` | 学习事件派生、attempt 历史、稳定 ID 与 evidenceHash |
| `src/publish/skuContract.ts` | SKU 候选、确认、矩阵、来源映射与冲突契约 |
| `src/tools/agentReadiness.ts` | `evaluate_agent_publish_readiness` 工具 |
| `src/tools/agentProduction.ts` | 生产、审核、readiness、完整目录打包与失败清理 |
| `src/tools/agentSku.ts` | SKU propose/confirm 工具 |
| `src/tools/index.ts` | 15 个 Agent 工具名称与导出 |

### 3.2 宿主包入口与配置

| 路径 | 职责 |
| --- | --- |
| `index.js` | Cordis 入口、工具/GUI 注册、共享 TaskStore 断言、幂等释放 |
| `host.js` | 配置解析、状态存储、工具闭包、Provider 路由、attempt 目录、pending receipt、显式 v12→v13 迁移入口 |
| `package.json` | 宿主依赖、文件发布清单、client 注册 |
| `cordis.patch.yml` | 当前仅 host 一项；preset/persona/skill 由独立 `dsh-xxj-design-preset` 提供 |
| `tests/host-registration.test.mjs` | 15 工具注册、schema wrapper、生产/回执/恢复回归 |
| `tests/host-sku-e2e.test.mjs` | SKU → 方向 → 交付 → 生产 → 审核 → readiness → 完整目录，以及 review failed → attempt 2 重审 |
| `tests/host-state-path-hardening.test.mjs` | 路径、回执、pending、租约内 revision/phase/attempt 竞态与回滚 |
| `tests/real-comfy-e2e.mjs` | 当前完整交付链真实 ComfyUI 脚本；尚未执行 |
| `client/`、`client.js`、`gui.html` | 冻结 GUI/侧栏代码，本轮不得修改 |

### 3.3 关键契约

- Agent 状态当前为 schema 14；legacy schema 13/12/11/10/9/8/7/6。
- 宿主注册 15 个严格业务工具和 1 个全局技能加载工具；`ctx.xxjDesign.listTools()` 只包含 15 个业务工具。
- `productionAttempt` 与不可变 `attempts` 记录审稿失败历史。
- `production-restarted` 只允许精确的 review-failed 状态恢复，needs-human/generic failed 继续失败关闭。
- 完整目录 manifest 为 `packageFormat='complete-v1'`，包含 `directory`、`previews`、`evidence`、`contentsHash`；不包含 ZIP artifact。
- 普通 load 不自动迁移旧 schema；宿主通过 `ensureCurrentSchema` 提供显式 v12→v13、v13→v14 入口。
- completed 冷恢复只依赖签名状态、receipt、manifest 与目录字节，不读取原始来源图、方向样张、当前或归档 attempt 资产。

## 4. 已完成工作

### 4.1 Agent 自我学习闭环

- 学习库 Outbox、稳定事件 ID、payloadHash、applied 回执、失败恢复与上下文复用已实现。
- 方向、SKU、生产、审核、包事件按商品/类目隔离。
- 自动五维选优只写 weak 证据；显式用户覆盖才写 strong 偏好。
- 旧 completed 迁移为 legacy-unverified，不伪造学习成功。
- 学习切片独立复审 SCOPED GO，P0=0、P1=0；真实宿主未验。

### 4.2 SKU P0

- 新增 `sku-confirmation` 阶段、`propose_agent_skus`、`confirm_agent_skus`。
- 候选稳定 ID、显式确认/拒绝、规格矩阵、源图哈希映射、重复/跨组/非法类目/必填/allowedValues 冲突检测已实现。
- 交付只消费 confirmed SKU 快照，包内包含 `sku-matrix.json`。
- 学习新增 `sku-confirmed` / `sku-corrected`，只作 advisory，不覆盖商品事实。
- SKU 切片独立复审安全核心 SCOPED GO；真实链路未验。

### 4.3 3A 发布就绪门禁

- schema 11 增加 `publishReadiness` 与 `readiness-evaluated`。
- `evaluate_agent_publish_readiness` 强制 checklist、preflight、类目与完整逐资产审核。
- 只有 publish-ready 才可打包或完成；draft/legacy-unverified 拒绝。
- 宿主 reviewer 聚合全部资产报告，failed > needs-human > passed。
- 3A 核心全量 496/475/21/0，宿主逐文件全量 105/104/1/0；失败均为沙箱 spawn EPERM。独立复审 SCOPED GO。

### 4.4 3B 审稿失败多 attempt 修订

- schema 12 增加 `productionAttempt` 与不可变 `attempts`。
- `production-restarted` 归档失败证据并进入新 attempt 全量重生成。
- attempt>=2 使用 `production/<taskId>/attempts/<n>/assets`，幂等键包含 attempt。
- pending receipt、回滚租约、revision/phase/attempt 复核与旧资产保留已实现。
- 学习投影同时保留历史 failed 与当前 passed；readiness 绑定 attempt 与资产哈希。
- v11→v12 显式迁移、FileAnchor 同 revision 受控迁移与崩溃恢复已实现。
- 3B 核心全量 517/496/21/0，宿主逐文件全量 121/120/1/0；独立核心/宿主复审范围化 GO。

### 4.5 3C directory-only 完整目录交付

- 按用户最新口径取消新流程 ZIP 输出，只生成完整文件夹。
- 目录包含资产、来源图、delivery、SKU 矩阵、package-contents、联系表与四类 evidence。
- manifest 增加 `packageFormat='complete-v1'`、`artifacts` 与 `contentsHash`。
- 同步/异步验证、同 revision 采纳旧目录、contentsSchemaVersion、completed 冷恢复与清理令牌失败恢复已实现。
- 第一轮独立复审 NO-GO：P0=4、P1=1、P2=3。P0/P1 修复已落地：
  - completed 冷恢复不再读取原始来源图、方向样张、当前/归档 attempt 资产；
  - 同 revision 重试从目录 snapshot 读取旧时间/entries/contentsHash；
  - legacy contents 按原 manifest schemaVersion 验证；
  - 宿主增加显式 v12→v13 迁移入口；
  - 清理令牌创建失败纳入 staging/目标目录清理。
- 新工作区已修复 applied learning receipt 测试夹具；修复后核心聚焦 93/93、宿主聚焦 55/55 通过。
- 第二轮独立复审新增发现宿主生产 staging 在 cleanup token 创建失败时泄漏；已修复并补回归，复核确认原 P1 关闭。

## 5. 当前正在进行的任务

### 5.1 3C 收口

当前业务失败已清零。`tests/agent-production-execution.test.ts` 通过真实学习库派生 package event、应用投影并生成 signed applied receipt，不再使用 `legacy-unverified` 夹具；产品 `package-created` 门禁未放宽。

第二轮独立复审发现并已关闭 1 个宿主 P1：cleanup token 创建失败时，仅清理本次创建且仍为空的 staging 目录；非空、链接或身份异常继续失败关闭。宿主注册回归现为 20/20。

迁移期间遗漏的 `.e2e/prepare-normalized-source.mjs` 已从历史会话恢复，标准化输出 SHA-256 仍为 `c783d5ee9245b2e8a605e88932c904ed213fb19f5009c47bbf56e204e4dd4cd1`，未修改评分器或阈值。

### 5.2 阶段 2 当前证据

| 范围 | 结果 |
| --- | --- |
| 核心全量 | 566/566/0/0；typecheck/build 通过 |
| Host 全量 | 205/205/0/0；包含完整 requirements→理解→提问→重分析包装器链、全模式技能、local-only Host E2E、Cordis disposer 与 runtime lease 回归 |
| 视觉适配器 | 25/25/0/0 |
| preset | 4/4/0/0；含标准工具保留与 Host canonical skill 契约 |
| 迁移与理解聚焦 | 38/38/0/0；含 v13 durable anchor 崩溃恢复 |
| 独立复审 | 最终 GO，无剩余 P0/P1 |
| 阶段 2 证据 | `dsh-xxj-design-host/.e2e/STAGE2_BACKEND_EVIDENCE.md` |
| 桌面真实模型证据 | `.e2e/STAGE2_DESKTOP_NATIVE_ACCEPTANCE_20261208.md`；Session `session-f695ba0b-eecf-4776-9bce-8cbc17236506`；任务已到达 `sku-confirmation`；全模式复验见 `.e2e/ALL_MODES_SKILL_EVIDENCE.md`；local-only 缺陷与修复见 `.e2e/LOCAL_ONLY_ANALYSIS_FIX_20261208.md`；插件管理器阻塞根因与修复见 `.e2e/CORDIS_DISPOSER_DEADLOCK_FIX_20261208.md` |
| 阶段 2 基线（2026-12-08，历史值） | `D:/xxj-design/.handoff-final-backend-fixes-20261208.txt`；808 文件，含插件管理器真实恢复记录，测后逐文件 SHA-256 核验 |
| 当前基线（2026-12-10 复核） | 核心全量 **589/589**、Host 全量 **212/212**，均 0 fail；核心 typecheck/build 通过；D7 方向/风格接线、用户风格优先级与 scene AI 正向词已回归；评分器 version 3（`edgeDensity` 已归一化，70/80 阈值未降）；最小完整 Demo 已到 `completed` 并交付 `complete-v1` 目录。详见 `.e2e/DEMO_REAL_RUN_20261208.md`、`.e2e/DIRECTION_SCORER_V3_20261208.md` |

桌面真实 Session `session-f695ba0b-eecf-4776-9bce-8cbc17236506` 已验证原生图片上传、intake、分组、需求记录与候选理解，任务 `agent_task_90c7b8993ff7fcce35e854ee` 到达 `sku-confirmation`（revision 4）。验收中发现的 `get_agent_source_images` 输出 Schema 缺陷已修复，原生流程 5/5、Host 全量 188/188 通过。该 Session 的 `agentPreset=standard`，当时 skill 调用失败；现已按用户要求把 canonical skill 迁入 Host 并全局注册，standard/PTC/Cordis 用原生 `skill`，minimal 等模式用 `load_product_page_designer`，不再要求切换模式。“商品页设计”preset 已保留标准模式完整工具与配置，仅追加商品设计职责。本次 `blockingQuestions=[]`，问答、答案回写与两阶段重分析分支尚未在桌面覆盖；全模式桌面复验也未执行，不得标记为完整 E2E 通过。Sharp 冲突已改为长期方案：全部图像操作在独立子进程执行，DSH Host 父进程不加载 Sharp/libvips；私有 runtime、Electron 子进程、零 Sharp 父进程与官方附件保存/读取均验证通过。证据见 `.e2e/STAGE2_DESKTOP_NATIVE_ACCEPTANCE_20261208.md`、`.e2e/IMAGE_RUNTIME_ISOLATION_EVIDENCE.md`。

### 5.3 历史 3C 证据

| 范围 | 结果 |
| --- | --- |
| 新工作区核心 typecheck/build | 通过 |
| 新工作区核心聚焦 | 93/93/0/0 |
| 新工作区宿主聚焦 | 55/55/0/0；新增 P1 修复后 host-registration 20/20 |
| 宿主逐文件全量（P1 修复后） | 123/123/0/0；元数据补齐后 `npm test` 124/124/0/0；含恢复后的 normalized-source 1/1 |
| 核心最终全量 | 538/538/0/0；文件锚点子进程夹具已修复并包含在全量中 |
| 第二轮独立复审 | P0=0；原 P1 已关闭；剩余 production warnings 持久化 P2 与少量 adopt 组合覆盖缺口 |
| 3C 最终基线 | 已重冻：`D:/xxj-design/.handoff-final-baseline-20261207.txt`，482/482 零漂移；manifest 自身哈希在最终验收回复中记录，避免文档自引用 |
| DSH 后端规范切片基线 | 已重冻：`D:/xxj-design/.handoff-backend-baseline-20261207.txt`，484/484 零漂移；manifest 自身哈希在最终验收回复中记录，避免文档自引用 |

### 5.4 当前工作树

- 新工作区：`D:/xxj-design`，原 `D:/dsh工作区` 两个项目保持不动。
- 原核心 Git HEAD：`a15ffd1`；当前复制目录未初始化 Git。
- 宿主目录：不是 Git 仓库，只能靠文件哈希追踪。
- 依赖审计：sharp 与 zod 各 1 个 high 公告；不在本轮擅自升级大版本。

### 5.4 DSH 后端规范与 Host service（2026-12-07）

本轮按“后端优先、前端独立阶段”推进，未修改 GUI 业务与样式。

已完成：

- 14 个工具 Schema 移除 DSH 0.2.2-rc.5 不支持的 `pattern`、`minimum`、`minItems` 与对象型 `additionalProperties`；约束保留在 Zod/业务执行层。
- 14 个工具已通过真实 DSH `assertSupportedJsonSchema` 与空参数拒绝验证。
- 工具显式声明 `isConcurrencySafe: () => false`，执行前检查取消；生产发布与状态保存前增加协作取消检查；方向采样仅未启动时立即取消，已启动操作 drain 并在提交前检查 signal；提交后返回真实结果，不把已提交操作改报为 AbortError。
- 新增 `ctx.xxjDesign` Host service：`listTools/getTool/execute/getTask/getConfig`，由 Host 工具与未来适配层共享；不暴露 storageKey，并脱敏 URL 用户名、密码、query 与 hash。
- Host 初始化失败会关闭已创建的 learningStore/anchor；销毁顺序调整为 GUI → service → tools/storage。
- GUI 依赖注入统一为 `dependencies.hostService`，当前 GUI 尚未消费该 service。
- 新增规范文档：
  - `dsh-xxj-design-host/docs/DSH_PLUGIN_STANDARDS.md`
  - `dsh-xxj-design-host/docs/FRONTEND_BACKEND_BOUNDARY.md`

验证：

- 宿主 `npm test`：128/128/0/0。
- 宿主契约测试：24/24/0/0。
- 核心 typecheck/build：通过。
- 核心最终全量：538/538/0/0；60 秒压力测试改为按剩余时间等待，定向通过并包含在全量中。
- 独立复核：原取消竞态 P1 已关闭，未发现新增 P0/P1；残留 P2 为工具错误联合、GUI volatile Config/configEditor、凭据 modifyRecord 与长同步段取消验证。

工具错误契约切片（2026-12-07）：

- 新增 `dsh-xxj-design-host/errors.js`，通过 DSH `finalizeContent` 输出 `{ok:false,error:{code,message,retryable}}`。
- 优先保留 `result.error.info.code` 与 `result.error.message`；code 仅接受 1～64 位大写安全格式。
- 模型可见错误消息脱敏 URL 凭据、Bearer/Basic/Token、键值秘密、Windows/UNC/POSIX 路径，并限制为 1,000 字符。
- 成功结果渲染上限 65,536 字符，超限返回明确 `truncated` 标记；不改变 canonical value。
- `service.execute` 保留原始错误对象与 DSH 语义，不再吞错或重写；模型调用仍走 DSH pipeline。
- 错误契约 7/7、错误+宿主契约 31/31、宿主全量 133/133 通过；独立复核 SCOPED GO，两个 P1 关闭。
- 保留 P2：service.execute 是 Host 内部 API，不经过 DSH admission/参数/输出校验，不能宣称与 DSH pipeline 完全等价。

配置与凭据规范切片（2026-12-07）：

- 新增 `SettingsConfig`、`settingsRevision`、`settingsInitialized` 三个 volatile 配置；真实 DSH 中 GUI 设置通过 `configEditor.edit()` 写回，旧 `gui-settings.json` 仅作为首次迁移源。
- 默认迁移路径基于 `resolvedConfig.stateDirectory`；旧文件读取复验真实父目录链，拒绝链接、非普通文件和多硬链接。
- 公开 Config 移除 `storageKey`，仅保留内部注入、环境变量和 state 密钥文件回退，既有任务可继续解密。
- 云凭据使用 `credentialKey('dsh-xxj-design-host','cloud-api-key')`，通过 `readRecord/describeRecord/modifyRecord/deleteRecord` 管理；UI 描述不回显秘密。
- 旧设置与旧密钥首次读取时迁移；`modifyRecord(current => current ?? newRecord)` 保证不覆盖已有或并发更新的新密钥。
- 无 `configEditor` 的隔离环境继续使用文件后端和旧引用兼容；record 模式拒绝任意引用，并修复空引用与已有凭据的状态分裂。
- 配置/凭据跨存储保存失败不再补偿回写，避免覆盖并发更新；保留现场并返回 `STATE_UNKNOWN`。
- 迁移与配置测试 7/7、配置+凭据+宿主聚焦 58/58、宿主全量 142/142、核心全量 538/538 通过；独立复核确认 P0 关闭。
- 残留 P1：凭据已迁移但配置尚未保存时退出，下次会安全重复迁移；真实 local credential provider 的跨进程并发用例仍待补。

阶段 1 真实 DSH 宿主验收（2026-12-07）：

- 通过官方插件管理器安装并启用 Host 与 preset；详情页均显示“运行中”。
- 真实 desktop Session `session-b847fd82-a053-459d-99db-bfaa1998fe3d` 验证 `xxj-design` preset、商品页设计师 persona、`product-page-designer` skill 和 14 个业务工具全部可见，`ask_user_question` 可见。
- 真实 GUI 保存设置后，活动 profile 写入 `settingsRevision: 1`、`settingsInitialized: true`、`mode: local`、`selectedProvider: comfyui`，证明 `configEditor` volatile 写回生效。
- 真实 `@deepseek-ai/dsh-credentials-local` 提供方隔离测试通过 set/read、migrate 不覆盖、rotate、describe 脱敏与 clear；四进程并发写入通过。
- 隔离 Web profile 的工具探针在标准、PTC、Cordis 三模式均调用成功；PTC 通过 `run_code` 嵌套调用。工具结果 `isError:false`，最终凭据 cleared。
- 提问提交、跳过、放弃整组问题通过；提问等待阶段没有“停止生成”按钮，模型生成中的停止路径未单独验证。
- 真实参数错误修复：`intake_agent_images({})` 最初被误报为 `INTERNAL_ERROR`，已在 `errors.js` 增加 DSH 纯文本参数错误识别；修复后返回 `INVALID_INPUT`。`ask_user_question({})` 返回 DSH `ToolArgsError / INVALID_ARGS`。
- 临时探针已通过官方插件管理器从 desktop profile 卸载，dependency 与 bundle 条目均移除。
- 最终离线回归：核心 538/538、Host 144/144、preset 3/3、错误+探针 13/13，均 0 skip；核心 typecheck 通过。
- 证据：`dsh-xxj-design-host/.e2e/STAGE1_DSH_EVIDENCE.md`。
- 边界：真实 ComfyUI、cloud-only、云端 Provider、互补型 mixed 与完整生产 E2E 仍未执行；模型生成中的停止路径未单独验证。

后续后端规范整改：

- 评估 timeout-policy 与长同步段的取消边界；
- 完成真实 DSH 安装、preset Session 和 ComfyUI E2E。

### 5.5 云端执行策略调整（2026-12-07）

用户明确：

- cloud-only 正式提上日程；
- mixed 改为本地与云端互补，而不是失败替换；
- 本地负责商品提取、蒙版、提示词编写等预处理；
- 云端负责最终成品图生成；
- 本地继续承担后处理、质检、文字层、安全区和交付；
- 云端失败默认暂停/失败关闭，不静默切回本地生成；
- 旧 mixed fallback 仅作为历史实现保留，待新流水线替代。

下一阶段顺序：

1. 清理文档与 skill 的过期状态；
2. 完成真实 DSH 安装、preset Session、14 工具与 configEditor/credential 验收；
3. 实现本地预处理流水线；
4. 实现 cloud-only 最终生成；
5. 将 mixed 重构为“本地预处理→云端生成→本地后处理”；
6. 执行真实 ComfyUI/云端/DSH 全链 E2E、独立复审与基线冻结；
7. 后端冻结后再进入前端开发。

## 6. 尚未开始的工作

| 工作 | 状态 |
| --- | --- |
| 3C 业务失败清零 | 已完成 |
| 3C 核心全量、宿主全量复跑 | 已完成：核心 538/538，宿主逐文件 123/123，均 0 skip |
| 3C 第二轮独立复审 | P0=0，原 P1 已关闭；剩余 P2 与覆盖缺口已留档 |
| 3C 最终源码/宿主/dist/文档基线重冻 | 已完成；最新 config 基线 489/489 零漂移，后续文档变更需再次重冻 |
| 当前版本真实 ComfyUI E2E | 未执行；历史 N=1 证据早于完整交付计划层，不能替代 |
| DSH 会话发现并调用 14 工具的真实 E2E | 已发现并验证 14 工具；标准/PTC/Cordis 探针调用通过，完整业务生产 E2E 未执行 |
| 会话优先 preset/persona/skill | 已新增并真实安装；desktop Session 验证 preset、persona、skill 与工具发现通过 |
| 三方向会话选择、侧栏结构化回传、会话内审核修订 | 未实现 |
| 自动去重、身份冲突识别、阻断聚合、答案后重分析/重规划 | 部分实现，P1 |
| 自适应工作流 | planned，正式保留；运行时仍回退固定工作流 |
| cloud-only 最终生成 | 已提上正式日程，未实现；本地预处理/后处理保留，云端负责最终成品图 |
| mixed 互补流水线 | 已确定目标架构，待重构；本地预处理→云端最终生成→本地后处理/质检，禁止静默 fallback |
| 真实 mixed 云验收 | 未授权、未执行 |
| 真实淘宝采集、千牛上传/平台发布 | 未实现 |
| GUI/前端制作 | 已取消本轮范围，由另一个 Agent 未来单独完成 |

## 7. 当前问题、复现步骤与日志

### 7.1 已修复业务失败

原 `Package creation requires an applied learning receipt` 已定位为测试夹具缺少真实 applied 回执，而非产品缺陷。修复后定向 5/5 通过。

复现与回归命令：

```bash
cd D:/xxj-design/dsh-xxj-design
node node_modules/typescript/bin/tsc --noEmit --pretty false
node --import ../.dsh-test-loader.mjs --test --test-isolation=none tests/agent-production-execution.test.ts
```

第二轮复审新增的宿主 staging cleanup-token P1 已修复；token 创建失败时仅清理确认空的本次 staging，非空或身份异常保留并报错。对应 host-registration 回归通过。

### 7.2 沙箱环境失败

核心与宿主历史全量中反复出现：

```text
Error: spawn EPERM
spawnSync D:\Node\node.exe EPERM
```

这些失败来自沙箱禁止测试 runner/子进程或 `npm pack`，不是产品断言失败，但也不能算通过。当前使用单进程 loader 绕行：

```text
D:/xxj-design/.dsh-test-loader.mjs
```

### 7.3 第一轮 3C 复审问题与状态

| 级别 | 问题 | 当前状态 |
| --- | --- | --- |
| P0 | completed/同租约恢复验包前读取原始来源图、方向样张、当前/归档资产 | 已修：completed 冷恢复改为签名状态+receipt+manifest+目录字节 |
| P0 | 同 revision 采用旧目录却用新 now/entries 派生 manifest | 已修：目录 snapshot 读取原 createdAt/entries/contentsHash |
| P0 | v12 完成包迁移 schema 13 后 contents 按当前 schema 重建 | 已修：contentsSchemaVersion 绑定原 manifest schema |
| P0 | 宿主无 v12→v13 显式迁移入口 | 已修：`schemaVersion` + `migrateV12Task` wrapper |
| P1 | 阶段 2 视觉调用后未复验快照/原图 | 已修：适配器返回后复验，再接受理解结果；增加快照篡改回归 |
| P1 | 直接状态 API 可绕过显式重分析 | 已修：替换理解必须绑定当前 revision 的 reanalysis-requested；历史答案 revision 必须严格增长 |
| P1 | duplicateOf 可能进入下游但未真正排除 | 已修：提交态拒绝 duplicateOf/exclude-duplicate；只保留去重建议并显式重新分组 |
| P1 | 视觉适配器返回后取消仍可能提交 | 已修：返回后与提交前检查 signal；增加取消回归 |
| P2 | 宿主缺 schema 13→14 迁移入口 | 已修：ensureCurrentSchema 增加 migrateV13Task，并覆盖 durable anchor 崩溃恢复 |
| P1 | 真实宿主同步 `Agent.model.current()` 被当作 Promise | 已修：通过 `Promise.resolve().then()` 兼容同步/异步；增加回归 |
| P1（环境） | DSH 自带 `sharp-win32-x64` 原生模块 `ERR_DLOPEN_FAILED`，附件保存失败 | 已修：全部图像操作移入独立子进程，Host 父进程零 Sharp/libvips；桌面原生上传与主链理解通过，证据见 `.e2e/IMAGE_RUNTIME_ISOLATION_EVIDENCE.md` |
| P1 | cleanup token 创建失败泄漏 staging/空目标目录 | 已修：令牌创建纳入清理路径并补测试 |
| P2 | complete wrapper 丢 warnings | 待确认/待第二轮复审 |
| P2 | 同步 artifact 验证双读 TOCTOU | 待确认/待第二轮复审 |
| P2 | `buildAgentPackageManifest(complete=true)` 曾返回 legacy shape | 已修：返回 complete-v1，待复审确认 |

## 8. 已尝试但失败的方案及结果

| 方案 | 结果 | 结论 |
| --- | --- | --- |
| 新交付链同时输出目录 + ZIP | 用户明确取消：“不需要输出zip压缩包功能，直接输出文件夹” | 改为 directory-only；ZIP helper 仅兼容保留 |
| 用 tsx 运行核心测试 | esbuild `spawn EPERM`，测试未执行 | 改用现有 `.dsh-test-loader.mjs` 单进程 loader |
| 默认 `node --test tests/*.test.ts` | 62 个文件均在启动阶段 spawn EPERM | 环境失败，不计回归 |
| PowerShell 逐文件调用 node 并捕获输出 | 命名管道访问拒绝 | 环境失败，不计回归 |
| legacy signed v8 测试复用 complete 目录 | 额外 complete 成员导致 legacy 验证失败 | 改为独立 legacy-package 目录与 legacy manifest |
| 测试夹具 producer 只返回 assets | complete-v1 正确拒绝缺少 execution evidence | 夹具补 `localProductionOutputForTest`，未放宽产品契约 |
| ZIP cleanup token 在临时硬链接删除前签发 | nlink 从 2 变 1，后续清理误报篡改 | 改为删除临时链接后再签发 token；新流程已不使用 ZIP |
| 仅在测试 helper 中合成 assetReports | 状态 transition 仍用原 review 复验而失败 | 改为在签署的 review 状态中显式提供完整逐资产报告 |

## 9. 下一步开发计划

1. 阶段 1 已完成独立复审与基线冻结；模型生成中的停止路径作为明确未覆盖边界保留。
2. 阶段 2 主链已在 DSH Desktop 使用真实模型到达 `sku-confirmation`；问答与两阶段重分析分支待桌面复验。
3. 历史 3C 复跑记录（已完成）：
   - `agent-production-execution`
   - `agent-package-complete`
   - `agent-e2e`
   - `agent-state-migration`
   - `agent-learning-integration`
   - 核心单进程全量
3. 重跑宿主逐文件全量，重点确认 `host-registration`、`host-sku-e2e`、`host-state-path-hardening`。
4. 进行第二轮 3C 独立复审，逐项确认第一轮 P0/P1 已关闭，并裁决剩余 P2。
5. 重冻 3C 最终源码、宿主、dist 与文档基线，更新 `.sha256`，完成测后零漂移。
6. 执行当前版本真实 ComfyUI E2E：intake → SKU → 方向 → delivery → production → review → readiness → 完整目录 → learning receipt。
7. 在 standard 与 minimal 模式补全模式技能加载复验，并覆盖阶段 2 桌面问答与两阶段重分析 E2E，确认 15 个 Agent 工具完整理解链；云处理须有明确授权。
8. 后端冻结后，前端 Agent 按会话优先模型单独实施；现有 GUI 代码只作历史参考，不复用为验收基线。
9. 再推进阶段 3 动态方向/提示词、后续预处理、cloud-only 与互补型 mixed；真实 mixed 云必须另行授权。

## 10. 构建、测试和调试命令

### 10.1 核心

```bash
cd D:/xxj-design/dsh-xxj-design
npm run typecheck
npm run build
npm test
npm run check
```

当前沙箱推荐：

```bash
node node_modules/typescript/bin/tsc --noEmit --pretty false
node node_modules/typescript/bin/tsc -p tsconfig.build.json --pretty false
node --import ../.dsh-test-loader.mjs --test --test-isolation=none tests/*.test.ts
```

定向：

```bash
node --import ../.dsh-test-loader.mjs --test --test-isolation=none tests/agent-production-execution.test.ts
node --import ../.dsh-test-loader.mjs --test --test-isolation=none tests/agent-package-complete.test.ts
node --import ../.dsh-test-loader.mjs --test --test-isolation=none tests/agent-e2e.test.ts
node --import ../.dsh-test-loader.mjs --test --test-isolation=none tests/agent-state-migration.test.ts
node --import ../.dsh-test-loader.mjs --test --test-isolation=none tests/agent-learning-integration.test.ts
```

### 10.2 宿主

```bash
cd D:/xxj-design/dsh-xxj-design-host
node --check host.js
node --check gui-service.js
node --test --test-isolation=none tests/host-registration.test.mjs
node --test --test-isolation=none tests/host-sku-e2e.test.mjs
node --test --test-isolation=none tests/host-state-path-hardening.test.mjs
```

逐文件全量：

```bash
status=0
for file in tests/*.test.mjs; do
  echo "=== $file ==="
  node --test --test-isolation=none "$file" || status=1
done
exit $status
```

### 10.3 基线核验

使用 PowerShell 读取 manifest 并逐文件计算 SHA-256。当前历史基线：

- `.handoff-final-baseline-78.txt`：3A/3B 完成时点
- `.handoff-delivery-package-baseline.txt`：3C 起点 13 文件

3C 修复后文件已漂移，必须重新冻结最终清单；不得用旧清单宣称当前树零漂移。

## 11. 验收标准

### 11.1 后端完成标准

- 3C 业务失败清零；核心全量与宿主逐文件全量无业务断言失败。
- 沙箱 spawn EPERM 单独披露，不冒充通过，也不掩盖为产品缺陷。
- 3C 第二轮独立复审 P0=0、P1=0；P2 有明确边界。
- 重冻完整源码、宿主、dist 与文档基线，测前/测后零漂移。
- 当前版本真实 ComfyUI E2E 覆盖完整交付链与学习回执。
- DSH 会话能发现并调用全部 15 个 Agent 工具。
- 新交付链只输出完整文件夹，不输出 ZIP。
- completed 冷恢复不依赖原始商品图、方向样张或 attempt 资产。
- 同 revision 重试采纳同一目录身份、时间戳、成员与 contentsHash。
- v12→v13 只通过显式迁移入口，普通 load 不自动迁移。

### 11.2 交互验收标准（未来前端/会话阶段）

- 主交互在 DSH 会话，侧栏只做辅助。
- 一次最多问 2～3 个关键问题。
- 三方向真实预览后等待用户明确选择。
- 审核失败在会话中展示原因与修订建议，并进入新 attempt。
- 侧栏点选/标注/样式/滑块以结构化消息回传会话。
- 模型修改前重读当前文件/状态，完成后执行检查与看稿。
- 交付说明极简，只给路径、摘要、未决项与下一步。
- 不显示假任务、假进度、假通过；危险动作有确认与回滚。

## 12. 必须特别注意的约束与未提交修改

- 不得修改或删除 `D:/xxj-design/dsh-xxj-design/HANDOFF.md`；它是历史交接快照。原 `D:/dsh工作区` 项目也保持不动。
- 过时文件优先归档，不直接删除；当前分类见 `docs/FILE_LIFECYCLE.md`，历史归档仍位于 `D:/dsh工作区/.archive/dsh-xxj-design/`。
- 本轮取消 GUI 制作，不得修改 `dsh-xxj-design-host/client/`、`client.js`、`gui.html` 或 GUI 写 API。
- 后端与前端分开制作；前端由另一个 Agent 完成，后端也不得替前端提前实现 GUI。
- 宿主目录不是 Git 仓库，零漂移只能靠文件哈希。
- 核心仓库有大量未提交修改；不得执行 git commit、reset、clean 或覆盖他人工作。
- 不得把 planned、mock、历史证据、静态 SCOPED GO、GUI 200/401 或旧版本 E2E 写成当前完成。
- 真实 mixed 云调用必须另行取得明确授权，并确认预算、隐私与网关。
- 不得在文档、日志或交接中写入 API Key、Token、密码或密钥。
- 普通 load 不得自动迁移旧 schema；迁移必须显式并精确匹配 revision/stateHash/anchor。
- 不得弱化签名、revision、hash、readiness、review 或 package 门禁来让测试通过。
- 沙箱 `spawn EPERM` 与命名管道拒绝是环境失败，必须单独披露。
- 任何冻结文件变化都会使旧 GO 失效；必须重冻、重跑并独立复审。

## 13. 当前证据摘要

| 项目 | 当前证据 |
| --- | --- |
| 核心 Git HEAD | `a15ffd1` |
| 核心工作树 | 58 项：36 modified、22 untracked |
| 宿主 Git | 非 Git 仓库 |
| 3A | 核心 496/475/21/0；宿主 105/104/1/0；SCOPED GO |
| 3B | 核心 517/496/21/0；宿主 121/120/1/0；核心/宿主范围化 GO |
| 3C 修复后宿主聚焦 | 55/55/0/0 |
| 3C 修复后核心聚焦 | 115/113/2/0；1 业务失败 + 1 npm pack EPERM |
| 3C 第一轮复审 | NO-GO，P0=4/P1=1/P2=3 |
| 3C P0/P1 修复 | 已落地，待第二轮复审 |
| 3C 最终基线 | 未重冻 |
| 真实 ComfyUI E2E | 未执行 |
| DSH 会话真实工具 E2E | 未执行 |
| GUI | 已取消本轮制作，代码冻结 |
| 运行中 job | 无 |
