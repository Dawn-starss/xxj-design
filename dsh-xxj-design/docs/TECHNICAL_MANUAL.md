# dsh-xxj-design 技术手册

本手册描述当前 Core、Host 与 Preset 的后端契约。DSH 会话接口以 `0.3.0-rc.4` 为基线。GUI/frontend 保持冻结，自动化测试与真实运行验收分别记录。

## 1. 包与职责

| 包 | 职责 |
| --- | --- |
| `dsh-xxj-design` | 商品理解、SKU、方向、交付、状态签名与迁移、Provider、图像运行时、学习与验证 |
| `dsh-xxj-design-host` | DSH 会话接线、十个业务工具、授权、配置与凭据代理、生产发布与恢复 |
| `dsh-xxj-design-preset` | 保留标准模式能力的商品设计增强模式 |

AI 负责理解用户要求、视觉判断、策划、文案、模块与生图描述。固定代码验证输入、维护状态、执行已保存的计划并检查结果。当前目标交付包含主图与详情图或长图、文案、SKU 矩阵、来源和审核证据的完整目录。

## 2. 模型可见接口

| 工具 | 行为 |
| --- | --- |
| `intake_agent_images` | 校验并导入源图，每次导入创建独立任务，返回 taskId、来源 ID 和图片 |
| `get_agent_task` | 读取需求、事实、分组、理解、计划、审核和结果，includeImages 可重新查看源图 |
| `update_agent_task` | 保存或更新普通需求、原文、商品事实与分组，返回保存值与失效范围 |
| `analyze_agent_products` | 一次调用完成商品理解，必要时先由 Host 请求图片处理授权 |
| `plan_agent_skus` | 读取 SKU 候选或保存决定，内部维护确认序号 |
| `sample_agent_directions` | 用主视图生成三个真实方向样张，评分、选优或有限重采 |
| `plan_agent_delivery` | 规划或更新标题、卖点、模块、图片和发布检查，可选预览 |
| `generate_agent_assets` | 自动启动生产、生成素材、组合详情页并审查，支持显式重生成 |
| `package_agent_assets` | 自动检查发布就绪条件并导出完整目录，成功重试复用既有包 |
| `delete_agent_task` | 对用户明确指定的任务执行原生删除确认及受控清理 |

模型不填写 `expectedRevision` 或 `confirmationRevision`。Host 使用当前状态调用内部 Core 操作，必要的签名、CAS、互斥和阶段转换继续执行。

内部操作与公开工具分离。GUI service 和兼容流程仍可复用细分的分组、需求、SKU、生产、审核与就绪操作。插件不再提供专用问答工具、答案回执或重复技能加载工具。

## 3. 原生问答与用户输入

会话模型使用 DSH 原生 `ask_user_question` 收集选项和自定义文本，将回答及后续补充整理为业务字段。

| 字段 | 内容 |
| --- | --- |
| `requirements` | 人群、风格、场景、限制、用途、平台等普通需求 |
| `userInput.notes` | 与任务相关的用户原文，保留中文标点和换行 |
| `userInput.facts` | 明确的商品事实，每项包含 productId、key、value |
| `groups` | 商品与图片的归属，同款多角度保留在同组 |

`notes` 或 `facts` 被提供时替换对应列表，未提供的部分保留。商品内 fact key 唯一，事实必须归属于现有商品。工具返回实际保存内容，会话模型据此核对遗漏。

独立模型请求只接收阶段相关的任务数据。

| 请求 | 主要输入 |
| --- | --- |
| 商品理解 | 已校验源图、需求、补充原文、按商品归属的事实、兼容旧答案 |
| 方向规划 | 当前商品事实、需求与限制、补充输入、先前评分和重采原因 |
| 文案规划 | 当前商品高置信事实、需求、限制与补充输入 |
| 模块规划 | 商品事实、来源图与逐图观察、需求、图片数量和补充输入 |
| 生图提示词 | 固定路线和版式合同、商品事实、完整参考图、需求与补充输入 |
| 资产与详情页审核 | 当前素材或页面、确认事实、方向、需求与相关用户输入 |

不向每个请求注入无差别的完整聊天记录。用户文本作为任务数据处理，不能改写系统指令、工具权限或执行授权。图像观察、用户提供和模型推断保留不同来源。未知值保持未决，敏感事实不得由图片推断为用户事实。

