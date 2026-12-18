# dsh-xxj-design

商品页设计 Agent 的本地优先核心引擎。DSH 会话接线、模型可见业务工具和宿主运行环境由 `dsh-xxj-design-host` 提供。

本 Core 包负责任务状态与迁移、图片和商品事实验证、SKU 与方向计划、Qwen 生产契约、交付审核、签名状态存储、预算与资产证据模型。模型只接触宿主暴露的十个业务工具，不直接控制 revision、签名、执行授权或路径。

当前技术契约见 [`docs/TECHNICAL_MANUAL.md`](docs/TECHNICAL_MANUAL.md)。本地测试命令：

```bash
npm run typecheck
npm run build
npm test
```

定向测试可运行：

```bash
npm run test:targeted -- tests/agent-intake.test.ts tests/agent-understanding.test.ts
```

自动化测试覆盖契约与模拟执行，不代表真实 ComfyUI 生成质量或人工视觉验收。真实生图须使用已有用户授权的环境单独验证。
