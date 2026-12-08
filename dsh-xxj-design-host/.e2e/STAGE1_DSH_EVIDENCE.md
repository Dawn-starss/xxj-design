# 阶段 1：真实 DSH 宿主验收记录

日期：2026-12-07

## 验收环境

- DSH Desktop `0.2.2-rc.5`，Cordis `4.1.0`。
- 活动 desktop profile：`C:/Users/lenovo/.dsh/profiles/desktop`。
- 隔离 Web profile：`D:/xxj-design/dsh-xxj-design-host/.e2e/stage1-dsh-home/profiles/xxj-stage1`。
- 隔离 profile 仅用于真实工具链、提问和错误契约验收；模型为本地 mock，未调用真实云服务。
- 原始 `D:/dsh工作区` 项目未修改。

## 已通过

### 安装与组件加载

- 通过 DSH 官方插件管理器安装 Host bundle。
- Host 详情页显示 `xxj-design-host` 为“运行中”，GUI 路由 `/api/__dsh_xxj_design/gui?surface=sidebar` 已挂载。
- 通过官方插件管理器安装 preset；详情页显示 `preset-xxj-design` 为“运行中”。
- 活动 profile 的 `package.json` 包含 Host 与 preset bundle。

### 新 Session、persona、skill 与工具发现

真实 Session：`session-b847fd82-a053-459d-99db-bfaa1998fe3d`。

- `agent-preset/selected` 为 `xxj-design`。
- system message 包含商品页设计师 persona。
- `skill(product-page-designer)` 调用成功，基础目录为 `D:/xxj-design/dsh-xxj-design-preset/skills/product-page-designer`。
- 请求工具列表共 129 个，其中 14 个业务工具全部存在：
  `intake_agent_images`、`group_agent_images`、`analyze_agent_products`、`propose_agent_skus`、`confirm_agent_skus`、`sample_agent_directions`、`plan_agent_delivery`、`ask_agent_user_once`、`submit_agent_user_answers`、`start_agent_production`、`review_agent_assets`、`evaluate_agent_publish_readiness`、`complete_agent_production`、`package_agent_assets`。
- `ask_user_question` 可见。

### 真实 configEditor 写回

- 在真实 DSH Host GUI 中保存默认本地设置，界面显示“设置已保存 · 修订 1”。
- 活动 profile 的 `cordis.patch.yml` 随后出现 Host row，并包含：
  - `settingsRevision: 1`
  - `settingsInitialized: true`
  - `mode: local`
  - `selectedProvider: comfyui`
- DSH 自动重启后设置仍存在。

### 凭据提供方与活动宿主工具链

真实 DSH `@deepseek-ai/dsh-credentials-local` 提供方隔离生命周期测试通过：

- set/read；
- migrate 不覆盖现有记录；
- rotate；
- describe 不回显秘密；
- clear。

四个独立进程并发写入同一隔离凭据文件通过：每个进程的 migrate 均未覆盖其他进程刚写入的记录，最终仅保留一条合法记录。

隔离 Web profile 中，通过真实 DSH 工具调用 `xxj_stage1_credential_probe`：

- Session：`session-1a5b9283-666b-4f72-beca-b55ed8a4a122`。
- `tool/result.isError: false`。
- `setReadMatches=true`、`migrationPreserved=true`、`rotationChanged=true`、`cleared=true`、`descriptionsExcludeSecrets=true`。
- 最终凭据状态为 cleared。
- 脱敏结果保存在 `.e2e/stage1-host-probe/last-result.json`。

### 提问链路

隔离 Web profile 使用本地 mock 模型触发真实 `ask_user_question`：

- 提交推荐答案：Session `session-26652989-4484-4136-bfa8-79b20dfc9a62`，返回 `selected:["继续 (Recommended)"]`，`isError:false`。
- 跳过：Session `session-b612c61d-da1d-41ec-907c-269216350816`，返回空 selected，`isError:false`。
- 放弃整组问题：真实 Web 界面操作后正常结束，无回答卡片残留；该 UI 观察来自实际操作，不由 Session 日志单独证明。
- 停止生成：等待问题卡片时界面没有“停止生成”按钮，本次不计为通过。

### 工具错误契约

- Session `session-1406ded7-2385-4d29-9073-aad0b5116c6b` 调用 `intake_agent_images({})`。
- DSH 返回 `isError:true`，错误码为 `INVALID_INPUT`，`retryable:false`。
- 修复前真实宿主将 DSH 纯文本参数错误误判为 `INTERNAL_ERROR`；已在 `errors.js` 增加纯文本参数错误识别，并增加回归测试。
- Session `session-0798960b-862d-4cba-bb9f-92e0bbcbdae5` 调用内置 `ask_user_question({})`，DSH 返回 `ToolArgsError / INVALID_ARGS` 与纯文本错误，未进入业务执行。该工具由 DSH 内置提供，此结果不代表 Host finalizer 的输出；Host finalizer 对同类纯文本错误的归一化由离线回归覆盖。

### 标准 / PTC / Cordis 三模式矩阵

隔离 Web profile 的标准、PTC、Cordis 三个 preset 均加入同一 Host 与探针：

- 标准模式：Session `session-7cfd2242-63dc-443b-8e5b-c1253c0fad04`，直接发现并调用探针，`isError:false`。
- PTC 模式：Session `session-bb36cb0f-05f4-4bbc-a1a8-0dbc422b950b`，模型侧仅暴露 `run_code`；通过 `tools.xxj_stage1_credential_probe({})` 嵌套调用成功，`isError:false`。
- Cordis（创造模式）：Session `session-cb67f060-5dfc-4547-8718-f37bc6ba069d`，直接发现并调用探针，`isError:false`。

### 临时探针销毁

- 通过官方插件管理器卸载 desktop profile 中的临时探针。
- 卸载后 `package.json` 中探针 dependency 与 bundle 条目均为空。
- Host 与 preset 保留。

### 离线回归

- Host：144/144，0 skip（`D:/xxj-design/host-stage1-full.log`）。
- Preset：3/3，0 skip。
- 核心全量：538/538，0 skip（`D:/xxj-design/host-stage1-core-full.log`）。
- 核心 typecheck：通过。
- 阶段 1 探针测试：4/4，0 skip。
- 错误契约与探针联合测试：13/13，0 skip（`D:/xxj-design/host-stage1-error-probe.log`）。

## 独立复审与基线

- 独立复审：错误修复 GO；阶段 1 可在明确边界下收口。
- 复审发现的 finalizer 纯文本 `ToolArgsError` P1 已修复，并增加精确回归。
- 阶段 1 基线：`D:/xxj-design/.handoff-stage1-baseline-20261207.txt`，491 个文件，测后零漂移。

## 尚未完成 / 不计为通过

- 标准、PTC、Cordis 三种模式的同一套 14 工具逐模式调用矩阵尚未完整执行。
- 提问等待阶段的“停止生成”按钮不存在；DSH 对应操作是“放弃整组问题”，该路径已验证。模型生成中的停止路径未单独验证。
- 真实 ComfyUI、cloud-only、云端 Provider 与 mixed E2E 未执行。
- 上述未完成项不标记为阶段 1 验收通过。
