# 交接文档：从这里继续

更新：2026-12-17

## 0. 当前指令与状态（优先于下方历史快照）

- 当前产品目标以 `IMPLEMENTATION_PLAN.md` §2.1 为准：从一张或多张普通商品照出发，经多模态理解、主图/详情规划、AI 提示词、ComfyUI 或获授权 Provider 生成、排版审核，交付一套可直接用于商品页的资产；不是只生成单张图。
- 用户已在外部 DeepSeek App + ComfyUI + Qwen-Image-2.1 验证过原图直出效果，并表示 ComfyUI 中存在更精细的可选抠图工具。该成功工作流尚未集成进仓库；插件目前没有 Qwen 专用工作流契约，不能据此宣称已支持。
- 默认先验证用户已调通的人工工作流接入，原图直出优先、ComfyUI 现成抠图按需执行；不以 `workflowMode=adaptive` 为前置，也不让 AI 自由构图节点图作为首个切片。适配与正式电商套图纵向样板是后续执行重点。
- 2026-12-17 用户报告：插件加载无报错、同图同要求任务隔离与常规删除成功、本地生成通过；完整主图+详情交付和 Host 中断后的 staging 收据恢复未做 Desktop 验收。
- 最近一次全量离线验证（2026-12-17，本分支）：核心 749 项中 748 pass、0 fail、1 skip，耗时 516,897 ms（约 8 分 37 秒）；与此前同一核心全量约 46 分 39 秒相比，约减少 81.5%。该 skip 是构建后私有 Sharp 子进程运行用例；因此仍不能声称满足 WORK_PLAN 的 0 skip 基线。Host 325/325、preset 4/4；核心 typecheck/build、Host 语法检查与 `git diff --check` 通过。staging 恢复专项离线测试覆盖有效/损坏/错任务/身份替换等场景。
- 测试开发提速分支 `perf/test-feedback-mvp-scope`：核心测试 preload 在每个 test worker 结束时调用 `disposeImageRuntime()`；`npm test` 仍是完整串行测试，定向测试用法为 `npm run test:targeted -- tests/<name>.test.ts`。该 preload 定向测试已通过；全量 runner 已验证，避免逐文件累积 60 秒 idle 尾巴。
- 以下章节保留历史开发记录和决策，不得覆盖其历史证据；若与本节或 `IMPLEMENTATION_PLAN.md` §2.1 的当前目标冲突，以当前指令为准。

## 1. 先读这段

项目已迁移到 `D:/xxj-design`。**不要修改 `D:/dsh工作区`**，Git 按 D8 决策提交检查点，不要开始前端，不要自动启动/安装 ComfyUI 或模型节点。

当前阶段：**后端开发**。阶段 0～2 已完成并经真实桌面验收；最小完整 Demo 已跑通；批次 1～5 的代码与契约已落地；D7、D1 第 1 批、D2、D4、D4.5、D5 与 D3 已接线。下一步是 **D6 配方库（延后）与阶段 8 全链验收准备**；真实桌面验收按用户要求等项目整体完成后统一执行。

用户明确要求：**先跑通整条产线，再做专项 debug**；每个切片只做定向测试 + 类型/构建 + 一条真实冒烟，全量回归留到阶段 8。

## 2. 项目结构

- `dsh-xxj-design/`：核心引擎（状态机、Provider、交付、打包、测试）
- `dsh-xxj-design-host/`：DSH Cordis 宿主（工具注册、GUI API、设置、技能）
- `dsh-xxj-design-preset/`：标准模式增强版 preset
- `IMPLEMENTATION_PLAN.md`：唯一执行计划（§8 决策落地、§9 下一步）
- `WORK_PLAN.md`：阶段级路线与质量门槛（与 §8 对齐）
- `dsh-xxj-design/docs/TECHNICAL_MANUAL.md`：技术契约
- `docs/archive/2026-12-10-superseded/`：已归档的旧交接与旧说明，不再作为开发入口

## 3. 当前真实能力状态

### 已实现并验证

- 商品图接入、分组、理解、阻断问答、答案回写、两阶段重分析
- SKU 候选、确认、规格矩阵、源图映射、占位值门禁
- 三方向真实样张（本机 ComfyUI）+ 五维确定性评分 + 自动选优
- 交付计划、生产、审稿、发布就绪、`complete-v1` 完整目录交付
- 白底图 Sharp 本地合成
- 会话模型自适应提示词（已接入生产链）
- 详情页长图合成（打包后自动产出）
- 平台规范、详情模块注册表、风格库、版式库、资产矩阵（契约层）
- 学习闭环、签名状态机、图像子进程隔离、发布回执与回滚

### 已实现并接线（2026-12-10，D7）

- **资产矩阵**：`plan_agent_delivery` 可传 `assetMatrix` + `platform`，由矩阵生成槽位（模块/版式/源图/理由）；不传时回退 `rolePlan`
- **用户指定风格 `preferredStyleId`**：已进 `userRequirementsSchema` 与 Host 工具 Schema，用户选择优先于方向派生风格，未知 ID 失败关闭
- **方向与风格进入提示词**：交付条目写入 `directionId` 与真实 `styleDirectionId`；生产链解析完整方向并传给 `buildPrompt`（当前 prompt-v6）
- **scene 分支 AI 正向提示词**：ComfyProvider 不再用 brief 重建正向词，AI `positivePrompt` 直达工作流，本地仅追加背景安全约束
- **只写不读观测层（第 1.5 步）**：`recipe_observations` 表 + `recordRecipeObservation`；终态后写入，无读取 API，写失败不阻断交付

### 已实现并接线（2026-12-10，D1 第 1 批）

- **AI 方向候选**：三候选经风格/事实/禁用/视觉差异校验后进入采样；非法或缺省回退六卡池，结果带 `directionSource` 与原因。提交状态时由采样证据哈希绑定（2026-12-12 修复，见下方「方向候选状态」）
- **AI 文案**：4 标题 + 卖点经事实键、grounding、字数与禁用校验后写入交付；`SalesStrategy.copySource` 持久化来源与回退原因
- **AI 模块大纲**：other 槽位的模块与顺序由 AI 决定，固定槽位与事实就绪度本地校验；交付按 outline 落槽并返回 `moduleSources`
- **Host 适配器**：`direction-planning.js` / `copy-planning.js` / `module-planning.js` 均绑定当前会话模型，带 64 KiB 上限与 finish-stop 校验

### 已实现并接线（2026-12-11，D2 事实锁分层）

- **四层锁**：`src/prompt/locks.ts` 定义 L1 商品 / L2 事实 / L3 场景 / L4 风格；审计写入 `PromptAuditRecord.lockLayers`
- **硬锁移出正向**：Comfy 组装不再把 `subjectLocks` 拼进 positive，改为 negative 否定句与 `preserve-product-pixels` controlHint
- **敏感词分级**：颜色仅断言拦截、描述性放行；材质/工艺/功效/认证/医疗/绝对化仍拦截；否定、负向与软视觉语境放行；繁简与 NFKC 归一
- **字段级回退**：AI patch 逐字段校验，只回退被拒字段并记录 `rejectedFields`；全部描述字段被拒才整份回退；prompt 版本升至 `prompt-v6`
- **场景/负向组装**：scene positive = 本地 scene/lighting/composition + AI supplement；negative = 本地硬约束 + AI 负向片段
- **事实来源分级**：仅 `user` / `image` 高置信可断言；`reference`、中置信、`inferred`、低置信不可进入生产提示词与文案

