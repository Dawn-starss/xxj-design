# xxj-design 插件单次 Bug 检查报告

> 检查日期：2026-12-13  
> 检查基线：Git `9e12575`，工作区初始无未提交变更  
> 报告性质：保留历史只读代码审查与问题证据，并记录后续修复、离线测试及有限 Desktop 验收进展；不等同于完整生产验收报告
> 计数口径：**16 项已确认 Bug、4 项高概率 Bug、4 项潜在缺陷、3 项架构设计问题、4 项技术债务、5 项优化建议**。相同根因引发的现象不重复计数。

## 后续修复进展（2026-12-16）

| 范围 | 进展 |
| --- | --- |
| 任务身份与删除（首轮实现） | 每次导入生成独立任务 ID，保留旧确定性 ID 读取和迁移兼容；原生附件 staging 按导入实例隔离；增加带明确确认、revision、租约、签名校验与 tombstone 的删除协议，并限制为清理可验证归属任务的受控文件。 |
| 离线验证（首轮实现时） | 首轮统计：核心全量测试 749 项中 748 通过、0 失败、1 跳过；Host 全量 320/320 通过；定向核心租约测试 111/111、附件/provenance/GUI 上传测试 49/49、preset 4/4 通过；核心 typecheck、build 与 `git diff --check` 通过。当前 staging ownership 后续验证见下节。 |
| Desktop 验收 | 2026-12-16 在 DSH 内置“标准模式”的真实 `xxj-design` 会话中完成任务隔离与删除验收。`intake_agent_images`、`get_agent_source_images`、`delete_agent_task` 均实际调用成功；同一原生附件和相同要求生成两个不同 taskId，两个专用任务均返回 `status=deleted`，删除后源图只读复核为 `NOT_FOUND`。本轮关闭云处理且预算为 0，不涵盖图像生成或全链交付。 |

### 标准模式任务隔离与删除实测（2026-12-16）

- 会话使用 DSH 内置“标准模式”，位于 `xxj-design` 工作区。
- 两次均使用本会话原生附件 `AF97F115CA8296CA03ED3CDBB73E45C4.jpg` 和相同要求“帮我做一张淘宝商品主图”。界面显示两次 source hash 相同，为 `sha256:a1f8ca0e...f9540`。
- 第一次创建 `agent_task_e63ea23e455ca19a55eec2ec`，revision 0、phase `intake`、1 张源图。初次删除调用在 120 秒后返回 `TOOL_TIMEOUT`，只读复核确认任务仍存在。随后重试返回 `status=deleted`，只读调用 `get_agent_source_images` 返回 `NOT_FOUND`。
- 第二次创建 `agent_task_5b66947bd28ce8f8f561e1a0`，revision 0、phase `intake`、1 张源图，来源目录为新的 session-source。其 taskId 与第一次不同。删除返回 `status=deleted`，随后 `get_agent_source_images` 返回 `NOT_FOUND`。
- 删除结果报告已移除 native source copies、native provenance 和 native staging provenance。因生产暂存目录所有权无法验证，删除流程按 fail-closed 行为保留该目录，并延后清理相应任务状态 JSON。
- 删除后的定向只读核验显示，两项任务各自的 `.deleted.json` 与 `.tombstone.json` 一致；保留的任务状态 JSON 原始 SHA-256 与 tombstone 的 `deletedFromStateHash` 一致，`.head.json` 也匹配。`.anchor.json` 为 revision 1，符合 revision 0 删除后推进高水位的设计，其 hash 与 `agentTaskDeletionHighWaterRecord` 计算结果一致（`dsh-xxj-design/src/agent/taskStateStore.ts:68-91`；回归断言位于 `dsh-xxj-design/tests/task-state-deletion.test.ts:335-349`）。
- 输出目录中的 `.agent-production-staging-LNorvw` 创建于 `2026-12-12T14:08:32Z`，早于这两项测试任务，包含 14 个 PNG、共 17,670,651 字节。当时 production staging 的所有权 token 只保存在进程内，异常退出后无法可靠归属；删除逻辑因此保留该目录并延后清理状态 JSON（当时实现见 `dsh-xxj-design-host/host.js` 的 staging 创建/清理与 `dsh-xxj-design/src/agent/taskStateStore.ts:1694-1714`）。该目录没有被归因到本轮测试任务，也未读取图像内容或执行清理。
- 本轮 `cloudProcessing=false`、`budgetCny=0`，没有发起图像生成。实测覆盖标准模式下三个 Host 全局工具的可调用性、同图同要求任务隔离和删除后的不可访问性，不代表真实图像生成、审稿、publish-ready 或完整交付验收。

## 崩溃后 production staging 所有权恢复（2026-12-16）

- 新建 staging 在生成前写入位于受控 state 子目录的 HMAC 签名 ownership receipt，绑定 taskId、productionAttempt、runId、创建 revision、owner、state/output root 身份、收据目录身份及 staging 目录 cleanup token。签名复用核心 `signCanonicalPayload` / `verifyCanonicalPayloadSignature`，并从核心包入口导出。
- 删除恢复仅凭有效签名 receipt 与记录的文件系统身份清理对应任务目录；持有独占 task deletion lease 后验证任务无活动操作，因此不以裸 PID 存活判断阻塞恢复（避免同进程 PID 或 PID 重用造成永久阻塞）。收据损坏、绑定/身份不匹配、未知 legacy staging 仍 fail-closed 保留。扫描其他任务的 task-scoped staging 不再阻塞本任务删除。
- Host polish 状态改为每次生产本地持有；生产输出验证失败或 polish 后处理中断时尝试清理 staging。核心失败回调传入 taskId/attempt，重复 discard 对已移除 staging 幂等，空输出也可通过签名收据定位清理。收据临时文件采用独占硬链接发布，不覆盖已存在目标；删除 staging 目录后才删除归属收据，便于失败重试。发布收据写入中断则保留可回滚身份或安全回滚资产与收据。
- 离线回归：核心生产定向测试 59/59、Host 删除与生产定向测试 50/50 通过；Host 全量 325/325 通过。核心全量测试 749 项中 748 通过、0 失败、1 跳过；跳过项为构建后私有 Sharp 子进程运行测试。核心 `npm run typecheck`、`npm run build`、Host `node --check` 与 `git diff --check` 通过。
- 本次为实现与离线测试记录；不代表额外 Desktop 验收，也没有清理历史 `.agent-production-staging-LNorvw` 目录。

原审查基线与问题证据保留在下文。此前的图像运行时、文案、Timeline 修复进展及 2026-12-14 全链验收记录如下。

| 范围 | 进展 |
| --- | --- |
| 图像运行时 | 白底角色执行保守的边缘连通背景分割，稀疏碎片蒙版 fail-closed；分割在初次前景覆盖率低于既有 2% 门槛时，按边界颜色离散度限制背景漂移后重试；provided mask 同时兼容真实 alpha 蒙版与旧的全不透明 RGB/RGBA 黑白蒙版；白底输入统一转 sRGB RGBA，覆盖灰度和 CMYK。 |
| 文案与 provenance | Host 只向模型提供 high-confidence、非 inferred/reference、无需确认事实；title 别名只在无歧义时归一；adapter 失败原因与完整 SalesCopyPlan 来源写入签名交付状态；用户补充事实改变后不会复用预览 fallback。 |
| Timeline | canonical skill 明确 Timeline 只作摘要，production/package 只有在审核、readiness、manifest 条件真实完成后才可置 done。 |
| 离线验证 | 核心定向回归 42/42 通过，Host 新增交付集成 2/2 通过，Host 全量再次验证 270/270 通过；最新分割与迁移补充回归 30/30 通过；核心全量测试 702 项中 701 通过、0 失败、1 跳过；核心 typecheck、build、`git diff --check` 通过。 |
| 临时文件 | 本任务创建的真实白底预览目录已清理，未修改 `D:/dsh工作区`、DSH 安装、Sharp 二进制或活动 profile。 |

Desktop 官方插件管理器已由用户操作完成重载，用户报告无报错。截图显示 `dsh-xxj-design-host` 启用，插件版本标记为 `v0.1.0`。该版本号不包含工作区修订标识，最新源码是否完整加载仍待真实新任务验证。工作台已连接，并可验证读取部分历史任务，另有两个历史任务无法读取。只读诊断确认其 schema、head/anchor 哈希、源图、样张与资产均完整，阻断发生在历史方向样张 `issues` 与当前确定性评分器结果不一致，原因是旧记录包含现已移除的重复通用提示 `realism is below 70`；未读取密钥或修改任务状态，因此不能据此推断 HMAC 签名有效。插件已有默认数据、输出与打包目录位于用户 `.dsh/data`，可用于不修改 `D:/dsh工作区` 的新会话验收。新 DSH 会话已通过原生附件提交原图和全链验收请求。会话模型 `tokenrhythm` 首轮返回 502 EOF，自动重试 5 次后失败；之后模型切换为 `Hy4 flash · WorkBuddy` 并完成只读调查。当前任务 `agent_task_7976df0405c9578f71b76395` revision 16 使用 `taobao`、`cloudProcessing=false`、预算 0，现有记录显示它已完成商品理解、SKU、三方向采样、文案和 3 项本地生产资产，但这是既有失败任务，不是本次新生产验收。审核为 `failed / needs-human`：detail-story 边缘污染 35.5%（门槛 35%）、两轮打磨未接受，仍报告零售吊卡、非佩戴场景和右侧裁切；main-square 边缘污染 37.9%；white-background 仅验证白画布与尺寸，平台白底合规仍待人工复核。没有 publish-ready 记录或交付包。任务树正确显示 5/8 完成、3 项阻塞（62.5%），未将 production/package 标为完成。ComfyUI 已在本机运行并返回 HTTP 200，本轮未启动或安装 ComfyUI、节点或模型。新的 intake 被 5 个不同 sessionId 的原生 provenance 记录拦截；未删除或修改来源状态文件以绕过保护。当前未执行新生产，也未获用户对人工审核、跨会话状态清理或受控生产重试的明确选择。真实端到端验收未通过，debug 阶段保持开启。

D2-OUT 暂不启动，路线图要求的 OCR 白名单、主色偏移、禁用元素和未确认 Logo 输出侧检测仍待 Desktop 验收完成后开发。检测只告警或阻断，不自动修补。

## 后续修复进展（2026-12-14）

原审查基线与问题证据保留在下文。后续修复在工作区完成，验收进展如下。

