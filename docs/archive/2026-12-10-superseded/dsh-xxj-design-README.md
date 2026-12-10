# dsh-xxj-design

商品页设计师 Agent 的本地优先核心实现。当前包含旧单图 CLI/工具链与新增 1～N 图 Agent 交互状态机契约；后者已完成真实源图、样张、生产运行、签名恢复与防回滚存储的代码/离线测试，并已提供覆盖 intake、分组、商品分析、三方向样张、一次性提问、完整商品页交付计划、生产、审查与文件夹交付的宿主工具工厂；库级离线端到端测试已闭合；独立宿主包已在 desktop profile 登记依赖与 bundle，并保留模拟 DSH tools/userQuestions 下完成的历史 N=1 真实本机 ComfyUI 端到端证据；该证据早于 `plan_agent_delivery`，完整交付层真实 E2E 尚未完成。历史 PID 6928/50224 只证明旧 WebServer 宿主 GUI 路由已加载；当前 GUI/API 已迁移到 `connection.fetch.register` exact Fetch routes 与 `/api/__dsh_xxj_design` 前缀，但运行中的 DSH 尚未重载，Electron renderer/客户端热加载、真实认证 API 与 GUI 会话内工具发现仍未验收。代码与离线契约层面已完成 Sharp 最小垂直闭环、发布前审查层、本地学习库、新 Agent 学习闭环（Outbox、投影回执、失败恢复与上下文复用）、SKU 候选/确认/规格矩阵/来源映射/冲突检测/学习回流、发布就绪门禁（draft/publish-ready、结构化逐资产审核、哈希证据与包前强制校验）、审稿失败的全量生产修订与多 attempt 证据归档、ComfyUI Provider 路由，以及按原方案补回的销售策略/方向门禁、结构化提示词 AI 适配与失败修订链、离线采集缓存、批量/云 Provider 契约和场景融合指标：商品图 → 本地事实分析 → 类目发布 Schema → 属性候选确认 → SKU 分类 → 销售策略与方向选择 → 学习偏好读取 → 素材规划 → 结构化提示词/审计 → Provider 生成/回退 → 本地文字后处理 → 本地审查 → 发布前检查 → 交付与学习落库。默认保持本地；云增强只允许显式授权后调用，真实淘宝采集与发布仍未执行。

## 当前边界

阶段编号沿用技术手册的映射：本文的 3 / 3.1 / 3.2 是执行版编号，分别对应原方案阶段 4 的 ComfyUI 本地链路、真实多类目保真回归与多场景变体验证；原方案阶段 3 的采集缓存和阶段 5 的工具/Skill 契约另行离线补完，不表示真实采集或发布已完成。

- 默认不调用云端真实图像、视觉或文案 API；Seedream 必须同时提供云调用与上传授权、显式预算和密钥环境变量，ComfyUI 仅允许连接本机 loopback 服务。
- 不自动启动、安装或修改 ComfyUI 服务、节点和模型；只使用用户已运行且已确认的本地服务。
- 不采集淘宝，不自动上传或发布。
- 不修改旧应用 taobao-listing-studio。
- 不执行 git commit。

## 当前两条执行链路

- **旧单图 CLI/工具链**：保留 `analyze_product → plan_assets → build_prompt → select_workflow → run_generation → review_output → publish_preflight` 的兼容入口；生产模式仍要求显式方向选择，适合既有脚本与单图回归。
- **新 Agent 状态机契约**：接收 1～N 张已验哈希/尺寸的源图，由宿主 Agent 完成语义理解后提交商品分组；商品分析由宿主注入的分析器返回带组内来源证据的商品事实与类目快照，状态机复验证据语法、敏感声明、SKU 绑定和候选生成一致性。每商品必须提供恰好 3 份真实样张，按五维评分与保真门槛自动选向，阻断问题一次性聚合，生产运行绑定任务、源图、分组、分析快照与方向，包清单要求逐商品资产与审查通过。商品分析器只读取私有临时快照，分析后复验原文件并把事实引用回映射到原始源图，并在分析器返回后复验私有快照自身，避免源文件或快照被修改后复原造成分析内容与证据不一致。方向选向后必须先提交不可变的完整交付计划：按类目与已确认事实动态规划主图/详情图，生成标题候选与卖点，冻结属性、SKU 分类、物流和发布检查，并把 SKU 精确映射到上传源图；宿主生产只接受计划内资产 ID，最终交付文件夹同时包含 delivery.json 与 SKU 来源图。提示词 AI 适配器只接收已确认事实，观察值与未确认主色不得进入描述；通用类目与独立校验词表也保守拒绝中英文未知敏感材质或工艺宣称，并对连字符/下划线变体做规范化、按 ASCII 词边界匹配，避免 golden/silvery 等合法词被误拒。方向样张仅接受本机 loopback ComfyUI 的非批量 Provider，证据绑定工作流、实际 canonical 请求哈希、输入/输出哈希、execution/request ID 与零云调用，多源图组在无法完整表达时失败关闭；宿主自动选优强制确定性像素评分器（deterministic-pixel-v1，版本 2）并在冷恢复时重算核验，持久化 FileAgentTaskStateAnchor 提供跨实例、跨进程的单调 revision 高水位锚点；生成不持状态锁，提交按 revision 与状态哈希做 CAS。方向样张与生产资产先写独立 staging，验证或 CAS 失败时清理部分产物；生产发布后保存失败会冷读状态，仅在确认未提交时回滚已发布资产。独立宿主包通过 Cordis apply 注册工具并返回幂等 disposer，逆序释放注册项与状态锚点。提问由宿主工具一次性聚合，答案提交只恢复原阶段、不自动重分析。新 Agent 在方向、生产、审稿与包事件提交后通过可恢复 Outbox 投影学习，completed 必须携带绑定 storageKey 的 applied 回执；自动五维选优只形成 weak 证据，用户显式方向覆盖才形成强偏好，后续分析按类目与商品 ID 读取已应用来源。生产、资产审查、发布就绪评估和文件夹交付也由宿主闭包工具完成；review failed 时通过 `start_agent_production` 进入新的全量生产 attempt，旧生产/审核/资产证据先归档为不可变 attempts，再清空当前运行与 readiness，重审通过后必须重新评估发布就绪。review 通过后必须由 `evaluate_agent_publish_readiness` 重算 checklist、preflight、结构化逐资产审核与证据哈希，只有 `publish-ready` 才可打包或完成，draft/legacy-unverified 均失败关闭；交付文件夹在 manifest 构建、完成转换与冷恢复时均复验目录成员、文件类型、资产/来源图字节与 package-contents.json，发布先以 mkdir 原子保留目标路径，再提交暂存目录；既有目录只验证采纳、绝不覆盖，时间字段按 UTC 编码。旧 createAgentZipPackage API 仅作兼容保留，新 Agent 流程不再生成 ZIP。状态文件使用完整状态签名、外部单调 revision 锚点、原子写与跨进程锁防回滚；v6/v7 仅允许通过显式宿主迁移入口升级符合条件的历史状态，普通 load/save 不静默迁移。当前这些能力包括库级 API、宿主工具工厂、离线 E2E，以及独立宿主包在模拟 DSH tools/userQuestions 下完成的历史 N=1 真实本机 ComfyUI 闭环（早于 `plan_agent_delivery`，完整交付层真实 E2E 尚未完成）；历史 PID 6928/50224 只证明旧 WebServer 宿主 GUI 路由已加载；当前 `connection.fetch` 认证迁移尚未在运行中的 DSH 重载，Electron renderer/客户端热加载、真实认证 API 与 GUI 会话内工具发现仍未验收，不能据此宣称已完成。

## Provider 能力矩阵

能力值以代码契约和逐 Provider 测试为准；输出尺寸由每次请求的 AssetSpec 决定，额度、隐私与回退由编排器、CloudProvider 或 RoutedProvider 在组合层强制执行，不能仅凭 `ProviderCapabilities` 推断。

| Provider | 参考图 / 图生图 / 遮罩 | 文字能力 | 输出尺寸与比例 | 批量 | 成本与额度 | 隐私策略 | 失败回退 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| FakeProvider | 是 / 是 / 否 | 否 | 返回 `fake://` 标识，不产真实文件；支持 1:1、4:5、3:4、16:9、9:16 | 1 | 零云调用、无货币成本 | `localOnly=true`，不上传 | 无 |
| SharpProvider | 是 / 是 / 否 | 是，本地文字层 | 按 AssetSpec 精确输出；支持 1:1、4:5、3:4、16:9、9:16 | 1 | 零云调用、无货币成本 | `localOnly=true`，不上传 | 无 |
| ComfyProvider | 是 / 是 / 是 | 否，文字由本地 Sharp 后处理 | 按 AssetSpec 精确输出；支持 1:1、4:5、3:4、16:9、9:16 | 1 | 零云调用；消耗本机 ComfyUI 算力 | `localOnly=true`，仅允许 loopback baseUrl | Provider 本身不回退；由 RoutedProvider 显式决定 |
| CloudProvider / Seedream | 是 / 是 / 否 | 否，文字由本地后处理 | 按 AssetSpec 精确输出；默认支持 1:1、4:5、3:4、16:9、9:16，Seedream 实际请求受 API 尺寸算法约束 | 通用契约默认 4；Seedream CLI 注入 1，transport 恰好接收 1 张源图 | 可选 `costPerImage`；Seedream 返回 tokens；必须显式 `maxCloudCalls`，串行多资产共享剩余预算 | `localOnly=false`；必须 `allowCloud=true` 且 `allowUpload=true`，密钥只从环境变量读取 | 无静默回退、无自动重试、不切换模型 |
| RoutedProvider | 是 / 是 / 否（组合契约不声明遮罩） | 是，经 Sharp 本地后处理 | 合并 primary/fallback 支持比例，按 AssetSpec 输出 | 1 | 仅零云调用本地预算 | `localOnly=true`，拒绝上传 | 白底固定 Sharp；非白底按显式开关从 ComfyUI 回退 Sharp，失败 attempt 与 usage 留痕 |

