# dsh-xxj-design-host

独立 DSH Host 插件，把 dsh-xxj-design 的 Agent 状态机工具注册到桌面 profile。默认仅允许本机 ComfyUI；mixed 模式可在配置级授权后调用已配置的云 Provider，模型不能提供状态目录、存储密钥、Provider、预算、时钟、资产路径或审查结论。

## 当前状态（2026-12-12）

- **工具**：Host 全局注册 16 个业务工具和 1 个技能加载工具；默认 native-session 模式另注册源图读取工具，共 18 个。
- **基线**：核心方向/状态关键回归 184/184（10 个文件；全量未重跑，上次全量 622/623，唯一失败为已修正旧断言）、Host 237/237、preset 4/4；核心 typecheck/build 通过。
- **D7 已接线**：用户指定风格优先、方向/风格进入交付与提示词、资产矩阵接管槽位、scene 分支保留 AI 正向提示词。
- **D1 第 1 批已接线**：AI 方向候选（3 个、视觉差异校验）、AI 文案（4 标题 + 卖点、事实锁）、AI other 槽位模块与顺序；Host 新增 `direction-planning.js` / `copy-planning.js` / `module-planning.js`，无适配器或非法输出时显式回退并返回原因。2026-12-12 修复核心状态门禁：此前 `beforeExecute` 注入的 AI 计划一旦合法，`sample_agent_directions` 会在 3 次真实生成后提交失败；现由采样证据哈希绑定放行（离线验证，真实会话未跑）。
- **D2 已接线**：四层事实锁、硬锁移出正向提示词、敏感词分级、AI patch 字段级回退；`prompt-adapter.js` 指令改为软层放开、硬锁写 negative；事实来源仅 `user` / `image` 高置信可断言。
- **D4 已接线**：`polish-review.js` 用当前会话视觉模型逐张审图，`polish-loop.js` 最多两轮只对问题资产定点重生；未接受时核心审稿门禁与 Host reviewer 均强制 `needs-human`。
- **D4.5 已接线**：方向规划请求注入版本化「AI 默认外观」规避清单；打磨审图把默认外观作为参考提示；评分器 v4 的 `realism` 六维在核心侧计算并记录。
- **D5 已接线**：`complete_agent_production` 提交后把非白底资产指纹写入 `<outputDirectory>/appearance-ledger.jsonl`；`plan_agent_delivery` 规划期对比最近 20 条，撞车时在 warnings 中提示「换构图骨架或换来源」。
- **D3 已接线**：生产与方向采样 Provider 开启 `verifyWorkflowObjects`，提交前用 ComfyUI `/object_info` 校验节点类与 checkpoint；按 checkpoint 族补齐 SDXL/SD1.5 必需负向词。
- **真实全链**：2026-12-09 最小完整交付层已跑通并交付 `complete-v1`；2026-12-10 D7 冒烟通过 `.e2e/demo-2026-12-10-d7c`（phase `completed`，review `passed`，终态 2 条 `recipe_observations`）。
- **权威文档**：根目录 `IMPLEMENTATION_PLAN.md`（计划）、`NEXT_SESSION_HANDOFF.md`（交接/基线）、`dsh-xxj-design/docs/TECHNICAL_MANUAL.md`（技术契约）。

> 本文后面的“历史切片 / 上一阶段 / 当时”段落保留为开发记录；其中的测试数字与“未完成”结论只代表当时，不是当前基线，也不得用来判断现在是否完成。

## 全模式可用

Host 是顶层 profile bundle，16 个业务工具和以下会话能力均为全局注册：

- `product-page-designer` 技能 provider；
- `load_product_page_designer` 技能加载工具；
- 商品页设计路由提示词；
- `ask_agent_user_once` 等业务工具。

因此标准、PTC、Cordis、minimal 和其他兼容模式都不需要切换模式：

- 标准、PTC、Cordis 使用模式自带的 `skill("product-page-designer")`。
- minimal 等没有 `skill` 工具的模式使用 `load_product_page_designer`。
- 所有模式使用同一套全局业务工具、Host service 和 TaskStore。
- local-only 允许当前 DSH 会话完成商品理解与分组；`cloudProcessing=false` 只禁止后续云端图像生成，不应阻断分析。

`dsh-xxj-design-preset` 是可选的“商品页设计”增强模式：它保留 DSH 标准模式全部工具和配置，并在标准 persona 上追加商品页设计职责。不安装该 preset 也不影响插件在其他模式完整使用。

## 工具

