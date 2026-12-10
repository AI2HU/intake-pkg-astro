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
    /** Changes picked in targeting mode, waiting to be sent: { id, label, desc, crop, page, cropUrl, pageUrl }. */
    targets: [],
    targetContext: '',
    groupTargets: false,
    targetEditId: null,
    sendingTargets: false,
    targetError: '',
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

  async function resetCreateForm() {
    state.bodyDraft = ''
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


  function openDrawer(tab) {
    if (state.closing) return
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

    state.closing = true
    drawer.classList.remove('is-open')
    if (backdrop) backdrop.classList.remove('is-open')

    let finished = false
    const finish = () => {
      if (finished) return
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

  function addImageFiles(fileList) {
    for (const file of Array.from(fileList || [])) {
      if (!file.type.startsWith('image/')) continue
      state.files.push({
        id: `${file.name}-${file.size}-${file.lastModified}-${Math.random()}`,
        file,
        previewUrl: URL.createObjectURL(file),
      })
    }
    saveFilesMemory()
    render()
  }

  function onFilesSelected(event) {
    const input = event.currentTarget
    addImageFiles(input.files)
    input.value = ''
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

  function showCaptureBusy() {
    const pill = el('div', {
      className: 'ai2h-intake-capture-hint ai2h-intake-capture-busy',
      text: 'Capture en cours…',
    })
    document.body.append(pill)
    return () => pill.remove()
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

  async function captureRegion() {
    const root = document.getElementById('ai2h-intake-root')
    state.open = false
    state.capturing = true
    state.createError = ''
    render()
    if (root) root.style.visibility = 'hidden'
    // Fetch the rendering library while the user is still dragging.
    loadScreenshotLib().catch(() => {})

    let hideBusy = null
    try {
      const rect = await selectRegion()
      if (!rect || rect.width < 8 || rect.height < 8) {
        return
      }

      hideBusy = showCaptureBusy()
      const crop = await captureRegionCanvas(rect)

      const blob = await new Promise((resolve) => crop.toBlob(resolve, 'image/png'))
      if (!blob) throw new Error('Impossible d’exporter la capture')
      addImageFiles([
        new File([blob], `capture-${Date.now()}.png`, { type: 'image/png' }),
      ])
    } catch (error) {
      if (error && error.name === 'AbortError') return
      const message = error instanceof Error ? error.message : 'Échec de la capture d’écran'
      state.createError = message.includes('oklch')
        ? 'La capture a échoué à cause du CSS de cette page. Essayez « Importer des fichiers ».'
        : message
    } finally {
      if (hideBusy) hideBusy()
      if (root) root.style.visibility = ''
      state.capturing = false
      state.open = true
      state.tab = 'create'
      render()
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
      Boolean(node.closest(`#${TARGET_ROOT_ID}, #ai2h-intake-root, .ai2h-intake-capture-overlay`))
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

  function positionPopover() {
    const pop = targeting?.popover
    if (!pop) return
    const rect = currentTargetRect()
    const vw = window.innerWidth
    const vh = window.innerHeight
    const gap = 16
    const edge = 12
    const width = pop.offsetWidth
    const height = pop.offsetHeight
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
    pop.style.left = `${Math.round(Math.max(edge, Math.min(left, vw - width - edge)))}px`
    pop.style.top = `${Math.round(Math.max(edge, Math.min(top, vh - height - edge)))}px`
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
        text: compose ? 'Décrivez le changement' : 'Cliquez sur l’élément à modifier',
      }),
      el('span', { className: 'ai2h-intake-target__sep' }),
      compose ? null : hint('↑', 'Élément parent'),
      hint('Échap', compose ? 'Annuler' : 'Quitter'),
      compose
        ? null
        : el('button', {
            type: 'button',
            className: 'ai2h-intake-target__btn',
            text: 'Dessiner une zone',
            onClick: drawTargetRegion,
          }),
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
          onClick: () => stopTargeting(),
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
      if (targeting.selected) backToHover()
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

  function startTargeting() {
    if (targeting || state.capturing) return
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
    if (targeting.selected?.cropUrl) URL.revokeObjectURL(targeting.selected.cropUrl)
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

  function finishTargeting() {
    stopTargeting()
    state.tab = 'create'
    state.targetError = ''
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
    if (targeting.selected?.cropUrl) URL.revokeObjectURL(targeting.selected.cropUrl)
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

  function openTargetPopover() {
    if (!targeting?.selected) return
    targeting.popover?.remove()
    const selected = targeting.selected
    const error = el('p', { className: 'ai2h-intake-pop__error', hidden: 'true' })
    const textarea = el('textarea', {
      id: 'ai2h-intake-target-desc',
      rows: '3',
      placeholder: 'Ex. : mettre ce bouton en vert',
      onInput: () => {
        error.hidden = true
      },
    })
    const addBtn = el('button', {
      type: 'button',
      className: 'ai2h-intake-pop__btn ai2h-intake-pop__btn--primary',
      onClick: () => addTarget({ finish: true }),
    }, [el('span', { text: 'Ajouter' }), el('kbd', { text: SUBMIT_HINT })])
    const moreBtn = el('button', {
      type: 'button',
      className: 'ai2h-intake-pop__btn',
      text: '+ Autre élément',
      onClick: () => addTarget({ finish: false }),
    })

    const pop = el('div', { className: 'ai2h-intake-pop', role: 'dialog', 'aria-label': 'Décrire le changement' }, [
      el('div', { className: 'ai2h-intake-pop__head' }, [
        el('span', { className: 'ai2h-intake-pop__label', text: selected.label }),
        el('button', {
          type: 'button',
          className: 'ai2h-intake-pop__link',
          text: 'Changer',
          onClick: backToHover,
        }),
      ]),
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
    requestAnimationFrame(() => textarea.focus())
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

    state.targets.push({
      id: `target-${Date.now()}-${++targetSeq}`,
      label: selected.label,
      desc,
      crop: selected.crop,
      page: selected.page,
      cropUrl: selected.cropUrl,
      captureError: selected.captureError,
      pageUrl: location.href,
    })
    selected.cropUrl = '' // now owned by the target
    if (finish) {
      finishTargeting()
    } else {
      backToHover()
    }
  }

  function removeTarget(id) {
    const target = state.targets.find((item) => item.id === id)
    if (target?.cropUrl) URL.revokeObjectURL(target.cropUrl)
    state.targets = state.targets.filter((item) => item.id !== id)
    if (state.targetEditId === id) state.targetEditId = null
    render()
  }

  function clearTargets() {
    for (const target of state.targets) {
      if (target.cropUrl) URL.revokeObjectURL(target.cropUrl)
    }
    state.targets = []
    state.targetContext = ''
    state.groupTargets = false
    state.targetEditId = null
  }

  function targetBody(target, index, files) {
    const names = files.map((file) => file.name).join(', ')
    const where = target.label === 'Zone dessinée' ? 'Zone dessinée sur la page' : `Élément ciblé : ${target.label}`
    return `${target.desc}\n\n${where}${names ? ` (captures : ${names})` : ''}.`
  }

  function targetFiles(target, index) {
    const files = []
    if (target.crop) files.push(new File([target.crop], `target-${index}-element.png`, { type: 'image/png' }))
    if (target.page) files.push(new File([target.page], `target-${index}-page.png`, { type: 'image/png' }))
    return files
  }

  /** Builds the requests to send: one per change, or one for all when grouped. */
  function targetRequests() {
    const context = state.targetContext.trim()
    const contextBlock = context ? `\n\nContexte : ${context}` : ''
    if (state.groupTargets && state.targets.length > 1) {
      const files = []
      const parts = state.targets.map((target, i) => {
        const own = targetFiles(target, i + 1)
        files.push(...own)
        return `${i + 1}. ${targetBody(target, i + 1, own)}`
      })
      return [
        {
          title: `${state.targets.length} changements sur la page`,
          ids: state.targets.map((target) => target.id),
          body: `${parts.join('\n\n')}${contextBlock}`,
          files,
          pageUrl: state.targets[0].pageUrl,
        },
      ]
    }
    return state.targets.map((target) => {
      const files = targetFiles(target, 1)
      return {
        title: truncate(target.desc.replace(/\s+/g, ' ').trim(), 80),
        ids: [target.id],
        body: `${targetBody(target, 1, files)}${contextBlock}`,
        files,
        pageUrl: target.pageUrl,
      }
    })
  }

  async function submitTargets() {
    if (state.sendingTargets || state.targets.length === 0) return
    state.sendingTargets = true
    state.targetError = ''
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
        for (const file of request.files) payload.append('files', file, file.name)
        const response = await apiFetch(`${apiBase}/intakes`, {
          method: 'POST',
          headers: { ...csrfHeaders() },
          body: payload,
        })
        if (!response.ok) throw new Error(await errorMessage(response, 'Échec de l’envoi'))
        // Drop what is sent, so a retry after an error does not send it twice.
        for (const id of request.ids) {
          const target = state.targets.find((item) => item.id === id)
          if (target?.cropUrl) URL.revokeObjectURL(target.cropUrl)
        }
        state.targets = state.targets.filter((item) => !request.ids.includes(item.id))
        sent += 1
      }
      clearTargets()
      state.trackOk = sent > 1 ? `${sent} demandes envoyées` : 'Demande envoyée'
      state.trackFilter = 'progress'
      state.tab = 'track'
      saveMemory()
      await loadIntakes()
    } catch (error) {
      state.targetError = error instanceof Error ? error.message : 'Échec de l’envoi'
      if (sent > 0) state.targetError = `${sent} envoyée(s). ${state.targetError}`
    } finally {
      state.sendingTargets = false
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

  function renderScreenshotField() {
    const fileInput = el('input', {
      id: 'ai2h-intake-files',
      className: 'ai2h-intake-file-input',
      type: 'file',
      accept: 'image/*',
      multiple: 'true',
      onChange: onFilesSelected,
    })

    const previews =
      state.files.length === 0
        ? el('p', {
            className: 'ai2h-intake-shot-empty',
            text: 'Aucune capture pour le moment',
          })
        : el(
            'div',
            { className: 'ai2h-intake-previews' },
            state.files.map((entry) =>
              el('div', { className: 'ai2h-intake-preview' }, [
                el('img', { src: entry.previewUrl, alt: entry.file.name }),
                el(
                  'button',
                  {
                    type: 'button',
                    className: 'ai2h-intake-preview__remove',
                    'aria-label': 'Supprimer la capture',
                    title: 'Supprimer',
                    onClick: () => removeFile(entry.id),
                  },
                  [
                    svgIcon(['M18 6 6 18', 'm6 6 12 12']),
                  ]
                ),
              ])
            )
          )

    return el('div', { className: 'ai2h-intake-field' }, [
      el('label', { text: 'Captures d’écran' }),
      el(
        'div',
        {
          className: 'ai2h-intake-shot',
          onDragover: (event) => {
            event.preventDefault()
            event.currentTarget.classList.add('is-dragover')
          },
          onDragleave: (event) => {
            event.currentTarget.classList.remove('is-dragover')
          },
          onDrop: (event) => {
            event.preventDefault()
            event.currentTarget.classList.remove('is-dragover')
            addImageFiles(event.dataTransfer && event.dataTransfer.files)
          },
        },
        [
          el('p', {
            className: 'ai2h-intake-shot__title',
            text: 'Ajouter une preuve visuelle',
          }),
          el('p', {
            className: 'ai2h-intake-shot__hint',
            text: 'Capturez une zone de cette page, ou importez des images',
          }),
          el('div', { className: 'ai2h-intake-shot__actions' }, [
            el('button', {
              type: 'button',
              className: 'ai2h-intake-btn ai2h-intake-btn--secondary',
              text: 'Capturer une zone',
              onClick: (event) => {
                event.preventDefault()
                captureRegion()
              },
            }),
            el('button', {
              type: 'button',
              className: 'ai2h-intake-btn ai2h-intake-btn--secondary',
              text: 'Importer des fichiers',
              onClick: (event) => {
                event.preventDefault()
                fileInput.click()
              },
            }),
          ]),
          fileInput,
          previews,
        ]
      ),
    ])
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

  function renderCreateForm() {
    const copy = CREATE_COPY[state.createKind] || CREATE_COPY['']
    return el('div', { className: 'ai2h-intake-step' }, [
      el(
        'button',
        {
          type: 'button',
          className: 'ai2h-intake-pointcard',
          onClick: () => startTargeting(),
        },
        [
          el('span', { className: 'ai2h-intake-pointcard__icon' }, [targetIcon()]),
          el('span', { className: 'ai2h-intake-pointcard__text' }, [
            el('strong', { text: 'Pointer un élément de la page' }),
            el('span', { text: 'Cliquez sur ce qu’il faut changer, on le capture pour vous.' }),
          ]),
          el('kbd', { className: 'ai2h-intake-pointcard__kbd', text: 'C' }),
        ]
      ),
      el('h3', { className: 'ai2h-intake-step__title', text: copy.title }),
      el('p', { className: 'ai2h-intake-step__lead', text: copy.lead }),
      el('form', { className: 'ai2h-intake-create-form', onSubmit: submitCreate }, [
        el('div', { className: 'ai2h-intake-field' }, [
          el('label', { text: 'Détails', for: 'ai2h-intake-body' }),
          el('textarea', {
            id: 'ai2h-intake-body',
            name: 'body',
            required: 'true',
            placeholder: copy.placeholder,
            value: state.bodyDraft,
            onInput: (event) => {
              state.bodyDraft = event.currentTarget.value
              saveMemory()
            },
          }),
        ]),
        renderScreenshotField(),
        state.createError
          ? el('p', { className: 'ai2h-intake-message ai2h-intake-message--error', text: state.createError })
          : null,
        el('div', { className: 'ai2h-intake-actions ai2h-intake-actions--publish' }, [
          el('button', {
            className: 'ai2h-intake-btn ai2h-intake-btn--primary ai2h-intake-btn--block',
            type: 'submit',
            text: state.submitting ? 'Envoi…' : 'Envoyer',
            disabled: state.submitting ? 'true' : undefined,
          }),
        ]),
      ]),
    ])
  }

  function renderTargetItem(target) {
    const editing = state.targetEditId === target.id
    return el('article', { className: 'ai2h-intake-change' }, [
      el('div', { className: 'ai2h-intake-change__shot' }, [
        target.cropUrl
          ? el('img', { src: target.cropUrl, alt: `Capture de ${target.label}` })
          : el('span', { text: 'Sans image' }),
      ]),
      el('div', { className: 'ai2h-intake-change__body' }, [
        el('span', { className: 'ai2h-intake-change__label', text: target.label }),
        editing
          ? el('textarea', {
              className: 'ai2h-intake-change__edit',
              'aria-label': 'Modifier la description',
              rows: '3',
              value: target.desc,
              onInput: (event) => {
                target.desc = event.currentTarget.value
              },
            })
          : el('p', { className: 'ai2h-intake-change__desc', text: target.desc }),
        target.captureError
          ? el('p', { className: 'ai2h-intake-change__warn', text: target.captureError })
          : null,
      ]),
      el('div', { className: 'ai2h-intake-change__tools' }, [
        el(
          'button',
          {
            type: 'button',
            className: 'ai2h-intake-iconbtn',
            'aria-label': editing ? 'Terminer la modification' : 'Modifier la description',
            title: editing ? 'Terminer' : 'Modifier',
            onClick: () => {
              if (editing) {
                target.desc = target.desc.trim() || target.desc
                state.targetEditId = null
              } else {
                state.targetEditId = target.id
              }
              render()
            },
          },
          [svgIcon(editing ? ['M5 12l5 5 9-10'] : ICONS.pencil)]
        ),
        el(
          'button',
          {
            type: 'button',
            className: 'ai2h-intake-iconbtn',
            'aria-label': 'Retirer ce changement',
            title: 'Retirer',
            onClick: () => removeTarget(target.id),
          },
          [svgIcon(ICONS.close)]
        ),
      ]),
    ])
  }

  function renderTargetsRecap() {
    const count = state.targets.length
    const grouped = state.groupTargets && count > 1
    const sendLabel = state.sendingTargets
      ? 'Envoi…'
      : count === 1 || grouped
        ? 'Envoyer la demande'
        : `Envoyer ${count} demandes`
    return el('div', { className: 'ai2h-intake-step' }, [
      el('h3', {
        className: 'ai2h-intake-step__title',
        text: count === 1 ? '1 changement sur cette page' : `${count} changements sur cette page`,
      }),
      el('p', {
        className: 'ai2h-intake-step__lead',
        text: grouped
          ? 'Relisez avant d’envoyer. Ils partiront en une seule demande.'
          : 'Relisez avant d’envoyer. Chaque changement devient une demande.',
      }),
      el('div', { className: 'ai2h-intake-list' }, state.targets.map(renderTargetItem)),
      el(
        'button',
        {
          type: 'button',
          className: 'ai2h-intake-ghost',
          onClick: () => startTargeting(),
        },
        [targetIcon(), el('span', { text: 'Cibler un autre élément' })]
      ),
      el('div', { className: 'ai2h-intake-field' }, [
        el('label', { text: 'Contexte commun (facultatif)', for: 'ai2h-intake-target-context' }),
        el('textarea', {
          id: 'ai2h-intake-target-context',
          className: 'ai2h-intake-textarea--short',
          placeholder: 'Ex. : pour la campagne de printemps',
          value: state.targetContext,
          onInput: (event) => {
            state.targetContext = event.currentTarget.value
          },
        }),
      ]),
      count > 1
        ? el('label', { className: 'ai2h-intake-check' }, [
            el('input', {
              type: 'checkbox',
              checked: state.groupTargets ? 'true' : undefined,
              onChange: (event) => {
                state.groupTargets = event.currentTarget.checked
                render()
              },
            }),
            el('span', { text: 'Regrouper en une seule demande' }),
          ])
        : null,
      state.targetError
        ? el('p', { className: 'ai2h-intake-message ai2h-intake-message--error', text: state.targetError })
        : null,
      el('div', { className: 'ai2h-intake-actions ai2h-intake-actions--publish' }, [
        el('button', {
          type: 'button',
          className: 'ai2h-intake-btn ai2h-intake-btn--primary ai2h-intake-btn--block',
          text: sendLabel,
          disabled: state.sendingTargets ? 'true' : undefined,
          onClick: submitTargets,
        }),
      ]),
      el('button', {
        type: 'button',
        className: 'ai2h-intake-textbtn',
        text: 'Tout annuler',
        disabled: state.sendingTargets ? 'true' : undefined,
        onClick: () => {
          if (!window.confirm('Retirer tous les changements ciblés ?')) return
          clearTargets()
          render()
        },
      }),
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
      !canCreate
        ? renderCreateAccess()
        : state.targets.length > 0
          ? renderTargetsRecap()
          : renderCreateForm(),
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

  function renderVerifyCard(item) {
    const busy = state.verifyingId === item.intake_id
    const note = typeof item.intake_agent_note === 'string' ? item.intake_agent_note.trim() : ''
    const pageUrl = samePagePath(item.client_context?.page_url || '')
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
      el('div', { className: 'ai2h-intake-card__actions' }, [
        pageUrl
          ? el('a', { className: 'ai2h-intake-card__link', href: pageUrl }, [
              el('span', { text: 'Voir sur la page' }),
              svgIcon(ICONS.external),
            ])
          : el('span', { className: 'ai2h-intake-card__spacer' }),
        el('button', {
          type: 'button',
          className: 'ai2h-intake-btn ai2h-intake-btn--secondary',
          text: 'Ça ne va pas',
          onClick: () => {
            state.tab = 'create'
            state.createKind = ''
            state.bodyDraft = `À propos de « ${itemTitle(item)} » : `
            saveMemory()
            render()
            requestAnimationFrame(() => {
              const field = document.getElementById('ai2h-intake-body')
              if (field) {
                field.focus()
                field.setSelectionRange(field.value.length, field.value.length)
              }
            })
          },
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
      canArchive(item)
        ? el('div', { className: 'ai2h-intake-card__actions' }, [renderArchiveButton(item)])
        : null,
    ])
  }

  function renderDoneCard(item) {
    const archived = item.intake_status === 'archived'
    return el('article', { className: 'ai2h-intake-card ai2h-intake-card--quiet' }, [
      el('div', { className: 'ai2h-intake-card__meta' }, [
        renderBadge(archived ? 'Archivée' : 'Validée', archived ? 'muted' : 'ok'),
        el('span', { text: formatDate(item.intake_verified_at || item.intake_updated_at) }),
      ]),
      el('h3', { className: 'ai2h-intake-card__title', text: itemTitle(item) }),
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
    state.createKind = action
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
    if (state.capturing || state.targeting) {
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
    if (state.targeting || state.capturing) return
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
    await loadFilesMemory()
    render()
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