矩阵中的“支持比例”不等于已验证全部真实服务输出；真实运行证据仍按对应阶段报告单独验收。

## 验收分层

- 代码/离线契约：销售策略与方向门禁、提示词 AI 适配/事实校验/失败修订、学习库、离线采集状态机与 CLI、批量编排/云预算契约、ComfyUI 路由与场景融合，以及 1～N 图 Agent 状态机、真实文件复验、生产证据绑定、签名恢复与防回滚状态存储均已实现并由离线测试覆盖；Agent 的 intake、分组、商品分析、三方向样张、一次性提问、完整商品页交付计划、生产、审查与文件夹交付宿主工具工厂及库级离线 E2E 已实现；独立宿主包已在 desktop profile 登记依赖与 bundle，并保留模拟 DSH tools/userQuestions 下完成的历史 N=1 真实本机 ComfyUI 端到端证据；该证据早于 `plan_agent_delivery`，完整交付层真实 E2E 尚未完成。历史 PID 6928/50224 只证明旧 WebServer 宿主 GUI 路由已加载；当前 `connection.fetch` 认证迁移与 `/api/__dsh_xxj_design` 新路由尚未在运行中的 DSH 重载，Electron renderer/客户端热加载、真实认证 API 与 GUI 会话内工具发现仍未验收。宿主包已新增 locale 友好名、`sidebarRight.mounted` 订阅自动打开逻辑与 Guide 手动重开入口；GUI/API 已改为 `connection.fetch.register` exact Fetch routes，旧 WebServer auth selector 已移除；注册失败回滚已逐项 await 同步/异步 disposer 并以 AggregateError 保留主因。上一阶段异步回滚修复后宿主全量 76/74/0/2（duration 9837.9311 ms），定向 36/35/0/1，19/19 宿主 JS/MJS 语法检查通过。首轮 45 文件复审发现的 registry title 契约 P1 与 locale/.keep 打包 P2 已修复并补回归；注册失败回滚 P2 修复前独立代码复审 CODE-GO（P0=0/P1=0/P2=0）。最新独立证据复审在修复前冻结基线上为隔离动态 SCOPED GO、完整证据 NO-GO（P0=0；P1 为真实 DSH 桌面重载与新 `connection.fetch` 认证/renderer/Peer 验收缺口，P2 仅 staging 受保护 `.dsh-ops/lock` 审计卫生；5 个 symlink skip 单独披露，不算通过）。注册失败回滚 P2 已修复并完成上一阶段宿主全量 76/74/0/2；当前插件功能完善与 51 文件复审见下。真实桌面插件友好名、右侧栏 tab 自动打开与关闭后经 Guide 重开仍待用户重启/重载确认。
- 插件功能完善（2026-12-04，上一切片）：方向采样在创建 staging、发起生成或提交状态前执行有界健康检查（默认 10 秒，复用同一 ProviderContext/workflow），不健康、抛错或超时均失败关闭且不留 staging 条目，超时会主动 abort 在途 healthcheck 请求；宿主生产资产改为按 `output/production/<taskId>/assets` 隔离，发布回执兼容旧全局目录校验，但旧共享目录未提交回滚因无法证明排他所有权而失败关闭并保留资产/回执；库工具工厂与宿主默认强制要求签名交付计划，仅库调用方可显式 `requireDelivery: false` 退出；已完成任务重试打包按 completed 状态幂等返回，不再重建 manifest；`complete_agent_production` 按 local/mixed 条件说明本机 ComfyUI、显式云增强/上传与预算边界；`@deepseek-ai/schemastery` 改为 peer dependency，核心依赖改为可移植相对路径并离线重生成锁文件，`npm ci --ignore-scripts --dry-run --offline` 通过；宿主注册与 disposer 全部异步等待，并补旧共享目录回滚 P0、默认交付门禁与异步清理回归。完整核心回归 381/381/0/0（duration 82851.2917 ms），宿主 79/79/0/0（duration 13031.6939 ms），方向与 E2E 定向 32/32；历史 5 个 Windows 符号链接 skip 已改为 junction fallback 并实际执行链接拒绝边界，当前无 skip。`dsh-xxj-design-host/tests/real-comfy-e2e.mjs` 已提供 `plan_agent_delivery → start → complete → review → package` 完整脚本，但本轮未执行，真实完整交付层 E2E 仍未完成。
- 真实执行：现有证据包括历史 Sharp/ComfyUI 烟测、阶段 3.1 三个固定用例运行、阶段 2 真实 CLI 同库运行、1 次受控 Seedream 4.0 单图云增强、2 个商品 × 2 个变体的 4 次云调用小批量回归、4 个商品 × 3 个变体的 12 次云调用批量回归，以及 1 个商品的主编排 Seedream 云 E2E（run01 白底云生成触发 white-corner-failed，run02 将白底固定 Sharp 后 3 次 Seedream + 1 次 Sharp 全部通过本地审查）；另保留模拟 DSH tools/userQuestions 上下文下的 1 个商品历史真实本机 ComfyUI 宿主端到端证据（早于 `plan_agent_delivery`，完整交付层真实 E2E 尚未完成）。本轮未执行真实淘宝采集、真实云生成或运行中 Electron GUI 内工具发现；历史 Seedream 证据仅作为既有记录保留。用户已于 2026-12-02 明确停止继续扩大 Seedream 稳定性测试，后续云调用如确有需要走 Magpie 网关并仅临时注入密钥。
- 人工验收：Seedream 单图、4 案例小批量、12 案例批量与主编排 run02 四张产物均已获用户确认；run02 记录见 .tmp-cloud-main-run-02/human-review.md。用户对阶段 1 初生图评价为“勉强合格”，明确不能作为发布标准；阶段 3.1 用户表示看不到图；阶段 3.2 用户评价“效果太差，远远不如 Seedream”，因此不得记为通过。本地检查、历史产物或 needs-human 报告都不能替代人工验收。

## 已实现能力

