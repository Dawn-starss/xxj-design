# 商品页设计增强模式

为商品页设计任务保留 DSH 标准模式全部工具与配置，并增加商品页设计师职责。

## 使用方式

安装 Host 插件后，任意兼容模式均可直接使用 xxj-design：

- 标准、PTC、Cordis 使用原生 `skill("product-page-designer")`；
- minimal 等模式使用 `load_product_page_designer`；
- 所有模式共享全局 15 个业务工具、Host service 和 TaskStore。

本 preset 是可选的“商品页设计”增强模式。它在标准编码助手 persona 后追加商品页设计指导，不删除标准 shell、文件、搜索、jobs、schedule、skills、goal、planning、compaction、delegation、web、office、ask-user、todo、present 或插件管理工具。

## 当前限制

- 本 preset 不包含独立 TaskStore 或第二套业务逻辑。
- 技能 canonical 文件由 Host 打包并全局注册，preset 不再维护副本。
- DSH preset 不支持继承；升级 DSH 后需对照标准插件清单回归。
- 动态提示词、自适应工作流与完整真实生产验收仍未完成。