Host 全局注册 16 个业务工具和 1 个技能加载工具。默认 native-session 模式还注册 `get_agent_source_images`，共 18 个工具；`ctx.xxjDesign.listTools()` 返回业务工具。

Cordis 4.x 的 effect disposer 是 callable thenable；Host 注册结果必须同步保存，不能 `await` disposer 本身。所有工具、技能 provider、系统提示词和 GUI 路由统一通过 `lifecycle.js` 调用清理，避免注册后自销毁和停用自死锁。

- load_product_page_designer（全局技能加载）
- intake_agent_images / group_agent_images / update_agent_requirements / delete_agent_task
- analyze_agent_products / propose_agent_skus / confirm_agent_skus
- sample_agent_directions
- plan_agent_delivery
- ask_agent_user_once / submit_agent_user_answers
- start_agent_production / complete_agent_production
- review_agent_assets / evaluate_agent_publish_readiness / package_agent_assets

每次导入都会创建独立任务，同图重复导入也使用新的 taskId。删除历史任务时，`delete_agent_task` 根据 taskId 和当前 revision 定位任务，并通过会话向用户确认；删除结果会报告无法安全清理的文件。

## DSH GUI 首切片

本插件仅在 DSH 桌面版实现与验收，提供原生右侧栏工作台与完整 GUI（`/api/__dsh_xxj_design/gui`）；不得交付独立 Web 版，也不得以 Web 页面、隔离浏览器或 HTTP 路由证据替代真实桌面窗口验收。右侧栏通过同源 iframe 复用完整 GUI，并提供任务、设计台、设置三个紧凑页签和新建/展开入口；完整 GUI 作为宽屏增强，不维护第二套业务状态机。设置中心包含常规、模型中心、ComfyUI 工作流、运行模式、功能开关和高级六个选项卡；能力清单驱动导航与可用性，未实现能力明确标为计划中。插件管理器友好名由 `locale/en.json` 与 `locale/zh.json` 的 `meta.title`/`meta.description` 提供；右侧栏在 `sidebarRight.mounted` 发布已采用 surface 的会话后自动打开 `listing-design` tab，失败按 0/50/250/1000 ms 有界重试，并在 dispose 时清理订阅与定时器；tab 注册同时提供 Guide 条目，支持同会话关闭后手动重开。

任务首页已接入真实 `tasks.list`：宿主复用同一 `FileAgentTaskStateStore`，通过新增只读 `peek(taskId)` 校验签名状态与高水位锚点，不获取锁、不恢复 intent、不迁移旧 Schema。GUI 只接收 taskId、revision、phase、商品/原图/资产/已选方向计数与时间投影，不返回源图路径、状态哈希或包路径；无法验证的状态文件单独隔离并提示，不伪造演示任务。任务状态与锚点读取会拒绝符号链接/目录联接、非普通文件和多硬链接文件，并在打开后复验文件身份；任务列表分页包含 totalReadable、total、hasMore、全局与页内 unreadable/unreadableTotal/unreadableTruncated，并通过随机 sentinel 与根目录身份复验枚举及每次 peek 前后的绑定；前端展示真实总数、可枚举候选数、本页验证数量、更多结果与截断诊断提示。新建任务已接入有界上传与真实持久化；mixed 云优先生产、暂停或本地回退及资产路由证据已接入，cloud-only 与 AI 工作流仍为计划中，方向对比与交付审核仅开放只读预览。

GUI 执行保持 fail-closed：默认仅本地 ComfyUI；未授权 mixed 与 cloud-only 模式在保存和冷读执行时均明确拒绝，本地模式开启云端增强也会校验失败而不是静默清除。HTTP 适配器仅允许白名单 GET 方法，凭据与设置写操作必须通过认证 POST；任务首页用请求代次防止旧响应或旧错误通知覆盖最新列表。GUI/静态资源与 API/媒体分别注册为 `connection.fetch.register` 的 exact Fetch routes；DSH admission 在调用 route 前完成认证并注入 `Peer`。当前 DSH 的 `webServer.register` dispatch 只调用 `handler(req,res)`，不再提供旧 `auth`/`peer` 参数，因此不能继续依赖已过期的 WebServer auth selector。API 与媒体只允许 owner Peer 访问，未认证请求由 DSH 统一返回 401；插件侧同时保留同源、方法白名单、有界 body 与媒体权限校验。GUI 路由统一发送 CSP（`frame-ancestors 'self'`、`script-src 'self'`、`object-src 'none'`）、`X-Frame-Options: SAMEORIGIN`、`nosniff`、同源 Referrer-Policy 与禁用相机/麦克风/地理位置的 Permissions-Policy；页面、静态资源与错误响应均覆盖。