- 本地 Sharp 商品图分析：尺寸、主色、背景估计、边缘密度与不确定性记录。
- 类目规划：内置包袋、项链等类目路径与属性词典；支持 bag / necklace 英文别名。
- 素材规划：旧 CLI 默认生成 main-square、main-portrait、white-background、detail-story 四种角色，输出 1440×1440、1440×1920、800×800；新 Agent 交付层按类目必需角色、平台约束、已确认事实数量与详情叙事容量动态规划主图/详情图，不把素材数量写死。
- 完整商品页交付：`plan_agent_delivery` 在方向选定后、生产开始前写入签名交付计划，包含标题候选、卖点、属性决策、SKU 分类、物流、发布检查、动态图片计划和 SKU 源图哈希映射；生产资产必须与计划 ID 精确一致，最终文件夹增加 `delivery.json` 与 `sources/` 来源图；旧 ZIP API 与无交付计划旧包保持原字节契约。
- 结构化提示词工程：13 字段 Strict Schema 与 Zod 校验；可选 AI 适配器只改写描述字段，事实锁、路由、禁用词和置信度由本地合并校验；无适配器时显式回退 local-rules。失败按 prompt/facts/provider/workflow/needs-human 归因，可生成父链修订并再生成，prompt-audits.json 与 SQLite audit_json 保存完整版本、输入哈希、模型、seed、工作流版本和人工选择。
- SharpProvider：直接使用上传原图进行本地合成，不抠图、不重绘、零 cloudCalls；白底候选只验证纯白画布与尺寸，仍需人工复核平台合规性。
- 本地审查：检查尺寸、文件体积、通道方差与白底四角；白底审查会先物化角区再统计，避免 Sharp stats 忽略 extract 的问题。场景图另评估接触阴影、边缘污染、相对缩放与环境光染色，指标不足保持 needs-human，不用结构通过替代视觉验收。
- 类目发布 Schema：内置项链、包袋等类目的重要属性、商品级/SKU 级作用域、允许值、下线属性、必需素材与物流字段。
- 属性候选确认：本地分析只生成 pending 候选，必须通过 attributeDecisions 明确 confirmed/rejected；拒绝决策也会保留，未确认值不会进入发布清单。
- SKU 核心链路：新 Agent 在分析后进入 `sku-confirmation`，由 `propose_agent_skus` 按源图生成 low/pending 候选，再由 `confirm_agent_skus` 显式确认/拒绝并生成稳定 SKU ID、规格矩阵与恰好一次源图哈希映射；重复规格、同源多 SKU、跨组/未知候选、非法类目、必填属性与允许值冲突均失败关闭。交付只消费 confirmed 快照，包内包含确定性 `sku-matrix.json`；SKU 确认/纠正事件进入学习回流，但不产生方向偏好或覆盖商品事实。
- 发布就绪门禁：`evaluate_agent_publish_readiness` 在 packaging 阶段重算交付、类目、发布检查、preflight 与结构化逐资产审核，生成 `draft` / `publish-ready` / `legacy-unverified` 回执并绑定 evidenceHash/reportHash。非 passed 聚合审核必须覆盖全部计划资产，缺失、重复或未知资产报告均失败关闭；只有 publish-ready 才能创建包目录或进入 completed，旧 v10 packaging/completed 显式迁移为 legacy-unverified，不伪造历史就绪证据。
- 审稿失败修订：仅 `failure.code=review-failed` 且 `review.status=failed` 的任务可用 `start_agent_production` 从 failed 重启；生产 attempt 递增，旧 productionRun、资产、逐资产审核与 failure 完整归档并校验 evidenceHash 与文件哈希，冷恢复逐 attempt 复验资产。宿主按 attempt 隔离目录与幂等键，pending 回执在 revision/phase/attempt 不匹配时保留且不删除旧资产；学习投影同时保留归档失败与当前成功证据。needs-human 与 generic failed 仍为终态。
- 发布前审查：汇总重要属性、标题、SKU、素材、审查与物流检查，输出 passed / needs-human / failed；只有 passed 才 canAutoPublish=true。
- 可复现交付：每次运行写出 manifest.json、prompts.json、prompt-audits.json、review.json、publish-preflight.json 与 assets/；needs-human/failed 报告同时归档到 publish-preflight-history/，后续通过报告不会覆盖失败证据。
- 本地学习库：使用 node:sqlite 保存 schema_migrations、prompt_runs、generation_runs、design_preferences、appearance_ledger、direction_choices、style_feedback、learning_events、prompt_audit_versions、generation_attempts 与 agent_learning_outbox，共 11 张物理表；迁移只向前，重复事件按稳定 ID 或输入哈希幂等。prompt_runs 通过 migration 4 的 audit_json 保存提示词审计，getPromptRun 可回读；提示词运行与审计版本在同一事务内原子写入，失败尝试分别独立留痕。
- 反馈影响规划：旧 pipeline 的方向选择与风格反馈会更新类目/全局风格偏好，下一次 planAssets 前读取偏好；新 Agent 的分析与方向工具按类目和商品 ID 读取已 applied 的强偏好来源，无匹配即返回空上下文。自动五维选优只写 weak 证据，不计用户偏好；只有 explicit-user-override 形成强偏好。
- 学习可追溯：旧 manifest schemaVersion=5 记录 stylePlanningContext、learning 汇总、providerMode 与 promptAudits；新 Agent completed 状态携带 applied learningReceipt（eventIds、projectionVersion、receiptHash、appliedAt），receiptHash 绑定宿主 storageKey，Outbox 与投影缺失时失败关闭。CLI 可指定数据库目录、关闭学习或提交方向/风格反馈。
- ComfyUI 商品保真工作流：workflows/comfyui/product-fidelity-v1.json 从零创建，不读取、复用或改造旧工作流；标准节点链为 LoadImage → ImageScale(crop disabled) → VAEEncode → KSampler → VAEDecode → SaveImage，使用 realisticVisionV60B1_v51VAE.safetensors，denoise 0.25、20 steps、dpmpp_2m/karras、最大 1MP。
- 可选多场景创意变体：sceneVariants=true 时，非白底素材按角色确定性分配中性影棚、暖亚麻、冷石材与柔和生活场景；本地边缘连通分割或外部 RMBG 蒙版得到商品保护层，ComfyUI 仅重绘背景，商品像素在本地精确回贴；合成前仅在商品 alpha 扩展邻域内检测高亮低饱和白色残影，用干净 scene-canvas 按周边背景色偏移替换，避免整片邻域替换产生亮边，再加入接触阴影、环境光染色、边缘融合与缩放校正，headline/subline 仍由 Sharp 后处理。默认关闭，阶段 3.1 保真路径保持不变。
- ComfyProvider：仅接受 loopback baseUrl、单张来源图和非白底角色；执行上传、提交、轮询、下载，保存无字场景图后用 Sharp 本地叠加 headline/subline，cloudCalls 固定为 0。
- RoutedProvider：白底角色固定走 Sharp；comfyui/auto 模式优先 ComfyUI，健康检查或生成失败时按预算回退 Sharp，失败尝试计入 attempts/providerCalls；默认 sharp 模式保持零依赖。
- 编排与 CLI：新增 providerMode、ComfyUI URL/工作流路径、请求/轮询超时与 --no-fallback；Seedream 生产/精修必须双授权并显式设置云预算，串行多资产共享剩余预算，白底角色固定 Sharp 且不占云调用，任何云失败都不静默回退。批量编排接入 --batch-concurrency 与 --batch-stop-on-error，结果保留输入顺序，失败 attempt 与 usage 落库，停止后未启动项也记失败，任何批量失败均显式拒绝；默认仍为串行，提示词修订或 promptAdapter 路径不进入批量。manifest schemaVersion=5 记录实际 Provider 结果、调用统计和提示词父子审计。requireDirectionChoice 在生成前校验候选来源；销售策略输出标题候选、卖点、受众、价格带与差异化建议，均保留人工确认边界。
- 包与技能契约：package.json 声明 main/types/exports，根入口公开场景规划与画布 API，./tools 与 ./collection 提供独立入口；SKILL.md 含 name、description、version、allowed-tools frontmatter。包可导入、profile 已登记或模拟宿主 E2E 已通过，都不等于运行中 Electron GUI 已发现并调用这些工具。
- 图像运行时隔离：Sharp/libvips 仅在独立子进程中加载，DSH Host 父进程不加载原生图像模块。私有 runtime 默认位于 `~/.dsh/data/dsh-xxj-design-host/image-runtime`，首次图像操作时按随包锁文件安装；子进程支持懒启动、复用、空闲回收、超时强杀与崩溃恢复，Host/CLI 关闭时释放。

## 千牛后台只读走查的影响

完整报告见 [淘宝商品发布页只读走查报告（2026-12-01）](docs/qianniu-publish-page-walkthrough-2026-12-01.md)。

- 以类目和属性为起点组织事实，不先写文案再补证据。
- 素材规划覆盖主图、详情长图与白底候选；白底图不冒充已完成平台合规审核。
- 标题、卖点、材质、工艺、尺寸、功能、认证、销量、价格等只能来自已确认事实，不自动补写。
- 当前只做本地生成与审查，不连接千牛登录态，不执行上传、发布或账户变更。

## 命令

    npm install
    npm run typecheck
    npm run build
    npm test
    npm run check

构建后可导入包入口（同时提供 ESM 与类型声明）：

    import { createSceneCanvas, getSceneVariantForRole, buildPrompt } from 'dsh-xxj-design'
    import { build_prompt } from 'dsh-xxj-design/tools'
    import { runOfflineCollectionPipeline } from 'dsh-xxj-design/collection'

查看完整参数：`npm run cli -- --help`（退出码 0，不读取图片、不调用 Provider）。

默认 `mode=production`：必须先取得用户明确选择的方向，否则在生成前拒绝。先用 `--mode explore` 只产出销售策略与方向候选，不生成素材；从输出目录的 `direction-candidates.json` 取得真实 `candidateId` 后，再用于 production 或 refine。`refine` 还必须提供 `--refine-asset <asset-id>`，且只重生成该资产。下列命令中的 `<candidate-id>` 是占位符，需替换为探索结果里的真实 ID。

仅探索（不调用 Provider、不生成资产）：

    npm run cli -- --image <path> --category bag --out <dir> --mode explore

真实图片生产闭环（需先探索并选择方向）：

    npm run cli -- --image <path> --category bag --out <dir> --direction-choice '{"candidateId":"<candidate-id>","selected":true}' --headline "简约日常" --subline "轻便出行"

精修单个既有资产（仍需方向选择，且只生成指定资产）：

    npm run cli -- --image <path> --category bag --out <dir> --mode refine --refine-asset <asset-id> --direction-choice '{"candidateId":"<candidate-id>","selected":true}'

仅分析：

    npm run cli -- --image <path> --analyze

带发布上下文：

    npm run cli -- --image <path> --category necklace --out <dir> --publish-input publish.json --direction-choice '{"candidateId":"<candidate-id>","selected":true}'

指定本地学习库并记录一次方向选择：

    npm run cli -- --image <path> --category necklace --out <dir> --data-dir <data-dir> --direction-choice '{"candidateId":"<candidate-id>","selected":true,"feedback":"下一次沿用"}'

记录风格反馈（同一 feedback 内容重复提交不会重复计权）：

    npm run cli -- --image <path> --category necklace --out <dir> --data-dir <data-dir> --direction-choice '{"candidateId":"<candidate-id>","selected":true}' --style-feedback '{"assetId":"asset_demo","styleId":"warm-editorial","outcome":"accepted","score":5,"note":"配色与材质匹配"}'

