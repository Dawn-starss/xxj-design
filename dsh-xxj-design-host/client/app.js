import { CAPABILITY_MANIFEST, initialState, reducer } from './ui-core.js'
import { renderDetailScreen } from './detail-view.js'
import { readCreateImageFiles, renderCreateScreen } from './create-view.js'
const HAS_WINDOW = typeof window !== 'undefined'
const SURFACE = HAS_WINDOW && new URLSearchParams(window.location.search).get('surface') === 'sidebar' ? 'sidebar' : 'full'
const SIDEBAR_MESSAGE_SOURCE = 'dsh-xxj-design-sidebar'
const SIDEBAR_MESSAGE_PROTOCOL = 1
const SIDEBAR_THEME_KEYS = ['--dsh-bg', '--dsh-card', '--dsh-side', '--dsh-fg', '--dsh-muted', '--dsh-line', '--dsh-hover', '--dsh-accent', '--dsh-btn', '--dsh-btn-fg', '--dsh-radius', '--dsh-font']
let sidebarSessionId = ''
let sidebarContextRevision = -1
let sidebarBootstrapReady = false
let sidebarBootstrapState = 'idle'
const isSidebarRecord = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}
const onlySidebarKeys = (value, keys) => isSidebarRecord(value) && Object.keys(value).every((key) => keys.includes(key))
let state = initialState(), capabilities = CAPABILITY_MANIFEST, secretConfigured = false
if (SURFACE === 'sidebar') {
  document.body.classList.add('surface-sidebar')
  const initialScreen = new URLSearchParams(window.location.search).get('screen')
  if (['home', 'wizard', 'compare', 'review', 'settings'].includes(initialScreen)) state = reducer(state, { type: 'screen', id: initialScreen })
}
function notifySidebar(type, payload = {}) {
  if (!HAS_WINDOW || SURFACE !== 'sidebar' || window.parent === window) return
  window.parent.postMessage({ source: 'dsh-xxj-design-gui', protocol: SIDEBAR_MESSAGE_PROTOCOL, type, ...payload }, window.location.origin)
}
function applySidebarTheme(data) {
  if (data?.theme === 'dark' || data?.theme === 'light') document.documentElement.dataset.theme = data.theme
  const variables = data?.variables
  if (!isSidebarRecord(variables)) return
  for (const key of SIDEBAR_THEME_KEYS) document.documentElement.style.removeProperty(key)
  for (const key of SIDEBAR_THEME_KEYS) {
    const value = variables[key]
    if (typeof value === 'string' && value.length <= 256 && !/[;{}]|url\s*\(/i.test(value)) document.documentElement.style.setProperty(key, value)
  }
}
if (HAS_WINDOW) window.addEventListener('message', (event) => {
  if (SURFACE !== 'sidebar' || event.origin !== window.location.origin || event.source !== window.parent) return
  const data = event.data
  if (!isSidebarRecord(data) || data.source !== SIDEBAR_MESSAGE_SOURCE || data.protocol !== SIDEBAR_MESSAGE_PROTOCOL) return
  if (data.type === 'theme' && onlySidebarKeys(data, ['source', 'protocol', 'type', 'theme', 'variables'])) applySidebarTheme(data)
  if (data.type === 'context' && onlySidebarKeys(data, ['source', 'protocol', 'type', 'sessionId', 'surface', 'revision']) && data.surface === 'sidebar' && Number.isSafeInteger(data.revision) && data.revision >= 0 && typeof data.sessionId === 'string' && data.sessionId.length <= 256 && data.revision >= sidebarContextRevision) {
    sidebarContextRevision = data.revision
    sidebarSessionId = data.sessionId
  }
  if (data.type === 'sync-request' && onlySidebarKeys(data, ['source', 'protocol', 'type']) && sidebarBootstrapState !== 'idle') notifySidebar(sidebarBootstrapState)
})
let taskRequestGeneration = 0
let detailRequestGeneration = 0
let createRequestGeneration = 0
let createImageGeneration = 0
let createImagePayload = []
const $ = (selector) => document.querySelector(selector)
const esc = (value) => String(value).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))
async function rpc(method, input, timeoutMs = 8000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch('/api/__dsh_xxj_design/api' + (method === 'capabilities.get' ? '?method=capabilities.get' : ''), { method: method === 'capabilities.get' ? 'GET' : 'POST', headers: { 'content-type': 'application/json' }, body: method === 'capabilities.get' ? undefined : JSON.stringify({ method, input }), signal: controller.signal })
    const payload = await response.json().catch(() => ({ ok: false, error: { message: '宿主返回了无法解析的响应' } }))
    if (!payload.ok) throw new Error(payload.error?.message || '操作失败')
    return payload.result
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error('宿主请求超时，请检查插件连接')
    throw error
  } finally { clearTimeout(timer) }
}
function notice(message, error = false) { const node = $('#notice'); node.hidden = !message; node.textContent = message; node.className = 'notice' + (error ? ' error' : '') }
function setMode(mode) {
  if (mode === 'cloud') { notice('云端-only 模式尚未实现；混合模式已支持云端生产与本地回退。', true); return }
  const patch = mode === 'mixed'
    ? { mode: 'mixed', selectedProvider: 'openai-compat', features: { ...state.settings.features, cloudEnhancement: true } }
    : { mode: 'local', selectedProvider: 'comfyui', features: { ...state.settings.features, cloudEnhancement: false } }
  state = reducer(state, { type: 'patch', patch }); render()
}
const PHASE_LABELS = { intake: '待整理', analysis: '分析中', 'direction-sampling': '样张生成中', 'direction-selection': '待选方向', 'awaiting-user': '待补充信息', production: '生产中', review: '待审核', packaging: '交付中', completed: '已完成', failed: '失败' }
function formatTime(value) { const date = new Date(value); return Number.isNaN(date.getTime()) ? '时间未知' : date.toLocaleString('zh-CN', { hour12: false }) }
function render() {
  const s = state.settings
  const screen = capabilities.navigation.find((item) => item.id === state.activeScreen)
  $('#pageTitle').textContent = screen?.label || '商品页设计师'
  $('#pageSub').textContent = state.activeScreen === 'home' ? '查看宿主中已持久化任务的真实状态。这里不会显示演示任务。' : state.activeScreen === 'compare' || state.activeScreen === 'review' ? '查看已验证任务的方向、样张、交付与资产。当前为只读预览，写操作尚未开放。' : state.activeScreen === 'wizard' ? '上传商品原图并创建真实任务；不会自动调用图像生成。' : '管理生成供应商、模型、工作流与运行方式。未实现能力会明确标注，不冒充已可用。'
  const sidebarBar = $('#sidebarbar')
  if (sidebarBar) sidebarBar.hidden = SURFACE !== 'sidebar'
  if (SURFACE === 'sidebar') {
    const active = state.activeScreen === 'settings' ? 'settings' : state.activeScreen === 'compare' || state.activeScreen === 'review' ? 'compare' : 'home'
    const items = [['home', '任务'], ['compare', '设计台'], ['settings', '设置']]
    $('#sidebarNav').innerHTML = items.map(([id, label]) => '<button type="button" data-screen="' + id + '" class="' + (active === id ? 'active' : '') + '"' + (active === id ? ' aria-current="page"' : '') + '>' + label + '</button>').join('')
    $('#sidebarMode').textContent = s.mode === 'mixed' ? '混合' : s.mode === 'local' ? '本地' : '云端'
  }
  document.querySelectorAll('[data-mode]').forEach((b) => { b.disabled = b.dataset.mode === 'cloud'; b.setAttribute('aria-checked', String(b.dataset.mode === s.mode)) })
  $('#modeText').textContent = s.mode === 'local' ? '当前使用本地 ComfyUI；原图仅进入受控宿主目录，不会发送到云端。' : s.mode === 'mixed' ? '混合模式：方向样张保持本地，生产资产优先走已授权云端；失败策略决定是否回退本地。' : '云端-only 模式尚未实现。'
  $('#connection').textContent = secretConfigured ? '云端凭据已配置' : '云端凭据未配置'
  $('#nav').innerHTML = capabilities.navigation.map((item) => '<button data-screen="' + item.id + '" class="' + (state.activeScreen === item.id ? 'active' : '') + '">' + esc(item.label) + '<span class="badge">' + (item.availability === 'implemented' ? '' : item.availability === 'preview' ? '预览' : '计划中') + '</span></button>').join('')
  const tabs = capabilities.settingsTabs
  $('#tabs').innerHTML = tabs.map((item) => '<button data-tab="' + item.id + '" class="' + (state.activeTab === item.id ? 'active' : '') + '">' + esc(item.label) + '</button>').join('')
  $('#tabs').hidden = state.activeScreen !== 'settings'
  $('#layout').classList.toggle('single', state.activeScreen !== 'settings')
  renderPanel()
}
function field(label, key, value, type = 'text', placeholder = '') { return '<div class="field"><label for="' + key + '">' + esc(label) + '</label><input id="' + key + '" data-setting="' + key + '" type="' + type + '" value="' + esc(value) + '" placeholder="' + esc(placeholder) + '"></div>' }
function actions() { return '<div class="actions"><button class="btn" id="save">保存设置</button><button class="btn secondary" id="health">测试 ComfyUI</button><button class="btn danger" id="reset">恢复默认</button></div>' }
function renderTasks() {
  const rows = state.tasks.map((task) => '<button class="taskcard taskopen" data-task-id="' + esc(task.taskId) + '"><span class="taskhead"><span><h3>' + esc(task.taskId) + '</h3><p class="muted">更新于 ' + esc(formatTime(task.updatedAt)) + '</p></span><span class="phase">' + esc(PHASE_LABELS[task.phase] || task.phase) + '</span></span><span class="taskmeta"><span>' + task.productCount + ' 个商品</span><span>' + task.sourceImageCount + ' 张原图</span><span>' + task.assetCount + ' 项资产</span><span>修订 ' + task.revision + '</span></span></button>').join('')
  const meta = state.taskListMeta
  const summary = state.tasksLoaded ? '共 ' + meta.totalRecognized + ' 个任务文件，其中 ' + meta.totalReadable + ' 个可枚举候选，本页验证通过 ' + state.tasks.length + ' 个' + (meta.hasMore ? '；还有更多结果' : '') + '。' : '仅展示通过宿主签名与高水位锚点验证的已提交状态。'
  return '<div class="topline"><div><h2>最近任务</h2><p class="hint">' + esc(summary) + '</p></div><button class="btn secondary" id="refreshTasks"' + (state.tasksLoading ? ' disabled' : '') + '>' + (state.tasksLoading ? '读取中…' : '刷新') + '</button></div>' + (rows ? '<div class="tasklist">' + rows + '</div>' : '<div class="empty"><strong>' + (state.tasksLoading ? '正在读取任务' : !state.tasksLoaded ? '任务读取失败' : '还没有已持久化任务') + '</strong><p>通过宿主工具完成商品分析后，任务会出现在这里。</p><button class="btn" data-screen="wizard">前往新建任务</button></div>')
}
function renderPanel() {
  const s = state.settings, panel = $('#panel')
  if (state.activeScreen === 'home') {
    panel.innerHTML = renderTasks()
    $('#refreshTasks')?.addEventListener('click', loadTasks)
    return
  }
  if (state.activeScreen === 'wizard') {
    panel.innerHTML = renderCreateScreen({ items: state.createItems, loading: state.createLoading, error: state.createError })
    $('#taskImages')?.addEventListener('change', selectCreateImages)
    $('#createTask')?.addEventListener('click', createTask)
    return
  }
  if (state.activeScreen === 'compare' || state.activeScreen === 'review') {
    panel.innerHTML = renderDetailScreen({ detail: state.taskDetail, screen: state.activeScreen, activeTaskId: state.activeTaskId, loading: state.detailLoading, error: state.detailError, tasks: state.tasks })
    $('#detailTask')?.addEventListener('change', (event) => selectTask(event.target.value))
    return
  }

  if (state.activeScreen !== 'settings') {
    panel.innerHTML = '<h2>' + esc(capabilities.navigation.find((x) => x.id === state.activeScreen)?.label || '功能') + '</h2><p class="hint">当前切片仅实现设置中心。</p><div class="planned">此界面为计划中能力，尚未接入真实任务与审核数据。不会显示演示任务或伪造结果。</div>'
    return
  }
  let html = ''
  if (state.activeTab === 'general') html = '<h2>常规</h2><p class="hint">默认本地模式。保存后以宿主冷读版本为准。</p><div class="grid2">' + field('ComfyUI 地址', 'comfyBaseUrl', s.comfyBaseUrl) + field('默认工作流路径', 'workflowPath', s.workflowPath, 'text', '留空使用内置工作流') + '</div><div class="notice">ComfyUI 地址仅允许本机回环。导入工作流后可从草稿列表启用。</div>' + actions()
  if (state.activeTab === 'models') html = '<h2>模型中心</h2><p class="hint">API Key 仅写入 DSH 凭据库，不保存到设置文件。</p>' + field('OpenAI 兼容接口', 'cloudBaseUrl', s.cloudBaseUrl) + field('API Key', 'apiKey', '', 'password', '填写后仅提交到凭据库') + field('默认模型', 'cloudModel', s.cloudModel, 'text', '从下方自动发现结果选择') + '<div class="actions"><button class="btn" id="discover">自动发现模型</button><button class="btn secondary" id="saveSecret">保存 API Key</button><button class="btn danger" id="clearSecret">清除凭据</button></div><div class="models" id="models">' + (state.models.length ? state.models.map((m) => '<div class="model"><span>' + esc(m.id) + '</span><small>' + esc(m.ownedBy || 'provider') + '</small><button class="btn secondary" data-model="' + esc(m.id) + '">选择</button></div>').join('') : '<div class="muted">尚未发现模型。配置接口与 API Key 后点击“自动发现模型”。</div>') + '</div><div class="actions"><button class="btn" id="save">保存设置</button></div>'
  if (state.activeTab === 'workflows') html = '<h2>ComfyUI 工作流</h2><p class="hint">导入 API 格式工作流 JSON；导入只创建草稿，不会入队或执行。</p><div class="field"><label for="workflowJson">工作流 JSON</label><textarea id="workflowJson" placeholder="粘贴包含 meta 与 prompt 的 API 格式工作流"></textarea></div><div class="actions"><button class="btn" id="validateWorkflow">校验</button><button class="btn secondary" id="importWorkflow">导入为草稿</button></div><div class="notice" id="workflowResult"></div><div class="planned" style="margin-top:18px"><strong>AI 创建工作流 · 计划中</strong><br>标准模板工作流：一次生成，固定复用。<br>商品自适应工作流：按商品与要求生成，版本化保存。<br>当前不会执行任意节点 JSON/Python。</div>'
  if (state.activeTab === 'modes') html = '<h2>运行模式</h2><p class="hint">本地与混合模式可执行；混合模式必须配置云端模型、凭据引用与配置级授权。</p><div class="cards">' + [['mixed','混合模式','方向样张使用本地 ComfyUI；生产资产优先云端，失败按策略暂停或回退本地。'],['local','本地模式','仅使用 ComfyUI，禁用云端增强。'],['cloud','云端模式','尚未实现；请使用混合模式。']].map(([id,label,text]) => '<div class="card ' + (s.mode === id ? 'selected' : '') + '"><h3>' + label + '</h3><p>' + text + '</p><div class="actions"><button class="btn secondary" data-mode-card="' + id + '"' + (id === 'cloud' ? ' disabled' : '') + '>' + (id === 'cloud' ? '计划中' : '选择') + '</button></div></div>').join('') + '</div><div class="field" style="margin-top:20px"><label for="fallbackPolicy">失败策略</label><select id="fallbackPolicy" data-setting="fallbackPolicy"><option value="pause"' + (s.fallbackPolicy === 'pause' ? ' selected' : '') + '>暂停并报告</option><option value="local"' + (s.fallbackPolicy === 'local' ? ' selected' : '') + '>回退本地并明确记录</option></select></div>' + actions()
  if (state.activeTab === 'features') html = '<h2>功能开关</h2><p class="hint">功能清单由宿主能力声明驱动；计划中开关不会触发不存在的执行器。</p>' + capabilities.features.map((f) => '<label class="switchrow"><span>' + esc(f.label) + '<small>' + (f.availability === 'implemented' ? '已实现' : f.availability === 'preview' ? '预览' : '计划中') + '</small></span><input type="checkbox" data-feature="' + f.id + '"' + (s.features[f.id] ? ' checked' : '') + (f.availability === 'planned' ? ' disabled' : '') + '></label>').join('') + '<div class="field" style="margin-top:20px"><label><input type="checkbox" data-setting-boolean="cloudGrant"' + (s.cloudGrant ? ' checked' : '') + '> 已授权配置级云端调用（会按预算执行，不逐次询问）</label></div>' + actions()
  if (state.activeTab === 'advanced') html = '<h2>高级</h2><p class="hint">工作流模式与路径由能力清单约束。</p><div class="field"><label for="workflowMode">工作流模式</label><select id="workflowMode" data-setting="workflowMode"><option value="fixed"' + (s.workflowMode === 'fixed' ? ' selected' : '') + '>标准模板工作流</option><option value="adaptive"' + (s.workflowMode === 'adaptive' ? ' selected' : '') + '>商品自适应工作流（计划中）</option></select></div>' + field('工作流路径', 'workflowPath', s.workflowPath) + '<div class="notice">界面 Schema 版本 ' + capabilities.schemaVersion + '。未知字段会被拒绝，避免静默丢失设置。</div>' + actions()
  panel.innerHTML = html
  panel.querySelectorAll('[data-setting]').forEach((input) => input.addEventListener('input', () => { state = reducer(state, { type: 'patch', patch: { [input.dataset.setting]: input.value } }) }))
  panel.querySelectorAll('[data-setting-boolean]').forEach((input) => input.addEventListener('change', () => { state = reducer(state, { type: 'patch', patch: { [input.dataset.settingBoolean]: input.checked } }) }))
  panel.querySelectorAll('[data-feature]').forEach((input) => input.addEventListener('change', () => { state = reducer(state, { type: 'patch', patch: { features: { [input.dataset.feature]: input.checked } } }) }))
  $('#save')?.addEventListener('click', save)
  $('#health')?.addEventListener('click', health)
  $('#reset')?.addEventListener('click', reset)
  $('#discover')?.addEventListener('click', discover)
  $('#saveSecret')?.addEventListener('click', saveSecret)
  $('#clearSecret')?.addEventListener('click', clearSecret)
  $('#validateWorkflow')?.addEventListener('click', () => workflow(false))
  $('#importWorkflow')?.addEventListener('click', () => workflow(true))
  panel.querySelectorAll('[data-mode-card]').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.modeCard)))
  panel.querySelectorAll('[data-model]').forEach((b) => b.addEventListener('click', () => { state = reducer(state, { type: 'patch', patch: { cloudModel: b.dataset.model } }); renderPanel() }))
}
async function selectCreateImages(event) {
  if (state.createLoading) return
  const generation = ++createImageGeneration
  try {
    const result = await readCreateImageFiles(event.target.files)
    if (generation !== createImageGeneration) return
    createImagePayload = result.images
    state = reducer(state, { type: 'create-select', items: result.items })
    notice('')
  } catch (error) {
    if (generation !== createImageGeneration) return
    createImagePayload = []
    state = reducer(state, { type: 'create-select', items: [] })
    state = reducer(state, { type: 'create-error', message: error.message })
  }
  renderPanel()
}

