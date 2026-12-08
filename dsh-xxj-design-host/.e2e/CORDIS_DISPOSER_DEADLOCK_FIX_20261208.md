# Cordis disposer 自死锁修复

日期：2026-12-08

## 现象

安装 xxj-design Host 后，DSH 插件管理器无法停用、启用或安装其他插件。官方 UI 点击 Host 停用后一直显示“正在应用”，操作日志停在 `started`，随后变为 `unknown`。

## 根因

Cordis 4.1.0 的 `ctx.effect()` disposer 是 callable thenable：

```ts
wrapper.then = async (onFulfilled, onRejected) => {
  return Promise.resolve(task)
    .then(() => disposeAsync)
    .then(onFulfilled, onRejected)
}
```

Host 原先使用：

```js
const result = await ctx.tools.register(definition)
```

这会把 disposer 当作 Promise 等待，从而触发 `.then()` 并立即注销刚注册的工具。停用时，Host 的 disposer 又 `await` 同一个 effect disposer；此时 Cordis 正在等待 Host disposer 完成，形成自死锁。插件管理器在 HMR reconciliation 期间持有 profile `package.json` 写锁，因此一个 Host 卸载卡死会阻断后续所有插件操作。

现有 mock 测试只返回普通函数，未模拟 `.then()`，所以没有提前发现。

## 修复

新增 `lifecycle.js`：

- `resolveDisposer()` 只接受同步返回的 callable disposer，绝不把 Cordis disposer 放入 Promise。
- `invokeDisposer()` 同步调用 disposer；只有普通异步 disposer 的返回值才被 await。
- `invokeRegistration()` 统一工具、技能 provider、提示词和 GUI 路由的清理路径。

修改：

- `host.js`：工具注册不再 `await` disposer；清理统一走生命周期 helper。
- `product-page-skill.js`：技能工具注册与 provider/prompt/tool 逆序清理不再触发 thenable。
- `index.js`：`ctx.provide()` disposer 同步保存，清理不等待 Cordis effect completion。
- `client/gui-server.js`：14 条 exact Fetch route 的注册与清理使用相同安全语义。

## 回归

- `tests/lifecycle.test.mjs`：6/6，包含真实 Cordis 4.1.0 effect disposer 行为。
- Host Cordis 生命周期专项：5/5。
- GUI service + lifecycle：33/33。
- 独立复审追加发现并修复图像 runtime lease 被同名 `close` 遮蔽、从未释放的 P2；新增引用计数回归，清理后恢复到初始值且幂等。
- 新回归证明：
  - 注册后 16 个工具全部保持活跃；
  -  disposer 的 `.then()` 不会被注册/清理流程触发；
  - 停用按逆序释放且幂等；
  - 后续注册失败会回滚已有效果；
  - 普通异步清理仍被等待。
- Host 全量结果见 `native-regression/host-final-lifecycle-and-local-only.log`，205/205，0 fail、0 skip。
- 当前基线：`D:/xxj-design/.handoff-final-backend-fixes-20261208.txt`。
- 独立复审：GO，P0=0、P1=0；上述 lease P2 已关闭。
- 真实 Cordis 4.1.0 完整组合复现：实际 Host、ToolsService、SkillRegistry、SystemPrompt、HostConnectionService、AgentPresetRegistry、createScope、Loader 与 standard 根服务全部加载；preset 32 个子插件均处于 ACTIVE。完整 preset 卸载 4–6 ms，Host 在两种顺序下卸载 1–3 ms，preset fiber 销毁约 6 ms，Loader 移除 preset 行约 6 ms，readPluginInventory 正常返回，未复现死锁。

## 真实桌面恢复结果（2026-12-08）

首次修复后点击开关仍转圈，随后报错：

```text
停用失败：atomic-write: timed out waiting for the writer lock at
C:\Users\lenovo\.dsh\profiles\desktop\package.json.lock
```

现场发现 `package.json.lock` 存在但内容为空，修改时间为 2026-12-07 22:13，已超过四小时。DSH 锁协议要求文件内容为持有者 PID；空锁无法判定存活，也不会被正常释放。确认没有运行中的 pnpm/插件安装进程后，仅删除该可证明为空的陈旧锁，未修改 profile 配置或其他锁。

随后发现旧 DSH 仅关闭了窗口，宿主与子进程仍在运行。完全结束残余进程并重新启动 Desktop 后，按官方插件管理器执行：

| 操作 | 结果 | 耗时 |
| --- | --- | --- |
| preset 停用 | `applied` | 约 1.1 秒 |
| preset 启用 | `applied` | 约 1.1 秒 |
| Host 停用 | `applied` | 约 2.1 秒 |
| Host 启用 | `applied` | 约 2.2 秒 |

四次操作均正常释放 `package.json.lock`，未再出现转圈或 120 秒超时。官方插件管理器还成功安装 `dsh-image-gen@0.12.7`，约 9.4 秒后返回 `application:"applied"`，证明其他插件安装链路也已恢复。官方 CLI 另外完成本地探针插件的安装与移除，分别约 2.7 秒和 0.7 秒；探针依赖已从活动 profile 移除。

同轮官方插件管理器启用 `@deepseek-ai/dsh-experimental-inspector-profile` 返回 `application:"failed"`、`errorCode:"operation-error"`，但操作在约 2 秒内正常结算并释放锁；其停用返回 `applied`。这是该官方插件自身的启用错误，不是 xxj-design 造成的 HMR 卡死。

恢复边界：

- 代码修复不会自动清除旧进程内已卡死的 HMR 操作，必须完全退出并重启 DSH Desktop。
- 不得删除非空锁或运行中锁；本案例只处理了内容为空且无活动包管理进程的陈旧锁。
- 会话、任务与 profile 业务配置均未删除；xxj-design Host 与 preset 最终保持启用。
