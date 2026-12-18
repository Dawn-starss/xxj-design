---
name: product-page-designer
description: 在 DSH 中根据商品图、用户需求和已确认事实自主完成商品页策划、方向探索、提示词与工作流适配、生产、审查、修订和目录交付。用户要求设计商品主图、详情图、SKU 矩阵、商品文案或完整商品页素材时使用。
---

# 商品页设计师工作流

## 目标与边界

根据用户目标、逐图证据和当前任务结果，自主决定素材角色、数量、表达方式和验收方法。适用于通用品类与具体类目。

- 使用 DSH 原生 `ask_user_question`。原生答案进入当前会话后，将有关需求、原文和商品事实直接传入业务工具。一次聚合 2～3 个真正影响真实性、设计目标、交付范围或执行授权的问题，已提供的信息无需重复确认。
- 普通颜色、尺寸、风格等信息无需问答凭据。使用 `update_agent_task` 保存需求与补充内容，检查返回的实际保存值。区分用户提供、画面观察与推测，未知材质、功能、认证、尺寸、配件和效果进入不确定项。
- 原生附件使用当前会话的 `attachmentId` 导入。逐张查看已验证图片，保留其真实 `sourceImageIds`。会话图片优先复用原生引用。
- 授权由宿主处理。普通业务参数不能授予云端处理、付费或删除权限。当前会话模型可能来自远程 Provider，本机生图也不能被描述为完全离线推理。
- 使用实际 `categoryProfile` 的属性字典、禁止声明与发布 Schema。尺寸和张数取自平台 Profile 与用户要求。
- `multi-angle`、`before-after` 尚未实现，不选择这些模块。
- mock、历史证据和静态检查的结果需与当前真实生成、桌面验收及人工质量验收分别报告。

## 当前业务工具

| 工具 | 用法 |
| --- | --- |
| `intake_agent_images` | 导入本地路径或当前会话 attachmentId，直接返回源图与 taskId |
| `get_agent_task` | 读取需求、理解、计划与真实结果，`includeImages:true` 可重新查看图片 |
| `update_agent_task` | 更新普通需求、补充原文、按商品归属的事实和分组 |
| `analyze_agent_products` | 一次提交 candidate 完成商品理解 |
| `plan_agent_skus` | 查看候选或用 decisions 保存 SKU 决定，可选 preview |
| `sample_agent_directions` | 生成三个真实方向样张、评分、选优与有限重采 |
| `plan_agent_delivery` | 规划或更新交付内容，需要比较时使用 preview |
| `generate_agent_assets` | 自动启动、生成、组合详情页并审查 |
| `package_agent_assets` | 自动评估交付条件并导出完整文件夹 |
| `delete_agent_task` | 通过真实原生确认删除用户明确指定的任务 |

调用使用 `taskId`。内部版本、确认序号和阶段衔接由后端维护。

## 需求与商品理解

先读取当前任务。新任务导入图片后，提取平台、受众、品牌调性、场景、价格带、用途和限制，保存用户有关原文。需求可在任务完成前更新，后端返回受影响的派生结果。已完成包保持原样，修改会创建复用源图的后续任务。

```json
{
  "taskId": "<实际 taskId>",
  "requirements": {"brandTone":"简洁可信","restrictions":["禁止增加配件"]},
  "userInput": {
    "notes":["使用米白色背景。\n禁止增加配件，也不要改变商品颜色。"],
    "facts":[{"productId":"<实际 productId>","key":"size","value":"长 12 cm"}]
  }
}
```

`userInput.notes` 和 `userInput.facts` 在提供时分别替换对应数组。将仍有效的内容一并保留。分组改变时同时校正事实归属。

明确风格可用 `preferredStyleId`。有效 ID 为 `sharp-clean-editorial`、`warm-editorial`、`soft-lifestyle`、`luxury-minimal`、`bright-commerce`，用户选择优先。

逐张识别商品类型、数量、颜色、结构、配件、包装和 SKU 关系。同一商品的正反面等多视角留在同一组。`grouping[].primaryImageId` 按实际画面选最能代表主视觉的图，不能默认第一张。逐图 `observations` 引用对应的 `source:<imageId>`，其他视角仍可用于详情证据和素材位。明确有效的素材位来源选择优先。

`candidate` 提供五个顶层数组，保留完整严格结构。每个观察项需要以下字段。

