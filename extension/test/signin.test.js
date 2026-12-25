'use strict'
// The sign-in terminal has to find programs that are installed outside the system's PATH.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const { fakeVscode, activate } = require('./fake-vscode')

const windows = process.platform === 'win32'

/** Installs a stand-in program that prints its own name. */
function install(dir, name) {
  fs.mkdirSync(dir, { recursive: true })
  if (windows) fs.writeFileSync(path.join(dir, `${name}.cmd`), `@echo ${name} %1\r\n`)
  else fs.writeFileSync(path.join(dir, name), `#!/bin/sh\necho ${name} $1\n`, { mode: 0o755 })
}

test('the sign-in terminal finds Antigravity and Kimi', async (t) => {
  const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orca-signin-')))
  const before = {}
  // Only the system's own programs, so an Antigravity or Kimi installed here is never really started.
  const system = windows ? path.join(process.env.SystemRoot, 'System32') : '/usr/bin:/bin'
  for (const [key, value] of Object.entries({ HOME: top, USERPROFILE: top, LOCALAPPDATA: path.join(top, 'local'), PODLANE_HOME: path.join(top, 'orca'), PATH: system })) {
    before[key] = process.env[key]
    process.env[key] = value
  }
  let stop = () => {}
  t.after(() => {
    stop()
    for (const [key, value] of Object.entries(before)) value === undefined ? delete process.env[key] : (process.env[key] = value)
    fs.rmSync(top, { recursive: true, force: true })
  })

  const vs = fakeVscode()
  let made, line, choice
  vs.window.showQuickPick = async (items) => items.find((i) => i.label.startsWith(choice))
  vs.window.createTerminal = (options) => ((made = options), { show() {}, sendText: (text) => (line = text) })
  stop = activate(vs, path.join(__dirname, '..'))
  const signIn = async (label) => {
    choice = label
    await vs.registered.get('podlane.signIn')()
    const [key, value] = Object.entries(made.env)[0]
    return { value, run: () => {
      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toLowerCase() !== 'path'))
      return spawnSync(line, { shell: true, encoding: 'utf8', env: { ...env, [key]: value } }).stdout.trim()
    } }
  }

  // Folders that are not there are left out.
  assert.ok(!(await signIn('Antigravity')).value.includes(top))

  const places = [path.join(top, '.gemini', 'bin'), path.join(top, '.local', 'bin')]
  if (windows) places.push(path.join(top, 'local', 'agy', 'bin'))
  for (const dir of places) {
    install(dir, 'agy')
    assert.strictEqual((await signIn('Antigravity')).run(), 'agy login', dir)
    fs.rmSync(dir, { recursive: true })
  }

  install(path.join(top, 'orca', 'data', 'agent-runtimes', 'kimi', '2.11.0'), 'kimi')
  assert.strictEqual((await signIn('Kimi')).run(), 'kimi login')
})