关闭学习库：

    npm run cli -- --image <path> --category necklace --out <dir> --no-learning --direction-choice '{"candidateId":"<candidate-id>","selected":true}'

使用本机 ComfyUI 商品保真工作流（服务需已由用户启动）：

    npm run cli -- --image <path> --category accessory --out <dir> --provider comfyui --comfyui-url http://127.0.0.1:8188 --provider-poll-timeout-ms 240000 --direction-choice '{"candidateId":"<candidate-id>","selected":true}'

自动模式在 ComfyUI 不可用时回退 Sharp：

    npm run cli -- --image <path> --category accessory --out <dir> --provider auto --direction-choice '{"candidateId":"<candidate-id>","selected":true}'

禁止回退并指定工作流：

    npm run cli -- --image <path> --category accessory --out <dir> --provider comfyui --comfyui-workflow workflows/comfyui/product-fidelity-v1.json --no-fallback --direction-choice '{"candidateId":"<candidate-id>","selected":true}'

批量生成（有界并发，结果仍按素材顺序；首个失败后停止领取新任务，未启动项也记失败，最终显式拒绝整批）：

    npm run cli -- --image <path> --category necklace --out <dir> --batch-concurrency 2 --batch-stop-on-error --direction-choice '{"candidateId":"<candidate-id>","selected":true}'

运行固定 product-fidelity-v1 的真实多类目保真回归（ComfyUI 需已由用户启动，禁止静默回退 Sharp）。脚本先执行 ComfyUI health preflight；服务不可用时会在创建输出目录前失败，并明确提示启动本地服务或授权仅启动本地服务：

    npm run fidelity -- --cases fixtures/fidelity-cases.json --out .tmp-fidelity-run --min-cases 3

当前固定用例包含视觉核验后的一对米色蝴蝶结发夹、用户提供的干净单条珍珠手链，以及明确标注为非配件食品原料回退的一整箱青椒；青椒不会被报告成配件。原“金色 C 形手镯”用例的源图经视觉核验实际是发夹，已移除，避免错误源图进入保真证据；新的珍珠手链源图已按 SHA-256 固定为 fixtures/pearl-bracelet-source.jpg。人工复核文件可通过 --review 传入，--review-only 可对既有 manifest 重新评估。可复制 fixtures/fidelity-reviews.example.json 后逐图修改；六项检查分别为商品数量、轮廓、颜色/图案/材质、背景意图、无额外或重复商品、本地文字后处理。模板默认 needs-human，只有六项全为 true、decision=passed 且本地检查全部通过才会判定为 passed。

运行可选阶段 3.2 多场景创意变体烟测（ComfyUI 需已由用户启动，禁止静默回退 Sharp）：

    npm run scene -- --image fixtures/pearl-bracelet-source.jpg --category bracelet --product pearl-bracelet-scene --out .tmp-scene-run --headline "温润珍珠" --subline "日常轻搭配"

脚本先执行 ComfyUI health preflight 与 queue-idle preflight；队列已有 running 或 pending 任务时会在创建输出目录前快速失败，避免旧任务卡死导致回归长时间等待。通过后再用本机已有 RMBG-2.0 为源图生成精确商品蒙版（同一源图在一次运行中只分割一次），生成 4 个场景素材与 1 个 Sharp 白底素材，输出 scene-report.json、scene-report.md 与 scene-contact.jpg。场景画布只让模型重绘商品之外的背景，商品层按真实形状回贴，避免包围盒内残留原背景；compositeProductLayer 接收 cleanScenePath，仅在商品 alpha 扩展邻域内检测高亮低饱和白色残影，用干净场景参考按周边背景色偏移替换，避免整片邻域替换产生亮边；随后默认仅将干净场景以 15% 权重混合回生成背景，在清除商品残影的同时尽量保留 ComfyUI 生成的渐变、台面纵深与亚麻纹理，避免背景被平涂纯色覆盖；并对商品边缘执行半径 1 的羽化与去色晕。接触阴影同时由商品 alpha 轮廓生成偏移模糊投影，并使手链环内、珍珠间隙与轮廓外侧获得贴合商品形状的落地阴影，而不只是包围盒下方的一团椭圆阴影。backgroundTextureBlend 与 edgeFeather 均随 realism sidecar 持久化，可显式关闭；禁用融合时仍保留旧版逐像素回贴路径。阶段 3.2 默认使用本机已有的 SDXL checkpoint juggernautXL_v9_rpd2.safetensors 与 product-scene-variants-v2.json；场景、灯光、构图和正负向条件提示统一为英文，中文只用于本地文字叠加与报告。场景底色按方向预置为明亮高调摄影台/暖亚麻/冷石材/生活柔光，并对过暗生成图执行独立文件亮度分级，避免统一灰底与压抑暗部；暖亚麻与生活柔光即使已经明亮也会执行暖色分级，避免背景偏灰。生活柔光方向显式禁止花瓶、花束、干花、装饰物与额外道具，并降低 denoise，减少 SDXL 道具幻觉。localStatus=passed 只证明路由、场景契约、场景方向数量、白底路径和零云调用；背景创意、商品保护与文字后处理仍需逐图人工视觉复核，visualReview 固定为 needs-human。

真实回归 .tmp-scene-run-19 已使用该定向残影清除算法重跑：5 素材/4 场景/3 方向、attempts=successes=providerCalls=5、cloudCalls=0、manifest schemaVersion=5、localStatus=passed。逐图视觉核验中，main-square、main-portrait、detail-story 与 detail-facts 未再出现 run17/run18 的明显白色商品剪影或亮边，珍珠与金色链节保真，中文标题正常；脚本 visualReview 仍为 needs-human，正式人工验收仍需用户确认。

随后 run20–run22 依次验证商品重打光、边缘羽化与背景纹理权重。run22 暴露干净画布以 60% 权重回混会覆盖 ComfyUI 亚麻纹理，使背景重新变平；run23 将默认 backgroundTextureBlend 降为 0.15，并加强接触阴影与 AO 后完成真实 ComfyUI 回归：5 素材/4 场景/3 方向、reviewPassed=5/reviewFailed=0、attempts=successes=providerCalls=5、cloudCalls=0、localStatus=passed。逐图核验确认珍珠与金色链节保真、中文正常，背景亚麻/摄影台纹理和轮廓阴影较 run22 更自然；全图 VAEEncode 原型会改写商品结构，已否定，生产仍保留原商品层回贴。visualReview 仍固定为 needs-human。

受控云增强对照 .tmp-cloud-run-01 已按“1 个固定商品、1 个方向、1 次请求、预算上限 1”执行：使用 run23 main-portrait 的无文字 composed 图作为源图，要求精确保留珍珠数量、尺寸、排列、金链结构、轮廓、位置与尺度，仅改善光照、接触阴影、亚麻纹理和材质响应。默认云图像编辑通道在生成前返回 HTTP 400，明确拒绝当前模型不支持的 output_format 参数；本次未生成图片，successfulCloudCalls=0，未切换 Provider 或模型、未重试。该结果只证明当前默认云编辑通道不可用，不能用于判断云增强画质。

项目内 Seedream 4.0 transport 已按 4.0 文档修正请求字段：仅发送 prompt、model、size、response_format、watermark、sequential_image_generation 与 image，不发送 output_format，也不混入仅其他版本支持的字段。受控单图脚本 scripts/seedream-enhance.ts 必须同时传 --allow-cloud 与 --allow-upload，固定 maxCloudCalls=1/maxTotalCalls=1；批量脚本 scripts/seedream-batch.ts 额外要求 --input 与 --max-cloud-calls，并在任何调用前拒绝案例数超过总预算的输入。主编排 CLI 也已接入 --provider seedream，production/refine 必须同时提供 --allow-cloud、--allow-upload 与 --max-cloud-calls，密钥只从环境变量读取，禁止静默回退 Sharp；串行多资产共享同一云调用总预算，预算耗尽会记录未启动资产的失败 attempt。Seedream 模式下 white-background 仍固定由 Sharp 生成，云调用预算不消耗在该角色上。Seedream 提示词会压缩到 300 字以内并保留商品保真边界，返回图会缩放到资产精确尺寸。所有入口均失败不重试、不切模型、不覆盖已有报告。

运行受控 Seedream 4.0 单图增强（密钥从环境变量读取，不写入报告）：

    npm run seedream -- --image <composed.png> --out .tmp-cloud-run --allow-cloud --allow-upload --subject "珍珠手链" --scene "明亮温暖的米色亚麻桌面，柔和自然窗光，浅景深，真实接触阴影"

运行受控 Seedream 4.0 小批量增强（JSON 数组每项包含 id、imagePath、subject、scene）：

    npm run seedream-batch -- --input seedream-cases.json --out .tmp-cloud-batch-run --allow-cloud --allow-upload --max-cloud-calls 4 --concurrency 2

    # 主编排云增强：先从 explore 输出取得 candidateId，再显式选择方向
    export SEEDREAM_API_KEY='...'
    npm run cli -- --image <source.jpg> --category bag --out .tmp-cloud-main-run --database .tmp-cloud-main-run/learning.sqlite --provider seedream --allow-cloud --allow-upload --max-cloud-calls 2 --direction-choice '{"candidateId":"<candidate-id>","selected":true}'