| 范围 | 进展 |
| --- | --- |
| XXJ-BUG-0001 | Host 使用签名任务级 CNY 预算账本，跨资产、重试、attempt 与 polish 共享额度。请求前预留，可信实际费用结算，未知结果占用上界。实际费用突破配置上界会持久阻断后续云请求。 |
| XXJ-BUG-0002～0004、0008、0012 | 每商品方向轮次、blocked 重试 receipt/学习投影、逐资产审核完整性与聚合一致性、预检按 assetId 绑定、生产路由唯一覆盖均已修复。 |
| XXJ-BUG-0005～0007 | 图像子进程按代际管理 pending，安装取消传给包管理器，dispose 等待安装启动结束并在 spawn 前检查关闭状态。 |
| XXJ-BUG-0009～0011 | 原生已存在任务补齐来源证明，拒绝混合来源输入，用户答案成功保存后才消费凭证。 |
| XXJ-BUG-0013～0016 | 错误密钥保留 intent，乱序快照保持 current 单调，构造失败记录零云调用，Prompt 取消/超时传播。 |
| XXJ-BUG-0017 | 活 PID 锁与 owner token 已修复。获取、过期锁回收与释放使用 SQLite 跨进程互斥，覆盖三方竞争、替换 owner 保留和释放超时后重试。 |
| XXJ-BUG-0018～0020 | publish 与 CAS 同 task lease，Seedream 下载协议/主机/跳转/大小/格式限制，CloudProvider 幂等请求指纹校验均已修复。 |
| 补充回归发现 | 资产发布重建 production run 时丢失 polish 证据已修复。未接受的打磨结果经过发布后继续阻断 passed 审稿。 |
| 潜在缺陷 | POT-0001、0003、0004 已补对应修复。POT-0002 对缺失 registerHooks 明确报 startup_failed，目标 Electron 冷启动仍待桌面验收。 |
| 文档与包内容 | 修正技术手册包数量、六维评分和历史基线说明。Host 锁文件对齐 Sharp 0.35.5。core/Host dry-run 打包清单包含运行时、工作流与 cloud-budget 模块。 |

已完成离线验证如下。

- 核心生产、预检、打磨、学习、Provider、提示词和采集定向回归共 125/125 通过。
- 方向、interaction 与状态路径回归共 88/88 通过。
- Host 全量 266/266 通过，preset 4/4 通过。
- 类型检查、构建与 `git diff --check` 通过。安装锁最终修改后已重跑类型检查、构建和注入式运行时回归，运行时 8/8 通过。
- 云预算独立回归 11/11 通过，覆盖实际费用、未知结果保守计费、费用越界和重启恢复。

真实 DSH 会话已执行一次，但全链验收未通过。会话 `session-636c1306-e814-4c74-9ccf-5b95885f6ee9` 关联任务 `agent_task_7976df0405c9578f71b76395`，revision 16，实际运行覆盖源图导入、真实会话模型参与的商品理解与问答、3 张方向样张、交付计划、3 项插件生产资产和逐资产审核。审核最终为 `failed / review-needs-human`：白底资产 `asset_7596ed41e196d719288b` 的本地报告只验证白画布和尺寸，仍要求人工复核；两张场景资产的 edgePollution 分别为 0.3549、0.3794，超过 0.35 门槛，且两轮打磨后 `polishAccepted=false`。任务未进入发布就绪或打包阶段，没有 publish-ready 记录和 complete-v1 包。审核后的 ComfyUI RMBG-2.0/Pillow 白底图片位于 `D:/dsh工作区/商品图任务/final/`，属于独立的会话手工替代交付，不是插件生产资产，也未通过插件发布门禁。会话中曾尝试通过官方插件管理器重启生产，但状态机拒绝了 `needs-human` 任务。真实运行未验证最新 core/Host 是否已重载、HMAC 签名真实性及云预算路径（本任务 `cloudCalls=0`）。本次代码修复已覆盖文案 fallback、白底分割和蒙版兼容问题，用户随后已通过官方插件管理器重载；视觉残卡、场景 edge pollution 与真实会话 fallback 仍需在新 Desktop 会话中复验。ComfyUI 版本、模型与会话日志证据详见后续验收记录；ARCH 项和可选 OPT 项保留后续设计范围。

测试操作记录保留如下。前一轮并行任务误运行完整 `image-runtime-isolation.test.ts`，其中两个用例执行了临时私有 Sharp 安装和运行，临时目录已清理。随后使用注入式运行时回归。DSH 安装与真实 profile 的 Sharp 文件保持原状。

## 1. 项目检查范围

### 1.1 项目基本信息

xxj-design 是本地优先、Provider 中立的 DSH 商品页设计插件工作区，覆盖商品图导入、商品理解与问答、SKU、方向采样、交付计划、图像生产、审查、发布就绪、目录交付和学习记录。

| 包/区域 | 职责 |
| --- | --- |
| `dsh-xxj-design/` | TypeScript 核心引擎、Agent 状态机、Provider、图像子进程、SQLite、CLI、采集/发布/学习、目录交付及测试 |
| `dsh-xxj-design-host/` | JavaScript Cordis/DSH 宿主、16 个默认原生会话工具（15 个业务工具加源图读取工具）、凭据、配置、会话模型适配器及冻结 GUI |
| `dsh-xxj-design-preset/` | 标准模式增强 preset、persona、locale 和 Cordis patch；不复制宿主业务 |
| `workflows/`、`fixtures/`、`skills/`、`locale/` | ComfyUI 工作流、测试夹具、技能和资源 |
| 根目录及包内文档 | 实施计划、交接、技术手册、DSH 规范、前后端边界与历史验收证据 |

### 1.2 技术栈与运行边界

- Node.js ESM；本次运行环境为 Windows 10 x64、Git Bash、Node.js `v26.13.0`。
- TypeScript `5.9.3`、Zod `4.1.12`、Sharp `0.35.5`、`node:sqlite`、原生 `fetch`、Node 子进程 IPC。
- DSH Cordis、`@deepseek-ai/schemastery 3.19.0`；宿主以 `file:../dsh-xxj-design` 引用核心包。
- 本地 ComfyUI；显式授权的 Seedream/OpenAI 兼容云图接口。
- 原生 GUI 为 HTML/CSS/JavaScript，另有 React Slot 包装；文档明确现有 iframe GUI 冻结，属于历史实现。

### 1.3 实际检查内容与方法

1. 枚举 Git 跟踪的源代码、配置、锁文件、工作流、测试和技术文档；核心源码及测试约 3.5 万行，宿主源码及测试约 1.9 万行，合计含配置资源约 7.2 万行。
2. 沿 `intake → analysis → SKU → direction → delivery → production → review → readiness → package` 主链阅读实际实现，检查 Host 与核心边界。
3. 专项检查 Provider 请求/轮询/取消、云预算与用量、Sharp 私有运行时安装和子进程生命周期、状态签名/租约/恢复、发布预检、离线快照与学习投影。
4. 阅读原生附件导入与来源证明、问答凭证、GUI RPC/媒体访问和配置/凭据处理。
5. 阅读全部核心 `src` 文件清单并重点展开高耦合模块；对 `src/agent`、`src/tools`、`src/image-runtime`、`src/providers`、`src/publish`、`src/collection`、`src/learning` 做深入调用链核查；对其余 `prompt`、`strategy`、`render`、`evaluation`、`scripts` 做接口和异常路径检查。
6. 阅读核心与宿主测试，比较边界覆盖，而不是把测试名称或历史文档当作正确性的证明。
7. 使用并行只读审查后逐项复核结论；剔除未能成立、重复或纯属风格偏好的候选项。

### 1.4 本次实际执行的检查

| 检查 | 实际结果 | 说明 |
| --- | --- | --- |
| 核心 TypeScript 类型检查 | 通过，退出码 0 | `tsc --noEmit -p dsh-xxj-design/tsconfig.json`，不写构建产物 |
| Provider 定向回归 | 48/48 通过 | mock transport/fetch；覆盖云授权、Comfy 请求与轮询、路由和批处理 |
| 数据/预检/提示词/预算定向回归 | 89/89 通过 | mock/临时测试目录；覆盖采集、readiness、Prompt 和 CLI 云预算 |
| 宿主默认测试 | 240/240 通过，0 跳过 | 本地 mock Provider 和 GUI/宿主测试，不代替真实 DSH 验收 |
| preset 合同测试 | 4/4 通过，0 跳过 | 检查 preset 配置与资源契约 |
| 既有混合模式故障用例复核 | 证明云 Provider 构造失败时，测试计数为 0，但路由仍记 `cloudCalls: 1` | 该用例自身通过，说明测试断言固定了当前错误语义 |
| Git 工作区复核 | 报告生成前无源代码变更 | 仅恢复过只读审查子任务误改的两个文件，恢复内容与基线一致；详见 §10 限制说明 |

### 1.5 未检查或不能据此确认的内容

- **原始审查未执行真实 DSH Desktop、真实会话模型、真实 ComfyUI 或真实云端生成**；该范围后来由 2026-12-14 的真实会话部分覆盖，实际失败边界记录在本文件顶部。原始审查没有外部上传、云调用、插件启停、界面截图或跨版本桌面验收。
- 未安装、升级、卸载依赖，未执行 `npm ci`、构建或打包，未启动/修改 ComfyUI。
- 未访问真实凭据、真实用户答案或生产数据；报告不包含 API Key、Token、密码或密钥值。
- `node_modules`、忽略的运行数据、`dist` 和真实用户目录不作为源码逐行审查对象；只读核对已存在的构建/依赖状态用于环境判断。
- 历史 `.e2e` 证据用于理解已知边界，未把其中的“通过”外推为当前版本真实验收。
- 归档文档 `docs/archive/2026-12-10-superseded/` 不作为当前功能事实源。
- GUI 只做静态代码和现有自动化测试复核；冻结并不等于可以忽略其已发布代码缺陷，但未做浏览器/桌面视觉与无障碍实测。
- 报告中的“已确认”指**代码路径或本次既有测试可直接证明**，不代表每项都已动态复现；概率仅在确有依据时写“条件满足即确定”，其余明确“待验证”。

## 2. Bug 汇总表

严重程度按本报告定义排序；同等级按对主链、预算和恢复性的影响排序。位置均为相对工作区根目录。