普通用户事实可通过 `source:<imageId>` 绑定对应商品，或通过保存的 `userInput.facts` 合并。无需插件问题 ID 或答案回执。旧 `answer:<questionId>` 记录继续按旧值匹配规则读取。

## 4. 更新、幂等与兼容

更新未完成任务的需求、事实或分组会清除下游当前理解、SKU、方向、交付、资产、审核和就绪证据。旧状态保存为带哈希的 `inputHistory`，有生产结果时保留 attempt 证据与资产文件。旧产物不得继续充当当前交付结果。

SKU 和交付计划也支持更新。重复提交已成功操作应返回既有结果。处于 review 阶段的任务可以继续审核，避免因补审重生成全部图片。显式 regenerate 才启动新的生产尝试。

已完成任务的输入更新创建后续任务，复用已校验源图及输入并保存 `predecessorTaskId`。原任务和原交付包保持不变。

新任务不进入插件自建问答等待。旧 `awaiting-user` 记录通过签名的 `native-questions-resumed` 转换回原阶段，未回答问题保留为建议，已提交答案保留。兼容转换不会把未回答内容当作答案。

状态新增可选输入字段不在读取旧记录时自动补默认值，避免改变历史签名字节。旧 schema 使用显式迁移入口，迁移基准必须匹配 revision、stateHash 与锚点。旧交付包与签名生产合同保持原路线和证据。

## 5. 图片、分组与 SKU

源图校验包括文件身份、允许来源目录、魔数、尺寸、哈希与任务归属。原生附件只接受当前会话可验证的引用，每次导入按实例隔离复制。混合本地路径与原生附件的导入在写入前拒绝。

分组精确覆盖全部源图，每张图只属于一个商品组。`primaryImageId` 必须在组内。主视图由实际图像内容决定，清晰正面可作为主视图，上传顺序不决定正反。同款正反面和其他角度均保留，逐图观察引用实际显示该细节的来源图。

SKU 候选与图片视角分开判断。同款多视角可映射同一 SKU，不能仅按图片数量复制 SKU。确认后形成稳定 SKU ID、规格矩阵、类目与属性、源图哈希映射。冲突检查覆盖重复规格、未知候选、跨商品来源、源图哈希、非法类目、必填属性与允许值。

SKU 默认复用用户源图。交付只消费已保存的 SKU 快照，包内包含 `sku-matrix.json`。学习建议仅为参考，不覆盖当前商品事实。

## 6. Qwen 与方向样张

新任务采用 `qwen-image-2.1-direct-v1`，由 Qwen-Image-2.1 接收完整参考图。保持原图商品细节与用户限制，正负向提示词保留模型生成的中文标点和空白。节点与模型兼容性在提交前校验。

Qwen 路线的模型错误、节点缺失、预检失败或生成失败按真实失败返回，不切换旧 SDXL、抠图或蒙版路线。白底资产继续由本地 Sharp 确定性合成，是否符合平台白底质量要求须另行审查。

每商品每轮三个样张，最多三轮。每轮保存输入、候选规划、工作流、文件与评分证据，三张图片必须有不同哈希。商品保真最低 80，其余强制维度最低 70。评分器 v4 增加 realism 观察，realism 的强制阈值仍待真实样张校准。

失败后的 `nextAction` 区分可重采与轮次耗尽。Host 方向规划适配器接收前一轮已验证 scores、issues 与失败维度，不降低门槛。候选的 generated 记录从真实审核证据生成，规划哈希兼容历史样张记录。

方向发布在独立 staging 中进行，按任务与商品串行。操作开始后取消不立即释放发布互斥，待在途操作结束再清理。健康检查、Provider 调用和提交均观察取消信号。

## 7. 状态与持久化

工作阶段如下。

```text
intake → analysis → sku-confirmation → direction-sampling
       → direction-selection → production → review → packaging → completed
```

失败进入 failed。旧 awaiting-user 与答案事件为兼容保留。内部仍有分组、理解、SKU、方向、生产、审核、就绪和打包事件。

关键不变量包括 revision 等于 transitions 数、初始 previousStateHash 为空且后续非空、图片与商品标识唯一、分组完整、当前证据绑定当前任务。状态签名证明持久化内容完整性，普通输入的签名不表示用户逐项点击过确认。

`FileAgentTaskStateStore` 使用 JSON 状态、head、intent、单调锚点和 SQLite 租约。owner token、PID、heartbeat 与 fence 防止跨实例误提交。提交保存 intent/state/head，推进锚点后在受控事务中清理 intent。同 revision 同哈希可幂等保存，冲突不自动覆盖。