.tmp-cloud-run-02 已完成 1 次真实 Seedream 4.0 单图请求：源图为 run22 main-portrait 无文字 composed 图，模型 volcengine/doubao-seedream-4-0-20260415，输出 880×1176，attempts=successes=cloudCalls=providerCalls=1。单张视觉初核确认珍珠数量、轮廓、金色链节与主体位置基本保持，亚麻纹理、柔和窗光、接触阴影及商品与背景的材质响应较本地回贴更自然；输出哈希为 758edcb09f625ea896b2bc637acf69a7d56d56acd84a47691ad1699fd76ae7b7。用户随后确认“细节基本无误”，因此该图可记录为单张商品细节复核通过；目标渠道尺寸、色彩、文字与合规仍需发布前检查。补充记录见 .tmp-cloud-run-02/human-review.md。

.tmp-cloud-run-03 已完成 2 个商品 × 2 个变体的受控小批量回归：pearl-warm、pearl-cream、hair-pink、hair-ivory 共 4 次请求全部成功，attempts=successes=cloudCalls=providerCalls=4，总 tokens=16168，输出均为 880×1176。逐图初核确认珍珠手链与一对发夹的数量、轮廓和主要材质基本保持，四张背景的光照、纹理与接触阴影均成立，未出现明显重复商品或背景残影。用户随后确认整体可接受，认为明显好于本地生成；最后一张有轻微细节问题但不影响接受，因此记录为小批量视觉验收通过。生成报告中的 visualReview 保留当时 needs-human 状态，人工确认以 .tmp-cloud-run-03/human-review.md 为准。详见 .tmp-cloud-run-03/report.md、.tmp-cloud-run-03/batch-compare.jpg 与 .tmp-cloud-run-03/visual-review.md。该结果只证明这 4 次调用的小批量一致性，不证明规模化稳定性、成本或失败回退。

.tmp-cloud-run-04 已完成 4 个商品 × 3 个变体的 12 次受控云调用批量回归：千鸟格、酒红蝴蝶结、黑金编织与碎花四款商品分别生成 warm/pink/ivory 变体，attempts=successes=cloudCalls=providerCalls=12，输出均为 3000×4000，12 个输出哈希互不相同，总 tokens=562500（每张 46875）。助手已逐图核验总览、逐例对照并放大检查高细节代表图，未观察到阻断性商品保真问题；三套背景区分明确，商品数量、轮廓、主要纹理与饰品细节、白色卡头和包装文字基本保持，光照与接触阴影自然。用户随后确认“没毛病，很好看也符合商品图基调”，本批次视觉验收通过，记录见 .tmp-cloud-run-04/human-review.md 与 .tmp-cloud-run-04/visual-review.md；它覆盖 12 次成功调用，不证明更大规模稳定性、成本曲线、失败回退、目标渠道色彩或发布合规。

.tmp-cloud-main-run-01 是首次真实主编排 Seedream E2E：4 个资产均尝试云生成，white-background 因四角非稳定纯白触发 white-corner-failed，CLI exit 1；该失败证据表明白底不能交给 Seedream。随后将 Seedream 模式下的 white-background 固定路由 Sharp。.tmp-cloud-main-run-02 使用同一源图与 warm-editorial 方向重跑：state=completed，4 资产中 3 个 Seedream、1 个 Sharp，attempts=successes=providerCalls=4、cloudCalls=3、maxCloudCalls=4、reviewPassed=4/reviewFailed=0；promptRuns=4、generationRuns=4、directionChoices=1、events=8，preflight 仍为 needs-human/canAutoPublish=false。助手逐图核验未见阻断性商品保真问题，白底四角为纯白但未做商品分割，平台合规仍需单独复核；用户随后确认“可以接受”，四张产物视觉验收通过，详见 .tmp-cloud-main-run-02/human-review.md、.tmp-cloud-main-run-02/visual-review.md 与 .tmp-cloud-main-run-02/review-grid.jpg。

离线采集缓存 CLI（只导入显式提供的快照，不访问真实淘宝）：

    npm run collection -- --database .tmp/collection-cache.sqlite --platform taobao --id product-1 --snapshot snapshot-1.json --now 2026-12-01T00:00:00.000Z --ttl-seconds 86400
    npm run collection -- --db .tmp/collection-cache.sqlite --input offline-items.json

--database（别名 --db）为必填 SQLite 路径；--platform 默认 taobao；--id 与 --snapshot 均可重复且按顺序配对；--input 可重复，接受 ID 数组、{platformProductId, snapshot} 对象或完整快照对象；--now 固定新鲜度评估时间；--ttl-seconds 默认 86400。退出码：0 成功，1 参数/存储/条目错误，2 存在 blocked 条目；failed 优先于 blocked 返回 1。

publish.json 示例：

    {
      "title": "示例品牌 银色项链",
      "attributeDecisions": [
        { "key": "brand", "status": "confirmed", "value": "示例品牌" },
        { "key": "material", "status": "confirmed", "value": "银" },
        { "key": "style", "status": "confirmed", "value": "简约" },
        { "key": "color", "status": "confirmed", "value": "银色" },
        { "key": "audience", "status": "confirmed", "value": "女性" }
      ],
      "skuMetadata": [
        { "skuId": "necklace-sku", "name": "银色 42cm", "specs": { "color": "银色", "size": "42cm" }, "imagePath": "source.png" }
      ],
      "skuClassificationDecisions": [
        { "skuId": "necklace-sku", "categoryId": "standard", "attributeValues": { "color": "银色", "size": "42cm" } }
      ],
      "logistics": { "dispatchTime": "24小时内", "dispatchLocation": "浙江杭州", "deliveryMethod": "物流配送" }
    }

属性候选默认 pending；needs-human 表示必须补充或确认，failed 表示存在非法值、分类或审查失败。两者都不会被判定为可自动发布。

## 验收记录

- 宿主与真实 ComfyUI 端到端验收（2026-12-03，完整交付层前的历史证据）：独立宿主包在模拟 DSH tools/userQuestions 上下文完成 intake → group → analyze → ask → submit → direction sample → production → review → package，最终 revision=9、phase=completed、reviewStatus=passed。三次方向生成与一次生产生成均实际 POST 到本机 ComfyUI 并返回 HTTP 200；三张方向样张分别携带 sharp-clean-editorial、warm-editorial、soft-lifestyle 的完整方向语义，两张过门禁并自动选择 direction_candidate_084e6cafe492040b3f36（总分 433.39）。证据目录为 D:/dsh工作区/dsh-xxj-design-host/.e2e/2026-12-03T09-10-46-588Z/，e2e-result.json SHA-256 为 e3c1f650982ff10340a555b6a3aa8bc5f6a06ada919deb8d2e22082e77781c0c，ZIP SHA-256 为 35ae1e169903f2a716f3435464d8975e4ad1791eaee19c681e5d22e0058a054c。desktop profile 已登记宿主依赖与 bundle，且通过 junction 链接；运行中 Electron GUI 热加载未执行，因此该证据不等同于 GUI 会话内工具发现，也不覆盖后续新增的 plan_agent_delivery；完整交付层真实 E2E 需在 ComfyUI 启动后重跑，未完成前不以旧证据替代。

- 资产发布与宿主生命周期：方向样张在独立 staging 目录生成，商品 ID 目录段使用 SHA-256，CAS 通过后原子发布最终目录，发布后重新验证真实文件；provider 原始输出只清理 providerOutputRoot 内的 regular file，越界路径不会被删除，快照与本次未提交产物按三态冷读结果清理。生产 producer 使用独立 staging，publishAssets 仅在 CAS 通过后发布，discardAssets 处理发布前失败，publication.rollback 处理发布后未提交失败；保存结果不确定时先冷读状态，确认已提交则保留资产。方向样张按解析后的 outputDirectory、taskId 与 productId 在模块级队列中串行完成生成、CAS、发布、保存与清理，跨工具实例共享同一冲突域；等待期间 AbortSignal 立即中止且不执行后续生成。ComfyProvider 后处理使用隐藏 attempt 目录，失败或取消恢复旧资产并清除新产物；旧资产备份独立于 attempt，恢复失败时保留备份并报告路径；发布后 staging 清理失败以 warning 回执返回，不丢失 rollback 能力；宿主按 taskId 在 pending-publications 中以 tmp + rename 原子保存 pending 发布回执，重启时校验版本、taskId 与路径边界；rollback 先删资产再持久删除回执，失败保留回执供重试，下一次发布先清理旧回执；状态保存结果不确定时保持 unknown，不 commit/rollback 并保留恢复错误，状态已提交则通过 commit 确认回执。方向样张在未知提交状态时保留最终目录与持久发布回执，恢复冷读后按回执和已提交证据幂等对账；生产回执重启对账发现状态与资产均已提交时只删除回执，不删除合法资产。ComfyProvider 按 inputHash 共享源图蒙版 in-flight 并以 tmp + rename 原子发布缓存，按正式资产路径串行同一资产的生成关键区。场景分支仅保留按输入哈希复用的 RMBG 源图蒙版缓存。宿主 registerHostTools 返回幂等 disposer，逆序调用注册释放函数并关闭锚点，注册失败也清理已注册项。
- 方向样张提示词语义已补齐：`sample_agent_directions` 将每个候选的 `directionId`、`palette`、`composition`、`lighting`、`backgroundGuidance`、`positiveHint` 与可选 `negativeHint` 传入结构化提示词，并路由到 `comfyui-img2img`；普通三参数 `buildStructuredPrompt` 与 sceneVariant 旧调用保持原行为。方向文案仅约束视觉方向，不进入商品事实锁，也不改变确定性评分器阈值或审查规则。宿主执行上下文中的 AbortSignal 已逐层透传至方向样张 Provider，已中止任务不会发起下一次生成；宿主工具 JSON Schema 使用对象级 required 数组并在提交前校验，外部提问在状态提交前执行，提问失败不会把任务留在 awaiting-user。

