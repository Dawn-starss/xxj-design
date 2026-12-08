# 文件生命周期与归档清单

> 更新日期：2026-12-07
> 适用范围：`dsh-xxj-design` 与 `dsh-xxj-design-host`
> 原则：当前源码、契约、测试、当前基线、历史交接快照与冻结 GUI 不删除；过时证据只归档，不销毁；任何归档都不代表当前验收通过。

## 1. 当前活跃文件（继续开发必读）

### 1.1 交接与规范

| 文件 | 用途 | 处理建议 |
| --- | --- | --- |
| `BACKEND_HANDOFF.md` | 后端 Agent 主交接文档，13 节格式 | 保留并随后端进展更新 |
| `HANDOFF.md` | 历史交接快照 | 保持原样，不修改、不删除 |
| `README.md` | 项目说明、能力矩阵、历史证据入口 | 保留；历史证据需标注时点 |
| `SKILL.md` | DSH Agent 工作流与工具说明 | 保留并随工具契约更新 |
| `docs/TECHNICAL_MANUAL.md` | 详细技术手册 | 保留并作为当前技术权威 |
| `docs/FILE_LIFECYCLE.md` | 本文，文件分类与归档索引 | 保留 |

### 1.2 当前基线文件

以下文件位于 `D:/dsh工作区/`，当前文档仍有引用，暂留根目录：

| 文件 | 用途 |
| --- | --- |
| `.handoff-final-baseline-78.txt` / `.sha256` | 3A/3B 完成时点的 78 文件基线 |
| `.handoff-final-dist-sha256-readiness.txt` / `.sha256` | 3A/3B dist 哈希清单 |
| `.handoff-delivery-package-scope.md` | 3C directory-only 范围与验收口径 |
| `.handoff-delivery-package-baseline.txt` / `.sha256` | 3C 起点 13 文件基线 |

注意：3C 修复后文件已漂移，以上清单只用于追溯，不代表当前树零漂移。最终仍需重冻新基线。

### 1.3 后端源码与测试

- `src/**`：当前核心源码，全部保留。
- `tests/**`：当前回归与契约测试，全部保留。
- `scripts/**`：当前 CLI、回归与证据脚本，保留。
- `fixtures/**`：固定测试素材，保留。
- `src/agent/packageZip.ts`：新交付链不再输出 ZIP，但旧 ZIP 兼容 API 与测试仍引用，保留。
- `src/evaluation/contactSheet.ts`：仍作为公开工具与独立测试存在，保留；不得误删为“无用文件”。

### 1.4 宿主后端

- `dsh-xxj-design-host/host.js`
- `dsh-xxj-design-host/index.js`
- `dsh-xxj-design-host/package.json`
- `dsh-xxj-design-host/cordis.patch.yml`
- `dsh-xxj-design-host/tests/host-*.test.mjs`
- `dsh-xxj-design-host/tests/real-comfy-e2e.mjs`

以上均为当前后端验收或真实 E2E 入口，保留。

## 2. 冻结文件（本轮不修改）

用户已取消本轮 GUI 制作，以下文件只保留历史兼容，不作为当前后端开发修改对象：

| 文件/目录 | 状态 |
| --- | --- |
| `dsh-xxj-design-host/client/` | 冻结 |
| `dsh-xxj-design-host/client.js` | 冻结 |
| `dsh-xxj-design-host/gui.html`（实际位于 `client/gui.html`） | 冻结 |
| `dsh-xxj-design-host/gui-service.js` | 冻结 |
| `dsh-xxj-design-host/gui-detail.js` | 冻结 |
| `dsh-xxj-design-host/gui-task-upload.js` | 冻结 |
| `dsh-xxj-design-host/tests/gui-*.test.mjs` | 冻结回归，仅作历史兼容 |
| `dsh-xxj-design-host/tests/create-view.test.mjs` | 冻结回归 |
| `dsh-xxj-design-host/tests/ui-core.test.mjs` | 冻结回归 |

未来前端 Agent 可读取这些文件作为历史参考，但不得绕过后端工具、TaskStore、签名、revision、readiness、review 与 package 门禁另建状态源。

## 3. 已归档文件（不再位于当前工作路径）

归档根目录：

```text
D:/dsh工作区/.archive/dsh-xxj-design/
```

### 3.1 历史 handoff 与基线

已从 `D:/dsh工作区/` 移入：