| ID | 标题 | 类型 | 严重程度 | 代码位置 | 确认状态 |
| --- | --- | --- | --- | --- | --- |
| XXJ-BUG-0001 | 人民币云预算只作开关，未形成费用上限 | 预算/安全边界 | High | `dsh-xxj-design-host/host.js:1074-1087,1205-1215,1325-1328` | 已确认 |
| XXJ-BUG-0002 | 方向采样轮次按全任务计数，多商品互相消耗重试额度 | 状态管理 | High | `dsh-xxj-design/src/tools/agentDirectionSamples.ts:477-481` | 已确认 |
| XXJ-BUG-0003 | blocked 方向重试与学习投影、发布回执不兼容 | 状态恢复/异步提交 | High | `dsh-xxj-design/src/agent/learningProjection.ts:292-313`; `agentDirectionSamples.ts:399-406` | 已确认 |
| XXJ-BUG-0004 | 审核总体通过与逐素材结果可矛盾，提交后无法纠正 | 状态机/数据一致性 | High | `dsh-xxj-design/src/agent/interaction.ts:2010-2038,633` | 已确认 |
| XXJ-BUG-0005 | 旧图像子进程退出会拒绝新进程的 pending 请求 | 并发/异步 | High | `dsh-xxj-design/src/image-runtime/client.ts:359-367` | 已确认 |
| XXJ-BUG-0006 | 私有运行时安装创建了超时信号但未传给包管理器 | 超时/资源释放 | High | `dsh-xxj-design/src/image-runtime/runtime-installer.ts:287-307` | 已确认 |
| XXJ-BUG-0007 | 安装进行中 dispose 后仍可创建子进程 | 生命周期/异步 | High | `dsh-xxj-design/src/image-runtime/client.ts:256-289,358,434-464` | 已确认 |
| XXJ-BUG-0008 | 发布预检按数组位置关联素材与审核，可错放 `canAutoPublish` | 接口/发布门禁 | High | `dsh-xxj-design/src/publish/preflight.ts:68-75` | 已确认 |
| XXJ-BUG-0009 | 原生附件任务已存在时提前返回，来源证明永久缺失 | 数据持久化/恢复 | High | `dsh-xxj-design-host/host.js:1594-1616` | 已确认 |
| XXJ-BUG-0010 | 本机图与原生附件混合导入时本机图无来源证明 | 接口/数据传递 | Medium | `dsh-xxj-design-host/host.js:1573-1615`; `native-session-tools.js:44-46` | 已确认 |
| XXJ-BUG-0011 | 答案唯一凭证在核心保存前消费，瞬时失败无法原样重试 | 异常恢复 | Medium | `dsh-xxj-design-host/host.js:895-917` | 已确认 |
| XXJ-BUG-0012 | 生产路由只校验数量，不校验 assetId 唯一覆盖 | 数据校验/追溯 | Medium | `dsh-xxj-design/src/agent/interaction.ts:375-405` | 已确认 |
| XXJ-BUG-0013 | 错误密钥会把合法待恢复 intent 隔离 | 状态恢复/异常处理 | Medium | `dsh-xxj-design/src/agent/taskStateStore.ts:999-1028,1568-1585` | 已确认 |
| XXJ-BUG-0014 | 乱序快照会把当前版本回退到旧业务时间 | 数据处理/SQLite | Medium | `dsh-xxj-design/src/collection/store.ts:359-378,412-447` | 已确认 |
| XXJ-BUG-0015 | 云 Provider 未实际生成却记录一次云调用 | 用量审计 | Medium | `dsh-xxj-design-host/host.js:1070-1087,1201,1217-1219,1243` | 已确认（本次测试证明） |
| XXJ-BUG-0016 | 取消被 Prompt 引擎吞成普通 fallback，可能继续生成 | 取消/异常传播 | Medium | `dsh-xxj-design/src/prompt/engine.ts:150-158`; `host.js:1169-1215` | 已确认 |
| XXJ-BUG-0017 | 安装锁仅按年龄判 stale，可能抢夺活进程安装锁 | 并发/文件锁 | High | `dsh-xxj-design/src/image-runtime/runtime-installer.ts:342-381` | 高概率，实际双进程损坏待验证 |
| XXJ-BUG-0018 | 生产发布与 CAS 不在同一任务租约内 | 并发/文件与状态一致性 | High | `dsh-xxj-design/src/tools/agentProduction.ts:184-217` | 高概率，需交错时序验证 |
| XXJ-BUG-0019 | 云端 URL 下载缺少协议/主机边界，且未随任务重新授权 | 安全/输入校验 | High | `dsh-xxj-design/src/providers/seedreamTransport.ts:220-226` | 高概率，真实服务响应待验证 |
| XXJ-BUG-0020 | Seedream 重试只认 idempotencyKey，不验证请求指纹 | 幂等/数据一致性 | Medium | `dsh-xxj-design/src/providers/cloudProvider.ts:63-90` | 高概率，动态重试验证待补 |

> 说明：XXJ-BUG-0008 位于公开预检 API；当前 Agent 主链在 `publishReadiness.ts:117-123` 已先按 assetId 对齐，降低了主链直接触发概率，但并未消除公开 API 的错误结果。XXJ-BUG-0014 位于离线采集辅助模块，不等于插件会自动采集淘宝。

## 3. 已确认 Bug

### XXJ-BUG-0001：人民币云预算只作开关，未形成费用上限

**基础信息**

- 类型：预算控制、权限与成本安全边界。
- 严重程度：High。
- 确认状态：已确认（代码路径确定；未发起真实云调用）。

**问题详情**

- 问题描述：`requirements.authorization.budgetCny` 是用户可填写的非负人民币预算，但生产只判断其是否大于 0。每个非白底资产都独立获得 `maxCloudCalls: 1`，未共享剩余调用次数或费用，也未根据返回 usage/token/单价扣减预算；打磨重生再次进入同一生产函数。
- 预期行为：授权金额应约束整个任务（含多商品、多资产、失败尝试和打磨）的云端支出，达到上限前阻止后续调用，并保留准确用量。
- 实际行为：任意正预算均可启动云 Provider；调用次数随资产与打磨轮次增长，代码没有人民币成本计算或累计预算检查。
- 触发条件：任务需求允许 `cloudProcessing=true` 且 `budgetCny>0`，执行设置为 mixed，凭据有效，至少一个云生产资产；多资产或打磨时影响扩大。
- 复现步骤：静态沿 `createAgentHostTools → produce → cloudProvider.generate → runPolishLoop` 核对预算变量和调用参数即可。不得用真实云服务复现。
- 复现概率：满足配置时预算不生效为确定；具体超额金额取决于服务计价，待真实账单/响应验证。

**代码定位**

- 文件：`dsh-xxj-design-host/host.js`；组件：`createAgentHostTools`；函数：`produce`、`producer`。
- 行号：`1074-1087`（仅用 `budgetCny>0` 授权）、`1205-1215`（逐资产云调用）、`1243`（只写调用计数）、`1298-1337`（打磨再次生产）。
- 关联：`dsh-xxj-design/src/agent/understanding.ts:21-25`（预算字段）、`dsh-xxj-design/src/providers/cloudProvider.ts:55-91`（只校验请求局部预算）。
- 调用链：`complete_agent_production → producer/produce → 每资产 maxCloudCalls:1 → runPolishLoop → produce`。

**原因分析**

- 直接原因：请求级预算被误当任务级预算，人民币字段未进入任何费用账本或守卫。
- 根本原因：授权模型与执行模型分离，缺少按任务和 attempt 共享的成本预留/结算协议；GUI 云 Provider 也未声明可靠单价。
- 分析依据：全仓 Host 中 `budgetCny` 仅在需求 Schema 和布尔授权处使用；无消费累计、成本估算或额度扣减路径。
- 根因是否确认：是。

**影响评估**

- 影响模块/功能：mixed 生产、多商品/多资产、看图打磨、用量证据。
- 影响范围：所有使用 Host 人民币授权的任务；CLI 的 `maxCloudCalls` 共享上限是另一实现，不能替 Host 兜底。
- 衍生风险：超出用户费用预期；即使不实际超支，也无法证明“未超过预算”。

**修复建议**

- 推荐方案：在 Host 引入任务级云预算账本，区分“已授权金额、预留、实际消耗、未知成本”；每次云调用前原子预留，结束按真实 usage 结算。
- 具体思路：明确单价的可靠来源和币种；未知单价时要求用户给出最大调用数或禁止自动云调用；把基础轮、失败轮、打磨轮和重试纳入同一上限，不能只统计成功结果。
- 涉及文件：`host.js`、`gui-service.js`、需求/执行路由契约及相关测试；必要时扩展 Provider 成本元数据。
- 潜在副作用：成本信息不完整会提前阻断 mixed；需要定义失败但可能已计费的保守结算策略。
- 验证方法：用 mock 验证 0 预算、极小预算、多资产、失败、取消、两轮打磨、重复提交与崩溃恢复，断言不超过任务级调用/费用上限且证据一致。

### XXJ-BUG-0002：方向采样轮次按全任务计数，多商品互相消耗重试额度

**基础信息**

- 类型：状态管理、核心功能。
- 严重程度：High。
- 确认状态：已确认。

**问题详情**

- 问题描述：工具以任务全部 `direction-samples-reviewed` 转移数加一作为当前商品的采样轮次，没有按 `productId` 过滤。
- 预期行为：每个商品独立拥有最多三轮采样；轮次只影响该商品的目录和终止条件。
- 实际行为：前序商品的首轮也计入后序商品。四个商品依次首轮采样时，第四件计算为第 4 轮并被工具拒绝；第三个商品的 blocked 结果也可能使全任务进入 `failed`。
- 触发条件：同一任务有多个商品；三个及以上商品的首轮即可触发边界，某商品 blocked 后重试也受影响。
- 复现步骤：对商品 A、B、C 各提交一次采样；对 D 调用 `sample_agent_directions`，`round` 为 4，命中上限错误。此为代码路径推导，未动态跑四商品。
- 复现概率：条件满足即确定。

**代码定位**

- 文件：`dsh-xxj-design/src/tools/agentDirectionSamples.ts`；函数：`sampleAgentDirections.execute`。
- 行号：`477-481`（全任务计数和目录名）。
- 关联：`dsh-xxj-design/src/agent/interaction.ts:1829-1837`（全任务轮次终止）、`2119-2128`（下一步同样全任务计数）。
- 调用链：`sample_agent_directions → store.load → transitions.filter(未按商品) → AGENT_DIRECTION_SAMPLE_ROUND_LIMIT`。

**原因分析**

- 直接原因：轮次查询缺少 `productId` 条件。
- 根本原因：最近加入有限重试时把“任务轮次”和“商品轮次”混为一个状态维度，目录、门禁、失败阶段与 nextAction 未统一建模。
- 根因是否确认：是。

**影响评估**

- 影响模块/功能：多商品方向采样、自动选优、生产入口。
- 影响范围：所有多商品任务；第四件商品无法正常首轮。
- 衍生风险：无交付、错误终态，且用户无法通过当前工具修正轮次。

**修复建议**

- 推荐方案：所有轮次、目录后缀、终止判断和 nextAction 都按商品计算；某商品额度耗尽只阻断该商品，并显式决定整个任务失败还是允许其他商品继续。
- 涉及文件：`agentDirectionSamples.ts`、`interaction.ts`、相关状态测试。
- 潜在副作用：旧任务的 transitions 没有独立轮次字段，需要从历史事件按商品回放；目录兼容需保留。
- 验证方法：四商品各首轮、A 两轮后 B 首轮、A 三次 blocked、B 正常通过，验证互不影响与目录隔离。

### XXJ-BUG-0003：blocked 方向重试与学习投影、发布回执不兼容

**基础信息**

- 类型：状态恢复、幂等投影、文件发布。
- 严重程度：High。
- 确认状态：已确认（两条静态失败链；未做故障注入）。

**问题详情**

- 问题描述：状态机允许 blocked 轮次被新证据替换，但学习事件恢复和目录回执仍把旧证据当成不可变已提交证据。
- 预期行为：blocked 轮次被合法新轮次 supersede 后，投影、冷恢复和 receipt 对账接受当前证据，不重复应用旧轮次。
- 实际行为：
  1. 若第二轮状态已保存但学习投影尚未完成，下一次 `load` 会恢复旧 pending 事件；`prepareStableEvent` 复用旧 revision，却携带当前第二轮 evidence hash，和旧事件身份冲突。
  2. 即使首轮已正常 applied，第二轮发布若遇首轮残留 receipt，`reconcileDirectionPublication` 看到不同 `sampleSetId` 直接报冲突，第二轮不能提交。
