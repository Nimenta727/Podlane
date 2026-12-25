'use strict'
// Undoing never touches what the person did not agree to, and windows stay out of each other's way.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')
const { Live } = require('../lib/live')
const { Tracker } = require('../lib/git')

const MISSING = '1234567890123456789012345678901234567890'

function setup(t) {
  const top = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'podlane safe ')))
  const lives = []
  let rows = []
  const server = { call: async () => ({ worktrees: rows }) }
  t.after(async () => {
    // A last look at a folder may still be running.
    for (const live of lives) for (const space of live.spaces.values()) await space.busy
    fs.rmSync(top, { recursive: true, force: true, maxRetries: 5 })
  })
  const git = (dir, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, stdio: 'pipe' })
  return {
    top, git,
    repo(name) {
      const dir = path.join(top, name)
      fs.mkdirSync(dir)
      git(dir, 'init', '-qb', 'main')
      git(dir, 'config', 'core.autocrlf', 'false')
      fs.writeFileSync(path.join(dir, 'one.txt'), 'start\n')
      git(dir, 'add', '.')
      git(dir, 'commit', '-qm', 'x')
      return dir
    },
    window() {
      const live = new Live(server, path.join(top, 'store'))
      live.on('log', (text) => assert.fail(text))
      lives.push(live)
      return live
    },
    /** What Orca reports: [folder, repository ID, whether an agent works there]. */
    orca: (...list) => (rows = list.map(([dir, repoId, busy]) => ({ path: dir, displayName: path.basename(dir), repoId, agents: busy === undefined ? [] : [{ paneKey: dir, agentType: 'claude', state: busy ? 'working' : 'done', updatedAt: Date.now() }] })))
  }
}
const has = (dir, name) => fs.existsSync(path.join(dir, name))
const text = (dir, name = 'one.txt') => fs.readFileSync(path.join(dir, name), 'utf8')
const put = (dir, name, content) => fs.writeFileSync(path.join(dir, name), content)

/** One window on one repository, where an agent has just changed one.txt and is done. */
async function changed(t) {
  const s = setup(t)
  const dir = s.repo('a')
  const live = s.window()
  await live.setFolders([dir])
  const space = live.at(dir)
  s.orca([dir, 'A', true])
  await live.poll()
  await space.busy
  put(dir, 'one.txt', 'agent\n')
  await live.refresh(space)
  s.orca([dir, 'A', false])
  await live.poll()
  await space.busy
  return { ...s, dir, live, space }
}

test('a snapshot that cannot be read deletes nothing', async (t) => {
  const s = setup(t)
  const dir = s.repo('a')
  const tracker = await new Tracker(dir, path.join(s.top, 'store')).init()
  const tree = await tracker.snapshot()
  await assert.rejects(tracker.restore(MISSING, 'one.txt'))
  assert.equal(text(dir), 'start\n')
  put(dir, 'new.txt', 'x')
  await tracker.restore(tree, 'new.txt')
  assert.ok(!has(dir, 'new.txt'), 'a file that was not there goes')
})

test('a lost snapshot stops an undo before the first file, and the marks stay', async (t) => {
  const { dir, live, space } = await changed(t)
  put(dir, 'two.txt', 'agent\n')
  await live.refresh(space)
  await live.record(space, ({ marks }) => (marks['two.txt'] = MISSING))
  await assert.rejects(live.undo(space))
  assert.deepEqual([text(dir), text(dir, 'two.txt')], ['agent\n', 'agent\n'])
  assert.ok(live.marks[space.path]['one.txt'])
})

test('undoing everything does nothing where no agent changed anything', async (t) => {
  const s = setup(t)
  const dir = s.repo('a')
  const live = s.window()
  await live.setFolders([dir])
  const space = live.at(dir)
  put(dir, 'one.txt', 'user\n')
  put(dir, 'draft.txt', 'draft\n')
  await live.refresh(space)
  assert.equal(space.files.length, 2)
  assert.deepEqual(live.undoable(space), [])
  await live.undo(space)
  assert.deepEqual([text(dir), text(dir, 'draft.txt')], ['user\n', 'draft\n'])
})

test('once the last agent change is accepted, undoing everything does nothing', async (t) => {
  const { dir, live, space } = await changed(t)
  live.mine = () => true
  put(dir, 'draft.txt', 'draft\n')
  await live.refresh(space)
  await live.keep(space, 'one.txt')
  await live.undo(space)
  assert.deepEqual([text(dir), text(dir, 'draft.txt')], ['agent\n', 'draft\n'])
})

