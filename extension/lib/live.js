'use strict'
// Watches the folders Orca's agents work in and reports each code change. No VS Code imports.
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const { EventEmitter } = require('events')
const { Tracker, git } = require('./git')

// The tools agents write files with, under each agent's own name for them.
const WRITES = /^(edit|write|create|patch|replace|diff|(multi|notebook)_?edit|(write|edit)_?file|write_?to_?file|apply_?patch|(search|str)_?replace(_?file|_?editor|_based_edit_tool)?|(multi_?)?replace_?file_?content)$/i
const NAMES = { claude: 'Claude', codex: 'Codex', kimi: 'Kimi', gemini: 'Gemini', antigravity: 'Antigravity', opencode: 'OpenCode', copilot: 'Copilot', qwen: 'Qwen' }
const nameOf = (type) => NAMES[type] || (type ? type[0].toUpperCase() + type.slice(1) : 'Agent')
const read = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return {}
  }
}

/** The same place under its one real name: links and short Windows names are followed as far as the path exists. */
const real = (file) => {
  try {
    return fs.realpathSync.native(file)
  } catch {
    const up = path.dirname(file)
    return up === file ? file : path.join(real(up), path.basename(file))
  }
}

const same = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b)

class Live extends EventEmitter {
  constructor(server, store) {
    super()
    this.server = server
    this.store = store
    this.file = path.join(store, 'bases.json')
    this.spaces = new Map()
    this.folders = []
    this.bases = read(this.file)
    // For each file an agent changed, the snapshot from just before; marks in the editor count from there.
    this.marksFile = path.join(store, 'marks.json')
    this.marks = read(this.marksFile)
    /** Says whether the person saved this file a moment ago. */
    this.mine = () => false
  }

  save() {
    fs.mkdirSync(this.store, { recursive: true })
    fs.writeFileSync(this.file, JSON.stringify(this.bases))
    fs.writeFileSync(this.marksFile, JSON.stringify(this.marks))
  }

  /** Folders open in VS Code are tracked from the start, so an agent's first edit is never missed. */
  async setFolders(folders) {
    this.folders = folders
    await Promise.all(folders.map((dir) => this.track({ path: dir, name: path.basename(dir), main: true })))
  }

  /** One look at what Orca is running. */
  async poll() {
    const { worktrees } = await this.server.call('worktree.ps', { limit: 200 })
    const now = Date.now()
    this.rows = worktrees
    for (const row of worktrees) {
      if (row.isArchived || (row.hostId && row.hostId !== 'local') || !path.isAbsolute(row.path)) continue
      const agents = row.agents || []
      const known = this.at(row.path)
      if (!known && !agents.length) continue
      const space = known || (await this.track({ path: row.path, name: row.displayName, repo: row.repo, main: row.isMainWorktree !== false }))
      if (!space) continue
      Object.assign(space, { name: row.displayName || space.name, repo: row.repo, agent: (agents[0] || {}).agentType || '' })
      const working = agents.some((a) => a.state === 'working' || a.state === 'blocked' || a.state === 'waiting')
      // A quick turn can start and end between two looks; its own time still tells.
      const last = Math.max(0, ...agents.map((a) => a.updatedAt || 0))
      if (last > (space.heard || 0)) {
        space.heard = last
        space.dirty = true
      }
      space.activeAt = working ? now : Math.max(space.activeAt, last)
      const turned = space.working !== working
      if (turned) {
        space.working = working
        space.dirty = true
      }
      space.agents = agents
      const doing = await this.doing(space, agents)
      if (turned || JSON.stringify(doing) !== JSON.stringify(space.doing)) {
        space.doing = doing
        this.emit('state', space)
      }
      // File events do most of the work; this is for file systems that send none.
      if (space.dirty || (working && now - (space.readAt || 0) > 1500)) this.refresh(space)
    }
    for (const space of this.spaces.values()) {
      if (!fs.existsSync(space.path)) {
        this.spaces.delete(space.path)
        delete this.bases[space.path]
        delete this.marks[space.path]
        this.emit('gone', space)
      }
    }
  }