- 触发条件：blocked 后合法重试，且发生投影前崩溃/失败，或首轮 receipt 清理失败后重试。
- 复现步骤：分别沿“保存第二轮、未投影、再 load”和“首轮 receipt 残留、第二轮 rename 前对账”阅读；无需伪造测试结论。
- 复现概率：对应故障时序满足即确定；正常无残留且首轮 applied 的路径不必然出现。

**代码定位**

- `dsh-xxj-design/src/agent/learningProjection.ts:226-230,284-313`：`recoverAgentLearningProjection`、`prepareStableEvent`。
- `dsh-xxj-design/src/learning/store.ts:347-359`：旧事件 identity 不一致即抛错。
- `dsh-xxj-design/src/tools/agentDirectionSamples.ts:390-410,539-562`：receipt 冲突及调用位置。
- `dsh-xxj-design/src/agent/interaction.ts:1789-1838`：允许 blocked 替换的源头。

**原因分析**

- 直接原因：旧 pending 事件未标记 superseded；receipt 只识别“相同已提交”与“不同即冲突”。
- 根本原因：状态、学习 outbox 和文件回执三套持久化协议没有共享轮次/替代关系；状态机的可变性扩展没有同步到恢复协议。
- 根因是否确认：是。

**影响评估**

- 影响模块/功能：方向重试、崩溃恢复、学习记录、样张目录。
- 影响范围：有 blocked 重试的任务；可能导致任务和学习库都无法再读取/推进。
- 衍生风险：重复生成消耗本地资源、旧学习证据污染、目录遗留。

**修复建议**

- 推荐方案：为每商品每轮建立明确身份和 supersede 规则；被替代 blocked 轮次的 pending 事件跳过或作废，receipt 可识别被当前证据替代的 blocked 旧轮次。
- 具体思路：状态/投影/receipt 使用同一 `(productId, round, sampleSetId)`；旧 applied 记录保留为历史但不得参与当前身份重放；恢复只处理当前证据或明确历史事件。
- 涉及文件：`learningProjection.ts`、`learning/store.ts`、`agentDirectionSamples.ts`、`interaction.ts`。
- 潜在副作用：学习历史兼容和已完成 receipt 校验复杂；不得简单删除所有旧事件或 receipt。
- 验证方法：覆盖投影前崩溃、applied 后重试、receipt 残留、第二轮成功/再次 blocked、冷加载与第三轮上限。

### XXJ-BUG-0004：审核总体通过与逐素材结果可矛盾，提交后无法纠正

**基础信息**

- 类型：状态机、审核证据一致性。
- 严重程度：High。
- 确认状态：已确认。

**问题详情**

- 问题描述：`review-completed` 只根据聚合 `status` 决定阶段；`passed` 时不要求逐素材报告完整，也不检查报告中是否存在 failed/needs-human。
- 预期行为：每个生产资产有且仅有一份对应报告，报告集合精确覆盖资产，聚合通过与所有资产结果一致；矛盾证据提交前拒绝。
- 实际行为：可以提交“总体 passed + 单资产 failed”或“总体 passed + 无报告”，任务进入 packaging。随后 readiness 给出 draft 或因缺报告抛错；状态机没有 packaging→review 回退边。
- 触发条件：Host reviewer、服务适配器或未来 UI 返回不完整/矛盾的 `AgentReviewDecision`。
- 复现步骤：向 `review-completed` 传入一个 failed assetReport 且总体 passed；转移成功。继续 readiness 只能 draft，打包被阻断。
- 复现概率：输入满足即确定；当前默认 reviewer 通常保持一致，因此不是每次任务必现。

**代码定位**

- `dsh-xxj-design/src/agent/interaction.ts:2010-2038`：直接接收状态；`603-635`：无回退转移。
- `dsh-xxj-design/src/agent/publishReadiness.ts:117-123,184-188,221-235`：后续失败/草稿。
- `dsh-xxj-design/src/tools/agentProduction.ts:229-247`：外部 reviewer 决策入口。

**原因分析**

- 直接原因：缺少审核输入的交叉验证。
- 根本原因：审核聚合状态与明细分别作为独立可信输入，而状态机只信任前者；错误被留到不可回退的下游才发现。
- 根因是否确认：是。

**影响评估**

- 影响模块/功能：审稿、readiness、打包、任务恢复。
- 影响范围：任何能产生矛盾审核证据的宿主/适配器；任务可永久停在 packaging。
- 衍生风险：审核证据失真、用户无法重新审查、需要人工修状态。

**修复建议**

- 推荐方案：在 transition 入口统一验证 assetId 唯一且精确覆盖、状态一致、reviewer/checkedAt 完整；最好由明细推导聚合状态。
- 涉及文件：`interaction.ts`、`agentProduction.ts`、审核测试。
- 潜在副作用：旧版缺少明细的合法状态需明确迁移/legacy 标记；不能简单使历史任务不可读。
- 验证方法：缺报告、重复 assetId、未知 assetId、混合状态、全通过、needs-human、旧状态迁移，以及提交失败后可重试。

### XXJ-BUG-0005：旧图像子进程退出会拒绝新进程的 pending 请求

**基础信息**

- 类型：异步并发、资源生命周期。
- 严重程度：High。
- 确认状态：已确认（竞态代码路径；未做慢退出故障注入）。

**问题详情**

- 问题描述：每个子进程的 exit 回调遍历客户端全局 `this.pending` 并拒绝全部请求，没有判断请求属于哪个子进程。
- 预期行为：旧代子进程只能拒绝其自身请求；新一代请求应继续等待自己的结果。
- 实际行为：旧进程 kill 后尚未退出时，新请求可启动新进程并写入 pending；旧 exit 随后到达，会把新进程请求也拒绝，并可能触发无意义重放。
- 触发条件：请求 A 超时/取消触发 kill；旧进程退出延迟；序列化队列中的请求 B 在旧 exit 前成功启动新进程。
- 复现步骤：以可控旧 child 延迟 exit，启动 B 后触发旧 exit；观察 B 被 `runtime_unavailable` 拒绝。此为可确定代码时序，未实际执行探针。
- 复现概率：待验证，依赖进程退出与启动时序；Windows 下尤其需要专项测试。

**代码定位**

- `dsh-xxj-design/src/image-runtime/client.ts`；类：`ImageRuntimeClient`。
- 行号：`193-227`（pending 写入）、`315-367`（旧/新进程监听及 exit 清理）、`230-240`（只读请求重试）、`402-407`（kill 不等待退出）。
- 调用链：`request timeout/abort → killChild → execute B/ensureChild/startChild → old exit → reject all pending`。

**原因分析**

- 直接原因：pending 只按 requestId 存储，未绑定 ChildProcess 或 generation；exit 清理范围过大。
- 根本原因：子进程有局部 state，但请求表和退出处理仍采用单进程假设。
- 根因是否确认：是。

**影响评估**

- 影响模块/功能：所有 Sharp 图像操作、上传校验、分析、生成后处理、评分和打包预览。
- 影响范围：发生进程重启且退出延迟的任务；正常无重启路径不受影响。
- 衍生风险：随机失败、写操作结果与状态不一致、重复只读计算和额外资源占用。

**修复建议**

- 推荐方案：PendingRequest 保存所属 state/generation；exit 只清理该 state 的请求；响应处理、启动完成和错误也按代际隔离。
- 涉及文件：`client.ts` 和图像运行时竞态测试。
- 潜在副作用：需要明确定义跨代只读重试，写操作仍禁止重放；代际计数诊断会变复杂。
- 验证方法：可控慢退出旧进程、快速新进程、旧响应晚到、写操作超时、dispose 中重启，断言新请求不被旧事件影响。

### XXJ-BUG-0006：私有运行时安装创建了超时信号但未传给包管理器

**基础信息**

- 类型：超时处理、异步与资源释放。
- 严重程度：High。
- 确认状态：已确认。

**问题详情**

- 问题描述：`installOnce` 创建 `AbortSignal.timeout` 并与外部 signal 合并，但调用 `run(manager,args,{cwd,env})` 时未传 `signal`。
- 预期行为：安装超时或取消应终止包管理器，安装 Promise 失败并释放队列。
- 实际行为：默认 `spawnCommand` 没有收到 signal，不会注册 abort kill；挂起的 npm/pnpm 可使安装无限等待。信号超时后代码还可能继续尝试另一个 manager。
- 触发条件：首次安装/修复私有 Sharp 运行时，包管理器网络、注册表或 I/O 长时间无响应。
- 复现步骤：注入永不结束的 `runCommand` 即可确定未收到 signal；未修改测试或真实安装。
- 复现概率：取决于包管理器是否挂起；逻辑缺失确定。

**代码定位**

- `dsh-xxj-design/src/image-runtime/runtime-installer.ts`；函数：`installOnce`、`spawnCommand`。
- 行号：`201-233`（只有收到 signal 才 kill）、`287-307`（创建但未传递）。
- 调用链：`ImageRuntimeClient.execute → ensureChild → startChild → installImageRuntime → installOnce → run`。

**原因分析**

- 直接原因：函数参数遗漏。
- 根本原因：安装、启动、请求三个超时预算独立且缺少端到端取消测试。
- 根因是否确认：是。

**影响评估**

- 影响模块/功能：首次启动、离线/弱网环境、所有图像功能。
- 影响范围：安装未成功或需修复的机器；可能插件长期卡住，串行请求全部等待。
- 衍生风险：与 dispose 竞态叠加后残留子进程；自动 fallback 可在取消后继续工作。

**修复建议**

- 推荐方案：把合并后的 signal 传给 `run`；外部取消或安装超时后立即停止 manager 尝试；原生验证与激活也纳入取消边界。
- 涉及文件：`runtime-installer.ts`、`client.ts` 和安装测试。
- 潜在副作用：需要处理 Windows shell 下进程树终止，单纯 `child.kill` 未必终止 npm 子孙进程。
- 验证方法：永久 pending 的 manager、超时、外部取消、auto/npm/pnpm 分支，断言按时返回、无后续 manager、无残留进程。

### XXJ-BUG-0007：安装进行中 dispose 后仍可创建子进程

**基础信息**

- 类型：生命周期、异步竞态。
- 严重程度：High。
- 确认状态：已确认。

**问题详情**

- 问题描述：`startChild` 在等待安装时没有客户端级启动取消；`dispose` 只处理当前 `this.process`，安装期间该字段为空。安装完成后 `startChild` 不重新检查 disposed 就 spawn 并赋值。
- 预期行为：dispose 取消启动、等待其收尾，返回后不再创建或保留子进程。
- 实际行为：dispose 可提前返回，安装结束后仍创建新 child；客户端已 disposed，后续请求被拒，但 child 和计时器可能存活。
- 触发条件：冷启动安装未完成时释放最后一个 lease、关闭 Host 或显式 dispose。
- 复现步骤：延迟安装 Promise，发起请求，安装未完成时 dispose，随后让安装完成；可到达 `spawn` 和 `this.process=state`。
- 复现概率：对应时序满足即确定；实际出现频率待验证。

**代码定位**

- `dsh-xxj-design/src/image-runtime/client.ts:256-289`：启动；`358`：登记进程；`434-464`：dispose。
- `dsh-xxj-design/src/image-runtime/index.ts:48-76`：最后 lease 释放触发 dispose。