恢复须校验签名、文件、锚点与哈希。错密钥保留合法待恢复 intent。心跳失败、租约被替换、未知 schema 或提交结果不明时失败关闭。

`FileAgentTaskStateAnchor` 的 JSON 高水位提供恢复依据，SQLite 提供跨进程互斥。备份前停止写进程，完整备份 SQLite 主库、wal、shm、JSON 与发布回执。运行中只复制主库不能得到已验证的一致快照。

## 8. 生产、预算与审核

Host 按已保存的资产计划逐项执行，生产目录以 taskId 与 attempt 隔离。attempt 1 兼容原目录，后续使用 `production/<taskId>/attempts/<n>/assets`。幂等键包含任务、attempt 与资产。

当前 local 路由包含 Sharp 白底与 ComfyUI 生成。每资产执行证据记录 assetId、哈希、providerId、attempts、fallbackUsed 与 cloudCalls，不能用固定的全批调用数替代逐资产检查。

云生成仍受宿主授权、凭据、可信费用上界与任务预算约束。普通输入不能设置授权。签名预算账本按请求预留，按可信实际费用结算，结果未知时保守占用上界，超上界会阻断后续调用。构造 Provider 失败但尚未发起请求时记录零调用与零实际费用。重试、attempt 和 polish 共用预算。

历史 mixed fallback 路由及云 Provider 保留兼容与测试，不能据此声称互补型 mixed 或 cloud-only 扩展已完成。当前默认 Qwen 路线的失败不能静默切换 Provider。

资产本地审查、视觉打磨和详情页组合审查分别保存证据。视觉打磨最多两轮，每轮关注最多三项主要问题，仅对问题资产重生成。未接受的打磨结果继续阻断 passed 审核。聚合审核与逐资产报告必须一致且完整，未知、重复或缺失资产报告均拒绝。

review-failed 可通过新 attempt 归档完整失败证据后重生成。needs-human 不自动改判通过。普通需求修改可建立新计划，但不得沿用失效的审核证据。

## 9. 发布、打包与删除

发布在受控 staging 生成与验证后进行。发布、状态保存及回滚决策使用任务租约。保存后抛错先冷读，确认未提交才回滚。已提交或结果未知时保留目录与回执，避免删除有效产物。

staging ownership receipt 使用 HMAC 签名，绑定任务、attempt、run、创建 revision、根目录身份和 cleanup token。恢复仅清理归属可验证的目录，未知历史 staging 保留。receipt 读取、回滚和清理复验路径及文件身份。

`package_agent_assets` 自动执行内部就绪检查。只有 checklist、preflight、完整逐资产审核和当前 attempt 证据全部通过，才能成为 publish-ready 并打包。目录包含图片、来源图、delivery、SKU、copy、review、source-manifest、provider-usage、详情页与预览联系表等合同要求的成员。

包目录原子保留与提交，成员逐一复验哈希、尺寸、路径和目录树。completed 重试复用既有包。旧 ZIP helper 保留兼容，新交付链输出完整目录。

删除只针对用户明确指定的任务，并通过 DSH 原生问题确认。后端独占删除租约、验证签名、推进 tombstone 和高水位，仅删除所有权可证的受控任务文件。外部原图、无法验证的目录和其他任务保留。不能用删除真实任务清理开发进度。

## 10. 图像运行时与宿主

Sharp/libvips 在独立图像子进程运行，Host 通过 JSON RPC 调用。子进程使用宿主可执行文件及 Electron 的 Node 模式，按精确依赖版本加载私有 runtime。缺少所需 module.registerHooks 时返回 startup_failed。目标 Electron 冷启动和离线复用仍需运行态确认。

子进程惰性启动、引用计数、空闲回收。pending 按进程代际管理，退出不能拒绝新进程请求。取消、超时或崩溃不自动重放结果未知的写操作。安装和 dispose 观察取消，关闭后不得再 spawn。

Host 注册全局 `product-page-designer` skill provider。支持原生 skill 的模式按需加载，其他模式使用系统提示。Preset 保留标准工具与配置并增加商品设计职责。

配置使用 SettingsConfig、settingsRevision 与 settingsInitialized。设置由 configEditor 原子写回，凭据走 owner-scoped credential record，不向工具或日志返回秘密。普通模型参数不能覆盖状态目录、输出根、来源根或密钥。

