# 最小完整 Demo 真实链路收口记录

日期：2026-12-08（Asia/Shanghai）

## 结论

本文件记录“上传 → 理解 → SKU 确认 → 三方向真实样张 → 交付规划 → 本机生产 → 审稿 → 发布就绪 → 完整目录交付”在本机 ComfyUI（自编工作流）上的真实执行结果，以及收口过程中发现并修复的真实缺陷。

**尚未填写结论的部分不会写成通过。** 只有 `demo-result.json` 中 `ok: true` 且 `phase: completed` 的运行才能作为通过证据。

## 运行条件

- 图生 Provider：本机 ComfyUI `0.47.0`（`http://127.0.0.1:8188`），`localOnly`，`cloudCalls=0`
- 工作流：本项目 2026-12-08 自行编写，未复用任何既有工作流
  - `workflows/comfyui/xxj-authored-scene-20261208.json`（`product-scene-variants-v2`，蒙版重绘 + 商品层本地回贴）
  - `workflows/comfyui/xxj-authored-fidelity-20261208.json`（`product-fidelity-v1` 同构的纯图生图）
- 商品图：用户提供 `C:\Users\lenovo\Desktop\IMG_20261125_155843.jpg`
- 授权：`cloudProcessing=false`、`budgetCny=0`、`privacyAcknowledged=true`、平台淘宝

## 收口过程中发现并修复的真实缺陷

### 1. 模型可伪造“用户答案”绕过提问

`submit_agent_user_answers` 原本接受任意 `answers` 文本。桌面实测中，模型在 9 秒内自行提交 `未知，不作材质声明` / `未知，不写尺寸` 作为“用户答案”，全程没有任何真实提问。

修复：`ask_agent_user_once` 把本次真实返回的 `userAnswers` 记录到 Host 内存（按 taskId），`submit_agent_user_answers` 的 `beforeExecute` 校验提交值必须与该记录逐条一致，并要求 `expectedRevision` 等于提问后的 revision；无记录、键不匹配、值不匹配一律拒绝。回归：`host-registration.test.mjs`（伪造答案被拒）。

### 2. 本地生产不支持白底图（会直接失败）

`delivery.rolePlan` 会为淘宝类目加入 `white-background`（`platformConstraints` 含“白底图”），但本地生产把所有角色都交给 `ComfyProvider`，而 `ComfyProvider` 按契约拒绝白底图，生产直接抛错。

修复：Host 生产路由对 `role === 'white-background'` 改用 `SharpProvider`（本地 `renderAsset` 纯白画布合成），其余角色仍走 ComfyUI；`agentProductionExecutionSchema` 允许 `sharp` 作为白底图的终态 provider，`verifyAgentProductionExecution` 增加约束：只有白底图可为 `sharp`、`attempts` 必须为单一 `['sharp']`、`cloudCalls` 必须为 0，且本地模式仍必须至少存在一次 ComfyUI 生成。回归：`agent-production-execution.test.ts`。

### 3. 场景融合量化参考被清理

`review_asset` 需要对 `assets/<assetId>-product-layer.png` 与 `<assetId>-composed.png` 做对齐量化（阴影、边缘污染、尺度）。场景工作流生成后这两个文件只存在于临时目录，发布后即被清理，审稿因此报 `scene-fusion-reference-missing` 并升级为人工复核，生产被判 `failed`。

修复：`ComfyProvider` 在发布成功后把商品层与合成图复制到资产目录，使审稿可量化。**该修复是否让审稿转为通过，由下方真实运行结果说明。**

### 4. 方向样张构图归一化

方向样张原先沿用生产阶段的角色构图（下三分之一、三分法、右下），确定性评分器把这种刻意构图读成“构图差”，三个方向全部被阻断。已将样张统一为居中构图、商品高度占比 0.66，使评分比较的是风格而非几何。

## 历史已知缺陷：评分器 `edgeDensity` 量纲不一致（已于 version 3 修复）

`image-runtime/operations/direction.ts` 的 version 2 存在以下问题：

- `edgeDensity = edgeTotal / pixels`，量纲为 0–255 梯度（实测真实样张 8–27）；
- `readabilityScore` 用 `clamp(1 - edgeDensity / 0.2)`，`differentiationScore` 用 `clamp(1 - edgeDensity / 0.25)`。

由于 `edgeDensity > 0.2` 恒成立，两项的边缘项恒为 0，导致：

- `platformReadability` 实际上限为 80（45% 对比度 + 35% 亮度）；
- `soft-lifestyle` 方向的 `differentiation` 在 readability 所需的对比度下数学上限约 47–54，**不可能达到 70 阈值**。