**原因分析**

- 直接原因：缺少 startup controller、启动后的 disposed/代际检查以及 dispose 对 startup 的等待。
- 根本原因：dispose 只管理“已 spawn 的进程”，未覆盖“安装中”的生命周期阶段。
- 根因是否确认：是。

**影响评估**

- 影响模块/功能：Host 卸载、图像运行时、后续重新启用。
- 影响范围：安装期间关闭/重载插件的情况。
- 衍生风险：原生进程泄漏、资源占用、诊断失真、与 XXJ-BUG-0005 代际问题叠加。

**修复建议**

- 推荐方案：每次 startup 有独立可取消上下文；dispose abort 启动并等待/忽略其结果；spawn 前和登记前检查 disposed，若已销毁立即终止新 child。
- 涉及文件：`client.ts`、`index.ts`、租约与 Host 生命周期测试。
- 潜在副作用：等待不可取消安装会延长卸载，需先修 XXJ-BUG-0006；重复 dispose 必须幂等。
- 验证方法：安装中释放最后 lease、启动 ready 与 dispose 同时发生、连续 dispose/retain，断言无新进程、无未处理拒绝。

### XXJ-BUG-0008：发布预检按数组位置关联素材与审核，可错放 `canAutoPublish`

**基础信息**

- 类型：接口一致性、发布门禁。
- 严重程度：High。
- 确认状态：已确认。

**问题详情**

- 问题描述：`reviews[input.assets.indexOf(asset)]` 假设审核数组与资产数组顺序完全相同；`ReviewReport` 本身没有 assetId，数组数量与多余项也未校验。
- 预期行为：每个必需素材必须由该素材自身的 passed 报告证明；错序、缺失、重复或多余报告应拒绝或按 ID 对齐。
- 实际行为：乱序时可能把另一素材的 passed 结果用于必需素材；额外尾部失败报告不参与任何 assetChecks，最终可得到 `canAutoPublish:true`。
- 触发条件：直接调用公开 `buildPublishPreflight` / `publish_preflight`，传入乱序或不完整 reviews。
- 复现步骤：必需角色 A、B，A 对应 failed、B 对应 passed；以相反顺序输入报告，A 可能读取 B 的 passed。未动态执行该最小探针。
- 复现概率：错位输入且必需素材取得 passed 时确定。

**代码定位**

- `dsh-xxj-design/src/publish/preflight.ts:15-24,68-76,105-117`。
- `dsh-xxj-design/src/tools/index.ts:199-201`：公开透传入口。
- 主链对照：`dsh-xxj-design/src/agent/publishReadiness.ts:117-123,174-188` 已按 assetId 对齐并拒绝未知报告。

**原因分析**

- 直接原因：以位置作为身份。
- 根本原因：公共预检接口缺少稳定的资产—报告关联契约；Agent 主链在外部补了校验，公共函数自身不安全。
- 根因是否确认：是。

**影响评估**

- 影响模块/功能：公开预检、CLI/未来调用方、自动发布判断。
- 影响范围：直接使用公共 API 且未自行对齐的调用者；当前 Agent 主链风险较低。
- 衍生风险：错误素材被标为可自动发布；额外失败报告被忽略。

**修复建议**

- 推荐方案：输入改为 `{assetId, report}[]`，或扩展报告携带 assetId；要求计划资产与报告一一对应，拒绝未知、重复和多余项。
- 涉及文件：`preflight.ts`、`tools/index.ts`、类型和调用测试。
- 潜在副作用：公共 API 为 breaking change，需要适配器或带 schemaVersion 的新入口；不能牺牲旧 Agent 兼容。
- 验证方法：乱序、缺失、重复、未知、额外失败报告、完整通过，分别断言拒绝或正确门禁。

### XXJ-BUG-0009：原生附件任务已存在时提前返回，来源证明永久缺失

**基础信息**

- 类型：数据持久化、失败恢复。
- 严重程度：High。
- 确认状态：已确认。

**问题详情**

- 问题描述：核心任务创建与 Host 来源证明保存是两个独立步骤。首次创建成功、证明保存失败后，使用相同 id+图片 hash 重试时 `createIfAbsent` 返回 exists，Host 清理副本并直接返回，不再保存任务级 provenance。
- 预期行为：重试应验证并补齐缺失的任务来源证明，然后才返回成功。
- 实际行为：工具看似成功返回既有任务，`get_agent_source_images` 仍按 taskId+hash 查不到记录而失败。
- 触发条件：首次 native intake 在任务创建后、provenance 写入前失败，例如缺 sessionId 或证明文件写入失败，然后重试。
- 复现步骤：准备已存在任务且无对应 provenance；重试同 native 输入，命中 `state.status==='exists'` 的早退；读取源图继续 NOT_FOUND。
- 复现概率：该持久化缺口存在时确定。

**代码定位**

- `dsh-xxj-design-host/host.js:1590-1623`：提前返回和证明保存。
- `dsh-xxj-design/src/tools/agentIntake.ts:103-120`：exists 语义。
- `dsh-xxj-design-host/native-attachment-intake.js:364-380,411-440`：证明保存与查找。
- `dsh-xxj-design-host/native-session-tools.js:44-56`：失败读取。

**原因分析**

- 直接原因：将“任务已存在”误当成“任务和来源证明均已提交”。
- 根本原因：两个持久化写入没有事务/恢复记录，exists 分支缺少完整性校验。
- 根因是否确认：是。

**影响评估**

- 影响模块/功能：原生附件导入、源图显示、商品理解。
- 影响范围：创建后来源写入失败的任务；后续主流程无法看到图片。
- 衍生风险：临时副本被清理，恢复材料减少；用户可能被迫新建任务。

**修复建议**

- 推荐方案：exists 分支同样验证并幂等补齐任务 provenance；如果缺当前会话原生引用，明确报可恢复错误而非成功。
- 涉及文件：`host.js`、`native-attachment-intake.js`、恢复测试。
- 潜在副作用：并发创建不同会话记录时需避免覆盖；已存在证明不得无条件重写。
- 验证方法：任务存在/证明缺失、证明存在、部分证明、并发重试、会话不同、清理失败，验证最终可读且不重复。

### XXJ-BUG-0010：本机图与原生附件混合导入时本机图无来源证明

**基础信息**

- 类型：接口与数据传递。
- 严重程度：Medium。
- 确认状态：已确认。

**问题详情**

- 问题描述：Host 接受 `{id,path}` 与 `{id,attachmentId}` 混合数组；全部图片都提交核心任务，但只有 attachment 项生成 references/provenance。原生读取工具对任务每张图都要求 provenance。
- 预期行为：要么明确禁止混合输入，要么本机项也有等价的可验证来源记录，整个任务可继续理解。
- 实际行为：本机路径项在 `loadNativeImageReference(taskId,source.hash)` 查不到记录，`get_agent_source_images` 失败。
- 触发条件：默认 `native-session` 模式下，一次 `intake_agent_images` 同时包含至少一个本机项和一个原生附件项。
- 复现步骤：混合输入创建任务，再调用源图工具；本机项必然查不到任务证明。未动态跑该场景。
- 复现概率：此输入组合下确定；纯附件或纯本机输入不由此根因触发。

**代码定位**

- `dsh-xxj-design-host/host.js:1573-1594`：允许混合并映射；`1602-1615`：只保存附件证明。
- `dsh-xxj-design-host/native-session-tools.js:37-57`：逐项强查证明。
- `native-attachment-intake.js:411-440`：只匹配原生 attachmentId。

**原因分析**

- 直接原因：任务源图全集与证明覆盖子集不一致。
- 根本原因：输入契约允许两种来源混合，但下游统一假设 native-only。
- 根因是否确认：是。

**影响评估**

- 影响模块/功能：原生模式 intake 和源图理解。
- 影响范围：混合输入任务；有“不混合”替代方案，因此 Medium。
- 衍生风险：任务已持久化但无法继续，需要重建。

**修复建议**

- 推荐方案：短期在 Host 入口拒绝混合输入并给出清晰错误；长期为本机项定义安全的本地来源协议和读取分支。
- 涉及文件：`host.js`、`native-session-tools.js`、工具 Schema/说明和测试。
- 潜在副作用：禁止混合会收紧现有输入，需让模型在调用前分任务；本机路径不能伪装成原生附件。
- 验证方法：纯本机、纯附件、混合、同 hash 不同 id，分别验证明确拒绝或完整读取。

### XXJ-BUG-0011：答案唯一凭证在核心保存前消费，瞬时失败无法原样重试

**基础信息**

- 类型：异常处理、用户操作流程。
- 严重程度：Medium。
- 确认状态：已确认。

**问题详情**

- 问题描述：`checkSubmittedAnswersMatchAsk` 校验真实用户答案后立即删除 `pendingUserAnswers`，随后核心工具才读取并保存任务。
- 预期行为：只有答案成功持久化后才消费一次性凭证；保存失败可用相同 revision 和真实答案重试。
- 实际行为：读取、签名或磁盘保存瞬时失败时，任务仍 awaiting-user，凭证已消失；原样重试报 requires a prior ask。
- 触发条件：校验通过后，核心 `submitAgentUserAnswers.execute` 任一保存步骤失败。
- 复现步骤：以 store.save 故障注入，首次失败；再次提交同样答案即被前置守卫拒绝。未动态故障注入。
- 复现概率：保存失败时确定；正常保存不受影响。

**代码定位**

- `dsh-xxj-design-host/host.js:857-875`：beforeExecute→execute 顺序。
- `host.js:895-917`：`checkSubmittedAnswersMatchAsk` 提前 delete。
- `dsh-xxj-design/src/tools/agentQuestions.ts:134-147`：核心实际保存。

**原因分析**

- 直接原因：前置守卫兼具“验证”和“提交”副作用，执行顺序错误。
- 根本原因：内存凭证生命周期没有与核心提交结果绑定。
- 根因是否确认：是。

**影响评估**

- 影响模块/功能：阻断问答、需求确认、重分析入口。
- 影响范围：保存失败的任务；需重新建立提问流程或人工恢复，有替代但体验和中断明显。
- 衍生风险：重复向用户提问，若绕过凭证还可能削弱“答案必须来自真实用户”的保证。

**修复建议**

- 推荐方案：beforeExecute 只验证；把 pending 记录放进 prepared，核心执行成功后再删除；失败保留。成功后提交发生冲突时按实际状态处理。
- 涉及文件：`host.js` 与 Host 问答测试。
- 潜在副作用：成功后删除失败会留下旧凭证，必须结合 revision/问题身份防止重用。
- 验证方法：保存失败原样重试、revision 改变、提交成功后重放、并发提交和 Host 重启。

### XXJ-BUG-0012：生产路由只校验数量，不校验 assetId 唯一覆盖

**基础信息**

- 类型：数据校验、执行证据。
- 严重程度：Medium。
- 确认状态：已确认。

**问题详情**