模型中心通过凭据代理保存 API Key，并调用供应商 `/models` 自动发现模型；密钥不写入设置文件。ComfyUI 支持校验并导入 API 格式工作流草稿，导入不会入队或执行。混合模式是配置级授权：方向样张保持本地，生产资产优先云端，云 Provider 构造或生成失败按 pause/local 策略暂停或回退本地，并记录逐资产路由证据；回退路由的 cloudCalls 同时计入已失败的云端尝试。

## 本地安装

1. 先在 dsh-xxj-design 执行 npm run build。
2. 在桌面 profile 的 package.json 添加 file:D:/dsh工作区/dsh-xxj-design-host 依赖，并把 dsh-xxj-design-host 加入 dsh.profile.bundles。
3. 在 profile 目录执行 npm install；若 `dsh plugin --profile desktop list --depth 0` 未列出宿主，先核对 profile `pnpm-lock.yaml` 与 `node_modules/.pnpm/lock.yaml` 的 installed-state 是否一致。CLI 无 desktop restart/reload 子命令；安装修复后以真实 GUI 路由与插件列表共同确认加载，再按需在用户授权下刷新客户端。

默认状态、样张、生产图与交付文件夹位于 ~/.dsh/data/dsh-xxj-design-host/。存储密钥由宿主生成并保存在状态目录；也可用 DSH_XXJ_DESIGN_STORAGE_KEY 显式注入。Agent 学习库默认位于状态目录的 agent-learning.sqlite，可通过 learningDatabasePath 显式配置；宿主用 ephemeral store 按同步调用打开/关闭，避免生命周期泄漏。分析、方向、生产、审稿与打包工具共享同一学习库，completed 状态必须持有 applied 学习回执。默认只允许读取 dsh-xxj-design/fixtures，可在插件配置中扩大 allowedSourceRoots。

## 真实本机 ComfyUI E2E

先确保 `http://127.0.0.1:8188/system_stats` 返回 200，然后执行：

```bash
npm test
node tests/real-comfy-e2e.mjs
```

脚本用模拟的 DSH `tools` / `userQuestions` 服务依次调用十六个工具（含 SKU 提出与显式确认、发布就绪评估），但 Provider、工作流、图片生成、确定性评分、持久化、审查与文件夹交付均走真实本机实现。每次运行在 `.e2e/<timestamp>/` 保存 `e2e-result.json`、状态与产物，并把最新目录写入 `.e2e/latest-path.txt`。`npm test` 的工具与生命周期用例覆盖：工具注册、严格输入负向回归、提问失败不落状态、答案提交、opaque Provider 同步身份与 alpha 像素转换、Cordis apply/dispose 逆序释放与幂等性、注册失败清理、真实 Provider 生产后 CAS 失配的 staging 清理、发布后清理失败返回告警回执、rollback 删除失败后保留磁盘回执并在宿主重建时恢复重试、未知回执不得删除任意路径、disposer 清理失败后可重试且不重复成功项，以及标准化真实源图的确定性哈希/尺寸/无 alpha 契约。GUI 切片另覆盖设置原子保存/冲突/冷读、模型发现缓存、工作流导入与链接路径防护、secret 补偿、HTTP 认证与状态码、dispose 重试、真实任务投影脱敏与坏任务隔离、新建任务有界图片上传与安全落盘、UI Core 能力声明和加载/失败状态；上一插件功能切片宿主全量 79/79/0/0（duration 13031.6939 ms）；历史 2 个 Windows 符号链接 skip 已改用 junction fallback 实际执行拒绝边界。当前学习闭环切片宿主全量 103/91/12/0，12 失败为 GUI 单进程跨文件 DOM 污染与 normalized-source spawn EPERM，逐文件 GUI 4/4 通过；GUI settings、taskStore learning guard、state/output/storage-key/pending-publications 路径加固及学习/生产/注册/mixed 测试通过。SKU P0 切片宿主全量 105/93/12/0，12 失败仍为 GUI 单进程跨文件 DOM 污染与 normalized-source spawn EPERM；宿主 SKU E2E、路径加固、学习 guard、生产/注册/mixed 定向 44/44 通过。发布就绪门禁切片宿主逐文件全量 105/104/1/0，唯一失败为 normalized-source 子进程 `spawnSync EPERM`；注册、SKU E2E、学习 guard、路径/发布回滚与 mixed 定向 38/38 通过。审稿失败修订切片宿主逐文件全量 121/120/1/0，唯一失败仍为 normalized-source 子进程 `spawnSync EPERM`，UI core 3/3 单独复跑通过；host-state-path-hardening 35/35、host-registration 17/17、host-sku-e2e 2/2。review-failed 全量重生成时 attempt>=2 使用独立资产目录与带 attempt 的幂等键，失败 attempt 资产与逐资产审核完整归档；pending/回滚在 revision、phase、attempt 错配时保留回执与资产，旧 attempt 永不自动清理。该结果不代表真实桌面验收。当前脚本路径在方向选定后调用 `plan_agent_delivery`，冻结动态图片计划、标题候选、卖点、规格、SKU 来源映射与发布检查，再按计划完成生产与完整逐资产审查；审查后调用 `evaluate_agent_publish_readiness`，只有 `publish-ready` 才允许 `package_agent_assets` 创建目录，draft 与 legacy-unverified 均拒绝交付。目录校验包含 `delivery.json`、`sources/` 来源图与 `deliveryHash`，新流程不再生成 ZIP。2026-12-09 已完成最小完整交付层真实 E2E；2026-12-10 的 D7 冒烟因 ComfyUI 服务挂起阻塞，待重启后重跑。

