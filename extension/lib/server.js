'use strict'
// Starts or joins the shared Orca server, and talks to it the way Orca's own command line does.
const fs = require('fs')
const net = require('net')
const path = require('path')
const crypto = require('crypto')
const { spawn, execFile } = require('child_process')
const { cleanEnv } = require('./env')
const { version } = require('../package.json')

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

class Server {
  /** `runtime` holds the server and interface built from Orca's source; `home` its data, apart from any desktop Orca. */
  constructor({ runtime, home, host = path.join(__dirname, '..', 'host', 'host.js'), pid = process.pid, tools = [] }) {
    Object.assign(this, { runtime, home, host, pid, tools })
    this.data = path.join(home, 'data')
  }

  get info() {
    return readJson(path.join(this.runtime, 'runtime.json'))
  }

  get node() {
    return path.join(this.runtime, this.info.node)
  }

  /** The person's own environment, with bundled agent programs findable after everything they installed. */
  get env() {
    const env = cleanEnv()
    const key = Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'PATH'
    // Other extensions put their own copies of agent programs on PATH (ChatGPT's has a Codex that Orca cannot update).
    // Orca prefers an .exe wherever it is on PATH, so moving that folder last is not enough: leave it out when the user has their own Codex.
    const bundled = (dir) => /[\\/][^\\/]*vscode[^\\/]*[\\/]extensions[\\/]/i.test(dir)
    const hasCodex = (dir) => ['codex.exe', 'codex.cmd', 'codex'].some((name) => fs.existsSync(path.join(dir, name)))
    const dirs = (env[key] || '').split(path.delimiter).filter(Boolean)
    const own = dirs.filter((dir) => !bundled(dir))
    const ownCodex = own.some(hasCodex)
    const others = dirs.filter((dir) => bundled(dir) && !(ownCodex && hasCodex(dir)))
    env[key] = [...own, ...others, ...this.tools].filter(Boolean).join(path.delimiter)
    return env
  }

  state() {
    const state = readJson(path.join(this.home, 'host.json'))
    if (!state) return null
    try {
      process.kill(state.pid, 0)
      return state
    } catch (error) {
      return error.code === 'EPERM' ? state : null
    }
  }

  ensure() {
    this.starting = this.starting || this.start().finally(() => (this.starting = null))
    return this.starting
  }

  async start() {
    if (!this.info) throw Object.assign(new Error('This package holds no server; build it with scripts/build.mjs'), { code: 'no_runtime' })
    fs.mkdirSync(path.join(this.home, 'windows'), { recursive: true, mode: 0o700 })
    fs.writeFileSync(path.join(this.home, 'windows', String(this.pid)), '')
    const failure = path.join(this.home, 'last-error.txt')
    const end = Date.now() + 120000
    let spawned = 0
    while (Date.now() < end) {
      const state = this.state()
      // After an update, the previous version may still be running for a moment.
      if (state && (state.runtime !== this.runtime || state.version !== version)) {
        this.stop()
        await new Promise((r) => setTimeout(r, 500))
        continue
      }
      if (state && state.ready) return state
      if (!state && Date.now() - spawned > 5000) {
        if (spawned && fs.existsSync(failure)) throw Object.assign(new Error(fs.readFileSync(failure, 'utf8').slice(0, 1500)), { code: 'start_failed' })
        fs.rmSync(failure, { force: true })
        fs.rmSync(path.join(this.home, 'stop'), { force: true })
        // A package unpacked by some tools loses this mark.
        if (process.platform !== 'win32') fs.chmodSync(this.node, 0o755)
        spawned = Date.now()
        const child = spawn(this.node, [this.host, this.runtime, this.home], { cwd: this.home, env: this.env, detached: true, windowsHide: true, stdio: 'ignore' })
        child.on('error', (error) => fs.writeFileSync(failure, error.message))
        child.unref()
      }
      await new Promise((r) => setTimeout(r, 150))
    }
    throw Object.assign(new Error('Orca did not start in time'), { code: 'start_failed' })
  }