- 上一插件功能切片 npm test 基线：381 项全部通过（0 fail / 0 skip，duration 82851.2917 ms），历史 3 个文件符号链接 skip 已改为 Windows junction fallback 并实际执行拒绝边界；覆盖属性确认、SKU 分类、发布前审查、失败报告归档、本地学习库迁移/幂等/计权/规划复用、提示词 AI 补丁/事实校验/失败归因/父子修订与审计原子落库、英文敏感宣称词边界与连字符/下划线变体回归、build_prompt 工具高级引擎入口、npm 包分发白名单、prepack 构建与真实 tarball 公共入口、FakeProvider 同键异请求拒绝、探索/生产/精修三模式与生产/精修默认方向门禁、销售策略、离线采集缓存/快照/新鲜度/队列/冷却/验证码停手、按 platform + platformProductId 区分的商品刷新去重、离线采集 CLI 参数与退出码、批量管线有界并发/输入顺序/失败 usage 审计/stopOnError/显式拒绝、批量与云 Provider 预算契约、Seedream 4.0 transport 模型/尺寸/提示词压缩/请求字段/失败 usage/响应校验、Seedream 批量脚本参数门禁/主体提示词/300 字边界、Seedream 主编排 CLI 双授权/硬预算/白底本地路由/串行共享预算/本地 mock 端到端/attempt 与 prompt 审计落库/非 Seedream 云参数拒绝/CLI help 参数可见、ComfyUI 队列预检、ComfyProvider 传输与后处理、RoutedProvider 回退/预算/缓存、保真报告与联系表容错、fixture/人工复核模板契约、阶段 3.2 场景规划/纯英文提示词/SDXL 工作流/蒙版回贴、RMBG 源图蒙版缓存与尺寸/覆盖率校验、原始缓冲区裁剪像素对齐、复杂背景触边伪影分割、四场景明亮底色与摄影台地平线、过暗场景亮度分级、明亮生活场景暖色分级，以及接触阴影/边缘污染/缩放/环境光染色融合回归和 cleanScenePath 商品残影清除回归。1～N 图 Agent 状态机、商品分析、方向样张证据、确定性五维评分器、持久化状态锚点、提问、生产 CAS、旧 ZIP 字节/CRC 兼容与交付文件夹测试覆盖真实文件复验、事实/类目/候选绑定、宿主闭包、严格输入、生成期间状态冲突不提交、同任务同商品跨工具实例方向发布串行且第二调用 revision 冲突、资产篡改、并发/重复创建幂等采纳与发布后保存前崩溃恢复。确定性评分器额外覆盖源图/样张 alpha 拒绝、规范像素尺寸不符拒绝、同可见像素不同编码去重、64×64 缩样丢失的高分辨率细节仍以全分辨率像素哈希区分、issues 防伪、rawMetrics 未舍入哈希绑定与展示 metrics 篡改拒绝，以及 contrast/readability 69/70 阈值区间断言；持久化锚点额外覆盖真实子进程在租约获取前、rename 后/COMMIT 前死亡恢复，无 owner 锁目录恢复，heartbeat 防止活进程租约被抢，四进程同 revision 冲突只允许一个赢家，SQLite 提交失败后幂等重试，user_version/表结构不兼容拒绝，以及同实例跨 taskId 并发；公开 producer/verifier/transition/restore 均拒绝缺失或伪造 scorer，文件状态存储以独立 task-state-locks.sqlite 租约、fencing token 与 heartbeat 覆盖活 PID 心跳过期回收、提交前后失权拒绝、真实子进程租约互斥、旧文件锁拒绝及释放失败后的可恢复性；两阶段提交在释放 writer 后推进锚点，并在独立 fenced 事务内删除 intent，另覆盖旧 owner 不得删除替换 intent、anchor 等待时其他任务可获取 writer、60 秒持续心跳与跨进程竞争压力。迁移与 intent 恢复额外覆盖写入 intent 后失权、写入 head 后失权时的失败关闭与后续可恢复性。真实 anchor 的 BEGIN 与 COMMIT 之间不跨 await；锁数据库被删除后会按当前 schema 重建并从 JSON 高水位冷恢复；restore 对抗矩阵在重新签名后仍逐字段拒绝 scorer 篡改。当前评分器/锚点定向测试 28/28、全量 381/381/0/0（duration 82851.2917 ms）；新增 FileAgentTaskStateStore.peek 只读冷读回归，验证其不恢复 intent、不迁移 Schema，并拒绝状态字节篡改；状态与锚点读取还覆盖多硬链接文件、链接目录根以及 state/head/anchor 文件符号链接拒绝，打开句柄复验 dev/ino/nlink；锚点读取/目录同步与 GUI 目录枚举的 close 故障注入已验证主因不会被清理失败遮蔽，BEGIN 失败不会遗留临时锚点，回滚与临时文件清理同时失败时保留独立 cleanupError；store 与 anchor 初始化失败以及三条 BEGIN 失败路径已有直接 close 故障注入，验证主因对象不变并附 cleanupError；事务开始后及正常提交路径尚无直接 close 故障注入证据；方向样张提交后 staging 清理失败返回 committed 结果与 warning，未提交时聚合原始、冷读与清理错误，未知提交状态保留最终目录与回执并在重试时对账；交付文件夹未提交清理失败保留目录并聚合原始与递归删除错误；默认递归清理无 staging 残留，既有空目录冲突被拒绝且原目录保持不变。ComfyUI 保真与场景回归脚本通过固定首候选模拟显式用户选择，不绕过生产模式方向门禁，也不把该固定选择当作生产默认。
- Agent 学习闭环切片（2026-12-05，代码/离线）：新 Agent 方向、生产、审稿与包事件通过可恢复 Outbox 投影；自动五维选择仅作 weak 证据，显式用户方向才形成 strong 偏好；后续分析按类目与当前商品 ID 读取已 applied 来源；completed 必须持有 keyed applied 回执并以 evidenceHash 绑定 Outbox 记录，legacy v8 显式迁移为 legacy-unverified；包事件、方向/包失败回滚与宿主 production receipt 在同一 task lease 内冷读对账。GUI 展示读取与工具共享 learningStore；state/output/storage-key、pending-publications、GUI settings、包与方向路径在写入、读取或删除前复验 canonical 父链、containment 与文件/目录身份。当前核心全量 437/416/21/0，21 失败均为沙箱 spawn/spawnSync EPERM 或其直接断言；宿主全量 103/91/12/0，12 失败为 GUI 单进程跨文件 DOM 污染与 normalized-source spawn EPERM，逐文件 GUI 4/4 通过；方向、包/E2E、状态与宿主定向回归分别为 22/22、25/25、34/34 与 64/64。类型检查与构建通过。第四轮独立只读复审对学习闭环切片给出 SCOPED GO（P0=0、P1=0、P2=6）；P2 为 SQLite 打开身份、direction receipt/packageArchive 读取身份、自定义 learningDatabasePath 父链、旧 getStylePlanningContext 调用边界、额外历史 Outbox 行语义与最终 check→delete 固有 TOCTOU 等非阻断加固/契约边界。该结论不等于 core/host 全量绿或全仓 GO，也不等于真实 ComfyUI、真实 DSH 桌面或生产验收。
- npm run typecheck：TypeScript 检查通过；npm run build：通过 tsconfig.build.json 产出 dist JS、d.ts 与 source map，exit 0。