### 已实现并接线（2026-12-11，D4 看图打磨环）

- **证据契约**：`src/agent/polish.ts` 的 `polishRounds` / `polishFindings` / `polishAccepted` 随生产输出、run evidence 与 task state 传播；未接受时 passed review 直接被核心拒绝
- **视觉审图**：`polish-review.js` 用当前会话视觉模型逐张审图，每张最多 3 个最伤问题，严格 JSON、事实锁请求与图片哈希校验
- **定点重生**：`polish-loop.js` 纯函数循环，只对问题资产带 `revisionInstructions` 重生，最多 2 轮，合并资产与路由；审图失败不伪造证据
- **审稿门禁**：打磨两轮仍有问题 → Host reviewer 返回 `needs-human`；视觉审图只是叠加证据，不替代确定性审稿

### 已实现并接线（2026-12-11，D5 外观账本）

- **指纹契约**：`src/strategy/appearanceLedger.ts` 五维指纹（主色板/背景/构图/光照/纹理）+ 严格条目 schema
- **撞车判定**：构图或光照重复 + 相似度 ≥0.82；只换颜色不算修复
- **计算**：图像子进程 `computeAppearanceFingerprint`，Hash 校验，Host 零 Sharp
- **存储**：`appearance-ledger.jsonl` 追加写，损坏行失败关闭，按 `(taskId, assetId)` 去重
- **接线**：规划期提示 + 交付后写入；账本失败只告警

### 已实现并接线（2026-12-11，D3 模型档案）

- **族解析**：`src/providers/modelProfiles.ts` 按 checkpoint 名解析 SDXL / SD1.5 / generic
- **按族编译**：只补齐必需负向词并去重，不改写正面文本
- **提交前预检**：`comfyObjectInfo.ts` 校验节点类与 checkpoint；Host 生产与采样均开启
- **缓存**：`/object_info` 按 Provider 实例缓存，失败可重试

### 已修复（2026-12-12，方向候选状态三个缺陷）

- **`sampleState` 回写**：`direction-samples-reviewed` 提交时把每个候选的样张记录改写为 `generated`（`sampleSetId` + `imageHash`，取自已验证评审，不写文件路径）；此前三张真实样张提交后候选仍写 `not-generated`
- **证据哈希**：`candidatesHash` 改为对候选规划内容取哈希（`sampleCandidatesHash`，不含 `sampleState`）；校验同时接受旧状态的“采样前候选精确哈希”
- **门禁**：`generated` 记录必须与该候选的评审一致；规划哈希证据下不得残留 `not-generated`；`generated` 形态只能由状态机从评审构造
- **AI 候选提交**：状态门禁此前要求候选与六卡池逐字节相等，AI 规划的候选在 3 次真实生成后提交必然失败（桌面会话只要会话模型可用就会触发）
- **历史任务恢复**：同一条逐字节相等规则还让 D1 第 1 批之前签名的任务全部无法解析——该批次给卡池候选加了 `source`，旧候选没有这个字段。工作区 11 份真实签名状态（含 D7 冒烟 `demo-2026-12-10-d7c` 的完成态）此前 0 份能通过 schema
- **统一规则**：候选与当前卡池一致，**或**与该商品已验证采样证据的 `candidatesHash` 一致（不限来源）。证据另行绑定分析、类目与源图，所以不放宽约束；改写采样后的规划文本仍被拒绝
- **验证**：11 份真实状态只读复核，11/11 通过 schema 解析并复验样张文件（未做签名校验，那需要存储密钥）；核心方向/状态关键回归 184/184、Host 237/237
- **提交**：`c14ffb6`（sampleState）、`32dab38`（AI 候选提交）、`5efd9c4`（历史任务恢复）；真实桌面未跑

### 已修复（2026-12-12，SKU 属性策略收紧后的任务可读性）

- **在途任务被后来收紧的规则判死**：签名状态每次解析都重跑 SKU 属性内容策略（`required-attribute-missing` / `placeholder-attribute-value` / `invalid-attribute-value`），规则收紧后旧任务无法恢复。桌面数据目录 9 份真实任务状态 8 份可读，唯一不可读的是 `agent_task_b272cc568274ee24269ab9a5`
- **修复**：内容策略只在确认时和交付时判定，不再在解析签名状态时重判；交付被阻断时错误信息带上冲突消息。9/9 可读；`tests/agent-sku-state.test.ts` 10/10
- **提交**：`3089f57`

### 审计与交接（2026-12-12 02:20，接手者先读这一节）

用户要求：审计插件，报告距离正式交付还缺什么，找出并修复全部 bug，全部修复后在 DSH 里真实测试并汇报。审计由五个只读子代理加主代理探针完成。**下面“工作树”一栏的改动尚未提交**（HEAD 仍为 `3089f57`），先验证再提交，不要回退。

**工作树中已改（含本文档共 12 个文件，另有 4 个新测试文件）**

- **交付计划循环依赖（会挡住真实全链，已用探针复现）**：`plan_agent_delivery` 一次性签署且不可修改，但 `selectedTitleCandidateId` 必须引用计划内部才生成的候选 ID（`title_<sha256 前 20 位>`），会话模型事先不可能知道。不传的结果是 `title.selected=needs-human`，发布就绪最多 `draft`，打包被拒，任务永久卡死。此前所有“跑通”的脚本和端到端测试都是直接调用核心函数算出 ID（`tests/agent-e2e.test.ts` 先建一份草稿计划取 ID）。修复：
  - 核心 `plan_agent_delivery` 新增 `preview:true`：只构建不签署，返回每个商品的 `titleCandidates`、`sellingPointCandidates`、`attributes`（类目全部重要属性，找不到的标 `missing`）、`requiredLogisticsFields`、`unresolvedChecks`
  - 仍有需要人工决定的检查项（标题、属性、物流；不含 `asset.role.*`）时拒绝签署并列出缺项；`acceptUnresolvedChecks:true` 才签署，这种计划到不了 publish-ready
  - Host `beforeExecute` 把预览时生成的文案与模块计划按任务钉住（指纹取分析、类目版本、需求、选中方向），问答改变 revision 后签署仍用同一批候选；签署后清除
  - Host Schema 补全 `attributeDecisions[]`、`logistics` 的结构和字段说明；SKILL 第 7 步改为两步签署
  - 回归：`tests/agent-delivery-preview.test.ts`（3 项）、`dsh-xxj-design-host/tests/host-delivery-preview.test.mjs`（1 项，断言签署时不再调用会话模型）