async function createTask() {
  if (state.createLoading) return
  if (!createImagePayload.length) {
    state = reducer(state, { type: 'create-error', message: '请先选择至少一张商品图片' }); renderPanel(); return
  }
  const generation = ++createRequestGeneration
  notice('')
  state = reducer(state, { type: 'create-loading' }); renderPanel()
  try {
    const result = await rpc('tasks.create', { images: createImagePayload }, 120000)
    if (generation !== createRequestGeneration) return
    createImagePayload = []
    state = reducer(state, { type: 'create-result' })
    await loadTasks()
    if (generation !== createRequestGeneration) return
    await selectTask(result.task.taskId)
    if (generation !== createRequestGeneration) return
    if (!state.detailError) notice('任务已创建：' + result.task.taskId)
  } catch (error) {
    if (generation !== createRequestGeneration) return
    state = reducer(state, { type: 'create-error', message: error.message }); renderPanel(); notice(error.message, true)
  }
}

async function selectTask(taskId) {
  if (!taskId) return
  const screen = state.activeScreen === 'review' ? 'review' : 'compare'
  state = reducer(state, { type: 'screen', id: screen })
  state = reducer(state, { type: 'detail-select', taskId })
  render()
  await loadTaskDetail(taskId)
}

async function loadTaskDetail(taskId = state.activeTaskId) {
  if (!taskId) return
  const generation = ++detailRequestGeneration
  notice('')
  state = reducer(state, { type: 'detail-loading' }); renderPanel()
  try {
    const detail = await rpc('tasks.detail', { taskId })
    if (generation !== detailRequestGeneration || taskId !== state.activeTaskId) return
    state = reducer(state, { type: 'detail', detail }); renderPanel()
  } catch (error) {
    if (generation !== detailRequestGeneration || taskId !== state.activeTaskId) return
    state = reducer(state, { type: 'detail-error', message: error.message }); renderPanel()
  }
}

