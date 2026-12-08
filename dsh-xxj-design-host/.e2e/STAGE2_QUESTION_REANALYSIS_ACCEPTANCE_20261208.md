# 阶段 2 阻断问答与显式重分析桌面验收

日期：2026-12-08（Asia/Shanghai）

## 结论

阶段 2 的“阻断问题 → 用户回答 → 提交答案 → 第一次 analyze 登记重分析 → 第二次 analyze 完成重分析 → `sku-confirmation`”已在 DSH Desktop 标准模式中用真实配置模型和原生商品图跑通。本结论只覆盖该分支，不代表样张、生成、审查、交付或云端能力已验收。

## 运行环境

- 宿主：DSH Desktop `0.2.2-rc.5`
- Session：`session-9994911c-3e43-44e8-bc24-59e291abd673`
- 工作区：`D:\xxj-design`
- 模式：标准模式（未切换专用模式）
- 模型：`magpie-responses/tokenrhythm/egg-alpha-004`
- 源图附件：`sha256:d1433b5ac12962436b40679e4c6c628767aae9f719e9367908f99291e3e44a78`
- 源图尺寸：1773×2364
- 源图 ID（本次任务）：`source-bow-clips-diagnose-first`
- 授权：`cloudProcessing=false`、`budgetCny=0`、`privacyAcknowledged=true`、平台淘宝
- 未调用云端生成，未启动 ComfyUI，未上传或发布。

## 验收任务

- 任务：`agent_task_b272cc568274ee24269ab9a5`
- 最终状态：revision 7，phase `sku-confirmation`，nextAction `confirm-product-skus`
- understandingRevision：2
- 历史答案 revision：`[0, 1]`
- 标准化理解模型：`magpie-responses/tokenrhythm/egg-alpha-004`
- 标准化理解来源：`native-session`

## 真实状态迁移

```text
intake
  → requirements-updated
  → products-grouped（analysis）
  → understanding-recorded（第一次 analyze，revision 3）
  → answers-requested（revision 4）
  → answers-submitted（revision 5）
  → reanalysis-requested（revision 6）
  → analysis-completed（第二次 analyze，revision 7，sku-confirmation）
```

对应时间戳：

```text
2026-12-07T20:18:00.925Z requirements-updated
2026-12-07T20:18:01.178Z products-grouped
2026-12-07T20:18:06.595Z understanding-recorded
2026-12-07T20:19:28.860Z answers-requested
2026-12-07T20:19:32.450Z answers-submitted
2026-12-07T20:19:35.697Z reanalysis-requested
2026-12-07T20:19:42.944Z analysis-completed
```

## 问题与答案

第一次 `analyze_agent_products` 返回一个真实阻断问题：

```json
{
  "id": "understanding-material-0",
  "code": "material",
  "kind": "product-fact",
  "question": "发夹的真实材质或面料成分是什么？",
  "required": true,
  "choices": ["布面，具体成分未知", "棉", "涤纶", "其他", "未知，不作材质声明"]
}
```

验收过程中在 DSH Desktop 问题卡中选择并提交（答案值与已确认的未知选项一致）：

```json
{ "understanding-material-0": "未知，不作材质声明" }
```

该答案进入签名任务状态。最终商品事实为空；未知材质没有被提升为商品事实。

## 两次 analyze

1. `analyze_agent_products`（revision 2 → 3）成功返回 `nextAction=ask-agent-user-once` 和 `blockingQuestions`，understanding 被记录，answersRevision=0。
2. `analyze_agent_products`（revision 5 → 6）不带 candidate，登记 `reanalysis-requested`。
3. `analyze_agent_products`（revision 6 → 7）带最终 candidate，完成 `analysis-completed`，进入 `sku-confirmation`，answersRevision=1。

最终 understandingHistory 为两条，answersRevision 依次为 0 和 1；最终 candidate 没有 `source:"user"` 的虚构事实。

## 本轮修复

验收过程中发现，首次 analyze 在“有阻断问题”分支返回时仍带有 `categoryProfile: undefined`，DSH 输出校验将其判定为 `INVALID_TOOL_OUTPUT: value is not lossless JSON`。状态已正确落盘，但工具输出不合法。

修复：`analyze_agent_products` 仅在 `categoryProfile` 存在时输出该字段，避免 undefined 进入 JSON。新增核心与 Host 回归断言，验证阻断分支输出可 JSON 往返且不含空 profile。

同时修复：

- `ask_agent_user_once` 超时从 120 秒提高到 30 分钟，避免用户答题期间工具先超时。
- `source:"user"` 的商品事实必须带有 `answer:<questionId>` 证据，且值必须与已提交答案一致；没有答案时不得把用户事实写入 candidate。
- 技能明确要求只使用 `ask_agent_user_once`，不得改用通用 `ask_user_question`。

## 定向验证

```text
核心 tests/agent-understanding.test.ts：15/15 pass，0 fail，0 skip
Host tests/native-session-flow.test.mjs：5/5 pass，0 fail，0 skip
core typecheck：pass
core build：pass
Host node --check：pass
```

## 未覆盖

- 本次没有执行 SKU 确认、方向样张、正式生成、审查、readiness 或目录交付。
- 本次没有执行真实 ComfyUI、cloud-only 或 mixed 生成。
- 本次只验证标准模式；其他兼容模式的全链复用仍按既有全模式设计与静态/定向测试记录，未把本任务外推为所有模式实测。