- **未知风格 ID 到交付规划才报错**：需求在分析完成后不可修改，写错 `preferredStyleId` 会让任务卡在交付规划。现在 `requirements-updated` 直接拒绝并列出可用 ID
- **SKU 冲突只报代码**：`SKU plan has conflicts: required-attribute-missing, required-attribute-missing` 改为带消息和字段名
- **候选 ID 不匹配时不列可用值**：标题、卖点候选的校验信息现在附上候选 ID 列表
- **`ask_agent_user_once` 返回值与提交入参形状不一致**：返回的 `userAnswers` 是数组，`submit_agent_user_answers` 要的是 `{问题 id: 文本}`，文案却写“原样传入”。现在同时返回 `answersToSubmit`（提交守卫期望的精确映射），文案同步
- **模型可见文案漂移**：工具描述、`docs/DETAIL.md`、能力参考文档写“五维”，实际是六维（真实感计入总分与 issues，暂不作硬门槛）；能力参考文档仍称 AI 方向未接入；SKILL 补了 SKU 确认步骤和按阶段排列的工具名
- **AI 模块大纲把白底槽位变成生成图（2026-12-12 02:35，已复现并修）**：`planAssetMatrix` 走 AI 大纲分支时用 `module.assetRole`，白底槽位用的 hero 模块角色是 `main-square` → 平台白底合规图被静默替换成 ComfyUI 生成图。现改为非 `other` 类别一律用 `CATEGORY_ROLE`，`other` 才用模块角色；`tests/module-planning.test.ts`、`tests/delivery-wiring.test.ts` 的预期已改为 `white-background`（原断言写的就是缺陷行为）
- **用户自拟答案无法提交（2026-12-12 02:40，已复现并修）**：带 `choices` 的问题，用户在桌面端直接输入自己的答案（而不是点选项）时，核心 `answers-submitted` 会以 `Answer is not an allowed choice` 永久拒绝。现在 Host 在该问题答案不属于选项时把 `choices` 整个删掉再提交（宿主仍逐字校验答案来自真实用户）。注意：不能写成 `choices: undefined`，Zod 会保留该键、签名与 JSON 落盘不一致 → `Agent task state signature is invalid`
- **审计报告称“AI 方向启动生产必崩”，未能复现（2026-12-12 02:30）**：用真实 ComfyUI 采样一份纯 AI 方向计划（来源 `ai,ai,ai`），预览→签署→`start_agent_production` 全部成功，冷加载 phase=production。该 P0 至少在不传 `assetMatrix` 的路径不成立；如后续拿到带 file:line 的复现步骤再查
- **真实桌面全链首跑（2026-12-12 21:33–21:58，任务 `agent_task_aa192a77c4a878ef8501f1bd`，用户操作 DSH）**：会话模型驱动，走过 intake→分析→提问→SKU→方向采样（选中，六维 465.48）→预览→两轮提问→**签署交付计划**→本机生产 6 张（2 分钟）→审稿 passed→发布就绪 **draft**→卡在打包。**签署这一步首次在真实会话里成功**（标题、材质、颜色、物流均来自用户答案）。两个阻断项均属实：`important-attribute-missing：适用人群`（签署清单只查 required 属性，预检却查全部重要属性，且计划不可改）、`required-asset-missing：main-square`（资产矩阵四类槽位从不产出 main-square）。该任务计划已签署，无法挽救
- **修复（`8477a5c`）**：交付清单覆盖全部未废弃重要属性，签署前就问；矩阵计划补齐类目必需角色（补槽位并注明“平台必需素材角色”）；预览暴露 `allowedValues`；realism 低分只报一次。回归：核心关键 253/253、Host 239/239
- **真实桌面复跑仍需一次**：DSH 于 20:00 启动、`dist` 在 22:23 重建，ESM 已缓存旧模块，**必须先重启 DSH** 再跑，否则加载的还是没有上面修复的代码

**证据与报告位置**

- 核心全量（修复前代码，运行中有文件被编辑）：658/658，0 失败，0 跳用，44 分钟
- “模型视角”探针：`node %TEMP%/xxj-audit/model-eye.mjs <Host 目录> <运行根目录> <源图>`，按会话模型能提供的信息驱动 Host 工具（真实 ComfyUI 采样约 4.6 分钟），复现了循环依赖和 SKU 报错；`model-eye-sku.mjs` 只跑到 SKU 确认
- 历史证据：12 月 8 日两个停在“方向已选”的任务是脚本驱动，停因是旧评分器 v2 全部阻断。**真实会话模型驱动的链路此前最远只到 `sku-confirmation`**（`.e2e/native-regression/desktop-acceptance-20261208.jsonl`），之后两份“完整跑通”记录都是脚本驱动，没有 `ctx.llm`。DSH 真实测试是第一次全链
- 已完成的四份审计全文：`%TEMP%/xxj-audit/reports/` 下 `completeness-and-instructions.txt`、`test-coverage-gaps.txt`、`providers-prompt-image-runtime.txt`、`core-state-machine-and-delivery.txt`（结论：未发现新 bug；仅学习 outbox 有一条不可达死分支 D-01 P2；completed 态豁免重算是有意设计。注意：该审计认为“模型可通过 selectedTitleCandidateId 满足 title.selected”，忽略了候选 ID 只有在构建计划时才生成这一时序，主代理探针已证伪，以探针为准）
- 另外两个审计（Host 接线、核心状态机与交付）在交接时仍未返回，原件在 `C:/Users/lenovo/.zcode/cli/agents/sess_77ccad56-d9b2-48d5-a0bb-7d503fda7575/` 下 `agent_a3e6eb0b-1dfd-41a3-a8e2-bf8d3561ea77`、`agent_882a699b-ee62-41d7-a2e3-e97b239e429b` 的 `output.txt`（完成后才出现）；一直没有就按同样范围重做

**Provider/提示词/图像运行时审计的要点（全文见 reports 目录，均未亲自复现，接手者逐条验证后再修）**

- F-1 P0：私有 Sharp 运行时的复用校验比对 lockfile 逐字节哈希，npm 重新生成 lockfile 后每次冷启动都强制重装，离网机器上插件完全不可用。修复方向：语义哈希或校验通过时降级为复用+警告
- F-2 P0：生产 spawn 的图像子进程不带 `--import`，`child.js` 的静态导入在钩子注册前解析 `sharp`，dist 形态下启动即失败（所有测试都以 tsx `--import` 形态运行，恰好遮蔽）。修复方向：operations 改为钩子注册后动态导入，或子进程入口部署进私有运行时
- F-3/F-4 P1：`/object_info` 全量解析、预检失败即 fatal 无降级、缓存不感知 baseUrl；捆绑工作流写死 `ckpt_name`，用户装的模型文件名不同就直接被拒
- F-5 P1：首次安装锁与启动超时预算错配（安装 180s，启动 30s）
- F-6 P1：realism 的 texture/noise 子项在 64×64 缩略图上对真实 1024 级样张恒为 0，D4.5 维度对真实图像语义失效
- F-7~F-13 P2/P3：场景 realism 配置未接线、craft 英文词误拒合法 AI 文案、负面串前导空格、中文负面重拼变 tag、D5 palette 不去重导致碰撞判定抖动、首次生成轮询 120s 偏紧、`stripUserCopy` 边界
- 该审计还确认了一批正确项（`/history` 轮询、评分确定性、sceneCanvas 分割、包校验链），接手前先读报告的“检查过且正确的点”避免重复排查

**审计结论：距离正式交付还缺什么**