  /** Which files agents are writing at this moment: [{ agent, name, path }], without a path for files elsewhere. */
  async doing(space, agents) {
    const now = Date.now()
    const list = []
    const seen = (space.tools = space.tools || new Map())
    const live = new Set()
    for (const a of agents) {
      if (a.state !== 'working') continue
      const agent = nameOf(a.agentType)
      const target = a.toolInput && WRITES.test((a.toolName || '').trim()) ? await this.locate(space, a.toolInput) : null
      if (target) {
        const key = `${a.paneKey} ${a.toolName} ${a.toolInput}`
        live.add(key)
        if (!seen.has(key)) seen.set(key, now)
        const landed = (space.landed && space.landed.get(target.path)) || 0
        // The last tool stays listed while the agent thinks on; once its edit has landed it is over.
        if (landed < seen.get(key) || now - landed < 2500) list.push({ agent, ...target })
      } else if (space.last && now - space.last.at < 4000) {
        // Edits made by a command name no file beforehand.
        list.push({ agent, name: path.posix.basename(space.last.path), path: space.last.path })
      }
    }
    for (const key of seen.keys()) if (!live.has(key)) seen.delete(key)
    return list.filter((d, i) => list.findIndex((x) => x.agent === d.agent && x.path === d.path && x.name === d.name) === i)
  }

