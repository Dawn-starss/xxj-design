# 商品页设计增强模式

这是 DSH 的可选 Agent preset，不复制 xxj-design 业务实现。它在 **DSH 标准模式完整插件清单与配置** 上增加商品页设计职责：

- 保留标准编码 persona、指令、时间上下文；
- 保留 shell、文件/搜索、jobs、schedule；
- 保留标准 skills、goal、planning、compaction；
- 保留 subagent、workflow/PTC、web、office；
- 保留 ask-user、todo、present、plugin-manager/market；
- 在标准 persona 后追加商品页设计、证据约束和 xxj-design 工作流。

## 插件不依赖本模式

`product-page-designer` 技能由 `dsh-xxj-design-host` 全局提供，15 个业务工具也由 Host 全局注册。标准、PTC、Cordis、minimal 等模式无需切换：

- 有 `skill` 工具的模式调用 `skill("product-page-designer")`；
- minimal 等没有 `skill` 工具的模式调用 `load_product_page_designer`；
- 所有模式共用同一 Host service 和 TaskStore。

本 preset 只是更专业的商品页工作入口，不是使用插件的前提。

## 安装与验证

通过 DSH 官方插件管理器安装 Host；如需增强模式，再安装本 bundle。新建 Session 后验证：

1. 标准工具与配置仍然存在；
2. 商品设计 persona 追加生效；
3. 原生 `skill` 可加载 Host 全局技能；
4. 15 个 xxj-design 业务工具和全局技能加载工具可见；
5. 正常、失败和取消路径符合声明。

DSH preset 不支持 `extends`，因此本 bundle 显式维护标准插件清单。DSH 升级后需对照新版标准 preset 做差异回归。旧 Session 保留启动时的 preset 修订，不能用旧 Session 证明新 preset 已生效。