- 混合执行证据契约：方向样张接受一次解析的 `AgentDirectionExecutionSettings`，同一次执行复用的已验证 workflow 对象会传入每个 ProviderContext，并以 workflowHash 绑定方向证据；生产运行证据可选携带 `execution`，状态提交时保留该路由证据。宿主 mixed 模式在配置级授权后优先调用云 Provider，失败按 pause/local 策略处理，并为每个资产记录 provider、attempts、fallbackUsed、cloudCalls 与资产哈希；回退路由的 cloudCalls 必须计入已失败的云端尝试。该闭环由 mock 云 Provider、本地 ComfyUI 回退与真实持久化状态回归验证；本轮未发起真实云生成；历史宿主 GUI 路由曾加载，但当前 `connection.fetch` 认证迁移尚未在运行中的 DSH 重载，Electron renderer/客户端右侧栏热加载与真实认证 API 仍未验收。
- 历史完整商品页交付层与目录改造独立终审（早于右侧栏与 Peer 迁移）：代码审查 GO（P0=0、P1=0、P2=1，仅剩宿主 delivery Schema 内层对象指导性不足，库内 strict 校验已兜底）；测试/证据审查最终 GO（P0=0、P1=0、P2=0）。固定 13 个文件测前、测后零漂移；新增已发布目录成员字节篡改回归后，verifyAgentPackagePathSync 与冷恢复均拒绝篡改。最终库 361/361、宿主 13/13 通过。该历史阶段未执行真实 ComfyUI E2E 与运行中 GUI 热加载，不以历史 ZIP 证据替代；历史宿主路由曾加载，但当前 `connection.fetch` 认证迁移尚未重载，renderer/客户端热加载、真实认证 API 与 Desktop Peer 来源仍未验收。
- FileAgentTaskStateAnchor 以 JSON 单调记录作为可恢复真相，以 SQLite 租约、fencing token 与 heartbeat 提供跨进程互斥；同进程目录队列避免另一连接同步 busy 循环阻塞异步文件 I/O，跨进程 busy 使用有限等待与异步重试。旧文件锁协议直接拒绝，缺失 SQLite 文件可从 JSON 高水位冷启动，rename 后提交失败可幂等重试；未来 user_version 或不兼容表结构失败关闭。升级前必须停止旧版本写进程；备份或复制运行目录时须停止写入并完整复制主库、-wal、-shm 与 JSON 状态，不能只复制单个 SQLite 主库。
- FileAgentTaskStateStore 使用独立 task-state-locks.sqlite 租约保存 owner token、PID、heartbeat、fence 与 active 状态；同进程目录队列串行化，跨进程通过 BEGIN IMMEDIATE、条件 UPDATE 与有限 busy 重试互斥。提交分两阶段：store 事务复核租约并写 intent/state/head 后立即 COMMIT 释放 writer，再推进独立锚点，最后在独立 BEGIN IMMEDIATE 事务内复核 active/token/fence 并删除 intent；崩溃或 anchor 已提交而清理未完成时由签名 intent 幂等恢复。心跳写失败、租约被替换或 schema 不兼容即失败关闭；同 revision 同哈希保存可幂等重放。每次连接创建时复核锁库 schema，锁库缺失或删除后按当前 schema 重建，并继续从签名 JSON 状态与锚点高水位冷恢复。旧 .lock/owner.json 文件锁协议直接拒绝且不自动删除，升级前必须停止旧版本写进程。
- 早期 Sharp CLI 烟测曾使用“包袋/珍珠”命名素材，但后续视觉核验发现源图分别为植物纹样与带文字珍珠海报，不能作为真实类目保真证据。当前有效真实源图回归以 fixtures/fidelity-cases.json 中的 hair-clip、pearl-bracelet、green-pepper-fallback 为准；ComfyUI 多类目实跑需使用用户已启动的本机服务，正式人工复核仍为 needs-human。
- SKU P0 切片（2026-12-05，代码/离线）：状态机升级 schema 10，新增 `sku-confirmation`、`skuPlans`、`skuLegacyUnverified` 与 v9→v10 显式迁移；宿主注册 13 个工具，analyze 后必须 propose/confirm SKU 才能采样方向。交付从 confirmed 计划派生分类、来源映射与 `sku-matrix.json`，学习 schema v8 新增 `sku-confirmed`/`sku-corrected` 且不污染方向偏好。最终核心全量 482/461/21/0（21 项均为沙箱 spawn/spawnSync EPERM 或其直接断言），宿主全量 105/93/12/0（12 项为 GUI 单进程跨文件 DOM 污染与 normalized-source spawn EPERM）；SKU 契约 16/16、工具 7/7、状态与迁移定向通过，宿主 SKU/路径/注册定向 44/44。独立只读复审对源码给出安全核心 SCOPED GO（P0=0、P1=0）；完整 SKU P0 产品验收仍为 NO-GO，真实 ComfyUI、DSH 桌面、发布就绪与平台发布链路未完成。
- 发布就绪门禁切片（2026-12-06，代码/离线）：Agent 状态升级 schema 11，新增 `publishReadiness`、`readiness-evaluated` 与 `evaluate_agent_publish_readiness`；打包前强制复验 checklist、preflight、逐资产审核与证据哈希，draft/legacy-unverified 不可打包或完成。宿主注册 14 个工具，review 聚合全部资产报告并按 failed > needs-human > passed 判定；缺报告、未知/重复资产或非 passed 审核不完整均失败关闭。v10 packaging/completed 显式迁移为 legacy-unverified，v6–v10 同 revision 崩溃恢复均有回归。最终核心单进程全量 496/475/21/0（21 项均为沙箱 spawn/spawnSync EPERM 或其直接断言），宿主逐文件全量 105/104/1/0（唯一失败为 normalized-source spawn EPERM；GUI 首次 ENOTEMPTY 清理失败后单文件 27/27 复跑通过）；readiness 16/16、迁移 16/16、E2E 10/10、学习 12/12、包路径 22/22、宿主定向 38/38。独立只读复审对代码给出 SCOPED GO（P0=0、P1=0、P2=1，仅 draft readiness 的恢复出口/提示不足）；真实 ComfyUI、DSH 桌面、审稿失败修订、完整 ZIP/预览与平台发布仍未完成。
- 审稿失败修订切片（3B，2026-12-06，代码/离线）：Agent 状态升级 schema 12，新增 `productionAttempt`、不可变 `attempts` 与 `production-restarted` 控制事件；仅 review-failed 可全量重生成，needs-human/generic failed 保持终态。失败 attempt 的生产运行、资产、逐资产审核与 failure 在清状态前归档，evidenceHash 与资产字节在重启和冷恢复时复验；宿主 attempt>=2 使用独立目录和带 attempt 的幂等键，receipt/pending/rollback 在 revision、phase、attempt 错配时保留现场。学习投影保留失败与成功 attempt 事件，attempt 1 旧身份兼容、attempt>=2 身份纳入 attempt；readiness 与包清单绑定当前 attempt 和资产哈希。v11→v12 显式迁移保持 revision，并支持真实 FileAnchor 同 revision 受控迁移与崩溃恢复。最终核心单进程全量 517/496/21/0（21 项均为沙箱 spawn/spawnSync EPERM 或其直接断言），宿主逐文件全量 121/120/1/0（唯一失败为 normalized-source spawn EPERM；UI core 3/3 单独复跑通过）；迁移 22/22、readiness 19/19、生产执行 4/4、学习历史与宿主 review-revision E2E 通过。独立核心与宿主复审均为范围化 GO（P0=0、P1=0）；完整交付 ZIP/预览、真实 ComfyUI、DSH 桌面与平台发布仍未完成。
- 阶段符合性审计已修正三处偏差：属性/SKU 确认前置于素材规划、候选生成与显式确认拆分为独立步骤、非通过 preflight 报告持久归档；真实 CLI 同目录先写 needs-human、再写 passed，history 仍保留失败证据。
- 阶段 0 对抗性审计与整改：已修正技术手册过期基线，补逐 Provider 能力矩阵；FakeProvider 现在拒绝同一 idempotencyKey 对应不同请求；包契约测试新增真实 npm pack/prepack 与根、tools、collection 入口文件断言。阶段 0 关闭时为 209/209 测试；上一插件功能切片全量基线为 381/381/0/0（duration 82851.2917 ms），typecheck/build 通过。本地 Sharp explore→refine 与 production 已补真实交互证据（.tmp-stage0-explore-01、.tmp-stage0-refine-01、.tmp-stage0-production-01）；production 使用同商品 explore 候选显式选择 sharp-clean-editorial，4/4 本地审查通过、cloudCalls=0，preflight 仍为 needs-human。最终复审发现的 evidence 自哈希 P1 已修复：新增 `npm run stage0-evidence` 可复现重建与 `--verify` 校验，证据文件现为 SHA-256 `c7527274d64028b8df8b51786442528c4f83f5accbf854899f8daa92b474c2e0`、3953 bytes，files 不再包含自身。阶段 0 当前 P0=0、P1=0，独立复审确认无阻断项并可正式关闭；该证据只覆盖本地 Sharp 路径，不替代阶段 1–5 业务验收。
- 阶段 2 真实 CLI 同库烟测：重复 warm-editorial 选择只保留 1 条记录且净权重为 1，新商品全部素材沿用该风格，三次均 review passed、cloudCalls=0。
- 阶段 3 真实 ComfyUI 烟测：使用真实发夹商品图 image-198dc4e8.png，生成 main-square 与 white-background 共 2/2 素材；main-square 的 providerId=comfyui、workflowId=product-fidelity-v1，场景图无字，最终 1440×1440 图由本地 Sharp 叠加中文；white-background 固定 providerId=sharp。attempts/successes/providerCalls=2、cloudCalls=0、reviewPassed=2；白底仍带 white-background-manual-review。
- 阶段 3.1 真实多类目保真回归：3 个固定用例全部完成，ComfyUI 9 次、Sharp 3 次、cloudCalls=0；本地检查 3/3 passed，但未提交人工复核，最终汇总为 0 passed / 0 failed / 3 needs-human。视觉核验确认发夹源图为一对（2 只）、青椒源图为一整箱、珍珠手链为单条，各输出保留对应商品与场景，中文由本地 Sharp 叠加。报告与联系表位于 .tmp-fidelity-run/。逐图助手视觉审计见 docs/visual-audit-2026-12-02.md，正式人工验收仍待用户确认。
- ComfyUI 本机服务为 0.47.0，RTX 2060 6GB；新工作流仅使用已有标准节点与模型，未安装节点或模型，未读取或复用旧工作流 JSON。
- 阶段 3.2 SDXL v2 真实场景回归：run15 使用固定珍珠手链源图生成 5 个素材（4 个 ComfyUI 场景 + 1 个 Sharp 白底），观察到 neutral-studio、soft-lifestyle、warm-linen 三个场景方向；localStatus=passed、visualReview=needs-human、attempts/successes/providerCalls=5、cloudCalls=0。四张场景图平均亮度 208.51–215.13；主图为明亮浅灰摄影台并保留地平线，纵向主图为暖米色亚麻，detail-story 为明亮暖中性空背景且无花瓶、花束、干花或其他道具，detail-facts 为明亮中性灰。珍珠数量、轮廓、白色珍珠与金色延长链保持，中文文字正确且不遮挡商品。run11 首次暴露生活场景道具偏差；run15 才将生活场景 denoise 从 0.80 降至 0.65，并加入显式禁装饰物提示和明亮暖色分级。最终联系表与报告位于 .tmp-scene-run-15/。.tmp-fidelity-run 与 .tmp-scene-run-15 均为历史 schemaVersion=4 产物，不作为当前 schemaVersion=5 的 learning/promptAudits 验收证据。run15 仍被用户指出存在贴图感，因此后续已增加接触阴影/AO/色溢/边缘羽化/残影清除/商品重打光并完成 run17–run23 多轮真实 ComfyUI 回归；run23 为当前融合参数下的最新真实视觉证据，逐图助手视觉审计见 docs/visual-audit-2026-12-02.md，用户随后明确评价阶段 3.2 效果太差、远不如 Seedream，因此阶段 3.2 不通过；run23 只保留为历史视觉证据。
- 主编排 Seedream 真实 E2E：run01 白底云生成触发 white-corner-failed 并保留失败留痕；run02 将白底固定 Sharp 后完成 3 次 Seedream + 1 次 Sharp，4/4 本地审查通过，cloudCalls=3、maxCloudCalls=4，preflight 仍为 needs-human。用户已确认“可以接受”，四张产物视觉验收通过，记录见 .tmp-cloud-main-run-02/human-review.md 与 .tmp-cloud-main-run-02/visual-review.md。

