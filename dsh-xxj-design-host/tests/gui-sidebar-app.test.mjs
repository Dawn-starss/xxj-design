import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'

const root = new URL('../', import.meta.url)

test('sidebar client keeps the proven DSH registration and validated same-origin bridge contract', async () => {
  const client = await readFile(new URL('client.js', root), 'utf8')
  const html = await readFile(new URL('client/gui.html', root), 'utf8')
  const app = await readFile(new URL('client/app.js', root), 'utf8')
  const pkg = JSON.parse(await readFile(new URL('package.json', root), 'utf8'))
  assert.match(client, /inject:\s*\['slots',\s*'sidebarRight',\s*'sidebarRightTabs'\]/)
  assert.match(client, /sidebarRightTabs\.register\(/)
  assert.match(client, /keepMounted:\s*true/)
  assert.match(client, /slots\.inject\('sidebar\.right\.pane\.tab'/)
  assert.match(client, /inject:\s*\(sessionId\)\s*=>\s*\(\{[^}]*sid:\s*sessionId[^}]*sessionId/)
  assert.match(client, /'data-slot':\s*'main'/)
  assert.match(client, /gui\?surface=sidebar/)
  assert.match(client, /event\.origin !== window\.location\.origin/)
  assert.match(client, /event\.source !== frameRef\.current\?\.contentWindow/)
  assert.match(client, /data\.protocol !== MESSAGE_PROTOCOL/)
  assert.match(client, /onlyKeys\(data, \['source', 'protocol', 'type'\]\)/)
  assert.match(client, /data\.type === 'booting'/)
  assert.match(client, /data\.type === 'error'/)
  assert.match(client, /onLoad: \(\) => \{ setStatus\('正在连接工作台…'\)/)
  assert.doesNotMatch(client, /onLoad:[^\n]*工作台已连接/)
  assert.match(client, /type: 'context', sessionId, surface: 'sidebar', revision/)
  assert.match(client, /type: 'sync-request'/)
  assert.match(app, /data\.type === 'sync-request'/)
  assert.match(app, /sidebarBootstrapState = 'ready'/)
  assert.match(app, /sidebarBootstrapState = 'error'/)
  assert.match(html, /id="sidebarbar"/)
  assert.match(html, /id="sidebarNav"/)
  assert.match(html, /body\.surface-sidebar/)
  assert.match(app, /SIDEBAR_MESSAGE_PROTOCOL = 1/)
  assert.match(app, /notifySidebar\('booting'\)/)
  assert.match(app, /notifySidebar\('error'\)/)
  assert.match(app, /event\.origin !== window\.location\.origin/)
  assert.match(app, /event\.source !== window\.parent/)
  assert.match(app, /data\.protocol !== SIDEBAR_MESSAGE_PROTOCOL/)
  assert.match(app, /onlySidebarKeys\(data, \['source', 'protocol', 'type', 'sessionId', 'surface', 'revision'\]\)/)
  assert.match(app, /data\.revision >= sidebarContextRevision/)
  for (const file of ['client.js', 'client/gui.html', 'client/app.js', 'client/ui-core.js', 'client/tokens.css', 'client/components.css', 'locale/en.json', 'locale/zh.json']) assert.ok(pkg.files.includes(file), file)
  assert.equal(pkg.files.includes('locale'), false)
  assert.equal(pkg.exports['./locale/*.json'], './locale/*.json')
  const en = JSON.parse(await readFile(new URL('locale/en.json', root), 'utf8'))
  const zh = JSON.parse(await readFile(new URL('locale/zh.json', root), 'utf8'))
  assert.equal(en.meta.title, 'Product Page Designer')
  assert.equal(en.meta.description, 'Local-first product page design agent hosted inside DSH')
  assert.equal(zh.meta.title, '商品页设计师')
  assert.equal(zh.meta.description, '内置于 DSH 的本地优先商品页设计 Agent')
})

test('sidebar client opens the registered tab once after each session surface mounts and exposes a guide reopen entry', async () => {
  const source = await readFile(new URL('client.js', root), 'utf8')
  const timers = []
  const disposers = []
  let plugin
  const window = { __ModuleLoader__: { load: ({ factory }) => { plugin = factory(() => ({})) } } }
  runInNewContext(source, { window, Object, setTimeout: (fn) => { timers.push(fn); return timers.length }, clearTimeout: () => {} })
  let currentSession
  let adopted = false
  const mountedListeners = new Set()
  const opened = []
  const registrations = []
  const ctx = {
    effect: (fn) => { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose) },
    slots: {
      inject: (_slot, register) => register(),
      register: () => () => {},
    },
    sidebarRightTabs: { register: (definition) => { registrations.push(definition); return () => {} } },
    sidebarRight: {
      mounted: {
        getSnapshot: () => currentSession,
        subscribe: (fn) => { mountedListeners.add(fn); return () => mountedListeners.delete(fn) },
      },
      tabsIn: () => [],
      openTab: (kind) => { if (!adopted) throw new Error('surface not adopted'); opened.push(kind) },
    },
  }
  plugin.apply(ctx)
  assert.equal(registrations.length, 1)
  assert.equal(registrations[0].kind, 'listing-design')
  assert.equal(registrations[0].keepMounted, true)
  assert.equal(typeof registrations[0].title, 'function')
  assert.equal(registrations[0].title('session-address'), '商品页设计师')
  assert.equal(registrations[0].guide.length, 1)
  assert.equal(registrations[0].guide[0].id, 'open-listing-design')
  assert.equal(registrations[0].guide[0].order, 0)
  assert.equal(registrations[0].guide[0].title(), '商品页设计师')
  assert.equal(registrations[0].guide[0].description(), '打开商品页设计工作台')
  currentSession = 'session-1'
  for (const listener of mountedListeners) listener()
  assert.deepEqual(opened, [])
  assert.equal(timers.length, 1)
  timers.shift()()
  assert.deepEqual(opened, [])
  assert.equal(timers.length, 1)
  adopted = true
  timers.shift()()
  assert.deepEqual(opened, ['listing-design'])
  for (const listener of mountedListeners) listener()
  assert.equal(timers.length, 0)
  currentSession = 'session-2'
  for (const listener of mountedListeners) listener()
  assert.equal(timers.length, 1)
  timers.shift()()
  assert.deepEqual(opened, ['listing-design', 'listing-design'])
  for (const dispose of disposers) dispose()
  assert.equal(mountedListeners.size, 0)
})

test('sidebar tab retries are bounded, abandon stale sessions, and are cleared on dispose', async () => {
  const source = await readFile(new URL('client.js', root), 'utf8')
  const timers = new Map()
  const disposers = []
  const mountedListeners = new Set()
  const opened = []
  let nextTimer = 1
  let plugin
  let currentSession
  const window = { __ModuleLoader__: { load: ({ factory }) => { plugin = factory(() => ({})) } } }
  runInNewContext(source, {
    window,
    Object,
    setTimeout: (fn) => { const id = nextTimer++; timers.set(id, fn); return id },
    clearTimeout: (id) => timers.delete(id),
  })
  const ctx = {
    effect: (fn) => { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose) },
    slots: { inject: (_slot, register) => register(), register: () => () => {} },
    sidebarRightTabs: { register: () => () => {} },
    sidebarRight: {
      mounted: {
        getSnapshot: () => currentSession,
        subscribe: (fn) => { mountedListeners.add(fn); return () => mountedListeners.delete(fn) },
      },
      tabsIn: () => [],
      openTab: (kind) => { opened.push(kind); throw new Error('surface unavailable') },
    },
  }
  plugin.apply(ctx)
  currentSession = 'session-exhaust'
  for (const listener of mountedListeners) listener()
  while (timers.size) {
    const [id, fn] = timers.entries().next().value
    timers.delete(id)
    fn()
  }
  assert.deepEqual(opened, ['listing-design', 'listing-design', 'listing-design', 'listing-design'])
  assert.equal(timers.size, 0)

  currentSession = 'session-stale'
  for (const listener of mountedListeners) listener()
  assert.equal(timers.size, 1)
  currentSession = 'session-current'
  while (timers.size) {
    const [id, fn] = timers.entries().next().value
    timers.delete(id)
    fn()
  }
  assert.equal(opened.length, 4)
  assert.equal(timers.size, 0)

  currentSession = 'session-dispose'
  for (const listener of mountedListeners) listener()
  assert.equal(timers.size, 1)
  for (const dispose of disposers) dispose()
  assert.equal(timers.size, 0)
  assert.equal(mountedListeners.size, 0)
})

test('sidebar parent installs its listener before resync and recovers a missed ready', async () => {
  const source = await readFile(new URL('client.js', root), 'utf8')
  const effects = []
  const refs = []
  const statuses = []
  const messages = []
  const listeners = new Map()
  const frameWindow = { postMessage: (message, origin) => messages.push({ message, origin }) }
  const React = {
    createElement: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
    useRef: (initial) => { const ref = { current: initial }; refs.push(ref); return ref },
    useState: (initial) => [initial, (value) => statuses.push(value)],
    useCallback: (fn) => fn,
    useEffect: (fn) => effects.push(fn),
  }
  const window = {
    location: { origin: 'http://127.0.0.1:49890' },
    addEventListener: (type, handler) => listeners.set(type, handler),
    removeEventListener: (type, handler) => { if (listeners.get(type) === handler) listeners.delete(type) },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    open() {},
  }
  const document = {
    documentElement: { dataset: {}, style: { setProperty() {}, removeProperty() {} } },
    body: { dataset: {} },
  }
  let plugin
  const loaderWindow = { ...window, __ModuleLoader__: { load: ({ factory }) => { plugin = factory(() => React) } } }
  runInNewContext(source, { window: loaderWindow, document, Object, MutationObserver: undefined })
  const registrations = []
  const ctx = {
    effect: (fn) => fn(),
    slots: {
      inject: (_slot, register) => register(),
      register: (descriptor, component) => { registrations.push({ slot: descriptor.name, component }); return component },
    },
    sidebarRightTabs: { register: () => () => {} },
  }
  plugin.apply(ctx)
  const panel = registrations.find(({ slot }) => slot === 'sidebar.right.pane.tab').component
  const tree = panel({ sid: 'session-parent-test' })
  refs[0].current = { contentWindow: frameWindow }
  assert.equal(listeners.has('message'), false)
  const cleanup = effects[0]()
  assert.equal(listeners.has('message'), true)
  assert.ok(messages.some(({ message }) => message.type === 'sync-request'))
  listeners.get('message')({ origin: window.location.origin, source: frameWindow, data: { source: 'dsh-xxj-design-gui', protocol: 1, type: 'ready' } })
  assert.ok(statuses.includes('工作台已连接 · 当前会话已联动'))
  const beforeInvalid = messages.length
  listeners.get('message')({ origin: 'https://evil.invalid', source: frameWindow, data: { source: 'dsh-xxj-design-gui', protocol: 1, type: 'ready' } })
  assert.equal(messages.length, beforeInvalid)
  listeners.get('message')({ origin: window.location.origin, source: {}, data: { source: 'dsh-xxj-design-gui', protocol: 1, type: 'ready' } })
  assert.equal(messages.length, beforeInvalid)
  listeners.get('message')({ origin: window.location.origin, source: frameWindow, data: { source: 'dsh-xxj-design-gui', protocol: 2, type: 'ready' } })
  assert.equal(messages.length, beforeInvalid)
  listeners.get('message')({ origin: window.location.origin, source: frameWindow, data: { source: 'dsh-xxj-design-gui', protocol: 1, type: 'ready', extra: true } })
  assert.equal(messages.length, beforeInvalid)
  listeners.get('message')({ origin: window.location.origin, source: frameWindow, data: { source: 'dsh-xxj-design-gui', protocol: 1, type: 'unknown' } })
  assert.equal(messages.length, beforeInvalid)
  const beforeLoad = messages.filter(({ message }) => message.type === 'sync-request').length
  tree.props.children[1].props.onLoad()
  assert.equal(messages.filter(({ message }) => message.type === 'sync-request').length, beforeLoad + 1)
  cleanup()
})

test('sidebar surface renders compact navigation, creates tasks, and accepts only validated host messages', async () => {
  const messages = []
  const listeners = new Map()
  const classes = new Set()
  const styleValues = new Map()
  const nodes = new Map([
    ['#notice', { hidden: true, textContent: '', className: 'notice' }],
    ['#panel', { innerHTML: '', querySelectorAll: () => [] }],
    ['#pageTitle', { textContent: '' }],
    ['#pageSub', { textContent: '' }],
    ['#modeText', { textContent: '' }],
    ['#connection', { textContent: '' }],
    ['#nav', { innerHTML: '' }],
    ['#tabs', { innerHTML: '', hidden: false }],
    ['#layout', { classList: { toggle() {} } }],
    ['#sidebarbar', { hidden: true }],
    ['#sidebarNav', { innerHTML: '' }],
    ['#sidebarMode', { textContent: '' }],
    ['#refreshTasks', { addEventListener() {} }],
  ])
  let clickHandler
  globalThis.document = {
    body: { classList: { add: (value) => classes.add(value) } },
    documentElement: {
      dataset: {},
      style: {
        setProperty: (key, value) => styleValues.set(key, value),
        removeProperty: (key) => styleValues.delete(key),
      },
    },
    addEventListener(type, handler) { if (type === 'click') clickHandler = handler },
    querySelector(selector) { return nodes.get(selector) || null },
    querySelectorAll() { return [] },
  }
  globalThis.window = {
    location: { search: '?surface=sidebar', origin: 'http://127.0.0.1:49890' },
    parent: { postMessage: (message, origin) => messages.push({ message, origin }) },
    addEventListener(type, handler) { listeners.set(type, handler) },
  }
  globalThis.__XXJ_GUI_AUTOBOOT__ = false
  const { CAPABILITY_MANIFEST, defaultSettings } = await import('../client/ui-core.js')
  let failTasks = false
  globalThis.fetch = async (_url, options) => {
    const method = options?.body ? JSON.parse(options.body).method : 'capabilities.get'
    if (method === 'capabilities.get') return { json: async () => ({ ok: true, result: CAPABILITY_MANIFEST }) }
    if (method === 'settings.get') return { json: async () => ({ ok: true, result: { settings: defaultSettings(), revision: 0, secrets: { cloud: { configured: false } } } }) }
    if (method === 'tasks.list') {
      if (failTasks) return { json: async () => ({ ok: false, error: { message: 'tasks unavailable' } }) }
      return { json: async () => ({ ok: true, result: { tasks: [], unreadable: [], unreadableTotal: 0, total: 0, totalReadable: 0, totalRecognized: 0, limit: 100, offset: 0, hasMore: false, unreadableTruncated: false, pageUnreadable: [], pageUnreadableTotal: 0, pageUnreadableTruncated: false } }) }
    }
    throw new Error('unexpected method: ' + method)
  }
  const app = await import('../client/app.js?sidebar-regression')
  const onMessage = listeners.get('message')
  assert.equal(typeof onMessage, 'function')
  await app.boot()
  assert.ok(classes.has('surface-sidebar'))
  assert.equal(nodes.get('#sidebarbar').hidden, false)
  assert.match(nodes.get('#sidebarNav').innerHTML, /任务/)
  assert.match(nodes.get('#sidebarNav').innerHTML, /设计台/)
  assert.match(nodes.get('#sidebarNav').innerHTML, /设置/)
  assert.equal(nodes.get('#sidebarMode').textContent, '本地')
  assert.ok(messages.some(({ message, origin }) => message.type === 'ready' && message.protocol === 1 && origin === 'http://127.0.0.1:49890'))

  messages.length = 0
  onMessage({ origin: 'http://127.0.0.1:49890', source: globalThis.window.parent, data: { source: 'dsh-xxj-design-sidebar', protocol: 1, type: 'sync-request' } })
  assert.deepEqual(messages.map(({ message }) => message.type), ['ready'])
  messages.length = 0
  onMessage({ origin: 'http://127.0.0.1:49890', source: globalThis.window.parent, data: { source: 'dsh-xxj-design-sidebar', protocol: 1, type: 'sync-request', extra: true } })
  assert.deepEqual(messages, [])
  onMessage({ origin: 'http://127.0.0.1:49890', source: globalThis.window.parent, data: { source: 'dsh-xxj-design-sidebar', protocol: 1, type: 'context', sessionId: 'session-recovery', surface: 'sidebar', revision: 1 } })
  assert.deepEqual(messages, [])

  messages.length = 0
  failTasks = true
  await app.boot()
  assert.deepEqual(messages.map(({ message }) => message.type), ['booting', 'error'])
  assert.equal(messages.some(({ message }) => message.type === 'ready'), false)
  messages.length = 0
  onMessage({ origin: 'http://127.0.0.1:49890', source: globalThis.window.parent, data: { source: 'dsh-xxj-design-sidebar', protocol: 1, type: 'sync-request' } })
  assert.deepEqual(messages.map(({ message }) => message.type), ['error'])
  messages.length = 0
  failTasks = false

  clickHandler({ target: { closest: (selector) => selector === '#sidebarCreate' ? {} : null } })
  assert.match(nodes.get('#panel').innerHTML, /新建任务/)
  clickHandler({ target: { closest: (selector) => selector === '[data-screen]' ? { dataset: { screen: 'settings' } } : null } })
  assert.equal(nodes.get('#pageTitle').textContent, '设置')
  assert.match(nodes.get('#sidebarNav').innerHTML, /aria-current="page"/)

  onMessage({ origin: 'https://evil.invalid', source: globalThis.window.parent, data: { source: 'dsh-xxj-design-sidebar', protocol: 1, type: 'theme', theme: 'dark', variables: { '--dsh-bg': '#000000' } } })
  assert.equal(document.documentElement.dataset.theme, undefined)
  onMessage({ origin: 'http://127.0.0.1:49890', source: {}, data: { source: 'dsh-xxj-design-sidebar', protocol: 1, type: 'theme', theme: 'dark', variables: { '--dsh-bg': '#000000' } } })
  assert.equal(document.documentElement.dataset.theme, undefined)
  onMessage({ origin: 'http://127.0.0.1:49890', source: globalThis.window.parent, data: { source: 'dsh-xxj-design-sidebar', protocol: 2, type: 'theme', theme: 'dark', variables: { '--dsh-bg': '#000000' } } })
  assert.equal(document.documentElement.dataset.theme, undefined)
  onMessage({ origin: 'http://127.0.0.1:49890', source: globalThis.window.parent, data: { source: 'dsh-xxj-design-sidebar', protocol: 1, type: 'theme', theme: 'dark', variables: { '--dsh-bg': '#000000' }, extra: true } })
  assert.equal(document.documentElement.dataset.theme, undefined)
  onMessage({ origin: 'http://127.0.0.1:49890', source: globalThis.window.parent, data: { source: 'dsh-xxj-design-sidebar', protocol: 1, type: 'theme', theme: 'dark', variables: { '--dsh-bg': '#111111', '--dsh-fg': 'url(https://evil.invalid)' } } })
  assert.equal(document.documentElement.dataset.theme, 'dark')
  assert.equal(styleValues.get('--dsh-bg'), '#111111')
  assert.equal(styleValues.has('--dsh-fg'), false)

  onMessage({ origin: 'http://127.0.0.1:49890', source: globalThis.window.parent, data: { source: 'dsh-xxj-design-sidebar', protocol: 1, type: 'context', sessionId: 'session-new', surface: 'sidebar', revision: 2 } })
  assert.deepEqual(app.getSidebarContext(), { sessionId: 'session-new', revision: 2 })
  onMessage({ origin: 'http://127.0.0.1:49890', source: globalThis.window.parent, data: { source: 'dsh-xxj-design-sidebar', protocol: 1, type: 'context', sessionId: 'session-stale', surface: 'sidebar', revision: 1 } })
  assert.deepEqual(app.getSidebarContext(), { sessionId: 'session-new', revision: 2 })
  onMessage({ origin: 'http://127.0.0.1:49890', source: globalThis.window.parent, data: { source: 'dsh-xxj-design-sidebar', protocol: 1, type: 'context', sessionId: 'session-extra', surface: 'sidebar', revision: 3, extra: true } })
  assert.deepEqual(app.getSidebarContext(), { sessionId: 'session-new', revision: 2 })
  onMessage({ origin: 'http://127.0.0.1:49890', source: globalThis.window.parent, data: { source: 'dsh-xxj-design-sidebar', protocol: 1, type: 'context', sessionId: 'session-latest', surface: 'sidebar', revision: 3 } })
  assert.deepEqual(app.getSidebarContext(), { sessionId: 'session-latest', revision: 3 })

  clickHandler({ target: { closest: (selector) => selector === '#expandGui' ? {} : null } })
  assert.ok(messages.some(({ message }) => message.type === 'open-full' && message.protocol === 1))
})
