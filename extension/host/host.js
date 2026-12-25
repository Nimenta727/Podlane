'use strict'
// Runs Orca's server for every VS Code window of this user, and stops it when the last one closes.
// Started detached with the downloaded Node:  node host.js <runtime folder> <data folder>
const fs = require('fs')
const net = require('net')
const path = require('path')
const { spawn, execFile } = require('child_process')

const [runtime, home] = process.argv.slice(2)
const lock = path.join(home, 'host.lock')
const stateFile = path.join(home, 'host.json')
const windows = path.join(home, 'windows')
const data = path.join(home, 'data')
const info = JSON.parse(fs.readFileSync(path.join(runtime, 'runtime.json'), 'utf8'))
const log = fs.createWriteStream(path.join(home, 'server.log'), { flags: 'w', mode: 0o600 })
log.on('error', () => {})
const { version } = require('../package.json')
const state = { pid: process.pid, orca: info.orca, version, runtime, ready: false }
let server = null
let ending = false

const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

/** One host at a time; a lock left by a crash names a process that is gone. */
function takeLock() {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: 'wx' })
      return true
    } catch {
      let owner = 0
      try {
        owner = Number(fs.readFileSync(lock, 'utf8'))
      } catch {}
      if (owner && owner !== process.pid && alive(owner)) return false
      fs.rmSync(lock, { force: true })
    }
  }
  return false
}

function publish(extra) {
  Object.assign(state, extra)
  fs.writeFileSync(`${stateFile}.tmp`, JSON.stringify(state), { mode: 0o600 })
  fs.renameSync(`${stateFile}.tmp`, stateFile)
}

function windowsOpen() {
  let open = 0
  for (const name of fs.readdirSync(windows)) {
    if (alive(Number(name))) open++
    else fs.rmSync(path.join(windows, name), { force: true })
  }
  return open
}

const isFree = (port) =>
  new Promise((resolve) => {
    const probe = net.createServer()
    probe.once('error', () => resolve(false))
    probe.listen({ port, host: '127.0.0.1', exclusive: true }, () => {
      const chosen = probe.address().port
      probe.close(() => resolve(chosen))
    })
  })

/** The same port each time, because the interface keeps its preferences per address. */
async function choosePort() {
  const file = path.join(home, 'port')
  let saved = 0
  try {
    saved = Number(fs.readFileSync(file, 'utf8')) || 0
  } catch {}
  const port = (saved && (await isFree(saved))) || (await isFree(0))
  fs.writeFileSync(file, String(port))
  return port
}

function stopTree(pid) {
  return new Promise((resolve) => {
    if (!pid || !alive(pid)) return resolve()
    if (process.platform === 'win32') return execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve())
    try {
      process.kill(pid, 'SIGTERM')
    } catch {}
    resolve()
  })
}

async function end(code) {
  if (ending) return
  ending = true
  if (server && server.exitCode === null && server.signalCode === null) {
    const closed = new Promise((resolve) => server.once('exit', resolve))
    // Losing this channel is how Orca's server is told to save and stop.
    if (server.connected) server.disconnect()
    await Promise.race([closed, new Promise((r) => setTimeout(r, 15000))])
    await stopTree(server.pid)
  }
  // Orca keeps terminals in a separate process so they survive a server restart.
  await stopTree(state.terminals)
  fs.rmSync(stateFile, { force: true })
  fs.rmSync(lock, { force: true })
  process.exit(code)
}

async function main() {
  fs.mkdirSync(windows, { recursive: true })
  fs.mkdirSync(data, { recursive: true, mode: 0o700 })
  if (!takeLock()) process.exit(0)
  publish({})
  const port = await choosePort()
  const env = { ...process.env, ORCA_USER_DATA: data, ORCA_USER_DATA_PATH: data, ORCA_SERVE_SUPERVISOR_IPC: '1', DO_NOT_TRACK: '1', ORCA_TELEMETRY_DISABLED: '1' }
  server = spawn(path.join(runtime, info.node), [path.join(runtime, 'orcad', 'orcad.js'), '--port', String(port), '--bind', '127.0.0.1', '--refuse-public', '--no-pairing', '--json', '--web-client-root', path.join(runtime, 'web')], {
    cwd: home, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc']
  })
  let text = ''
  server.stdout.on('data', (chunk) => {
    log.write(chunk)
    if (state.ready) return
    text += chunk
    for (const line of text.split('\n').slice(0, -1)) {
      if (!line.startsWith('{')) continue
      try {
        const ready = JSON.parse(line)
        if (ready.type === 'orca_server_ready') publish({ ready: true, endpoint: ready.boundEndpoint, terminals: ready.health && ready.health.terminalDaemon && ready.health.terminalDaemon.pid })
      } catch {}
    }
  })
  let errors = ''
  server.stderr.on('data', (chunk) => {
    log.write(chunk)
    errors = (errors + chunk).slice(-1500)
  })
  server.on('error', (error) => fail(error.message))
  server.on('exit', (code) => !ending && fail(errors.trim() || `exit code ${code}`))
  const fail = (message) => {
    // Left for the window to show; the next start replaces it.
    fs.writeFileSync(path.join(home, 'last-error.txt'), message)
    end(1)
  }
  let empty = 0
  setInterval(() => {
    // Two empty checks, so reloading a window does not restart everything.
    empty = windowsOpen() ? 0 : empty + 1
    if (empty >= 3 || fs.existsSync(path.join(home, 'stop'))) {
      fs.rmSync(path.join(home, 'stop'), { force: true })
      end(0)
    }
  }, 2500)
}

process.on('SIGTERM', () => end(0))
process.on('SIGINT', () => end(0))
main().catch((error) => {
  try {
    fs.writeFileSync(path.join(home, 'last-error.txt'), error.stack)
  } catch {}
  end(1)
})
