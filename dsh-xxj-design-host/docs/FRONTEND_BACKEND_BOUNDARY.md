# 前后端开发边界

## 目标

后端先完成并冻结：业务契约、状态机、工具、Provider、学习、审核、交付、Host service 与真实 DSH 验收。前端随后由独立 Agent 使用更适合前端的模型实施。前端不得复制或绕过后端业务逻辑。

## 后端负责

| 层 | 职责 |
| --- | --- |
| `dsh-xxj-design` | 商品理解、SKU、方向、交付计划、生产、审核、readiness、package、学习、状态与签名 |
| `dsh-xxj-design-host` | Cordis 入口、15 个业务工具、全局技能 provider/加载工具、TaskStore、Provider 路由、凭据、路径安全、Host service、GUI API |
| `dsh-xxj-design-preset` | 保留标准模式完整工具与配置、追加商品设计 persona 的可选增强模式 |
| 后端测试 | 单元、集成、故障注入、真实 Provider/宿主 E2E、基线与证据归档 |

后端拥有唯一业务事实源。TaskStore、签名状态、revision、lease、readiness、review、package 门禁与学习回执均在后端实现。

云端执行也由后端编排：本地负责商品提取、蒙版、提示词编写与后处理；云端只负责最终成品图生成。cloud-only 与互补型 mixed 均不得由前端直接拼接 Provider 调用，也不得把失败替换伪装成成功。

## 前端负责

- DSH React Slot 组件；
- 会话内任务卡片、方向预览、审核与交付展示；
- 上传、选择、标注、样式与滑块等结构化上下文；
- 设置与模型选择界面；
- 主题、locale、响应式布局与可访问性；
- 调用后端 API/Host service，并展示真实状态、错误和未决项。

前端不负责：

- 不实现第二套状态机；
- 不直接写 TaskStore 或 SQLite；
- 不生成或修改 manifest、receipt、签名、revision；
- 不绕过 readiness/review/package 门禁；
- 不把 mock、历史证据或静态成功写成真实完成；
- 不直接保存或回显密钥。

## 交互边界

- 主交互在 DSH 会话，侧栏只作辅助。
- 插件能力不要求切换模式；技能由 Host 全局提供，加载方式由当前模式决定。
- 一次最多询问 2～3 个关键问题，并提供推荐默认项。
- 方向阶段展示真实预览并等待用户明确选择。
- 审核失败展示原因和修订建议，由用户确认后进入新 attempt。
- 用户答案和侧栏选择必须通过结构化输入回传后端。
- 修改前重读当前文件/状态；完成后执行检查、看稿和还原度对比。
- 交付说明只给路径、摘要、未决项和下一步。

## Host service 契约

当前服务名为 `ctx.xxjDesign`，由 Host 插件注册并在卸载时释放。

当前稳定方法：

- `listTools()`：工具名称、描述和超时；
- `getTool(name)`：只读工具元数据；
- `execute(name,args,exec)`：在同一 Host 内分发领域工具，保留 Zod、取消和业务门禁；
- `getTask(taskId)`：读取并验证任务；
- `getConfig()`：返回脱敏配置，不包含 storageKey、密钥或 URL 内嵌凭据。

`execute` 是 Host 内部复用入口，不替代 DSH 的 tool admission、guard、并发调度或 output pipeline。模型调用必须走 DSH 注册工具；UI 与 ZCode adapter 通过 service 或专用 API 调用同一业务。

后续前后端契约冻结时，应增加专用 JSON 方法：

```text
listTasks / getTask / createTask
getSettings / saveSettings / validateSettings
describeCredentials / setCredential / clearCredential
```

这些方法必须返回有界、可序列化结果，不暴露原始堆栈、秘密或无界状态对象。

## DSH UI 规范

- 使用 Host 提供的 React；
- 注册到真实 Slot；
- 使用 `--dsw-alias-*` 主题 token 与 `ctx.locale`；
- 不使用 iframe；
- 不直接 append DOM；
- 不直接 import DSH Client npm 包；
- 用户动作在 Host service 中实现一次，UI 与 Agent 工具共用。

现有 iframe GUI 是冻结的历史实现，属于技术债，不是未来前端基线。

## 配置与凭据

- 普通配置变化重启插件；volatile 配置运行中更新。
- 配置写回使用 `ctx.configEditor.edit()`。
- 密钥只走 `ctx.credentials`，UI 只能 describe。
- 当前 GUI 的独立 `gui-settings.json` 已改为首次迁移源；真实 DSH 中设置通过 volatile Config + `configEditor` 写回。云密钥使用 owner-scoped credential record，UI 只读取描述状态。无 `configEditor` 的隔离测试仍保留文件兼容后端。

## 验收边界

- 后端完成：核心/宿主全量、真实 DSH 安装、新 Session 工具发现、真实 ComfyUI 完整链、独立复审与基线冻结。
- 前端完成：真实 Slot 渲染、主题/locale、交互闭环、错误与取消、无障碍和桌面 E2E。
- 前端验收不能替代后端验收；后端离线通过也不能替代前端真实渲染。
