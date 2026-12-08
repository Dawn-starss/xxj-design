# 阶段 1 / 3.1 / 3.2 视觉审计与人工复核请求

- 审计日期：2026-12-02
- 审计方式：只读使用现有最新产物，未重新生成、未新增云调用、未安装依赖、未修改原图。
- 结论边界：本文记录助手逐图核验与技术证据盘点，不等于用户正式视觉验收；生成报告中的 `needs-human` 保持原样。

复核入口：

- 阶段 1 production：[联系表](<.tmp-visual-review-2026-12-02/stage1-production-contact.jpg>) · [视觉复核说明](<.tmp-stage0-production-01/stage0-production-visual-review.md>) · [main-square](<.tmp-stage0-production-01/assets/asset_22bc72accdac8ad827a9.png>) · [main-portrait](<.tmp-stage0-production-01/assets/asset_c467b4f8af7fe6052626.png>) · [white-background](<.tmp-stage0-production-01/assets/asset_ed66ed2fa7c5cc46e05c.png>) · [detail-story](<.tmp-stage0-production-01/assets/asset_f53b9d1f67e288059481.png>)
- 阶段 3.1：[保真报告](<.tmp-fidelity-run/fidelity-report.md>) · [发夹联系表](<.tmp-fidelity-run/hair-clip/hair-clip-contact.jpg>) · [珍珠手链联系表](<.tmp-fidelity-run/pearl-bracelet/pearl-bracelet-contact.jpg>) · [青椒联系表](<.tmp-fidelity-run/green-pepper-fallback/green-pepper-fallback-contact.jpg>)
- 阶段 3.2：[场景报告](<.tmp-scene-run-23/scene-report.md>) · [场景联系表](<.tmp-scene-run-23/scene-contact.jpg>)

## 1. 结论摘要

| 阶段 | 技术证据 | 助手视觉核验 | 当前结论 |
| --- | --- | --- | --- |
| 阶段 1 最小垂直闭环 | 同商品 explore 产生 3 个方向；production 显式选择 `sharp-clean-editorial`；4/4 本地审查通过；cloudCalls=0 | 一对千鸟格发夹数量、轮廓、米棕配色、褶边与粉色水晶装饰保持；三张非白底素材构图与中文叠加正常 | 技术链路成立；正式人工验收待用户确认；白底合规仍开放 |
| 阶段 3.1 多类目保真 | hair-clip、pearl-bracelet、green-pepper-fallback 三用例各 4/4；ComfyUI 9 次 + Sharp 3 次；cloudCalls=0；汇总 3 needs-human | 发夹一对、珍珠手链单条、青椒整箱均保持；中文标题由本地 Sharp 叠加；未观察到额外或重复商品 | 本地检查通过；正式人工验收待用户确认 |
| 阶段 3.2 多场景创意变体 | run23：5 素材/4 场景/3 方向；reviewPassed=5/reviewFailed=0；attempts=successes=providerCalls=5；cloudCalls=0；manifest schemaVersion=5 | 珍珠与金色链节保真、中文正常；浅灰摄影台与暖米色亚麻可辨；接触阴影存在；main-square/detail-facts 与 main-portrait/detail-story 的视觉区分仍有限 | 当前融合参数下的真实视觉证据已建立；正式美学验收待用户确认；白底合规仍开放 |

## 2. 阶段 1：同商品 Sharp 垂直闭环

证据目录：`.tmp-stage0-production-01/`

- 源图：`.tmp-cloud-run-04-input/IMG_20261125_155843.jpg`
- 源图 SHA-256：`062f73462e91e9357f1967f0a5866e1882cf29bf09d43213a0b5c11f180fd83b`
- explore 候选：3 个
- 显式选择：`direction_candidate_1bb47043e8aa55489c25`（`sharp-clean-editorial`）
- production：4 资产，attempts/successes/providerCalls=4，cloudCalls=0，reviewPassed=4/reviewFailed=0
- preflight：`needs-human`，`canAutoPublish=false`
- manifest SHA-256：`382296c6995ee8586f9e0f1c4a3926b16c182650fa82d07a0dc01042b69bddee`

逐图核验：