`real-comfy-e2e.mjs` 在不修改生产代码的前提下包装本机 `fetch`，捕获实际发往 `http://127.0.0.1:8188/prompt` 的请求体、SHA-256、HTTP 状态与 prompt ID。三张方向样张必须分别携带唯一 directionId，并逐项包含该候选的 palette、composition、lighting、backgroundGuidance、positiveHint 与可选 negativeHint；因此请求级证据可直接证明方向语义到达真实 ComfyUI，而不是仅凭生成结果或 seed 推断。

真实 fixture 先由 `.e2e/prepare-normalized-source.mjs` 做可复现输入标准化：保留完整商品像素，按颜色距离提取商品层并移除边缘连通杂点，合成到固定暖调径向摄影台，输出 1024×1024 无 alpha PNG。原 fixture SHA-256 固定为 `ed5d12b03aebeaa97d1b4ac31edc06a9b436bde964ff76f7ea2ba7588a0e0fcd`，标准化源图 SHA-256 固定为 `c783d5ee9245b2e8a605e88932c904ed213fb19f5009c47bbf56e204e4dd4cd1`。该步骤只准备真实输入，不修改评分器、阈值或审查规则；生成样张仍由真实 ComfyUI 产出并通过同一确定性门禁。

本机 ComfyUI 的 SaveImage 可能输出带 alpha 的 PNG；宿主在 Provider 边界通过独立图像子进程去除 alpha，保留像素内容与 `comfyui` / `localOnly` / 单图批次能力，不修改确定性评分器门禁。Host 父进程不加载 Sharp/libvips。

## 资源生命周期与失败清理

方向样张与生产资产均先写独立 staging。方向样张商品 ID 目录段使用 SHA-256，provider 原始输出只清理 providerOutputRoot 内的 regular file，越界路径不删。方向样张在 CAS 后原子发布最终目录；生产资产通过 `publishAssets` 在 CAS 后发布，`discardAssets` 清理发布前失败，`publication.rollback` 仅回滚确认未提交的发布后失败。保存结果不确定时先冷读状态，确认已提交则保留资产。方向样张按解析后的 outputDirectory、taskId 与 productId 在模块级队列中跨工具实例串行完成生成、CAS、发布、保存与清理，等待期间取消不会执行后续生成。ComfyProvider 后处理使用隐藏 attempt 目录，失败或取消会恢复旧资产并清除新产物；旧资产备份独立于 attempt，恢复失败时保留备份并报告路径。发布后 staging 清理失败会以 warning 回执返回，正式资产与 rollback 能力保留。宿主在 `stateDirectory/pending-publications/<taskId>.json` 按 taskId 原子保存 pending 发布回执（tmp + rename），记录版本、taskId、正式资产目录及每个资产的 assetId/hash/path。宿主启动时从磁盘重建并校验回执结构、taskId、目录与资产路径边界；未知或越界回执直接拒绝，绝不据此删除任意路径。多 attempt 回执还校验 productionAttempt 与目录形状：attempt=1 兼容旧目录，attempt>=2 仅接受 `production/<taskId>/attempts/<n>/assets`；回滚预检与实际删除在同一租约内复核 revision、phase 与 attempt，任何错配或 ownership 变化都保留回执与资产，禁止删除较早/较晚 attempt。rollback 先冷读任务状态：确认资产已提交时只持久删除回执，不删除合法资产；确认未提交时才删除已发布资产，再持久删除回执。任一步失败都保留回执供重试；下一次发布会先复用回执完成对账或清理旧资产。commit 只有在回执持久删除成功后才释放 pending 状态；发布后的 staging 清理失败只产生 warning，不丢失已落盘回执。方向样张在未知提交状态时保留最终目录与持久回执，恢复冷读后按回执和已提交证据幂等对账；提交成功后若 staging 清理失败，返回 committed 结果与 warning，不把已提交任务误报为失败；未提交时一次性聚合原始、冷读与清理错误。交付文件夹先以 mkdir 原子保留目标路径再提交暂存目录，既有目录只验证采纳、绝不覆盖（包括既有空目录）；未提交清理失败时保留目录并聚合原始与递归删除错误；旧 ZIP API 的 unlink 失败仍保留原包并聚合原始错误。场景分支仅保留按输入哈希复用的 RMBG 源图蒙版缓存；同 inputHash 的并发蒙版请求共享 in-flight，缓存以 tmp + rename 原子发布，同一正式资产路径的生成关键区串行执行。

