'use strict'
// Change tracking and worktrees. Snapshots use a private index and object folder, so the person's
// staged files, commits and stashes are never touched.
const crypto = require('crypto')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')
const { cleanEnv } = require('./env')

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
const SKIP_WITHOUT_GITIGNORE = ['node_modules/', '.venv/', 'venv/', '__pycache__/', '.git/', 'dist/', 'build/', 'target/', '.idea/', '.vs/', '*.o', '*.obj', '*.exe', '*.pdb', '']

function git(args, { cwd, env, input, buffer = false, timeout = 60000, ok = [0] } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd, env: { ...cleanEnv(), GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', ...env }, windowsHide: true })
    const out = []
    let err = ''
    const timer = setTimeout(() => child.kill(), timeout)
    child.stdout.on('data', (d) => out.push(d))
    child.stderr.on('data', (d) => (err = (err + d).slice(-4000)))
    child.stdin.on('error', () => {})
    child.on('error', (e) => {
      clearTimeout(timer)
      reject(Object.assign(new Error(e.code === 'ENOENT' ? 'Git was not found' : e.message), { code: e.code === 'ENOENT' ? 'no_git' : 'git' }))
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (!ok.includes(code)) return reject(Object.assign(new Error(err.trim() || `git ${args[0]} failed`), { code: 'git' }))
      const data = Buffer.concat(out)
      resolve(buffer ? data : data.toString('utf8'))
    })
    child.stdin.end(input)
  })
}

/** Source files are UTF-8, or often GBK on Chinese Windows. */
function decode(data) {
  for (const name of ['utf-8', 'gb18030']) {
    try {
      return new TextDecoder(name, { fatal: true }).decode(data)
    } catch {}
  }
  return data.toString('utf8')
}

/** Bytes are kept as they are, whatever the encoding. */
const lines = (data) => data.toString('latin1').split(/(?<=\n)/)

/** `into` with `count` lines at `start` replaced by lines of `from`; numbers as in a diff header. */
function splice(into, start, count, from, fromStart, fromCount) {
  const at = (s, n) => (n ? s - 1 : s)
  const [a, b] = [lines(into), lines(from)]
  a.splice(at(start, count), count, ...b.slice(at(fromStart, fromCount), at(fromStart, fromCount) + fromCount))
  return Buffer.from(a.join(''), 'latin1')
}

const moved = () => Object.assign(new Error('This change is no longer there'), { code: 'moved' })

/** Tells whether a file on disk was written since; empty when there is none. */
async function stamp(file) {
  try {
    const { size, mtimeNs } = await fs.promises.lstat(file, { bigint: true })
    return `${size} ${mtimeNs}`
  } catch (error) {
    if (error.code === 'ENOENT') return ''
    throw error
  }
}

async function repoRoot(dir) {
  try {
    const top = (await git(['rev-parse', '--show-toplevel'], { cwd: dir })).replace(/\r?\n$/, '')
    return top ? path.resolve(top) : null
  } catch (error) {
    if (error.code === 'no_git') throw error
    return null
  }
}

class Tracker {
  /** `store` is a folder of the extension's own, one per chat. */
  constructor(dir, store) {
    this.dir = dir
    this.store = store
    this.queue = Promise.resolve()
  }

  async init() {
    fs.mkdirSync(this.store, { recursive: true })
    const repo = await repoRoot(this.dir)
    this.isRepo = Boolean(repo)
    this.root = repo || path.resolve(this.dir)
    const index = path.join(this.store, 'index')
    if (repo) {
      const [objects, realIndex] = (await git(['rev-parse', '--git-path', 'objects', '--git-path', 'index'], { cwd: repo })).split(/\r?\n/).map((p) => path.resolve(repo, p))
      const own = path.join(this.store, 'objects')
      fs.mkdirSync(own, { recursive: true })
      this.env = { GIT_INDEX_FILE: index, GIT_OBJECT_DIRECTORY: own, GIT_ALTERNATE_OBJECT_DIRECTORIES: objects }
      // Starting from the real index means only changed files are hashed.
      if (!fs.existsSync(index) && fs.existsSync(realIndex)) fs.copyFileSync(realIndex, index)
    } else {
      const root = this.root
      if (root === path.parse(root).root || root === path.resolve(os.homedir())) {
        throw Object.assign(new Error('This folder is too broad to track'), { code: 'too_broad' })
      }
      const gitDir = path.join(this.store, 'shadow')
      if (!fs.existsSync(path.join(gitDir, 'HEAD'))) {
        await git(['init', '-q', '--bare', gitDir], { cwd: this.store })
        fs.mkdirSync(path.join(gitDir, 'info'), { recursive: true })
        fs.writeFileSync(path.join(gitDir, 'info', 'exclude'), SKIP_WITHOUT_GITIGNORE.join('\n'))
      }
      this.env = { GIT_DIR: gitDir, GIT_WORK_TREE: root, GIT_INDEX_FILE: index }
    }
    return this
  }

