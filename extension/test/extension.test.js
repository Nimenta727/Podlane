'use strict'
// The real extension and the real Orca, built by scripts/build.mjs, with Codex on a local fake model where installed.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync, spawnSync } = require('child_process')
const { fakeVscode, activate } = require('./fake-vscode')
const { startModels } = require('./fake-models')
const { Server } = require('../lib/server')

const root = path.join(__dirname, '..')
const runtime = path.join(root, 'runtime')
const hasCodex = spawnSync('codex', ['--version'], { shell: process.platform === 'win32' }).status === 0
const wait = async (check, what, ms = 60000) => {
  const end = Date.now() + ms
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > end) throw new Error(`timed out: ${what}`)
    await new Promise((r) => setTimeout(r, 100))
  }
}

/** Processes of the bundled Orca, or of the agents it started. */
function leftOver() {
  const list = process.platform === 'win32'
    ? execFileSync('powershell', ['-NoProfile', '-Command', 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.ExecutablePath) $($_.CommandLine)" }'], { encoding: 'utf8', maxBuffer: 1 << 25 })
    : execFileSync('ps', ['-axo', 'pid,ppid,command'], { encoding: 'utf8' })
  return list.split(/\r?\n/).filter((l) => (l.includes(runtime) || /codex.*app-server|codex\.exe/.test(l)) && !/powershell|ps -axo/.test(l)).map((l) => l.trim().slice(0, 400))
}

test('Orca opens in the panel, its edits show live, undo works, and it ends with the window', { skip: !fs.existsSync(runtime), timeout: 240000 }, async (t) => {
  // Another extension may have its own Codex running already.
  const idOf = (line) => line.split(' ')[0]
  const earlier = new Set(leftOver().map(idOf))
  const ours = () => leftOver().filter((line) => !earlier.has(idOf(line)))
  const top = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), '.podlane-test-')))
  const dir = path.join(top, '我的 项目')
  fs.mkdirSync(dir)
  const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir })
  g('init', '-qb', 'main')
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n')
  g('add', '.')
  g('commit', '-qm', 'x')
  const models = await startModels()
  const codexHome = path.join(top, '.codex')
  fs.mkdirSync(codexHome)
  fs.writeFileSync(path.join(codexHome, 'config.toml'), `model="gpt-5"\nmodel_provider="fake"\n[model_providers.fake]\nname="fake"\nbase_url="${models.url}/v1"\nwire_api="responses"\nexperimental_bearer_token="x"\n`)
  const home = path.join(top, 'orca')
  Object.assign(process.env, { HOME: top, USERPROFILE: top, CODEX_HOME: codexHome, PODLANE_HOME: home, PODLANE_RUNTIME: runtime })
  const server = new Server({ runtime, home })
  let stop = () => {}
  t.after(async () => {
    stop()
    server.stop()
    models.close()
    await wait(() => !server.state(), 'stop', 30000).catch(() => {})
    try {
      fs.rmSync(top, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 })
    } catch (error) {
      // Windows keeps a folder that Codex's own background download still holds.
      if (error.code !== 'EBUSY') throw error
    }
  })

  const vs = fakeVscode(dir)
  stop = activate(vs, root)
  const { webview, sent, send } = vs.openPanel()
  await wait(() => /<iframe/.test(webview.html) || (/id="start"/.test(webview.html) && assert.fail(webview.html.replace(/[\s\S]*<body>/, ''))), 'panel', 120000)
  const nextLink = async (ask = { type: 'link' }) => {
    const before = sent.length
    send(ask)
    return (await wait(() => sent.slice(before).find((m) => m.link), 'link')).link
  }
  const link = await nextLink()
  const address = link.split('#')[0]
  assert.equal(await nextLink(), link, 'a moved panel uses the sign-in that is there')
  assert.ok(!link.includes('#'))
  assert.match(await nextLink({ type: 'again', pair: false }), /&turn=1$/)
  const signIn = await nextLink({ type: 'again', pair: true })
  assert.match(signIn, /#pairing=./)
  assert.ok(!signIn.includes('turn='), 'more than the part after # differs, so the page loads again')
  send({ type: 'connected' })
  assert.ok(!fs.existsSync(path.join(home, 'link.lock')), 'the next window may sign in')
  send({ type: 'open', url: 'https://claude.ai/x?a=b%3Dc' })
  send({ type: 'open', url: 'file:///etc/passwd' })
  assert.deepEqual(vs.calls.filter((c) => c[0] === 'external'), [['external', 'https://claude.ai/x?a=b%3Dc']])
  assert.match(address, /^http:\/\/127\.0\.0\.1:\d+\/web-index\.html\?vscode=dark&place=side&trim=1&repos=([^&]+)&repo=\1&worktree=.+$/)
  const page = await (await fetch(address)).text()
  const [, script] = /<head>\s*<script src="(\.\/assets\/podlane-port-[0-9a-f]{12}\.js)">/.exec(page)
  assert.equal((await fetch(new URL(script, address))).status, 200)
  const rows = (await server.call('worktree.ps', { limit: 10 })).worktrees
  assert.equal(rows.length, 1, 'the open folder is a project in Orca')

  // A folder without Git is a project too, and the panel is then about that one only.
  const plain = path.join(top, 'plain')
  fs.mkdirSync(plain)
  const opened = vs.workspace.workspaceFolders
  vs.workspace.workspaceFolders = [{ uri: vs.Uri.file(plain) }]
  await vs.registered.get('podlane.reload')()
  const other = new URL((await nextLink()).split('#')[0]).searchParams
  assert.notEqual(other.get('repos'), rows[0].repoId)
  assert.equal(other.get('repos'), other.get('repo'))
  assert.equal((await server.call('worktree.ps', { limit: 10 })).worktrees.find((w) => w.repoId === other.get('repo')).path.toLowerCase(), plain.toLowerCase())
  vs.workspace.workspaceFolders = opened
  await vs.registered.get('podlane.reload')()

  // Files clicked in Orca open in VS Code, at their line; Orca hears when one cannot.
  const hand = async (what) => {
    const from = [vs.calls.length, sent.length]
    send({ type: 'editor', id: 7, ...what })
    const reply = await wait(() => sent.slice(from[1]).find((m) => m.id === 7), 'answer')
    return [reply.ok, vs.calls.slice(from[0]).filter((c) => c[0] !== 'log').map((c) => c[0])]
  }
  assert.deepEqual(await hand({ action: 'file', path: path.join(dir, 'a.txt'), line: 1, column: 1 }), [true, ['vscode.open']])
  assert.deepEqual(vs.calls.filter((c) => c[0] === 'vscode.open').pop()[2].selection.start, { line: 0, character: 0 })
  assert.deepEqual(await hand({ action: 'file', path: path.join(dir, 'gone.txt') }), [false, []])
  assert.deepEqual(await hand({ action: 'file', path: 'a.txt' }), [false, []])
  assert.deepEqual(await hand({ action: 'workbench.action.quit' }), [false, []])

  if (hasCodex) {
    await wait(() => fs.existsSync(path.join(home, 'changes')) && fs.readdirSync(path.join(home, 'changes')).some((id) => fs.existsSync(path.join(home, 'changes', id, 'review.json'))), 'first look at the folder')
    await server.cli('agent', 'launch', '--agent=codex', '--surface=chat', `--worktree=id:${rows[0].worktreeId}`, '--prompt=MAKEFILE')
    const shown = await wait(() => vs.calls.find((c) => c[0] === 'vscode.diff'), 'live follow').catch(async (error) => {
      const agents = await server.cli('agent', 'list')
      const said = agents.agents[0] ? await server.cli('agent', 'read', agents.agents[0].orcaSessionId) : agents
      throw new Error(`${error.message}\n${JSON.stringify(said)}\n${vs.calls.filter((c) => c[0] === 'log').join('\n')}`)
    })
    assert.ok(shown[2].fsPath.endsWith('hello.py'))
    assert.equal(shown[4].preserveFocus, true)
    assert.match(vs.status.text, /Codex 正在改 hello\.py/)
    assert.equal(vs.badges.provideFileDecoration(shown[2]).badge, '✎')
    await wait(async () => (await server.cli('agent', 'list')).agents.every((a) => a.state === 'done'), 'end of turn')
    await new Promise((r) => setTimeout(r, 2500))
    assert.deepEqual(vs.tree.getChildren().map((n) => n.file.path), ['hello.py'])
    const lenses = await vs.lenses.provideCodeLenses({ uri: shown[2], lineCount: 3 })
    assert.deepEqual(lenses.map((l) => l.command.title), ['$(check) 接受', '$(discard) 撤销'])
    // A file that gets unsaved edits while the question is open is left alone, and one made meanwhile is not undone.
    const ask = vs.window.showWarningMessage
    vs.window.showWarningMessage = (...a) => {
      vs.workspace.textDocuments = [{ isDirty: true, uri: shown[2] }]
      return ask(...a)
    }
    await vs.registered.get('podlane.undo')()
    assert.match(vs.calls.pop()[1], /hello\.py 有未保存的修改/)
    assert.ok(fs.existsSync(path.join(dir, 'hello.py')))
    vs.workspace.textDocuments = []
    vs.window.showWarningMessage = (...a) => {
      fs.writeFileSync(path.join(dir, 'late.txt'), 'late')
      return ask(...a)
    }
    await vs.registered.get('podlane.undo')()
    vs.window.showWarningMessage = ask
    assert.ok(!fs.existsSync(path.join(dir, 'hello.py')))
    assert.ok(fs.existsSync(path.join(dir, 'late.txt')))
    assert.ok(vs.calls.some((c) => c[0] === 'confirm'))
    fs.rmSync(path.join(dir, 'late.txt'))
    await vs.registered.get('podlane.undo')()
    assert.ok(vs.calls.some((c) => c[0] === 'info' && /没有可撤销/.test(c[1])))
  }
  assert.deepEqual(vs.calls.filter((c) => c[0] === 'error'), [])

  const { pid, terminals } = server.state()
  const gone = (p) => { try { process.kill(p, 0); return false } catch { return true } }
  stop()
  stop = () => {}
  await wait(() => gone(pid) && gone(terminals), 'Orca ends after the window', 40000)
  await new Promise((r) => setTimeout(r, 1500))
  assert.deepEqual(ours(), [], 'nothing keeps running')
})
