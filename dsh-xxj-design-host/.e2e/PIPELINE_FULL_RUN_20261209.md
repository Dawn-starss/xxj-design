# 完整产线打通记录（2026-12-09）

## 结论

整条后端产线已用本机 ComfyUI 真实跑通，并在打包完成后自动合成详情页长图：

```text
上传 → 理解 → SKU 确认 → 三方向真实样张 → 自动选向
→ 交付计划 → 本机生产 → 审稿 → 发布就绪 → complete-v1 完整目录
→ 详情页长图合成
```

- 运行目录：`.e2e/demo-2026-12-09-pipeline`
- 任务：`agent_task_f7867430a493b1ac47b64698`，phase `completed`
- 交付目录：`.e2e/demo-2026-12-09-pipeline/packages/agent_task_f7867430a493b1ac47b64698`
- 长图：`.e2e/demo-2026-12-09-pipeline/output/detail-pages/agent_task_f7867430a493b1ac47b64698/houndstooth-crystal-clips-detail-page.png`（约 1.99 MB）
- 日志：`.e2e/demo-runs/pipeline-20261209.log`

## 本轮新增能力

| 能力 | 位置 | 说明 |
| --- | --- | --- |
| 平台规范契约 | `src/strategy/platformProfile.ts` | 平台×地区×语言×比例×分辨率档位；尺寸/安全区/字号/格式/上限；未知组合失败关闭 |
| 详情模块注册表 | `src/strategy/detailModules.ts` | 六类已实现 + 十类已登记未实现；必需事实与 block/degrade 策略 |
| 风格档案 | `src/strategy/styles.ts` | 三个内置方向 + 扩展风格；`preferredStyleId` 语义；确定性换一批 |
| 版式模板 | `src/strategy/layouts.ts` | 六套版式，坐标用画布比例；风格与版式正交 |
| 资产矩阵 | `src/strategy/assetMatrix.ts` | 四类槽位（白底/卖点/场景/其他）+ 源图证据 + 平台上限校验 |
| 会话模型提示词适配器 | `dsh-xxj-design-host/prompt-adapter.js` | 复用 DSH 会话模型；输出经 `AIStructuredPromptPatch` 收窄；失败回退本地规则并标记 |
| 长图合成 | `src/image-runtime/operations/detailPageComposer.ts`、`src/agent/detailPageComposer.ts` | Sharp 子进程内渲染；审稿通过后才合成；校验资产哈希；不透明输出 |
| 交付接入 | `host.js` 的 `package_agent_assets` transform | 打包提交后写 `output/detail-pages/<taskId>/`；`complete-v1` 契约未改动 |

## 测试

- 核心定向：`detail-contracts.test.ts` 8/8、`detail-page-composer.test.ts` 2/2
- Host 全量：**212/212**（含新增 `prompt-adapter.test.mjs` 6 项）
- 核心全量：572/572（新增测试前）；含新测试的复跑见下节
- 核心 typecheck / build：通过

## 待专项 debug 清单（按严重度）

> 2026-12-10 更新：第 1、6、7 项已修（D7）；第 4 项源码已修，待新一次真实运行确认；第 2、3、5 项仍待处理。

1. ~~**长图标题取到了类目名**~~（已修）：根因是无用户事实时 `salesStrategy.categoryName` 把内部类目 ID `accessory` 当成商品类型写进标题。已改为内部标识回退中性「商品」，并在 `detailPageComposer` 中把中性占位标题替换为模块标签。回归：`tests/sales-strategy.test.ts` 新增「category ids never leak into titles」，5/5 通过。
2. **章节标题重复**：两个场景章节都显示「使用场景」；需要按模块序号区分（如「使用场景 1/2」）或改用卖点标题。
3. **排版留白过大、字号偏小**：章节高度与文字比例需按平台规范重新标定；当前 `heightRatio` 保守。
4. **白底图曾进入长图**：已在源码中跳过 `white-background`，但本轮运行使用的是修复前的 dist，需在下轮运行确认。
5. **AI 提示词路径未在真实会话验证**：脚本 E2E 无 `ctx.llm`，走本地规则 fallback；需在 DSH Desktop 会话内验证 AI 分支与 `uncertaintyFlags` 标记。
6. ~~**`preferredStyleId` 尚未进入 `userRequirementsSchema`**~~（已修 2026-12-10）：现已进入需求 Schema 与 Host 工具 Schema，交付计划写入真实风格 ID，未知 ID 失败关闭。
7. ~~**资产矩阵未接入 `plan_agent_delivery`**~~（已修 2026-12-10）：`plan_agent_delivery` 现可传 `assetMatrix` + `platform`，由矩阵生成槽位；未传时回退 `rolePlan`。

## 未覆盖

- 真实云端生成与互补 mixed 仍未执行，也未授权。
- 长图仅做结构与尺寸校验，未做版式审美评审。
- 未验证 3 页以上长图的性能与内存表现。
