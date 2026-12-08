const esc = (value) => String(value).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))
const PHASE_LABELS = { intake: '待整理', analysis: '分析中', 'direction-sampling': '样张生成中', 'direction-selection': '待选方向', 'awaiting-user': '待补充信息', production: '生产中', review: '待审核', packaging: '交付中', completed: '已完成', failed: '失败' }
const formatTime = (value) => { const date = new Date(value); return Number.isNaN(date.getTime()) ? '时间未知' : date.toLocaleString('zh-CN', { hour12: false }) }
const mediaUrl = (taskId, media) => media ? '/api/__dsh_xxj_design/media?taskId=' + encodeURIComponent(taskId) + '&mediaId=' + encodeURIComponent(media.mediaId) : ''
function mediaCard(taskId, media, label) {
  if (!media) return '<div class="detail-media missing"><span>图片不可用</span><small>' + esc(label || '') + '</small></div>'
  return '<figure class="detail-media"><a href="' + esc(mediaUrl(taskId, media)) + '" target="_blank" rel="noreferrer"><img src="' + esc(mediaUrl(taskId, media)) + '" alt="' + esc(label || media.key || '任务图片') + '" loading="lazy"></a><figcaption>' + esc(label || media.key || '') + (media.width && media.height ? ' · ' + media.width + '×' + media.height : '') + '</figcaption></figure>'
}
function scoreGrid(scores) {
  const entries = Object.entries(scores || {})
  if (!entries.length) return '<p class="muted">暂无评分</p>'
  return '<dl class="scoregrid">' + entries.map(([key, value]) => '<div><dt>' + esc(key) + '</dt><dd>' + esc(value) + '</dd></div>').join('') + '</dl>'
}
function jsonBlock(value) {
  if (value === null || value === undefined || value === '' || (Array.isArray(value) && !value.length)) return '<p class="muted">暂无</p>'
  return '<pre class="detail-json">' + esc(JSON.stringify(value, null, 2)) + '</pre>'
}
function taskPicker(tasks, activeTaskId) {
  return '<div class="topline"><div><h2>选择任务</h2><p class="hint">只显示通过宿主签名与高水位锚点验证的任务。</p></div></div>' + (tasks.length ? '<div class="tasklist">' + tasks.map((task) => '<button class="taskpick" data-task-id="' + esc(task.taskId) + '"' + (task.taskId === activeTaskId ? ' aria-current="true"' : '') + '><span><strong>' + esc(task.taskId) + '</strong><small>更新于 ' + esc(formatTime(task.updatedAt)) + ' · 修订 ' + esc(task.revision) + '</small></span><span class="phase">' + esc(PHASE_LABELS[task.phase] || task.phase) + '</span></button>').join('') + '</div>' : '<div class="empty"><strong>还没有已验证任务</strong><p>请先通过宿主工具完成商品分析。</p></div>')
}
function taskSummary(task) {
  return '<header class="detailhead"><div><p class="eyebrow">Verified task</p><h2>' + esc(task.taskId) + '</h2><p class="muted">修订 ' + esc(task.revision) + ' · ' + esc(PHASE_LABELS[task.phase] || task.phase) + ' · 更新于 ' + esc(formatTime(task.updatedAt)) + '</p></div><span class="phase">' + esc(PHASE_LABELS[task.phase] || task.phase) + '</span></header>'
}
function compareView(detail) {
  const sources = detail.sourceImages.length ? '<section class="detail-section"><h3>商品原图</h3><div class="media-grid">' + detail.sourceImages.map((image) => mediaCard(detail.task.taskId, image.media, image.id)).join('') + '</div></section>' : '<section class="detail-section"><h3>商品原图</h3><p class="muted">暂无原图。</p></section>'
  const products = detail.products.map((product) => '<section class="detail-section"><div class="sectionhead"><div><h3>' + esc(product.productId) + '</h3><p class="muted">商品组 ' + esc(product.group.id) + ' · ' + esc(product.group.status) + '</p></div><span class="badge">' + product.directions.length + ' 个方向</span></div>' + (product.selectedDirection ? '<div class="notice">已选方向：' + esc(product.selectedDirection.candidateId || '未指定') + ' · ' + esc(product.selectedDirection.selectionMethod || '') + (product.selectedDirection.totalScore !== undefined ? ' · 总分 ' + esc(product.selectedDirection.totalScore) : '') + '</div>' : '') + (product.directions.length ? '<div class="direction-grid">' + product.directions.map((candidate) => '<article class="direction-card' + (candidate.selected ? ' selected' : '') + '"><div class="direction-top"><div><span class="eyebrow">' + esc(candidate.directionId || 'Direction') + '</span><h4>' + esc(candidate.name || candidate.id) + '</h4></div>' + (candidate.selected ? '<span class="phase">已选</span>' : '<span class="badge">' + esc(candidate.status || '') + '</span>') + '</div>' + mediaCard(detail.task.taskId, candidate.sample?.media, candidate.name || candidate.id) + '<p>' + esc(candidate.rationale || '暂无方向说明') + '</p>' + scoreGrid(candidate.sample?.scores) + (candidate.palette?.length ? '<div class="palette">' + candidate.palette.map((color) => '<span style="background:' + esc(color) + '" title="' + esc(color) + '"></span>').join('') + '</div>' : '') + '<details><summary>方向细节</summary>' + jsonBlock({ typography: candidate.typography, composition: candidate.composition, lighting: candidate.lighting, backgroundGuidance: candidate.backgroundGuidance, positiveHint: candidate.positiveHint, negativeHint: candidate.negativeHint, structureDraft: candidate.structureDraft }) + '</details></article>').join('') + '</div>' : '<div class="empty"><strong>暂无方向候选</strong><p>方向样张生成后，这里会展示真实评分与样张。</p></div>') + '</section>').join('')
  return sources + (products || '<div class="empty"><strong>暂无商品分析</strong></div>')
}
function reviewView(detail) {
  const assets = detail.assets.length ? '<div class="media-grid">' + detail.assets.map((asset) => mediaCard(detail.task.taskId, asset.media, asset.role + ' · ' + asset.assetId)).join('') + '</div>' : '<p class="muted">暂无已生成资产。</p>'
  const delivery = detail.delivery ? detail.delivery.products.map((product) => '<section class="detail-section"><div class="sectionhead"><div><h3>' + esc(product.productId) + '</h3><p class="muted">交付方向 ' + esc(product.directionId || '未指定') + '</p></div><span class="badge">' + product.generatedAssetIds.length + ' 项资产</span></div><details open><summary>文案策略</summary>' + jsonBlock(product.copy) + '</details><details><summary>图片计划</summary>' + jsonBlock(product.imagePlan) + '</details><details><summary>规格与 SKU 映射</summary>' + jsonBlock({ specifications: product.specifications, skuSourceMap: product.skuSourceMap }) + '</details><details><summary>发布检查</summary>' + jsonBlock(product.publishChecklist) + '</details></section>').join('') : '<p class="muted">暂无交付计划。</p>'
  return '<section class="detail-section"><h3>已生成资产</h3>' + assets + '</section><section class="detail-section"><h3>交付审核</h3><div class="notice">当前为只读预览；审核通过、驳回与发布写操作尚未开放。</div>' + delivery + '</section><section class="detail-section"><h3>审核与交付包</h3>' + jsonBlock({ review: detail.review, package: detail.package }) + '</section>'
}
export function renderDetailScreen({ detail, screen, activeTaskId, loading, error, tasks }) {
  const isCompare = screen === 'compare'
  const heading = isCompare ? '方向对比' : '交付审核'
  const chooser = activeTaskId && tasks.length ? '<div class="field detail-select"><label for="detailTask">切换已验证任务</label><select id="detailTask">' + tasks.map((task) => '<option value="' + esc(task.taskId) + '"' + (task.taskId === activeTaskId ? ' selected' : '') + '>' + esc(task.taskId) + ' · ' + esc(PHASE_LABELS[task.phase] || task.phase) + '</option>').join('') + '</select></div>' : ''
  let body = taskPicker(tasks, activeTaskId)
  if (activeTaskId) {
    if (loading) body = '<div class="empty"><strong>正在读取任务详情</strong><p>正在验证状态与媒体引用。</p></div>'
    else if (error) body = '<div class="empty error"><strong>任务详情读取失败</strong><p>' + esc(error) + '</p></div>'
    else if (detail) body = taskSummary(detail.task) + (isCompare ? compareView(detail) : reviewView(detail))
  }
  return '<div class="topline"><div><h2>' + heading + '</h2><p class="hint">只读视图 · 不显示本地路径 · 图片通过认证媒体路由读取</p></div></div>' + chooser + body
}
