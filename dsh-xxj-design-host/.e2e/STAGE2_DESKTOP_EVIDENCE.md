# 阶段 2：DSH 桌面端真实模型验收记录

日期：2026-12-07（历史失败记录）

> 后续进展：2026-12-08 已修复 Sharp 冲突与 `get_agent_source_images` Schema，真实任务已到达 `sku-confirmation`。当前有效证据见 `STAGE2_DESKTOP_NATIVE_ACCEPTANCE_20261208.md`；本文保留原始失败经过。

## 验收方式

按用户要求，本轮**直接使用 DSH Desktop 会话与当前已配置的真实模型**，没有启动隔离 Web profile，没有使用 mock 模型。

- 桌面进程已重启以加载最新核心 `dist` 与 Host 适配器。
- 工作区：`D:/xxj-design`。
- preset：`xxj-design`（商品页设计师）。
- 当前模型：`magpie-responses / tokenrhythm/egg-alpha-004`，界面显示推理等级 Medium。
- 源图：`D:/xxj-design/dsh-xxj-design/fixtures/pearl-bracelet-source.jpg`。
- Session：`session-d7db38e2-c090-4e3a-915e-ff2ea2c41e26`。
- 任务：`agent_task_87437b59a68044d1d13f44ec`。

## 已通过

真实桌面 Session 中实际执行成功：

1. 加载 `product-page-designer` skill。
2. `intake_agent_images`：revision 0，phase `intake`。
3. `group_agent_images`：revision 1，phase `analysis`。
4. `update_agent_requirements`：revision 2，phase `analysis`。

需求记录为：

- platform：`generic-ecommerce`
- audience：`大众消费者`
- brandTone：`简洁可信`
- scenes：`["商品主图"]`
- priceBand：`中端`
- intendedUse：`商品页素材`
- restrictions：`[]`
- authorization：`cloudProcessing=true`、`budgetCny=1`、`privacyAcknowledged=true`

这同时证明第 15 个业务工具 `update_agent_requirements` 已在桌面真实会话中被发现并成功执行，不再只有离线或 Web 证据。

## 未通过及原因

`analyze_agent_products` 在 revision 2 被真实模型调用后返回：

```json
{"ok":false,"error":{"code":"INTERNAL_ERROR","message":"Product understanding adapter failed (ATTACHMENT_ERROR)","retryable":false}}
```

桌面宿主的 `ctx.attachments.saveImage()` 无法加载 DSH 安装自带的 Sharp 原生模块：

```text
Could not load the "sharp" module using the win32-x64 runtime
ERR_DLOPEN_FAILED: The specified procedure could not be found.
D:\deepseek\resources\app.asar.unpacked\dsh\node_modules\@img\sharp-win32-x64\lib\sharp-win32-x64-0.35.5.node
```

该阻塞与隔离 Web 验收中定位到的原因一致。当前桌面任务正确保持：

- revision 2；
- phase `analysis`；
- `understandingRevision=0`；
- 理解历史为空；
- 没有进入提问、SKU、方向、生产或打包阶段。

**因此桌面端完整理解/提问/重分析链尚未验收通过。** 本轮不修改 DSH 安装目录，不把失败结果标记为通过。

## 证据

- `desktop-stage2-session.jsonl`：从桌面 Session 原始 `.zstd` 日志完整解码的事件。
- `C:/Users/lenovo/.dsh/data/dsh-xxj-design-host/state/agent_task_87437b59a68044d1d13f44ec.json`：桌面 Host 持久化任务状态。
- 同一 Session 中可见真实 provider/model、工具调用与工具结果。

## 后续修复

2026-12-07 已确认根因为插件 Sharp 0.34.5 与 DSH Sharp 0.35.5 的同进程原生模块冲突，而非 DSH 安装损坏。核心已固定为 `sharp@0.35.5`；同进程官方附件保存/读取与两种加载顺序均通过，详见 `SHARP_REGRESSION_EVIDENCE.md`。

下一步在桌面新建 Session，使用原生聊天附件重跑完整理解/提问/重分析链路。无需也不应改回 Web/mock 验收。