Cordis `apply` 为异步函数，完成后返回幂等 disposer：按注册逆序 await 同步或异步释放函数，最后关闭状态锚点；清理失败时保留失败项并允许再次调用重试，已成功项不会重复释放，全部清理成功后才标记 disposed。后续注册失败时也会逐项 await 已注册项的 disposer，并以 AggregateError 保留注册主因与同步/异步清理错误；直接故障注入回归覆盖该回滚路径。真实 ComfyUI E2E 同样通过 `apply` 注册并在 `finally` 中 `dispose`。

2026-12-03 完整交付层前的历史本机实跑已闭环到 `completed`（尚未包含 `plan_agent_delivery`）：任务 `agent_task_f2760827c6763c1ab76a827d`，最终 revision 9；三个真实 ComfyUI 方向请求与一次生产请求分别携带 `sharp-clean-editorial`、`warm-editorial`、`soft-lifestyle` 及生产方向语义，且均返回 HTTP 200。三张样张中两张通过五维门禁，自动选择 `direction_candidate_084e6cafe492040b3f36`（总分 433.39；productFidelity 99.41、brandFit 90.59、platformReadability 72.78、composition 90.66、differentiation 79.95），生产图审查 `passed`。ZIP 仅含 `assets/001-asset_7de5f14e933b3f9b519d.png` 与 `package-contents.json`，SHA-256 为 `35ae1e169903f2a716f3435464d8975e4ad1791eaee19c681e5d22e0058a054c`。完整证据位于 `.e2e/2026-12-03T09-10-46-588Z/e2e-result.json`（SHA-256 `e3c1f650982ff10340a555b6a3aa8bc5f6a06ada919deb8d2e22082e77781c0c`）。该历史证据不替代 2026-12-09 与后续 D7 验收。

桌面 profile 已登记 `dsh-xxj-design-host` 的 file 依赖与 bundle，并通过 junction 链接到本目录。2026-12-04 修复了 pnpm installed-state：profile 锁文件已包含宿主，但 `node_modules/.pnpm/lock.yaml` 未同步，导致 `dsh plugin --profile desktop list --depth 0` 不显示宿主；同步该文件后列表为 16 个包并明确包含 `dsh-xxj-design-host@file:D:/dsh工作区/dsh-xxj-design-host`。Cordis `apply`/`dispose` 注册、逆序释放、幂等释放、注册失败清理与十六工具契约由 `npm test` 覆盖。CLI 没有 desktop profile restart/reload 子命令；installed-state 修复后旧版 GUI 路由已在当时进程中加载，但当前 `connection.fetch` 认证迁移尚未由运行中的 DSH 重载，不等于新版路由、客户端右侧栏/renderer 或 Desktop Peer 来源已验收。真实工具链 E2E 使用模拟的 DSH `tools` / `userQuestions` 服务，但 Provider、评分、状态机、审查与文件夹交付均为真实本机实现。

## 验收边界

插件注册、工具调用、真实本机 ComfyUI 生成、本地审查与交付文件夹冷恢复必须分别取证。真实云调用必须另行取得用户授权并单独取证；本轮 mixed 验收只使用 mock 云 Provider 与本地回退，不代表真实云生成已验收。needs-human 自动放行不属于本插件验收范围。