- 问题描述：`verifyAgentProductionExecution` 要求 routes.length===assets.length，并逐条查找 asset，但没有检查 route assetId 唯一或集合相等。
- 预期行为：每个资产恰好一条、且只属于自己的执行路由。
- 实际行为：N 个资产可配 N 条全部指向同一 assetId 的合法路由；其他资产缺失执行证据仍可通过生产提交。
- 触发条件：producer 返回重复 route assetId，资产本身合法且 hash 与重复路由匹配。
- 复现步骤：以两资产和两条相同 assetId/hash 路由调用校验，当前循环均通过。未动态执行最小探针。
- 复现概率：异常 producer 输入下确定；默认 Host 正常生成唯一 spec id 时不出现。

**代码定位**

- `dsh-xxj-design/src/agent/interaction.ts:375-405`：公共执行校验。
- `dsh-xxj-design/src/agent/packageArchive.ts:400-431`：打包时才检测重复 routedIds。
- `dsh-xxj-design/src/agent/interaction.ts:1969-2007`：生产提交调用路径。

**原因分析**

- 直接原因：把数组长度相同误当一一覆盖。
- 根本原因：核心身份约束在打包另写了一份，生产入口没有复用同一完整性规则。
- 根因是否确认：是。

**影响评估**

- 影响模块/功能：生产证据、状态恢复、目录打包。
- 影响范围：异常/自定义 producer；直到打包才暴露，修复成本高。
- 衍生风险：追溯缺失、任务卡在后续阶段。

**修复建议**

- 推荐方案：公共校验要求路由 ID 集合与资产 ID 集合完全相等且无重复；持久化恢复也复用同一校验。
- 涉及文件：`interaction.ts`、打包与生产测试。
- 潜在副作用：旧错误状态可能变不可读，需迁移或明确隔离，不能静默补造路由。
- 验证方法：重复、遗漏、未知、hash 不匹配、完整路由，以及冷恢复和打包一致性。

### XXJ-BUG-0013：错误密钥会把合法待恢复 intent 隔离

**基础信息**

- 类型：状态恢复、异常处理。
- 严重程度：Medium。
- 确认状态：已确认。

**问题详情**

- 问题描述：intent HMAC 验证失败时，代码只检查旧 state/head/anchor 的哈希一致，不验证旧 state 的签名，就把 intent 重命名为 `.corrupt.<uuid>`。
- 预期行为：认证失败应只读拒绝并保留待恢复证据；用正确密钥重试仍可自动恢复。
- 实际行为：操作者误用错误 storageKey 时，合法 intent 被移出标准恢复路径；换回原密钥也不会自动找到它。
- 触发条件：保存留下合法 intent，旧 state/head/anchor 一致，随后用错误密钥 load。
- 复现步骤：构造上述状态，以错误 key 调用 load；`handleCorruptIntent` 执行 quarantine。未做真实文件探针。
- 复现概率：条件组合满足即确定；正常正确密钥不受影响。

**代码定位**

- `dsh-xxj-design/src/agent/taskStateStore.ts:980-1012`：签名失败即隔离。
- `taskStateStore.ts:1014-1028`：一致性检查未验 HMAC。
- `taskStateStore.ts:1568-1585`：实际 rename。
- 调用链：`load/createIfAbsent/save → recoverIntent → readIntent → handleCorruptIntent → quarantineCorruptIntent`。

**原因分析**

- 直接原因：把“当前密钥无法认证”直接等同“数据已损坏”。
- 根本原因：隔离决策缺少可信的当前状态认证前提；错误配置具有写副作用。
- 根因是否确认：是。

**影响评估**

- 影响模块/功能：任务崩溃恢复、密钥配置、暂存修订。
- 影响范围：错误密钥与 pending intent 同时出现；原始字节仍在隔离文件中，不宣称物理数据已删除。
- 衍生风险：自动恢复丢失、人工恢复复杂、误判数据损坏。

**修复建议**

- 推荐方案：签名失败直接抛错且不改文件；只有可证明内容损坏时才隔离，隔离前至少验证当前已提交状态。
- 涉及文件：`taskStateStore.ts` 和恢复测试。
- 潜在副作用：真正损坏 intent 可能持续阻断，需要显式修复/隔离管理命令，而非自动改写。
- 验证方法：合法 intent+错误 key+正确 key 重试；损坏 intent；state/hash 不一致；并发恢复。

### XXJ-BUG-0014：乱序快照会把当前版本回退到旧业务时间

**基础信息**

- 类型：数据处理、持久化。
- 严重程度：Medium。
- 确认状态：已确认。

**问题详情**

- 问题描述：每个新内容快照无条件成为 `products.current_snapshot_id`，不比较 capturedAt；重复内容快照提前返回也不修正 current。
- 预期行为：current 指向业务时间最新的快照，乱序补采不回退缓存，重复导入可幂等修复指针。
- 实际行为：较旧 capturedAt 后写入会覆盖 current；`getCachedProduct` 和 freshness 继续读旧版本。再导入较新内容时，因其快照已存在而早退，current 不会恢复。
- 触发条件：批量/补采/未来并发导入同一商品的乱序快照，且内容不同。
- 复现步骤：先导入 10:00 标题 B，再导入 09:00 标题 A；current 为 A。再导入 10:00 B，提前返回，current 仍 A。
- 复现概率：乱序条件满足即确定；当前批处理串行但输入仍可乱序。

**代码定位**

- `dsh-xxj-design/src/collection/store.ts:355-378`：快照 identity 与早退。
- `store.ts:412-437`：无条件更新 current 和变更事件。
- `store.ts:441-462`：缓存和 freshness 读取 current。

**原因分析**

- 直接原因：写入顺序被当成业务时序。
- 根本原因：current 指针推进与快照幂等去重分别实现，没有统一“最新”规则。
- 根因是否确认：是。

**影响评估**

- 影响模块/功能：离线商品采集、缓存、刷新判断和变化历史。
- 影响范围：乱序导入的数据；不表示插件自动采集淘宝。
- 衍生风险：旧标题/价格/SKU 被当新鲜数据，变化事件比较语义颠倒。

**修复建议**

- 推荐方案：事务内比较当前与候选 capturedAt 和稳定 tie-breaker，只在候选更新时推进 current；重复新快照导入也修复指针。
- 涉及文件：`collection/store.ts`、采集测试。
- 潜在副作用：同 capturedAt 不同内容需要确定性规则；历史 changeEvents 不可简单重写成未发生。
- 验证方法：新→旧→新、相同时间不同内容、重复导入、批量乱序、freshness 和 changeEvents 断言。

### XXJ-BUG-0015：云 Provider 未实际生成却记录一次云调用

**基础信息**

- 类型：用量审计、数据证据。
- 严重程度：Medium。
- 确认状态：已确认，本次实际测试证明。

**问题详情**

- 问题描述：`createCloudProvider` 抛错时只设置 `cloudConstructionFailure=true`，尚未读取完整 Provider，更未调用 generate；随后每条本地资产路由设置 `failedCloudCalls=1`。
- 预期行为：构造失败可记录“尝试构建/回退原因”，但实际云调用为 0；云请求已发出但失败时按保守策略记录。
- 实际行为：本次既有测试中 `outcome.cloudCalls===0`，`cloudConstructionCalls===1`，但 `route.cloudCalls===1`，且 `attempts=['openai-compat','comfyui']`。
- 触发条件：mixed+用户云授权+fallbackPolicy=local，云 Provider 因缺凭据、模型不支持或配置不可用而构造失败。
- 复现步骤：运行现有 `mixed-production.test.mjs` 对应用例即可观察断言组合；本次 Host 全量测试包含该用例并通过。
- 复现概率：该构造失败路径确定。

**代码定位**

- `dsh-xxj-design-host/host.js:1070-1087`：构造失败标志。
- `host.js:1201,1217-1219,1237-1244`：初始化为 1 并写路由。
- `dsh-xxj-design-host/tests/mixed-production.test.mjs:278-298`：0 实际调用与 1 记录并存。
- `dsh-xxj-design/src/agent/interaction.ts:397-399`：Schema 目前也强制 mixed 尝试至少一次云调用，使错误语义固化。

**原因分析**

- 直接原因：将“尝试构建 Provider”等价为“已调用云生成”。
- 根本原因：路由 attempts 同时承担配置尝试与真实执行，缺少阶段化结果；校验器以 attempts 推断调用次数。
- 根因是否确认：是。

**影响评估**

- 影响模块/功能：mixed 路由、用量证据、配方观测和未来预算扣减。
- 影响范围：云构造失败后本地成功的每个资产。
- 衍生风险：虚增成本证据、错误消耗未来额度、误导审计；本项本身不额外发起扣费请求。

**修复建议**

- 推荐方案：分离 provider-construction、request-attempt 和 result；构造失败 cloudCalls=0，只记录失败原因；Schema 按真实请求证据校验，而非看到 openai-compat 就强制≥1。
- 涉及文件：`host.js`、`interaction.ts`、mixed 测试。
- 潜在副作用：需要兼容既有路由；真实云请求是否已发出不可知时应有 `cloudCallsEstimated/unknown`，不能一律归零。
- 验证方法：构造失败、读取凭据失败、请求前 abort、HTTP 失败、成功与本地 fallback，逐项核对 mock 计数与路由。

### XXJ-BUG-0016：取消被 Prompt 引擎吞成普通 fallback，可能继续生成

**基础信息**

- 类型：异步取消、异常传播。
- 严重程度：Medium。
- 确认状态：已确认。

**问题详情**

- 问题描述：`buildPrompt` 用宽泛 `catch` 包住 `adapter.build`，将包括 AbortError 在内的任何错误转换为本地 fallback。Host 随后不检查取消就继续云/本地生成。
- 预期行为：用户取消或超时应立即向调用方传播，不生成新图、不将取消伪装成 AI 输出质量问题。
- 实际行为：会话模型适配器因取消抛错时，引擎返回 local-rules 结果；Host 进入 Provider generate。外层虽有取消检查，但不能阻止该窗口内已开始的工作。
- 触发条件：adapter 等待会话模型期间 exec.signal abort，且 adapter 以 rejection 传播取消。
- 复现步骤：mock adapter reject AbortError；`buildPrompt`  fulfilled fallback 而非 reject；Host 下一行继续构造请求。未动态执行该最小探针。
- 复现概率：适配器按常规 AbortError rejection 时确定；若适配器自身返回特殊结果则另论。

**代码定位**

- `dsh-xxj-design/src/prompt/engine.ts:108-158`：adapter 调用和 catch。
- `dsh-xxj-design-host/host.js:1162-1215`：构建后继续云/本地生产。
- 关联：`host.js:857-875` 只有执行前后的协作式取消，不是每层自动传播。

**原因分析**

- 直接原因：异常分类过宽，控制流异常与可回退业务异常混在一起。
- 根本原因：fallback 策略没有定义不可回退错误集合（取消、授权、预算、系统终止）。
- 根因是否确认：是。

**影响评估**

- 影响模块/功能：Prompt 适配、生产、mixed 云调用、取消体验。
- 影响范围：模型等待期间取消的任务；可能导致不必要生成/云支出。
- 衍生风险：fallbackReason 错报、审计将取消写成模型失败。

**修复建议**

