'use strict'
// Runs inside a real VS Code (see run.js): the panel must really show Orca's interface.
const assert = require('assert')
const fs = require('fs')
const path = require('path')
const vscode = require('vscode')
exports.run = async () => {
  const extension = vscode.extensions.getExtension('nimenta727.podlane')
  assert.ok(extension, 'the extension is installed')
  const app = await extension.activate()
  const commands = await vscode.commands.getCommands(true)
  for (const c of extension.packageJSON.contributes.commands) assert.ok(commands.includes(c.command), c.command)
  await vscode.commands.executeCommand('podlane.open')
  const end = Date.now() + 120000
  while (!app.shown) {
    if (Date.now() >= end) {
      const read = (f) => { try { return fs.readFileSync(path.join(app.home, f), 'utf8').replace(/(pairing=|code=)[^"\s]+/g, '$1…').slice(-6000) } catch (e) { return e.code } }
      console.log('DIAG frames', JSON.stringify([...app.frames].map((f) => [f.place, f.state, f.webview.html.length])))
      console.log('DIAG log', app.lines.join('\nDIAG '))
      for (const f of ['host.json', 'last-error.txt', 'server.log']) console.log(`DIAG ${f}`, read(f).split('\n').join('\nDIAG '))
      if (process.platform === 'win32') {
        const shot = "Add-Type -A System.Windows.Forms,System.Drawing;$b=[Windows.Forms.SystemInformation]::VirtualScreen;$i=New-Object Drawing.Bitmap $b.Width,$b.Height;[Drawing.Graphics]::FromImage($i).CopyFromScreen($b.X,$b.Y,0,0,$i.Size);$i.Save('" + process.env.SMOKE_SHOT + "')"
        require('child_process').spawnSync('powershell', ['-NoProfile', '-Command', shot])
      }
    }
    assert.ok(Date.now() < end, 'Orca\'s interface appears in the panel')
    await new Promise((r) => setTimeout(r, 200))
  }

  const wait = async (check, what) => {
    for (const stop = Date.now() + 30000; ; await new Promise((r) => setTimeout(r, 200))) {
      const value = await check()
      if (value) return value
      assert.ok(Date.now() < stop, what)
    }
  }
  // The panel is signed in and has the open folder as its project.
  await wait(() => [...app.frames].some((f) => f.connected), 'Orca has loaded the project')
  // The simple view has reached Orca's own state, and a file it hands over opens at its line.
  await wait(() => [...app.frames].some((f) => f.trimmed), 'the simple view is in place')
  const source = path.join(vscode.workspace.workspaceFolders[0].uri.fsPath, 'main.c')
  assert.equal(await app.inEditor({ action: 'file', path: source, line: 4, column: 5 }), true)
  const opened = await wait(() => vscode.window.activeTextEditor, 'the file is open')
  assert.deepEqual([path.basename(opened.document.uri.fsPath), opened.selection.active.line, opened.selection.active.character], ['main.c', 3, 4])
  await vscode.commands.executeCommand('workbench.action.closeAllEditors')

  // An agent's edit, made here by hand while the folder counts as worked in, is marked in the file itself.
  const file = path.join(vscode.workspace.workspaceFolders[0].uri.fsPath, 'main.c')
  const space = await wait(() => app.live && [...app.live.spaces.values()].find((s) => s.ready), 'the folder is tracked')
  await space.busy
  // Orca itself knows of no agent here, so its answer is replaced.
  const { call } = app.server
  app.server.call = async (method, ...rest) => {
    const answer = await call.call(app.server, method, ...rest)
    if (method === 'worktree.ps') for (const w of answer.worktrees) w.agents = [{ paneKey: 'p', state: 'working', agentType: 'claude', updatedAt: Date.now(), toolName: 'Edit', toolInput: file }]
    return answer
  }
  const row = await wait(() => space.doing[0], 'the file being edited is named')
  assert.deepEqual([row.agent, row.path], ['Claude', 'main.c'])
  assert.match(app.status.text, /Claude .*main\.c/)
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('    int sum = 0;\n    int i;\n', '    int sum = 0;\n').replace('i <= n', 'i < n').replace('for (i', 'for (int i').replace('    int unused;\n', '').replace('    return 0;', '    printf("done\\n");\n    return 0;'))
  const editor = await wait(() => vscode.window.visibleTextEditors.find((e) => e.document.uri.fsPath === vscode.Uri.file(file).fsPath), 'the file opens by itself')
  // It opens as the usual red and green diff, with buttons above each change.
  const input = await wait(() => vscode.window.tabGroups.activeTabGroup.activeTab.input instanceof vscode.TabInputTextDiff && vscode.window.tabGroups.activeTabGroup.activeTab.input, 'a diff')
  assert.equal(input.modified.fsPath, editor.document.uri.fsPath)
  assert.equal(vscode.workspace.getConfiguration('diffEditor').get('codeLens'), true)
  const uri = input.modified
  const buttons = async () => (await vscode.commands.executeCommand('vscode.executeCodeLensProvider', uri)).filter((l) => l.command && l.command.command.startsWith('podlane.')).map((l) => ({ line: l.range.start.line, name: l.command.command.slice(12), press: () => vscode.commands.executeCommand(l.command.command, ...l.command.arguments) }))
  const shown = async () => (await buttons()).map((b) => `${b.line} ${b.name}`)
  await wait(async () => (await shown()).length === 8, 'buttons')
  assert.deepEqual(await shown(), ['4 acceptChange', '4 undoChange', '4 acceptFile', '4 undoFile', '11 acceptChange', '11 undoChange', '12 acceptChange', '12 undoChange'])
  await new Promise((r) => setTimeout(r, 1000))
  if (process.platform === 'linux') require('child_process').spawnSync('import', ['-window', 'root', process.env.SMOKE_SHOT])

  // Accepting moves the "before" side on; undoing changes the file.
  const before = () => vscode.workspace.textDocuments.find((d) => d.uri.toString() === input.original.toString()).getText()
  assert.match(before(), /int unused/)
  await (await buttons()).find((b) => b.line === 11 && b.name === 'acceptChange').press()
  await wait(() => !/int unused/.test(before()), 'the diff no longer shows the accepted change')
  assert.deepEqual((await shown()).map((l) => l.split(' ')[0]), ['4', '4', '4', '4', '12', '12'])
  app.server.call = call
  await wait(() => !space.working, 'the agent is done')
  await (await buttons()).find((b) => b.line === 12 && b.name === 'undoChange').press()
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /done/)
  assert.match(fs.readFileSync(file, 'utf8'), /for \(int i = 1; i < n/)
  await vscode.commands.executeCommand('podlane.acceptFile', uri)
  await wait(async () => !space.files.length && !(await shown()).length, 'nothing left to settle')

  // In the ordinary editor the same change would be marked in the code.
  app.live.marks[space.path] = { 'main.c': (await require('child_process').execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: path.dirname(file), encoding: 'utf8' })).trim() }
  const plain = await vscode.window.showTextDocument(uri)
  const marks = await wait(async () => { const m = await app.marks.one(plain); return m && m.added.length && m }, 'marks')
  assert.deepEqual(marks.added.map((r) => r.start.line), [4])
  assert.deepEqual(marks.removed.map((r) => r.range.start.line), [4, 10])
}