历史完整交付层与目录改造独立终审（早于右侧栏与 Peer 迁移）：代码 GO（P0=0、P1=0、P2=1，仅剩宿主 delivery Schema 内层对象指导性不足，库内 strict 校验兜底）；测试/证据最终 GO（P0=0、P1=0、P2=0）。固定 13 个文件测前、测后零漂移；该阶段最终库 361/361、宿主 13/13 通过，新增已发布目录成员篡改回归覆盖验证器与冷恢复双拒绝。该历史阶段未执行真实 ComfyUI E2E 与运行中 GUI 热加载；当前宿主路由加载状态见下文，不等于 renderer/客户端热加载已验收。

GUI 首切片六项 P1 整改已获独立代码与证据复审 GO（P0=0、P1=0）；任务首页切片也已获独立代码与证据复审 GO。第三轮剩余 P2 已整改：任务列表通过随机 sentinel 与根目录路径/dev/ino 身份绑定枚举，并在枚举项、每次 peek 前后和返回前复验；结果区分 totalReadable、total、页内诊断与全局诊断，前端展示真实总数、更多结果及前 100 条截断边界；目录与设置临时文件清理失败不再吞掉，核心读取/写入/目录同步的 close 失败保留主因并附清理错误。工作流从安全读取字节到解析执行保持同一已验证对象；BEGIN 失败不会泄漏 SQLite 连接，回滚与临时文件清理同时失败时保留 cleanupError，并已有直接故障注入回归。上一插件功能切片核心全量 381/381/0/0（duration 82851.2917 ms）、宿主全量 79/79/0/0（duration 13031.6939 ms）；历史 5 个 Windows 符号链接 skip 已由 junction fallback 实际执行并通过。当前学习闭环切片核心全量 437/416/21/0（21 项均为沙箱 spawn/spawnSync EPERM 或其直接断言）、宿主全量 103/91/12/0（12 项为 GUI 单进程跨文件 DOM 污染与 normalized-source spawn EPERM；逐文件 GUI 4/4 通过）；方向、包/E2E、状态与宿主定向回归分别为 22/22、25/25、34/34 与 64/64。第四轮独立只读复审给出学习闭环切片 SCOPED GO（P0=0、P1=0、P2=6），仅覆盖核心学习存储/投影/回执、Agent 方向与生产工具、宿主 GUI taskStore 与发布路径安全；P2 与未验边界见技术手册 22.8，不得外推为 core/host 全量绿、全仓 GO 或真实桌面验收。方向样张 abort 提前释放发布锁的 P1 已修复：调用方中止只拒绝该调用，操作仍在途时发布锁保留至其最终 settle；新增首次 provider 在途 abort 后同键第二次执行不得提前进入 provider 的直接回归。新建任务切片已接入真实上传字节校验、宿主安全目录落盘、同 taskStore 创建、任务列表刷新与详情跳转；前端覆盖文件读取乱序、创建成功进入详情和离开向导后的旧响应隔离。既有真实 E2E 完成任务已验证浏览器任务卡片、设置页往返、方向对比与交付审核只读预览；该浏览器验收使用生产 GUI API 与真实持久化任务，但不等同于运行中的 DSH Electron 插件已热加载。第三轮整改与 abort 发布锁修复已完成最终全量回归；mixed 执行切片已完成全量回归、隔离浏览器设置验收与独立代码/证据复审 GO（P0=0、P1=0、P2=0，34/34 零漂移）。历史 WebServer auth selector 迁移曾获独立代码 SCOPED GO 与证据 GO（36/36 零漂移），但后续按当前 DSH 0.2.2-rc.5 实现复核发现该契约已过期：HTTP dispatch 不会向 handler 注入 peer。当前代码已迁移为 `connection.fetch.register` 的 exact Fetch routes，GUI/静态资源与 API/媒体分开注册，API 使用 GET/POST 白名单与 streaming body，media 仅 GET；定向与全量宿主回归通过。旧真实宿主 GUI 200/API 401 仅证明历史路由加载，不证明新认证迁移已加载；客户端右侧栏/renderer、Connection Provider 完整语义与 Desktop Peer 来源仍未验收，不能以合成 Peer 夹具替代。

混合执行浏览器验收已通过：隔离宿主与内存凭据代理下保存测试 API Key、自动发现 2 个模型、选择兼容模型、勾选配置级云端授权并保存 mixed 修订 3；未授权首次保存被门禁拒绝，授权后冷读仍为 mixed。设置 API 与设置文件均不含密钥值，只保留 `cloudSecretRef`，模型发现请求确认携带授权头；990×734 视口无横向溢出。该验收未发起真实云生成，隔离服务与临时目录已清理。