- 推荐方案：识别 AbortError、signal.aborted、授权/预算等不可回退错误并原样抛出；进入下一生成前再次 `throwIfAborted`。
- 涉及文件：`prompt/engine.ts`、`host.js`、其他 AI adapter 包装处。
- 潜在副作用：部分 adapter 自定义超时业务错误需明确哪些可回退，不能靠消息模糊匹配。
- 验证方法：adapter 内取消、adapter 成功后取消、fallback 后进入 Provider 前取消，断言 Provider 调用为 0。

## 4. 高概率 Bug

以下有明确异常代码迹象，但真实外部响应、双进程时序或动态重试尚未完全验证。不得把它们描述为已在生产发生。

### XXJ-BUG-0017：安装锁仅按年龄判 stale，可能抢夺活进程安装锁

- 基础信息：并发/文件锁；High；高概率，双进程实际损坏待验证。
- 问题详情：`acquireInstallLock` 在 PID 存活时，仍因 `Date.now()-createdAt>180000` 判定 stale 并删除锁。安装超过 180 秒、或调用方自定义更长 installTimeout 时可被另一进程抢锁。锁无 owner token，旧进程 finally 还可能删除新锁。
- 预期/实际：活安装应持锁至完成或真正失效；实际可能同时激活两个 staging，造成重复安装、目录交错或不完整运行时。
- 触发条件/步骤：进程 A 持锁且安装超过 180 秒，进程 B 等待后读取锁；B 删除并取得新锁。未做双进程复现，概率取决于安装耗时。
- 定位/调用链：`dsh-xxj-design/src/image-runtime/runtime-installer.ts:342-381`（锁）、`384-411`（激活）、`433-439`（staging/release）；`installImageRuntime → acquireInstallLock → activateStaging`。
- 原因：固定墙钟年龄被误当进程死亡证明；无 heartbeat/fencing，锁策略与安装超时独立。根因静态明确，最终文件损坏程度未确认。
- 影响：冷启动、首次安装、并发 Host 进程；可能整个图像运行时不可用。
- 修复建议：活进程不得仅因年龄被抢；heartbeat/lease、owner token、释放前身份校验，统一安装和锁预算；激活阶段需要崩溃恢复。
- 副作用/验证：PID 复用和进程崩溃要处理；用两个真实 Node 进程和可控慢安装验证，不靠单元假时钟推断文件结果。

### XXJ-BUG-0018：生产发布与 CAS 不在同一任务租约内

- 基础信息：并发/文件与状态一致性；High；高概率，精确交错待验证。
- 问题详情：`completeAgentProduction` 在生成后 `store.load` 检查 revision/hash，然后调用外部 `publishAssets`，再 `store.save`。发布到保存期间不持有任务租约。若并发转移改变 phase/revision，保存失败后的恢复会按“不是预期 review”回滚已发布资产。
- 预期/实际：最新状态校验、发布、再校验和保存应在同一所有权边界；实际存在发布后丢失所有权的窗口，可能删除已发布资产而新状态不再拥有本次 run。
- 触发条件/步骤：发布后、save 前另一个执行体完成合法状态转移；随后本调用保存失败并进入 `publication.rollback`。未做该时序故障注入。
- 定位/调用链：`dsh-xxj-design/src/tools/agentProduction.ts:184-217`；对照方向采样 `agentDirectionSamples.ts:545-613` 已使用 `withTaskLease`。
- 原因：load-check-publish-save 代替租约；rollback 的冷状态判断不能恢复已丢失所有权。根因静态明确，实际发生概率待验证。
- 影响：多任务/多入口并发生产、发布文件、状态证据；可能数据不一致或丢资产。
- 修复建议：在同一 `withTaskLease` 内完成最新状态检查、发布、再验证和 saveLeased；回滚/commit 也依据同租约冷状态。
- 副作用/验证：长文件发布会延长租约，需要 heartbeat 和死锁检查；注入“publish 后 save 前”并发转移、保存结果未知、回滚失败等场景。

### XXJ-BUG-0019：云端 URL 下载缺少协议/主机边界，且未随任务重新授权

- 基础信息：安全/输入校验；High；高概率，真实服务响应待验证。
- 问题详情：Seedream 响应若返回 `first.url`，代码直接 `fetchImpl(first.url,{signal})`，不限制 http/https、不限制原服务主机或受信 CDN，也不重新检查 allowUpload/privacy。请求配置只强制云授权，不表示任意响应 URL 都可信。
- 预期/实际：仅接受受信 HTTPS 下载地址，重定向和最终地址也受限，并设置响应大小/类型上限；实际可跟随任意 URL，存在内网地址访问、非预期内容下载和大响应内存压力风险。
- 触发条件/步骤：兼容服务或中间代理返回恶意/异常 URL；生成请求已获云授权。未调用真实服务，不能宣称现有官方服务会这样响应。
- 定位/调用链：`dsh-xxj-design/src/providers/seedreamTransport.ts:205-229`；`requestSeedreamImage → first.url → fetch → arrayBuffer`。
- 原因：把上游响应当可信下载指令，缺少 URL allowlist/协议校验/下载上限。根因静态明确，实际可利用性待验证。
- 影响：云传输、本机网络与内存、输出后处理；不能凭此断言 API Key 被转发，因为下载没有附加 Authorization 头。
- 修复建议：只允许 HTTPS 和明确受信主机/CDN；禁用或逐跳验证重定向；限制 Content-Length/实际字节、MIME 与超时；优先 b64 受控响应。
- 副作用/验证：官方临时 URL 域名需配置而非硬编码错误；用 mock URL 验证非 HTTPS、内网、跨域、超大响应、重定向和正常 CDN。

### XXJ-BUG-0020：Seedream 重试只认 idempotencyKey，不验证请求指纹

- 基础信息：幂等/数据一致性；Medium；高概率，动态重试验证待补。
- 问题详情：`CloudProvider.cache` 和 `attemptedKeys` 只按 idempotencyKey。相同 key 但不同 source、Prompt、assetSpec 或模型请求会返回旧缓存，而不像 `FakeProvider` 那样比较请求指纹。若首次 key 对应云调用，后续 `maxCloudCalls=0` 的冲突请求也可能在预算检查后被缓存命中。
- 预期/实际：同 key 不同请求应拒绝；实际可复用错误资产和用量，隐藏请求变化。
- 触发条件/步骤：同 Provider 实例以相同 key 调两次，第二次更改 prompt/source/asset，缓存存在。未动态执行最小探针。
- 定位/调用链：`dsh-xxj-design/src/providers/cloudProvider.ts:55-90`；对照 `fakeProvider.ts:12-18,43-50` 已有 fingerprint 防护。
- 原因：缓存键未绑定 canonical request，Provider 实例又未限定模型/请求域。根因静态明确，主 Host 当前 key 是否可碰撞需结合实际生成策略验证。
- 影响：重试、Prompt 修订、不同任务共享 Provider 时的资产与审计；可能错误跳过云调用或复用旧图。
- 修复建议：像 FakeProvider 一样保存并比较 canonical request fingerprint；冲突拒绝，缓存命中前也校验预算/隐私和输出文件。
- 副作用/验证：需要明确 seed/时间字段是否属于身份；测试同 key 同请求、同 key 改 Prompt/source/asset/budget、输出文件被删后的行为。

## 5. 潜在缺陷

这些项目前可能正常运行，只有在特定输入、环境或后续接入时才出现；不计入已确认 Bug 数。

### XXJ-POT-0001：云构造失败在 polish 合并后会丢失回退标志

- 位置：`dsh-xxj-design-host/host.js:1298-1337`，尤其 `1332-1336`。
- 条件：云构造失败、基础轮本地生成、随后发生至少一轮 polish 重生。
- 依据：基础 `produce` 的 execution.mode 为 mixed；`producer` 最终返回 `{...base, assets:result.assets, execution:{...base.execution,routes:result.routes}}`，不会重新根据合并 routes 计算 mode；`polish-loop.js` 只按 assetId 合并路线。
- 可能结果：即便所有最终可见资产都是 comfyui，execution 仍标 mixed；路由 fallback 语义随轮次合并难以解释。
- 验证需求：云构造失败+两轮打磨+逐资产最终路由检查。与 XXJ-BUG-0015 共享“构造与真实执行混淆”的背景，但这里是独立的状态合并问题。

### XXJ-POT-0002：缺 `module.registerHooks` 的旧 Electron 私有 Sharp fallback 不完整

- 位置：`dsh-xxj-design/src/image-runtime/child.ts:25-38,47-57,128-133,171-184`；各 operation 的静态 `import sharp`。
- 条件：目标 Electron Node 不支持 `registerHooks`。
- 依据：fallback 仅设置 `globalThis.__DSH_PRIVATE_SHARP_REQUIRE__`，仓库未见读取该全局变量的代码；operation 仍直接 import sharp。
- 可能结果：加载宿主 Sharp 或启动失败，破坏零 Sharp 父进程/私有版本隔离。
- 验证需求：确认实际支持的 Electron/Node 版本并在该版本冷启动；不能仅凭当前 Node 26 通过就判定旧版兼容。

### XXJ-POT-0003：RoutedProvider 健康检查未传取消上下文

- 位置：`dsh-xxj-design/src/providers/router.ts:53-61,136-140`；`generate` 的 context 未传给 `primary.healthcheck`。
- 条件：primary healthcheck 实现自身无超时或长时间 pending，调用方取消。
- 可能结果：路由在健康检查阶段无法及时取消，fallback 也不会执行；不同 Provider 的超时能力决定实际影响。
- 验证需求：注入永不完成 healthcheck，确认当前公开路由的期望取消语义。内置 Comfy healthcheck 默认有 30 秒超时，故不是每次挂死。

### XXJ-POT-0004：私有运行时 lockfile 逐字节哈希会把等价重写视为失效

- 位置：`dsh-xxj-design/src/image-runtime/runtime-installer.ts:137-150`。
- 条件：包管理器重新格式化或重写 lockfile，但依赖版本和 integrity 未改变，或离线机器无法重新安装。
- 可能结果：已有可用运行时仍被强制重装，离线环境图像功能不可用；还可能触发安装锁/取消问题。
- 验证需求：保留相同语义依赖、只改变 lockfile 非语义内容后冷启动，并在断网沙箱验证。此项是健壮性风险，不断言当前正常安装必失败。

## 6. 架构设计问题

### XXJ-ARCH-0001：状态、文件和学习事件使用多套不完全一致的提交协议

- 证据：方向重试 supersede 不一致（XXJ-BUG-0003）、生产 publish/CAS 无同租约（XXJ-BUG-0018）、原生任务与 provenance 非原子（XXJ-BUG-0009）。
- 问题：不同链路分别发明 load-check、lease、receipt、outbox 和恢复规则；扩展状态时容易只改状态机，遗漏文件或学习侧。
- 影响：故障恢复语义难以证明，跨模块回归成本高。
- 建议：抽象统一的“准备—预留—发布—CAS—确认/补偿”协议，事件带实体 ID/轮次/代际；用同一组故障注入套件覆盖所有写链，而不是逐功能复制近似实现。

### XXJ-ARCH-0002：云授权、调用次数、成本和审计缺少统一预算模型