- 已决定延后：D6 配方库、受控自适应工作流、cloud-only、互补型 mixed、本地预处理流水线、前端、ZCode 适配、Flux/Qwen/Seedream 模型档案、`realism ≥ 70` 硬门禁
- 范围内未完成：D2 输出侧检测（图内 OCR、主色、禁用元素）、负向分档权重、真实感阈值校准、长图排版质量、`spec-table-two-column` 真实验证、D1–D5 的真实桌面实跑、全量基线重冻
- 审计报告提出、尚未亲自复核：native-session 模式下工具实际是 16 个（含 `get_agent_source_images`），多处文档写 15；`realism < 70` 的样张会报两条重复 issue
- 测试覆盖缺口，按价值排：`evaluate_agent_publish_readiness` 的工具边界在核心侧零测试，夹具手工构造 readiness 并把 `title.selected` 直接置为 passed（正是它掩盖了上面的循环依赖）；Host 测试全部没有 `ctx.llm`，AI 注入链路只测了回退；详情长图 transform 只在 `demo-real-run.mjs` 里断言；打磨未接受 → 拒绝 passed → 打包阻断没有跨文件测试
- 审计里的误报：`preferredStyleId` 未知值不会静默回退，`resolveStyle` 会抛错，问题只是抛得太晚（已在上面修掉）

**需要用户决策，未擅自改动**

1. **三个方向样张全部未过阈值是死路**：重采被拒（`Agent task already has committed direction samples`），`direction-overridden` 没有工具暴露且不接受未过阈值的样张，任务停在选择阶段且非终态。建议允许有限次换种子重采，仍阻断则任务以明确代码失败
2. **交付时的人工确认没有绑定真实用户答案**：`attributeDecisions`、`logistics`、`userFacts` 和标题选择都由模型直接写入，核心不校验是否出自 `ask_agent_user_once`，与 12 月 8 日修过的“模型伪造答案”同类
3. **已确认的 SKU 计划离开 `sku-confirmation` 后无法更正**：`agent_task_b272cc568274ee24269ab9a5` 现在可读，但会在交付时被阻断
4. **`ask_agent_user_once` 用户自拟问题的数量没有上限**，SKILL 写的是“最多 2～3 个”

**接手后的步骤**

1. 在最终代码上跑核心关键回归、Host 全量、`npm run typecheck`、`npm run build`。交接时前两组已在后台重跑，结果在 `%TEMP%/xxj-audit/core-key.txt` 和 `host-full.txt`，末行有 `exit=`
2. 收齐另外三个审计报告，逐条用探针复现后再修，区分真 bug、误报、设计如此
3. 提交，并同步本文档与技术手册
4. 向用户提交审计报告：未实现功能、已确认 bug、需决策项
5. DSH 真实测试。要点：先 `npm run build`；DSH 在 00:45 启动，早于新构建，ESM 模块已缓存，必须在 DSH 插件管理器里重载插件；确认 ComfyUI 在线（`http://127.0.0.1:8188`）；源图用 `dsh-xxj-design-host/.e2e/demo-2026-12-10-d7c/source.jpg`。DSH 会话日志是整段压缩、结束后才落盘，无法实时读，进度看 `C:/Users/lenovo/.dsh/data/dsh-xxj-design-host/state/agent_task_*.json` 的 phase、revision、transitions 和会话的“轨迹”页。新会话默认工作区是 `D:\dsh工作区`（不得修改），发送前把工作区切到别处

### 仍未接线

- **需求补全/风格派生**：继续由 DSH 会话模型经 `update_agent_requirements` 与方向候选承担，未新建任务级 StyleProfile 注册表
- **完整 PromptContract 直出**：当前为 AI 描述字段 patch + 本地硬锁，硬约束不外推
- **D1/D2/D3/D4/D4.5/D5 真实桌面实跑**：离线测试已验证（含 AI 方向候选经工具提交状态）；按用户要求，真实 DSH Desktop + 真实模型验证等项目整体完成后统一执行

### 尚未实现

- 正式本地预处理流水线（阶段 4）
- cloud-only（阶段 5）、互补型 mixed（阶段 6）
- 受控自适应 ComfyUI 工作流（阶段 7）
- 前端（阶段 9）、ZCode 适配（阶段 10）

## 4. 五个关键事实（避免误判）

### 4.1 生成不依赖风格数据库

风格是代码内常量注册表 `src/strategy/styles.ts`（3 内置 + 2 扩展），不是数据库；没有按风格检索的历史样张库。D7 之后：

- 交付计划把真实风格 ID 写入每个资产的 `styleDirectionId`；
- 生产链按 `getStyle` 解析风格描述并传给 `buildPrompt`；
- 用户显式 `preferredStyleId` 优先于方向派生风格；
- 风格只影响提示词表达，不参与任何像素拼接或模板套用。

### 4.2 方向样张一定来自本机 ComfyUI

`src/agent/directionSamples.ts` 强制：

```ts
provider.id === 'comfyui'
provider.capabilities.localOnly === true
provider.capabilities.maxBatch === 1
```

不使用 Seedream 或云端。生产默认本机 ComfyUI，只有 mixed 模式才可能走云端。

### 4.3 提示词是“AI 直出描述字段 + 本地硬锁 + 字段级回退”

**当前实现（D2 后，prompt-v6）**：

- `buildLocalPrompt` 提供本地契约骨架与 fallback；AI patch 负责 positive/negative/briefs/controlHints 等全部描述字段
- AI 可用时由 `createSessionPromptAdapter`（`dsh-xxj-design-host/prompt-adapter.js`）产出 patch；请求中包含选中方向、风格、用户指定风格与已确认事实
- 字段级校验：`validatePromptField` 逐字段检查，只回退被拒字段并记录 `rejectedFields`；全部描述字段被拒才整体回退
- L1 商品 / L2 事实硬锁只出现在 negative 与 `controlHints`；L3 场景 / L4 风格软约束作为 AI 输入，不做事后过滤
- scene positive = 本地 scene/lighting/composition + AI supplement；negative = 本地硬约束 + AI 负向片段
- 审计记录 `lockLayers` 与 `rejectedFields`；改方向或改风格会改变提示词哈希（prompt-v6）
- 事实来源分级：仅 `user` / `image` 高置信可断言；`reference`、中置信、`inferred`、低置信不可进入生产提示词

**仍未完全达到的目标**：AI 尚未单次产出完整 `PromptContract`；本地仍保留硬约束与契约骨架。硬约束不外推，这是有意的本地门禁，不是遗漏。

### 4.4 方向默认由 AI 产出，卡池是兜底

`planDirectionCandidates`（`src/agent/directionPlanning.ts`）接收当前会话模型给出的 3 个候选，校验风格注册表、禁用宣称、未确认事实与视觉差异；通过则标记 `source: 'ai'`，缺省或非法输出回退 `buildDirectionCandidates` 的六卡池并带 `fallbackReason`。Host `direction-planning.js` 在 `sample_agent_directions` 执行前注入 `directionPlan`。

候选进入签名状态有两条路：与 `buildDirectionCandidates` 的卡池结果一致（忽略学习提示与样张记录），或与该商品已验证采样证据的 `candidatesHash` 一致（不限来源）。此前只认卡池，所以 AI 候选提交必败，D1 第 1 批之前签名的任务也无法再解析；2026-12-12 修复。AI 候选的禁用宣称、未确认事实与风格适用性在规划时由 `planDirectionCandidates` 校验。

AI 现在参与：商品理解候选、需求提取、答案、方向候选、文案、模块大纲与提示词描述字段。

### 4.5 资产是真生成，不是数据库拼图；AI 自主性已进入策划层

