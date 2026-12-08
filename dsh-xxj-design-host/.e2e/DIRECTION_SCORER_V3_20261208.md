# 方向评分器 version 3 校准与兼容验收

日期：2026-12-08

## 目标

修复 `edgeDensity` 量纲不一致导致的边缘项失效，同时保持 70/80 验收阈值不变，并保证 version 2 历史证据仍可复核。

## 修复内容

`image-runtime/operations/direction.ts`：

- `edgeDensity` 内部仍保留 0–255 梯度统计用于兼容；version 3 的 `rawMetrics.edgeDensity` 输出为 `edgeDensity / 255`，语义统一为 0–1 比率。
- `platformReadability` 的边缘项参考线从错误的 0.2 调整为 0.15。
- `soft-lifestyle` differentiation 的边缘项参考线从错误的 0.25 调整为 0.15。
- 修复展示指标复用 `roundScore` 导致大于 1 的指标被钳制为 1 的问题；version 3 使用独立的 `roundMetric`。
- 当前评分器版本升级为 3；version 2 的公式、原始指标与历史 rounding 仅用于旧证据复核。
- 70/80 阈值、商品保真公式、品牌匹配公式、构图公式均未改变。

## 真实样张校准数据

数据来自已完成 Demo：`.e2e/demo-2026-12-08T09-32-15-451Z`。

| 方向 | version 2 readability | version 3 readability | version 2 differentiation | version 3 differentiation |
| --- | --- | --- | --- | --- |
| sharp-clean-editorial | 71.78 | 77.61 | 87.47 | 87.47 |
| warm-editorial | 71.77 | 77.55 | 79.03 | 79.03 |
| soft-lifestyle | 71.67 | 77.45 | 35.27 | 43.92 |

真实样张的原始 `edgeDensity` 约 27.1～27.2，归一化后约 0.1063～0.1067，边缘项重新生效。

`soft-lifestyle` 在该真实样张上仍未达到 70，因为样张本身对比度高（contrast≈57.6），不符合该方向的柔和特征；这不再是公式量纲错误造成的结构性不可能。

## 反向验证

构造真正柔和、低边缘密度的样张（背景 `#F5EFE6`、商品 `#D8C3A5`、28×32）：

- `platformReadability`: 71.60
- `differentiation`: 78.02
- `edgeDensity`: 0.01405

证明 version 3 下 soft-lifestyle 可以合法通过。

## 历史证据兼容

对 Demo 中三张 version 2 真实样张逐条调用 `verifyAgentDirectionSampleScorerMetadata`：

- sharp-clean-editorial：通过
- warm-editorial：通过
- soft-lifestyle：通过

篡改 version 2 证据的版本号为 3 会被拒绝。

## 自动化验证

- `direction-sample-scorer.test.ts`：15/15
- `agent-direction-samples.test.ts`：22/22
- 核心 typecheck：通过
- 核心 build：通过
- Host 全量：206/206

## 结论

version 3 已修复 `edgeDensity` 量纲与展示指标钳制问题，边缘项重新参与评分；70/80 门槛未降低；version 2 历史证据保持可复核。
