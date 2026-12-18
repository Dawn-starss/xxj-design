# dsh-xxj-design-host

DSH 宿主插件，为 `dsh-xxj-design` 提供商品页设计任务、会话模型适配和桌面工作台。模型只看到十个业务工具，内部状态转换、签名、revision、路径归属、执行授权、预算、生产互斥、审核与发布回滚由宿主和 Core 管理。

## 模型可见工具

1. `intake_agent_images`：导入本地或 DSH 原生附件中的商品图，返回已验证图片、来源 ID 和任务 ID。
2. `get_agent_task`：读取任务状态、需求、理解、计划和结果；`includeImages: true` 可重新查看已验证源图。
3. `update_agent_task`：保存或修改普通需求、用户补充原文、按商品归属的事实和图片分组，返回保存值及失效内容。
4. `analyze_agent_products`：完成商品理解和证据化事实记录。缺少图片处理授权时由宿主通过 DSH 原生问题征求授权。
5. `plan_agent_skus`：查看候选或一次提交 SKU 决定。
6. `sample_agent_directions`：生成并评估真实方向样张，使用已识别的商品主视图。
7. `plan_agent_delivery`：规划或更新标题、卖点、模块、图片和交付检查。
8. `generate_agent_assets`：自动执行生产、详情页组合和审核，支持明确重生成。
9. `package_agent_assets`：检查交付就绪条件并导出完整交付目录。
10. `delete_agent_task`：仅按用户对指定任务的明确请求执行删除确认。

标准、PTC、Cordis 等模式使用 DSH 原生 `skill("product-page-designer")`。没有原生技能入口的模式通过宿主系统提示提供必要指引。插件不提供自建问答或重复技能加载工具。

## 任务输入与授权

将 DSH 原生选项、自定义答案和用户后续补充整理为普通业务字段。把目标人群、风格、使用场景、限制等放入 `update_agent_task.requirements`，原文放入 `userInput.notes`，明确且可归属的值放入 `userInput.facts`。查看工具返回值，确认保存内容准确。无需提交答案回执，也无需手填 `expectedRevision` 或 `confirmationRevision`。

用户原文和结构化事实会传入相关的理解、方向、文案、模块、生图提示词与视觉审查请求。模型输出按商品事实和图片证据校验。普通业务输入不能授予云端处理、付费或其他执行权限。源图处理和云端生图授权由宿主既有授权流程管理。

## 安全与交付边界

- 每次导入建立独立任务。Core 与宿主验证源图哈希、任务归属和输出路径，避免跨任务串用或覆盖资产。
- 状态签名、任务操作租约、生产/删除互斥、预算账本、发布回执及失败回滚由后端执行，不暴露为多余的模型确认步骤。
- Qwen-Image-2.1 直出路线使用完整参考图，不切换为抠图或旧工作流。生成失败应如实返回，不伪报成功。
- 云端调用需要有效授权、可信费用上界和任务预算。mock 云 Provider 测试只验证控制逻辑，不代表真实云服务验收。
- 自动化测试不等于真实生图或人工视觉质量验收。2026-12-18 已通过官方插件管理器重载 Host，并在标准模式新会话中核对十个业务工具及一次成功的原生技能加载。其余模式、增强 preset、真实 ComfyUI 运行和图片质量仍需单独验证。
- 本次工作不修改 GUI/frontend，不自动启动或安装 ComfyUI、节点或模型，也不上传图片、不抓取商品网站或发布商品。

## 本地开发

在 Core 包构建后运行宿主测试：

```bash
cd dsh-xxj-design
npm run typecheck
npm run build
npm test

cd ../dsh-xxj-design-host
npm test
```

Preset 有独立回归，需在 `dsh-xxj-design-preset` 中运行。`tests/real-comfy-e2e.mjs` 是需要真实本机 ComfyUI 的手动验收入口，不属于普通 mock 测试，也不会由宿主测试自动启动服务。

插件配置由 DSH profile 提供。状态目录、输出目录、包目录、存储密钥、Provider 和来源目录均由宿主配置管理，不能从模型参数中覆盖。GUI 与桌面路由的既有实现保持冻结，本轮仅更新相关说明，不修改前端代码。