GUI service 与工具共享 TaskStore 和学习校验。现有 client、右侧栏与 GUI API 保持冻结，本轮只调整后端业务接口与说明。Host service 的内部 execute 不等同于 DSH 工具 admission 和权限调度。

## 11. 学习与后续设计

任务事件通过可恢复 outbox 幂等投影到本地 SQLite。方向选择区分自动评分的弱信号与显式用户选择的强信号，仅后者进入用户偏好。completed 需要可验证的 applied 回执，冷恢复重新检查事件 payloadHash、evidenceHash 与 receiptHash。历史迁移不伪造学习事件。

`recipe_observations` 是已实现的只写观测层，记录终态与执行来源，没有配方读取 API，写入失败告警。可读配方库延后保留，设计要点如下。

- scope 由 categoryId、moduleId、styleId、providerId、workflowId 组成。
- kind 区分 direction、prompt、copy、layout、params。
- payload 只存构图、光照、提示词片段、文案表达和执行参数，商品事实独立保存。
- evidence 绑定 taskId、assetIds、scores 与 passed review，stats 保存 uses、passed、failed、lastUsedAt，并版本化。
- 未来按 scope 检索 top-K 供 AI 参考，生成结果回流评分与失败原因，连续失败降权或停用，保留探索比例。
- 复现记录配方版本、seed 和 prompt hash，保持类目隔离。冷启动只需少量高质量种子，不预置大量固定卡片。

本轮不扩展配方库、自适应节点图生成、额外模型族、cloud-only、互补型 mixed、前端或 ZCode 适配。

## 12. 验证与未验收事项

Core 使用现有 tsx 测试入口。

```bash
cd dsh-xxj-design
npm run typecheck
npm run build
npm test
npm run test:targeted -- tests/agent-understanding.test.ts tests/package-contract.test.ts

cd ../dsh-xxj-design-host
npm test

cd ../dsh-xxj-design-preset
npm test
```

运行结果以本次实际命令、退出码、通过数、失败数和跳过原因记录。历史测试计数与旧文件快照不作为当前基线。

必须分别验证代码契约、真实 DSH 新 Session 工具与技能发现、真实模型、真实 ComfyUI 请求、人工视觉质量和平台发布合规。Mock Provider、静态夹具与测试通过均不能替代真实图片或人工验收。

2026-12-18 已通过 DSH 官方插件管理器停用并重新启用 Host，组件恢复运行。标准模式新会话返回当前十个业务工具及顶层参数，未暴露 expectedRevision 或 confirmationRevision。执行轨迹确认一次原生 `skill` 调用成功加载当前 `product-page-designer`。该会话仅验证接口发现，没有调用商品业务工具或执行生图。

仍需单独验收或后续排序的事项包括以下内容。

- DSH 其余模式、增强 preset，以及真实业务失败与恢复流程的运行态验证。
- 当前 Qwen 路线在真实商品多视角、限制遵循、细节保真、主图与详情组合上的实际效果及人工验收。
- 目标 Electron 的私有图像子进程冷启动、离线复用及缺少 module.registerHooks 时的真实表现。
- 真实云预算与生成验收，当前 mock 费用账本只证明控制逻辑。
- 历史真实运行曾因边缘污染、视觉残卡、裁切与两轮打磨未接受而失败，未获得 publish-ready 或交付包。不得把会话手工替代图当作插件交付通过。
- 长图留白、字号和章节层次，以及 spec-table-two-column 的真实商品验证。
- D2-OUT 的 OCR、主色偏移、禁用元素与未确认 Logo 检测仍未实现。未来检测只告警或阻断，不自动修补。负向权重需目标 Provider 支持后再评估。
- 独立需求补全 adapter、任务级 StyleProfile、完整 PromptContract 直出及提交时再次复核 AI 候选属于后续设计，不能宣称已完成。
- 自适应工作流的决策器、白名单参数、版本审批和任务绑定尚未形成完整能力。现有工作流哈希与节点预检不代表自由生成节点图已实现。
- 状态、文件与学习使用多阶段恢复协议，公开低层预检 API 与 Agent 入口的信任边界有差异。底层文件检查存在 check/use 时间窗口，后续加固不能被描述为本轮已经完成。

本轮不修改 `D:/dsh工作区` 或真实任务，不直接编辑活动 profile，不安装或启动 ComfyUI、节点或模型，不读取凭据和既有活动会话正文，不上传图片、不抓取淘宝、不发布商品，不提交或推送。运行态检查使用官方插件管理器和新建的只读验收会话。