  /** The file an agent names, as a path inside the tracked folder. */
  async locate(space, text) {
    if (!space.ready || /[\r\n]/.test(text)) return null
    let given = text.trim()
    if (process.platform === 'win32') given = given.replace(/^\/([a-z])\//i, '$1:/')
    const name = given.split(/[\\/]/).pop()
    if (!name) return null
    // Long paths arrive shortened to their end.
    if (given[0] !== '…') return { name, path: this.relative(space, path.resolve(space.path, given)) }
    const tails = (space.tails = space.tails || new Map())
    if (!tails.has(given)) {
      const matches = await space.tracker.endingWith(given.slice(1).replace(/\\/g, '/').replace(/^\/+/, '')).catch(() => [])
      tails.set(given, matches.length === 1 ? matches[0] : null)
    }
    return { name, path: tails.get(given) }
  }

  /** A file's path from the top of its repository, or null when it is elsewhere. */
  relative(space, file) {
    const inside = (top, f) => {
      const r = path.relative(top, f)
      return r && !path.isAbsolute(r) && r.split(path.sep)[0] !== '..' ? r : null
    }
    const found = inside(space.top, file) || inside(real(space.tracker.root), real(file))
    return found && found.split(path.sep).join('/')
  }

  find(file) {
    for (const space of this.spaces.values()) {
      const found = space.ready && this.relative(space, file)
      const marks = found && this.marks[space.path]
      if (!marks) continue
      if (marks[found]) return { space, path: found }
      const other = process.platform === 'win32' && Object.keys(marks).find((p) => same(p, found))
      if (other) return { space, path: other }
    }
    return null
  }

  async hunks(space, file) {
    const from = (this.marks[space.path] || {})[file]
    if (!from) return []
    // Marks, buttons and views all ask for the same thing.
    const cache = (space.hunks = space.hunks || new Map())
    const key = `${from} ${space.current}`
    const known = cache.get(file)
    if (known && known.key === key) return known.hunks
    const hunks = space.tracker.hunks(from, space.current, file)
    hunks.catch(() => cache.delete(file))
    cache.set(file, { key, hunks })
    return hunks
  }

  /** Whether a change just seen was made while an agent worked here. */
  async byAgent(space) {
    const recent = () => Date.now() - space.activeAt < 6000
    if (!recent()) await this.poll().catch(() => {})
    return recent()
  }

  at(dir) {
    const place = path.resolve(dir)
    const list = [...this.spaces.values()]
    return list.find((s) => same(s.path, place)) || list.find((s) => same(real(s.path), real(place)))
  }

  async track({ path: dir, name, repo, main }) {
    const key = path.resolve(dir)
    const known = this.at(key)
    if (known) return known
    const space = { path: key, name, repo, main, files: [], working: false, doing: [], activeAt: 0, ready: false }
    this.spaces.set(key, space)
    try {
      const id = crypto.createHash('sha256').update(key).digest('hex').slice(0, 16)
      space.id = id
      space.tracker = await new Tracker(key, path.join(this.store, id)).init()
      // The repository's top, written the way the person opened the folder.
      const below = path.relative(real(space.tracker.root), real(key))
      space.top = path.resolve(key, ...below.split(path.sep).filter(Boolean).map(() => '..'))
      if (!same(real(space.top), real(space.tracker.root))) space.top = space.tracker.root
      const saved = this.bases[key]
      if (saved && (await space.tracker.has(saved))) {
        space.base = saved
        // Differences found now are from earlier, and nobody knows whose they are.
        space.old = true
      }
      // A worktree Orca just made starts from its commit, whatever the agent managed to write already.
      else if (!main) space.base = (await git(['rev-parse', 'HEAD^{tree}'], { cwd: key })).trim()
      else space.base = await space.tracker.snapshot()
      this.bases[key] = space.base
      if (!space.old) delete this.marks[key]
      this.save()
      space.current = space.base
      space.ready = true
      this.emit('tracked', space)
      await this.refresh(space)
    } catch (error) {
      space.error = error
      this.emit('log', `${key}: ${error.message}`)
    }
    return space
  }

  /** Re-reads one folder; overlapping requests become one more pass. */
  refresh(space) {
    if (!space.ready) return Promise.resolve()
    if (space.busy) {
      space.again = true
      return space.busy
    }
    const pass = async () => {
      do {
        space.again = false
        space.dirty = false
        space.readAt = Date.now()
        const previous = space.current
        const current = await space.tracker.snapshot()
        const { base } = space
        if (current === previous && space.shown === base) continue
        const files = await space.tracker.changes(base, current)
        // Old changes found at startup are not followed: no agent was active then.
        const latest = await space.tracker.changes(previous, current)
        const mine = (f) => (space.own && space.own.get(f.path) > Date.now()) || this.mine(path.join(space.top, f.path))
        const others = space.old ? [] : latest.filter((f) => !mine(f))
        space.old = false
        const agents = others.length && (await this.byAgent(space)) ? others : []
        if (agents.length) {
          const marks = (this.marks[space.path] = this.marks[space.path] || {})
          space.landed = space.landed || new Map()
          const fresh = agents.map((f) => f.path).filter((f) => !marks[f])
          for (const f of agents) {
            marks[f.path] = marks[f.path] || previous
            space.landed.set(f.path, Date.now())
          }
          space.last = { path: agents[agents.length - 1].path, at: Date.now() }
          this.save()
          if (fresh.length) this.emit('base', space, fresh)
          space.doing = await this.doing(space, space.agents || [])
        }
        Object.assign(space, { files, current, shown: base })
        this.emit('changes', space, { previous, current, agents })
      } while (space.again)
    }
    space.busy = pass()
      .catch((error) => this.emit('log', `${space.path}: ${error.message}`))
      .finally(() => (space.busy = null))
    return space.busy
  }

  requireIdle(space) {
    if (space.working) throw Object.assign(new Error('An agent is still working here'), { code: 'busy' })
  }

  /** What a file counts from: just before an agent first changed it, else the start of tracking. */
  baseOf(space, file) {
    return (this.marks[space.path] || {})[file] || space.base
  }

  /** The files a whole-folder undo covers: the agents' own, or all when nobody's are known. */
  undoable(space) {
    const marks = this.marks[space.path] || {}
    const known = space.files.filter((f) => marks[f.path])
    return known.length ? known : space.files
  }

  /** Changes to what counts as "before" run one after another. */
  turn(space, work) {
    const result = (space.turn || Promise.resolve()).then(work)
    space.turn = result.catch(() => {})
    return result
  }

  rebased(space, files) {
    this.save()
    this.emit('base', space, files)
    return this.refresh(space)
  }

  /** Accepts what has been shown so far: all of it, one file, or one change in a file. */
  keep(space, file, id) {
    return this.turn(space, async () => {
      const marks = this.marks[space.path] || {}
      const { current } = space
      if (!file) {
        const files = space.files.map((f) => f.path)
        space.base = this.bases[space.path] = current
        delete this.marks[space.path]
        return this.rebased(space, files)
      }
      const { tracker } = space
      // The file's own "before" moves on, and the folder's follows it for this file.
      const own = await tracker.accept(this.baseOf(space, file), current, file, id)
      space.base = this.bases[space.path] = await tracker.accept(space.base, own, file)
      if (marks[file]) marks[file] = space.base
      if (!(await tracker.changes(own, current)).some((f) => f.path === file)) delete marks[file]
      return this.rebased(space, [file])
    })
  }

  undo(space, file, id) {
    return this.turn(space, async () => {
      this.requireIdle(space)
      await this.refresh(space)
      const marks = this.marks[space.path] || {}
      const files = file ? space.files.filter((f) => f.path === file) : this.undoable(space)
      space.own = space.own || new Map()
      for (const f of files) {
        // Putting something back is the person's doing, however recently an agent worked.
        space.own.set(f.path, Date.now() + 5000)
        const base = this.baseOf(space, f.path)
        if (id) await space.tracker.revert(base, space.current, f.path, id)
        else await space.tracker.restore(base, f.path)
      }
      await this.refresh(space)
      for (const f of files) {
        if (marks[f.path] && !(await space.tracker.changes(marks[f.path], space.current)).some((x) => x.path === f.path)) delete marks[f.path]
      }
      return this.rebased(space, files.map((f) => f.path))
    })
  }
}

module.exports = { Live }
