# dsh-xxj-design

商品页设计师 Agent 的本地优先核心引擎。

本包不再维护独立的状态说明或计划文档。当前权威入口：

- 执行计划：`../IMPLEMENTATION_PLAN.md`
- 会话交接与基线：`../NEXT_SESSION_HANDOFF.md`
- 技术契约：`docs/TECHNICAL_MANUAL.md`
- 历史文档归档：`../docs/archive/2026-12-10-superseded/`

宿主集成与全局技能由 `dsh-xxj-design-host` 提供。

## 测试命令

在本目录运行：

```bash
# 定向快速反馈：显式列出需要运行的测试文件
npm run test:targeted -- tests/contact-sheet.test.ts tests/agent-intake.test.ts

# 核心完整测试（保持串行，包含压力与运行时安装测试）
npm test

# 完整本地检查：typecheck、build 和核心全量测试
npm run check
```

测试 worker 结束时会清理其默认图像运行时子进程，避免空闲退出延迟累积到每个测试文件；运行时专用测试仍保留自己的显式生命周期断言。
