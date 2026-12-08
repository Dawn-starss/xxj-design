# 阶段 2 桌面原生附件验收记录

日期：2026-12-08

## 会话与任务

- 桌面 Session：`session-f695ba0b-eecf-4776-9bce-8cbc17236506`
- 模型：`magpie-responses/tokenrhythm/egg-alpha-004`
- 任务：`agent_task_90c7b8993ff7fcce35e854ee`
- 原图 SHA-256：`66fb0de13f26f438d35986933e10835941697961fc7c6a53d390cb2b45c00475`
- 真实 sourceImageId：`native-upload-1`
- 最终 revision：4
- 最终 phase：`sku-confirmation`
- nextAction：`confirm-product-skus`
- understandingRevision：1
- blockingQuestions：空
- 理解历史：1 条

## 已通过

1. 用户通过桌面聊天上传真实图片附件。
2. 模型先误用文件名，被附件 ID 校验拒绝；随后使用真实 `sha256:<64 hex>` 成功导入。
3. `intake_agent_images` 成功，revision 0。
4. `group_agent_images` 成功，revision 2。
5. `update_agent_requirements` 成功，revision 3。
6. `analyze_agent_products` 提交有效候选后成功，revision 4，进入 `sku-confirmation`。
7. 商品被识别为黑色蝴蝶结造型发夹，带金色绳线装饰与浅粉色珍珠点缀；材质、尺寸、价格保留为不确定项，未编造敏感事实。
8. 未调用 SKU、方向、生产、审核或打包工具。

## 发现并修复的缺陷

### `get_agent_source_images` 输出 Schema 不匹配

真实桌面返回：

```text
INVALID_TOOL_OUTPUT: missing required property value.phase; missing required property value.nextAction
```

根因是 Host 通用 `wrapTool()` 强制使用公共 `outputSchema`，覆盖了工具自定义 Schema；工具返回值也缺少 `phase` 和 `nextAction`。

修复：

- `wrapTool()` 优先使用工具自身的 `output.schema` 与 `output.render`。
- `get_agent_source_images` 返回真实 `phase` 和 `nextAction`。
- 模型可见文本包含真实 `sourceImageIds`。
- 原生流程回归 5/5 通过。

### skill 未加载

真实 Session 的 `agentPreset` 为 `standard`。当时 `product-page-designer` 只由“商品页设计”preset 提供，standard 模式下调用 `skill` 返回 unknown。

此项已按用户要求修复：canonical skill 已迁入 Host 并全局注册，standard/PTC/Cordis 可直接使用原生 `skill`；minimal 等模式使用 `load_product_page_designer`。插件不再要求切换模式。该修复的全模式桌面实测尚未执行，不能把本次历史失败记录改写为当时已通过。

## 未覆盖分支

本次候选没有产生 blockingQuestions，因此没有覆盖：

- `ask_agent_user_once`；
- 用户回答；
- `submit_agent_user_answers`；
- 第一次 analyze 登记重分析；
- 第二次 analyze 完成重分析。

这些分支已有离线 Host 回归，但不能冒充本次桌面实测。

## 证据

- `native-regression/desktop-acceptance-20261208.jsonl`：真实桌面 Session 解码日志。
- `C:/Users/lenovo/.dsh/data/dsh-xxj-design-host/state/agent_task_90c7b8993ff7fcce35e854ee.json`：真实持久化任务状态。
- `native-regression/host-final-schema-fix.log`：Schema 修复后的 Host 全量回归，188/188，0 fail，0 skip。
- `D:/xxj-design/.handoff-stage2-native-baseline-20261208.txt`：Schema 修复后的历史冻结清单，784 文件；早于全模式技能改造，当前基线由本轮最终回归重新生成。