  /** One request on Orca's private local channel. */
  call(method, params, timeout = 15000) {
    const meta = readJson(path.join(this.data, 'orca-runtime.json'))
    const transport = meta && [meta.transport, ...(meta.transports || [])].find((t) => t && (t.kind === 'unix' || t.kind === 'named-pipe'))
    if (!transport) return Promise.reject(Object.assign(new Error('Orca is not running'), { code: 'offline' }))
    return new Promise((resolve, reject) => {
      const id = crypto.randomUUID()
      const socket = net.createConnection(transport.endpoint)
      let text = ''
      const finish = (error, value) => {
        clearTimeout(timer)
        socket.destroy()
        error ? reject(error) : resolve(value)
      }
      const timer = setTimeout(() => finish(new Error(`${method}: timed out`)), timeout)
      socket.setEncoding('utf8')
      socket.on('error', (error) => finish(Object.assign(error, { code: 'offline' })))
      socket.on('close', () => finish(Object.assign(new Error('Orca closed the connection'), { code: 'offline' })))
      socket.on('connect', () => socket.write(`${JSON.stringify({ id, authToken: meta.authToken, method, ...(params === undefined ? {} : { params }) })}\n`))
      socket.on('data', (chunk) => {
        text += chunk
        let at
        while ((at = text.indexOf('\n')) >= 0) {
          const line = text.slice(0, at)
          text = text.slice(at + 1)
          if (!line.trim()) continue
          let frame
          try {
            frame = JSON.parse(line)
          } catch {
            return finish(new Error('Unreadable reply from Orca'))
          }
          if (frame.id !== id) continue
          return frame.ok ? finish(null, frame.result) : finish(Object.assign(new Error((frame.error && frame.error.message) || method), { code: frame.error && frame.error.code }))
        }
      })
    })
  }

  /** Orca's own command line, for what the channel leaves to it. */
  cli(...args) {
    return new Promise((resolve, reject) => {
      execFile(this.node, [path.join(this.runtime, 'orcad', 'out', 'cli', 'index.js'), ...args, '--json'], { cwd: this.home, env: { ...cleanEnv(), ORCA_USER_DATA: this.data, ORCA_USER_DATA_PATH: this.data }, windowsHide: true, timeout: 60000, maxBuffer: 16 << 20 }, (error, stdout) => {
        let reply = null
        try {
          reply = JSON.parse(stdout)
        } catch {}
        if (reply && reply.ok) return resolve(reply.result)
        reject(new Error((reply && reply.error && reply.error.message) || (error && error.message) || 'Orca gave no answer'))
      })
    })
  }

  /** Views sign in one after the other, in all windows, so that all but the first find it done.
   *  Returns what to call once the view is in; a view that never gets there gives way after a while. */
  async turn(limit = 20000) {
    const file = path.join(this.home, 'link.lock')
    const mine = crypto.randomUUID()
    for (const end = Date.now() + 5 * limit; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
      try {
        fs.writeFileSync(file, mine, { flag: 'wx' })
        break
      } catch {
        try {
          if (Date.now() - fs.statSync(file).mtimeMs > limit) fs.rmSync(file, { force: true })
        } catch {}
      }
    }
    return () => {
      try {
        if (fs.readFileSync(file, 'utf8') === mine) fs.rmSync(file, { force: true })
      } catch {}
    }
  }

  /** Orca's interface, for a view that finds itself signed in. */
  page() {
    return `${this.state().endpoint.replace(/^ws/, 'http')}/web-index.html`
  }

  /** A link that signs in; Orca accepts each link once. */
  async link() {
    const offer = await this.cli('pair', '--address', '127.0.0.1', '--rotate')
    if (!offer.webClientUrl) throw new Error('Orca gave no link for its interface')
    return { url: offer.webClientUrl, device: offer.deviceId }
  }

  leave() {
    fs.rmSync(path.join(this.home, 'windows', String(this.pid)), { force: true })
  }

  stop() {
    if (this.state()) fs.writeFileSync(path.join(this.home, 'stop'), '')
  }
}

module.exports = { Server }
