'use strict'
// Marks what agents changed inside the ordinary editor: new lines in green, replaced or deleted code in red beside them.
const vscode = require('vscode')
const { format } = require('./strings')

const PREVIEW = 80
const HOVER_LINES = 60

const clip = (text) => (text.length > PREVIEW ? `${text.slice(0, PREVIEW - 1)}…` : text)
/** Accept and undo buttons above each change, in the file and in the diff view. */
class Buttons {
  constructor({ find, hunks, on, s }) {
    Object.assign(this, { find, hunks, on, s })
    this.changed = new vscode.EventEmitter()
    this.onDidChangeCodeLenses = this.changed.event
  }

  async provideCodeLenses(document) {
    const found = this.on(document.uri) && this.find(document.uri.fsPath)
    if (!found) return []
    const hunks = await this.hunks(found.space, found.path)
    const file = document.uri.fsPath
    return hunks.flatMap(({ start, count, id }, i) => {
      const line = Math.min(document.lineCount - 1, Math.max(0, count ? start - 1 : start))
      const lens = (title, command, ...args) => new vscode.CodeLens(new vscode.Range(line, 0, line, 0), { title, command: `podlane.${command}`, arguments: args })
      const one = [lens(`$(check) ${this.s.accept}`, 'acceptChange', file, id), lens(`$(discard) ${this.s.undo}`, 'undoChange', file, id)]
      // With a single change the first pair already covers the file.
      return i || hunks.length < 2 ? one : [...one, lens(`$(check-all) ${format(this.s.acceptAll, hunks.length)}`, 'acceptFile', file), lens(format(this.s.undoAll, hunks.length), 'undoFile', file)]
    })
  }
}

/** A fence longer than any run of backticks inside, so code can never end it early. */
const fence = (code) => '`'.repeat(Math.max(3, ...[...code.matchAll(/`+/g)].map((m) => m[0].length + 1)))

class Marks {
  /** `find(fsPath)` gives the tracked folder and the file's path in it; `on()` says whether marks are wanted. */
  constructor({ find, hunks, on, s, log }) {
    Object.assign(this, { find, hunks, on, s, log })
    this.latest = new WeakMap()
    const color = (id) => new vscode.ThemeColor(id)
    this.added = vscode.window.createTextEditorDecorationType({
      isWholeLine: true, backgroundColor: color('diffEditor.insertedLineBackground'),
      borderWidth: '0 0 0 3px', borderStyle: 'solid', borderColor: color('editorGutter.addedBackground'),
      overviewRulerColor: color('editorOverviewRuler.addedForeground'), overviewRulerLane: vscode.OverviewRulerLane.Left
    })
    this.removed = vscode.window.createTextEditorDecorationType({
      overviewRulerColor: color('editorOverviewRuler.deletedForeground'), overviewRulerLane: vscode.OverviewRulerLane.Left,
      after: { margin: '0 0 0 2em', fontStyle: 'italic', color: color('gitDecoration.deletedResourceForeground') }
    })
    const soon = () => {
      clearTimeout(this.timer)
      this.timer = setTimeout(() => this.paint(), 50)
    }
    this.parts = [
      this.added, this.removed,
      vscode.window.onDidChangeVisibleTextEditors(soon),
      // A file rewritten on disk reaches the editor a moment later; lines are placed again then.
      vscode.workspace.onDidChangeTextDocument((e) => vscode.window.visibleTextEditors.some((x) => x.document === e.document) && soon())
    ]
  }

  paint() {
    return Promise.all(vscode.window.visibleTextEditors.map((e) => this.one(e).catch((error) => this.log(`marks: ${error.message}`))))
  }

  /** Diff views have colours of their own. */
  plain(editor) {
    const uri = editor.document.uri.toString()
    return vscode.window.tabGroups.all.some((g) => g.viewColumn === editor.viewColumn && g.activeTab && g.activeTab.input instanceof vscode.TabInputText && g.activeTab.input.uri.toString() === uri)
  }

  async one(editor) {
    const { document } = editor
    // While the person is typing, VS Code moves the marks along with the text.
    if (document.uri.scheme !== 'file' || document.isDirty) return
    const turn = {}
    this.latest.set(editor, turn)
    const found = this.on() && this.plain(editor) && this.find(document.uri.fsPath)
    const hunks = found ? await this.hunks(found.space, found.path) : []
    if (this.latest.get(editor) !== turn || document.isDirty) return
    const last = document.lineCount - 1
    const added = []
    const removed = []
    for (const { start, count, before } of hunks) {
      const line = Math.min(last, Math.max(0, start - 1))
      if (count) added.push(new vscode.Range(line, 0, Math.min(last, line + count - 1), 0))
      if (before.length) removed.push(this.note(document, line, before, count > 0))
    }
    editor.setDecorations(this.added, added)
    editor.setDecorations(this.removed, removed)
    return { added, removed }
  }

  note(document, line, before, replaced) {
    const first = clip((before.find((l) => l.trim()) || '').trim())
    const text = format(replaced ? (before.length > 1 ? this.s.wasMany : this.s.was) : this.s.deleted, before.length, first)
    const code = before.slice(0, HOVER_LINES).join('\n') + (before.length > HOVER_LINES ? '\n…' : '')
    const hover = new vscode.MarkdownString(`${replaced ? this.s.beforeEdit : format(this.s.deletedTitle, before.length)} · [${this.s.fullDiff}](command:podlane.openDiff?${encodeURIComponent(JSON.stringify([document.uri.fsPath]))})\n\n${fence(code)}${document.languageId}\n${code}\n${fence(code)}`)
    hover.isTrusted = { enabledCommands: ['podlane.openDiff'] }
    return { range: document.lineAt(line).range, hoverMessage: hover, renderOptions: { after: { contentText: text } } }
  }

  dispose() {
    clearTimeout(this.timer)
    for (const p of this.parts) p.dispose()
  }
}

module.exports = { Marks, Buttons }
