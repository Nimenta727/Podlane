'use strict'
// Watches the folders Orca's agents work in and reports each code change. No VS Code imports.
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const { isDeepStrictEqual } = require('util')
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

/** Whether `file` is `dir` or below it. */
const within = (dir, file) => {
  const way = path.relative(dir, file)
  return !path.isAbsolute(way) && way.split(path.sep)[0] !== '..'
}

const same = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b)

class Live extends EventEmitter {
  constructor(server, store) {
    super()
    this.server = server
    this.store = store
    this.spaces = new Map()
    this.folders = []
    /** The repository IDs Orca gives the folders open here. */
    this.repos = new Map()
    // For each file an agent changed, the snapshot from just before; marks in the editor count from there.
    this.marks = {}
    /** Says whether the person saved this file a moment ago. */
    this.mine = () => false
  }

  recordFile(space) {
    return path.join(this.store, space.id, 'review.json')
  }

  /** What is saved about one folder: { base, marks }. Each folder has its own file, which all windows share. */
  saved(space) {
    const file = this.recordFile(space)
    if (fs.existsSync(file)) return read(file)
    // Earlier versions kept all folders in two files.
    return { base: read(path.join(this.store, 'bases.json'))[space.path], marks: read(path.join(this.store, 'marks.json'))[space.path] || {} }
  }

  /**
   * Changes what is saved about a folder, starting from what is there now and not from what this window last saw.
   * With `seen`, only if that is still what is there; says whether it was.
   */
  async record(space, change, seen) {
    const file = this.recordFile(space)
    const lock = `${file}.lock`
    fs.mkdirSync(path.dirname(file), { recursive: true })
    for (const end = Date.now() + 10000; ; await new Promise((r) => setTimeout(r, 15))) {
      try {
        fs.writeFileSync(lock, '', { flag: 'wx' })
        break
      } catch (error) {
        if (Date.now() > end) throw error
        // It is held for one read and one write; an old one is from a crash.
        try {
          if (Date.now() - fs.statSync(lock).mtimeMs > 5000) fs.rmSync(lock, { force: true })
        } catch {}
      }
    }
    try {
      const now = this.saved(space)
      const next = now.marks ? now : { base: space.base, marks: { ...this.marks[space.path] } }
      if (seen && !isDeepStrictEqual(next, seen)) return false
      change(next)
      const temp = `${file}.${process.pid}.tmp`
      fs.writeFileSync(temp, JSON.stringify(next))
      for (let tries = 0; ; tries++) {
        try {
          fs.renameSync(temp, file)
          break
        } catch (error) {
          // Windows refuses while another window reads the file.
          if (tries > 50) throw error
          await new Promise((r) => setTimeout(r, 10))
        }
      }
      space.base = next.base
      this.marks[space.path] = next.marks
      return true
    } finally {
      fs.rmSync(lock, { force: true })
    }
  }

  /** Takes over what another window accepted, undid or marked here. Says whether there was anything. */
  sync(space) {
    const { base, marks } = this.saved(space)
    const known = this.marks[space.path] || {}
    if (!base || !marks || (base === space.base && isDeepStrictEqual(marks, known))) return false
    const files = new Set([...space.files.map((f) => f.path), ...Object.keys(marks), ...Object.keys(known)])
    space.base = base
    this.marks[space.path] = marks
    this.emit('base', space, [...files])
    return true
  }

  /** Folders open in VS Code are tracked from the start, so an agent's first edit is never missed. */
  async setFolders(folders) {
    this.folders = folders
    for (const dir of this.repos.keys()) if (!folders.includes(dir)) this.repos.delete(dir)
    this.release()
    await Promise.all(folders.map((dir) => this.track({ path: dir, name: path.basename(dir), main: true })))
    this.release()
  }

  /** Whether a folder belongs to this window: opened here, inside such a folder, or a worktree of the same repository. */
  ours(dir, repoId) {
    if (repoId && [...this.repos.values()].includes(repoId)) return true
    return this.folders.some((f) => within(f, dir) || within(real(f), real(dir)))
  }