```text
.archive/dsh-xxj-design/handoff/
```

| 文件 | 归档原因 |
| --- | --- |
| `.handoff-final-baseline-36.txt` | 已被后续 40/43/45/51/65/73/78 基线取代 |
| `.handoff-final-baseline-40.txt` | 历史阶段基线 |
| `.handoff-final-baseline-43.txt` | 历史阶段基线 |
| `.handoff-final-baseline-45-pre-guide.txt` | 历史阶段基线 |
| `.handoff-final-baseline-45.txt` | 历史阶段基线 |
| `.handoff-final-baseline-50.txt` | 历史阶段基线 |
| `.handoff-final-baseline-51.txt` | 历史阶段基线 |
| `.handoff-final-baseline-65.txt` | 学习闭环完成时点，已被 73/78 取代 |
| `.handoff-final-baseline-73.txt` / `.sha256` | SKU 完成时点，已被 78 取代 |
| `.handoff-final-dist-sha256-sku.txt` / `.sha256` | SKU dist 清单，已被 readiness dist 清单取代 |
| `.handoff-final-dist-sha256.txt` | 更早 dist 清单 |
| `.handoff-review-revision-baseline.txt` / `.sha256` | 3B 起点基线，已被 3B 完成时点取代 |
| `.handoff-review-revision-scope.md` | 3B 历史范围文档，当前事实以技术手册第 25 节为准 |

### 3.2 临时运行文件

已从 `dsh-xxj-design/` 根目录移入：

```text
.archive/dsh-xxj-design/temp/
```

| 文件 | 归档原因 |
| --- | --- |
| `.tmp-cloud-run-03-input.json` | 历史云运行输入，不属于源码或当前回归 |
| `.tmp-cloud-run-04-input.json` | 历史云运行输入，不属于源码或当前回归 |
| `.tmp-stage0-evidence.mjs` | 阶段 0 临时证据脚本 |
| `.tmp-stage0-production-evidence.mjs` | 阶段 0 临时生产证据脚本 |
| `.tmp-stage0-refine-run.mjs` | 阶段 0 临时 refine 脚本 |

这些文件已被 `.gitignore` 的 `.tmp*` 规则忽略；归档后不进入当前开发路径。

## 4. 历史文档（保留但不再作为当前验收依据）

| 文件 | 当前用途 |
| --- | --- |
| `docs/stage0-audit-2026-12-02.md` | 阶段 0 历史审计与整改记录 |
| `docs/visual-audit-2026-12-02.md` | 2026-12-02 视觉审计快照；其中阶段 3.2 已被用户判定不通过 |
| `docs/qianniu-publish-page-walkthrough-2026-12-01.md` | 淘宝发布页只读走查，仍可作为类目/字段设计参考，但不代表当前平台真实状态 |

这些文档保留在 `docs/`，因为 README 仍有引用，且具有历史追溯价值。后续如不再需要，可先更新引用，再移入 `docs/archive/`。

## 5. 后续可考虑删除/进一步归档的对象

以下对象当前未发现必须立即删除的理由，建议等 3C 最终基线冻结后再处理：

| 对象 | 建议 | 前提 |
| --- | --- | --- |
| 旧 ZIP helper 与 ZIP 单测 | 暂保留 | 旧包兼容 API 与 package-contract 仍引用 |
| `src/evaluation/contactSheet.ts` | 暂保留 | 仍从 `src/index.ts` 公开导出，且有独立测试 |
| GUI 代码与 GUI 测试 | 冻结保留 | 未来前端 Agent 可能参考；用户未要求删除 |
| 历史 `.tmp-*` 运行产物 | 已归档，可长期保留 | 不进入当前交付链 |
| 旧 handoff 基线 | 已归档，可长期保留 | 用于审计追溯，不再进入当前开发路径 |

## 6. 归档与清理规则

1. 当前源码、测试、契约、当前基线、`HANDOFF.md` 与冻结 GUI 不删除。
2. 过时文件优先归档，不直接销毁。
3. 移动前必须确认源路径与目标路径，目标已存在时禁止覆盖。
4. 归档不改变文件内容，不把历史 GO 升级为当前 GO。
5. 任何当前文档引用变化必须同步更新；`HANDOFF.md` 保持原样。
6. 3C 最终基线冻结后，应重新盘点本清单并记录新的 manifest 路径。
