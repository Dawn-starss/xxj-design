export const UI_SCHEMA_VERSION = 1

export const MODES = Object.freeze(['mixed', 'local', 'cloud'])
export const SETTINGS_TABS = Object.freeze(['general', 'models', 'workflows', 'modes', 'features', 'advanced'])
export const FEATURE_IDS = Object.freeze(['samples', 'copy', 'specifications', 'skuMapping', 'preflight', 'cloudEnhancement'])
export const SECRET_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/

export const DEFAULT_SETTINGS = Object.freeze({
  mode: 'local',
  selectedProvider: 'comfyui',
  comfyBaseUrl: 'http://127.0.0.1:8188',
  workflowPath: '',
  workflowMode: 'fixed',
  cloudBaseUrl: 'https://api.openai.com/v1',
  cloudModel: '',
  cloudSecretRef: '',
  cloudGrant: false,
  fallbackPolicy: 'pause',
  features: Object.freeze({ samples: true, copy: true, specifications: true, skuMapping: true, preflight: true, cloudEnhancement: false }),
})

export const CAPABILITY_MANIFEST = Object.freeze({
  schemaVersion: UI_SCHEMA_VERSION,
  product: Object.freeze({ id: 'dsh-xxj-design', label: '商品页设计师' }),
  navigation: Object.freeze([
    Object.freeze({ id: 'home', screen: 'home', label: '任务首页', order: 10, availability: 'implemented' }),
    Object.freeze({ id: 'wizard', screen: 'wizard', label: '新建任务', order: 20, availability: 'implemented' }),
    Object.freeze({ id: 'compare', screen: 'compare', label: '方向对比', order: 30, availability: 'preview' }),
    Object.freeze({ id: 'review', screen: 'review', label: '交付审核', order: 40, availability: 'preview' }),
    Object.freeze({ id: 'settings', screen: 'settings', label: '设置', order: 50, availability: 'implemented' }),
  ]),
  settingsTabs: Object.freeze([
    Object.freeze({ id: 'general', label: '常规', order: 10, availability: 'implemented' }),
    Object.freeze({ id: 'models', label: '模型中心', order: 20, availability: 'implemented' }),
    Object.freeze({ id: 'workflows', label: 'ComfyUI 工作流', order: 30, availability: 'preview' }),
    Object.freeze({ id: 'modes', label: '运行模式', order: 40, availability: 'implemented' }),
    Object.freeze({ id: 'features', label: '功能开关', order: 50, availability: 'implemented' }),
    Object.freeze({ id: 'advanced', label: '高级', order: 60, availability: 'implemented' }),
  ]),
  providers: Object.freeze([
    Object.freeze({ id: 'comfyui', label: 'ComfyUI 本地', availability: 'implemented', modes: Object.freeze(['mixed', 'local']), fields: Object.freeze(['comfyBaseUrl', 'workflowPath']) }),
    Object.freeze({ id: 'openai-compat', label: 'OpenAI 兼容云端', availability: 'implemented', modes: Object.freeze(['mixed', 'cloud']), fields: Object.freeze(['cloudBaseUrl', 'cloudModel', 'cloudSecretRef']) }),
  ]),
  features: Object.freeze([
    Object.freeze({ id: 'samples', label: '三方向样张', availability: 'implemented', defaultEnabled: true }),
    Object.freeze({ id: 'copy', label: '标题与卖点', availability: 'implemented', defaultEnabled: true }),
    Object.freeze({ id: 'specifications', label: '规格整理', availability: 'implemented', defaultEnabled: true }),
    Object.freeze({ id: 'skuMapping', label: 'SKU 源图映射', availability: 'implemented', defaultEnabled: true }),
    Object.freeze({ id: 'preflight', label: '发布检查', availability: 'implemented', defaultEnabled: true }),
    Object.freeze({ id: 'cloudEnhancement', label: '云端增强', availability: 'implemented', defaultEnabled: false }),
  ]),
  operations: Object.freeze({
    settingsRead: 'implemented', settingsSave: 'implemented', comfyHealth: 'implemented',
    cloudModelDiscovery: 'implemented', cloudGeneration: 'implemented', hybridRouting: 'implemented',
    workflowValidate: 'implemented', workflowImport: 'preview', workflowAiDraft: 'planned',
    taskCreation: 'implemented', taskList: 'implemented', directionReview: 'preview', deliveryReview: 'preview',
  }),
})

