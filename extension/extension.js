'use strict'
const vscode = require('vscode')
const crypto = require('crypto')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { Server } = require('./lib/server')
const { Live } = require('./lib/live')
const { Marks, Buttons } = require('./lib/marks')
const { repoRoot } = require('./lib/git')
const { stringsFor, format } = require('./lib/strings')

const SCHEME = 'podlane-base'

/** Files as they were before an agent's changes, so VS Code decodes and highlights them as usual. */
class BaseFiles {
  constructor(app) {
    this.app = app
    this.changes = new vscode.EventEmitter()
    this.onDidChangeFile = this.changes.event
    this.times = new Map()
  }
  /** Views that are open show the new "before" once part of it is accepted. */
  changed(uris) {
    for (const uri of uris) this.times.set(uri.path, Date.now())
    this.changes.fire(uris.map((uri) => ({ type: vscode.FileChangeType.Changed, uri })))
  }
  async readFile(uri) {
    const found = uri.path.split('/')[2] === 'before' && this.app.place(uri)
    const data = found && (await found.space.tracker.read(this.app.live.baseOf(found.space, found.path), found.path))
    return data ? new Uint8Array(data) : new Uint8Array()
  }
  async stat(uri) {
    return { type: vscode.FileType.File, ctime: 0, mtime: this.times.get(uri.path) || 1, size: (await this.readFile(uri)).length }
  }
  watch() { return new vscode.Disposable(() => {}) }
  readDirectory() { return [] }
  createDirectory() { throw vscode.FileSystemError.NoPermissions() }
  writeFile() { throw vscode.FileSystemError.NoPermissions() }
  delete() { throw vscode.FileSystemError.NoPermissions() }
  rename() { throw vscode.FileSystemError.NoPermissions() }
}

