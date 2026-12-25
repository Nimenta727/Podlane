'use strict'
// The part of the VS Code API the extension uses, recording what it asks for.
const fs = require('fs')
const path = require('path')
class Emitter {
  constructor() { this.listeners = new Set(); this.event = (f) => (this.listeners.add(f), { dispose: () => this.listeners.delete(f) }) }
  fire(v) { for (const f of this.listeners) f(v) }
}
class Uri {
  constructor(scheme, p) { this.scheme = scheme; this.path = p; this.fsPath = scheme === 'file' ? path.resolve(p) : p }
  static file(p) { return new Uri('file', p) }
  static from({ scheme, path: p }) { return new Uri(scheme, p) }
  static joinPath(u, ...parts) { return new Uri(u.scheme, path.join(u.path, ...parts)) }
  static parse(t) { return new Uri(t.slice(0, t.indexOf(':')), t.slice(t.indexOf(':') + 1)) }
  toString() { return `${this.scheme}:${this.path}` }
}
class Position { constructor(a, b) { this.line = a; this.character = b } }
class Range { constructor(a, b, c, d) { if (typeof a === "object") [a, b, c, d] = [a.line, a.character, b.line, b.character]; this.start = { line: a, character: b }; this.end = { line: c, character: d } } }
const none = () => ({ dispose() {} })

function fakeVscode(folder) {
  const calls = []
  const editors = new Emitter()
  const registered = new Map()
  const providers = new Map()
  const config = { followChanges: true, markChanges: true, simpleView: true, followView: 'diff' }
  const vs = {
    calls, registered, providers, version: '1.107.0', Uri, Range, Position, EventEmitter: Emitter,
    Disposable: class { constructor(f) { this.dispose = f } }, ThemeColor: class { constructor(id) { this.id = id } }, ThemeIcon: class { constructor(id) { this.id = id } }, TreeItem: class { constructor(label) { this.label = label } },
    RelativePattern: class {}, TabInputWebview: class {}, TabInputTextDiff: class { constructor(original, modified) { Object.assign(this, { original, modified }) } }, CodeLens: class { constructor(range, command) { Object.assign(this, { range, command }) } }, FileChangeType: { Changed: 1 }, languages: { registerCodeLensProvider: (_s, p) => ((vs.lenses = p), none()) }, TabInputText: class { constructor(uri) { this.uri = uri } }, MarkdownString: class { constructor(value) { this.value = value } }, OverviewRulerLane: { Left: 1 },
    FileType: { File: 1 }, FileSystemError: { NoPermissions: () => new Error('no') }, ConfigurationTarget: { Global: 1 }, TextEditorRevealType: {}, StatusBarAlignment: { Right: 2 }, TreeItemCollapsibleState: { Expanded: 2 }, ColorThemeKind: { Light: 1, Dark: 2, HighContrast: 3, HighContrastLight: 4 }, ViewColumn: { Active: -1 },
    env: { language: 'zh-cn', openExternal: async (u) => calls.push(['external', u]) },
    extensions: { getExtension: () => undefined },
    commands: {
      registerCommand: (n, f) => (registered.set(n, f), none()),
      executeCommand: async (...a) => {
        calls.push(a)
        if (a[0] === 'vscode.diff') vs.window.tabGroups.all = [{ viewColumn: 1, tabs: [{ input: new vs.TabInputTextDiff(a[1], a[2]) }] }]
        if (a[0] === 'vscode.diff') vs.window.visibleTextEditors = [{ document: { uri: a[2] }, revealRange: (r) => calls.push(['reveal', r.start.line]), setDecorations: (_d, r) => calls.push(['decorate', r.length]) }]
      }
    },
    workspace: {
      workspaceFolders: folder ? [{ uri: Uri.file(folder) }] : undefined,
      getConfiguration: () => ({ get: (k) => config[k], update: async (k, v) => (config[k] = v) }),
      registerFileSystemProvider: (_s, p) => ((vs.files = p), none()),
      createFileSystemWatcher: () => ({ onDidChange: none, onDidCreate: none, onDidDelete: none, dispose() {} }),
      onDidChangeWorkspaceFolders: none, onDidChangeConfiguration: none, textDocuments: [], onDidSaveTextDocument: none, onDidChangeTextDocument: none
    },
    window: {
      visibleTextEditors: [], activeColorTheme: { kind: 2 }, tabGroups: { all: [], onDidChangeTabs: none, onDidChangeTabGroups: none },
      createOutputChannel: () => ({ appendLine: (t) => calls.push(['log', t]), show() {}, dispose() {} }),
      createTextEditorDecorationType: (o) => ({ name: o.after ? 'removed' : o.borderColor ? 'added' : 'flash', dispose() {} }), createStatusBarItem: () => (vs.status = { show() { this.visible = true }, hide() { this.visible = false }, dispose() {} }),
      registerWebviewViewProvider: (id, p) => (providers.set(id, p), none()), createTreeView: (_i, o) => ((vs.tree = o.treeDataProvider), (vs.treeView = { dispose() {} })), registerFileDecorationProvider: (p) => ((vs.badges = p), none()), onDidChangeVisibleTextEditors: editors.event, onDidChangeActiveColorTheme: none,
      setStatusBarMessage() {}, showErrorMessage: async (t) => calls.push(['error', t]), showInformationMessage: async (t) => calls.push(['info', t]), showWarningMessage: async (t, _o, yes) => (calls.push(['confirm', t]), yes)
    }
  }
  /** Opens a file as an ordinary editor that remembers its marks. */
  vs.window.showTextDocument = async (uri, options) => {
    calls.push(['show', uri, options])
    const lines = () => fs.readFileSync(uri.fsPath, 'utf8').split('\n')
    const editor = {
      viewColumn: 1, marks: [], revealRange: (r) => calls.push(['reveal', r.start.line]), setDecorations: (type, list) => editor.marks.push([type.name, list]),
      document: { uri, isDirty: false, languageId: 'text', get lineCount() { return lines().length }, lineAt: (n) => ({ range: new Range(n, 0, n, lines()[n].length) }) }
    }
    vs.window.visibleTextEditors = [editor]
    vs.window.tabGroups.all = [{ viewColumn: 1, tabs: [], activeTab: { input: new vs.TabInputText(uri) } }]
    editors.fire(vs.window.visibleTextEditors)
    return editor
  }
  /** Opens the panel; returns what its page would hold and a way to answer as the page. */
  vs.openPanel = () => {
    const received = new Emitter()
    const sent = []
    const webview = { options: {}, html: '', postMessage: (m) => sent.push(m), onDidReceiveMessage: received.event }
    providers.get('podlane.main').resolveWebviewView({ webview, onDidDispose: none })
    return { webview, sent, send: (m) => received.fire(m) }
  }
  return vs
}

/** Loads the extension with the stand-in in place of VS Code. */
function activate(vs, extensionPath) {
  const Module = require('module')
  const original = Module._load
  Module._load = function (name, ...rest) { return name === 'vscode' ? vs : original.call(this, name, ...rest) }
  try {
    delete require.cache[require.resolve('../extension.js')]
    const subscriptions = []
    require('../extension.js').activate({ subscriptions, extensionPath, extensionUri: Uri.file(extensionPath) })
    return () => subscriptions.forEach((s) => s && s.dispose && s.dispose())
  } finally {
    Module._load = original
  }
}
module.exports = { fakeVscode, activate }
