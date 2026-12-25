// Added in front of Orca's interface so it fits a VS Code panel. Loaded before Orca's own code.
;(() => {
  'use strict'
  const query = new URLSearchParams(location.search)
  const trim = query.get('trim') === '1'
  // Orca's names for the folders open in VS Code.
  const scope = trim ? (query.get('repos') || '').split(',').filter(Boolean) : []
  if (!query.has('vscode')) return

  // Every window shares one sign-in, which Orca keeps in this browser storage. Signing in again would replace it
  // under the other windows, so a link that does so is asked for only when there is none, and by one window at a time.
  const SIGN_IN = 'orca.web.runtimeEnvironment.v1'
  const signIn = () => {
    try {
      return localStorage.getItem(SIGN_IN) || ''
    } catch {
      return ''
    }
  }
  if (!location.hash && !signIn().includes(location.host)) {
    document.documentElement.style.visibility = 'hidden'
    window.parent.postMessage({ orcaPort: 'again', pair: query.has('turn') }, '*')
    return
  }
  const pairing = Boolean(location.hash)
  let dark = query.get('vscode') !== 'light'

  // Orca follows the system theme by default; in a panel "the system" is VS Code.
  const real = window.matchMedia.bind(window)
  const watched = new Set()
  window.matchMedia = (text) => {
    const scheme = /^\s*\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)\s*$/.exec(text)
    if (!scheme) return real(text)
    const list = new EventTarget()
    const value = () => (scheme[1] === 'dark') === dark
    Object.defineProperties(list, { matches: { get: value }, media: { value: text } })
    list.onchange = null
    list.addListener = (f) => list.addEventListener('change', f)
    list.removeListener = (f) => list.removeEventListener('change', f)
    watched.add(list)
    return list
  }
  window.addEventListener('message', (event) => {
    if (event.source !== window.parent || !event.data || event.data.orcaPort !== 'theme') return
    const next = Boolean(event.data.dark)
    if (next === dark) return
    dark = next
    for (const list of watched) {
      const change = Object.assign(new Event('change'), { matches: list.matches, media: list.media })
      list.dispatchEvent(change)
      if (typeof list.onchange === 'function') list.onchange(change)
    }
  })

  let widen = false
  try {
    // A narrow panel starts on the conversation; both side panels stay one click away.
    if (query.get('place') === 'side' && !localStorage.getItem('podlane.layout')) {
      const key = 'orca.web.ui.v1'
      const ui = JSON.parse(localStorage.getItem(key) || '{}')
      localStorage.setItem(key, JSON.stringify({ ...ui, sidebarOpen: false, rightSidebarOpen: false }))
      localStorage.setItem('podlane.layout', '1')
    }
    // Agents open as chats instead of terminals. Set once, so a later choice in Orca's settings stays.
    if (!localStorage.getItem('podlane.chat')) {
      const key = 'orca.web.settings.v1'
      const settings = JSON.parse(localStorage.getItem(key) || '{}')
      localStorage.setItem(key, JSON.stringify({ ...settings, agentDefaultSurface: 'chat' }))
      localStorage.setItem('podlane.chat', '1')
    }
    // The simple view is about the folders open in VS Code only; the full view shows every project again.
    if (scope.length || localStorage.getItem('podlane.scoped')) {
      const key = 'orca.web.ui.v1'
      const ui = JSON.parse(localStorage.getItem(key) || '{}')
      localStorage.setItem(key, JSON.stringify({ ...ui, filterRepoIds: scope }))
      widen = !scope.length
      scope.length ? localStorage.setItem('podlane.scoped', '1') : localStorage.removeItem('podlane.scoped')
    }
    // Opens on the project that VS Code has open. The server is told too; the page reads this copy first.
    if (query.get('worktree')) {
      const key = 'orca.web.ui.v1'
      const ui = JSON.parse(localStorage.getItem(key) || '{}')
      localStorage.setItem(key, JSON.stringify({ ...ui, lastActiveRepoId: query.get('repo'), lastActiveWorktreeId: query.get('worktree') }))
      // A page that was closed while loading leaves records with nothing open, one per server.
      for (const name of Object.keys(localStorage).filter((k) => k.startsWith('orca.web.workspaceSession.v1'))) {
        const session = JSON.parse(localStorage.getItem(name))
        localStorage.setItem(name, JSON.stringify({ ...session, activeRepoId: query.get('repo'), activeWorktreeId: query.get('worktree') }))
      }
    }
  } catch {}

  const tell = (type, extra) => window.parent.postMessage({ orcaPort: type, ...extra }, '*')

  // A panel may not open windows, so links go to VS Code, which opens the real browser.
  const outside = (url) => {
    const link = new URL(String(url), location.href)
    if (!/^(https?|mailto):$/.test(link.protocol) || link.origin === location.origin) return false
    tell('open', { url: link.href })
    return true
  }
  const openWindow = window.open.bind(window)
  window.open = (url, ...rest) => {
    try {
      if (url && outside(url)) return null
    } catch {}
    return openWindow(url, ...rest)
  }
  document.addEventListener('click', (event) => {
    const link = event.target instanceof Element && event.target.closest('a[href]')
    if (link && !event.defaultPrevented && outside(link.href)) event.preventDefault()
  })

  // Files, search and Git are VS Code's own job, so the panel keeps what is about agents and hands the rest over.
  const ADDS_PROJECT = ['add-repo', 'confirm-add-project-from-folder', 'confirm-non-git-folder']
  const ELSEWHERE = { explorer: 'explorer', search: 'explorer', 'source-control': 'scm', 'pr-checks': 'scm', ports: null }
  // A bot's page has its own Files tab, for the bot's notes; those are in no VS Code folder.
  const onBotPage = () => Boolean(document.querySelector('[data-activity-item-id="bot-connectors"]'))
  if (trim) {
    const style = document.createElement('style')
    const tab = (id) => `[data-activity-item-id="${id}"]`
    // Projects are the folders open in VS Code, so there is nothing to add, remove or search for here.
    const projects = ['[data-sidebar-header-actions] button[aria-haspopup="menu"]', '[data-repo-header-actions-menu-trigger]', '[data-contextual-tour-target="sidebar-navigation"]>div:first-child:not([data-slot])', '[data-contextual-tour-target="sidebar-navigation"]>div:has(>[data-contextual-tour-target="setup-guide-entry"])']
    style.textContent = `:root:not(:has(${tab('bot-connectors')})) ${tab('explorer')},${['source-control', 'pr-checks', 'ports'].map(tab).join()},
[data-create-row-item="markdown"],[data-create-row-item="open-markdown"],[data-create-row-item^="plugin-file:"]${scope.length ? `,${projects.join()}` : ''}{display:none!important}`
    document.head.append(style)
  }

  // VS Code says whether it could open a file; if not (on another computer, say), Orca shows it after all.
  const waiting = new Map()
  let asked = 0
  window.addEventListener('message', (event) => {
    if (event.source !== window.parent || !event.data || event.data.orcaPort !== 'opened') return
    const settle = waiting.get(event.data.id)
    waiting.delete(event.data.id)
    if (settle) settle(event.data.ok)
  })
  const ask = (action, detail) => tell('editor', { action, ...detail })
  const askFile = (detail, otherwise) => {
    const id = ++asked
    waiting.set(id, (ok) => ok || otherwise())
    ask('file', { ...detail, id })
  }

  const handOver = (store) => {
    const { openFile, openFileForLink, openMarkdownPreview, openDiff, setRightSidebarTab, setPendingEditorReveal, openModal, updateSettings } = store.getState()
    const elsewhere = (file) => file.externalSshTargetId || file.terminalArtifactGrantId
    let link = null
    store.setState({
      openFile: (file, options) => {
        if (elsewhere(file) || (file.mode && file.mode !== 'edit') || (options && options.selection === 'none')) return openFile(file, options)
        askFile({ path: file.filePath }, () => openFile(file, options))
        return Promise.resolve(undefined)
      },
      openFileForLink: (file, options, intent, onShown, isCurrent) => {
        if (elsewhere(file)) return openFileForLink(file, options, intent, onShown, isCurrent)
        // The line comes separately, once the caller believes the file is on screen.
        const mine = (link = { path: file.filePath })
        const send = () => {
          if (mine.sent) return
          mine.sent = true
          if (link === mine) link = null
          askFile({ path: mine.path, line: mine.line, column: mine.column }, () => openFileForLink(file, options, intent, onShown, isCurrent))
        }
        mine.send = send
        const state = store.getState()
        const shown = ((state.unifiedTabsByWorktree || {})[file.worktreeId] || [])[0]
        if (shown && onShown) onShown({ fileId: shown.entityId, viewStateId: shown.id, groupId: shown.groupId })
        setTimeout(send, 150)
        return null
      },
      setPendingEditorReveal: (reveal) => {
        if (!link || !reveal || reveal.filePath !== link.path) return link && !reveal ? undefined : setPendingEditorReveal(reveal)
        Object.assign(link, { line: reveal.line, column: reveal.column })
        link.send()
      },
      openMarkdownPreview: (file, options) => {
        if (elsewhere(file)) return openMarkdownPreview(file, options)
        askFile({ path: file.filePath }, () => openMarkdownPreview(file, options))
        return true
      },
      openDiff: (worktree, path, ...rest) => askFile({ path, diff: true }, () => openDiff(worktree, path, ...rest)),
      openAllDiffs: () => ask('changes'),
      revealInExplorer: (_worktree, path) => ask('reveal', { path }),
      showRightSidebarFiles: () => ask('explorer'),
      showRightSidebarSearch: (what) => ask('search', { query: (what && what.query) || '', include: (what && what.includePattern) || '' }),
      setRightSidebarTab: (tab, options) => {
        if (!(tab in ELSEWHERE) || onBotPage()) return setRightSidebarTab(tab, options)
        if (ELSEWHERE[tab]) ask(ELSEWHERE[tab])
      },
      openModal: (name, ...rest) => {
        if (name === 'quick-open' || (name === 'worktree-palette' && scope.length)) return ask('quickOpen', { query: (rest[0] && rest[0].initialQuery) || '' })
        if (ADDS_PROJECT.includes(name)) return ask('openFolder')
        return openModal(name, ...rest)
      },
      // Also reached by dropping a folder on the panel.
      ...Object.fromEntries(['addRepo', 'addRepoPath', 'addNonGitFolder'].map((name) => [name, async () => (ask('openFolder'), null)]))
    })
    if (scope.length) {
      const same = (list) => Array.isArray(list) && list.length === scope.length && scope.every((id) => list.includes(id))
      const narrow = () => same(store.getState().filterRepoIds) || store.setState({ filterRepoIds: scope })
      narrow()
      store.subscribe(narrow)
    }
    // The panel would otherwise start on the file list, or come back to it.
    const settle = () => store.getState().rightSidebarTab in ELSEWHERE && !onBotPage() && store.setState({ rightSidebarTab: 'vault' })
    settle()
    store.subscribe(settle)
    tell('trimmed')
    try {
      // Once only, so both can be changed back in Orca's settings: no phone entry, and a click on a link just opens it.
      if (updateSettings && !localStorage.getItem('podlane.trimmed')) {
        localStorage.setItem('podlane.trimmed', '1')
        Promise.resolve(updateSettings({ showMobileButton: false, terminalLinkClickBehavior: 'open' })).catch(() => {})
      }
    } catch {}
  }

  /** Orca keeps its state in one store, exported by a module that has loaded once the interface is up. */
  const findStore = async () => {
    const links = [...document.querySelectorAll('link[rel="modulepreload"]')].map((l) => l.href)
    for (const href of links.sort((a, b) => b.includes('/client-') - a.includes('/client-'))) {
      const found = Object.values(await import(href).catch(() => ({}))).find((v) => {
        try {
          return typeof v === 'function' && typeof v.getState === 'function' && typeof v.getState().openFileForLink === 'function'
        } catch {
          return false
        }
      })
      if (found) return found
    }
    return null
  }

  // Orca sometimes starts on its empty first page all the same; then its own project list is used.
  const until = async (find, ms) => {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
      const found = find()
      if (found) return found
    }
    return null
  }
  // With a sign-in that Orca no longer accepts it stays empty without a word, so a new one is asked for.
  let known = null
  const connected = async () => {
    const tries = Number(query.get('tries')) || 0
    if (!query.get('worktree')) return
    if (await until(() => known.getState().repos.length, pairing ? 10000 : 20000)) {
      // A new sign-in is first a one-time code, then a key of its own; only that is good for other windows.
      if (pairing) await until(() => signIn().includes('"migrated:'), 4000)
      tell('connected')
      return stayInProject()
    }
    if (tries < 3) tell('again', { pair: true, tries: tries + 1 })
  }

  // Orca shows its first page whenever the last tab of a project closes, also when its terminal just ends, and nothing
  // at all in a folder that is new to it. With one folder per window there is nothing to choose, so the panel goes
  // back to that folder and opens a tab, at any time. The full view only gets its first tab.
  const stayInProject = () => {
    const id = query.get('worktree')
    let since = 0
    let opened = 0
    let pause = 1500
    const timer = setInterval(() => {
      const { activeWorktreeId, activeView, unifiedTabsByWorktree, setActiveWorktree, openNewTerminalTabInActiveWorkspace } = known.getState()
      const lost = scope.length && !activeWorktreeId && document.querySelector('[data-landing]')
      const bare = activeWorktreeId === id && activeView === 'terminal' && !(unifiedTabsByWorktree[id] || []).length
      if (!scope.length && activeWorktreeId === id && !bare) return clearInterval(timer)
      if (!lost && !bare) return void (since = 0)
      since = since || Date.now()
      if (Date.now() - since < (lost ? 300 : pause)) return
      since = 0
      if (lost) return setActiveWorktree(id)
      // A terminal that ends as soon as it starts is opened less and less often.
      pause = Date.now() - opened < 60000 ? Math.min(pause * 2, 30000) : 1500
      opened = Date.now()
      openNewTerminalTabInActiveWorkspace()
    }, 100)
  }

  // The first page, or a project of another window, is no place to start.
  const strayed = () => {
    const active = scope.length && known && known.getState().activeWorktreeId
    return Boolean(active) && active.includes('::') && !scope.includes(active.split('::')[0])
  }
  const openProject = async () => {
    const id = query.get('worktree')
    if (!id) return
    // A slow computer can take many seconds to reach the first page, so this keeps looking for a while.
    // It has to stay for a moment, because it also shows briefly while a project is still loading,
    // and anything the person clicks themselves ends the wait.
    let busy = false
    const stop = (event) => event.isTrusted && (busy = true)
    for (const type of ['pointerdown', 'keydown']) window.addEventListener(type, stop, { capture: true, once: true })
    await new Promise((r) => setTimeout(r, 2000))
    let since = 0
    const landed = await until(() => {
      if (busy) return 'busy'
      if (!document.querySelector('[data-landing]') && !strayed()) return void (since = 0)
      since = since || Date.now()
      return Date.now() - since >= 500 && 'landed'
    }, 45000)
    if (landed !== 'landed' || (known && scope.length && !strayed())) return
    const row = () => document.querySelector(`[data-worktree-id="${CSS.escape(id)}"]`)
    const toggle = () => document.querySelector('button.sidebar-toggle:not(.sidebar-toggle-compact)')
    const opened = !row() && Boolean(toggle())
    if (opened) toggle().click()
    const found = await until(row, 15000)
    // The row's own content handles the click, so it starts from inside.
    let inside = found
    while (inside && inside.firstElementChild instanceof HTMLElement) inside = inside.firstElementChild
    if (inside) inside.click()
    if (opened) {
      await until(() => !document.querySelector('[data-landing]'), 2000)
      await new Promise((r) => setTimeout(r, 300))
      toggle().click()
    }
  }
  const watch = new MutationObserver(() => {
    const root = document.getElementById('root')
    if (root && root.textContent.trim()) {
      watch.disconnect()
      tell('shown')
      openProject()
      until(() => document.querySelector('.app-layout'), 60000).then(findStore).then((store) => {
        if (!store) return tell('note', { text: 'the interface has no known store; files open inside Orca' })
        known = store
        if (trim) handOver(store)
        // Orca's own saved filter arrives together with its projects.
        else if (widen) until(() => store.getState().repos.length && store.getState().filterRepoIds.length, 15000).then((found) => found && store.getState().setFilterRepoIds([]))
        return connected()
      }).catch((error) => tell('note', { text: `trim: ${error.message}` }))
    }
  })
  watch.observe(document, { childList: true, subtree: true })
})()