  run(args, options = {}) {
    const quiet = ['-c', 'core.fsmonitor=false', '-c', 'core.safecrlf=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.quotePath=false']
    return git([...quiet, ...args], { cwd: this.root, env: this.env, ...options })
  }

  /** The folder's content right now, as a tree ID. Ignored files are left out. */
  snapshot() {
    const work = async () => {
      // A file may vanish while git reads it; --ignore-errors then exits 1 with the rest recorded.
      await this.run(['add', '-A', '--ignore-errors', '.'], { ok: [0, 1] })
      return (await this.run(['write-tree'])).trim()
    }
    const result = this.queue.then(work)
    this.queue = result.catch(() => {})
    return result
  }

  async has(tree) {
    try {
      await this.run(['cat-file', '-e', `${tree}^{tree}`])
      return true
    } catch {
      return false
    }
  }

  async changes(base, current) {
    if (base === current) return []
    const [names, counts] = await Promise.all([
      this.run(['diff-tree', '-r', '-z', '--no-renames', '--name-status', base, current]),
      this.run(['diff-tree', '-r', '-z', '--no-renames', '--numstat', base, current])
    ])
    const stats = new Map()
    for (const record of counts.split('\0').filter(Boolean)) {
      const [added, removed, ...rest] = record.split('\t')
      stats.set(rest.join('\t'), { added: added === '-' ? null : Number(added), removed: removed === '-' ? null : Number(removed) })
    }
    const fields = names.split('\0').filter(Boolean)
    const files = []
    for (let i = 0; i + 1 < fields.length; i += 2) {
      files.push({ status: fields[i][0], path: fields[i + 1], ...(stats.get(fields[i + 1]) || { added: null, removed: null }) })
    }
    return files
  }