- 证据：需求是 `budgetCny`，Provider 用 `maxCloudCalls`，CLI 有共享计数，Host 逐资产重置，构造失败也记一次调用。
- 问题：金额、次数、真实请求、构建尝试、成本和 usage 没有共同语义；不同入口的授权强度不同。
- 影响：无法统一证明不超限，学习/审计数据也不适合直接结算。
- 建议：建立版本化 BudgetLedger，区分 authorized/reserved/actual/estimated/unknown；所有入口复用同一守卫，Provider 返回真实使用与不确定性。

### XXJ-ARCH-0003：公开预检与 Agent 预检的输入信任边界不一致

- 证据：`publish/preflight.ts` 按数组位置，`agent/publishReadiness.ts` 先按 ID 对齐并检查未知/重复；审核 transition 又不验证明细完整性。
- 问题：同一业务门禁在不同层重复实现，最严格的规则只存在于某条主链，公共 API 与状态入口可绕开。
- 影响：未来 UI/ZCode 或其他调用方容易得到不同结论。
- 建议：把资产—报告绑定、完整性、聚合一致性放到最底层共享契约，所有入口只负责适配，不各自补强。

## 7. 技术债务

### XXJ-DEBT-0001：宿主锁文件仍声明旧 Sharp 版本

- 位置：`dsh-xxj-design-host/package-lock.json:20-25` 的 `../dsh-xxj-design.dependencies.sharp` 为 `^0.34.5`；核心 `package.json:46`、核心 lock 和运行时 fixture 均为 `0.35.5`。
- 风险： clean install/打包解析可能与当前开发目录不同，重新引入历史原生模块冲突；不能仅凭当前 node_modules 正常就认定 clean install 安全。
- 建议：通过正常依赖更新流程重新生成 Host lock，并在干净临时目录做只读依赖树/安装验证；本次未执行安装，实际影响待验证。

### XXJ-DEBT-0002：技术文档存在明显陈旧内容和编码异常

- 位置：`dsh-xxj-design/docs/TECHNICAL_MANUAL.md:3` 基线仍 2026-12-10；`29` 写五维而当前六维；`45` 等保留旧测试计数；多行中文在 UTF-8 读取中呈乱码。
- 风险：文档被指定为技术契约，却会误导状态机、测试基线和验收判断；历史 README 也有未完成能力与后文已跑通并存。
- 建议：修复编码后按当前代码重生成事实表，明确“当前事实/历史证据/规划”三种区域；不要在报告中把文档陈旧当作功能 Bug。

### XXJ-DEBT-0003：运行时源 fixture 重复，Host 发布文件清单需要手工同步

- 位置：`dsh-xxj-design/image-runtime-fixture/` 与 `dsh-xxj-design/src/image-runtime-fixture/` 两套 lock；`dsh-xxj-design-host/package.json:17-55` 手工 files 列表，根目录还有 `gui-task-detail.js` 等未列入的辅助模块。
- 风险：版本漂移、漏打包、测试使用源码目录而发布包结构不同。
- 建议：保留单一 fixture 事实源；包内容使用契约测试或 `npm pack --dry-run` 在允许时验证；区分未使用旧文件和真正发布依赖，不直接删除。

### XXJ-DEBT-0004：冻结 iframe GUI 与目标 DSH React Slot 长期并存

- 位置：`dsh-xxj-design-host/client.js`、`client/gui-server.js`、`client/gui.html`；`docs/FRONTEND_BACKEND_BOUNDARY.md:73-83` 已明确其为历史技术债。
- 风险：两套 UI 约束、主题与消息协议增加维护面；CSP 允许 inline style，大量单文件压缩样式降低可维护性。
- 建议：不继续扩展旧 GUI；后续按既定独立前端阶段迁移，保留后端 service 为唯一事实源。当前未将其判为功能 Bug。

## 8. 优化建议

### XXJ-OPT-0001：为本次故障边界建立最小确定性回归矩阵

- 优先加入：四商品方向轮次、blocked 重试崩溃恢复、审核矛盾、子进程代际、安装中 dispose、错误密钥保留 intent、预检乱序、云构造 0 调用、取消不进入 Provider。
- 价值：这些恰是现有 240/89/48 测试通过仍未覆盖的边界，比单纯增加正常路径用例更有效。

### XXJ-OPT-0002：统一异步取消与超时错误分类

- 建议：定义 Abort、Timeout、Authorization、Budget、AdapterInvalid、ProviderUnavailable 等错误类别；仅业务可恢复错误允许 fallback，系统控制异常必须传播。
- 价值：减少“取消变 fallback”“超时报模型失败”等误导和不必要生成。

### XXJ-OPT-0003：收敛公开输入 Schema 与领域不变量

- 建议：审核报告、执行路由、快照顺序、来源证明等不变量尽量在 Zod superRefine 或单一 verifier 中表达；不让工具层、打包层各自实现一部分。
- 价值：错误在副作用之前被发现，减少不可恢复中间态。

### XXJ-OPT-0004：为真实环境补充分层验收而非一次“全通过”

- 建议：依次做 dist 冷启动、私有运行时无网复用、DSH 插件启停、真实会话模型、ComfyUI 单资产与多商品、mock 云预算、最后经明确授权的小额云测试。
- 价值：能区分 TypeScript/mock 通过、桌面集成通过、真实生成通过和费用安全通过。

### XXJ-OPT-0005：改进敏感词校验的词法与语境测试

- 位置：`dsh-xxj-design/src/prompt/locks.ts` 的窗口式 `isNegatedUse/isAssertiveUse/isSoftVisualContext`。
- 建议：补充英文复杂句、多个敏感词、远近否定、材质与视觉描述共存的语料，避免 12/20/24 字符窗口误放行或误伤；以真实模型输出做校准。
- 价值：降低 Prompt 局部回退过多或未确认宣称漏过的概率。该项是质量优化，不在无反例时宣称已有漏洞。

## 9. 修复优先级

| 优先级 | 建议顺序 | 原因 | 推荐验证门槛 |
| --- | --- | --- | --- |
| P0（先阻止成本与主链不可逆风险） | XXJ-BUG-0001 云预算；0002/0003 方向轮次与重试；0004 审核一致性 | 可超用户费用预期，或让正常任务无法生产/交付 | mock 全链预算；多商品/重试；矛盾审核零副作用拒绝 |
| P0（运行时稳定性底座） | XXJ-BUG-0005/0006/0007；随后验证 0017 | 所有图像功能依赖子进程，安装/退出竞态会放大其他故障 | dist 冷启动、慢安装、慢退出、dispose 和双进程故障注入 |
| P1（数据与来源完整性） | XXJ-BUG-0008/0009/0010/0012/0015 | 错误发布判断、源图不可用、证据失真 | 乱序/缺失/混合输入、构造失败用量、冷恢复 |
| P1（费用与外部输入） | XXJ-BUG-0016；高概率 0018/0019/0020 | 取消后继续生成、发布竞态、不可信 URL、错误缓存 | 不调用真实云，先 mock 验证；真实云需另行授权 |
| P2（可恢复性与辅助模块） | XXJ-BUG-0011/0013/0014 | 瞬时失败/错误配置/乱序数据下异常，有可人工恢复路径 | 保存失败重试、错误密钥只读、乱序快照 |
| P2（债务与验收） | XXJ-DEBT-0001/0002；XXJ-POT-0001～0004；架构项 | 防止 clean install、文档和环境差异再次引入问题 | 干净依赖解析、文档校对、目标 Electron/离线环境验证 |

**推荐实施顺序注意事项**

1. 先写能复现问题的测试，再改代码；不得把当前错误断言（例如构造失败 cloudCalls=1）直接当成必须保留的契约。
2. 预算、状态和学习协议的修复需一起设计兼容/迁移策略，避免旧签名状态再次不可读。
3. 运行时修复先在真实 dist spawn 形态验证，不能只跑 tsx `--import` 测试。
4. 本报告不建议为了清零数量而拆大改；P0 每项都应有明确回归和失败证据。

## 10. 检查总结

### 10.1 代码质量判断

项目有较强的工程防护意识：严格 Schema、状态签名、revision CAS、文件路径防链接、任务租约、发布回滚、Provider 授权、私有 Sharp 子进程和大量故障测试均已存在。本次执行的 **48+89+240+4=381 项测试全部通过，核心 typecheck 通过**，说明正常路径和大量已有边界具有较好回归基础。

但测试全绿不能覆盖尚未建模的故障。当前最薄弱处不是普通输入校验，而是**跨层提交语义**：云预算从需求到执行的断裂、方向重试从状态到学习/文件的断裂、运行时安装/退出代际、审核明细与聚合的断裂。这些问题往往发生在异常时序、多商品、重试、取消和恢复阶段，且可能在产生费用或文件副作用后才暴露。

### 10.2 最严重的问题

- **费用边界**：XXJ-BUG-0001。当前 Host 不能执行用户人民币预算上限，多资产和打磨均可继续云调用；这是最高优先级的成本安全问题。
- **主链阻断**：XXJ-BUG-0002/0003/0004。多商品方向计数、blocked 重试恢复、矛盾审核分别可把任务置于无法推进的状态。
- **运行时底座**：XXJ-BUG-0005/0006/0007。安装无法按信号取消、dispose 后仍可 spawn、旧 exit 误杀新 pending，会影响所有图像能力。

### 10.3 最需进一步验证的事项

1. XXJ-BUG-0017：两个真实进程下，活安装锁被抢后的实际目录损坏形式。
2. XXJ-BUG-0018：生产 publish 后、CAS 前并发状态转移的精确竞态。
3. XXJ-BUG-0019：真实兼容服务的 URL 类型、CDN/重定向契约与下载限制；不可将 mock 风险当作真实服务漏洞。
4. XXJ-BUG-0020：同 idempotencyKey 不同请求的动态缓存行为，以及 Host 是否可能生成这种碰撞。
5. XXJ-POT-0002：目标 Electron 版本对 `registerHooks` 的支持及 dist 私有 Sharp 冷启动。
6. XXJ-DEBT-0001：干净安装时 Host 旧 lock 元数据对 Sharp 实际解析的影响。
7. 原始审查时全部 P0 修复后的真实 DSH Desktop + 会话模型 + ComfyUI 全链尚未执行。后续 2026-12-14 已完成一次真实运行至生产与审稿，但因 `review-needs-human` 未通过，未覆盖 publish-ready 与打包；详细结果见本文件顶部。

### 10.4 执行限制与完整性说明

- 本次未修改任何产品源代码、测试、配置、依赖或资源；未执行 Bug 修复，未建立持续追踪机制。
- 并行只读审查初期，一个子任务误改了 `dsh-xxj-design/src/image-runtime/client.ts` 和 `dsh-xxj-design-host/tests/mixed-production.test.mjs`。经 diff 确认是其操作后，已立即恢复至审查前 Git 版本；后续子任务均限制为只读。该过程不改变本报告所列问题的判断，也不作为产品代码修改交付。
- 本文件是唯一新增交付物；不提交、不推送 Git。
- 报告不声称“项目全部 Bug 已找完”，只对已列出的定位、证据与未验证边界负责。