- `asset_22bc72accdac8ad827a9`（main-square）：一对千鸟格发夹、米棕配色、褶边与粉色水晶装饰保持，构图完整。
- `asset_c467b4f8af7fe6052626`（main-portrait）：商品数量与主要纹理保持，纵向构图完整。
- `asset_f53b9d1f67e288059481`（detail-story）：商品与细节保持，中文标题/副文案由本地 Sharp 叠加。
- `asset_ed66ed2fa7c5cc46e05c`（white-background）：文件名虽为 white-background，视觉上仍保留源图蓝灰背景，不是纯白画布；只能作为平台白底合规人工复核候选，不能据此认定已合规。

结论：阶段 1 的上传、理解、三方向、显式选择、4 素材生产与本地审查链已有真实交互证据；商品保真未见阻断问题。正式视觉接受与白底平台合规仍需用户确认。

## 3. 阶段 3.1：真实多类目商品保真

证据目录：`.tmp-fidelity-run/`

| 用例 | 技术结果 | 助手核验 | 人工状态 |
| --- | --- | --- | --- |
| hair-clip | 4/4；ComfyUI 3 + Sharp 1；cloudCalls=0 | 保持一对共两只米色蝴蝶结发夹，未观察到额外或重复商品；中文本地叠加 | pending |
| pearl-bracelet | 4/4；ComfyUI 3 + Sharp 1；cloudCalls=0 | 保持单条珍珠手链、白色珍珠与金色延长链；中文本地叠加 | pending |
| green-pepper-fallback | 4/4；ComfyUI 3 + Sharp 1；cloudCalls=0 | 保持一整箱青椒与木箱场景，不会被误报为配件；中文本地叠加 | pending |

汇总报告仍为 `0 passed / 0 failed / 3 needs-human`。`needs-human` 表示尚未提交正式人工复核，不是技术失败。三张白底角色仍保留原背景，平台合规需要单独判断，不能用文件名或四角检查替代抠图验收。

结论：三类真实商品的本地保真证据完整，助手未观察到阻断性数量、轮廓、颜色或材质偏差；正式多类目保真验收待用户确认。

## 4. 阶段 3.2：run23 多场景真实视觉回归

证据目录：`.tmp-scene-run-23/`

- 源图：`fixtures/pearl-bracelet-source.jpg`
- 源图 SHA-256：`ed5d12b03aebeaa97d1b4ac31edc06a9b436bde964ff76f7ea2ba7588a0e0fcd`
- 素材：5（4 个 ComfyUI 场景 + 1 个 Sharp 白底）
- 场景方向：`neutral-studio`、`soft-lifestyle`、`warm-linen`
- 用量：attempts=successes=providerCalls=5，cloudCalls=0
- 本地审查：reviewPassed=5/reviewFailed=0
- 报告：`localStatus=passed`，`visualReview=needs-human`

逐图核验：

- `asset_ee1f40258f9785c144af`（main-square / neutral-studio）：浅灰摄影台，珍珠与金色链节保真，中文正常，接触阴影可见。
- `asset_ec79559a812ebb301ad7`（main-portrait / warm-linen）：暖米色亚麻，商品保真，中文正常；与 detail-story 的视觉区分仍有限。
- `asset_d2d8c3b607f005e49bac`（detail-story / soft-lifestyle）：暖米色背景，商品保真，中文正常；与 main-portrait 的构图差异不足以形成强场景区分。
- `asset_7e30a7118a1d998eb8b3`（detail-facts / neutral-studio）：中性灰背景，商品保真，中文正常；与 main-square 的视觉区分仍有限。
- `asset_4116bebe7ceadf140511`（white-background）：Sharp 800×800，未分割，仍带源图背景，需人工平台合规复核。

历史边界：run15 的贴图感已被用户否定；run17–run22 依次定位并处理白色残影、重打光、边缘羽化与背景纹理权重。全图 VAEEncode 原型能改善背景与光照，但会改写商品身份和结构，已否定；生产继续保留原商品层回贴。run23 是当前融合参数下的最新真实证据，不能沿用 run15 或单次技术通过替代美学验收。

## 5. 请用户确认的最小复核项

1. 阶段 1 四张 Sharp production 素材的商品保真与构图是否可接受？
2. 阶段 3.1 三类商品（发夹、珍珠手链、青椒）的数量、轮廓、材质与场景是否可接受？
3. 阶段 3.2 run23 四张场景图的商品保真、背景融合与中文排版是否可接受？是否接受 main-square/detail-facts、main-portrait/detail-story 之间有限的场景区分？
4. 白底素材仍保留原背景且未做商品分割，是否暂不作为平台合规白底图验收，只保留为待处理候选？

在用户明确确认前，本文件不将上述阶段标记为“人工验收通过”。