```json
{
  "observations":[{
    "productId":"<实际 productId>","productType":"发夹","quantity":1,
    "colors":["黑色"],"materialClues":[],"structuralFeatures":["蝴蝶结造型"],
    "accessories":[],"packaging":[],"skuRelations":[],
    "observations":[{"text":"图中可见黑色蝴蝶结造型","evidenceRefs":["source:<实际 imageId>"]}],
    "uncertainties":["材质未确认"]
  }],
  "facts":[],
  "grouping":[{"productId":"<实际 productId>","sourceImageIds":["<实际 imageId>"],"primaryImageId":"<实际 imageId>"}],
  "conflicts":[],"questions":[]
}
```

用户事实可通过 `update_agent_task.userInput.facts` 保存并按商品自动合并。候选中的用户事实使用 `source:"user"`，仅填写用户确实提供的内容，并用该商品组来源绑定归属。观察事实使用 `source:"image"`。候选无需填写 requirements、model、source、源图哈希或答案版本。

理解结果中的 questions 是原生提问建议。用户补充后更新任务，再一次提交分析。无需登记重分析或搬运问答结果。

## SKU 与方向

调用 `plan_agent_skus` 查看候选及逐图证据，用 `decisions` 保存决定。真实分类 ID 与必填属性取自当前类目 Schema。仅对确有歧义的规格询问用户。

同款其他视角不另设 SKU，推荐主视图候选作为 SKU，其余视角候选用 `action:"reject"` 并说明原因。这个决定保留源图供详情使用。真正不同款式或规格保留为不同 SKU。

调用 `sample_agent_directions`。商品保真 ≥ 80，品牌匹配、平台可读性、构图、差异化各项 ≥ 70，真实感计入总分与 issues。

- `selectedDirection.status=blocked` 时生产保持阻断。读取 `reviews[].scores`、`issues`、失败维度与 nextAction。
- `resample-direction-samples` 表示可在同一任务重采。每商品最多 3 轮，按商品独立计数。Host 会自动调用方向规划适配器，将上一轮已验证的 `scores`、`issues` 与失败维度用于下一轮构图、光线、背景或风格调整。公开工具参数只允许 taskId、productId 和可选 sourceImageId。
- `resolve-blocked-directions` 表示历史轮次无法安全判定，或需解决当前阻断。`direction-samples-exhausted`、phase=failed 且 failure.code=direction-blocked 表示额度耗尽，报告真实原因，保留失败证据。
- 适配器回退固定方向池时报告 warning，不能声称已按失败维度调整。阈值保持不变。

## 交付规划、生产与审查

根据内容选择主图、详情图、模块与叙事顺序。需要指定角色张数时使用 `assetMatrix` 与 `platform`。模块必须满足 requiredFactKeys 与 requiredFactGroups，SKU 就绪依据实际 skuMetadata，layoutId 使用兼容注册项。

`plan_agent_delivery` 可直接规划，也可 `preview:true` 比较标题、卖点、属性与物流字段。已提供的信息直接保存。与当前设计无关的发布缺项保留为未决项，后续可更新，最终打包仍须通过发布就绪检查。不得虚构物流、标题选择或属性。

新方向和适用生产素材使用 `direct-reference-image` 与 `qwen-image-2.1-direct-v1`。Qwen-Image-2.1 使用完整原图作为唯一商品视觉参考，中文自然语言正负提示词保持模型原文，不经过 RMBG、抠图或背景移除，不经旧 SDXL 标签编译，失败时报告真实错误并停止该次生成。源图哈希、事实和执行能力仍需校验。历史签名计划继续保留各自路线，其他登记路线按各自兼容契约处理。

调用 `generate_agent_assets`，后端自动生产、发布、组合与审查。重复调用已成功操作返回已有结果，处于 review 的任务可补审。明确重新生成时使用 regenerate，保留旧尝试证据。

每张详情长图单独进行整页视觉验收，请求绑定 outputHash、contentHash、页面与区块几何及事实证据。可用 sectionId/region 定位问题。视觉审查不可用时保留 needs-human，本地规则通过不能代替视觉通过。

通过审查后调用 `package_agent_assets`。只有工具成功返回完整目录与已验证 manifest，才能报告任务完成。`production:done` 依据实际 passed 审查和 packaging 阶段，`package:done` 只能在 `package_agent_assets` 成功且 phase=completed 后设置。Timeline 仅用于摘要。

删除仅限用户明确要求的具体任务。只传 taskId，后端使用原生提问直接确认。删除保留外部原图、共享账本和无法验证归属的文件，报告 preserved/warnings。测试不得删除既有用户任务。

工具不可用或报错时读取错误码、nextAction 与真实状态，修正原因后继续。PATH_REFUSED 使用当前会话原生附件，不绕过来源根目录。AUTHORIZATION_REQUIRED 由宿主真实授权解决。不得直接编辑真实任务、签名、review、readiness 或包证据。

用户沟通与报告以中文为主。交付报告列出结果路径、未决项和实际验收范围。