async function loadTasks() {
  const generation = ++taskRequestGeneration
  notice('')
  state = reducer(state, { type: 'tasks-loading' }); renderPanel()
  try {
    const result = await rpc('tasks.list', {})
    if (generation !== taskRequestGeneration) return false
    state = reducer(state, { type: 'tasks', result }); renderPanel()
    const unreadableTotal = state.taskListMeta.unreadableTotal
    const pageUnreadableTotal = state.taskListMeta.pageUnreadableTotal
    if (sidebarBootstrapReady) notifySidebar('ready')
    if (unreadableTotal > 0 || pageUnreadableTotal > 0) {
      const global = unreadableTotal > 0 ? '有 ' + unreadableTotal + ' 个任务文件未通过验证，已从列表隔离。' + (state.taskListMeta.unreadableTruncated ? '全局诊断列表仅显示前 100 条。' : '') : ''
      const page = pageUnreadableTotal > 0 ? '本页有 ' + pageUnreadableTotal + ' 个任务无法读取。' + (state.taskListMeta.pageUnreadableTruncated ? '本页诊断仅显示前 100 条。' : '') : ''
      notice([global, page].filter(Boolean).join(' '), true)
    }
    return true
  } catch (error) {
    if (generation !== taskRequestGeneration) return false
    state = reducer(state, { type: 'error', message: error.message }); renderPanel(); notice(error.message, true)
    return false
  }
}
async function save() {
  notice('')
  try { const result = await rpc('settings.save', { expectedRevision: state.revision, settings: state.settings }); state = reducer(state, { type: 'loaded', ...result }); notice('设置已保存 · 修订 ' + result.revision); render() } catch (e) { notice(e.message, true) }
}
async function health() { notice(''); try { const result = await rpc('comfy.health', { settings: state.settings }); notice('ComfyUI 已连接 · ' + (result.system.comfyuiVersion || '版本未知')) } catch (e) { notice(e.message, true) } }
async function reset() { notice(''); try { const result = await rpc('settings.reset', { expectedRevision: state.revision }); state = reducer(state, { type: 'loaded', ...result }); notice('已恢复默认设置'); render() } catch (e) { notice(e.message, true) } }
async function discover() { notice(''); try { const catalog = await rpc('models.list', { settings: state.settings, refresh: true }); state = reducer(state, { type: 'models', catalog }); notice('发现 ' + catalog.models.length + ' 个模型'); renderPanel() } catch (e) { notice(e.message, true) } }
async function saveSecret() {
  notice(''); const value = $('#apiKey').value
  if (!value) { notice('请先填写 API Key', true); return }
  try { const result = await rpc('secrets.set', { value }); state = { ...state, revision: result.revision, settings: { ...state.settings, cloudSecretRef: result.settings.cloudSecretRef } }; secretConfigured = true; $('#apiKey').value = ''; notice('API Key 已写入宿主凭据库'); render() } catch (e) { notice(e.message, true) }
}
async function clearSecret() { notice(''); try { const result = await rpc('secrets.clear', {}); state = { ...state, revision: result.revision, settings: { ...state.settings, cloudSecretRef: '' } }; secretConfigured = false; notice('云端凭据已清除'); render() } catch (e) { notice(e.message, true) } }
async function workflow(importDraft) { notice(''); const content = $('#workflowJson').value; try { const result = await rpc(importDraft ? 'workflows.import' : 'workflows.validate', { content }); $('#workflowResult').textContent = (importDraft ? '已导入草稿：' + result.id : '校验通过：' + result.workflowId + ' · ' + result.nodeCount + ' 节点') + ' · SHA-256 ' + result.sha256.slice(0, 16) + '…'; if (importDraft) { state = reducer(state, { type: 'patch', patch: { workflowPath: result.path } }) } } catch (e) { notice(e.message, true) } }
document.addEventListener('click', (event) => {
  if (event.target.closest('#sidebarCreate')) { createRequestGeneration += 1; createImageGeneration += 1; state = reducer(state, { type: 'create-cancel' }); state = reducer(state, { type: 'screen', id: 'wizard' }); render(); return }
  if (event.target.closest('#expandGui')) { notifySidebar('open-full'); return }
  const screen = event.target.closest('[data-screen]'); if (screen) { if (screen.dataset.screen !== 'wizard') { createRequestGeneration += 1; createImageGeneration += 1; state = reducer(state, { type: 'create-cancel' }) }; state = reducer(state, { type: 'screen', id: screen.dataset.screen }); render(); if (screen.dataset.screen === 'home') loadTasks(); if ((state.activeScreen === 'compare' || state.activeScreen === 'review') && state.activeTaskId) loadTaskDetail(); return }
  const task = event.target.closest('[data-task-id]'); if (task) selectTask(task.dataset.taskId)
  const tab = event.target.closest('[data-tab]'); if (tab) { state = reducer(state, { type: 'tab', id: tab.dataset.tab }); render(); return }
  const mode = event.target.closest('[data-mode]'); if (mode) setMode(mode.dataset.mode)
})
async function boot() {
  sidebarBootstrapReady = false
  sidebarBootstrapState = 'booting'
  notifySidebar('booting')
  try {
    capabilities = await rpc('capabilities.get')
    const result = await rpc('settings.get')
    state = reducer(state, { type: 'loaded', ...result })
    secretConfigured = Boolean(result.secrets?.cloud?.configured)
    render()
    if (state.activeScreen === 'home' && !(await loadTasks())) {
      sidebarBootstrapState = 'error'
      notifySidebar('error')
      return
    }
    sidebarBootstrapReady = true
    sidebarBootstrapState = 'ready'
    notifySidebar('ready')
  } catch (e) {
    sidebarBootstrapReady = false
    sidebarBootstrapState = 'error'
    notice(e.message, true)
    render()
    if (state.activeScreen === 'home') await loadTasks()
    notifySidebar('error')
  }
}

function getSidebarContext() { return { sessionId: sidebarSessionId, revision: sidebarContextRevision } }
export { boot, loadTasks, loadTaskDetail, selectTask, selectCreateImages, createTask, rpc, getSidebarContext }
if (globalThis.__XXJ_GUI_AUTOBOOT__ !== false) boot()