- 图像内容来自 ComfyUI 扩散生成 + 商品层本地回贴
- 方向、标题/卖点、other 槽位模块与顺序默认由 AI 产出，规则模板兜底
- 平台合规、事实锁、固定槽位、发布门禁仍由本地确定性规则执行

## 5. 本轮新增文件

| 文件 | 作用 |
| --- | --- |
| `src/strategy/platformProfile.ts` | 平台×地区×语言×比例×分辨率规范 |
| `src/strategy/detailModules.ts` | 6 类已实现 + 10 类已登记未实现的模块注册表 |
| `src/strategy/styles.ts` | StyleProfile 注册表与确定性换一批 |
| `src/strategy/layouts.ts` | 6 套版式模板，坐标按画布比例 |
| `src/strategy/assetMatrix.ts` | 四类槽位规划 + 源图证据 + 平台上限；可接受已验 AI outline |
| `src/agent/directionPlanning.ts` | AI 三方向候选校验、转换与确定性回退 |
| `src/strategy/modulePlanning.ts` | AI other 槽位模块/顺序校验与确定性回退 |
| `src/image-runtime/operations/detailPageComposer.ts` | Sharp 长图合成（子进程） |
| `src/render/detailPage.ts` | 长图合成包装 |
| `src/agent/detailPageComposer.ts` | 长图编排、资产哈希校验、证据 |
| `dsh-xxj-design-host/prompt-adapter.js` | 会话模型提示词适配器 |
| `dsh-xxj-design-host/direction-planning.js` | 会话模型方向候选适配器 |
| `dsh-xxj-design-host/copy-planning.js` | 会话模型文案规划适配器 |
| `dsh-xxj-design-host/module-planning.js` | 会话模型模块大纲适配器 |
| `tests/delivery-wiring.test.ts` | 交付方向/风格分离、用户风格优先、资产矩阵、AI 文案与模块 outline 7 项 |
| `tests/direction-planning.test.ts` | AI 方向规划与回退 6 项 |
| `tests/copy-planning.test.ts` | AI 文案规划与回退 5 项 |
| `tests/module-planning.test.ts` | AI 模块大纲与矩阵落槽 5 项 |
| `tests/detail-contracts.test.ts` | 平台/模块/风格/版式/矩阵 8 项 |
| `tests/detail-page-composer.test.ts` | 长图合成 2 项 |
| `tests/prompt-adapter.test.mjs` | 适配器 6 项 |
| `.e2e/PIPELINE_FULL_RUN_20261209.md` | 完整产线与待 debug 清单 |
| `.e2e/DESIGNKIT_BENCHMARK_20261209.md` | 外部产品对标与借鉴边界 |

## 6. 当前基线

- 核心全量：D2 全量 **622/623**（唯一失败为 D2 新增 controlHint 后的旧断言，已修正）；此后未重跑全量（按用户要求只跑关键点）
- 方向候选状态修复后关键回归（2026-12-12）：**184/184**，10 个文件（direction-candidates、agent-direction-samples、agent-interaction、agent-state-migration、agent-sku-state、agent-analysis、agent-learning-integration、direction-planning、agent-package-parent-chain、agent-production-execution），其中新增 7 项
- Host 全量：**237/237**，0 fail（2026-12-12 对含三个方向候选修复的构建重跑；含 D4 polish-review 5、polish-loop 6）
- preset：**4/4**，0 fail
- 核心 typecheck / build：通过
- 评分器版本：**v4**（六维，含 `realism`）；v2/v3 历史证据仍可复验
- 真实全链（D7 前）：`.e2e/demo-2026-12-09-pipeline`，phase `completed`，含完整目录与长图
- D7 真实冒烟：**通过**。`.e2e/demo-2026-12-10-d7c`，`ok: true`，phase `completed`，review `passed`；`preferredStyleId=bright-commerce` 生效且方向/风格分离断言通过；终态写入 2 条 `recipe_observations`（hero / usage-scene，`source: fallback`，`reliability: verified`）。
- 历史 Demo 证据：`.e2e/DEMO_REAL_RUN_20261208.md`
- 评分器：`.e2e/DIRECTION_SCORER_V3_20261208.md`

## 6.5 已确认的产品决策（2026-12-10）

| 编号 | 决策 | 结论 |
| --- | --- | --- |
| D1 | AI 自主程度 | 采纳「AI 自主策划 + 本地确定性门禁」；**范围是全链**：需求补全、风格、模块大纲、方向、文案、提示词都由 AI 默认产出；两种模式：用户主导 / AI 自主 |
| D2 | 事实锁 | C 方案：四层锁 + 硬锁移出正向提示词 + 敏感词只拦断言性用法 + 低风险白名单 |
| D3 | 多模型 | 先只支持 SDXL；Flux / Qwen / Seedream 留到开发末期 |
| D4 | 看图打磨 | A 方案：会话视觉模型逐张审图，最多 2 轮定点重生 |
| D5 | 外观账本 | A 方案：图像指纹 + 跨任务防撞脸 |
| D6 | 配方库 | C 方案：延后到 AI 方向稳定后；**完整技术路径归档在 `IMPLEMENTATION_PLAN.md` §8.7，不得丢失** |
| D7 | 已实现未接线项 | 全部做：资产矩阵、`preferredStyleId`、生产链读取选中方向 |
| D8 | Git | 已提交检查点 |
| — | 执行顺序 | **先修断裂，再 AI 化** |

### 衍生工作的完整性（2026-12-10 复核）

配方库、事实锁、去 AI 味三块的细化项已全部归档，不得在后续实现中丢失：

| 板块 | 已归档的关键细化 |
| --- | --- |
| 配方库 | 数据结构、五步流程、六个生效前提、冷启动种子（2～3 条/类目）、**接入 `src/learning/` 不新建第二套学习系统**、与 AI-first 的关系（配方是给 AI 的知识，不是规则生成器数据源） |
| 事实锁 | 四层锁、软约束是输入引导而非事后拦截、敏感词七类分层、语义归一、**双向锁（输出侧 OCR / 颜色直方图 / 禁用元素检测）**、事实来源分级 |
| 去 AI 味 | 真实感第六维、AI 默认外观清单（版本化）、外观家族 ≠ 模板装饰、三方向防换皮、打磨环「每轮只改最伤三处」 |

### 分层原则（不得违反）

```text
L1 感知层  图片理解、风格参考解析              AI
L2 策划层  需求补全、模块大纲、方向、文案        AI
L3 执行层  提示词编译、参数与工作流决策          AI + 规则约束
L4 门禁层  事实锁、Schema、样张评分、审稿、打包   本地确定性
```

**AI 可以写，但不能新增事实。** 门禁不得交给 AI，否则会出现编造材质、漏安全区、样张不过也放行。

### 已调研的外部方法论（huashu-design v3.5.0）

它本身是 HTML 设计方法论插件，不是生图后端，但其「去 AI 味」体系可直接借鉴：