  /** Learns which repositories in Orca's list the open folders are. */
  learn(rows) {
    for (const dir of this.folders) {
      if (this.repos.has(dir)) continue
      const space = this.at(dir)
      const root = real(space && space.ready ? space.tracker.root : dir)
      const row = rows.find((r) => r.repoId && (!r.hostId || r.hostId === 'local') && path.isAbsolute(r.path) && same(real(path.resolve(r.path)), root))
      if (row) this.repos.set(dir, row.repoId)
    }
  }

  /** Stops following folders that are no longer open here; what is saved about them stays. */
  release() {
    for (const space of [...this.spaces.values()]) if (!this.ours(space.path, space.repoId)) this.drop(space)
  }

  drop(space) {
    space.gone = true
    clearTimeout(space.timer)
    this.spaces.delete(space.path)
    delete this.marks[space.path]
    this.emit('gone', space)
  }

  /** One look at what Orca is running. */
  async poll() {
    const { worktrees } = await this.server.call('worktree.ps', { limit: 200 })
    const now = Date.now()
    this.learn(worktrees)
    for (const row of worktrees) {
      if (row.isArchived || (row.hostId && row.hostId !== 'local') || !path.isAbsolute(row.path)) continue
      const agents = row.agents || []
      const known = this.at(row.path)
      if (!known && (!agents.length || !this.ours(row.path, row.repoId))) continue
      const space = known || (await this.track({ path: row.path, name: row.displayName, repo: row.repo, repoId: row.repoId, main: row.isMainWorktree !== false }))
      if (space.gone) continue
      space.repoId = row.repoId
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
    this.release()
    for (const space of [...this.spaces.values()]) {
      if (!fs.existsSync(space.path)) {
        this.drop(space)
        // A new folder of the same name starts afresh.
        if (space.ready) await this.record(space, (r) => Object.assign(r, { base: '', marks: {} }))
      } else if (space.ready && this.sync(space)) this.refresh(space)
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

  /** Whether `file`, as VS Code names it, is this tracked file. */
  is(space, file, tracked) {
    const found = this.relative(space, file)
    return Boolean(found) && same(found, tracked)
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

  async track({ path: dir, name, repo, repoId, main }) {
    const key = path.resolve(dir)
    const known = this.at(key)
    if (known) return known
    const space = { path: key, name, repo, repoId, main, files: [], working: false, doing: [], activeAt: 0, ready: false }
    this.spaces.set(key, space)
    try {
      const id = crypto.createHash('sha256').update(key).digest('hex').slice(0, 16)
      space.id = id
      space.tracker = await new Tracker(key, path.join(this.store, id)).init()
      // The repository's top, written the way the person opened the folder.
      const below = path.relative(real(space.tracker.root), real(key))
      space.top = path.resolve(key, ...below.split(path.sep).filter(Boolean).map(() => '..'))
      if (!same(real(space.top), real(space.tracker.root))) space.top = space.tracker.root
      const saved = this.saved(space).base
      let start = null
      // Differences found now are from earlier, and nobody knows whose they are.
      if (saved && (await space.tracker.has(saved))) space.old = true
      // A worktree Orca just made starts from its commit, whatever the agent managed to write already.
      else if (!main) start = (await git(['rev-parse', 'HEAD^{tree}'], { cwd: key })).trim()
      else start = await space.tracker.snapshot()
      // Another window may have been first.
      await this.record(space, (r) => start && (!r.base || r.base === saved) && Object.assign(r, { base: start, marks: {} }))
      if (space.gone) {
        delete this.marks[key]
        return space
      }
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
    if (!space.ready || space.gone) return Promise.resolve()
    if (space.busy) {
      space.again = true
      return space.busy
    }
    const pass = async () => {
      do {
        space.again = false
        space.dirty = false
        space.readAt = Date.now()
        this.sync(space)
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
        if (space.gone) return
        if (agents.length) {
          space.landed = space.landed || new Map()
          for (const f of agents) space.landed.set(f.path, Date.now())
          space.last = { path: agents[agents.length - 1].path, at: Date.now() }
          let fresh
          await this.record(space, ({ marks }) => {
            fresh = agents.map((f) => f.path).filter((f) => !marks[f])
            for (const f of fresh) marks[f] = previous
          })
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
    if (space.gone) throw Object.assign(new Error('This folder is no longer open here'), { code: 'moved' })
    if (space.working) throw Object.assign(new Error('An agent is still working here'), { code: 'busy' })
  }

  /** What a file counts from: just before an agent first changed it, else the start of tracking. */
  baseOf(space, file) {
    return (this.marks[space.path] || {})[file] || space.base
  }

  /** Whether an agent is known to have changed this file. */
  marked(space, file) {
    return Boolean((this.marks[space.path] || {})[file])
  }

  /** The files a whole-folder undo covers: only those an agent changed. */
  undoable(space) {
    return space.files.filter((f) => this.marked(space, f.path))
  }

  /** What an undo would do, as shown now: which files, from what, back to what. One file, or all the agents changed. */
  plan(space, file) {
    const files = file ? space.files.filter((f) => f.path === file) : this.undoable(space)
    return files.map((f) => ({ path: f.path, from: space.current, to: this.baseOf(space, f.path) }))
  }

  /** Changes to what counts as "before" run one after another. */
  turn(space, work) {
    const result = (space.turn || Promise.resolve()).then(work)
    space.turn = result.catch(() => {})
    return result
  }

  rebased(space, files) {
    this.emit('base', space, files)
    return this.refresh(space)
  }

  /** Accepts what has been shown so far: all of it, one file, or one change in a file. */
  keep(space, file, id) {
    return this.turn(space, async () => {
      const { tracker, current } = space
      const files = file ? [file] : space.files.map((f) => f.path)
      for (let tries = 0; ; tries++) {
        this.sync(space)
        const seen = { base: space.base, marks: { ...this.marks[space.path] } }
        const next = { base: current, marks: {} }
        if (file) {
          // The file's own "before" moves on, and the folder's follows it for this file.
          const own = await tracker.accept(this.baseOf(space, file), current, file, id)
          next.base = await tracker.accept(space.base, own, file)
          next.marks = { ...seen.marks }
          if (next.marks[file]) next.marks[file] = next.base
          if (!(await tracker.changes(own, current)).some((f) => f.path === file)) delete next.marks[file]
        }
        // When another window was quicker, this starts again from what it left.
        if (await this.record(space, (r) => Object.assign(r, next), seen)) break
        if (tries > 20) throw new Error('Another window keeps changing the records')
      }
      return this.rebased(space, files)
    })
  }

  /** Undoes a plan, or what a file or everything comes to now. All files must still be as planned, or none is touched. */
  undo(space, what, id) {
    return this.turn(space, async () => {
      this.requireIdle(space)
      this.sync(space)
      const plan = Array.isArray(what) ? what : this.plan(space, what)
      if (!plan.length) return
      const { tracker } = space
      const done = []
      // Putting something back is the person's doing, however recently an agent worked.
      const write = async (file, run) => {
        space.own = space.own || new Map()
        space.own.set(file, Date.now() + 5000)
        done.push(file)
        try {
          await run()
        } catch (error) {
          done.pop()
          space.own.delete(file)
          throw error
        }
      }
      try {
        if (plan.some((p) => p.from !== plan[0].from || p.to !== this.baseOf(space, p.path))) throw Object.assign(new Error('This change is no longer there'), { code: 'moved' })
        if (id) await write(plan[0].path, () => tracker.revert(plan[0].to, plan[0].from, plan[0].path, id))
        else {
          const check = await tracker.hold(plan[0].from, plan.map((p) => p.path))
          const writes = []
          for (const p of plan) writes.push(await tracker.restoring(p.to, p.path))
          this.requireIdle(space)
          for (const [i, p] of plan.entries()) await write(p.path, async () => (await check(p.path), writes[i]()))
        }
      } finally {
        await this.refresh(space)
        if (done.length) await this.settle(space, done)
      }
    })
  }

  /** Removes the marks of files that are back as they were. */
  async settle(space, files) {
    const back = {}
    for (const file of files) {
      const mark = (this.marks[space.path] || {})[file]
      if (mark && !(await space.tracker.changes(mark, space.current)).some((x) => x.path === file)) back[file] = mark
    }
    await this.record(space, ({ marks }) => {
      for (const file of Object.keys(back)) if (marks[file] === back[file]) delete marks[file]
    })
    return this.rebased(space, files)
  }
}

module.exports = { Live }