任务详情、方向对比与交付审核只读预览已接入 `tasks.detail`：仅返回签名与高水位验证后的任务投影，媒体使用不含路径的 `mediaId`，并通过认证 GET `/api/__dsh_xxj_design/media` 读取。媒体根由宿主配置显式提供，读取时校验真实目录链、realpath 包含性、普通文件/硬链接/符号链接限制、打开句柄 dev/ino/nlink、32 MiB 上限、图片魔数与 SHA-256；请求代次保护避免旧任务响应覆盖新选择。当前仅开放只读预览，方向选择、审核通过/驳回与发布写操作仍未实现，界面明确标注。隔离 HTTP 适配器、真实 revision 9 完成任务与真实浏览器已验证任务卡进入方向对比、3 张方向样张与原图均以 1024×1024 加载、交付审核页资产展示、页面无本地路径文本且 990×734 视口无横向溢出；该证据不等同于运行中的 DSH Electron 插件热加载。

新建任务向导已通过生产 GUI API、真实持久化状态与真实浏览器闭环：上传 64×48 PNG 后创建任务 `agent_task_71dd6bcf02ed9c049f3907f8`（revision 0、phase intake、1 张原图），任务列表与详情计数一致，认证媒体字节一致且 DOM 解码为 64×48；同时修复并回归了从新建页进入详情后页面标题与导航仍停留在来源屏的问题。浏览器验收仍使用隔离宿主与测试认证桩，不等同于运行中的 DSH Electron 插件热加载；mixed 执行与配置级授权已实现，但本轮未发起真实云生成。

2026-12-04 运行态核对仅属历史证据：PID 15692/49890 的 API 旧文案 `A browser-authenticated session is required` 表明迁移未在该旧进程生效；修复 installed-state 后，PID 6928/50224 的旧 `GET /__dsh_xxj_design/gui?surface=sidebar` 返回 200、旧 `GET /__dsh_xxj_design/api/tasks.list` 返回 401 与 `An authenticated host session is required`，并带安全头。后续按当前 DSH 实现确认 `webServer.register` 已不注入 peer，旧 auth selector 契约失效；产品已改为 `connection.fetch.register` exact Fetch routes 与新 `/api/__dsh_xxj_design` 前缀，但运行中的 DSH 尚未重启/重载，因此旧 200/401 不能证明新认证迁移已加载。新版真实桌面认证、右侧栏 tab/renderer 与 Desktop Peer 来源仍待验收。

右侧栏工作台切片已实现并通过隔离回归：稳定 tab id `dsh-xxj-design-host`、`keepMounted: true`、会话 `sessionId/sid` 注入、同源 iframe、主题与上下文桥接、严格 origin/source/protocol/schema 校验、revision 单调上下文、展开完整 GUI 和 574×762 紧凑布局均已落地。连接状态使用 `booting → ready/error`：ready 仅在 capabilities、settings 与首页 tasks.list 成功后发送，iframe load 不提前显示已连接；tasks.list 失败有“仅 booting/error、无 ready”的直接回归。父页在 effect 与 iframe load 时发送严格 schema 的 `sync-request`，子页仅回报非 idle 状态，修复 ready 早于父页 listener 安装时永久停留在“连接中”的竞态；context 不回报以避免消息回环。隔离真实浏览器使用签名任务库完成 16×12 PNG 上传、任务列表、详情与认证媒体解码；六个设置页签无横向溢出，深色主题关键文本对比度不低于 5.45:1，iframe 实测完成 theme/context/open-full 双向消息。首轮 ready 过早 P2 与复审 ready 丢失 P2 均已修复；父端延迟 listener 恢复已固化为自动回归，核心 ready 等待已统一为显式 30 秒上限。历史定向回归阶段宿主全量 71/69/0/2（duration 10017.3074 ms）；历史最终 43 文件隔离证据审计核心 378/375/0/3（duration 82004.734 ms）、宿主 72/70/0/2（duration 8890.8385 ms）、19/19 语法检查通过，两个目标用例各 5/5 通过。历史最终代码审计 SCOPED GO（P0=0/P1=0/P2=1，仅私有包本地 file 依赖条件性风险）；历史最终隔离证据审计动态回归 GO、完整证据 NO-GO（P1 为真实宿主 renderer/Desktop Peer/Connection Provider/云/ComfyUI/1280×800 视觉与 symlink 缺口，P2 为本轮未做并发压力闭环）。历史 43 文件已重冻；文档一致性由独立文档复审单独结论。隔离证据仍使用合成 Peer；历史真实宿主核对只证明旧 GUI 路由 200、匿名 API 401 新文案与安全头；当前 `connection.fetch` 认证迁移尚未在运行中的 DSH 重载，不能把旧证据当作新版路由、右侧栏/renderer 或 Desktop Peer 验收。