| 机制 | 要点 | 对应我们的能力 |
| --- | --- | --- |
| AI slop 是默认值 | 需按时代版本管理默认外观 | 需维护「AI 图像默认外观清单」 |
| 外观家族 ≠ 模板装饰 | 家族不删，装饰删 | 区分风格与装饰元素 |
| Design Context First | 凭空必 generic | 风格参考图优先于凭空提示词 |
| 三方向 compare | **换骨架不是换颜色** | D5 外观账本 + 方向防撞 |
| 外观账本 | 跨项目防撞脸 | D5 |
| 打磨环 | 逐屏看图，每轮只改最伤三处 | D4 |
| lint 三级 | 红灯必修 / 黄灯删装饰 / 提示仅在撞车时处理 | 审稿已有 error/warning/info 可复用 |

**关键教训**：huashu 记录过「为了躲 AI 味把三版收敛成浅冷规整，被评太无聊」。过度收敛是另一个陷阱，与事实锁过度保守同源。

## 7. 已知问题 / 待 debug

### 已修复（2026-12-10，D7）

1. ~~**scene 分支丢弃 AI 正向提示词**~~：ComfyProvider 现在以 `positivePrompt` 为准，只追加背景安全后缀；AI 负面词为英文时保留。回归见 `tests/comfy-provider.test.ts`「keeps the AI-authored positive prompt in scene mode」。
2. ~~**方向与生产的断裂**~~：交付条目写入语义 `directionId` 与真实 `styleDirectionId`，生产链解析候选并把完整方向传给 `buildPrompt`。
3. ~~**风格未生效**~~：`preferredStyleId` 已进需求 Schema、Host 工具 Schema 与交付计划；用户选择优先于方向派生风格。
4. ~~**资产矩阵未接线**~~：`plan_agent_delivery` 接受 `assetMatrix` + `platform`，由矩阵生成模块/版式/源图槽位；未传时回退 `rolePlan`。

### 已修复（2026-12-12，方向候选状态）

1. ~~**`sampleState` 字段陈旧**~~：历史任务里采样提交后仍写 `not-generated`。现在 `direction-samples-reviewed` 按已验证评审回写 `generated`；旧签名状态保持原样但可恢复、可流转。
2. ~~**AI 方向候选提交必败**~~：核对 `sampleState` 时发现。状态门禁要求候选与六卡池逐字节相等，AI 规划的候选在 3 次真实生成后被 `transitionAgentTask` 拒绝；此前没有任何测试把 AI 候选提交进状态，所以离线测试全绿而桌面主路径会失败。
3. ~~**D1 第 1 批之前签名的任务无法解析**~~：用真实 `.e2e` 状态复核修复 1 的兼容性时发现，根因同上——卡池候选多了 `source` 字段，旧状态 0/11 能解析。修复 2、3 共用一条规则：候选与卡池一致，或与采样证据哈希一致。

### 仍待 debug

1. **AI 提示词未在真实会话验证**：脚本 E2E 无 `ctx.llm`，走 fallback；需在 DSH Desktop 会话内验证 AI 分支与 fallback 标记。
2. **长图排版**：章节留白偏大、字号偏小、标题未按模块区分。
3. **规格表布局**：`spec-table-two-column` 尚无真实商品验证。
4. **scene 本地 fallback 的方向表达**：无 AI 时场景提示词仍由 `sceneVariant` 决定，方向只影响输入哈希；方向对场景画面的实际影响依赖 AI 英文提示词路径。

## 8. 下一步：按 2026-12-10 决策执行

用户已就 9 项作出决策，完整落地设计见 `IMPLEMENTATION_PLAN.md` §8。**顺序：先修断裂，再 AI 化。**

### 第 1 步｜修复断裂（D7，全部做）——已完成 2026-12-10

已落地并回归：`preferredStyleId`、方向 `styleId/styleVersion`、`AssetSpec.directionId/moduleId/layoutId`、交付写入方向与风格、生产读取并传入 `buildPrompt`、资产矩阵接入、两个 P0。核心 593/593、Host 212/212；真实 ComfyUI 冒烟已通过（`.e2e/demo-2026-12-10-d7c`）。下一步从第 2 步开始。

1. `userRequirementsSchema` 增加可选 `preferredStyleId`
2. `DirectionCandidate` 增加 `styleId` / `styleVersion`
3. `AssetSpec` 增加 `directionId`，与 `styleDirectionId` 语义分离
4. 交付计划写入选中方向与用户指定风格
5. Host 生产链读取方向与风格并传给 `buildPrompt`
6. 资产矩阵接入交付槽位
7. 同时修复上面 P0（scene 分支丢弃 AI 正向提示词）

**验收**：改风格或改方向后提示词哈希必须变化；资产能追溯到 `styleId` 与 `directionId`。

### 第 2 步｜AI 主导策划全链（D1）

两种模式：`user-directed`（有商品图 + 满足 3 项以上）/ `ai-autonomous`（只有商品图或描述模糊）。

按 AI-first 原则，六项全部「AI 直出、规则兜底」：

1. 需求补全：AI 从原话 + 商品理解推导，缺口走提问
2. 风格：AI 从风格描述派生 `StyleProfile`，内置 5 个只作种子
3. 模块大纲：AI 规划组合与顺序，`rolePlan` 仅 fallback
4. 方向：AI 产出 3 候选（风格归属 / 保真约束 / 理由），三方向必须真正不同
5. 文案：AI 产出标题 / 卖点 / 详情，事实锁约束
6. 提示词：改为 AI 直出完整 `PromptContract`

每个产物记录模型、seed、输入哈希；AI 不可用标记 `source: 'fallback'` 与原因。

### 第 2 步第 1 批｜方向 / 文案 / 模块大纲——已完成 2026-12-10

- `planDirectionCandidates`：AI 三候选 → 风格、事实、禁用宣称与视觉差异校验 → `source: 'ai'`；否则六卡池 fallback + 原因。
- 2026-12-12 补充：AI 候选提交状态的门禁已修。此前 `agentTaskStateSchema` 只接受六卡池候选，AI 候选在 3 次真实生成后提交必败；现在候选与该商品的采样证据哈希绑定时放行，不限来源（`32dab38`、`5efd9c4`）。
- `planSalesCopy`：AI 4 标题 + 1–8 卖点 → 标题意图/平台字数、factKeys、事实 grounding、禁用与未确认值校验；来源写入 `SalesStrategy.copySource` / `copyFallbackReason`。
- `planModuleOutline`：AI 选择 other 槽位模块与顺序 → 固定槽位、模块注册表与事实就绪度校验；交付按 outline 落槽，工具返回 `moduleSources`。
- Host 适配器：`direction-planning.js` / `copy-planning.js` / `module-planning.js`，均绑定当前会话模型，带 64 KiB 上限与 finish-stop 校验；无适配器或非法输出时显式回退。
- 边界：需求补全与风格选择继续由 DSH 会话模型经 `update_agent_requirements` 与方向候选承担，核心只做 schema 与事实门禁；提示词维持「AI 直出描述字段 + 本地硬锁」的 patch 机制。

**D1 剩余项的落地口径（2026-12-10 复核）**

