'use strict'
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const { fakeVscode, activate } = require('./fake-vscode')
const { stringsFor } = require('../lib/strings')

test('the manifest, both languages and the code agree', () => {
  const pkg = require('../package.json')
  const vs = fakeVscode(null)
  activate(vs, path.join(__dirname, '..'))()
  assert.deepEqual([...vs.registered.keys()].sort(), pkg.contributes.commands.map((c) => c.command).sort())
  const [en, zh] = [require('../package.nls.json'), require('../package.nls.zh-cn.json')].map((o) => Object.keys(o).sort())
  assert.deepEqual(en, zh)
  assert.deepEqual([...new Set([...JSON.stringify(pkg).matchAll(/%([\w.]+)%/g)].map((m) => m[1]))].sort(), en)
  assert.deepEqual(Object.keys(stringsFor('zh-cn')).sort(), Object.keys(stringsFor('en')).sort())
})

test('without a folder, the panel offers to open one', async () => {
  const vs = fakeVscode(null)
  const stop = activate(vs, path.join(__dirname, '..'))
  const { webview, send } = vs.openPanel()
  assert.match(webview.html, /先打开一个文件夹/)
  send({ type: 'openFolder' })
  assert.ok(vs.calls.some((c) => c[0] === 'vscode.openFolder'))
  stop()
})

test("Orca's license comes with the package", () => {
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'licenses', 'ORCA-LICENSE'), 'utf8'), /Lovecast Inc/)
})