class App {
  constructor(context) {
    this.context = context
    this.s = stringsFor(vscode.env.language)
    this.output = vscode.window.createOutputChannel('Podlane')
    this.lines = []
    const print = this.output.appendLine.bind(this.output)
    this.output.appendLine = (text) => {
      this.lines.push(text)
      if (this.lines.length > 200) this.lines.shift()
      print(text)
    }
    // One place per user, not per VS Code flavour, so every window shares one Orca.
    this.home = process.env.PODLANE_HOME || path.join(os.homedir(), '.podlane')
    // Built from the source in orca/ by scripts/build.mjs.
    const runtime = process.env.PODLANE_RUNTIME || path.join(__dirname, 'runtime')
    this.server = new Server({ runtime, home: this.home, tools: this.bundledTools() })
    this.frames = new Set()
    this.watchers = new Map()
    this.saved = new Map()
    this.treeChanged = new vscode.EventEmitter()
    this.flash = vscode.window.createTextEditorDecorationType({ isWholeLine: true, backgroundColor: new vscode.ThemeColor('editor.findMatchHighlightBackground'), overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.modifiedForeground') })
    this.status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 90)
    this.status.command = 'podlane.viewAll'
    const source = { s: this.s, find: (file) => this.live && this.live.find(file), hunks: (space, file) => this.live.hunks(space, file) }
    this.marks = new Marks({ ...source, on: () => this.marking(), log: (t) => this.output.appendLine(t) })
    this.buttons = new Buttons({ ...source, on: (uri) => this.marking() || this.inDiff(uri) })
    this.before = new BaseFiles(this)
    this.badges = new vscode.EventEmitter()
    this.changesView = vscode.window.createTreeView('podlane.changes', { treeDataProvider: { onDidChangeTreeData: this.treeChanged.event, getChildren: (n) => this.children(n), getTreeItem: (n) => this.treeItem(n) } })
    const keep = { webviewOptions: { retainContextWhenHidden: true } }
    context.subscriptions.push(
      this.output, this.flash, this.status, this.marks, this.changesView,
      vscode.window.registerFileDecorationProvider({ onDidChangeFileDecorations: this.badges.event, provideFileDecoration: (uri) => this.badge(uri) }),
      vscode.window.registerWebviewViewProvider('podlane.main', this, keep),
      vscode.window.registerWebviewViewProvider('podlane.mainLeft', this, keep),
      vscode.languages.registerCodeLensProvider({ scheme: 'file' }, this.buttons),
      vscode.window.tabGroups.onDidChangeTabs(() => this.titleButtons()),
      vscode.window.tabGroups.onDidChangeTabGroups(() => this.titleButtons()),
      vscode.workspace.registerFileSystemProvider(SCHEME, this.before, { isReadonly: true, isCaseSensitive: true }),
      vscode.workspace.onDidSaveTextDocument((d) => this.saved.set(d.uri.fsPath, Date.now())),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.guard(async () => {
        if (this.live && this.server.state()) await this.addFolders()
        await this.reload()
      })),
      vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration('podlane.simpleView') && this.reload()),
      vscode.window.onDidChangeActiveColorTheme(() => this.theme()),
      { dispose: () => this.dispose() }
    )
    const command = (name, run) => context.subscriptions.push(vscode.commands.registerCommand(`podlane.${name}`, (...a) => this.guard(() => run(...a))))
    command('open', () => vscode.commands.executeCommand(this.right() ? 'podlane.main.focus' : 'podlane.mainLeft.focus'))
    command('openInEditor', () => {
      const panel = vscode.window.createWebviewPanel('podlane.editor', 'Orca', vscode.ViewColumn.Active, { retainContextWhenHidden: true, enableScripts: true })
      panel.iconPath = vscode.Uri.joinPath(context.extensionUri, 'media', 'icon.png')
      this.attach(panel, 'editor')
    })
    command('reload', async () => {
      // A project removed inside Orca comes back here; without one, Orca can start no chat.
      if (this.live && this.server.state()) await this.addFolders()
      await this.reload()
    })
    command('toggleSimple', async () => {
      const on = !this.trimmed()
      await vscode.workspace.getConfiguration('podlane').update('simpleView', on, vscode.ConfigurationTarget.Global)
      vscode.window.setStatusBarMessage(on ? this.s.simpleOn : this.s.simpleOff, 4000)
    })
    command('stop', async () => {
      if ((await vscode.window.showWarningMessage(this.s.q_stop, { modal: true }, this.s.stop)) !== this.s.stop) return
      this.stopped = true
      this.server.stop()
      for (const f of this.frames) this.message(f, this.s.stoppedTitle, '', true)
    })
    command('signIn', () => this.signIn())
    command('showLog', async () => {
      const file = path.join(this.home, 'server.log')
      fs.existsSync(file) ? await vscode.window.showTextDocument(vscode.Uri.file(file)) : this.output.show()
    })
    command('viewAll', (node) => this.viewAll(node && node.space))
    command('toggleFollow', async () => {
      const on = !this.following()
      await vscode.workspace.getConfiguration('podlane').update('followChanges', on, vscode.ConfigurationTarget.Global)
      vscode.window.setStatusBarMessage(on ? this.s.followOn : this.s.followOff, 3000)
    })
    command('toggleMarks', async () => {
      const on = !this.marking()
      await vscode.workspace.getConfiguration('podlane').update('markChanges', on, vscode.ConfigurationTarget.Global)
      vscode.window.setStatusBarMessage(on ? this.s.marksOn : this.s.marksOff, 3000)
      await this.marks.paint()
      this.buttons.changed.fire()
    })
    command('openDiff', (node) => {
      if (typeof node !== 'string') return this.diff(node.space, node.file)
      const found = this.live && this.live.find(node)
      const file = found && found.space.files.find((f) => f.path === found.path)
      if (file) return this.diff(found.space, file)
    })
    /** No agent may be working there, and no file concerned may have unsaved edits. */
    const settled = async (plans) => {
      // The last regular look may be a moment old. Without Orca no agent works either.
      await this.live.poll().catch(() => {})
      for (const { space, plan } of plans) {
        this.live.requireIdle(space)
        for (const { path: file } of plan) {
          if (vscode.workspace.textDocuments.some((d) => d.isDirty && d.uri.scheme === 'file' && this.live.is(space, d.uri.fsPath, file))) throw Object.assign(new Error(file), { code: 'unsaved' })
        }
      }
    }
    /** Undoes one file, or all the agents changed: exactly the files asked about, and only if they are still the same. */
    const undo = async (spaces, file) => {
      await Promise.all(spaces.map((space) => this.live.refresh(space)))
      const plans = spaces.map((space) => ({ space, plan: this.live.plan(space, file) })).filter((p) => p.plan.length)
      if (!plans.length) return vscode.window.showInformationMessage(this.s.noUndo)
      await settled(plans)
      const files = plans.flatMap(({ space, plan }) => plan.map((p) => (plans.length > 1 ? `${space.name}: ${p.path}` : p.path)))
      const question = file ? format(this.live.marked(spaces[0], file) ? this.s.q_undo_one : this.s.q_undo_unknown, file) : format(this.s.q_undo, files.length)
      const detail = file ? undefined : [...files.slice(0, 15), ...(files.length > 15 ? ['…'] : [])].join('\n')
      if ((await vscode.window.showWarningMessage(question, { modal: true, detail }, this.s.undo)) !== this.s.undo) return
      await settled(plans)
      for (const { space, plan } of plans) await this.live.undo(space, plan)
    }
    command('keep', async (node) => {
      for (const space of node && node.space ? [node.space] : this.changed()) await this.live.keep(space, node && node.file && node.file.path)
    })
    command('undo', async (node) => {
      if (node && node.file) return undo([node.space], node.file.path)
      return undo(node && node.space ? [node.space] : this.changed())
    })
    // From the buttons in a file: `at` is its path, or the address VS Code passes for the title bar.
    const here = (at) => this.place(typeof at === 'string' ? vscode.Uri.file(at) : at || this.shownFile())
    command('acceptChange', async (at, id) => {
      const found = here(at)
      if (found) await this.live.keep(found.space, found.path, id)
    })
    command('undoChange', async (at, id) => {
      const found = here(at)
      if (!found) return
      const plan = this.live.plan(found.space, found.path)
      await settled([{ space: found.space, plan }])
      await this.live.undo(found.space, plan, id)
    })
    command('acceptFile', async (at) => {
      const found = here(at)
      if (found) await this.live.keep(found.space, found.path)
    })
    command('undoFile', async (at) => {
      const found = here(at)
      if (found) await undo([found.space], found.path)
    })
    // The right side bar takes extension views from VS Code 1.106; older versions use the left.
    vscode.commands.executeCommand('setContext', 'podlane.left', !this.right())
  }

  /** Agent programs that ship inside their own VS Code extensions, for people without a separate install. */
  bundledTools() {
    const inside = (id, ...parts) => {
      const extension = vscode.extensions.getExtension(id)
      return extension && path.join(extension.extensionPath, ...parts)
    }
    const system = { win32: 'windows', darwin: 'macos' }[process.platform] || 'linux'
    const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64'
    return [inside('anthropic.claude-code', 'resources', 'native-binary'), inside('openai.chatgpt', 'bin', `${system}-${arch}`)].filter((dir) => dir && fs.existsSync(dir))
  }

  /** Programs that Orca finds by itself but a terminal may not: Antigravity's install folders, and Orca's own copy of Kimi. */
  ownTools() {
    const user = os.homedir()
    const dirs = [path.join(user, '.gemini', 'bin'), path.join(user, '.local', 'bin')]
    if (process.platform === 'win32') dirs.unshift(path.join(process.env.LOCALAPPDATA || path.join(user, 'AppData', 'Local'), 'agy', 'bin'))
    const kimi = path.join(this.home, 'data', 'agent-runtimes', 'kimi')
    try {
      dirs.push(...fs.readdirSync(kimi).map((version) => path.join(kimi, version)))
    } catch {}
    return dirs.filter((dir) => fs.existsSync(dir))
  }

  /** Signs in with the agent's own program. Orca's in-panel Claude sign-in does not work on a Windows server. */
  async signIn() {
    const pick = await vscode.window.showQuickPick([
      { label: 'Claude', line: 'claude auth login' },
      { label: 'Codex', line: 'codex login' },
      { label: 'Kimi', line: 'kimi login' },
      { label: 'Antigravity (Google Gemini)', line: 'agy login' }
    ], { placeHolder: this.s.signInWith })
    if (!pick) return
    const { env } = this.server
    const key = Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'PATH'
    const terminal = vscode.window.createTerminal({ name: `${this.s.signIn}: ${pick.label}`, env: { [key]: [env[key], ...this.ownTools()].join(path.delimiter) } })
    terminal.show()
    terminal.sendText(pick.line)
    vscode.window.showInformationMessage(this.s.signInHint)
  }

  right() {
    const [major, minor] = vscode.version.split('.').map(Number)
    return major > 1 || minor >= 106
  }

  following() {
    return vscode.workspace.getConfiguration('podlane').get('followChanges')
  }

  trimmed() {
    return vscode.workspace.getConfiguration('podlane').get('simpleView')
  }

  /** With Orca open as an editor, files go beside it instead of over it. */
  beside() {
    const group = vscode.window.tabGroups.all.find((g) => g.tabs.some((t) => t.input instanceof vscode.TabInputWebview && /podlane\.editor$/.test(t.input.viewType)))
    return group ? { viewColumn: group.viewColumn === 1 ? 2 : 1 } : {}
  }

  /** What Orca's interface hands over to VS Code. Says whether a file could be shown. */
  async inEditor({ action, path: file, line, column, diff, query, include }) {
    const run = vscode.commands.executeCommand
    const text = (v) => (typeof v === 'string' ? v : '')
    if (action === 'openFolder') return run('vscode.openFolder')
    if (action === 'explorer') return run('workbench.view.explorer')
    if (action === 'scm') return run('workbench.view.scm')
    if (action === 'changes') return this.viewAll()
    if (action === 'quickOpen') return run('workbench.action.quickOpen', text(query))
    if (action === 'search') return run('workbench.action.findInFiles', { query: text(query), filesToInclude: text(include), triggerSearch: Boolean(text(query)) })
    if ((action !== 'file' && action !== 'reveal') || !path.isAbsolute(text(file))) return false
    const uri = vscode.Uri.file(file)
    const found = this.live && this.live.find(file)
    const change = diff && found && found.space.files.find((f) => f.path === found.path)
    if (change) return this.diff(found.space, change, this.beside()).then(() => true)
    const stat = await fs.promises.stat(file).catch(() => null)
    if (!stat) return false
    if (action === 'reveal' || stat.isDirectory()) return run('revealInExplorer', uri).then(() => true)
    const at = Number.isInteger(line) && line > 0 ? new vscode.Position(line - 1, Number.isInteger(column) && column > 0 ? column - 1 : 0) : null
    await run('vscode.open', uri, { preview: true, ...this.beside(), ...(at ? { selection: new vscode.Range(at, at) } : {}) })
    return true
  }

  marking() {
    return vscode.workspace.getConfiguration('podlane').get('markChanges')
  }

  async guard(run) {
    try {
      return await run()
    } catch (error) {
      this.output.appendLine(`${new Date().toLocaleTimeString()} ${error.stack || error.message}`)
      const known = this.s[`e_${error.code}`]
      vscode.window.showErrorMessage(known ? format(known, error.message) : `Podlane: ${error.message}`)
    }
  }

  // ---- Orca's interface ----

  resolveWebviewView(view) {
    this.attach(view, 'side')
  }

  attach(holder, place) {
    const frame = { webview: holder.webview, place }
    this.frames.add(frame)
    holder.webview.options = { enableScripts: true, localResourceRoots: [] }
    holder.onDidDispose(() => {
      this.frames.delete(frame)
      if (frame.release) frame.release()
    })
    holder.webview.onDidReceiveMessage((m) => {
      if (m.type === 'start') {
        this.stopped = false
        this.load(frame)
      } else if (m.type === 'openFolder') this.guard(() => vscode.commands.executeCommand('vscode.openFolder'))
      else if (m.type === 'log') vscode.commands.executeCommand('podlane.showLog')
      else if (m.type === 'shown') {
        frame.state = 'shown'
        this.shown = true
      } else if (m.type === 'trimmed') frame.trimmed = true
      else if (m.type === 'link') this.sendLink(frame)
      else if (m.type === 'connected') {
        frame.connected = true
        if (frame.release) frame.release()
      } else if (m.type === 'again') this.signInFrame(frame, m)
      else if (m.type === 'open') {
        // Given as text: parsing it here would re-encode sign-in addresses.
        if (/^(https?:\/\/|mailto:)/i.test(m.url)) vscode.env.openExternal(m.url)
      } else if (m.type === 'editor') {
        this.guard(async () => {
          const ok = await this.inEditor(m)
          if (m.id) frame.webview.postMessage({ id: m.id, ok })
        })
      } else if (m.type === 'note') this.output.appendLine(`panel: ${m.text}`)
    })
    this.load(frame)
  }

  /** Shows the interface afresh; agents and terminals run on in the background. */
  reload() {
    return Promise.all([...this.frames].map((f) => this.load(f)))
  }

  dark() {
    const kind = vscode.window.activeColorTheme.kind
    return kind === vscode.ColorThemeKind.Dark || kind === vscode.ColorThemeKind.HighContrast
  }

  theme() {
    for (const f of this.frames) f.webview.postMessage({ dark: this.dark() })
  }

  page(frame, body, script, extra = '') {
    const nonce = crypto.randomBytes(16).toString('hex')
    frame.webview.html = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; ${extra}">
<style>html,body{height:100%;margin:0;padding:0;overflow:hidden}iframe{border:0;width:100%;height:100%;display:block}
.box{height:100%;display:flex;flex-direction:column;gap:8px;align-items:center;justify-content:center;text-align:center;padding:0 20px;box-sizing:border-box;color:var(--vscode-foreground);font:var(--vscode-font-size) var(--vscode-font-family)}
.box p{margin:0;color:var(--vscode-descriptionForeground);overflow-wrap:anywhere;max-height:40vh;overflow:auto;white-space:pre-wrap}.row{display:flex;gap:8px;margin-top:6px}
button{font:inherit;border:0;border-radius:4px;padding:5px 12px;cursor:pointer;background:var(--vscode-button-background);color:var(--vscode-button-foreground)}
button.second{background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground)}</style></head><body>${body}<script nonce="${nonce}">const vscode=acquireVsCodeApi();${script}</script></body></html>`
  }

  message(frame, title, detail, buttons, start = 'start') {
    const esc = (t) => String(t).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)
    this.page(frame, `<div class="box"><strong>${esc(title)}</strong><p id="detail">${esc(detail)}</p>${buttons ? `<div class="row"><button id="start">${esc(this.s[start] && start !== 'start' ? this.s[start] : detail ? this.s.retry : this.s.start)}</button><button id="log" class="second">${esc(this.s.log)}</button></div>` : ''}</div>`,
      `for(const id of ['start','log']){const b=document.getElementById(id);if(b)b.onclick=()=>vscode.postMessage({type:id==='start'?${JSON.stringify(start)}:id})}`)
  }

  async load(frame) {
    // The folder open in VS Code is the project; the full view can also do without one.
    if (this.trimmed() && !this.folders().length) return this.message(frame, this.s.needsFolder, this.s.needsFolderHint, true, 'openFolder')
    this.message(frame, this.s.starting, this.s.startingHint, false)
    frame.state = 'starting'
    try {
      const { endpoint } = await this.connect()
      if (!this.frames.has(frame)) return
      frame.state = 'loading'
      const origin = endpoint.replace(/^ws/, 'http')
      // VS Code runs this page again whenever the panel moves, so the page asks for its link every time it runs.
      this.page(frame, '<iframe id="orca" allow="clipboard-read; clipboard-write; microphone; autoplay"></iframe>',
        `const f=document.getElementById('orca'),origin=${JSON.stringify(origin)};