- **需求补全**：DSH 会话模型通过 `update_agent_requirements` 直接产出完整结构化需求；核心负责 `userRequirementsSchema`、授权/隐私、答案证据与 revision 门禁。等价于「AI 直出 + 规则兜底」，不再另建需求 adapter。
- **风格**：AI 方向候选携带 `styleId` 与完整 `styleDirection`（palette/typography/composition/lighting/backgroundGuidance），风格表达已由 AI 在每个方向上直出；内置 5 个 `StyleProfile` 仅作种子与 fallback。未新建任务级 StyleProfile 注册表；若后续需要独立于方向的用户风格选择，再单独立项。
- **提示词**：`prompt-adapter.js` 已直出 `positivePrompt` / `negativePrompt` / 场景、光线、构图、色彩 briefs 与 `controlHints`；`buildPrompt` 只保留事实锁、硬约束和 schema 校验。未把硬约束交给模型。
- 以上三项为代码/离线口径；真实 DSH Desktop 会话实跑仍是下一项验收，不得以本口径替代。

### 第 3 步｜事实锁分层（D2，C 方案）——已完成 2026-12-11

四层锁：L1 商品硬锁 / L2 事实硬锁 / L3 场景软约束 / L4 风格软约束。

- 硬锁移出正向提示词：`subjectLocks` 不再拼进 positive，改为 negative 否定句与 `preserve-product-pixels` controlHint
- 敏感词只拦断言性用法：颜色描述性放行，材质/工艺/功效/认证/医疗/绝对化仍按类拦截；否定与负向语境放行；繁简/NFKC 归一
- 只回退被拒字段：engine 逐字段应用 AI patch，记录 `rejectedFields`；全部描述字段被拒才整份回退
- scene positive = 本地 scene/lighting/composition + AI supplement；negative = 本地硬约束 + AI 负向片段
- 事实来源分级：仅 `user` / `image` 高置信可断言；`reference` / 中置信 / `inferred` / 低置信不可进入生产提示词与文案
- 负向分档：硬约束 + “风格建议（可弱化）”标记；未引入 provider 权重字段
- 边界：§8.3.4 输出侧检测（OCR / 主色直方图 / 禁用元素检测）尚未实现，仍是后续硬化项；本轮只完成提示词侧四层锁

验证：核心全量 **622/623**（唯一失败为旧 controlHints 断言，已修正；修正后关键回归 108/108）、Host **226/226**、preset **4/4**；新增 `prompt-locks` 5、`prompt-rollback` 5；`prompt-loop`、`sales-strategy`、scene、Comfy 回归通过。真实桌面验收按用户要求延后到整体完成后统一执行。

### 第 4 步｜看图打磨环（D4，A 方案）——已完成 2026-12-11

会话视觉模型逐张审图 → 输出「最伤的三处」→ 仅这三处定点重生 → 最多 2 轮。

- 核心：`src/agent/polish.ts` 记录 `polishRounds` / `polishFindings` / `polishAccepted`，随生产输出、run evidence 与 task state 传播；未接受时 passed review 直接拒绝
- Host：`polish-review.js` 严格 JSON + 图片哈希 + 事实锁请求；`polish-loop.js` 纯函数两轮循环，只对问题资产带 `revisionInstructions` 重生并合并资产/路由
- 门禁：两轮后仍有问题 → Host reviewer 返回 `needs-human`；视觉审图不替代确定性审稿
- 验证：Host 全量 **237/237**、preset **4/4**、核心 D4 关键回归 **85/85**；核心全量 D4 后未重跑（按用户要求只跑关键点）

### 第 4.5 步｜真实感维度 + AI 默认外观清单——已完成 2026-12-11

五维评分评不了「像不像真实商业摄影」。新增第六维 `realism`（评分器 v4）：

| 指标 | 判据 |
| --- | --- |
| 高频能量比 | 过低 = 材质被抹平 |
| 噪声底 | 零噪声 = AI 味 |
| 阴影梯度连续性 | 断裂 = 贴图感 |
| 过饱和比例 | 过高 = 塑料感 |
| 边缘光晕 | 商品外侧高饱和光环比例 |
| 落地比例 | 复用商品底部位置，过高悬浮感 |

规则：基线按风格分档（high-key / neutral / dark-studio）；纹理与噪声三角窗评分，加噪点不能骗分；v2/v3 历史证据仍可解析。
**`realism ≥ 70` 暂不作为强制门槛**：进入总分与 issues，但强制门禁待真实 AI 样张校准后启用。

版本化「AI 图像默认外观清单」：`src/strategy/appearanceDefaults.ts`，8 条初始条目（完美渐变、过度平滑、塑料高光、假散景、居中对称、蓝橙分级、悬浮无阴影、完美留白），每条含真实反例与英文负向词；方向规划请求注入规避清单，打磨审图作参考提示，不直接判 failed。

验证：核心关键回归 **146/146**（含 `realism-score` 5、`appearance-defaults` 3）、Host **237/237**、preset **4/4**；D4.5 后未重跑核心全量（按用户要求只跑关键点）。

### 第 5 步｜外观账本（D5，A 方案）——已完成 2026-12-11

图像指纹（主色板、背景类型、构图骨架、光照方向、纹理）→ 跨任务比对 → 撞车提示「换骨架不是换颜色」。

- 核心：`src/strategy/appearanceLedger.ts` 定义指纹与条目契约；构图或光照重复且相似度 ≥0.82 才判撞车，单换颜色不算修复。
- 计算：图像子进程新增 `computeAppearanceFingerprint`，带哈希校验；Host 父进程保持零 Sharp。
- 存储：`<outputDirectory>/appearance-ledger.jsonl` 追加写，损坏行失败关闭，按 `(taskId, assetId)` 去重。
- 接线：`plan_agent_delivery` 规划期用方向派生指纹比对最近 20 条并追加 warnings；`complete_agent_production` 提交后写入非白底资产指纹，失败只告警。
- 验证：核心 D5 相关回归 **74/74**（`appearance-ledger` 6、`appearance-fingerprint` 3；Host e2e 含账本落盘断言）、Host **237/237**、preset **4/4**；D5 后未重跑核心全量。
- 边界：规划期指纹是方向文本派生粗判；账本只做提示与证据，不做跨任务硬阻断。

### 第 6 步｜多模型（D3，B 方案）——已完成 2026-12-11

先只做 SDXL：`ModelProfile` + `/object_info` 校验 + 英文标签提示词 + 必需负向词。

- 档案：`src/providers/modelProfiles.ts` 按 checkpoint 名解析 SDXL / SD1.5 / generic；Flux/Qwen/Seedream 仅在族枚举预留。
- 编译：`compilePromptForProfile` 只补齐族必需负向词并去重，不改写正面文本。
- 预检：`src/providers/comfyObjectInfo.ts` 校验工作流节点类与 checkpoint；Host 生产与采样 Provider 开启 `verifyWorkflowObjects`，缺失即失败不排队。
- 验证：核心 D3 相关回归 **87/87**（`model-profiles` 3、`comfy-object-info` 3、Comfy 预检 2）、Host **237/237**、preset **4/4**；D3 后未重跑核心全量。
- 边界：真实 ComfyUI `/object_info` 实跑未验；Flux/Qwen/Seedream 留到开发末期。

### 第 6.5 步｜只写不读观测层（先做，可与后续并行）

在 D6 正式实现前先积累数据，但**不得污染**：

