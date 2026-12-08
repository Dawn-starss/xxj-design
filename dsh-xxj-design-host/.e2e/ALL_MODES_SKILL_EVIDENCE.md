# 全模式技能与标准增强 preset 实施证据

日期：2026-12-08

## 目标

插件不得要求用户切换到“商品页设计”模式。任意兼容 DSH 模式都应能加载商品设计技能并使用完整业务链；“商品页设计”模式只作为标准模式的增强入口。

## 实现

- canonical `product-page-designer` 技能迁入 Host 包：`skills/product-page-designer/SKILL.md`。
- Host 通过 `ctx.skills.registerProvider()` 全局注册技能，所有 preset/Agent 继承。
- 新增唯一命名 `load_product_page_designer`，覆盖 minimal 等没有原生 `skill` 工具的模式。
- 标准、PTC、Cordis 继续使用各自原生 `skill`，Host 不注册第二个同名工具。
- Host 全局提示词提供商品任务路由；minimal 的 complete persona 会抑制该提示词，因此 fallback 工具描述也包含路由条件。
- `ask_agent_user_once` 与 `ctx.userQuestions` 保持原有全局能力，不新增重复提问工具。
- “商品页设计”preset 按 DSH 0.2.2-rc.5 官方标准清单完整复制工具与配置，仅追加商品设计 persona；不使用不存在的 `extends`。

## 已验证

1. Host 技能专项：6/6，0 fail、0 skip。
2. preset 契约：4/4，0 fail、0 skip。
3. Host 全量：194/194，0 fail、0 skip（`.e2e/native-regression/host-all-modes-full.log`）；复审修复后的最终回归见 `host-all-modes-final.log`。
4. `npm pack --dry-run --json`：Host 包含 `product-page-skill.js`、技能正文和参考文件；preset 不再包含技能副本。
5. 真实 DSH CLI `--profile web --patch ... --dump-config` 成功组合增强 preset，输出 1581 行；标准工具组、平台条件和配置均保留。
6. 与官方 `standard.patch.yml` 逐项比对：除 persona 增补与格式外，标准插件顺序、ID、名称和配置一致。
7. 技能 provider、加载工具与提示词 disposer 按逆序清理、幂等；注册失败回滚与取消/缺失失败关闭均有回归。
8. fallback 返回并渲染技能资源目录，正文按 DSH provider 契约剥离 frontmatter；独立复审 GO，无 P0/P1。
9. 核心首轮全量发现 1 个单进程测试隔离失败：此前方向测试留下默认图像 runtime， isolation 测试重配置前未清理。已在测试 helper 中显式 `disposeImageRuntime()`，未修改生产生命周期或放宽断言；定向 2/2 通过，最终全量见 `core-all-modes-final.log`。

证据：

- `native-regression/dsh-standard-reference.patch.yml`
- `native-regression/preset-all-modes-composed.yml`
- `native-regression/host-all-modes-pack.json`
- `native-regression/preset-all-modes-pack.json`
- `native-regression/host-all-modes-full.log`
- `native-regression/host-all-modes-final.log`

## 尚未覆盖

- DSH Desktop standard 模式真实模型调用原生 `skill("product-page-designer")`。
- DSH Desktop minimal 模式真实模型调用 `load_product_page_designer`。
- “商品页设计”增强 preset 的真实桌面工具保留与 persona 验收。
- 阶段 2 阻断问答、答案回写与两阶段重分析桌面 E2E。

以上必须以真实 DSH Desktop 和已配置模型复验，不能用本文件的离线结果替代。

## 最终回归与基线

- 核心 typecheck/build：通过。
- 核心全量：562/562，0 fail、0 skip（`native-regression/core-all-modes-final.log`）。
- Host 全量：194/194，0 fail、0 skip（`native-regression/host-all-modes-final.log`）。
- preset：4/4，0 fail、0 skip。
- 当前冻结清单：`D:/xxj-design/.handoff-final-backend-fixes-20261208.txt`；包含 local-only、Cordis disposer 与 runtime lease 修复。

## 桌面复验步骤

1. 通过官方插件管理器确认 Host 与 preset 已更新，重启 DSH Desktop，并新建 Session。
2. 在标准模式上传商品图，要求制作商品页素材；确认模型调用原生 `skill("product-page-designer")`，无需切换模式。
3. 在 minimal 模式新建 Session，重复请求；确认模型调用 `load_product_page_designer`。
4. 在“商品页设计”模式新建 Session，确认标准 shell、文件/搜索、jobs、schedule、skill、goal、planning、compaction、delegation、web、office、ask-user、todo、present 与插件管理工具仍可见。
5. 任选一个模式继续阶段 2：产生至少一个 blocking question，提交答案，明确执行两次 `analyze_agent_products`，最终到达 `sku-confirmation`。
6. 保存 Session 日志、任务状态与工具回执；任何模式缺少技能或标准工具均记为失败。