  /**
   * What differs in one file. `start`/`count` are the new lines (1-based; with a count of 0, the line before the gap),
   * `oldStart`/`oldCount` the same for the old side. `id` names a change by its content, so it survives lines moving.
   */
  async hunks(from, to, file) {
    const data = await this.run(['diff-tree', '-r', '-p', '-U0', '--inter-hunk-context=0', '--no-color', '--no-renames', '--no-ext-diff', '--no-textconv', from, to, '--', `:(literal,top)${file}`], { buffer: true })
    const hunks = []
    const text = decode(data)
    let hash
    const close = () => {
      if (!hunks.length) return
      const id = hash.digest('hex').slice(0, 16)
      hunks[hunks.length - 1].id = `${id}.${hunks.filter((h) => h.id && h.id.startsWith(id)).length}`
    }
    for (const line of text.split('\n')) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
      const number = (v) => (v === undefined ? 1 : Number(v))
      if (m) {
        close()
        hash = crypto.createHash('sha256')
        hunks.push({ start: Number(m[3]), count: number(m[4]), before: [], oldStart: Number(m[1]), oldCount: number(m[2]) })
      } else if (hunks.length) {
        hash.update(`${line}\n`)
        if (line[0] === '-') hunks[hunks.length - 1].before.push(line.slice(1).replace(/\r$/, ''))
      }
    }
    close()
    return hunks
  }

  /** `tree` with one file as it is in `current`; with `id`, only that change is taken over. */
  accept(tree, current, file, id) {
    const work = async () => {
      const [old, now] = [await this.entry(tree, file), await this.entry(current, file)]
      let entry = now
      if (id) {
        const hunks = await this.hunks(tree, current, file)
        const hunk = hunks.find((h) => h.id === id)
        if (!hunk) throw moved()
        if (old && now && hunks.length > 1) {
          const blob = (e) => this.run(['cat-file', 'blob', e.id], { buffer: true })
          const data = splice(await blob(old), hunk.oldStart, hunk.oldCount, await blob(now), hunk.start, hunk.count)
          entry = { mode: old.mode, id: (await this.run(['hash-object', '-w', '--stdin'], { input: data })).trim() }
        }
      }
      // Another window may accept something here at the same time.
      const index = path.join(this.store, `accept-index-${process.pid}`)
      const env = { ...this.env, GIT_INDEX_FILE: index }
      try {
        await this.run(['read-tree', tree], { env })
        if (entry) await this.run(['update-index', '--add', '--replace', '--cacheinfo', entry.mode, entry.id, file], { env })
        else await this.run(['update-index', '--force-remove', '--', file], { env })
        return (await this.run(['write-tree'], { env })).trim()
      } finally {
        fs.rmSync(index, { force: true })
      }
    }
    const result = this.queue.then(work)
    this.queue = result.catch(() => {})
    return result
  }

  /** Makes sure these files are on disk as they are in `current`. Returns a check for just before one is written. */
  async hold(current, files) {
    const stamps = new Map()
    for (const file of files) stamps.set(file, await stamp(path.join(this.root, file)))
    const now = await this.changes(current, await this.snapshot())
    if (now.some((f) => stamps.has(f.path))) throw moved()
    return async (file) => {
      if ((await stamp(path.join(this.root, file))) !== stamps.get(file)) throw moved()
    }
  }

  /** Puts one change in the file on disk back as it was in `tree`. */
  async revert(tree, current, file, id) {
    const check = await this.hold(current, [file])
    const hunks = await this.hunks(tree, current, file)
    const hunk = hunks.find((h) => h.id === id)
    if (!hunk) throw moved()
    const old = await this.read(tree, file)
    const target = path.join(this.root, file)
    if (!old || hunks.length === 1) {
      const write = await this.restoring(tree, file)
      await check(file)
      return write()
    }
    const [stored, now] = [await this.run(['cat-file', 'blob', `${tree}:${file}`], { buffer: true }), await this.read(current, file)]
    const disk = await fs.promises.readFile(target)
    // The file may have been written again since, or be stored in another form than on disk.
    const bare = (data) => data.toString('latin1').replace(/\r\n/g, '\n')
    if (bare(now) !== bare(disk) || lines(stored).length !== lines(old).length) throw moved()
    // Git for Windows would hand out CRLF; a file that has none on disk stays that way.
    const source = disk.includes('\r\n') ? old : stored
    await check(file)
    await fs.promises.writeFile(target, splice(disk, hunk.start, hunk.count, source, hunk.oldStart, hunk.oldCount))
  }

  /** Files whose path ends this way. */
  async endingWith(tail) {
    return (await this.run(['ls-files', '-z', '--full-name', '--', `:(top,glob)**/${tail.replace(/[\\*?[\]]/g, '\\$&')}`])).split('\0').filter(Boolean)
  }

  /** Null only when Git read the tree and the file is not in it; undoing deletes such files. */
  async entry(tree, file) {
    const line = await this.run(['ls-tree', '-z', tree, '--', `:(literal,top)${file}`])
    if (!line) return null
    const m = /^(\d+) (\w+) ([0-9a-f]+)\t/.exec(line)
    if (!m) throw new Error(`Unreadable reply from Git for ${file}`)
    return { mode: m[1], type: m[2], id: m[3] }
  }

  /** A file as it was, with the line endings it has on disk; null when it did not exist. */
  async read(tree, file) {
    const entry = await this.entry(tree, file)
    if (!entry || entry.type !== 'blob') return null
    return this.run(['cat-file', '--filters', `${tree}:${file}`], { buffer: true })
  }

  async restore(tree, file) {
    await (await this.restoring(tree, file))()
  }

  /** Reads all that restoring a file takes; the disk is only touched by the function returned. */
  async restoring(tree, file) {
    const target = path.resolve(this.root, file)
    if (!target.startsWith(this.root + path.sep)) throw new Error('Path is outside the folder')
    const entry = await this.entry(tree, file)
    if (!entry) return () => fs.promises.rm(target, { force: true })
    if (entry.type !== 'blob' || entry.mode === '120000') throw new Error(`Cannot restore ${file}: not a regular file`)
    const data = await this.read(tree, file)
    return async () => {
      await fs.promises.mkdir(path.dirname(target), { recursive: true })
      // Writing through a link would change the file it points to.
      const now = await fs.promises.lstat(target).catch(() => null)
      if (now && now.isSymbolicLink()) await fs.promises.rm(target)
      await fs.promises.writeFile(target, data)
      if (entry.mode === '100755' && process.platform !== 'win32') await fs.promises.chmod(target, 0o755)
    }
  }

  patch(base, current) {
    return this.run(['diff-tree', '-r', '-p', '--binary', '--full-index', '--no-renames', '--no-ext-diff', '--no-textconv', base, current], { buffer: true })
  }
}

/** A sibling folder keeps the copy out of the project's own file tree and search. */
async function createWorktree(root, name) {
  try {
    await git(['rev-parse', '--verify', 'HEAD'], { cwd: root })
  } catch (error) {
    throw error.code === 'no_git' ? error : Object.assign(new Error('The repository has no commits yet'), { code: 'no_commit' })
  }
  const dir = path.join(path.dirname(root), `${path.basename(root)}-worktrees`, name)
  const branch = `agent/${name}`
  await git(['worktree', 'add', '-b', branch, dir, 'HEAD'], { cwd: root, timeout: 300000 })
  return { dir, branch, main: root }
}

async function removeWorktree({ dir, branch, main }) {
  if (fs.existsSync(dir)) await git(['worktree', 'remove', '--force', dir], { cwd: main, timeout: 300000 })
  else await git(['worktree', 'prune'], { cwd: main })
  await git(['branch', '-D', branch], { cwd: main }).catch(() => {})
}

/** All or nothing: checked first, then written as ordinary uncommitted changes. */
async function applyPatch(root, patch) {
  if (!patch.length) return
  try {
    await git(['apply', '--check', '--whitespace=nowarn', '-'], { cwd: root, input: patch })
  } catch (error) {
    throw Object.assign(new Error(error.message), { code: 'conflict' })
  }
  await git(['apply', '--whitespace=nowarn', '-'], { cwd: root, input: patch })
}

module.exports = { EMPTY_TREE, git, repoRoot, Tracker, createWorktree, removeWorktree, applyPatch }