test('one change is not undone over newer content', async (t) => {
  const s = setup(t)
  const dir = s.repo('a')
  const tracker = await new Tracker(dir, path.join(s.top, 'store')).init()
  const before = await tracker.snapshot()
  put(dir, 'one.txt', 'agent\n')
  put(dir, 'new.txt', 'agent\n')
  const after = await tracker.snapshot()
  for (const name of ['one.txt', 'new.txt']) {
    const [{ id }] = await tracker.hunks(before, after, name)
    put(dir, name, 'newer\n')
    await assert.rejects(tracker.revert(before, after, name, id), { code: 'moved' })
    assert.equal(text(dir, name), 'newer\n')
  }
})

test('an undo covers the files that were agreed to, and none of them if one has changed since', async (t) => {
  const { dir, live, space } = await changed(t)
  const plan = live.plan(space)
  assert.deepEqual(plan.map((p) => p.path), ['one.txt'])
  put(dir, 'late.txt', 'late\n')
  await live.undo(space, plan)
  assert.deepEqual([text(dir), text(dir, 'late.txt')], ['start\n', 'late\n'])

  // What is written right after an undo counts as the person's; the agent's next change comes later.
  space.own.clear()
  put(dir, 'one.txt', 'agent\n')
  await live.refresh(space)
  const both = live.plan(space)
  assert.deepEqual(both.map((p) => p.path), ['late.txt', 'one.txt'])
  put(dir, 'one.txt', 'mine\n')
  await assert.rejects(live.undo(space, both), { code: 'moved' })
  assert.deepEqual([text(dir), text(dir, 'late.txt')], ['mine\n', 'late\n'])

  // An agent that has started again in the meantime is noticed too.
  await live.refresh(space)
  const again = live.plan(space)
  space.working = true
  await assert.rejects(live.undo(space, again), { code: 'busy' })
})

test('a window follows its own repositories and their worktrees, and lets go of closed folders', async (t) => {
  const s = setup(t)
  const [a, b] = [s.repo('a'), s.repo('b')]
  const tree = path.join(s.top, 'a-tree')
  s.git(a, 'worktree', 'add', '-q', tree)
  const live = s.window()
  const gone = []
  live.on('gone', (space) => gone.push(path.basename(space.path)))
  await live.setFolders([a])
  s.orca([a, 'A'], [tree, 'A', true], [b, 'B', true])
  await live.poll()
  assert.ok(live.at(tree).ready)
  assert.equal(live.at(b), undefined, 'another window\'s project')

  const space = live.at(a)
  await live.setFolders([b])
  assert.deepEqual(gone.sort(), ['a', 'a-tree'])
  assert.deepEqual([...live.spaces.values()].map((x) => path.basename(x.path)), ['b'])
  await assert.rejects(live.undo(space), { code: 'moved' })
  await live.setFolders([])
  assert.equal(live.spaces.size, 0)
})

test('a folder closed while it is first read is let go of', async (t) => {
  const s = setup(t)
  const live = s.window()
  const first = live.setFolders([s.repo('a')])
  await live.setFolders([])
  await first
  assert.equal(live.spaces.size, 0)
})

test('windows on different folders keep each other\'s records', async (t) => {
  const s = setup(t)
  const dirs = [s.repo('a'), s.repo('b')]
  const lives = [s.window(), s.window()]
  s.orca([dirs[0], 'A', true], [dirs[1], 'B', true])
  for (const i of [0, 1]) await lives[i].setFolders([dirs[i]])
  for (const i of [0, 1, 0]) {
    await lives[i].poll()
    await lives[i].at(dirs[i]).busy
    put(dirs[i], 'one.txt', `agent ${Math.random()}\n`)
    await lives[i].refresh(lives[i].at(dirs[i]))
  }
  s.orca()
  for (const dir of dirs) {
    const again = s.window()
    await again.setFolders([dir])
    assert.ok(again.find(path.join(dir, 'one.txt')), 'still marked')
    assert.deepEqual(again.at(dir).files.map((f) => f.path), ['one.txt'])
  }
})

test('two windows on one folder settle files in turn without losing either', async (t) => {
  const { dir, live, space, window } = await changed(t)
  space.activeAt = Date.now()
  put(dir, 'two.txt', 'agent\n')
  await live.refresh(space)
  const other = window()
  await other.setFolders([dir])
  const there = other.at(dir)
  assert.deepEqual(other.undoable(there).map((f) => f.path), ['one.txt', 'two.txt'])
  await Promise.all([live.keep(space, 'one.txt'), other.keep(there, 'two.txt')])
  for (const w of [live, other]) {
    await w.poll()
    await w.at(dir).busy
    assert.deepEqual([w.at(dir).files, w.undoable(w.at(dir))], [[], []])
  }
  const again = window()
  await again.setFolders([dir])
  assert.deepEqual(again.at(dir).files, [])
})