- 只导出 `recordRecipeObservation`，不导出任何查询 API；`LearningStore` 不为该表增加读取方法
- 写入现有 `agent-learning.sqlite` 的 `recipe_observations` 表，不新建第二套存储或 JSONL
- 只记终态（`completed` / `failed`）且 provenance 完整的资产
- 只存枚举、ID、版本、哈希、分数、归因码与 `reliability`；`source` 必填（`ai` / `fallback`）
- **禁止自由文本**：商品事实、用户答案、文案全文、提示词全文、绝对路径一律不写
- 走 fallback 的资产保留 fallback 标记，不得记为纯 AI 成功
- `observation_id` 主键 + `INSERT OR IGNORE` 幂等；写库失败只记警告，不阻断交付

### 第 7 步｜配方库（D6，C 方案，延后）

依赖 AI 方向稳定后实现。**完整设计已归档在 `IMPLEMENTATION_PLAN.md` §8.7**，包含数据结构、五步流程、六个生效前提与冷启动策略，后期不得丢失。

## 8.5 待补完清单（2026-12-12 更新，不得丢失）

> 这些是已识别但本轮未完成的项。后续每个阶段开始前先对照本清单，不得因为文档换页而丢失。

### D2 事实锁

- [ ] **D2-OUT 输出侧检测**：图内文字 OCR、主色偏移直方图、禁用元素/品牌标识检测；只做告警与阻断，不做自动修补。对应 `IMPLEMENTATION_PLAN.md` §8.3.4。
- [ ] **D2-NEG 负向分档权重**：当前 negative 以“硬约束 + 风格建议（可弱化）”标记分档，尚未给 provider 传权重；若后续工作流支持权重，再补。
- [ ] **D2 全量口径**：全量 623 项中 622 通过，唯一失败为已修正的旧 controlHints 断言；按用户要求只跑关键回归 108/108，未重跑全量。后续如需重冻基线，重跑全量确认 623/623。

### D1 AI 主导策划

- [ ] **D1-REQ 需求补全**：当前由 DSH 会话模型经 `update_agent_requirements` 产出完整需求，核心做 schema/授权/答案证据门禁；未另建需求 adapter。若后续要求“从原话自动补全 + 缺口提问”的独立链路，再补。
- [ ] **D1-STYLE 任务级 StyleProfile**：当前 AI 通过方向候选的 `styleId` + `styleDirection` 表达风格，内置 5 风格只作种子/兜底；未建任务级 StyleProfile 注册表。若用户需要独立于方向的风格选择，再补。
- [ ] **D1-PROMPT 完整 PromptContract 直出**：当前为 AI 描述字段 patch + 本地硬锁 + 字段级回退；硬约束有意不外推。是否改为单次完整合同直出，需单独评估。
- [ ] **D1/D2-DESKTOP 真实桌面验收**：DSH Desktop + 真实模型实跑，按用户要求等项目整体完成后统一执行；不得用离线结果替代。AI 方向候选经工具提交状态已有离线测试，真实会话仍未跑。
- [ ] **D1-GATE AI 候选提交时的事实复核（可选硬化）**：AI 候选的禁用宣称、未确认事实与风格适用性目前只在规划时由 `planDirectionCandidates` 校验；提交门禁只核对采样证据哈希。若希望签名状态自洽地证明“未新增事实”，需在 `agentTaskStateSchema` 内对 `source: 'ai'` 候选文本复跑同一套校验。未做，按需再评估。

### 后续阶段

- [x] **D4 看图打磨环**：已完成 2026-12-11；会话视觉模型逐张审图 → 最伤三处 → 只对问题资产定点重生，最多 2 轮；未接受强制 needs-human。
- [x] **D4.5 真实感维度**：已完成 2026-12-11；评分器 v4 的 `realism` 六维 + 版本化 AI 默认外观清单（8 条，含反例与负向词）；阈值 70 暂不作强制门槛，待真实样张校准。
- [x] **D5 外观账本**：已完成 2026-12-11；五维指纹 + JSONL 账本 + 规划期撞车提示；换骨架不等于换颜色。
- [x] **D3 SDXL 模型档案**：已完成 2026-12-11；checkpoint 族解析、按族负向词编译、`/object_info` 提交前校验。
- [ ] **D6 配方库**：依赖 AI 方向稳定后实现，设计归档在 `IMPLEMENTATION_PLAN.md` §8.7。

### 已知 debug 项

- [ ] 长图排版：章节留白偏大、字号偏小、标题未按模块区分。
- [ ] `spec-table-two-column` 尚无真实商品验证。
- [x] ~~历史任务 `sampleState` 仍写 `not-generated`~~。已修（2026-12-12，`c14ffb6`）：提交时按已验证评审回写 `generated`；`candidatesHash` 改为规划内容哈希并兼容旧状态。新提交的任务不再陈旧；修复前已签名的在途任务保持 `not-generated`（不改写已签名状态），仍可恢复与流转。
- [ ] scene 本地 fallback 的方向表达仍由 `sceneVariant` 决定，方向对画面的影响依赖 AI 英文提示词路径。

### 未排期

- cloud-only、互补型 mixed、受控自适应 ComfyUI 工作流、前端、ZCode 适配。

## 9. 不可回退的关键点

0. **AI 优先，规则兜底。** 需求补全、风格、模块大纲、方向、文案、提示词默认由 AI 产出；规则只在 AI 不可用或校验失败时接替，且只回退被拒部分。不得写成「先算规则模板再让 AI 覆盖」；不得因为「规则更稳定」而把 AI 降级为可选优化项。
1. **不要 `await` Cordis disposer 本身**，统一用 `lifecycle.js`
2. **Host 父进程不要导入 Sharp**，所有图像操作走 `src/image-runtime/` 子进程
3. **local-only 不等于禁止商品理解**，只禁止后续云端生图
4. **candidate 是严格 Schema**，五个顶层数组必须齐全
5. **技能必须 Host 全局注册**，不能只挂 preset
6. **不要修改冻结 GUI**
7. **阻断分支不得输出空 `categoryProfile`**
8. **`source:"user"` 事实必须绑定 `answer:<questionId>` 且值一致**
9. **提问只用 `ask_agent_user_once`，答案原样传给 `submit_agent_user_answers`**
10. **SKU 必填属性不得用占位值**
11. **评分器 version 3 的边缘项归一化与 v2 兼容分支不得删除**
12. **提交答案必须与 `ask` 返回值逐字一致**
13. **白底图必须走 Sharp**
14. **场景融合参考（product-layer/composed）必须保留**
15. **场景画布必须留底部空间**
16. **`complete-v1` 打包校验必须接受白底图的 `sharp` 路由**

## 10. 常用命令

```bash
# 核心
cd dsh-xxj-design
npx tsc -p tsconfig.json --noEmit
npm run build
npm test

# Host
cd ../dsh-xxj-design-host
node --test
node --test tests/prompt-adapter.test.mjs

# 真实全链（需要本机 ComfyUI 已启动）
node tests/demo-real-run.mjs .e2e/demo-<name> "<source-image-path>"

# 仅校验已完成运行的包与证据（不重新生成）
node tests/demo-verify-run.mjs .e2e/demo-<name>
```

## 11. 环境

- DSH Desktop `0.2.2-rc.5`，Cordis `4.1.0`
- 本机 ComfyUI `0.47.0`，`http://127.0.0.1:8188`
- 自编工作流：`xxj-authored-fidelity-20261208.json`、`xxj-authored-scene-20261208.json`
- 真实模型：`magpie-responses/tokenrhythm/egg-alpha-004`