version 3 已修复为 `edgeDensity / 255` 归一化，并以 0.15 作为低边缘密度参考线；同时修复了展示指标被 `roundScore` 钳制到 1 的问题。version 2 公式与 rounding 仅用于历史证据复核。详见 `DIRECTION_SCORER_V3_20261208.md`。

## 真实运行结果

运行目录：`.e2e/demo-2026-12-08T09-32-15-451Z`
结果文件：`.e2e/demo-2026-12-08T09-32-15-451Z/demo-result.json`
校验脚本：`tests/demo-verify-run.mjs`（对已完成运行重新校验包与证据）

> 透明度说明：原始运行脚本 `tests/demo-real-run.mjs` 自身在最后一步以非零退出——它用 `undefined` binding 调用 `verifyAgentPackagePath`，导致 `package-contents.json` 校验失败（`demo-run5.log` 末尾可见）。失败发生在**产物已完整生成之后**的校验调用中，产物本身未被改动（包内文件 mtime 早于重校验时间）。随后用正确 binding（`packageManifest.baseRevision` / `baseStateHash`）重新校验通过，并据实生成 `demo-result.json`。因此本记录的有效性依据是**产物哈希、binding 重校验与包成员清单**，而不是那个退出码。

- 任务：`agent_task_f7867430a493b1ac47b64698`
- 源图 SHA-256：`062f73462e91e9357f1967f0a5866e1882cf29bf09d43213a0b5c11f180fd83b`
- 最终状态：revision 12，phase `completed`
- 审稿：`passed`；发布就绪：`publish-ready`
- 工作流：`product-scene-variants-v2`（自编场景工作流，非既有模板）
- 自动选向：`direction_candidate_dc4c792b2781662e7939`，`automatic-five-dimension-score`

选中方向的评分：

| 商品保真 | 品牌匹配 | 平台可读性 | 构图 | 差异化 |
| --- | --- | --- | --- | --- |
| 81.28 | 82.22 | 71.77 | 83.41 | 79.03 |

其余两个方向未通过（当时分别为品牌匹配 64.55、差异化 35.27）；自动选向只取通过者中总分最高者，因此未阻断生产。该次运行使用 version 2；version 3 回归结果见 `DIRECTION_SCORER_V3_20261208.md`。

生产资产（3 件）：`main-square`、`white-background`（Sharp 本地渲染）、`detail-story`。

交付目录：`D:\xxj-design\dsh-xxj-design-host\.e2e\demo-2026-12-08T09-32-15-451Z\packages\agent_task_f7867430a493b1ac47b64698`

- `packageFormat`: `complete-v1`
- 包 SHA-256：`744ff7040279feecc6a9358ffe96242e1e9097d6b81b6a3842a13c233205e8a7`
- 交付哈希：`ec8c495a3340ce5fe8af907916d185a7e94bf9ba9789c4dcfd13e5fd12c88375`
- 包成员：3 张资产、1 张源图、`delivery.json`、`copy.json`、`review.json`、`sku-matrix.json`、`source-manifest.json`、`provider-usage.json`、`preview/contact-sheet.jpg`、`package-contents.json`
- 用 `verifyAgentPackagePath(..., binding, true, schemaVersion)` 与 `verifyAgentPackageArtifacts(...)` 重新校验：包哈希一致、artifact 校验通过

## 验证记录

- 核心：`npm run build`、`npx tsc -p tsconfig.json --noEmit`
- 核心定向：`agent-direction-samples.test.ts` 22/22、`scene-workflow.test.ts` 15/15、`agent-production-execution.test.ts` 6/6
- 评分器 version 3：`direction-sample-scorer.test.ts` 15/15；真实样张回归与 version 2 兼容校验见 `DIRECTION_SCORER_V3_20261208.md`
- Host 全量：`node --test` 206/206
- 本次真实 Demo 全流程使用本机 ComfyUI；未调用云端生成，未上传或发布。

## 仍需单独决策

1. `edgeDensity` 量纲缺陷已在 version 3 修复；version 2 历史证据仍可复核。真实样张的 `soft-lifestyle` 在高对比度下仍不达到差异化阈值，但这是图像特征结果，不再由公式量纲错误强制造成。
2. 白底图只是纯白画布合成，平台合规性仍需人工复核（审查中已记为 info）。
3. 方向样张评分对随机种子较敏感；本次通过把样张重绘强度固定为 denoise 0.5，让自编场景底色主导，连续两次运行均选中同一方向。