## 目录

    src/core/        核心类型、Schema、ID、哈希与 Result
    src/product/     本地商品图分析
    src/category/    类目路径与属性词典
    src/prompt/      结构化提示词、AI 适配、事实校验、失败归因与父子修订审计
    src/render/      Sharp 原图合成、场景画布/商品保护层与文字层
    src/providers/   Provider 契约、Fake/Sharp/Comfy/Routed、批量与云增强契约、ComfyUI 队列预检
    src/strategy/    销售策略、方向候选、生成前选择门禁与素材规划
    src/collection/  离线采集缓存、快照、新鲜度、队列与冷却状态机
    src/tools/       DSH 工具契约与统一执行入口
    src/evaluation/  离线评估与审计辅助
    workflows/      从零创建的 ComfyUI 商品保真与多场景工作流
    src/review/      本地规则审查
    src/publish/     属性候选、SKU 分类与发布前审查
    src/learning/    SQLite 迁移、幂等学习存储、提示词审计、反馈与规划上下文
    src/agent/       串行/批量编排、1～N 图 intake/语义分组/商品分析、Agent 交互状态机、签名恢复与防回滚状态存储
    scripts/         保真/场景回归、Seedream 单图/批量增强与离线采集 CLI
    src/cli.ts       主流程命令行入口
    tests/           Node 原生测试

## 2026-12-02 收尾与次日计划

### 当日收尾

- 历史同步基线（2026-12-02 收尾，早于后续右侧栏与 Peer 迁移）：typecheck 通过，361/361 测试通过，0 fail / 0 skip；构建、宿主 13/13 回归与文档差异检查已通过。阶段 0 关闭时的 209/209 仅作为历史证据保留。
- 已完成的真实证据：Seedream 单图、4 案例小批量、12 案例批量、主编排 run02 均已有用户视觉确认；run01 的白底失败与 run02 的白底 Sharp 修复形成可追溯证据链。
- 当前不继续扩大 Seedream 稳定性测试。后续若确有云调用需求，使用用户指定的 Magpie 网关（http://127.0.0.1:3425/v1），密钥只从环境变量临时注入，不写入报告、日志或文档。
- 本轮完成旧代码/冗余清理：移除 7 处严格未使用符号，抽取共享稳定 ID/规范化 JSON 并固定黄金向量，保留学习库旧 raw JSON ID 语义；同时补充 Agent 状态机与状态存储契约说明。新增 1～N 图真实文件 intake、显式语义分组、宿主分析器驱动的商品分析与宿主工具工厂；分析事实必须绑定同组来源证据，待确认/推断事实不得进入提示词事实锁，候选与生产证据绑定规范化事实和类目快照。工具密钥、状态目录、允许源图根目录和时钟由宿主注入，重复 intake 幂等，旧 13 工具注册表保持不变。本轮另修复提示词事实旁路与 Provider 调用前校验门禁，AI 适配器仅接收已确认事实且观察值/未确认主色不得进入描述，通用类目与独立校验词表也保守拒绝中英文未知敏感材质/工艺宣称，并验证 Provider 不会收到未确认英文材质或 hand-made/hand-crafted 工艺宣称，同时 golden/silvery 等合法文案不被词边界误判；商品分析改用私有不可变快照并在分析器返回后复验快照自身，并增加仅限分析前阶段的显式 v6→v7 迁移、签名/锚点/崩溃恢复回归。随后将状态机升级为 v8，持久化三方向真实样张证据，新增一次性提问/答案、生产、审查与无依赖 stored ZIP 宿主工具；离线 E2E 已从分组分析跑到 completed 冷恢复，并补生产/样张生成期间 CAS 冲突、ZIP 资产篡改与拒绝覆盖回归。后续独立审计发现的 ZIP 完成边界问题已整改：manifest、完成转换与冷恢复共享完整 stored-ZIP 结构/CRC/内容验证，打包使用已验证字节缓冲并以原子 no-replace 发布，失败清理不会删除提交结果不确定的包；包清单额外绑定 packaging 前序 revision/stateHash，发布后保存前崩溃时，重试会严格复验并幂等采纳既有合法 ZIP，非法既有包则保留且不得推进状态；同时补充畸形 ZIP、错误 CRC、合法 ZIP 内错误资产字节、双并发幂等发布、发布后保存前崩溃恢复、UTC 时间字段及伪造 requestHash/inputHashes 回归。v6/v7 仅通过显式入口迁移符合条件的历史状态。未新增云调用、真实采集、安装或 commit。

### 后续执行顺序（GUI 热加载待执行）

1. **基线与文档审计**：核对原方案阶段映射、测试基线、证据路径和过期陈述，建立“要求—实现—测试—运行—视觉—偏差”清单。
2. **阶段 1 / 3.1 / 3.2 视觉收口**：逐图助手审计已完成，见 docs/visual-audit-2026-12-02.md；等待用户正式确认，不为了验收重新生成。发现缺口再定点迭代并复验。
3. **阶段 2.1 与 3.3 证据收口**：完成必要的真实 AI 提示词适配验收，核对现有云调用证据、成本记录与失败留痕；不再新增 Seedream 规模化稳定性调用。
4. **阶段 4 离线审计后再决定真实采集**：先核验缓存、快照、新鲜度、队列与状态机；真实淘宝采集、登录态、频率和数据保留须另行取得用户明确授权。
5. **阶段 5 DSH 宿主 GUI 热加载验收**：模拟 DSH tools/userQuestions 下的历史 N=1 真实本机 ComfyUI 端到端证据早于 `plan_agent_delivery`，完整交付层真实 E2E 尚未完成；下一步在用户明确需要时重启/重载真实 Electron desktop GUI，加载 locale 友好名、tab/Guide 与 `connection.fetch` 认证迁移，验证新 `/api/__dsh_xxj_design` 路由、会话内工具发现、调用、落库、审查与发布前检查。历史旧路由 200/401 不证明新版认证链路。云 Provider 不作为默认路径。
6. **最终总审计与迭代**：每阶段完成后按上述六列表逐项审计，按 P0/P1/P2 记录偏差；未达到退出条件的阶段先修复并重新取证，不用代码完成、测试通过或历史成功替代真实与人工验收。

### 后续候选增强（不在本轮执行）

- 扩展更多真实类目的发布 Schema、允许值与 SKU 分类规则。
- 将 RMBG 商品分割扩展到更多真实类目，并继续保留默认 Sharp 路径不依赖 ComfyUI。
- 在现有 ComfyUI 商品保真工作流上增加更多真实类目的保真样本与回归基准。
- 为局部重绘和批量场景生成增加独立工作流版本，同时保留当前单源图串行回归基线。
- 扩展更多类目与素材角色，并完善投放尺寸适配。
