# 阶段 0 对抗性审计与整改报告

- 日期：2026-12-02
- 范围：执行版阶段 0 脚手架、原方案阶段 0 定义/契约、三模式交互证据、Provider 能力矩阵、包分发与文档基线。
- 方式：独立只读子智能体 audit-stage0 对抗性审计；主智能体按 P0/P1/P2 整改后复验。
- 边界：未安装依赖、未云调用、未真实采集、未 commit；本报告不把脚手架完成外推为原方案全部真实业务验收完成。

## 六维审计

| 维度 | 要求 | 实现与证据 | 测试/运行 | 视觉 | 偏差与结论 |
| --- | --- | --- | --- | --- | --- |
| 要求 | 执行版阶段 0 需脚手架、核心契约、FakeProvider、纯本地闭环 | `src/core/**`、`src/providers/fakeProvider.ts`、`src/providers/registry.ts` 均存在 | `npm run check` 209/209；`npm run build` exit 0 | 不适用 | 执行版阶段 0 完成 |
| 要求 | 原阶段 0 需交互协议、三模式、交付物、事实/文案边界、Provider 矩阵 | 手册第 6.4 节与 README 已补逐 Provider 矩阵；CLI 支持 explore/production/refine | 三模式离线测试通过；本地 Sharp explore→refine 与 production 真实素材交互均已补 | 4 张 production 输出商品保真；白底角色仍为原图背景候选，需人工平台合规复核 | 原阶段 0 的定义/契约、矩阵与三模式真实交互已完成；不替代阶段 1–5 业务验收 |
| 实现 | Provider 能力需可横向核验 | README 与技术手册矩阵覆盖 Fake/Sharp/Comfy/Cloud-Seedream/Routed；代码契约与组合层预算/隐私/回退分工明确 | 能力字段由 Provider 测试覆盖 | 不适用 | 原 P1-2 已整改 |
| 实现 | 文档当前基线必须与代码一致 | 修正手册“插件尚未创建/尚未编码/12 测试/无 fetch”等过期陈述；12/12 与静态扫描明确标为历史快照 | 全仓检索无 207/207 残留 | 不适用 | 原 P1-1 已整改 |
| 测试 | 幂等键不得静默复用旧结果 | FakeProvider 以 canonical request fingerprint 校验同键请求 | 新增同键异请求拒绝测试，209/209 通过 | 不适用 | 原 P2-2 已整改 |
| 测试 | 分发包不得漏入口或使用陈旧 dist | `package.json` files/prepack；新增真实 `npm pack --json` 测试并触发 prepack build | tarball 含 root/tools/collection JS+d.ts，209/209 通过 | 不适用 | 原 P2-1 的打包内容回归已补；临时安装 smoke 仍未执行 |
| 运行 | 默认本地、零云调用 | Fake 默认注册表仅 fake；Sharp 路径 cloudCalls=0 | `.tmp-stage0-explore-01`、`.tmp-stage0-refine-01` 与 `.tmp-stage0-production-01` 实跑 | production 4/4 本地审查 passed | 通过 |
| 视觉 | 不用技术通过替代人工验收 | 证据文件保留 preflight needs-human/canAutoPublish=false | `.tmp-stage0-refine-01/stage0-refine-evidence.json` | 未宣称人工验收 | 边界正确 |

## 首轮审计发现

- P0：无。
- P1-1：技术手册当前事实基线自相矛盾且过期，可能误导后续模型。
- P1-2：原阶段 0 要求的逐 Provider 输出尺寸、成本/额度、隐私与失败回退没有完整矩阵。
- P2-1：包契约测试只检查 manifest 字符串与 src 导出，缺少真实 tarball 内容回归。
- P2-2：FakeProvider 仅以 idempotencyKey 缓存，同键不同 payload 会静默返回旧结果。

## 整改与复验

1. 技术手册重写当前事实基线，阶段 0 初版 12/12 与静态扫描标记为历史快照；回退声明改为“本地 Routed 显式回退，云 Provider 不静默回退”。
2. README 与技术手册新增逐 Provider 能力矩阵，明确尺寸由 AssetSpec 决定，额度/隐私/回退由组合层契约执行。
3. FakeProvider 增加 canonical request fingerprint；同键不同请求抛出 `FakeProvider idempotencyKey reused with a different request: <key>`。
4. 包契约测试执行真实 `npm pack --json --pack-destination <temp>`，触发 prepack build，并断言 dist root/tools/collection 的 JS 与 d.ts 均进入 tarball。
5. 复验：`npm run check && npm run build && git diff --check` exit 0；typecheck 通过，209/209 测试通过，0 fail/skip。
6. production 真实素材补证：使用源图 `.tmp-cloud-run-04-input/IMG_20261125_155843.jpg`（SHA-256 `062f73462e91e9357f1967f0a5866e1882cf29bf09d43213a0b5c11f180fd83b`），先运行同商品 explore 并获得 3 个方向候选，再显式选择 `direction_candidate_1bb47043e8aa55489c25`（`sharp-clean-editorial`）执行 production。`.tmp-stage0-production-01` 生成 4 个资产，attempts/successes/providerCalls=4、cloudCalls=0、reviewPassed=4/reviewFailed=0，preflight 为 needs-human/canAutoPublish=false。证据见 `.tmp-stage0-production-01/stage0-production-evidence.json`。

## 最终复审与 P1 证据修复

- audit-stage0 最终复审：无 P0，阶段 0 功能与契约退出条件满足；发现 1 项 P1，为 production 证据文件把旧版自身一并写入 files，导致自记录 SHA-256/bytes 与磁盘不一致。
- 根因与修复：新增可复现脚本 `scripts/stage0-production-evidence.mjs` 与 `npm run stage0-evidence`。脚本从 manifest、review、preflight 与源资产重建证据，明确排除证据自身、临时文件与 sidecar；写盘后生成独立 `stage0-production-evidence.json.sha256`，并执行内容与 sidecar 双重校验。
- 复验结果：`npm run stage0-evidence` 与 `npm run stage0-evidence -- --verify` 均 exit 0；证据文件 SHA-256 为 `c7527274d64028b8df8b51786442528c4f83f5accbf854899f8daa92b474c2e0`、3953 bytes，files 共 11 项，已不再包含证据文件自身。四个资产、manifest、prompt/audit、review、preflight 与视觉复核文档哈希均与磁盘一致。
- 结论：阶段 0 当前 P0=0、P1=0；剩余 P2 为 `npm run check` 会经打包测试重写 ignored dist，以及 tarball 临时安装 import smoke 未执行，均不阻断阶段 0 关闭。阶段 0 可关闭，但不外推为阶段 1–5 的真实业务、视觉或 DSH 宿主验收完成。
- 独立复审确认：audit-stage0 最终只读复审返回“P0=0、P1=0、无阻断项，Stage 0 可正式关闭”；证据 verify、四资产与控制文件哈希、sidecar、文档口径及白底边界均通过。

## 仍开放

- production 模式的真实素材交互已补齐；当前证据覆盖本地 Sharp 路径，不替代 ComfyUI、云 Provider 或 DSH 宿主端到端验收。
- tarball 临时安装后的 import smoke 未执行；当前回归覆盖真实打包、prepack 构建与入口文件存在性，独立审计此前已完成 dist runtime/type smoke。
- 阶段 0 完成不等于阶段 1–5 的真实视觉、采集或 DSH 宿主验收完成。
