window.__ModuleLoader__.load({
  id: 'dsh-xxj-design-host',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const PREFIX = '/api/__dsh_xxj_design'
    const TAB_ID = 'dsh-xxj-design-host'
    const TAB_KIND = 'listing-design'
    const MESSAGE_SOURCE = 'dsh-xxj-design-sidebar'
    const MESSAGE_PROTOCOL = 1
    const THEME_KEYS = ['--dsh-bg', '--dsh-card', '--dsh-side', '--dsh-fg', '--dsh-muted', '--dsh-line', '--dsh-hover', '--dsh-accent', '--dsh-btn', '--dsh-btn-fg', '--dsh-radius', '--dsh-font']
    const isRecord = (value) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return false
      const prototype = Object.getPrototypeOf(value)
      return prototype === Object.prototype || prototype === null
    }
    const onlyKeys = (value, keys) => isRecord(value) && Object.keys(value).every((key) => keys.includes(key))
    const shellStyle = { display: 'flex', flexDirection: 'column', width: '100%', height: '100%', minWidth: 0, minHeight: 0, color: 'var(--dsh-fg, #1f2329)', background: 'var(--dsh-bg, #f7f8fa)', font: '14px/1.5 var(--dsh-font, system-ui, sans-serif)' }
    const barStyle = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '8px 10px', borderBottom: '1px solid var(--dsh-line, #e5e7eb)', background: 'var(--dsh-card, #fff)', flex: '0 0 auto' }
    const titleStyle = { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 13, fontWeight: 600 }
    const statusStyle = { color: 'var(--dsh-muted, #646a73)', fontSize: 11, marginTop: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }
    const buttonStyle = { flex: 'none', border: '1px solid var(--dsh-line, #e5e7eb)', borderRadius: 8, padding: '5px 9px', background: 'var(--dsh-card, #fff)', color: 'var(--dsh-fg, #1f2329)', cursor: 'pointer', font: 'inherit', fontSize: 12 }
    const frameStyle = { display: 'block', width: '100%', height: '100%', minWidth: 0, minHeight: 0, border: 0, background: 'var(--dsh-bg, #f7f8fa)' }

    function readTheme() {
      const explicit = document.documentElement.dataset.theme || document.body?.dataset.theme
      const theme = explicit === 'dark' || explicit === 'light' ? explicit : (window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
      const computed = window.getComputedStyle(document.documentElement)
      const variables = {}
      for (const key of THEME_KEYS) {
        const value = computed.getPropertyValue(key).trim()
        if (value && value.length <= 256 && !/[;{}]|url\s*\(/i.test(value)) variables[key] = value
      }
      return { theme, variables }
    }

    function Panel({ sid, sessionId: injectedSessionId } = {}) {
      const frameRef = React.useRef(null)
      const contextRevision = React.useRef(0)
      const sessionId = typeof sid === 'string' ? sid : typeof injectedSessionId === 'string' ? injectedSessionId : ''
      const [status, setStatus] = React.useState('正在连接工作台…')

      const post = React.useCallback((message) => {
        const target = frameRef.current?.contentWindow
        if (!target) return
        target.postMessage({ source: MESSAGE_SOURCE, protocol: MESSAGE_PROTOCOL, ...message }, window.location.origin)
      }, [])

      const syncTheme = React.useCallback(() => post({ type: 'theme', ...readTheme() }), [post])
      const syncContext = React.useCallback((revision = contextRevision.current) => post({ type: 'context', sessionId, surface: 'sidebar', revision }), [post, sessionId])

      React.useEffect(() => {
        const revision = ++contextRevision.current
        const onMessage = (event) => {
          if (event.origin !== window.location.origin || event.source !== frameRef.current?.contentWindow) return
          const data = event.data
          if (!isRecord(data) || data.source !== 'dsh-xxj-design-gui' || data.protocol !== MESSAGE_PROTOCOL) return
          if (onlyKeys(data, ['source', 'protocol', 'type'])) {
            if (data.type === 'booting') {
              setStatus('工作台启动中…')
              syncTheme()
              syncContext(contextRevision.current)
            } else if (data.type === 'ready') {
              setStatus(sessionId ? '工作台已连接 · 当前会话已联动' : '工作台已连接')
              syncTheme()
              syncContext(contextRevision.current)
            } else if (data.type === 'error') {
              setStatus('工作台连接失败 · 请展开完整 GUI 检查')
              syncContext(contextRevision.current)
            } else if (data.type === 'open-full') {
              window.open(PREFIX + '/gui', '_blank', 'noopener,noreferrer')
            }
          }
        }
        window.addEventListener('message', onMessage)
        const media = window.matchMedia?.('(prefers-color-scheme: dark)')
        const onMediaChange = () => syncTheme()
        const observer = typeof MutationObserver === 'function' ? new MutationObserver(syncTheme) : null
        if (observer) {
          observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class', 'style'] })
          if (document.body) observer.observe(document.body, { attributes: true, attributeFilter: ['data-theme', 'class', 'style'] })
        }
        media?.addEventListener?.('change', onMediaChange)
        syncTheme()
        syncContext(revision)
        post({ type: 'sync-request' })
        return () => {
          window.removeEventListener('message', onMessage)
          media?.removeEventListener?.('change', onMediaChange)
          observer?.disconnect()
        }
      }, [sessionId, syncContext, syncTheme])

      return h('section', { 'data-slot': 'main', style: shellStyle },
        h('header', { style: barStyle },
          h('div', { style: { minWidth: 0 } },
            h('div', { style: titleStyle }, '商品页设计师'),
            h('div', { style: statusStyle, role: 'status', 'aria-live': 'polite' }, status)
          ),
          h('button', { type: 'button', style: buttonStyle, onClick: () => window.open(PREFIX + '/gui', '_blank', 'noopener,noreferrer') }, '展开完整工作台')
        ),
        h('iframe', {
          ref: frameRef,
          title: '商品页设计师工作台',
          src: PREFIX + '/gui?surface=sidebar',
          style: frameStyle,
          referrerPolicy: 'same-origin',
          onLoad: () => { setStatus('正在连接工作台…'); syncTheme(); syncContext(contextRevision.current); post({ type: 'sync-request' }) },
          onError: () => setStatus('工作台加载失败，请展开完整 GUI 检查宿主连接')
        })
      )
    }

    function Card() { return h(Panel) }
    return {
      name: 'dsh-xxj-design-host-client',
      inject: ['slots', 'sidebarRight', 'sidebarRightTabs'],
      apply(ctx) {
        ctx.effect(() => ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({ name: 'plugins.bundle.config', key: TAB_ID }, Card)))
        const disposeTab = ctx.sidebarRightTabs.register({
          id: TAB_ID,
          kind: TAB_KIND,
          title: () => '商品页设计师',
          priority: 'extension',
          keepMounted: true,
          guide: [{ id: 'open-listing-design', order: 0, title: () => '商品页设计师', description: () => '打开商品页设计工作台' }],
        })
        const mounted = ctx.sidebarRight?.mounted
        const openedSessions = new Set()
        const pendingSessions = new Map()
        const retryDelays = [0, 50, 250, 1000]
        const ensureTab = (sessionId, attempt = 0) => {
          if (!sessionId || openedSessions.has(sessionId)) return
          if (mounted?.getSnapshot?.() !== sessionId) {
            pendingSessions.delete(sessionId)
            return
          }
          try {
            const tabs = ctx.sidebarRight.tabsIn?.(sessionId) ?? []
            if (!tabs.some((tab) => tab.kind === TAB_KIND)) ctx.sidebarRight.openTab(TAB_KIND)
            openedSessions.add(sessionId)
            pendingSessions.delete(sessionId)
          } catch {
            const next = attempt + 1
            if (next < retryDelays.length) {
              const timer = setTimeout(() => ensureTab(sessionId, next), retryDelays[next])
              pendingSessions.set(sessionId, timer)
            } else {
              pendingSessions.delete(sessionId)
            }
          }
        }
        const scheduleTab = (sessionId) => {
          if (!sessionId || openedSessions.has(sessionId) || pendingSessions.has(sessionId)) return
          const timer = setTimeout(() => ensureTab(sessionId, 0), 0)
          pendingSessions.set(sessionId, timer)
        }
        if (mounted?.getSnapshot && mounted?.subscribe) {
          const unsubscribe = mounted.subscribe(() => scheduleTab(mounted.getSnapshot()))
          ctx.effect(() => () => {
            unsubscribe?.()
            for (const timer of pendingSessions.values()) clearTimeout(timer)
            pendingSessions.clear()
          })
        }
        scheduleTab(mounted?.getSnapshot?.())
        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: TAB_ID,
          inject: (sessionId) => ({ id: TAB_ID, title: '商品页设计师', sid: sessionId, sessionId }),
        }, Panel)))
        ctx.effect(() => () => disposeTab?.())
      }
    }
  }
})
