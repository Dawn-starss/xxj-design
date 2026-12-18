# xxj-design 工作区

DSH 商品页设计插件工作区，当前会话接口以 DSH `0.3.0-rc.4` 为基线。会话模型负责理解需求、调用原生提问和整理业务参数，Core 与 Host 负责执行、状态和交付保护。

## 包与文档

| 包 | 职责 | 开发说明 |
| --- | --- | --- |
| `dsh-xxj-design` | 商品理解、SKU、方向、交付、签名状态、Provider 与测试 | [技术手册](dsh-xxj-design/docs/TECHNICAL_MANUAL.md) |
| `dsh-xxj-design-host` | 十个模型可见业务工具、DSH 会话接线、授权、生产与冻结的 GUI service | [Host README](dsh-xxj-design-host/README.md) |
| `dsh-xxj-design-preset` | 保留标准模式能力的商品设计增强模式 | [Preset README](dsh-xxj-design-preset/README.md) |

模型可见工具为 `intake_agent_images`、`get_agent_task`、`update_agent_task`、`analyze_agent_products`、`plan_agent_skus`、`sample_agent_directions`、`plan_agent_delivery`、`generate_agent_assets`、`package_agent_assets`、`delete_agent_task`。

## 用户输入

DSH 原生选项、自定义文本和后续补充由会话模型整理为普通业务参数。需求存入 `requirements`，原文存入 `userInput.notes`，明确且可归属的商品事实存入 `userInput.facts`。工具返回实际保存值。相关输入传入商品理解、方向、文案、模块、生图提示词与视觉审核请求。

原生 `skill("product-page-designer")` 提供操作指引。缺少原生技能入口的模式使用 Host 系统提示。revision、签名和内部阶段转换由后端处理。历史答案与等待状态保留兼容转换。

## 生成与边界

- 当前主路线为 Qwen-Image-2.1 整图参考直出，保留同款多视角并按视觉内容选择主视图。
- 方向每商品最多三轮，失败保持真实状态。白底资产由本地 Sharp 合成，其他资产按已保存的交付计划执行。
- 源图归属、路径、预算、授权、生产与删除互斥、审核及发布回滚由后端执行。普通输入不能授予云端处理或付费权限。
- 未完成任务更新会失效相关旧结果并保留历史。已完成任务的后续修改创建新任务，原交付包保留。
- GUI/frontend 保持冻结。不自动启动或安装 ComfyUI、节点或模型，不上传图片、不抓取淘宝、不发布真实商品，不自动提交或推送。

## 本地验证

```bash
cd dsh-xxj-design
npm run typecheck
npm run build
npm test

cd ../dsh-xxj-design-host
npm test

cd ../dsh-xxj-design-preset
npm test
```

Core 定向验证使用 `npm run test:targeted -- tests/<file>.test.ts`。Host 使用 `node --test tests/<file>.test.mjs`。

自动化测试验证契约与模拟执行。2026-12-18 已通过 DSH 官方插件管理器重载 Host，并在标准模式新会话中核对当前十工具接口和一次成功的原生技能加载。其余模式与增强 preset 尚未逐一验证。真实 ComfyUI 生图、人工视觉质量和真实云调用仍需单独验收。历史运行记录只对应当时版本。
