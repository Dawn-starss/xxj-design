# 阶段 2：真实 DSH Session 验收记录

日期：2026-12-07

## 结论

**真实 Session 工具发现与前段业务链通过；完整商品理解/提问/重分析链未通过。阻塞原因是 DSH 安装自带的 Sharp 原生模块无法加载。**

本次没有调用真实云模型、没有修改活动 desktop profile、没有访问或修改 `D:/dsh工作区`。模型为绑定 `127.0.0.1` 的本地 mock，因此结果不能作为真实视觉模型验收。

## 环境

- DSH Desktop/CLI：`0.2.2-rc.5`。
- 隔离 DSH home：`D:/xxj-design/dsh-xxj-design-host/.e2e/stage2-dsh-home`。
- 隔离 Web profile：`__xxj_stage2_web_probe__`。
- Web 监听：`127.0.0.1:53410`，启动 token 不记录。
- 本地 OpenAI-compatible mock：`127.0.0.1:53401`，模型 `stage2-mock/stage2-vision`，声明 `input: [text, image]`。
- preset：`xxj-design`。
- 输入：`.e2e/input/pearl-bracelet-normalized.png`。
- 隔离任务：`agent_task_1861a1ef7e6b5233e3b78f1c`。

## 已通过

真实 Session `session-deb5a248-d878-435a-90cb-7b493428d104`：

- 通过官方 DSH Web 启动、官方 Remote RPC 创建 Session。
- `agentPreset=xxj-design`，persona/skill 所在 preset 已激活。
- 捕获的真实模型请求包含全部 15 个业务工具：
  `intake_agent_images`、`group_agent_images`、`update_agent_requirements`、`analyze_agent_products`、`propose_agent_skus`、`confirm_agent_skus`、`sample_agent_directions`、`plan_agent_delivery`、`ask_agent_user_once`、`submit_agent_user_answers`、`start_agent_production`、`complete_agent_production`、`review_agent_assets`、`evaluate_agent_publish_readiness`、`package_agent_assets`。
- 工具执行成功：
  - `intake_agent_images`：revision 0，phase `intake`。
  - `group_agent_images`：revision 1，phase `analysis`。
  - `update_agent_requirements`：revision 2，phase `analysis`。
- 视觉适配器成功解析当前会话模型 `stage2-mock/stage2-vision`，未切换 Provider。
- 失败后任务保持 revision 2，没有写入理解历史、没有提交阻塞问题、没有进入 SKU 阶段。

## 未通过及原因

调用 `analyze_agent_products` 后，Host 返回脱敏错误：

```json
{"ok":false,"error":{"code":"INTERNAL_ERROR","message":"Product understanding adapter failed (ATTACHMENT_ERROR)","retryable":false}}
```

诊断确认 `ctx.attachments.saveImage()` 内部加载 DSH 自带 Sharp 失败：

```text
Could not load the "sharp" module using the win32-x64 runtime
ERR_DLOPEN_FAILED: The specified procedure could not be found.
D:\deepseek\resources\app.asar.unpacked\dsh\node_modules\@img\sharp-win32-x64\lib\sharp-win32-x64-0.35.5.node
```

因此未到达 mock 视觉 HTTP 请求，未执行提问卡片、答案回写和显式重分析。**不能将本次结果记为完整阶段 2 E2E 通过。**

## 顺带发现并修复的产品问题

真实宿主验证发现 `Agent.model.current()` 是同步 API。原适配器直接对它调用 `.catch()`，会抛出 `TypeError`，随后错误地尝试 `session.requestHeader()`，最终误报 `MODEL_UNAVAILABLE`。

已改为 `Promise.resolve().then(() => agent.model.current())`，兼容同步与异步实现；`requestHeader()` 同样处理。新增同步模型解析与附件服务失败关闭回归。

诊断代码已从生产文件移除，不在正常输出中记录模型路由、原生错误或环境变量。

## 证据文件

- `stage2-mock-last-request.json`：真实模型请求，含 15 工具目录。
- `stage2-rpc-wait.json`：真实 Session 输出。
- `stage2-web-runtime.log`：诊断输出，启动 token 已脱敏。
- `stage2-run-session.mjs`：本次官方 RPC 验收脚本。
- `stage2-mock-llm.mjs`：本地 mock 模型。

## 后续条件

1. 修复或重新安装 DSH 的 Sharp 原生运行时；本次未擅自修改 DSH 安装。
2. 使用新的隔离 Session 重跑完整理解 → 提问 → 答案 → 显式重分析链。
3. 再单独获得授权、预算、隐私与网关确认后，执行真实视觉模型 E2E。
