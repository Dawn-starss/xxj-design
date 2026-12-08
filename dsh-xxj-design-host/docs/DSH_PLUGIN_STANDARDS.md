# DSH 官方插件开发规范（后端适用基线）

适用版本：本机 DSH `0.2.2-rc.5` / Cordis `4.1.0`。依据：官方 Cordis 教程、本地 `dsh-plugin-handbook` 与已安装运行时源码。安装或运行时以 `cordis_inspect_query` 和 owning package README/source 为准。

## 1. Bundle 与入口

- 一个插件 bundle 至少包含 `package.json`、`cordis.patch.yml` 与 Host/Client 入口。
- `package.json` 使用 ESM，声明 `dsh.bundle.patch`，`files` 覆盖入口、patch、locale、icon 和详情文档。
- Host 入口二选一：函数式 `apply(ctx, config)` 或默认 Service 类，不混用。
- patch 插入具名 Loader row；覆盖已有 row 会替换完整 `config`，必须重述所有字段。
- 通过 `plugin_manager` 的 `install_bundle` 安装，不手改活动 profile，不在 profile 目录执行包管理。
- 插件替换后重启并新建 Session 验证；旧 Session 保留旧修订。

## 2. 配置与密钥

- 使用 `@deepseek-ai/schemastery` 声明 `Config`。
- 普通配置变化通常重启插件；`.volatile()` 字段运行中更新，通过 `.get()` 读取。
- 插件自己的配置只能通过 `ctx.configEditor.edit(ctx.fiber.entry, fn)` 写回；回调返回完整候选配置。
- API Key、Token、grant 只走 `ctx.credentials`；UI 只能 `describe` / `describeRecord`，不能回显秘密。
- 记录型凭据使用 `credentialKey(scope,id)` 与 `modifyRecord()` 的串行化 read-modify-write。
- 不把秘密写入普通配置、locale、日志、工具输出或交接文档。

## 3. 工具

- 工具是模型接口，描述必须说明用途、时机、限制、输入边界和失败语义。
- `defineTool` 使用参数 DSL；也可直接注册完整 `ToolDefinition` 与受支持的原始 JSON Schema。
- DSH 0.2.2-rc.5 的受支持 Schema 关键字有限；`pattern`、`minimum`、`minItems`、`maxItems`、对象型 `additionalProperties` 不受支持。
- 不受支持的约束必须保留在执行层，使用 Zod/业务校验；不得以删除校验换取注册成功。
- 输出必须有 Schema 与 renderer；错误应使用声明的错误联合或稳定错误码，不泄露堆栈、秘密或内部路径。
- `isConcurrencySafe` 未声明时按串行处理；只有证明无共享状态竞争的工具才允许并行。
- `timeoutMs` 只是声明；真实超时依赖 `dsh-tool-call-timeout-policy`。
- 必须观察 `exec.signal`，覆盖执行前、执行后、Provider 调用和清理路径；取消不是成功。
- 不假设 `tools/pre-execute` 可以改写参数；业务约束仍在 `execute` 中检查。

## 4. 生命周期

- `ctx.tools.register()`、`ctx.slots.register()`、事件监听和 `ctx.provide()` 返回的 disposer 由 Cordis effect 管理。
- 跨上下文注册（例如 `agent.ctx`）必须同时由插件自己的 effect 持有 disposer。
- 逆序清理；异步 disposer 必须 await；失败不能吞掉，应聚合主因与清理错误并允许重试。
- Cordis 4.x `ctx.effect()` 返回 callable thenable disposer，其 `.then()` 会执行销毁。注册 API 返回该 disposer 时必须同步保存，不能 `await` 它；在 owning fiber 的 disposer 内也不能等待 effect 的 thenable completion，否则会等待外层 unload 自身。普通异步清理函数仍应 await。
- 服务在依赖方卸载完成前保留实现；不要把全局单例当跨会话业务状态源。
- Session log 是模型可见事实源；插件内存是派生缓存。领域 TaskStore 可作为私有业务存储，但不能绕过 Session 日志伪造模型可见事件。

## 5. Prompt、Preset、Skill 与 UI

- 系统提示词使用 `ctx.systemPrompt.section()`；per-agent 上下文使用 `agent.inject()`。
- Preset 是 `@deepseek-ai/dsh-agent-preset` 的声明式子插件列表。
- `dsh-persona` 只在 preset/Agent scope 使用；`complete:true` 会屏蔽其他系统提示词，应谨慎。
- Skill provider 使用 `ctx.skills.registerProvider()`；本地 skill 可由 `dsh-skill-filesystem` 发现。
- 顶层 Host bundle 的 provider 注册进入全局层，所有 preset/Agent 自动继承；preset 内注册只在该 preset 生效。
- 不重复全局注册通用 `skill` 工具与 preset 版本竞争；模式缺少加载工具时使用唯一命名 fallback，并通过 `ctx.skills.get(name, { cwd, signal, scope })` 读取。
- Skill 文件为 `<root>/<name>/SKILL.md` 或 `<root>/<name>.md`，不递归发现嵌套 `SKILL.md`。
- 名称使用 kebab-case，`description` 必填；正文按需加载。
- Client UI 使用 Host 提供的 React、真实 Slot 与 `--dsw-alias-*` token；不使用 iframe、不直接 append DOM、不直接 import DSH Client npm 包。
- 用户动作在 Host service 中实现一次，UI 与 Agent 工具共用；授权、确认和回答保持用户专属。

## 6. 验收

1. bundle 与 row 存在且 enabled；
2. `fiberPhase` 正常，区分 applied / restart-required / failed / overridden；
3. Config 与 Tool Schema 对当前 Agent 可见；
4. 新 Session 验证正常、错误、取消和销毁路径；
5. 替换包后重启复验；
6. UI 在真实登录页面验证 Slot、主题、locale 与控制台；
7. 静态检查、隔离测试、真实宿主 E2E 与人工视觉验收分列，不互相替代。