### 桌面显示修复（2026-12-04）

插件管理器友好名改由 `locale/en.json` 与 `locale/zh.json` 的 `meta.title`/`meta.description` 提供，避免回退显示包名 `dsh-xxj-design-host`；package files 显式只发布这两个 JSON，避免 `locale/.keep` 进入发布包。`client.js` 订阅 `sidebarRight.mounted`，在会话 surface adopt 后自动打开 `listing-design` tab；首次 `openTab` 若早于 adoption 失败，则按 0/50/250/1000 ms 有界重试，并在 dispose 时退订、清除定时器与 pending 状态。registry title 使用 DSH 契约要求的 `(address) => '商品页设计师'`，Guide 条目提供同会话关闭 tab 后的手动重开入口。上一阶段宿主全量回归 76 tests / 74 pass / 0 fail / 2 skip（duration 9837.9311 ms），`npm pack --dry-run --json` 的 19 个成员包含两个 locale 文件且不含 `.keep`；新增 title(address)、重试耗尽、陈旧会话、dispose 清理、locale description 与父页严格拒绝运行时回归。当前真实 DSH 尚未重启/重载，插件管理器友好名、右侧栏 tab 自动打开与关闭后经 Guide 重开的桌面 renderer 表现仍待用户确认。GUI/API 已迁移到 `connection.fetch.register` exact routes 与 `/api/__dsh_xxj_design` 前缀；运行中旧进程的 200/401 不证明新版认证路由已加载。首轮 45 文件复审发现的 Guide 缺口、registry title 契约 P1 与 locale/.keep 打包 P2 均已修复；注册失败回滚 P2 修复前独立代码复审 CODE-GO（P0=0/P1=0/P2=0）。最新独立证据复审在修复前冻结基线上为隔离动态 SCOPED GO、完整证据 NO-GO（P0=0；P1 为真实 DSH 桌面重载与新 `connection.fetch` 认证/renderer/Peer 验收缺口，P2 仅 staging 受保护 `.dsh-ops/lock` 审计卫生；5 个 symlink skip 单独披露，不算通过）。注册失败回滚 P2 已修复并完成上一阶段宿主全量 76/74/0/2；当前插件功能完善与 51 文件复审见下。

### 插件功能完善（2026-12-04）

方向采样在创建 staging、生成或状态提交前执行默认 10 秒的有界 healthcheck，复用已验证 workflow 的 ProviderContext；不健康、抛错或超时均失败关闭，回归断言零生成、零 revision 变化、零 staging 条目；超时会主动 abort 在途 healthcheck 请求。生产资产从共享 `output/production/assets` 改为 `output/production/<taskId>/assets`，旧全局发布回执仍按路径边界兼容恢复，但未提交的旧共享目录回滚因无法证明排他所有权而失败关闭，保留资产与回执供人工恢复；新增回归证明不会递归删除其他任务资产，三任务回归也证明前两个任务顺序成功、第三个任务 CAS 失败不会回滚前两个任务。库工具工厂与宿主默认强制签名交付计划，completed 任务重试打包幂等返回；package 保存前/后抛错的两类恢复均已闭环。`complete_agent_production` 按 local/mixed 条件说明本机 ComfyUI、显式云增强/上传与预算边界。宿主注册、注册失败清理与 disposer 全部异步等待；核心依赖改为 `file:../dsh-xxj-design`，`@deepseek-ai/schemastery` 已改为 peer dependency，锁文件离线重生成后 `npm ci --ignore-scripts --dry-run --offline` 通过。完整核心回归 381/381/0/0（duration 82851.2917 ms），宿主 79/79/0/0（duration 13031.6939 ms），方向与 E2E 定向 32/32；历史 5 个 Windows 符号链接 skip 已由 junction fallback 实际执行并通过，当前无 skip。`tests/real-comfy-e2e.mjs` 已提供完整交付计划链脚本，2026-12-09 已完成最小完整交付层真实 E2E；2026-12-10 的 D7 冒烟待 ComfyUI 重启后重跑。