addEventListener('securitypolicyviolation',e=>vscode.postMessage({type:'note',text:'blocked '+e.violatedDirective+' '+e.blockedURI.split('#')[0]}));
addEventListener('message',e=>{const d=e.data||{};
if(e.source===f.contentWindow){if(d.orcaPort==='shown'||d.orcaPort==='trimmed')vscode.postMessage({type:d.orcaPort});else if(d.orcaPort==='connected')vscode.postMessage({type:'connected'});else if(d.orcaPort==='again')vscode.postMessage({type:'again',pair:Boolean(d.pair),tries:Number(d.tries)||0});else if(d.orcaPort==='open')vscode.postMessage({type:'open',url:String(d.url)});else if(d.orcaPort==='editor')vscode.postMessage({...d,type:'editor'});else if(d.orcaPort==='note')vscode.postMessage({type:'note',text:String(d.text)})}
else if(d.link)f.src=d.link;else if('ok' in d)f.contentWindow.postMessage({orcaPort:'opened',id:d.id,ok:d.ok},origin);else if('dark' in d)f.contentWindow.postMessage({orcaPort:'theme',dark:d.dark},origin)});
vscode.postMessage({type:'link'})`,
        `frame-src ${origin}`)
    } catch (error) {
      this.failed(frame, error)
    }
  }

  failed(frame, error) {
    this.output.appendLine(error.stack || error.message)
    if (this.frames.has(frame)) this.message(frame, this.s.failed, error.message, true)
  }

  /** A view without a sign-in waits for its turn, looks again, and only then gets a link that signs in. */
  async signInFrame(frame, { pair, tries }) {
    if (!frame.release) {
      const release = await this.server.turn()
      frame.release = () => {
        frame.release = null
        release()
      }
      if (!this.frames.has(frame)) return frame.release()
    }
    await this.sendLink(frame, { pair, tries, turn: true })
  }

  async sendLink(frame, { pair, tries, turn } = {}) {
    try {
      // The interface opens on whichever project the server names as last used.
      const projects = await this.projects()
      const [project] = projects
      if (project) await this.server.call('ui.set', { lastActiveRepoId: project.repoId, lastActiveWorktreeId: project.worktreeId })
      if (!turn && frame.release) frame.release()
      const link = new URL(pair ? (await this.server.link()).url : this.server.page())
      link.searchParams.set('vscode', this.dark() ? 'dark' : 'light')
      link.searchParams.set('place', frame.place)
      if (this.trimmed()) {
        link.searchParams.set('trim', '1')
        link.searchParams.set('repos', [...new Set(projects.map((p) => p.repoId))].join())
      }
      if (project) {
        link.searchParams.set('repo', project.repoId)
        link.searchParams.set('worktree', project.worktreeId)
      }
      // Not in a link that signs in: a link that differs only after its # would not load the page again.
      if (turn && !pair) link.searchParams.set('turn', '1')
      if (tries) link.searchParams.set('tries', tries)
      frame.webview.postMessage({ link: link.href })
    } catch (error) {
      this.failed(frame, error)
    }
  }

  async connect() {
    const state = await this.server.ensure()
    if (this.live) return state
    const live = (this.live = new Live(this.server, path.join(this.home, 'changes')))
    this.pid = state.pid
    // A file the person just saved is their change, not an agent's.
    live.mine = (file) => Date.now() - (this.saved.get(vscode.Uri.file(file).fsPath) || 0) < 3000
    live.on('log', (t) => this.output.appendLine(t))
    live.on('tracked', (space) => this.watch(space))
    live.on('state', () => this.show())
    live.on('gone', (space) => {
      const w = this.watchers.get(space.path)
      if (w) w.dispose()
      this.watchers.delete(space.path)
      this.show()
    })
    live.on('base', (space, files) => {
      this.before.changed(files.map((f) => this.beforeUri(space, f)))
      this.buttons.changed.fire()
      this.marks.paint()
    })
    live.on('changes', (space, change) => {
      this.show()
      this.marks.paint()
      this.buttons.changed.fire()
      this.titleButtons()
      if (this.following() && change.agents.length) this.follow(space, change).catch((e) => this.output.appendLine(`follow: ${e.message}`))
    })
    await this.firstRun()
    await this.addFolders()
    this.loop()
    return state
  }

  /** Starts with Orca's own right panel and pop-up tips closed: in a side bar they cover the conversation. */
  async firstRun() {
    const mark = path.join(this.home, 'prepared')
    if (fs.existsSync(mark)) return
    try {
      await this.server.call('ui.set', { rightSidebarOpen: false, featureTipsSeenIds: ['bots-teammate', 'voice-dictation', 'orca-cli', 'cmd-j-palette', 'agent-session-search'] })
      fs.writeFileSync(mark, '')
    } catch (error) {
      this.output.appendLine(`first run: ${error.message}`)
    }
  }

  folders() {
    return (vscode.workspace.workspaceFolders || []).filter((f) => f.uri.scheme === 'file').map((f) => f.uri.fsPath)
  }

  /** The folders open here become projects in Orca, as if added from its own "add project". */
  async addFolders() {
    // The first look at a large project takes a while; Orca's interface does not wait for it.
    this.live.setFolders(this.folders()).catch((error) => this.output.appendLine(`track: ${error.message}`))
    for (const dir of this.folders()) {
      try {
        const root = await repoRoot(dir)
        await (root ? this.server.cli('repo', 'add', '--path', root) : this.server.cli('repo', 'add', '--path', dir, '--kind', 'folder'))
      } catch (error) {
        this.output.appendLine(`add ${dir}: ${error.message}`)
      }
    }
  }

  /** Orca's own records of the folders open here, in the same order. */
  async projects() {
    const plain = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p))
    const roots = await Promise.all(this.folders().map(async (dir) => plain((await repoRoot(dir).catch(() => null)) || dir)))
    if (!roots.length) return []
    const { worktrees } = await this.server.call('worktree.ps', { limit: 200 })
    const here = worktrees.filter((w) => (!w.hostId || w.hostId === 'local') && w.repoId)
    return roots.map((root) => here.find((w) => plain(w.path) === root)).filter(Boolean)
  }

  loop() {
    const step = async () => {
      if (this.disposed) return
      try {
        await this.live.poll()
        this.misses = 0
      } catch (error) {
        this.misses = (this.misses || 0) + 1
        // Another window or a crash may have ended the server; bring it and the views back.
        if (this.misses === 3 && !this.stopped && !this.server.state()) for (const f of this.frames) this.load(f)
        if (error.code !== 'offline') this.output.appendLine(`poll: ${error.message}`)
      }
      // Quick looks while agents work, so the file being edited is named in time.
      this.timer = setTimeout(step, this.live && [...this.live.spaces.values()].some((s) => s.working) ? 500 : 1500)
    }
    step()
  }

  // ---- live changes ----

  watch(space) {
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(space.tracker.root), '**/*'))
    const touch = (uri) => {
      if (/[\\/](\.git|node_modules)([\\/]|$)/.test(uri.fsPath.slice(space.tracker.root.length))) return
      clearTimeout(space.timer)
      space.timer = setTimeout(() => this.live.refresh(space), 250)
    }
    watcher.onDidChange(touch)
    watcher.onDidCreate(touch)
    watcher.onDidDelete(touch)
    this.watchers.set(space.path, watcher)
  }

  changed() {
    return this.live ? [...this.live.spaces.values()].filter((s) => s.files.length) : []
  }

  show() {
    this.treeChanged.fire()
    const spaces = this.changed()
    const files = spaces.flatMap((s) => s.files)
    const sum = (k) => files.reduce((n, f) => n + (f[k] || 0), 0)
    const working = this.live && [...this.live.spaces.values()].some((s) => s.working)
    const doing = this.doing()
    const lines = doing.map((d) => format(this.s.editing, d.agent, d.path || d.name))
    const now = doing.length ? format(this.s.editing, doing[0].agent, doing[0].name) + (doing.length > 1 ? ` (+${doing.length - 1})` : '') : `Orca ${files.length}`
    // The status bar reads $(name) as an icon.
    this.status.text = `${working ? '$(sync~spin)' : '$(diff-multiple)'} ${now.replace(/\$\(/g, '$ (')} +${sum('added')} −${sum('removed')}`
    this.status.tooltip = [...lines, format(this.s.statusTip, files.length)].join('\n')
    this.changesView.message = lines.join('\n') || undefined
    const editing = new Map(doing.filter((d) => d.path).map((d) => [vscode.Uri.file(path.join(d.space.top, d.path)).toString(), d]))
    const touched = [...new Set([...editing.keys(), ...(this.editing || new Map()).keys()])].filter((k) => !this.editing || !this.editing.has(k) || !editing.has(k))
    this.editing = editing
    if (touched.length) this.badges.fire(touched.map((k) => vscode.Uri.parse(k)))
    files.length || working ? this.status.show() : this.status.hide()
  }

  /** What agents are editing right now, over all folders. */
  doing() {
    return this.live ? [...this.live.spaces.values()].flatMap((space) => space.doing.map((d) => ({ ...d, space }))) : []
  }

  /** Marks the file being edited in the Explorer and on its tab. */
  badge(uri) {
    const d = this.editing && this.editing.get(uri.toString())
    return d && { badge: '✎', tooltip: format(this.s.editing, d.agent, d.name), color: new vscode.ThemeColor('charts.yellow') }
  }

  children(node) {
    if (node) return node.file ? [] : node.space.files.map((file) => ({ space: node.space, file }))
    const spaces = this.changed()
    return spaces.length === 1 ? this.children({ space: spaces[0] }) : spaces.map((space) => ({ space }))
  }

  treeItem({ space, file }) {
    if (!file) {
      const item = new vscode.TreeItem(space.repo ? `${space.repo} · ${space.name}` : space.name, vscode.TreeItemCollapsibleState.Expanded)
      item.id = space.id
      item.description = `${space.files.length}${space.working ? ` · ${this.s.working}` : ''}`
      item.iconPath = new vscode.ThemeIcon('git-branch')
      item.contextValue = 'space'
      item.tooltip = space.path
      return item
    }
    const item = new vscode.TreeItem(path.posix.basename(file.path))
    item.id = `${space.id}/${file.path}`
    item.resourceUri = vscode.Uri.file(path.join(space.top, file.path))
    const folder = path.posix.dirname(file.path)
    item.description = `${file.added === null ? '' : `+${file.added} −${file.removed} `}${folder === '.' ? '' : folder}`
    const editor = space.doing.find((d) => d.path === file.path)
    if (editor) item.description = `${format(this.s.editingHere, editor.agent)} ${item.description}`
    item.iconPath = editor ? new vscode.ThemeIcon('sync~spin') : new vscode.ThemeIcon({ A: 'diff-added', D: 'diff-removed' }[file.status] || 'diff-modified', new vscode.ThemeColor({ A: 'gitDecoration.addedResourceForeground', D: 'gitDecoration.deletedResourceForeground' }[file.status] || 'gitDecoration.modifiedResourceForeground'))
    item.contextValue = 'file'
    item.command = { command: 'podlane.openDiff', title: '', arguments: [{ space, file }] }
    return item
  }

  /** `before` follows what has been accepted; `none` is always empty. */
  beforeUri(space, file, kind = 'before') {
    return vscode.Uri.from({ scheme: SCHEME, path: `/${space.id}/${kind}/${file}` })
  }

  uris(space, file) {
    const real = vscode.Uri.file(path.join(space.top, file.path))
    return { real, left: this.beforeUri(space, file.path), right: file.status === 'D' ? this.beforeUri(space, file.path, 'none') : real }
  }

  /** The tracked file behind an address, if an agent changed it. */
  place(uri) {
    if (!uri || !this.live) return null
    if (uri.scheme === 'file') return this.live.find(uri.fsPath)
    if (uri.scheme !== SCHEME) return null
    const [, id, , ...rest] = uri.path.split('/')
    const space = [...this.live.spaces.values()].find((s) => s.id === id && s.ready)
    return space ? { space, path: rest.join('/') } : null
  }

  /** The file in front, as a plain editor or as a diff. */
  shownFile() {
    const tab = vscode.window.tabGroups.activeTabGroup && vscode.window.tabGroups.activeTabGroup.activeTab
    return tab && tab.input && (tab.input.modified || tab.input.uri)
  }

  /** Whether a file is open as a diff somewhere; its buttons are always wanted there. */
  inDiff(uri) {
    return vscode.window.tabGroups.all.some((g) => g.tabs.some((t) => t.input instanceof vscode.TabInputTextDiff && t.input.modified.toString() === uri.toString()))
  }

  /** The accept and undo buttons in the title bar appear only over a changed file. */
  titleButtons() {
    const found = this.place(this.shownFile())
    vscode.commands.executeCommand('setContext', 'podlane.reviewing', Boolean(found && found.space.files.some((f) => f.path === found.path)))
  }

  async diff(space, file, options = {}) {
    const { left, right } = this.uris(space, file)
    await vscode.commands.executeCommand('vscode.diff', left, right, `${path.posix.basename(file.path)} (${this.s.before} ↔ ${this.s.now})`, { preview: true, ...options })
  }

  /** Shows an agent's newest change without taking the keyboard. */
  async follow(space, { previous, current, agents }) {
    const file = agents.map((f) => space.files.find((x) => x.path === f.path)).reverse().find((f) => f && f.added !== null)
    if (!file) return
    const place = { preserveFocus: true, preview: true, ...this.beside() }
    const { real } = this.uris(space, file)
    let editor
    if (vscode.workspace.getConfiguration('podlane').get('followView') === 'file' && file.status !== 'D') {
      editor = await vscode.window.showTextDocument(real, place)
    } else {
      await this.diff(space, file, place)
      if (file.status === 'D') return
      editor = vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === real.toString())
    }
    const last = editor && editor.document.lineCount - 1
    const ranges = (await space.tracker.hunks(previous, current, file.path)).map(({ start, count }) => {
      const line = Math.max(0, start - 1)
      return new vscode.Range(Math.min(last, line), 0, Math.min(last, line + Math.max(1, count) - 1), 0)
    })
    if (!editor || !ranges.length) return
    editor.revealRange(ranges[0], vscode.TextEditorRevealType.InCenterIfOutsideViewport)
    editor.setDecorations(this.flash, ranges)
    clearTimeout(this.flashTimer)
    this.flashTimer = setTimeout(() => editor.setDecorations(this.flash, []), 1800)
  }

  async viewAll(only) {
    const spaces = only ? [only] : this.changed()
    if (!spaces.length) return vscode.window.showInformationMessage(this.s.none)
    const list = spaces.flatMap((space) => space.files.map((f) => {
      const { real, left, right } = this.uris(space, f)
      return [real, f.status === 'A' ? undefined : left, f.status === 'D' ? undefined : right]
    }))
    await vscode.commands.executeCommand('vscode.changes', this.s.all, list)
  }

  dispose() {
    this.disposed = true
    clearTimeout(this.timer)
    for (const w of this.watchers.values()) w.dispose()
    this.server.leave()
  }
}

exports.activate = (context) => new App(context)
exports.deactivate = () => {}
