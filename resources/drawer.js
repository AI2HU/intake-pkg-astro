export function mountIntakeDrawer(config = {}) {
  if (window.__AI2H_INTAKE_MOUNTED__) return
  window.__AI2H_INTAKE_MOUNTED__ = true

  const STATUSES = ['received', 'unclear', 'scoped', 'qualified', 'completed', 'failed', 'archived']
  const CATEGORIES = ['feature', 'bug', 'ui']
  const CONSOLE_BUFFER_MAX = 100
  const CONSOLE_LEVELS = ['log', 'info', 'warn', 'error', 'debug']

  const LINK_TOKEN_PARAM = 'intake_token'

  /**
   * Reads a one-time sign-in token from `#intake_token=…` and removes it from the address
   * bar at once, so it never ends up in history or in `client_context.page_url`.
   */
  function takeLinkToken() {
    const hash = location.hash.replace(/^#/, '')
    if (!hash.includes(`${LINK_TOKEN_PARAM}=`)) return ''
    const params = new URLSearchParams(hash)
    const token = (params.get(LINK_TOKEN_PARAM) || '').trim()
    params.delete(LINK_TOKEN_PARAM)
    const rest = params.toString()
    try {
      const clean = `${location.pathname}${location.search}${rest ? `#${rest}` : ''}`
      history.replaceState(history.state, '', clean)
    } catch {
      // sandboxed iframe
    }
    return token
  }

  const initialLinkToken = takeLinkToken()

  const consoleBuffer = []

  function pushConsoleEntry(level, args) {
    let message = ''
    try {
      message = args
        .map((arg) => {
          if (typeof arg === 'string') return arg
          if (arg instanceof Error) return arg.stack || arg.message || String(arg)
          try {
            return JSON.stringify(arg)
          } catch {
            return String(arg)
          }
        })
        .join(' ')
    } catch {
      message = '[unserializable console args]'
    }
    if (message.length > 8000) message = message.slice(0, 8000)
    consoleBuffer.push({
      level,
      message,
      timestamp: new Date().toISOString(),
    })
    if (consoleBuffer.length > CONSOLE_BUFFER_MAX) {
      consoleBuffer.splice(0, consoleBuffer.length - CONSOLE_BUFFER_MAX)
    }
  }

  const originalConsole = {}
  for (const level of CONSOLE_LEVELS) {
    const original = console[level] ? console[level].bind(console) : console.log.bind(console)
    originalConsole[level] = original
    console[level] = (...args) => {
      pushConsoleEntry(level, args)
      return original(...args)
    }
  }

  const previousOnError = window.onerror
  window.onerror = function onIntakeError(message, source, lineno, colno, error) {
    const parts = [String(message || 'window.onerror')]
    if (source) parts.push(`at ${source}:${lineno || 0}:${colno || 0}`)
    if (error && error.stack) parts.push(String(error.stack))
    pushConsoleEntry('error', [parts.join(' ')])
    if (typeof previousOnError === 'function') {
      return previousOnError.apply(this, arguments)
    }
    return false
  }

  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason
    if (reason instanceof Error) {
      pushConsoleEntry('error', [`Unhandled rejection: ${reason.stack || reason.message}`])
    } else {
      pushConsoleEntry('error', [`Unhandled rejection: ${String(reason)}`])
    }
  })

  function snapshotClientContext() {
    return {
      user_agent: navigator.userAgent || '',
      page_url: location.href || '',
      console_logs: consoleBuffer.slice(-CONSOLE_BUFFER_MAX),
    }
  }

  const directMode = config.mode === 'direct'
  const apiBase = String(config.apiBase || '/__intake').replace(/\/$/, '')
  const MEMORY_KEY = `ai2h-intake:memory:${apiBase}`
  const WIDTH_KEY = `ai2h-intake:drawer-width:${apiBase}`
  const otpEnabled = config.otp !== false
  const SESSION_KEY = `ai2h-intake:session:${apiBase}`
  const REVEAL_KEY = `ai2h-intake:revealed:${apiBase}`
  const revealSequence = typeof config.shortcut === 'string' ? config.shortcut.toLowerCase() : ''
  const revealRequired = Boolean(revealSequence)

  function sessionHeaders(token) {
    return directMode ? { Authorization: `Bearer ${token}` } : { 'X-Intake-Session': token }
  }

  function csrfHeaders() {
    if (directMode) return {}
    const fromConfig = typeof config.csrfToken === 'string' ? config.csrfToken : ''
    const fromMeta = document.querySelector('meta[name="csrf-token"]')?.getAttribute('content') || ''
    const token = fromConfig || fromMeta
    return token ? { 'X-CSRF-Token': token } : {}
  }

  function readStoredSession() {
    try {
      const data = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null')
      if (!data || typeof data.token !== 'string' || typeof data.expiresAt !== 'string') return null
      if (Date.parse(data.expiresAt) <= Date.now()) {
        localStorage.removeItem(SESSION_KEY)
        return null
      }
      return data
    } catch {
      return null
    }
  }

  function storeSession(session) {
    try {
      if (session) localStorage.setItem(SESSION_KEY, JSON.stringify(session))
      else localStorage.removeItem(SESSION_KEY)
    } catch {
      // quota / private mode
    }
  }

  function readRevealed() {
    if (!revealRequired) return true
    if (readStoredSession()) return true
    try {
      return sessionStorage.getItem(REVEAL_KEY) === '1'
    } catch {
      return false
    }
  }

  function storeRevealed(revealed) {
    try {
      if (revealed) sessionStorage.setItem(REVEAL_KEY, '1')
      else sessionStorage.removeItem(REVEAL_KEY)
    } catch {
      // private mode
    }
  }

  const state = {
    /** Deletion waiting for the user's yes: 'all' or `target:<id>`. */
    confirm: null,
    revealed: readRevealed(),
    session: otpEnabled ? readStoredSession() : null,
    auth: {
      step: 'email',
      email: '',
      code: '',
      busy: false,
      error: '',
      info: '',
    },
    open: false,
    /** Quick menu above the launcher pill. */
    menuOpen: false,
    /** Element targeting mode is running: the launcher and drawer are hidden meanwhile. */
    targeting: false,
    /**
     * Changes picked in targeting mode, waiting to be sent: { id, label, desc, crop, page,
     * cropUrl, pageUrl, locator, files }. Saved in IndexedDB, so they survive page loads.
     */
    targets: [],
    /** Where the create form was opened from: '' (generic), 'bug' or 'idea'. */
    createKind: '',
    trackFilter: 'action',
    trackOk: '',
    /** Categories the user may use, from GET /authorization. `null` until loaded. */
    categories: null,
    authzLoading: false,
    authzError: '',
    tab: 'create',
    bodyDraft: '',
    /** The delivered request the draft follows up on ("Ça ne va pas"): { id, title }. */
    followUp: null,
    files: [],
    intakes: [],
    listTotal: 0,
    statusCounts: {},
    loadingList: false,
    submitting: false,
    clarifyDrafts: {},
    clarifyCategories: {},
    clarifyingId: null,
    clarifyError: '',
    clarifyOk: '',
    verifyingId: null,
    verifyError: '',
    verifyOk: '',
    archivingId: null,
    archiveError: '',
    archiveOk: '',
  }

  function loadMemory() {
    try {
      const raw = localStorage.getItem(MEMORY_KEY)
      if (!raw) return
      const data = JSON.parse(raw)
      if (!data || typeof data !== 'object') return

      if (data.tab === 'create') state.tab = 'create'
      // Older versions had separate clarify / verify / list tabs: they are all "Suivi" now.
      else if (['track', 'clarify', 'verify', 'list'].includes(data.tab)) state.tab = 'track'
      if (['action', 'progress', 'done'].includes(data.trackFilter)) state.trackFilter = data.trackFilter
      if (typeof data.bodyDraft === 'string') state.bodyDraft = data.bodyDraft
      if (data.followUp && typeof data.followUp.id === 'string') {
        state.followUp = { id: data.followUp.id, title: String(data.followUp.title || '') }
      }
      if (data.clarifyDrafts && typeof data.clarifyDrafts === 'object') {
        state.clarifyDrafts = data.clarifyDrafts
      }
      if (data.clarifyCategories && typeof data.clarifyCategories === 'object') {
        state.clarifyCategories = data.clarifyCategories
      }
    } catch {
      // ignore corrupt memory
    }
  }

  function saveMemory() {
    try {
      localStorage.setItem(
        MEMORY_KEY,
        JSON.stringify({
          tab: state.tab,
          trackFilter: state.trackFilter,
          bodyDraft: state.bodyDraft,
          followUp: state.followUp,
          clarifyDrafts: state.clarifyDrafts,
          clarifyCategories: state.clarifyCategories,
        })
      )
    } catch {
      // quota / private mode
    }
  }

  const FILES_DB = 'ai2h-intake-files'
  const FILES_STORE = 'drafts'

  function openFilesDb() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(FILES_DB, 1)
      request.onupgradeneeded = () => {
        const db = request.result
        if (!db.objectStoreNames.contains(FILES_STORE)) {
          db.createObjectStore(FILES_STORE)
        }
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
  }

  async function saveFilesMemory() {
    try {
      const records = state.files.map((entry) => ({
        id: entry.id,
        name: entry.file.name,
        type: entry.file.type,
        lastModified: entry.file.lastModified,
        blob: entry.file,
      }))
      const db = await openFilesDb()
      await new Promise((resolve, reject) => {
        const tx = db.transaction(FILES_STORE, 'readwrite')
        tx.objectStore(FILES_STORE).put(records, MEMORY_KEY)
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error)
      })
      db.close()
    } catch {
      // IndexedDB unavailable
    }
  }

  async function loadFilesMemory() {
    try {
      const db = await openFilesDb()
      const records = await new Promise((resolve, reject) => {
        const tx = db.transaction(FILES_STORE, 'readonly')
        const request = tx.objectStore(FILES_STORE).get(MEMORY_KEY)
        request.onsuccess = () => resolve(request.result || [])
        request.onerror = () => reject(request.error)
      })
      db.close()
      if (!Array.isArray(records) || records.length === 0) return

      revokePreviews()
      state.files = records
        .filter((rec) => rec && rec.blob)
        .map((rec) => {
          const file = new File([rec.blob], rec.name || 'capture.png', {
            type: rec.type || 'image/png',
            lastModified: rec.lastModified || Date.now(),
          })
          return {
            id: rec.id || `${file.name}-${file.size}-${Math.random()}`,
            file,
            previewUrl: URL.createObjectURL(file),
          }
        })
    } catch {
      // IndexedDB unavailable
    }
  }

  async function clearFilesMemory() {
    try {
      const db = await openFilesDb()
      await new Promise((resolve, reject) => {
        const tx = db.transaction(FILES_STORE, 'readwrite')
        tx.objectStore(FILES_STORE).put([], MEMORY_KEY)
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error)
      })
      db.close()
    } catch {
      // IndexedDB unavailable
    }
  }

  /*
   * Targeted changes are kept with the draft: a site without a client-side router
   * reloads the page on every link, and the list must survive it.
   */
  const TARGETS_KEY = `${MEMORY_KEY}:targets`
  let targetsSaving = Promise.resolve()

  function fileToRecord(entry) {
    return {
      id: entry.id,
      name: entry.file.name,
      type: entry.file.type,
      lastModified: entry.file.lastModified,
      blob: entry.file,
    }
  }

  function recordToFile(rec) {
    const file = new File([rec.blob], rec.name || 'fichier', {
      type: rec.type || rec.blob.type || 'application/octet-stream',
      lastModified: rec.lastModified || Date.now(),
    })
    return {
      id: rec.id || `${file.name}-${file.size}-${Math.random()}`,
      file,
      previewUrl: URL.createObjectURL(file),
    }
  }

  /** Saves the list as it is now. Saves run one after the other, so the last one wins. */
  function saveTargetsMemory() {
    const records = state.targets.map((target) => ({
      id: target.id,
      label: target.label,
      desc: target.desc,
      crop: target.crop || null,
      page: target.page || null,
      captureError: target.captureError || '',
      pageUrl: target.pageUrl,
      locator: target.locator || null,
      files: (target.files || []).map(fileToRecord),
    }))
    targetsSaving = targetsSaving
      .then(async () => {
        const db = await openFilesDb()
        await new Promise((resolve, reject) => {
          const tx = db.transaction(FILES_STORE, 'readwrite')
          tx.objectStore(FILES_STORE).put(records, TARGETS_KEY)
          tx.oncomplete = () => resolve()
          tx.onerror = () => reject(tx.error)
        })
        db.close()
      })
      .catch(() => {
        // IndexedDB unavailable: the list lives in this page only
      })
    return targetsSaving
  }

  async function loadTargetsMemory() {
    try {
      const db = await openFilesDb()
      const records = await new Promise((resolve, reject) => {
        const tx = db.transaction(FILES_STORE, 'readonly')
        const request = tx.objectStore(FILES_STORE).get(TARGETS_KEY)
        request.onsuccess = () => resolve(request.result || [])
        request.onerror = () => reject(request.error)
      })
      db.close()
      if (!Array.isArray(records) || records.length === 0 || state.targets.length > 0) return
      state.targets = records
        .filter((rec) => rec && rec.id && typeof rec.desc === 'string')
        .map((rec) => ({
          id: rec.id,
          label: rec.label || 'Élément',
          desc: rec.desc,
          crop: rec.crop || null,
          page: rec.page || null,
          cropUrl: rec.crop ? URL.createObjectURL(rec.crop) : '',
          captureError: rec.captureError || '',
          pageUrl: rec.pageUrl || location.href,
          locator: rec.locator || null,
          files: (Array.isArray(rec.files) ? rec.files : [])
            .filter((file) => file && file.blob)
            .map(recordToFile),
        }))
    } catch {
      // IndexedDB unavailable
    }
  }

  async function resetCreateForm() {
    state.bodyDraft = ''
    state.followUp = null
    revokePreviews()
    state.files = []
    state.createError = ''
    state.createOk = ''
    applyCategoryAccess()
    saveMemory()
    await clearFilesMemory()
  }

  function allowedCategories() {
    return Array.isArray(state.categories) ? state.categories : []
  }

  /** Drops clarify drafts for categories the user may no longer use. */
  function applyCategoryAccess() {
    if (!Array.isArray(state.categories)) return
    const allowed = state.categories
    for (const [id, category] of Object.entries(state.clarifyCategories)) {
      if (category && !allowed.includes(category)) delete state.clarifyCategories[id]
    }
  }

  async function loadAuthorization() {
    if (needsLogin() || state.authzLoading) return
    state.authzLoading = true
    state.authzError = ''
    render()
    try {
      const response = await apiFetch(`${apiBase}/authorization`, {
        headers: { Accept: 'application/json' },
      })
      if (response.status === 404) {
        // Intake API without per-user authorization: every category is allowed.
        state.categories = [...CATEGORIES]
      } else if (!response.ok) {
        throw new Error(await errorMessage(response, 'Impossible de charger vos autorisations'))
      } else {
        const payload = await response.json()
        const granted = Array.isArray(payload?.categories) ? payload.categories : []
        state.categories = CATEGORIES.filter((category) => granted.includes(category))
      }
      applyCategoryAccess()
      saveMemory()
    } catch (error) {
      state.authzError =
        error instanceof Error ? error.message : 'Impossible de charger vos autorisations'
    } finally {
      state.authzLoading = false
      render()
    }
  }

  function activeSession() {
    if (!otpEnabled || !state.session) return null
    if (Date.parse(state.session.expiresAt) <= Date.now()) {
      state.session = null
      storeSession(null)
      return null
    }
    return state.session
  }

  function needsLogin() {
    return otpEnabled && !activeSession()
  }

  function expireSession(message) {
    state.session = null
    state.categories = null
    storeSession(null)
    state.auth.step = 'email'
    state.auth.code = ''
    state.auth.error = message
    state.auth.info = ''
  }

  async function apiFetch(url, init = {}) {
    const session = activeSession()
    const headers = { ...(init.headers || {}) }
    if (session) Object.assign(headers, sessionHeaders(session.token))
    const response = await fetch(url, { ...init, headers })
    if (otpEnabled && response.status === 401) {
      expireSession('Session expirée, reconnectez-vous')
      throw new Error('Session expirée, reconnectez-vous')
    }
    return response
  }

  async function errorMessage(response, fallback) {
    const text = await response.text()
    try {
      const payload = JSON.parse(text)
      if (payload && typeof payload.error === 'string') return payload.error
      if (payload && typeof payload.detail === 'string') return payload.detail
      if (payload && Array.isArray(payload.detail)) {
        return payload.detail.map((item) => item?.msg || JSON.stringify(item)).join(', ')
      }
    } catch {
      // not JSON
    }
    return text || `${fallback} (${response.status})`
  }

  function focusAuthInput() {
    requestAnimationFrame(() => document.getElementById('ai2h-intake-auth-input')?.focus())
  }

  async function submitRequestOtp(event) {
    if (event) event.preventDefault()
    const email = state.auth.email.trim()
    if (!email || state.auth.busy) return

    state.auth.busy = true
    state.auth.error = ''
    state.auth.info = ''
    render()

    try {
      const response = await fetch(`${apiBase}/browser-auth/request-otp`, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          ...csrfHeaders(),
        },
        body: JSON.stringify({ email }),
      })
      if (!response.ok) throw new Error(await errorMessage(response, 'Envoi du code impossible'))
      state.auth.step = 'code'
      state.auth.code = ''
      state.auth.info = 'Si cet email est autorisé, un code vient de lui être envoyé.'
    } catch (error) {
      state.auth.error = error instanceof Error ? error.message : 'Envoi du code impossible'
    } finally {
      state.auth.busy = false
      render()
      focusAuthInput()
    }
  }

  async function submitVerifyOtp(event) {
    if (event) event.preventDefault()
    const code = state.auth.code.trim()
    if (!/^\d{6}$/.test(code) || state.auth.busy) {
      state.auth.error = 'Le code contient 6 chiffres'
      render()
      focusAuthInput()
      return
    }

    state.auth.busy = true
    state.auth.error = ''
    render()

    try {
      const response = await fetch(`${apiBase}/browser-auth/verify-otp`, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          ...csrfHeaders(),
        },
        body: JSON.stringify({ email: state.auth.email.trim(), code }),
      })
      if (response.status === 401) throw new Error('Code invalide ou expiré')
      if (!response.ok) throw new Error(await errorMessage(response, 'Vérification impossible'))
      const payload = await response.json()
      state.session = { token: payload.session_token, expiresAt: payload.expires_at }
      storeSession(state.session)
      state.auth = { step: 'email', email: state.auth.email, code: '', busy: false, error: '', info: '' }
      loadAuthorization()
      loadIntakes()
    } catch (error) {
      state.auth.error = error instanceof Error ? error.message : 'Vérification impossible'
      state.auth.busy = false
      render()
      focusAuthInput()
    }
  }

  function logout() {
    const session = activeSession()
    if (session) {
      fetch(`${apiBase}/browser-auth/logout`, {
        method: 'POST',
        headers: { ...sessionHeaders(session.token), ...csrfHeaders() },
      }).catch(() => {})
    }
    state.session = null
    state.categories = null
    storeSession(null)
    state.open = false
    state.revealed = !revealRequired
    storeRevealed(false)
    state.intakes = []
    state.listTotal = 0
    state.statusCounts = {}
    render()
  }

  /** Signs in with a one-time link token, then opens the drawer. A link always replaces
   * the current session: it may be meant for someone else. */
  async function exchangeLinkToken(token) {
    if (!token || !otpEnabled) return

    state.session = null
    state.categories = null
    storeSession(null)
    state.intakes = []
    state.listTotal = 0
    state.statusCounts = {}
    state.auth = { step: 'email', email: '', code: '', busy: true, error: '', info: '', linking: true }
    state.revealed = true
    storeRevealed(true)
    if (!state.open) openDrawer()
    else render()

    try {
      const response = await fetch(`${apiBase}/browser-auth/exchange`, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          ...csrfHeaders(),
        },
        body: JSON.stringify({ token }),
      })
      if (response.status === 401) {
        throw new Error('Ce lien de connexion a expiré ou a déjà servi. Recevez un code par email.')
      }
      if (!response.ok) throw new Error(await errorMessage(response, 'Connexion impossible'))
      const payload = await response.json()
      state.session = { token: payload.session_token, expiresAt: payload.expires_at }
      storeSession(state.session)
      state.auth = { step: 'email', email: '', code: '', busy: false, error: '', info: '' }
      loadAuthorization()
      loadIntakes()
    } catch (error) {
      state.auth = {
        step: 'email',
        email: '',
        code: '',
        busy: false,
        error: error instanceof Error ? error.message : 'Connexion impossible',
        info: '',
      }
      render()
      focusAuthInput()
    }
  }

  function toggleFromShortcut() {
    if (!state.revealed) {
      state.revealed = true
      storeRevealed(true)
      openDrawer()
      if (needsLogin()) focusAuthInput()
      return
    }
    if (state.open) {
      closeDrawer()
    } else {
      openDrawer()
      if (needsLogin()) focusAuthInput()
    }
  }


  /* -------------------------------------------------------------------------
   * Drawer width: a fixed width the user can widen by dragging its left edge.
   * ------------------------------------------------------------------------- */

  const DRAWER_MIN_WIDTH = 360
  const DRAWER_MAX_WIDTH = 960
  const DRAWER_WIDTH_STEP = 32

  function readDrawerWidth() {
    try {
      const value = Number(localStorage.getItem(WIDTH_KEY))
      return Number.isFinite(value) && value > 0 ? value : null
    } catch {
      return null
    }
  }

  /** User-chosen width in px, `null` for the default (28rem). */
  let drawerWidth = readDrawerWidth()

  function clampDrawerWidth(width) {
    const max = Math.max(DRAWER_MIN_WIDTH, Math.min(DRAWER_MAX_WIDTH, window.innerWidth - 48))
    return Math.round(Math.min(max, Math.max(DRAWER_MIN_WIDTH, width)))
  }

  function applyDrawerWidth(drawer) {
    if (!drawer) return
    if (drawerWidth) {
      drawer.style.setProperty('--ai2h-intake-drawer-width', `${clampDrawerWidth(drawerWidth)}px`)
    } else {
      drawer.style.removeProperty('--ai2h-intake-drawer-width')
    }
  }

  function saveDrawerWidth() {
    try {
      if (drawerWidth) localStorage.setItem(WIDTH_KEY, String(drawerWidth))
      else localStorage.removeItem(WIDTH_KEY)
    } catch {
      // quota / private mode
    }
  }

  function setDrawerWidth(width, drawer) {
    drawerWidth = width == null ? null : clampDrawerWidth(width)
    applyDrawerWidth(drawer)
    saveDrawerWidth()
  }

  let lastResizeDown = 0

  function startDrawerResize(event) {
    if (event.button !== 0) return
    event.preventDefault()
    const handle = event.currentTarget
    const drawer = handle.closest('.ai2h-intake-drawer')
    // Double-click (detected here: preventDefault above can swallow dblclick) resets the width.
    const now = Date.now()
    if (now - lastResizeDown < 350) {
      lastResizeDown = 0
      setDrawerWidth(null, drawer)
      return
    }
    lastResizeDown = now
    handle.setPointerCapture?.(event.pointerId)
    document.documentElement.classList.add('ai2h-intake-resizing')
    const onMove = (move) => {
      drawerWidth = clampDrawerWidth(window.innerWidth - move.clientX)
      applyDrawerWidth(drawer)
    }
    const onUp = () => {
      handle.removeEventListener('pointermove', onMove)
      handle.removeEventListener('pointerup', onUp)
      handle.removeEventListener('pointercancel', onUp)
      document.documentElement.classList.remove('ai2h-intake-resizing')
      saveDrawerWidth()
    }
    handle.addEventListener('pointermove', onMove)
    handle.addEventListener('pointerup', onUp)
    handle.addEventListener('pointercancel', onUp)
  }

  function renderResizeHandle() {
    return el('div', {
      className: 'ai2h-intake-resize',
      role: 'separator',
      tabindex: '0',
      'aria-orientation': 'vertical',
      'aria-label': 'Largeur du panneau',
      title: 'Glisser pour élargir · double-clic pour revenir à la largeur normale',
      onPointerdown: startDrawerResize,
      onKeydown: (event) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
        event.preventDefault()
        const drawer = event.currentTarget.closest('.ai2h-intake-drawer')
        const current = drawer.getBoundingClientRect().width
        setDrawerWidth(current + (event.key === 'ArrowLeft' ? DRAWER_WIDTH_STEP : -DRAWER_WIDTH_STEP), drawer)
      },
    })
  }

  function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag)
    for (const [key, value] of Object.entries(attrs)) {
      if (key === 'className') node.className = value
      else if (key === 'text') node.textContent = value
      else if (key === 'value') node.value = value == null ? '' : String(value)
      else if (key.startsWith('on') && typeof value === 'function') {
        node.addEventListener(key.slice(2).toLowerCase(), value)
      } else if (value !== undefined && value !== null) {
        node.setAttribute(key, String(value))
      }
    }
    for (const child of children) {
      if (child == null) continue
      node.append(child)
    }
    return node
  }

  function revokePreviews() {
    for (const file of state.files) {
      if (file.previewUrl) URL.revokeObjectURL(file.previewUrl)
    }
  }

  function formatDate(value) {
    try {
      return new Date(value).toLocaleString('fr-FR')
    } catch {
      return value
    }
  }

  function countByStatus(items) {
    const counts = Object.fromEntries(STATUSES.map((status) => [status, 0]))
    for (const item of items) {
      const status = item.intake_status
      if (Object.prototype.hasOwnProperty.call(counts, status)) {
        counts[status] += 1
      }
    }
    return counts
  }

  function canArchive(item) {
    if (!item || item.intake_status === 'archived') {
      return false
    }
    if (item.intake_status === 'completed') {
      return true
    }
    if (item.intake_status === 'scoped') {
      return false
    }
    return item.intake_status === 'received' || !item.intake_scope_id
  }

  function appendClarifyBody(existing, complement) {
    const base = String(existing || '').trim()
    const extra = String(complement || '').trim()
    const stamp = new Date().toLocaleString('fr-FR')
    const block = `Complément (${stamp}) :\n${extra}`
    return base ? `${base}\n\n---\n${block}` : block
  }

  async function submitClarify(intake) {
    if (state.clarifyingId) return
    const draft = String(state.clarifyDrafts[intake.intake_id] || '').trim()
    const category = state.clarifyCategories[intake.intake_id] || ''
    if (!draft && !CATEGORIES.includes(category)) {
      state.clarifyError = 'Écrivez votre réponse avant de l’envoyer'
      render()
      return
    }

    const payload = {}
    if (draft) payload.body = appendClarifyBody(intake.intake_body, draft)
    if (CATEGORIES.includes(category)) payload.category = category

    state.clarifyingId = intake.intake_id
    state.clarifyError = ''
    state.clarifyOk = ''
    render()

    try {
      const response = await apiFetch(`${apiBase}/intakes/${intake.intake_id}`, {
        method: 'PATCH',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          ...csrfHeaders(),
        },
        body: JSON.stringify(payload),
      })
      if (!response.ok) {
        throw new Error(await errorMessage(response, 'Échec de la mise à jour'))
      }
      delete state.clarifyDrafts[intake.intake_id]
      delete state.clarifyCategories[intake.intake_id]
      state.clarifyOk = 'Réponse envoyée, la demande repart en traitement'
      saveMemory()
      await loadIntakes()
    } catch (error) {
      state.clarifyError = error instanceof Error ? error.message : 'Échec de la mise à jour'
      render()
    } finally {
      state.clarifyingId = null
      render()
    }
  }

  async function loadIntakes() {
    state.loadingList = true
    render()
    try {
      const params = new URLSearchParams({ limit: '100', offset: '0' })
      const response = await apiFetch(`${apiBase}/intakes?${params.toString()}`, {
        headers: { Accept: 'application/json' },
      })
      if (!response.ok) throw new Error(`Impossible de charger les intakes (${response.status})`)
      const payload = await response.json()
      state.intakes = payload.items || []
      state.listTotal = typeof payload.total === 'number' ? payload.total : state.intakes.length
      state.statusCounts = countByStatus(state.intakes)
      state.listError = ''
      pruneLocators()
      // Opened from "Suivre mes demandes": show what waits on the user, if anything.
      if (pickTrackFilter) state.trackFilter = actionCount() > 0 ? 'action' : 'progress'
    } catch (error) {
      state.listError = error instanceof Error ? error.message : 'Impossible de charger les intakes'
      state.intakes = []
      state.listTotal = 0
      state.statusCounts = {}
    } finally {
      state.loadingList = false
      pickTrackFilter = false
      render()
    }
  }

  let pickTrackFilter = false

  async function submitVerify(intake) {
    if (state.verifyingId) return
    if (intake.intake_status !== 'completed' || intake.intake_verified_at) return

    state.verifyingId = intake.intake_id
    state.verifyError = ''
    state.verifyOk = ''
    render()

    try {
      const response = await apiFetch(`${apiBase}/intakes/${intake.intake_id}`, {
        method: 'PATCH',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          ...csrfHeaders(),
        },
        body: JSON.stringify({ verified_at: new Date().toISOString() }),
      })
      if (!response.ok) {
        throw new Error(await errorMessage(response, 'Échec de la vérification'))
      }
      state.verifyOk = 'Validé, merci !'
      await loadIntakes()
    } catch (error) {
      state.verifyError = error instanceof Error ? error.message : 'Échec de la vérification'
      render()
    } finally {
      state.verifyingId = null
      render()
    }
  }

  async function submitArchive(intake) {
    if (state.archivingId || !canArchive(intake)) return
    const title = String(intake.intake_title || 'cette demande').trim() || 'cette demande'
    if (!window.confirm(`Archiver « ${title} » ? Elle ne sera pas traitée.`)) return

    state.archivingId = intake.intake_id
    state.archiveError = ''
    state.archiveOk = ''
    state.listError = ''
    render()

    try {
      const response = await apiFetch(`${apiBase}/intakes/${intake.intake_id}/archive`, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          ...csrfHeaders(),
        },
      })
      if (!response.ok) {
        throw new Error(await errorMessage(response, 'Échec de l’archivage'))
      }
      state.archiveOk = 'Demande archivée'
      saveMemory()
      await loadIntakes()
    } catch (error) {
      state.archiveError = error instanceof Error ? error.message : 'Échec de l’archivage'
      render()
    } finally {
      state.archivingId = null
      render()
    }
  }

  function renderArchiveButton(intake) {
    if (!canArchive(intake)) return null
    const busy = state.archivingId === intake.intake_id
    return el('button', {
      type: 'button',
      className: 'ai2h-intake-btn ai2h-intake-btn--danger',
      text: busy ? 'Archivage…' : 'Archiver',
      disabled: busy || state.archivingId ? 'true' : undefined,
      onClick: (event) => {
        event.preventDefault()
        submitArchive(intake)
      },
    })
  }

  async function submitCreate(event) {
    event.preventDefault()
    if (state.submitting) return
    if (state.targets.length > 0) {
      await submitTargets()
      return
    }

    const body = String(state.bodyDraft || '').trim()

    if (!body) {
      state.createError = 'Les détails sont obligatoires'
      render()
      return
    }

    const payload = new FormData()
    payload.set('title', '')
    payload.set('body', body)
    payload.set('client_context', JSON.stringify(snapshotClientContext()))
    if (state.followUp) payload.set('linked_intake_id', state.followUp.id)
    for (const entry of state.files) {
      payload.append('files', entry.file, entry.file.name)
    }

    state.submitting = true
    state.createError = ''
    state.createOk = ''
    render()

    try {
      const response = await apiFetch(`${apiBase}/intakes`, {
        method: 'POST',
        headers: {
          ...csrfHeaders(),
        },
        body: payload,
      })
      if (!response.ok) {
        throw new Error(await errorMessage(response, 'Échec de la création'))
      }
      await resetCreateForm()
      state.createKind = ''
      state.trackOk = 'Demande envoyée'
      state.trackFilter = 'progress'
      state.tab = 'track'
      saveMemory()
      await loadIntakes()
    } catch (error) {
      state.createError = error instanceof Error ? error.message : 'Échec de la création'
      render()
    } finally {
      state.submitting = false
      render()
    }
  }


  let drawerMotion = 0

  function openDrawer(tab) {
    // A review action can reopen the drawer while it is still sliding shut.
    drawerMotion += 1
    state.closing = false
    state.open = true
    if (tab) state.tab = tab
    if (!needsLogin()) {
      loadAuthorization()
      loadIntakes()
    }
    render({ animateOpen: true })
  }

  function closeDrawer() {
    if (!state.open || state.closing) return

    const drawer = document.getElementById('ai2h-intake-drawer')
    const backdrop = document.querySelector('#ai2h-intake-root .ai2h-intake-backdrop')
    if (!drawer) {
      state.open = false
      render()
      return
    }

    const motion = ++drawerMotion
    state.closing = true
    drawer.classList.remove('is-open')
    if (backdrop) backdrop.classList.remove('is-open')

    let finished = false
    const finish = () => {
      if (motion !== drawerMotion || finished) return
      finished = true
      state.closing = false
      state.open = false
      render()
    }

    drawer.addEventListener(
      'transitionend',
      (event) => {
        if (event.target === drawer && event.propertyName === 'transform') finish()
      },
      { once: true }
    )
    setTimeout(finish, 400)
  }

  /** Same limit as the backend's INTAKE_UPLOAD_MAX_BYTES default. */
  const UPLOAD_MAX_BYTES = 250 * 1024 * 1024

  function isVideoFile(file) {
    return String(file?.type || '').startsWith('video/')
  }

  /** Images and videos of a file list; anything else, or too large, is refused with a message. */
  function acceptFiles(fileList) {
    const accepted = []
    const refused = []
    for (const file of Array.from(fileList || [])) {
      if (!file.type.startsWith('image/') && !isVideoFile(file)) {
        refused.push(`« ${file.name} » n’est ni une image ni une vidéo`)
        continue
      }
      if (file.size > UPLOAD_MAX_BYTES) {
        refused.push(`« ${file.name} » dépasse ${UPLOAD_MAX_BYTES / (1024 * 1024)} Mo`)
        continue
      }
      accepted.push({
        id: `${file.name}-${file.size}-${file.lastModified}-${Math.random()}`,
        file,
        previewUrl: URL.createObjectURL(file),
      })
    }
    state.createError = refused.length ? `${refused.join(' · ')}.` : ''
    return accepted
  }

  /** Files of a request written without targeted changes. */
  function addFiles(fileList) {
    state.files.push(...acceptFiles(fileList))
    saveFilesMemory()
    render()
  }

  /** Files of one targeted change: they are sent with its request only. */
  function addTargetFiles(target, fileList) {
    target.files = [...(target.files || []), ...acceptFiles(fileList)]
    saveTargetsMemory()
    render()
  }

  function removeTargetFile(target, id) {
    const entry = (target.files || []).find((item) => item.id === id)
    if (entry?.previewUrl) URL.revokeObjectURL(entry.previewUrl)
    target.files = (target.files || []).filter((item) => item.id !== id)
    saveTargetsMemory()
    render()
  }

  /** Opens the file picker; the chosen files go to `onFiles`. */
  function pickFiles(onFiles) {
    const input = el('input', {
      type: 'file',
      className: 'ai2h-intake-file-input',
      accept: 'image/*,video/*',
      multiple: 'true',
    })
    const done = () => input.remove()
    input.addEventListener('change', () => {
      onFiles(input.files)
      done()
    })
    input.addEventListener('cancel', done)
    document.body.append(input)
    input.click()
  }

  /** Drop zone props: files dropped on the element go to `onFiles`. */
  function dropProps(onFiles) {
    return {
      onDragover: (event) => {
        if (!event.dataTransfer?.types?.includes('Files')) return
        event.preventDefault()
        event.currentTarget.classList.add('is-dragover')
      },
      onDragleave: (event) => {
        event.currentTarget.classList.remove('is-dragover')
      },
      onDrop: (event) => {
        if (!event.dataTransfer?.files?.length) return
        event.preventDefault()
        event.currentTarget.classList.remove('is-dragover')
        onFiles(event.dataTransfer.files)
      },
    }
  }

  function removeFile(id) {
    const next = []
    for (const entry of state.files) {
      if (entry.id === id) {
        if (entry.previewUrl) URL.revokeObjectURL(entry.previewUrl)
      } else {
        next.push(entry)
      }
    }
    state.files = next
    saveFilesMemory()
    render()
  }

  function selectRegion() {
    return new Promise((resolve) => {
      const overlay = el('div', { className: 'ai2h-intake-capture-overlay' })
      const shade = el('div', { className: 'ai2h-intake-capture-shade' })
      const box = el('div', { className: 'ai2h-intake-capture-box' })
      const hint = el('div', {
        className: 'ai2h-intake-capture-hint',
        text: 'Glissez pour sélectionner une zone · Échap pour annuler',
      })
      overlay.append(shade, box, hint)
      document.body.append(overlay)

      let start = null

      function cleanup(result) {
        document.removeEventListener('keydown', onKey)
        overlay.remove()
        resolve(result)
      }

      function onKey(event) {
        if (event.key === 'Escape') cleanup(null)
      }

      document.addEventListener('keydown', onKey)

      overlay.addEventListener('mousedown', (event) => {
        event.preventDefault()
        start = { x: event.clientX, y: event.clientY }
        box.style.display = 'block'
        box.style.left = `${start.x}px`
        box.style.top = `${start.y}px`
        box.style.width = '0px'
        box.style.height = '0px'
      })

      overlay.addEventListener('mousemove', (event) => {
        if (!start) return
        const x = Math.min(start.x, event.clientX)
        const y = Math.min(start.y, event.clientY)
        const width = Math.abs(event.clientX - start.x)
        const height = Math.abs(event.clientY - start.y)
        box.style.left = `${x}px`
        box.style.top = `${y}px`
        box.style.width = `${width}px`
        box.style.height = `${height}px`
      })

      overlay.addEventListener('mouseup', (event) => {
        if (!start) return
        const x = Math.min(start.x, event.clientX)
        const y = Math.min(start.y, event.clientY)
        const width = Math.abs(event.clientX - start.x)
        const height = Math.abs(event.clientY - start.y)
        cleanup({ x, y, width, height })
      })
    })
  }

  const SCREENSHOT_LIB_URL = 'https://esm.sh/modern-screenshot@4.6.0'
  const CAPTURE_SKIP_ATTR = 'data-ai2h-intake-skip'
  const BLANK_PIXEL =
    'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'
  // Per remote asset (image, font, background). The library default is 30 s,
  // and a single stalled request used to block the whole capture that long.
  const CAPTURE_ASSET_TIMEOUT_MS = 2500
  // Hard ceiling so the drawer always comes back, whatever the page does.
  const CAPTURE_TOTAL_TIMEOUT_MS = 12000

  let screenshotLibPromise = null

  function loadScreenshotLib() {
    if (!screenshotLibPromise) {
      screenshotLibPromise = import(SCREENSHOT_LIB_URL).catch((error) => {
        screenshotLibPromise = null
        throw error
      })
    }
    return screenshotLibPromise
  }

  class CaptureTimeoutError extends Error {}

  function withTimeout(promise, ms) {
    let timer
    return Promise.race([
      promise.finally(() => clearTimeout(timer)),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new CaptureTimeoutError('La capture a pris trop de temps. Réessayez ou importez une image.')),
          ms
        )
      }),
    ])
  }

  function intersectsRect(box, rect) {
    return box.width > 0
      && box.height > 0
      && box.right > rect.x
      && box.left < rect.x + rect.width
      && box.bottom > rect.y
      && box.top < rect.y + rect.height
  }

  function videoFrameDataUrl(video) {
    try {
      if (video.readyState < 2 || !video.videoWidth) return ''
      const canvas = document.createElement('canvas')
      canvas.width = video.videoWidth
      canvas.height = video.videoHeight
      canvas.getContext('2d').drawImage(video, 0, 0)
      return canvas.toDataURL('image/jpeg', 0.9)
    } catch {
      return '' // cross-origin video: the canvas is tainted
    }
  }

  /**
   * modern-screenshot waits for every <img>/<video> on the page to load
   * (lazy images below the fold never do, so it sat there until its timeout),
   * then re-downloads every image, and reloads every video from scratch
   * with no timeout at all (a `preload="none"` video hung it forever).
   *
   * Only media inside the selection matters. For everything else we shadow
   * the properties the library reads so it treats them as already loaded,
   * and tag them so the clone swaps them for a blank pixel. Videos inside
   * the selection are replaced by their current frame. Returns a restore fn.
   */
  function prepareMediaForCapture(rect) {
    const restores = []
    const shadow = (node, key, value) => {
      Object.defineProperty(node, key, { configurable: true, get: () => value })
      restores.push(() => delete node[key])
    }

    for (const img of document.querySelectorAll('img')) {
      if (img.closest('#ai2h-intake-root')) continue
      if (img.complete && intersectsRect(img.getBoundingClientRect(), rect)) continue
      img.setAttribute(CAPTURE_SKIP_ATTR, '')
      restores.push(() => img.removeAttribute(CAPTURE_SKIP_ATTR))
      if (!img.complete) {
        shadow(img, 'complete', true)
        shadow(img, 'decode', () => Promise.resolve())
      }
    }

    for (const video of document.querySelectorAll('video')) {
      const visible = intersectsRect(video.getBoundingClientRect(), rect)
      const poster = (visible && videoFrameDataUrl(video)) || video.poster || BLANK_PIXEL
      // Empty sources make the library skip the load wait and use `poster`.
      shadow(video, 'currentSrc', '')
      shadow(video, 'src', '')
      shadow(video, 'poster', poster)
    }

    return () => {
      for (const restore of restores) restore()
    }
  }

  function blankSkippedMedia(clone) {
    if (!(clone instanceof Element)) return
    for (const img of clone.querySelectorAll(`img[${CAPTURE_SKIP_ATTR}]`)) {
      img.removeAttribute(CAPTURE_SKIP_ATTR)
      if (img.parentElement?.tagName === 'PICTURE') {
        for (const source of img.parentElement.querySelectorAll('source')) source.remove()
      }
      img.removeAttribute('srcset')
      img.removeAttribute('sizes')
      img.src = BLANK_PIXEL
    }
  }

  /**
   * Renders only the selected viewport rectangle. The cloned page keeps its
   * full layout size, but it is shifted so the selection sits at the origin
   * and the SVG/canvas is only as big as the selection — a full-page canvas
   * at devicePixelRatio 2 is slow and can exceed browser canvas limits.
   */
  async function captureDomRegion(rect, scale) {
    const { createContext, domToCanvas, destroyContext } = await loadScreenshotLib()
    const docEl = document.documentElement
    const restore = prepareMediaForCapture(rect)
    let context
    try {
      context = await createContext(docEl, {
        scale,
        width: docEl.scrollWidth,
        height: docEl.scrollHeight,
        timeout: CAPTURE_ASSET_TIMEOUT_MS,
        filter: (node) => {
          if (!(node instanceof Element)) return true
          return !node.classList?.contains('ai2h-intake-capture-overlay')
            && !node.classList?.contains('ai2h-intake-capture-busy')
            && node.id !== 'ai2h-intake-root'
            && node.id !== TARGET_ROOT_ID
        },
        onCloneNode: (clone) => {
          blankSkippedMedia(clone)
          if (clone instanceof HTMLElement) {
            const x = rect.x + window.scrollX
            const y = rect.y + window.scrollY
            clone.style.setProperty('transform', `translate(${-x}px, ${-y}px)`, 'important')
            clone.style.setProperty('transform-origin', '0 0', 'important')
          }
          context.width = rect.width
          context.height = rect.height
        },
      })
      return await domToCanvas(context)
    } finally {
      restore()
      if (context) destroyContext(context)
    }
  }

  function cropCanvas(source, sx, sy, sw, sh) {
    sw = Math.min(sw, source.width - sx)
    sh = Math.min(sh, source.height - sy)
    if (sw < 4 || sh < 4) throw new Error('La zone sélectionnée est trop petite')
    const crop = document.createElement('canvas')
    crop.width = sw
    crop.height = sh
    const ctx = crop.getContext('2d')
    if (!ctx) throw new Error('Impossible de créer le canevas de capture')
    ctx.drawImage(source, sx, sy, sw, sh, 0, 0, sw, sh)
    return crop
  }

  async function captureRegionCanvas(rect) {
    const scale = window.devicePixelRatio || 1
    try {
      return await withTimeout(captureDomRegion(rect, scale), CAPTURE_TOTAL_TIMEOUT_MS)
    } catch (error) {
      if (error instanceof CaptureTimeoutError) throw error
      // DOM rendering unavailable (library blocked by CSP, offline…): fall back
      // to asking the browser for a screen capture of the tab.
      const full = await captureViaDisplayMedia(scale)
      const scaleX = full.width / Math.max(1, window.innerWidth)
      const scaleY = full.height / Math.max(1, window.innerHeight)
      return cropCanvas(
        full,
        Math.round(rect.x * scaleX),
        Math.round(rect.y * scaleY),
        Math.round(rect.width * scaleX),
        Math.round(rect.height * scaleY)
      )
    }
  }

  async function captureViaDisplayMedia(scale) {
    if (!navigator.mediaDevices?.getDisplayMedia) {
      throw new Error('La capture d’écran n’est pas prise en charge dans ce navigateur')
    }

    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio: false,
      preferCurrentTab: true,
      selfBrowserSurface: 'include',
    })

    try {
      const track = stream.getVideoTracks()[0]
      const video = document.createElement('video')
      video.playsInline = true
      video.muted = true
      video.srcObject = stream
      await video.play()
      await new Promise((resolve) => {
        if (video.readyState >= 2) resolve()
        else video.onloadeddata = () => resolve()
      })
      await new Promise((resolve) => setTimeout(resolve, 80))

      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.round(video.videoWidth))
      canvas.height = Math.max(1, Math.round(video.videoHeight))
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error('Impossible de créer le canevas de capture')
      ctx.drawImage(video, 0, 0)
      track.stop()
      stream.getTracks().forEach((item) => item.stop())

      return canvas
    } catch (error) {
      stream.getTracks().forEach((item) => item.stop())
      throw error
    }
  }

  // ---------------------------------------------------------------------------
  // Targeting mode: point at an element of the page, describe the change.
  // Only pictures leave the browser (a crop of the element and a view of the
  // page with the element framed), never the page's code.
  // ---------------------------------------------------------------------------

  const TARGET_ROOT_ID = 'ai2h-intake-target'
  const CROP_MARGIN = 24
  const PAGE_VIEW_MAX_WIDTH = 1600
  const FRAME_COLOR = '#7c3aed'
  const QUICK_PHRASES = [
    'Changer le texte en « … »',
    'Changer la couleur en …',
    'Agrandir cet élément',
    'Déplacer vers …',
    'Supprimer cet élément',
  ]
  const TARGET_BLOCKED_EVENTS = [
    'pointerdown',
    'pointerup',
    'mousedown',
    'mouseup',
    'dblclick',
    'auxclick',
    'contextmenu',
    'touchstart',
    'touchend',
  ]
  const IS_MAC = /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || '')
  const SUBMIT_HINT = IS_MAC ? '⌘↵' : 'Ctrl ↵'
  const ICONS = {
    target: ['M12 2v3', 'M12 19v3', 'M2 12h3', 'M19 12h3'],
    up: ['M12 19V5', 'm6 11 6-6 6 6'],
    close: ['M18 6 6 18', 'm6 6 12 12'],
    pencil: ['M4 20h4L19 9l-4-4L4 16z'],
    bug: ['M9 8a3 3 0 0 1 6 0', 'M12 12v8', 'M3 13h4', 'M17 13h4', 'M5 7l2.5 2', 'M19 7l-2.5 2', 'M5 19l2.5-2', 'M19 19l-2.5-2'],
    bulb: ['M9 18h6', 'M10 21h4', 'M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1 2V16h5v-.1c0-.8.4-1.5 1-2A6 6 0 0 0 12 3z'],
    list: ['M4 6h16', 'M4 12h16', 'M4 18h10'],
    region: ['M4 8V4h4', 'M16 4h4v4', 'M20 16v4h-4', 'M8 20H4v-4'],
    external: ['M14 4h6v6', 'M20 4 10 14', 'M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5'],
    paperclip: ['m21 11-8.6 8.6a5 5 0 0 1-7.1-7.1l8.6-8.6a3.3 3.3 0 0 1 4.7 4.7l-8.6 8.6a1.7 1.7 0 0 1-2.4-2.4L15.5 7'],
    trash: ['M4 7h16', 'M10 11v6', 'M14 11v6', 'M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12', 'M9 7V4h6v3'],
    play: ['M8 5v14l11-7z'],
  }

  /** Target icon: crosshair paths plus two circles. */
  function targetIcon(attrs = {}) {
    const node = svgIcon(ICONS.target, attrs)
    const ns = 'http://www.w3.org/2000/svg'
    for (const r of [7, 2.5]) {
      const circle = document.createElementNS(ns, 'circle')
      circle.setAttribute('cx', '12')
      circle.setAttribute('cy', '12')
      circle.setAttribute('r', String(r))
      node.append(circle)
    }
    return node
  }

  let targeting = null
  let targetSeq = 0

  function truncate(text, max) {
    return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text
  }

  /** What the user sees for an element: its visible text, else a plain-language kind. */
  function elementLabel(node) {
    if (!(node instanceof Element)) return 'Zone dessinée'
    const text = (
      (node instanceof HTMLElement ? node.innerText : node.textContent) ||
      node.getAttribute('aria-label') ||
      node.getAttribute('alt') ||
      node.getAttribute('title') ||
      node.getAttribute('placeholder') ||
      ''
    )
      .replace(/\s+/g, ' ')
      .trim()
    if (text) return `« ${truncate(text, 48)} »`
    const tag = node.tagName.toLowerCase()
    if (tag === 'img' || tag === 'picture') return 'Image'
    if (tag === 'svg' || node.closest('svg')) return 'Icône'
    if (tag === 'video') return 'Vidéo'
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return 'Champ de formulaire'
    if (tag === 'button') return 'Bouton'
    if (tag === 'a') return 'Lien'
    return 'Bloc'
  }

  function isOwnNode(node) {
    return (
      node instanceof Element &&
      Boolean(
        node.closest(
          `#${TARGET_ROOT_ID}, #ai2h-intake-root, .ai2h-intake-capture-overlay`
        )
      )
    )
  }

  function isTargetable(node) {
    return (
      node instanceof Element &&
      node !== document.body &&
      node !== document.documentElement &&
      !isOwnNode(node)
    )
  }

  /** Viewport rectangle of the current hover or selection. */
  function currentTargetRect() {
    if (!targeting) return null
    const selected = targeting.selected
    if (selected?.region) {
      return {
        left: selected.region.x - window.scrollX,
        top: selected.region.y - window.scrollY,
        width: selected.region.width,
        height: selected.region.height,
      }
    }
    const node = selected ? selected.node : targeting.hovered
    if (!node || !node.isConnected) return null
    const rect = node.getBoundingClientRect()
    return { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
  }

  function drawTargetFrame() {
    if (!targeting) return
    const { box, label } = targeting
    const rect = currentTargetRect()
    if (!rect || rect.width < 1 || rect.height < 1) {
      box.hidden = true
      label.hidden = true
      return
    }
    const pad = 4
    box.hidden = false
    box.classList.toggle('is-selected', Boolean(targeting.selected))
    box.style.left = `${rect.left - pad}px`
    box.style.top = `${rect.top - pad}px`
    box.style.width = `${rect.width + pad * 2}px`
    box.style.height = `${rect.height + pad * 2}px`

    if (targeting.selected) {
      label.hidden = true
    } else {
      label.hidden = false
      label.textContent = elementLabel(targeting.hovered)
      const above = rect.top - pad - 34
      label.style.left = `${Math.max(8, Math.min(rect.left - pad, window.innerWidth - 320))}px`
      label.style.top = `${above >= 8 ? above : rect.top + rect.height + pad + 6}px`
    }
    positionPopover()
  }

  function scheduleTargetFrame() {
    if (!targeting || targeting.frame) return
    targeting.frame = requestAnimationFrame(() => {
      if (!targeting) return
      targeting.frame = 0
      drawTargetFrame()
    })
  }

  /** Puts `node` beside `rect` (or in the middle of the screen when there is none). */
  function placeFloating(node, rect) {
    const vw = window.innerWidth
    const vh = window.innerHeight
    const gap = 16
    const edge = 12
    const width = node.offsetWidth
    const height = node.offsetHeight
    let left
    let top
    if (!rect) {
      left = (vw - width) / 2
      top = (vh - height) / 2
    } else if (rect.left + rect.width + gap + width <= vw - edge) {
      left = rect.left + rect.width + gap
      top = rect.top
    } else if (rect.left - gap - width >= edge) {
      left = rect.left - gap - width
      top = rect.top
    } else {
      left = rect.left + rect.width / 2 - width / 2
      top =
        rect.top + rect.height + gap + height <= vh - edge
          ? rect.top + rect.height + gap
          : rect.top - gap - height
    }
    node.style.left = `${Math.round(Math.max(edge, Math.min(left, vw - width - edge)))}px`
    node.style.top = `${Math.round(Math.max(edge, Math.min(top, vh - height - edge)))}px`
  }

  function positionPopover() {
    const pop = targeting?.popover
    if (!pop) return
    placeFloating(pop, currentTargetRect())
  }

  function renderTargetToolbar() {
    if (!targeting) return
    const compose = Boolean(targeting.selected)
    const count = state.targets.length
    const hint = (key, text) =>
      el('span', { className: 'ai2h-intake-target__hint' }, [
        el('kbd', { text: key }),
        el('span', { text }),
      ])
    targeting.toolbar.replaceChildren(
      ...[
      targetIcon({ class: 'ai2h-intake-target__icon' }),
      el('span', {
        className: 'ai2h-intake-target__title',
        text: targeting.editId
          ? compose
            ? 'Modifiez le changement'
            : 'Cliquez sur le nouvel élément'
          : compose
            ? 'Décrivez le changement'
            : 'Cliquez sur l’élément à modifier',
      }),
      el('span', { className: 'ai2h-intake-target__sep' }),
      compose ? null : hint('↑', 'Élément parent'),
      hint('Échap', targeting.editId ? 'Annuler' : compose ? 'Annuler' : 'Quitter'),
      compose
        ? null
        : el(
            'button',
            {
              type: 'button',
              className: 'ai2h-intake-target__btn',
              title: 'Dessiner une zone',
              'aria-label': 'Dessiner une zone',
              onClick: drawTargetRegion,
            },
            [
              svgIcon(ICONS.region, { class: 'ai2h-intake-target__btn-icon' }),
              el('span', { className: 'ai2h-intake-target__btn-text', text: 'Dessiner une zone' }),
            ]
          ),
      count > 0
        ? el('button', {
            type: 'button',
            className: 'ai2h-intake-target__btn ai2h-intake-target__btn--primary',
            text: `Terminer · ${count}`,
            onClick: () => finishTargeting(),
          })
        : null,
      el(
        'button',
        {
          type: 'button',
          className: 'ai2h-intake-target__close',
          'aria-label': 'Quitter le ciblage',
          title: 'Quitter',
          onClick: () => exitTargeting(),
        },
        [svgIcon(ICONS.close)]
      ),
      ].filter(Boolean)
    )
  }

  function onTargetMove(event) {
    if (!targeting || targeting.selected || targeting.drawing) return
    const node = event.target
    if (!isTargetable(node)) return
    if (node === targeting.hovered) return
    targeting.hovered = node
    targeting.children = []
    drawTargetFrame()
  }

  function onTargetBlock(event) {
    if (!targeting || targeting.drawing || isOwnNode(event.target)) return
    event.preventDefault()
    event.stopPropagation()
    event.stopImmediatePropagation()
  }

  function onTargetClick(event) {
    if (!targeting || targeting.drawing || isOwnNode(event.target)) return
    event.preventDefault()
    event.stopPropagation()
    event.stopImmediatePropagation()
    if (targeting.selected) return
    const node = isTargetable(event.target) ? event.target : targeting.hovered
    if (node) selectTarget({ node })
  }

  function onTargetKey(event) {
    if (!targeting || targeting.drawing) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopImmediatePropagation()
      if (targeting.editId) finishTargeting()
      else if (targeting.selected) backToHover()
      else stopTargeting()
      return
    }
    if (targeting.selected) {
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault()
        addTarget({ finish: true })
      }
      return
    }
    if (event.key === 'ArrowUp' && targeting.hovered) {
      const parent = targeting.hovered.parentElement
      if (isTargetable(parent)) {
        event.preventDefault()
        targeting.children.push(targeting.hovered)
        targeting.hovered = parent
        drawTargetFrame()
      }
    } else if (event.key === 'ArrowDown' && targeting.children.length > 0) {
      event.preventDefault()
      targeting.hovered = targeting.children.pop()
      drawTargetFrame()
    } else if (event.key === 'Enter' && targeting.hovered) {
      event.preventDefault()
      selectTarget({ node: targeting.hovered })
    }
  }

  /** `editId`: a target of the list being changed instead of a new one. */
  function startTargeting({ editId = null } = {}) {
    if (targeting) return
    if (revealCleanup) revealCleanup()
    state.menuOpen = false
    state.open = false
    state.closing = false
    state.targeting = true
    render()
    // Fetch the rendering library while the user is still pointing.
    loadScreenshotLib().catch(() => {})

    const box = el('div', { className: 'ai2h-intake-target__box', hidden: 'true' })
    const label = el('div', { className: 'ai2h-intake-target__label', hidden: 'true' })
    const toolbar = el('div', {
      className: 'ai2h-intake-target__toolbar',
      role: 'toolbar',
      'aria-label': 'Mode ciblage',
    })
    const root = el('div', { id: TARGET_ROOT_ID, className: 'ai2h-intake-target' }, [box, label, toolbar])
    document.body.append(root)

    targeting = {
      root,
      box,
      label,
      toolbar,
      popover: null,
      hovered: null,
      children: [],
      selected: null,
      drawing: false,
      frame: 0,
      editId,
    }
    renderTargetToolbar()
    document.documentElement.classList.add('ai2h-intake-targeting')
    window.addEventListener('mousemove', onTargetMove, true)
    for (const type of TARGET_BLOCKED_EVENTS) {
      window.addEventListener(type, onTargetBlock, { capture: true, passive: false })
    }
    window.addEventListener('click', onTargetClick, true)
    window.addEventListener('keydown', onTargetKey, true)
    window.addEventListener('scroll', scheduleTargetFrame, true)
    window.addEventListener('resize', scheduleTargetFrame)
  }

  function stopTargeting() {
    if (!targeting) return
    if (targeting.frame) cancelAnimationFrame(targeting.frame)
    releaseSelected(targeting.selected)
    targeting.popoverObserver?.disconnect()
    targeting.root.remove()
    targeting = null
    document.documentElement.classList.remove('ai2h-intake-targeting')
    window.removeEventListener('mousemove', onTargetMove, true)
    for (const type of TARGET_BLOCKED_EVENTS) {
      window.removeEventListener(type, onTargetBlock, { capture: true })
    }
    window.removeEventListener('click', onTargetClick, true)
    window.removeEventListener('keydown', onTargetKey, true)
    window.removeEventListener('scroll', scheduleTargetFrame, true)
    window.removeEventListener('resize', scheduleTargetFrame)
    state.targeting = false
    render()
  }

  /** Leaves targeting: back to the drawer when editing a change, else to the page. */
  function exitTargeting() {
    if (targeting?.editId) finishTargeting()
    else stopTargeting()
  }

  /** Frees a selection's capture, unless it still belongs to a target of the list. */
  function releaseSelected(selected) {
    if (selected?.cropUrl && !selected.reused) URL.revokeObjectURL(selected.cropUrl)
  }

  /**
   * Pencil of a targeted change: targets its element again, with the description
   * ready to edit. A change picked on another page opens that page first. When
   * the element cannot be found, only the description dialog opens.
   */
  function editTarget(target) {
    if (target.locator && !isCurrentPage(target.pageUrl) && samePagePath(target.pageUrl || '')) {
      editTargetOnItsPage(target)
      return
    }
    const found =
      target.locator && isCurrentPage(target.pageUrl)
        ? findLocated(target.locator, { strict: true })
        : null
    openEditTargeting(target, found)
  }

  let editNavSeq = 0

  function waitFor(check, timeoutMs, intervalMs = 100) {
    return new Promise((resolve) => {
      const started = Date.now()
      const tick = () => {
        const result = check()
        if (result) resolve(result)
        else if (Date.now() - started >= timeoutMs) resolve(null)
        else setTimeout(tick, intervalMs)
      }
      tick()
    })
  }

  /**
   * Opens a page through a link click, so a client-side router (Astro view
   * transitions and the like) handles it and the changes being written survive.
   */
  function softNavigate(url) {
    const link = el('a', { href: url, hidden: 'true' })
    document.body.append(link)
    link.click()
    link.remove()
  }

  const PENDING_EDIT_KEY = `ai2h-intake:edit-target:${apiBase}`

  async function editTargetOnItsPage(target) {
    const token = ++editNavSeq
    state.menuOpen = false
    closeDrawer()
    // Without a client-side router the page reloads: the next one resumes the edit.
    try {
      sessionStorage.setItem(PENDING_EDIT_KEY, JSON.stringify({ targetId: target.id, at: Date.now() }))
    } catch {
      // storage unavailable
    }
    let pageLoaded = false
    const onPageLoad = () => {
      pageLoaded = true
    }
    document.addEventListener('astro:page-load', onPageLoad)
    softNavigate(samePagePath(target.pageUrl))
    const arrived = await waitFor(() => isCurrentPage(target.pageUrl), REVEAL_WAIT_MS)
    // Astro swaps the page after the address changes: wait for it, or settle briefly elsewhere.
    if (arrived) await waitFor(() => pageLoaded, 600)
    document.removeEventListener('astro:page-load', onPageLoad)
    // Still this page (client-side navigation): the edit goes on here.
    try {
      sessionStorage.removeItem(PENDING_EDIT_KEY)
    } catch {
      // storage unavailable
    }
    if (token !== editNavSeq) return
    const found = arrived
      ? await waitFor(() => findLocated(target.locator, { strict: true }), REVEAL_WAIT_MS, 150)
      : null
    if (token !== editNavSeq || targeting) return
    if (!state.targets.some((item) => item.id === target.id)) return
    openEditTargeting(target, found)
  }

  /** After a full page load opened by "edit": select the change's element on this page. */
  async function resumePendingEdit() {
    let pending = null
    try {
      pending = JSON.parse(sessionStorage.getItem(PENDING_EDIT_KEY) || 'null')
      sessionStorage.removeItem(PENDING_EDIT_KEY)
    } catch {
      return
    }
    if (!pending || Date.now() - (pending.at || 0) > 60_000) return
    const target = state.targets.find((item) => item.id === pending.targetId)
    if (!target || !isCurrentPage(target.pageUrl)) return
    const token = ++editNavSeq
    const found = await waitFor(
      () => findLocated(target.locator, { strict: true }),
      REVEAL_WAIT_MS,
      150
    )
    if (token !== editNavSeq || targeting) return
    if (!state.targets.some((item) => item.id === target.id)) return
    openEditTargeting(target, found)
  }

  function openEditTargeting(target, found) {
    startTargeting({ editId: target.id })
    if (!targeting) return
    if (found?.node) {
      found.node.scrollIntoView({ block: 'center', inline: 'nearest' })
    } else if (found?.region) {
      window.scrollTo({ top: Math.max(0, found.region.y - window.innerHeight / 2 + found.region.height / 2) })
    }
    targeting.selected = {
      node: found?.node || null,
      region: found?.region || null,
      label: target.label,
      crop: target.crop,
      page: target.page,
      cropUrl: target.cropUrl,
      captureError: target.captureError,
      capturing: false,
      capture: Promise.resolve(),
      reused: true,
      lost: !found,
    }
    renderTargetToolbar()
    drawTargetFrame()
    openTargetPopover({ desc: target.desc })
  }

  function finishTargeting() {
    stopTargeting()
    state.tab = 'create'
    state.createError = ''
    openDrawer('create')
  }

  async function drawTargetRegion() {
    if (!targeting || targeting.drawing) return
    targeting.drawing = true
    targeting.hovered = null
    targeting.root.hidden = true
    let rect = null
    try {
      rect = await selectRegion()
    } finally {
      if (targeting) {
        targeting.drawing = false
        targeting.root.hidden = false
      }
    }
    if (!targeting) return
    if (!rect || rect.width < 8 || rect.height < 8) {
      drawTargetFrame()
      return
    }
    selectTarget({
      region: {
        x: rect.x + window.scrollX,
        y: rect.y + window.scrollY,
        width: rect.width,
        height: rect.height,
      },
    })
  }

  function canvasToFile(canvas, name) {
    return new Promise((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (!blob) reject(new Error('Impossible d’exporter la capture'))
        else resolve(new File([blob], name, { type: 'image/png' }))
      }, 'image/png')
    })
  }

  /**
   * One capture of the visible page. The element crop (element + margin, cut to
   * the viewport) comes from it, then the page view is scaled down and the
   * element framed on it.
   */
  async function captureTarget(rect) {
    const vw = window.innerWidth
    const vh = window.innerHeight
    const full = await captureRegionCanvas({ x: 0, y: 0, width: vw, height: vh })
    const sx = full.width / vw
    const sy = full.height / vh

    const x0 = Math.max(0, rect.left - CROP_MARGIN)
    const y0 = Math.max(0, rect.top - CROP_MARGIN)
    const x1 = Math.min(vw, rect.left + rect.width + CROP_MARGIN)
    const y1 = Math.min(vh, rect.top + rect.height + CROP_MARGIN)
    const crop = cropCanvas(
      full,
      Math.round(x0 * sx),
      Math.round(y0 * sy),
      Math.max(4, Math.round((x1 - x0) * sx)),
      Math.max(4, Math.round((y1 - y0) * sy))
    )

    const ratio = Math.min(1, PAGE_VIEW_MAX_WIDTH / full.width)
    const page = document.createElement('canvas')
    page.width = Math.round(full.width * ratio)
    page.height = Math.round(full.height * ratio)
    const ctx = page.getContext('2d')
    if (!ctx) throw new Error('Impossible de créer le canevas de capture')
    ctx.drawImage(full, 0, 0, page.width, page.height)
    const fx = sx * ratio
    const fy = sy * ratio
    const line = Math.max(2, Math.round(3 * fx))
    ctx.strokeStyle = FRAME_COLOR
    ctx.lineWidth = line
    ctx.strokeRect(
      Math.round((rect.left - 4) * fx),
      Math.round((rect.top - 4) * fy),
      Math.round((rect.width + 8) * fx),
      Math.round((rect.height + 8) * fy)
    )
    return { crop, page }
  }

  function selectTarget({ node = null, region = null }) {
    if (!targeting) return
    targeting.selected = {
      node,
      region,
      label: region ? 'Zone dessinée' : elementLabel(node),
      crop: null,
      page: null,
      cropUrl: '',
      captureError: '',
      capturing: true,
      capture: null,
    }
    const selected = targeting.selected
    const rect = currentTargetRect()
    renderTargetToolbar()
    drawTargetFrame()
    openTargetPopover()

    selected.capture = (async () => {
      try {
        if (!rect) throw new Error('Élément introuvable')
        const { crop, page } = await captureTarget(rect)
        const n = state.targets.length + 1
        selected.crop = await canvasToFile(crop, `target-${n}-element.png`)
        selected.page = await canvasToFile(page, `target-${n}-page.png`)
        selected.cropUrl = URL.createObjectURL(selected.crop)
      } catch (error) {
        if (error && error.name === 'AbortError') {
          selected.captureError = 'Capture annulée. La demande partira sans image.'
        } else {
          const message = error instanceof Error ? error.message : 'Échec de la capture'
          selected.captureError = `Capture impossible (${message}). La demande partira sans image.`
        }
      } finally {
        selected.capturing = false
        if (targeting?.selected === selected) renderPopoverShot()
      }
    })()
  }

  function backToHover() {
    if (!targeting) return
    releaseSelected(targeting.selected)
    targeting.selected = null
    targeting.popoverObserver?.disconnect()
    targeting.popoverObserver = null
    targeting.popover?.remove()
    targeting.popover = null
    renderTargetToolbar()
    drawTargetFrame()
  }

  function renderPopoverShot() {
    const selected = targeting?.selected
    const shot = targeting?.popover?.querySelector('.ai2h-intake-pop__shot')
    if (!selected || !shot) return
    if (selected.capturing) {
      shot.replaceChildren(el('span', { className: 'ai2h-intake-pop__muted', text: 'Capture en cours…' }))
    } else if (selected.cropUrl) {
      shot.replaceChildren(el('img', { src: selected.cropUrl, alt: `Capture de ${selected.label}` }))
    } else {
      shot.replaceChildren(
        el('span', { className: 'ai2h-intake-pop__muted', text: selected.captureError || 'Pas de capture' })
      )
    }
    positionPopover()
  }

  function insertPhrase(textarea, phrase) {
    const start = textarea.selectionStart ?? textarea.value.length
    const end = textarea.selectionEnd ?? start
    const before = textarea.value.slice(0, start)
    let prefix = ''
    if (before.trim()) {
      prefix = /[.!?…»]\s*$/.test(before) ? (/\s$/.test(before) ? '' : ' ') : '. '
    }
    const inserted = `${prefix}${phrase}`
    textarea.setRangeText(inserted, start, end, 'end')
    textarea.focus()
    // Select the placeholder so typing replaces it.
    const hole = inserted.indexOf('…')
    if (hole >= 0) textarea.setSelectionRange(start + hole, start + hole + 1)
    textarea.dispatchEvent(new Event('input', { bubbles: true }))
  }

  function openTargetPopover({ desc = '' } = {}) {
    if (!targeting?.selected) return
    const editing = Boolean(targeting.editId)
    targeting.popover?.remove()
    const selected = targeting.selected
    const error = el('p', { className: 'ai2h-intake-pop__error', hidden: 'true' })
    const textarea = el('textarea', {
      id: 'ai2h-intake-target-desc',
      rows: '3',
      placeholder: 'Ex. : mettre ce bouton en vert',
      value: desc,
      onInput: () => {
        error.hidden = true
      },
    })
    const addBtn = el('button', {
      type: 'button',
      className: 'ai2h-intake-pop__btn ai2h-intake-pop__btn--primary',
      onClick: () => addTarget({ finish: true }),
    }, [el('span', { text: editing ? 'Enregistrer' : 'Ajouter' }), el('kbd', { text: SUBMIT_HINT })])
    const moreBtn = el('button', {
      type: 'button',
      className: 'ai2h-intake-pop__btn',
      text: editing ? 'Annuler' : '+ Autre élément',
      onClick: () => (editing ? finishTargeting() : addTarget({ finish: false })),
    })

    const pop = el('div', { className: 'ai2h-intake-pop', role: 'dialog', 'aria-label': 'Décrire le changement' }, [
      el('div', { className: 'ai2h-intake-pop__head' }, [
        el('span', { className: 'ai2h-intake-pop__label', text: selected.label }),
        el('button', {
          type: 'button',
          className: 'ai2h-intake-pop__link',
          text: selected.lost ? 'Cibler à nouveau' : 'Changer',
          onClick: backToHover,
        }),
      ]),
      selected.lost
        ? el('p', {
            className: 'ai2h-intake-pop__notice',
            text: 'Élément introuvable sur cette page. Vous pouvez modifier la description ou cibler un autre élément.',
          })
        : null,
      el('div', { className: 'ai2h-intake-pop__shot' }),
      el('label', { className: 'ai2h-intake-pop__field', for: 'ai2h-intake-target-desc' }, [
        el('span', { text: 'Que faut-il changer ?' }),
      ]),
      textarea,
      el('div', { className: 'ai2h-intake-pop__phrases' }, [
        el('span', { className: 'ai2h-intake-pop__caption', text: 'Phrases rapides · cliquez pour insérer' }),
        el(
          'div',
          { className: 'ai2h-intake-pop__chips' },
          QUICK_PHRASES.map((phrase) =>
            el('button', {
              type: 'button',
              className: 'ai2h-intake-pop__chip',
              text: `+ ${phrase.replace(/\s*« … »|\s*…$/, '…')}`,
              onMousedown: (event) => event.preventDefault(),
              onClick: () => insertPhrase(textarea, phrase),
            })
          )
        ),
      ]),
      error,
      el('div', { className: 'ai2h-intake-pop__actions' }, [moreBtn, addBtn]),
    ])
    targeting.popover = pop
    targeting.root.append(pop)
    // The preview image and error line change the height: keep it on screen.
    if ('ResizeObserver' in window) {
      targeting.popoverObserver?.disconnect()
      targeting.popoverObserver = new ResizeObserver(() => positionPopover())
      targeting.popoverObserver.observe(pop)
    }
    targeting.popoverParts = { textarea, error, addBtn, moreBtn }
    renderPopoverShot()
    positionPopover()
    requestAnimationFrame(() => {
      textarea.focus()
      textarea.setSelectionRange(textarea.value.length, textarea.value.length)
    })
  }

  async function addTarget({ finish }) {
    if (!targeting?.selected || targeting.adding) return
    const selected = targeting.selected
    const { textarea, error, addBtn, moreBtn } = targeting.popoverParts
    const desc = textarea.value.trim()
    if (!desc) {
      error.textContent = 'Décrivez le changement avant de l’ajouter.'
      error.hidden = false
      textarea.focus()
      return
    }
    targeting.adding = true
    addBtn.disabled = true
    moreBtn.disabled = true
    if (selected.capturing) addBtn.firstChild.textContent = 'Capture…'
    try {
      await selected.capture
    } finally {
      if (targeting) targeting.adding = false
    }
    if (!targeting || targeting.selected !== selected) return

    const editIndex = targeting.editId
      ? state.targets.findIndex((item) => item.id === targeting.editId)
      : -1
    const previous = editIndex >= 0 ? state.targets[editIndex] : null
    const kept = previous && selected.lost
    const entry = {
      id: previous ? previous.id : `target-${Date.now()}-${++targetSeq}`,
      label: selected.label,
      desc,
      crop: selected.crop,
      page: selected.page,
      cropUrl: selected.cropUrl,
      captureError: selected.captureError,
      // An element not found again keeps where it was picked.
      pageUrl: kept ? previous.pageUrl : location.href,
      locator: kept ? previous.locator : makeLocator(selected),
      // Files attached on the card stay with the change when it is edited.
      files: previous?.files || [],
    }
    if (previous) {
      if (!selected.reused && previous.cropUrl) URL.revokeObjectURL(previous.cropUrl)
      state.targets.splice(editIndex, 1, entry)
    } else {
      state.targets.push(entry)
    }
    saveTargetsMemory()
    selected.reused = true // the capture now belongs to the target
    if (finish) {
      finishTargeting()
    } else {
      backToHover()
    }
  }

  /** Frees a target's object URLs (its capture and attached files). */
  function releaseTarget(target) {
    if (!target) return
    if (target.cropUrl) URL.revokeObjectURL(target.cropUrl)
    for (const entry of target.files || []) {
      if (entry.previewUrl) URL.revokeObjectURL(entry.previewUrl)
    }
  }

  function removeTarget(id) {
    const target = state.targets.find((item) => item.id === id)
    releaseTarget(target)
    state.targets = state.targets.filter((item) => item.id !== id)
    saveTargetsMemory()
    render()
  }

  function clearTargets() {
    for (const target of state.targets) releaseTarget(target)
    state.targets = []
    saveTargetsMemory()
  }

  function targetBody(target, index, captures) {
    const names = captures.map((file) => file.name).join(', ')
    const where = target.label === 'Zone dessinée' ? 'Zone dessinée sur la page' : `Élément ciblé : ${target.label}`
    const attached = (target.files || []).map((entry) => entry.file.name).join(', ')
    return (
      `${target.desc}\n\n${where}${names ? ` (captures : ${names})` : ''}.` +
      (attached ? `\nFichiers joints : ${attached}.` : '')
    )
  }

  /** Captures taken when the element was picked. */
  function targetCaptures(target, index) {
    const files = []
    if (target.crop) files.push(new File([target.crop], `target-${index}-element.png`, { type: 'image/png' }))
    if (target.page) files.push(new File([target.page], `target-${index}-page.png`, { type: 'image/png' }))
    return files
  }

  /** Text of a site-wide request: no element, sent on its own. */
  function siteWideBody() {
    return String(state.bodyDraft || '').trim()
  }

  /** One request per change, plus a site-wide one when the textarea has text. */
  function targetRequests() {
    const siteWide = siteWideBody()
    // Files added before any change was targeted. They ride with every change,
    // unless the textarea is its own site-wide request: then they go with that one only.
    const shared = state.files.map((entry) => entry.file)
    const attachedTo = (target) => (target.files || []).map((entry) => entry.file)
    const requests = state.targets.map((target) => {
      const captures = targetCaptures(target, 1)
      return {
        title: truncate(target.desc.replace(/\s+/g, ' ').trim(), 80),
        ids: [target.id],
        body: targetBody(target, 1, captures),
        files: [...captures, ...attachedTo(target), ...(siteWide ? [] : shared)],
        pageUrl: target.pageUrl,
        locators: [target.locator],
      }
    })
    if (siteWide) {
      requests.push({
        title: '',
        ids: [],
        global: true,
        body: siteWide,
        files: shared,
        pageUrl: location.href,
        locators: [],
      })
    }
    return requests
  }

  /* -------------------------------------------------------------------------
   * Element memory: which element each targeted request was about. Kept in
   * this browser only (localStorage), never sent to the backend.
   * ------------------------------------------------------------------------- */

  const LOCATORS_KEY = `ai2h-intake:targets:${apiBase}`
  const PENDING_REVEAL_KEY = `ai2h-intake:reveal-target:${apiBase}`
  const LOCATORS_MAX = 200
  const REVEAL_WAIT_MS = 5000
  const REVEAL_SHOW_MS = 4000

  function normText(node) {
    const raw = node instanceof HTMLElement ? node.innerText : node.textContent
    return String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 160)
  }

  /** CSS path from the nearest ancestor with a unique id, else from <body>. */
  function cssPath(node) {
    const parts = []
    let current = node
    while (current instanceof Element && current !== document.documentElement) {
      if (current.id) {
        const idSelector = `#${CSS.escape(current.id)}`
        if (document.querySelectorAll(idSelector).length === 1) {
          parts.unshift(idSelector)
          break
        }
      }
      const tag = current.localName
      let index = 1
      for (let sib = current.previousElementSibling; sib; sib = sib.previousElementSibling) {
        if (sib.localName === tag) index += 1
      }
      parts.unshift(`${CSS.escape(tag)}:nth-of-type(${index})`)
      current = current.parentElement
    }
    return parts.join(' > ')
  }

  /** What is needed to find a picked element (or drawn zone) again later. */
  function makeLocator(selected) {
    if (selected.region) {
      const { x, y, width, height } = selected.region
      return { label: selected.label, region: { x, y, width, height } }
    }
    const node = selected.node
    if (!(node instanceof Element)) return null
    try {
      return { label: selected.label, selector: cssPath(node), tag: node.localName, text: normText(node) }
    } catch {
      return null
    }
  }

  function readLocators() {
    try {
      const data = JSON.parse(localStorage.getItem(LOCATORS_KEY) || '{}')
      return data && typeof data === 'object' ? data : {}
    } catch {
      return {}
    }
  }

  function writeLocators(data) {
    const ids = Object.keys(data)
    if (ids.length > LOCATORS_MAX) {
      ids
        .sort((a, b) => (data[a].savedAt || 0) - (data[b].savedAt || 0))
        .slice(0, ids.length - LOCATORS_MAX)
        .forEach((id) => delete data[id])
    }
    try {
      localStorage.setItem(LOCATORS_KEY, JSON.stringify(data))
    } catch {
      // quota / private mode
    }
  }

  function rememberLocators(intakeId, pageUrl, locators) {
    const elements = locators.filter(Boolean)
    if (!intakeId || elements.length === 0) return
    const data = readLocators()
    data[intakeId] = { pageUrl, elements, savedAt: Date.now() }
    writeLocators(data)
  }

  /** Drops entries of requests the server no longer lists (only when the list is complete). */
  function pruneLocators() {
    if (state.listTotal > state.intakes.length) return
    const data = readLocators()
    const known = new Set(state.intakes.map((item) => item.intake_id))
    let changed = false
    for (const id of Object.keys(data)) {
      if (!known.has(id)) {
        delete data[id]
        changed = true
      }
    }
    if (changed) writeLocators(data)
  }

  function locatorEntry(intakeId) {
    const entry = readLocators()[intakeId]
    if (!entry || !Array.isArray(entry.elements) || entry.elements.length === 0) return null
    return samePagePath(entry.pageUrl || '') ? entry : null
  }

  function isCurrentPage(url) {
    try {
      const target = new URL(url, location.href)
      return (
        target.origin === location.origin &&
        target.pathname === location.pathname &&
        target.search === location.search
      )
    } catch {
      return false
    }
  }

  /**
   * The element for a locator: same path and text, else same text, else (unless
   * `strict`) same path and tag, as a request carried out may have changed the text.
   */
  function findLocated(locator, { strict = false, root = document } = {}) {
    if (locator.region) return { region: locator.region }
    let byPath = null
    try {
      byPath = locator.selector ? root.querySelector(locator.selector) : null
    } catch {
      byPath = null
    }
    if (byPath && isOwnNode(byPath)) byPath = null
    if (byPath && locator.text && normText(byPath) === locator.text) return { node: byPath }
    if (locator.text && locator.tag) {
      for (const node of root.getElementsByTagName(locator.tag)) {
        if (!isOwnNode(node) && normText(node) === locator.text) return { node }
      }
    }
    if (strict && locator.text) return null
    if (byPath && byPath.localName === locator.tag) return { node: byPath }
    return null
  }

  function locatedRect(found) {
    if (found.region) {
      return {
        left: found.region.x - window.scrollX,
        top: found.region.y - window.scrollY,
        width: found.region.width,
        height: found.region.height,
      }
    }
    if (!found.node.isConnected) return null
    return found.node.getBoundingClientRect()
  }

  let revealCleanup = null

  function showRevealToast(text) {
    const toast = el('div', { className: 'ai2h-intake-reveal__toast', role: 'status', text })
    const layer = el('div', { className: 'ai2h-intake-reveal' }, [toast])
    document.body.append(layer)
    setTimeout(() => layer.remove(), REVEAL_SHOW_MS)
  }

  /** Frames the found elements for a few seconds; a click or Escape dismisses it. */
  function highlightLocated(found, title) {
    if (revealCleanup) revealCleanup()
    const layer = el('div', { className: 'ai2h-intake-reveal' })
    const frames = found.map(() => el('div', { className: 'ai2h-intake-reveal__frame' }))
    const label = el('div', { className: 'ai2h-intake-reveal__label', text: title })
    layer.append(...frames, label)
    document.body.append(layer)
    // The drawer stays open: lift its dimming and keep the frame behind the drawer.
    const drawerRoot = document.getElementById('ai2h-intake-root')
    drawerRoot?.classList.add('is-revealing')
    if (state.open) layer.classList.add('ai2h-intake-reveal--behind-drawer')

    let raf = 0
    const draw = () => {
      found.forEach((item, i) => {
        const rect = locatedRect(item)
        const frame = frames[i]
        if (!rect || rect.width < 1 || rect.height < 1) {
          frame.hidden = true
          return
        }
        const pad = 4
        frame.hidden = false
        frame.style.left = `${rect.left - pad}px`
        frame.style.top = `${rect.top - pad}px`
        frame.style.width = `${rect.width + pad * 2}px`
        frame.style.height = `${rect.height + pad * 2}px`
        if (i === 0) {
          const above = rect.top - pad - 34
          label.style.left = `${Math.max(8, Math.min(rect.left - pad, window.innerWidth - 320))}px`
          label.style.top = `${above >= 8 ? above : rect.top + rect.height + pad + 6}px`
        }
      })
      raf = requestAnimationFrame(draw)
    }

    const first = found[0]
    if (first.node) {
      first.node.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'smooth' })
    } else {
      window.scrollTo({
        top: Math.max(0, first.region.y - window.innerHeight / 2 + first.region.height / 2),
        behavior: 'smooth',
      })
    }
    draw()

    const timer = setTimeout(() => cleanup(), REVEAL_SHOW_MS)
    const onKey = (event) => {
      if (event.key === 'Escape') cleanup()
    }
    const onPointer = () => cleanup()
    function cleanup() {
      cancelAnimationFrame(raf)
      clearTimeout(timer)
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('pointerdown', onPointer, true)
      layer.remove()
      drawerRoot?.classList.remove('is-revealing')
      if (revealCleanup === cleanup) revealCleanup = null
    }
    window.addEventListener('keydown', onKey, true)
    // Ignore the click that opened the reveal.
    setTimeout(() => window.addEventListener('pointerdown', onPointer, true), 0)
    revealCleanup = cleanup
  }

  /** Frames the elements, waiting up to `waitMs` for them (a page just opened may render late). */
  async function revealOnThisPage(entry, title, waitMs = 0) {
    const started = Date.now()
    let found = []
    for (;;) {
      found = entry.elements.map((locator) => findLocated(locator)).filter(Boolean)
      if (found.length === entry.elements.length || Date.now() - started >= waitMs) break
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    if (found.length === 0) {
      showRevealToast('Élément introuvable sur cette page : elle a peut-être changé.')
      render()
      return
    }
    highlightLocated(found, title)
  }

  let revealNavSeq = 0

  /** "Voir l'élément": frame it on this page, else open its page and frame it there. The drawer stays open. */
  async function revealIntakeTarget(item) {
    const entry = locatorEntry(item.intake_id)
    if (!entry) return
    const title = itemTitle(item)
    state.menuOpen = false
    const token = ++revealNavSeq
    if (isCurrentPage(entry.pageUrl)) {
      revealOnThisPage(entry, title)
      return
    }
    // Without a client-side router the page reloads: the next one frames the element.
    try {
      sessionStorage.setItem(
        PENDING_REVEAL_KEY,
        JSON.stringify({ intakeId: item.intake_id, title, at: Date.now() })
      )
    } catch {
      // storage unavailable: the page still opens
    }
    const arrived = await openPageKeepingDrawer(entry.pageUrl)
    if (!arrived || token !== revealNavSeq) return
    try {
      sessionStorage.removeItem(PENDING_REVEAL_KEY)
    } catch {
      // storage unavailable
    }
    revealOnThisPage(entry, title, REVEAL_WAIT_MS)
  }

  /** After "Voir l'élément" opened another page: frame the element there. */
  function resumePendingReveal() {
    let pending = null
    try {
      pending = JSON.parse(sessionStorage.getItem(PENDING_REVEAL_KEY) || 'null')
      sessionStorage.removeItem(PENDING_REVEAL_KEY)
    } catch {
      return
    }
    if (!pending || Date.now() - (pending.at || 0) > 60_000) return
    const entry = locatorEntry(pending.intakeId)
    if (!entry || !isCurrentPage(entry.pageUrl)) return
    revealOnThisPage(entry, String(pending.title || ''), REVEAL_WAIT_MS)
  }

  const REOPEN_KEY = `ai2h-intake:reopen:${apiBase}`
  const REOPEN_MAX_AGE_MS = 60_000

  function clearReopen() {
    try {
      sessionStorage.removeItem(REOPEN_KEY)
    } catch {
      // storage unavailable
    }
  }

  /**
   * Opens a page of this site with the drawer left open. A client-side router keeps
   * this script (and the open drawer) alive; a full page load reopens the drawer
   * on the same tab. Resolves true once the new page is shown here, false when the
   * page reloaded or did not change.
   */
  async function openPageKeepingDrawer(url) {
    const href = samePagePath(url)
    if (!href) return false
    saveMemory()
    try {
      sessionStorage.setItem(REOPEN_KEY, JSON.stringify({ tab: state.tab, at: Date.now() }))
    } catch {
      // storage unavailable: a full page load then opens with the drawer closed
    }
    let pageLoaded = false
    const onPageLoad = () => {
      pageLoaded = true
    }
    document.addEventListener('astro:page-load', onPageLoad)
    softNavigate(href)
    const arrived = await waitFor(() => isCurrentPage(href), REVEAL_WAIT_MS)
    // Astro swaps the page after the address changes: wait for it, or settle briefly elsewhere.
    if (arrived) await waitFor(() => pageLoaded, 600)
    document.removeEventListener('astro:page-load', onPageLoad)
    clearReopen()
    return Boolean(arrived)
  }

  /** On a page opened by openPageKeepingDrawer that fully reloaded: open the drawer again. */
  function resumeOpenDrawer() {
    let pending = null
    try {
      pending = JSON.parse(sessionStorage.getItem(REOPEN_KEY) || 'null')
    } catch {
      return
    }
    clearReopen()
    if (!pending || Date.now() - (pending.at || 0) > REOPEN_MAX_AGE_MS) return
    if (state.open || !state.revealed) return
    openDrawer(pending.tab === 'create' ? 'create' : 'track')
  }

  // Other pages read from their HTML, to tell whether "Voir l'élément" can find its element there.
  const pageLocateCache = new Map()
  const PAGE_LOCATE_MAX_AGE_MS = 60_000

  function loadPageForLocate(href) {
    const record = { doc: undefined, at: Date.now() }
    pageLocateCache.set(href, record)
    fetch(href, { credentials: 'same-origin', headers: { Accept: 'text/html' } })
      .then(async (response) => {
        const type = response.headers.get('content-type') || ''
        if (!response.ok || !type.includes('text/html')) return null
        return new DOMParser().parseFromString(await response.text(), 'text/html')
      })
      .catch(() => null)
      .then((doc) => {
        record.doc = doc
        if (pageLocateCache.get(href) === record && state.open) render()
      })
  }

  /**
   * Whether "Voir l'élément" can frame its element: 'found', 'missing', 'checking'
   * (its other page is being read) or 'unknown' (that page could not be read).
   */
  function revealAvailability(entry) {
    if (entry.elements.some((locator) => locator.region)) return 'found'
    if (isCurrentPage(entry.pageUrl)) {
      return entry.elements.some((locator) => findLocated(locator)) ? 'found' : 'missing'
    }
    const href = samePagePath(entry.pageUrl)
    let record = pageLocateCache.get(href)
    if (!record || Date.now() - record.at > PAGE_LOCATE_MAX_AGE_MS) {
      loadPageForLocate(href)
      record = pageLocateCache.get(href)
    }
    if (record.doc === undefined) return 'checking'
    if (record.doc === null) return 'unknown'
    const root = record.doc
    return entry.elements.some((locator) => findLocated(locator, { root })) ? 'found' : 'missing'
  }

  function renderRevealLink(item) {
    const entry = locatorEntry(item.intake_id)
    if (!entry) return null
    const availability = revealAvailability(entry)
    const missing = availability === 'missing'
    const checking = availability === 'checking'
    const label = missing ? 'Élément introuvable' : 'Voir l’élément'
    return el(
      'button',
      {
        type: 'button',
        className: 'ai2h-intake-card__link',
        disabled: missing || checking ? 'true' : undefined,
        'aria-busy': checking ? 'true' : undefined,
        title: missing
          ? 'Élément introuvable sur sa page : elle a peut-être changé.'
          : checking
            ? 'Recherche de l’élément…'
            : undefined,
        onClick: () => revealIntakeTarget(item),
      },
      [targetIcon(), el('span', { text: label })]
    )
  }

  async function submitTargets() {
    if (state.submitting || state.targets.length === 0) return
    state.submitting = true
    state.createError = ''
    render()

    let sent = 0
    try {
      for (const request of targetRequests()) {
        const payload = new FormData()
        payload.set('title', request.title)
        payload.set('body', request.body)
        payload.set(
          'client_context',
          JSON.stringify({ ...snapshotClientContext(), page_url: request.pageUrl })
        )
        if (state.followUp) payload.set('linked_intake_id', state.followUp.id)
        for (const file of request.files) payload.append('files', file, file.name)
        const response = await apiFetch(`${apiBase}/intakes`, {
          method: 'POST',
          headers: { ...csrfHeaders() },
          body: payload,
        })
        if (!response.ok) throw new Error(await errorMessage(response, 'Échec de l’envoi'))
        const created = await response.json().catch(() => null)
        rememberLocators(created?.intake_id, request.pageUrl, request.locators)
        // Drop what is sent, so a retry after an error does not send it twice.
        for (const id of request.ids) {
          releaseTarget(state.targets.find((item) => item.id === id))
        }
        state.targets = state.targets.filter((item) => !request.ids.includes(item.id))
        saveTargetsMemory()
        if (request.global) {
          state.bodyDraft = ''
          revokePreviews()
          state.files = []
          saveMemory()
          await clearFilesMemory()
        }
        sent += 1
      }
      clearTargets()
      await resetCreateForm()
      state.createKind = ''
      state.trackOk = sent > 1 ? `${sent} demandes envoyées` : 'Demande envoyée'
      state.trackFilter = 'progress'
      state.tab = 'track'
      saveMemory()
      await loadIntakes()
    } catch (error) {
      state.createError = error instanceof Error ? error.message : 'Échec de l’envoi'
      if (sent > 0) state.createError = `${sent} envoyée(s). ${state.createError}`
    } finally {
      state.submitting = false
      render()
    }
  }

  function svgIcon(paths, attrs = {}) {
    const ns = 'http://www.w3.org/2000/svg'
    const node = document.createElementNS(ns, 'svg')
    node.setAttribute('viewBox', '0 0 24 24')
    node.setAttribute('fill', 'none')
    node.setAttribute('stroke', 'currentColor')
    node.setAttribute('stroke-width', '2.2')
    node.setAttribute('stroke-linecap', 'round')
    node.setAttribute('stroke-linejoin', 'round')
    node.setAttribute('aria-hidden', 'true')
    for (const [key, value] of Object.entries(attrs)) {
      node.setAttribute(key, String(value))
    }
    for (const d of paths) {
      const path = document.createElementNS(ns, 'path')
      path.setAttribute('d', d)
      node.append(path)
    }
    return node
  }

  function formatBytes(bytes) {
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1).replace('.', ',')} Mo`
    if (bytes >= 1024) return `${Math.round(bytes / 1024)} Ko`
    return `${bytes} o`
  }

  function formatDuration(seconds) {
    const total = Math.round(seconds)
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
  }

  /** Asks for a yes before a deletion; `key` names what would be deleted, null cancels. */
  function askConfirm(key) {
    state.confirm = key
    render()
    if (key) {
      const button = document.querySelector('.ai2h-intake-confirm__no')
      if (button) button.focus({ preventScroll: true })
    }
  }

  /** Inline "are you sure" bar: the question, a red yes, and a way out. */
  function renderConfirm(question, yesLabel, onYes) {
    return el('div', { className: 'ai2h-intake-confirm', role: 'alertdialog', 'aria-label': question }, [
      el('span', { className: 'ai2h-intake-confirm__text', text: question }),
      el('div', { className: 'ai2h-intake-confirm__actions' }, [
        el('button', {
          type: 'button',
          className: 'ai2h-intake-confirm__no',
          text: 'Annuler',
          onClick: () => askConfirm(null),
        }),
        el('button', {
          type: 'button',
          className: 'ai2h-intake-confirm__yes',
          text: yesLabel,
          onClick: () => {
            state.confirm = null
            onYes()
          },
        }),
      ]),
    ])
  }

  /** One attached file: thumbnail (opens it), name, kind and size, remove (no confirmation). */
  function renderFileRow(entry, onRemove) {
    const video = isVideoFile(entry.file)
    const meta = el('span', {
      className: 'ai2h-intake-file__meta',
      text: `${video ? 'Vidéo' : 'Image'} · ${formatBytes(entry.file.size)}`,
    })
    const thumb = video
      ? el('video', { src: entry.previewUrl, preload: 'metadata', muted: 'true', playsinline: 'true' })
      : el('img', { src: entry.previewUrl, alt: '' })
    if (video) {
      thumb.muted = true
      thumb.addEventListener('loadedmetadata', () => {
        if (!Number.isFinite(thumb.duration)) return
        meta.textContent = `Vidéo · ${formatDuration(thumb.duration)} · ${formatBytes(entry.file.size)}`
      })
    }
    return el('div', { className: 'ai2h-intake-file' }, [
      el(
        'a',
        {
          className: `ai2h-intake-file__thumb${video ? ' is-video' : ''}`,
          href: entry.previewUrl,
          target: '_blank',
          rel: 'noopener',
          title: `Ouvrir ${entry.file.name}`,
        },
        [thumb, video ? el('span', { className: 'ai2h-intake-file__play' }, [svgIcon(ICONS.play)]) : null]
      ),
      el('div', { className: 'ai2h-intake-file__info' }, [
        el('span', { className: 'ai2h-intake-file__name', text: entry.file.name, title: entry.file.name }),
        meta,
      ]),
      el(
        'button',
        {
          type: 'button',
          className: 'ai2h-intake-iconbtn ai2h-intake-iconbtn--sm',
          'aria-label': `Retirer ${entry.file.name}`,
          title: 'Retirer',
          onClick: onRemove,
        },
        [svgIcon(ICONS.close)]
      ),
    ])
  }

  /** Attached files of a request or of one targeted change. */
  function renderAttachments(entries, onRemove) {
    if (!entries || entries.length === 0) return null
    return el(
      'div',
      { className: 'ai2h-intake-files' },
      entries.map((entry) => renderFileRow(entry, () => onRemove(entry.id)))
    )
  }

  function renderAttachButton(onFiles) {
    return el(
      'button',
      {
        type: 'button',
        className: 'ai2h-intake-attach',
        title: `Images ou vidéos, ${UPLOAD_MAX_BYTES / (1024 * 1024)} Mo max. par fichier`,
        onClick: () => pickFiles(onFiles),
      },
      [svgIcon(ICONS.paperclip), el('span', { text: 'Joindre des fichiers' })]
    )
  }

  const CREATE_COPY = {
    '': {
      title: 'Nouvelle demande',
      lead: 'Bug, idée ou ajustement : décrivez-le, on s’occupe de le classer.',
      placeholder: 'Que faut-il faire ou corriger ?',
    },
    bug: {
      title: 'Signaler un problème',
      lead: 'Dites ce que vous faisiez, ce qui s’est passé et ce que vous attendiez.',
      placeholder: 'Ex. : le formulaire de contact ne part pas quand je clique sur Envoyer',
    },
    idea: {
      title: 'Proposer une idée',
      lead: 'Décrivez la fonctionnalité qui manque et à quoi elle servirait.',
      placeholder: 'Ex. : pouvoir filtrer les ateliers par date',
    },
  }

  function renderTargetItem(target) {
    const onFiles = (files) => addTargetFiles(target, files)
    const files = target.files || []
    const deleting = state.confirm === `target:${target.id}`
    return el('article', { className: `ai2h-intake-change${deleting ? ' is-deleting' : ''}`, ...dropProps(onFiles) }, [
      el('div', { className: 'ai2h-intake-change__head' }, [
        el('div', { className: 'ai2h-intake-change__shot' }, [
          target.cropUrl
            ? el('img', { src: target.cropUrl, alt: `Capture de ${target.label}` })
            : targetIcon(),
        ]),
        el('div', { className: 'ai2h-intake-change__where' }, [
          el('span', {
            className: 'ai2h-intake-change__kicker',
            text: target.label === 'Zone dessinée' ? 'Zone' : 'Élément',
          }),
          el('span', { className: 'ai2h-intake-change__label', text: target.label, title: target.label }),
        ]),
        el('div', { className: 'ai2h-intake-change__tools' }, [
          el(
            'button',
            {
              type: 'button',
              className: 'ai2h-intake-iconbtn',
              'aria-label': 'Modifier ce changement',
              title: 'Modifier',
              onClick: () => editTarget(target),
            },
            [svgIcon(ICONS.pencil)]
          ),
          el(
            'button',
            {
              type: 'button',
              className: 'ai2h-intake-iconbtn ai2h-intake-iconbtn--danger',
              'aria-label': 'Supprimer ce changement',
              title: 'Supprimer',
              onClick: () => askConfirm(`target:${target.id}`),
            },
            [svgIcon(ICONS.trash)]
          ),
        ]),
      ]),
      el('p', { className: 'ai2h-intake-change__desc', text: target.desc }),
      target.captureError ? el('p', { className: 'ai2h-intake-change__warn', text: target.captureError }) : null,
      renderAttachments(files, (id) => removeTargetFile(target, id)),
      deleting
        ? renderConfirm(
            files.length
              ? `Supprimer ce changement et ${files.length > 1 ? `ses ${files.length} fichiers` : 'son fichier'} ?`
              : 'Supprimer ce changement ?',
            'Supprimer',
            () => removeTarget(target.id)
          )
        : el('div', { className: 'ai2h-intake-change__foot' }, [renderAttachButton(onFiles)]),
    ])
  }

  function renderTargetButton(count) {
    return el(
      'button',
      {
        type: 'button',
        className: 'ai2h-intake-ghost',
        title: 'Raccourci : C',
        onClick: () => startTargeting(),
      },
      [
        targetIcon(),
        el('span', { text: count === 0 ? 'Montrer sur la page' : 'Ajouter un autre changement' }),
        el('kbd', { className: 'ai2h-intake-ghost__kbd', text: 'C' }),
      ]
    )
  }

  function sendButtonLabel(busy) {
    if (busy) return 'Envoi…'
    const changes = state.targets.length
    if (changes === 0) return 'Envoyer'
    const total = changes + (siteWideBody() ? 1 : 0)
    return total === 1 ? 'Envoyer la demande' : `Envoyer ${total} demandes`
  }

  /** The one create form: targeted changes (if any), text, screenshots, send. */
  function renderCreateForm() {
    const count = state.targets.length
    const copy = CREATE_COPY[state.createKind] || CREATE_COPY['']
    const busy = state.submitting
    const sendLabel = sendButtonLabel(busy)

    return el('div', { className: 'ai2h-intake-step' }, [
      // With targeted changes the list speaks for itself: no heading.
      count === 0 ? el('h3', { className: 'ai2h-intake-step__title', text: copy.title }) : null,
      count === 0 ? el('p', { className: 'ai2h-intake-step__lead', text: copy.lead }) : null,
      el('form', { className: 'ai2h-intake-create-form', novalidate: 'true', onSubmit: submitCreate }, [
        renderFollowUp(),
        count > 0 ? el('div', { className: 'ai2h-intake-list' }, state.targets.map(renderTargetItem)) : null,
        renderTargetButton(count),
        el('div', { className: 'ai2h-intake-field', ...(count === 0 ? dropProps(addFiles) : {}) }, [
          el('label', {
            text: count === 0 ? 'Détails de la demande' : 'Demande pour tout le site',
            for: 'ai2h-intake-body',
          }),
          el('textarea', {
            id: 'ai2h-intake-body',
            name: 'body',
            className: count === 0 ? '' : 'ai2h-intake-textarea--short',
            placeholder: count === 0 ? copy.placeholder : 'Ex. : changer le logo sur toutes les pages',
            value: state.bodyDraft,
            onInput: (event) => {
              state.bodyDraft = event.currentTarget.value
              saveMemory()
              const button = event.currentTarget.form?.querySelector('button[type="submit"]')
              if (button && count > 0 && !state.submitting) button.textContent = sendButtonLabel(false)
            },
          }),
          // Files of a request without targets. With targets, each change has its own.
          // Files still listed here go with the site-wide request when the textarea has
          // text, and with every change when it is empty.
          renderAttachments(state.files, removeFile),
          count === 0 ? renderAttachButton(addFiles) : null,
        ]),
        state.createError
          ? el('p', { className: 'ai2h-intake-message ai2h-intake-message--error', text: state.createError })
          : null,
        el('div', { className: 'ai2h-intake-actions ai2h-intake-actions--publish' }, [
          el('button', {
            className: 'ai2h-intake-btn ai2h-intake-btn--primary ai2h-intake-btn--block',
            type: 'submit',
            text: sendLabel,
            disabled: busy ? 'true' : undefined,
          }),
        ]),
        count > 0 && state.confirm === 'all'
          ? renderConfirm(
              count > 1 ? `Supprimer les ${count} changements ?` : 'Supprimer le changement ?',
              'Tout supprimer',
              () => {
                clearTargets()
                render()
              }
            )
          : count > 0
            ? el('button', {
                type: 'button',
                className: 'ai2h-intake-textbtn',
                text: 'Tout annuler',
                disabled: busy ? 'true' : undefined,
                onClick: () => askConfirm('all'),
              })
            : null,
      ]),
    ])
  }

  function renderCreateAccess() {
    if (state.categories === null && state.authzError) {
      return el('div', { className: 'ai2h-intake-step' }, [
        el('p', { className: 'ai2h-intake-message ai2h-intake-message--error', text: state.authzError }),
        el('div', { className: 'ai2h-intake-actions' }, [
          el('button', {
            type: 'button',
            className: 'ai2h-intake-btn ai2h-intake-btn--secondary',
            text: 'Réessayer',
            onClick: () => loadAuthorization(),
          }),
        ]),
      ])
    }
    if (state.categories === null) {
      return el('p', { className: 'ai2h-intake-empty', text: 'Chargement…' })
    }
    return el('p', {
      className: 'ai2h-intake-empty',
      text: 'Votre compte ne peut pas encore envoyer de demandes.',
    })
  }

  function renderCreatePanel() {
    const canCreate = allowedCategories().length > 0
    return el('div', { className: `ai2h-intake-panel${state.tab === 'create' ? ' is-active' : ''}` }, [
      !canCreate ? renderCreateAccess() : renderCreateForm(),
    ])
  }

  const SCOPE_PIPELINE_LABELS = {
    specifying: 'spécification',
    specified: 'spécifié',
    planning: 'planification',
    planned: 'planifié',
    opening_pr: 'ouverture PR',
    guardrailing: 'garde-fou',
    guardrailed: 'garde-fou',
    tasking: 'tâches',
    tasked: 'tâches',
    implementing: 'implémentation',
    implemented: 'implémenté',
  }

  const BUG_PIPELINE_LABELS = {
    assessing: 'diagnostic',
    assessed: 'diagnostiqué',
    fixing: 'correction',
    fixed: 'corrigé',
    testing: 'tests',
    tested: 'testé',
  }

  const UI_PIPELINE_LABELS = {
    implementing: 'implémentation',
    implemented: 'implémenté',
  }

  function pipelineStepLabel(item) {
    if (item.intake_category === 'bug' && item.intake_bug_pipeline_status) {
      return (
        BUG_PIPELINE_LABELS[item.intake_bug_pipeline_status] || item.intake_bug_pipeline_status
      )
    }
    if (item.intake_category === 'ui' && item.intake_bug_pipeline_status) {
      return (
        UI_PIPELINE_LABELS[item.intake_bug_pipeline_status] || item.intake_bug_pipeline_status
      )
    }
    const scope = item.scope
    if (!scope || !scope.scope_pipeline_status) return null
    if (item.intake_status !== 'scoped' && item.intake_status !== 'completed') return null
    return (
      SCOPE_PIPELINE_LABELS[scope.scope_pipeline_status] || scope.scope_pipeline_status
    )
  }

  // Agent's closing note: what it did (e.g. changes made in Orbiit OS) or why it failed.
  function renderAgentNote(item) {
    const note = typeof item.intake_agent_note === 'string' ? item.intake_agent_note.trim() : ''
    if (!note) return null
    const failed = item.intake_status === 'failed'
    return el(
      'div',
      { className: `ai2h-intake-item__note${failed ? ' ai2h-intake-item__note--failed' : ''}` },
      [
        el('strong', {
          className: 'ai2h-intake-item__note-label',
          text: failed ? 'Pourquoi ça a échoué' : 'Ce qui a été fait',
        }),
        el('p', { className: 'ai2h-intake-item__note-text', text: note }),
      ]
    )
  }

  /** The agent's check recipe: `{ steps: [{ url, action, expect }], needsPublish }`, or null. */
  function agentCheck(item) {
    const check = item.intake_agent_check
    if (!check || typeof check !== 'object') return null
    const steps = (Array.isArray(check.steps) ? check.steps : [])
      .filter((step) => step && typeof step.action === 'string' && step.action.trim())
      .map((step) => ({
        url: typeof step.url === 'string' ? step.url.trim() : '',
        action: step.action.trim(),
        expect: typeof step.expect === 'string' ? step.expect.trim() : '',
      }))
    const needsPublish = check.needs_publish === true
    if (steps.length === 0 && !needsPublish) return null
    return { steps, needsPublish }
  }

  function pageLabel(url) {
    let path = `${url.pathname}${url.search}`
    try {
      path = decodeURI(path)
    } catch {
      // keep it encoded
    }
    if (url.origin !== location.origin) return `${url.host}${path === '/' ? '' : path}`
    return path === '/' ? 'Page d’accueil' : path
  }

  /**
   * Link of a check step. A page of this site opens with the drawer left open; another
   * site opens in a new tab. The current page needs no link.
   */
  function renderPageLink(url, { className = 'ai2h-intake-check__link', label = '' } = {}) {
    let target = null
    try {
      target = new URL(url, location.href)
    } catch {
      return null
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') return null
    if (target.origin !== location.origin) {
      return el(
        'a',
        { className, href: target.href, target: '_blank', rel: 'noopener noreferrer' },
        [el('span', { text: label || pageLabel(target) }), svgIcon(ICONS.external)]
      )
    }
    if (isCurrentPage(target.href)) {
      return el('span', { className: 'ai2h-intake-check__here', text: 'Vous êtes sur cette page' })
    }
    return el(
      'a',
      {
        className,
        href: target.href,
        onClick: (event) => {
          // Cmd/Ctrl/Shift/middle click: let the browser open a new tab or window.
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return
          event.preventDefault()
          state.menuOpen = false
          openPageKeepingDrawer(target.href).then(() => render())
        },
      },
      [el('span', { text: label || pageLabel(target) }), svgIcon(ICONS.external)]
    )
  }

  function renderCheck(item) {
    const check = agentCheck(item)
    if (!check) return null
    return el('div', { className: 'ai2h-intake-check' }, [
      el('strong', { className: 'ai2h-intake-check__title', text: 'Comment vérifier' }),
      check.needsPublish
        ? el('p', {
            className: 'ai2h-intake-check__publish',
            text: 'Ces changements apparaissent sur le site une fois publié.',
          })
        : null,
      check.steps.length
        ? el(
            'ol',
            { className: 'ai2h-intake-check__steps' },
            check.steps.map((step) =>
              el('li', { className: 'ai2h-intake-check__step' }, [
                step.url ? renderPageLink(step.url) : null,
                el('p', { className: 'ai2h-intake-check__action', text: step.action }),
                step.expect
                  ? el('p', { className: 'ai2h-intake-check__expect' }, [
                      el('span', { text: 'Attendu : ' }),
                      step.expect,
                    ])
                  : null,
              ])
            )
          )
        : null,
    ])
  }

  const TRACK_STEPS = ['Reçue', 'Comprise', 'En dév.', 'À valider', 'Validée']

  function clearTrackMessages() {
    state.trackOk = ''
    state.clarifyError = ''
    state.clarifyOk = ''
    state.verifyError = ''
    state.verifyOk = ''
    state.archiveError = ''
    state.archiveOk = ''
  }

  function needsAction(item) {
    return (
      item.intake_status === 'unclear' ||
      (item.intake_status === 'completed' && !item.intake_verified_at)
    )
  }

  function isDone(item) {
    return (
      item.intake_status === 'archived' ||
      (item.intake_status === 'completed' && Boolean(item.intake_verified_at))
    )
  }

  function actionCount() {
    return state.intakes.filter(needsAction).length
  }

  function trackItems(filter) {
    if (filter === 'action') return state.intakes.filter(needsAction)
    if (filter === 'done') return state.intakes.filter(isDone)
    return state.intakes.filter((item) => !needsAction(item) && !isDone(item))
  }

  /** Index in TRACK_STEPS of where an intake stands. */
  function trackStep(item) {
    if (item.intake_status === 'completed') return item.intake_verified_at ? 4 : 3
    if (item.intake_status === 'received' || item.intake_status === 'unclear') return 0
    return pipelineStepLabel(item) ? 2 : 1
  }

  function samePagePath(url) {
    try {
      const target = new URL(url, location.href)
      return target.origin === location.origin ? target.href : ''
    } catch {
      return ''
    }
  }

  function itemTitle(item) {
    const title = String(item.intake_title || '').trim()
    if (title) return title
    const body = String(item.intake_body || '').trim().split('\n')[0]
    return truncate(body || 'Demande sans titre', 80)
  }

  function renderStepper(item) {
    const current = trackStep(item)
    return el(
      'ol',
      { className: 'ai2h-intake-stepper', 'aria-label': `Étape : ${TRACK_STEPS[current]}` },
      TRACK_STEPS.map((label, index) =>
        el(
          'li',
          {
            className: `ai2h-intake-stepper__step${index < current ? ' is-done' : ''}${index === current ? ' is-current' : ''}`,
            'aria-current': index === current ? 'step' : undefined,
          },
          [el('span', { className: 'ai2h-intake-stepper__dot' }), el('span', { text: label })]
        )
      )
    )
  }

  function renderBadge(text, tone) {
    return el('span', { className: `ai2h-intake-badge ai2h-intake-badge--${tone}`, text })
  }

  function renderClarifyCard(item) {
    const busy = state.clarifyingId === item.intake_id
    const note = typeof item.intake_agent_note === 'string' ? item.intake_agent_note.trim() : ''
    return el('article', { className: 'ai2h-intake-card ai2h-intake-card--warn' }, [
      el('div', { className: 'ai2h-intake-card__meta' }, [
        renderBadge('Précisions demandées', 'warn'),
        el('span', { text: formatDate(item.intake_updated_at || item.intake_created_at) }),
      ]),
      el('h3', { className: 'ai2h-intake-card__title', text: itemTitle(item) }),
      el('p', {
        className: 'ai2h-intake-card__question',
        text: note || 'L’équipe a besoin de plus de détails pour traiter cette demande.',
      }),
      el('textarea', {
        className: 'ai2h-intake-textarea--short',
        'aria-label': `Votre réponse à « ${itemTitle(item)} »`,
        placeholder: 'Votre réponse…',
        value: state.clarifyDrafts[item.intake_id] || '',
        onInput: (event) => {
          state.clarifyDrafts[item.intake_id] = event.currentTarget.value
          saveMemory()
        },
      }),
      el('div', { className: 'ai2h-intake-card__actions' }, [
        renderRevealLink(item),
        renderArchiveButton(item),
        el('button', {
          type: 'button',
          className: 'ai2h-intake-btn ai2h-intake-btn--primary',
          text: busy ? 'Envoi…' : 'Répondre',
          disabled: busy ? 'true' : undefined,
          onClick: () => submitClarify(item),
        }),
      ]),
    ])
  }

  function renderFollowUp() {
    if (!state.followUp) return null
    return el('div', { className: 'ai2h-intake-pending ai2h-intake-followup' }, [
      el('span', {
        text: `Suite de « ${state.followUp.title || 'votre demande'} » : elle quittera « À valider » à l’envoi.`,
      }),
      el('button', {
        type: 'button',
        className: 'ai2h-intake-followup__remove',
        text: 'Retirer le lien',
        onClick: () => {
          state.followUp = null
          saveMemory()
          render()
        },
      }),
    ])
  }

  /** "Ça ne va pas": write the follow-up in the drawer, same place as from the card. */
  function beginFollowUp(item) {
    state.createKind = ''
    state.followUp = { id: item.intake_id, title: itemTitle(item) }
    state.bodyDraft = `À propos de « ${itemTitle(item)} » : `
    saveMemory()
    if (state.open && !state.closing) {
      state.tab = 'create'
      render()
    } else {
      openDrawer('create')
    }
    // Opening the drawer reloads the list, which redraws the form. Focus after that.
    const focusFollowUpField = () => {
      if (state.loadingList || state.authzLoading) {
        requestAnimationFrame(focusFollowUpField)
        return
      }
      const field = document.getElementById('ai2h-intake-body')
      if (!field) return
      field.focus({ preventScroll: true })
      field.setSelectionRange(field.value.length, field.value.length)
    }
    requestAnimationFrame(focusFollowUpField)
  }

  function renderVerifyCard(item) {
    const busy = state.verifyingId === item.intake_id
    const note = typeof item.intake_agent_note === 'string' ? item.intake_agent_note.trim() : ''
    const pageUrl = samePagePath(item.client_context?.page_url || '')
    const pageLink =
      pageUrl && !isCurrentPage(pageUrl)
        ? renderPageLink(pageUrl, { className: 'ai2h-intake-card__link', label: 'Voir sur la page' })
        : null
    return el('article', { className: 'ai2h-intake-card' }, [
      el('div', { className: 'ai2h-intake-card__meta' }, [
        renderBadge('À valider', 'accent'),
        el('span', { text: formatDate(item.intake_updated_at || item.intake_created_at) }),
      ]),
      el('h3', { className: 'ai2h-intake-card__title', text: itemTitle(item) }),
      note
        ? el('div', { className: 'ai2h-intake-card__note' }, [
            el('strong', { text: 'Ce qui a été fait' }),
            el('p', { text: note }),
          ])
        : null,
      renderCheck(item),
      el('div', { className: 'ai2h-intake-card__actions' }, [
        renderRevealLink(item) || pageLink || el('span', { className: 'ai2h-intake-card__spacer' }),
        el('button', {
          type: 'button',
          className: 'ai2h-intake-btn ai2h-intake-btn--secondary',
          text: 'Ça ne va pas',
          onClick: () => beginFollowUp(item),
        }),
        el('button', {
          type: 'button',
          className: 'ai2h-intake-btn ai2h-intake-btn--primary',
          text: busy ? 'Validation…' : 'Valider',
          disabled: busy || state.verifyingId ? 'true' : undefined,
          onClick: () => submitVerify(item),
        }),
      ]),
    ])
  }

  function renderProgressCard(item) {
    const failed = item.intake_status === 'failed'
    return el('article', { className: 'ai2h-intake-card' }, [
      el('div', { className: 'ai2h-intake-card__meta' }, [
        failed ? renderBadge('Échec', 'danger') : null,
        el('span', { text: formatDate(item.intake_created_at) }),
      ]),
      el('h3', { className: 'ai2h-intake-card__title', text: itemTitle(item) }),
      failed ? renderAgentNote(item) : renderStepper(item),
      renderRevealLink(item) || canArchive(item)
        ? el('div', { className: 'ai2h-intake-card__actions' }, [
            renderRevealLink(item),
            canArchive(item) ? renderArchiveButton(item) : null,
          ])
        : null,
    ])
  }

  function renderDoneCard(item) {
    const archived = item.intake_status === 'archived'
    // Archived because a follow-up was sent on it ("Ça ne va pas").
    const followedUp =
      archived && state.intakes.some((other) => other.intake_linked_intake_id === item.intake_id)
    return el('article', { className: 'ai2h-intake-card ai2h-intake-card--quiet' }, [
      el('div', { className: 'ai2h-intake-card__meta' }, [
        renderBadge(followedUp ? 'Reprise' : archived ? 'Archivée' : 'Validée', archived ? 'muted' : 'ok'),
        el('span', { text: formatDate(item.intake_verified_at || item.intake_updated_at) }),
      ]),
      el('h3', { className: 'ai2h-intake-card__title', text: itemTitle(item) }),
      renderRevealLink(item)
        ? el('div', { className: 'ai2h-intake-card__actions' }, [renderRevealLink(item)])
        : null,
    ])
  }

  function renderTrackPanel() {
    const filters = [
      ['action', 'À vous de jouer'],
      ['progress', 'En cours'],
      ['done', 'Terminées'],
    ]
    const items = trackItems(state.trackFilter)
    const message = (text, ok) =>
      text
        ? el('p', { className: `ai2h-intake-message ai2h-intake-message--${ok ? 'ok' : 'error'}`, text })
        : null
    const empty = {
      action: 'Rien n’attend votre réponse.',
      progress: 'Aucune demande en cours.',
      done: 'Aucune demande terminée.',
    }
    return el('div', { className: `ai2h-intake-panel${state.tab === 'track' ? ' is-active' : ''}` }, [
      el(
        'div',
        { className: 'ai2h-intake-filters' },
        filters.map(([key, label]) =>
          el('button', {
            type: 'button',
            className: `ai2h-intake-chip${state.trackFilter === key ? ' is-active' : ''}`,
            'aria-pressed': state.trackFilter === key ? 'true' : 'false',
            text: `${label} · ${trackItems(key).length}`,
            onClick: () => {
              state.trackFilter = key
              clearTrackMessages()
              saveMemory()
              render()
            },
          })
        )
      ),
      message(state.trackOk, true),
      message(state.listError, false),
      message(state.clarifyError, false),
      message(state.clarifyOk, true),
      message(state.verifyError, false),
      message(state.verifyOk, true),
      message(state.archiveError, false),
      message(state.archiveOk, true),
      state.loadingList && state.intakes.length === 0
        ? el('p', { className: 'ai2h-intake-empty', text: 'Chargement…' })
        : items.length === 0
          ? el('p', { className: 'ai2h-intake-empty', text: empty[state.trackFilter] })
          : el(
              'div',
              { className: 'ai2h-intake-list' },
              items.map((item) => {
                if (item.intake_status === 'unclear') return renderClarifyCard(item)
                if (state.trackFilter === 'action') return renderVerifyCard(item)
                if (state.trackFilter === 'done') return renderDoneCard(item)
                return renderProgressCard(item)
              })
            ),
    ])
  }

  function renderLoginPanel() {
    const auth = state.auth
    if (auth.linking) {
      return el('div', { className: 'ai2h-intake-panel is-active' }, [
        el('div', { className: 'ai2h-intake-step' }, [
          el('h3', { className: 'ai2h-intake-step__title', text: 'Connexion…' }),
          el('p', {
            className: 'ai2h-intake-step__lead',
            text: 'Vérification de votre lien de connexion.',
          }),
        ]),
      ])
    }
    const isCode = auth.step === 'code'

    const input = isCode
      ? el('input', {
          id: 'ai2h-intake-auth-input',
          name: 'code',
          type: 'text',
          inputmode: 'numeric',
          autocomplete: 'one-time-code',
          pattern: '\\d{6}',
          maxlength: '6',
          required: 'true',
          placeholder: '123456',
          value: auth.code,
          onInput: (event) => {
            auth.code = event.currentTarget.value
          },
        })
      : el('input', {
          id: 'ai2h-intake-auth-input',
          name: 'email',
          type: 'email',
          autocomplete: 'email',
          required: 'true',
          placeholder: 'vous@exemple.com',
          value: auth.email,
          onInput: (event) => {
            auth.email = event.currentTarget.value
          },
        })

    return el('div', { className: 'ai2h-intake-panel is-active' }, [
      el('div', { className: 'ai2h-intake-step' }, [
        el('h3', {
          className: 'ai2h-intake-step__title',
          text: isCode ? 'Entrez le code reçu' : 'Accès propriétaire',
        }),
        el('p', {
          className: 'ai2h-intake-step__lead',
          text: isCode
            ? `Code envoyé à ${auth.email.trim()}. Il expire dans 10 minutes.`
            : 'Recevez un code de connexion par email. La session dure 2 heures.',
        }),
        state.targets.length > 0
          ? el('p', {
              className: 'ai2h-intake-pending',
              text:
                state.targets.length === 1
                  ? '1 changement en attente : il sera prêt à envoyer après la connexion.'
                  : `${state.targets.length} changements en attente : ils seront prêts à envoyer après la connexion.`,
            })
          : null,
        el(
          'form',
          {
            className: 'ai2h-intake-create-form',
            onSubmit: isCode ? submitVerifyOtp : submitRequestOtp,
          },
          [
            el('div', { className: 'ai2h-intake-field' }, [
              el('label', {
                text: isCode ? 'Code à 6 chiffres' : 'Email',
                for: 'ai2h-intake-auth-input',
              }),
              input,
            ]),
            auth.error
              ? el('p', { className: 'ai2h-intake-message ai2h-intake-message--error', text: auth.error })
              : null,
            auth.info
              ? el('p', { className: 'ai2h-intake-message ai2h-intake-message--ok', text: auth.info })
              : null,
            el('div', { className: 'ai2h-intake-actions ai2h-intake-actions--publish' }, [
              el('button', {
                className: 'ai2h-intake-btn ai2h-intake-btn--primary ai2h-intake-btn--block',
                type: 'submit',
                text: auth.busy
                  ? isCode
                    ? 'Vérification…'
                    : 'Envoi…'
                  : isCode
                    ? 'Se connecter'
                    : 'Recevoir un code',
                disabled: auth.busy ? 'true' : undefined,
              }),
            ]),
            isCode
              ? el('div', { className: 'ai2h-intake-actions ai2h-intake-actions--row' }, [
                  el('button', {
                    type: 'button',
                    className: 'ai2h-intake-btn ai2h-intake-btn--secondary ai2h-intake-btn--grow',
                    text: 'Changer d’email',
                    disabled: auth.busy ? 'true' : undefined,
                    onClick: () => {
                      auth.step = 'email'
                      auth.code = ''
                      auth.error = ''
                      auth.info = ''
                      render()
                      focusAuthInput()
                    },
                  }),
                  el('button', {
                    type: 'button',
                    className: 'ai2h-intake-btn ai2h-intake-btn--secondary ai2h-intake-btn--grow',
                    text: 'Renvoyer le code',
                    disabled: auth.busy ? 'true' : undefined,
                    onClick: () => submitRequestOtp(),
                  }),
                ])
              : null,
          ]
        ),
      ]),
    ])
  }

  function renderTabs() {
    const pending = actionCount()
    const tab = (key, label, badge) =>
      el(
        'button',
        {
          type: 'button',
          role: 'tab',
          'aria-selected': state.tab === key ? 'true' : 'false',
          className: `ai2h-intake-tab${state.tab === key ? ' is-active' : ''}`,
          onClick: () => {
            state.tab = key
            clearTrackMessages()
            saveMemory()
            if (key === 'track') loadIntakes()
            else render()
          },
        },
        [el('span', { text: label }), badge ? el('span', { className: 'ai2h-intake-count', text: String(badge) }) : null]
      )
    return el('div', { className: 'ai2h-intake-tabs', role: 'tablist' }, [
      tab('create', state.targets.length > 0 ? `Nouvelle demande · ${state.targets.length}` : 'Nouvelle demande'),
      tab('track', 'Suivi', pending),
    ])
  }

  function openFromMenu(action) {
    state.menuOpen = false
    if (action === 'target') {
      startTargeting()
      return
    }
    if (action === 'track') {
      state.trackFilter = actionCount() > 0 ? 'action' : 'progress'
      pickTrackFilter = true
      clearTrackMessages()
      openDrawer('track')
      return
    }
    // 'draft' reopens the changes waiting to be sent, as they are.
    if (action !== 'draft') state.createKind = action
    openDrawer('create')
  }

  function renderMenu() {
    const pending = actionCount()
    const item = (action, icon, title, hint, extra) =>
      el(
        'button',
        {
          type: 'button',
          role: 'menuitem',
          className: `ai2h-intake-menu__item${action === 'target' ? ' is-primary' : ''}`,
          onClick: () => openFromMenu(action),
        },
        [
          el('span', { className: 'ai2h-intake-menu__icon' }, [icon]),
          el('span', { className: 'ai2h-intake-menu__text' }, [
            el('strong', { text: title }),
            hint ? el('span', { text: hint }) : null,
          ]),
          extra,
        ]
      )
    return el('div', { className: 'ai2h-intake-menu', role: 'menu', 'aria-label': 'Que voulez-vous faire ?' }, [
      el('p', { className: 'ai2h-intake-menu__title', text: 'Que voulez-vous faire ?' }),
      state.targets.length > 0
        ? item(
            'draft',
            svgIcon(ICONS.pencil),
            'Reprendre ma demande',
            state.targets.length > 1
              ? `${state.targets.length} changements à envoyer`
              : '1 changement à envoyer'
          )
        : null,
      item(
        'target',
        targetIcon(),
        'Modifier un élément de la page',
        'Pointez-le, dites ce qu’il faut changer',
        el('kbd', { className: 'ai2h-intake-menu__kbd', text: 'C' })
      ),
      item('bug', svgIcon(ICONS.bug), 'Signaler un problème', 'Quelque chose ne marche pas'),
      item('idea', svgIcon(ICONS.bulb), 'Proposer une idée', 'Une fonctionnalité qui manque'),
      el('div', { className: 'ai2h-intake-menu__sep' }),
      el(
        'button',
        {
          type: 'button',
          role: 'menuitem',
          className: 'ai2h-intake-menu__row',
          onClick: () => openFromMenu('track'),
        },
        [
          svgIcon(ICONS.list),
          el('span', { text: 'Suivre mes demandes' }),
          pending > 0 ? el('span', { className: 'ai2h-intake-menu__pending', text: `${pending} en attente` }) : null,
        ]
      ),
    ])
  }

  function renderLauncher() {
    const pending = needsLogin() ? 0 : actionCount()
    return el(
      'button',
      {
        type: 'button',
        className: 'ai2h-intake-launcher',
        'aria-haspopup': 'menu',
        'aria-expanded': state.menuOpen ? 'true' : 'false',
        onClick: () => {
          state.menuOpen = !state.menuOpen
          render()
        },
      },
      [
        targetIcon(),
        el('span', { text: 'Modifier' }),
        pending > 0
          ? el('span', {
              className: 'ai2h-intake-launcher__badge',
              'aria-label': `${pending} demande(s) attendent votre réponse`,
              text: String(pending),
            })
          : null,
      ]
    )
  }

  function render(options = {}) {
    if (state.targeting) {
      const existing = document.getElementById('ai2h-intake-root')
      if (existing) existing.replaceChildren()
      return
    }

    let root = document.getElementById('ai2h-intake-root')
    if (!state.revealed) {
      if (root) {
        root.hidden = true
        root.replaceChildren()
      }
      return
    }

    const animateOpen = Boolean(options.animateOpen)
    const showOpen = state.open && !animateOpen && !state.closing
    const loginRequired = needsLogin()

    if (!root) {
      root = el('div', { id: 'ai2h-intake-root' })
      document.body.append(root)
    }
    root.hidden = false
    root.replaceChildren()

    const backdrop = el('div', {
      className: `ai2h-intake-backdrop${showOpen ? ' is-open' : ''}`,
      onClick: closeDrawer,
    })
    const drawer = el(
      'aside',
      {
        id: 'ai2h-intake-drawer',
        className: `ai2h-intake-drawer${showOpen ? ' is-open' : ''}`,
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': 'Intake',
      },
      [
        renderResizeHandle(),
        el('div', { className: 'ai2h-intake-drawer__header' }, [
          el('span', { className: 'ai2h-intake-drawer__mark' }, [targetIcon()]),
          el('h2', { className: 'ai2h-intake-drawer__title', text: 'Intake' }),
          otpEnabled && !loginRequired
            ? el('button', {
                type: 'button',
                className: 'ai2h-intake-logout',
                text: 'Déconnexion',
                onClick: logout,
              })
            : null,
          el(
            'button',
            {
              type: 'button',
              className: 'ai2h-intake-close',
              'aria-label': 'Fermer',
              onClick: closeDrawer,
            },
            [svgIcon(ICONS.close)]
          ),
        ]),
        ...(loginRequired
          ? [renderLoginPanel()]
          : [renderTabs(), renderCreatePanel(), renderTrackPanel()]),
      ]
    )

    root.append(
      ...[
        state.menuOpen && !state.open ? renderMenu() : null,
        state.open ? null : renderLauncher(),
        backdrop,
        drawer,
      ].filter(Boolean)
    )
    applyDrawerWidth(drawer)

    if (animateOpen && state.open) {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          backdrop.classList.add('is-open')
          drawer.classList.add('is-open')
        })
      })
    }
  }

  const REVEAL_SEQUENCE_TIMEOUT_MS = 1500
  let typedSequence = ''
  let typedAt = 0

  function isTypingTarget(target) {
    if (!(target instanceof HTMLElement)) return false
    return target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)
  }

  function matchesRevealSequence(event) {
    if (event.ctrlKey || event.metaKey || event.altKey || event.key.length !== 1) return false
    if (isTypingTarget(event.target)) return false

    const now = Date.now()
    if (now - typedAt > REVEAL_SEQUENCE_TIMEOUT_MS) typedSequence = ''
    typedAt = now
    typedSequence = (typedSequence + event.key.toLowerCase()).slice(-revealSequence.length)
    if (typedSequence !== revealSequence) return false

    typedSequence = ''
    return true
  }

  const TARGET_SHORTCUT = 'c'
  const targetShortcutEnabled = !revealSequence.includes(TARGET_SHORTCUT)

  document.addEventListener('keydown', (event) => {
    if (state.targeting) return
    if (event.key === 'Escape' && state.confirm) {
      askConfirm(null)
      return
    }
    if (event.key === 'Escape' && state.menuOpen) {
      state.menuOpen = false
      render()
      return
    }
    if (event.key === 'Escape' && state.open) {
      closeDrawer()
      return
    }
    if (revealRequired && matchesRevealSequence(event)) {
      toggleFromShortcut()
      return
    }
    if (
      targetShortcutEnabled &&
      state.revealed &&
      !state.open &&
      event.key.toLowerCase() === TARGET_SHORTCUT &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !isTypingTarget(event.target)
    ) {
      event.preventDefault()
      startTargeting()
    }
  })

  // Close the quick menu on a click anywhere else.
  document.addEventListener('click', (event) => {
    if (!state.menuOpen) return
    const target = event.target
    if (target instanceof Element && target.closest('.ai2h-intake-menu, .ai2h-intake-launcher')) return
    state.menuOpen = false
    render()
  })

  // View transitions replace <body>, which drops the drawer root and the targeting layer.
  document.addEventListener('astro:after-swap', () => {
    if (revealCleanup) revealCleanup()
    // The drawer stayed open through a client-side navigation: nothing to reopen.
    clearReopen()
    pageLocateCache.clear()
    if (targeting) stopTargeting()
    else render()
  })

  loadMemory()

  // A sign-in link opened while this page is already loaded only changes the hash.
  window.addEventListener('hashchange', () => {
    const token = takeLinkToken()
    if (token) exchangeLinkToken(token)
  })

  async function boot() {
    await Promise.all([loadFilesMemory(), loadTargetsMemory()])
    render()
    resumeOpenDrawer()
    resumePendingReveal()
    resumePendingEdit()
    if (initialLinkToken) exchangeLinkToken(initialLinkToken)
    // Fill the launcher badge with requests waiting on the user.
    else if (state.revealed && !needsLogin()) loadIntakes()
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot)
  } else {
    boot()
  }
}
