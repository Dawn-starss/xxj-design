# 阶段 2：AI 商品理解后端验收记录

日期：2026-12-07

## 验收口径

本记录只证明代码、离线回归、真实 Host 包装器与 mock DSH 服务之间的契约。**没有调用真实视觉模型，没有完成阶段 2 真实视觉 E2E。** 原始 `D:/dsh工作区` 未修改。

## 已实现

- schema 14：用户需求、商品观察、事实、分组、冲突、问题、模型来源、源图哈希与答案 revision。
- `update_agent_requirements` 与授权门禁；第 15 个 Host 工具。
- 当前 DSH 会话视觉适配器：复用 `exec.agent` 模型选择、`ctx.llm`、`ctx.attachments`；不接触密钥，不自动切换 Provider。
- 授权后才允许云处理；纯文本模型、服务缺失、异常流结束、无效 JSON、超限输出、图片哈希不符均失败关闭。
- 自动分组与显式分组共享完整分区校验。
- 同组图片证据、用户答案证据、事实置信度与敏感声明门禁。
- 重复组/身份冲突形成建议；提交态拒绝 `duplicateOf` / `exclude-duplicate`，必须显式重新分组。
- 最多三个阻断问题聚合；答案不可覆盖；答案后第一次调用登记重分析，第二次执行。
- 理解历史不可变，历史答案 revision 严格增长。
- 视觉调用前后复验原图与私有快照；返回后取消不提交。
- v13→v14 显式迁移，保留 revision、转换历史、交付包与学习回执，不伪造理解证据。

## 回归结果

| 范围 | 结果 | 证据 |
| --- | --- | --- |
| 核心全量 | 549/549，0 skip | `D:/xxj-design/stage2-core-full.log` |
| 核心 typecheck/build | 通过 | 当前构建日志与 `dist/` |
| Host 全量 | 170/170，0 skip | `D:/xxj-design/stage2-host-full.log` |
| 视觉适配器 | 25/25，0 skip | `tests/vision-understanding.test.mjs` |
| preset | 3/3，0 skip | 当前命令输出 |
| 阶段 2 迁移/理解聚焦 | 38/38，0 skip | `D:/xxj-design/stage2-final-focused.log` |
| Host 注册与完整包装器闭环 | 25/25，0 skip | `D:/xxj-design/stage2-host-registration.log` |

完整 Host 包装器测试使用 mock `ctx.llm` / `ctx.attachments`，覆盖：

`update_agent_requirements → analyze_agent_products → ask_agent_user_once → submit_agent_user_answers → 重分析登记 → 重分析完成`

并断言工具结果不含源图路径、快照路径或存储密钥。

## 独立复审

- 第一轮发现：视觉调用后快照复验缺失、直接状态 API 绕过重分析、重复组未真正排除、无效授权测试、Host 缺 v13 迁移入口。
- 第二轮发现：适配器返回后取消仍可能提交。
- 上述 P1 均已修复并增加回归。
- 最终只读复审：**GO，无剩余 P0/P1**。

## 尚未验收

- 真实视觉模型选择、图片输入、结构化输出质量与完整理解链 E2E。
- 真实 DSH Desktop Session 已使用当前真实模型发现全部 15 个工具，并成功执行 intake、分组和需求记录；完整理解/提问/重分析链被 DSH Sharp 原生模块加载失败阻塞，见 `STAGE2_DESKTOP_EVIDENCE.md`。后续不再以 Web/mock 替代桌面验收。
- 真实 ComfyUI、cloud-only、云端 Provider 与互补型 mixed。
- 阶段 3 动态方向/提示词、预处理流水线与自适应工作流。
- 前端阶段与可选 ZCode 适配。