export function defaultSettings() {
  return structuredClone(DEFAULT_SETTINGS)
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function assertKeys(value, allowed, label) {
  if (!isRecord(value)) throw new Error(label + ' must be an object')
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new Error('Unknown setting: ' + key)
}

export function normalizeSettings(input) {
  assertKeys(input, Object.keys(DEFAULT_SETTINGS), 'Settings')
  const out = defaultSettings()
  for (const key of ['mode', 'selectedProvider', 'workflowMode', 'fallbackPolicy']) {
    if (input[key] !== undefined) out[key] = input[key]
  }
  for (const key of ['comfyBaseUrl', 'workflowPath', 'cloudBaseUrl', 'cloudModel', 'cloudSecretRef']) {
    if (input[key] !== undefined) out[key] = input[key]
  }
  if (input.cloudGrant !== undefined) out.cloudGrant = input.cloudGrant
  if (input.features !== undefined) {
    assertKeys(input.features, FEATURE_IDS, 'Features')
    for (const id of FEATURE_IDS) if (input.features[id] !== undefined) out.features[id] = input.features[id]
  }
  return out
}

function safeHttpUrl(value, label, { loopback = false } = {}) {
  let url
  try { url = new URL(value) } catch { throw new Error(label + ' must be an absolute HTTP(S) URL') }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(label + ' must use HTTP(S)')
  if (url.username || url.password || url.search || url.hash) throw new Error(label + ' must not contain credentials, query, or fragment')
  if (loopback && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new Error(label + ' must point to loopback ComfyUI')
  return url.origin + (url.pathname === '/' ? '' : url.pathname.replace(/\/+$/, ''))
}

export function validateSettings(input) {
  const settings = normalizeSettings(input)
  const errors = []
  const warnings = []
  if (!MODES.includes(settings.mode)) errors.push({ field: 'mode', message: 'Unsupported run mode' })
  if (!['comfyui', 'openai-compat'].includes(settings.selectedProvider)) errors.push({ field: 'selectedProvider', message: 'Unsupported provider' })
  if (settings.mode === 'local' && settings.selectedProvider !== 'comfyui') errors.push({ field: 'selectedProvider', message: 'Local execution requires ComfyUI' })
  if (!['fixed', 'adaptive'].includes(settings.workflowMode)) errors.push({ field: 'workflowMode', message: 'Unsupported workflow mode' })
  if (!['pause', 'local'].includes(settings.fallbackPolicy)) errors.push({ field: 'fallbackPolicy', message: 'Unsupported fallback policy' })
  try { settings.comfyBaseUrl = safeHttpUrl(settings.comfyBaseUrl, 'ComfyUI URL', { loopback: true }) } catch (error) { errors.push({ field: 'comfyBaseUrl', message: error.message }) }
  if (settings.workflowPath && (typeof settings.workflowPath !== 'string' || settings.workflowPath.includes('\0'))) errors.push({ field: 'workflowPath', message: 'Invalid workflow path' })
  try { settings.cloudBaseUrl = safeHttpUrl(settings.cloudBaseUrl, 'Cloud URL') } catch (error) { errors.push({ field: 'cloudBaseUrl', message: error.message }) }
  if (settings.cloudSecretRef && (typeof settings.cloudSecretRef !== 'string' || !SECRET_REF_PATTERN.test(settings.cloudSecretRef))) errors.push({ field: 'cloudSecretRef', message: 'Invalid credential reference' })
  if (typeof settings.cloudGrant !== 'boolean') errors.push({ field: 'cloudGrant', message: 'Cloud grant must be boolean' })
  for (const id of FEATURE_IDS) if (typeof settings.features[id] !== 'boolean') errors.push({ field: 'features.' + id, message: 'Feature flag must be boolean' })
  if (settings.features.cloudEnhancement && !settings.cloudGrant) errors.push({ field: 'features.cloudEnhancement', message: 'Cloud enhancement requires configuration-level cloud authorization' })
  if (settings.mode === 'local') {
    if (settings.features.cloudEnhancement) errors.push({ field: 'features.cloudEnhancement', message: 'Cloud enhancement is unavailable in local mode' })
    if (settings.cloudGrant) warnings.push({ field: 'cloudGrant', message: 'Cloud grant is retained but inactive in local mode' })
  }
  if (settings.mode === 'cloud') warnings.push({ field: 'mode', message: 'Cloud-only execution remains unavailable; mixed mode uses cloud production with local direction sampling' })
  if (settings.mode !== 'local' && !settings.cloudSecretRef) warnings.push({ field: 'cloudSecretRef', message: 'Cloud credential is not configured' })
  if (settings.mode !== 'local' && !settings.cloudModel) warnings.push({ field: 'cloudModel', message: 'Choose a discovered cloud model' })
  if (settings.workflowMode === 'adaptive') warnings.push({ field: 'workflowMode', message: 'Adaptive workflow execution is planned; fixed workflow remains active' })
  return { valid: errors.length === 0, settings, errors, warnings }
}

export function normalizeCloudModels(payload, { fetchedAt }) {
  const rows = Array.isArray(payload) ? payload : payload?.data
  if (!Array.isArray(rows)) throw new Error('Model endpoint returned an unsupported response')
  const seen = new Set()
  const models = []
  for (const row of rows.slice(0, 1000)) {
    if (!isRecord(row) || typeof row.id !== 'string' || !row.id.trim() || row.id.length > 200 || seen.has(row.id)) continue
    seen.add(row.id)
    models.push(Object.freeze({ id: row.id, displayName: typeof row.displayName === 'string' ? row.displayName.slice(0, 200) : row.id, ownedBy: typeof row.owned_by === 'string' ? row.owned_by.slice(0, 100) : '', deprecated: row.deprecated === true }))
  }
  models.sort((a, b) => a.id.localeCompare(b.id))
  return Object.freeze({ source: 'provider', fetchedAt, freshness: 'fresh', models: Object.freeze(models) })
}

export function initialState() {
  return { settings: defaultSettings(), revision: 0, loaded: false, busy: false, error: null, notice: null, activeTab: 'general', activeScreen: 'home', activeTaskId: null, taskDetail: null, detailLoading: false, detailError: null, tasks: [], tasksLoaded: false, tasksLoading: false, createItems: [], createLoading: false, createError: null, taskListMeta: { total: 0, totalReadable: 0, totalRecognized: 0, pageReadable: 0, hasMore: false, unreadableTotal: 0, unreadableTruncated: false, pageUnreadableTotal: 0, pageUnreadableTruncated: false }, models: [], modelsFetchedAt: null, modelFreshness: 'none' }
}

export function reducer(state, action) {
  switch (action.type) {
    case 'loaded':
      return { ...state, settings: normalizeSettings(action.settings), revision: action.revision, loaded: true, busy: false, error: null }
    case 'patch':
      return { ...state, settings: normalizeSettings({ ...state.settings, ...action.patch, features: { ...state.settings.features, ...(action.patch?.features || {}) } }) }
    case 'tab': return { ...state, activeTab: action.id }
    case 'screen': return { ...state, activeScreen: action.id }
    case 'busy': return { ...state, busy: action.value, error: null }
    case 'error': return { ...state, busy: false, tasksLoading: false, detailLoading: false, createLoading: false, error: action.message }
    case 'notice': return { ...state, busy: false, notice: action.message }
    case 'models': return { ...state, models: action.catalog.models, modelsFetchedAt: action.catalog.fetchedAt, modelFreshness: action.catalog.freshness, busy: false }
    case 'detail-select': return { ...state, activeTaskId: action.taskId, taskDetail: null, detailLoading: false, detailError: null, error: null }
    case 'detail-loading': return { ...state, detailLoading: true, detailError: null, error: null }
    case 'detail': return { ...state, taskDetail: action.detail, detailLoading: false, detailError: null, error: null }
    case 'detail-error': return { ...state, detailLoading: false, detailError: action.message }
    case 'create-select': return { ...state, createItems: action.items, createError: null, error: null }
    case 'create-loading': return { ...state, createLoading: true, createError: null, error: null }
    case 'create-cancel': return { ...state, createLoading: false, createError: null, error: null }
    case 'create-result': return { ...state, createLoading: false, createItems: [], createError: null, error: null }
    case 'create-error': return { ...state, createLoading: false, createError: action.message }
    case 'tasks-loading': return { ...state, tasksLoading: true, error: null }
    case 'tasks': return {
      ...state,
      tasks: Array.isArray(action.result?.tasks) ? action.result.tasks : [],
      tasksLoaded: true,
      tasksLoading: false,
      error: null,
      taskListMeta: {
        total: Number.isSafeInteger(action.result?.total) ? action.result.total : (Array.isArray(action.result?.tasks) ? action.result.tasks.length : 0),
        totalReadable: Number.isSafeInteger(action.result?.totalReadable) ? action.result.totalReadable : (Number.isSafeInteger(action.result?.total) ? action.result.total : (Array.isArray(action.result?.tasks) ? action.result.tasks.length : 0)),
        totalRecognized: Number.isSafeInteger(action.result?.totalRecognized) ? action.result.totalRecognized : (Number.isSafeInteger(action.result?.total) ? action.result.total : (Array.isArray(action.result?.tasks) ? action.result.tasks.length : 0)),
        pageReadable: Number.isSafeInteger(action.result?.pageReadable) ? action.result.pageReadable : (Array.isArray(action.result?.tasks) ? action.result.tasks.length : 0),
        hasMore: action.result?.hasMore === true,
        unreadableTotal: Number.isSafeInteger(action.result?.unreadableTotal) ? action.result.unreadableTotal : (Array.isArray(action.result?.unreadable) ? action.result.unreadable.length : 0),
        unreadableTruncated: action.result?.unreadableTruncated === true,
        pageUnreadableTotal: Number.isSafeInteger(action.result?.pageUnreadableTotal) ? action.result.pageUnreadableTotal : 0,
        pageUnreadableTruncated: action.result?.pageUnreadableTruncated === true,
      },
    }
    case 'reset': return { ...initialState(), loaded: true, activeTab: state.activeTab, activeScreen: state.activeScreen, activeTaskId: state.activeTaskId, taskDetail: state.taskDetail, tasks: state.tasks, tasksLoaded: state.tasksLoaded, taskListMeta: state.taskListMeta, createItems: state.createItems }
    default: throw new Error('Unknown UI action')
  }
}
