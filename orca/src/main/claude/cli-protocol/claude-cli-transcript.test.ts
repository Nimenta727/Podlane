import { describe, expect, it } from 'vitest'
import { branchClaudeTranscript, claudeTitleEntry } from './claude-cli-transcript'
import type { SessionStoreEntry } from './claude-cli-types'

const S = '11111111-2222-3333-4444-555555555555'
const row = (n: number, fields: Record<string, unknown> = {}): SessionStoreEntry => ({
  type: 'user',
  uuid: `u${n}`,
  parentUuid: n > 1 ? `u${n - 1}` : null,
  sessionId: S,
  timestamp: `T${n}`,
  message: { role: 'user', content: `question ${n}` },
  ...fields
})
const branch = (
  entries: SessionStoreEntry[],
  fields: { throughEntryId?: string; title?: string } = {}
) => {
  const { sessionId, entries: all } = branchClaudeTranscript(entries, { sessionId: S, ...fields })
  const rows = all.filter((entry) => entry.forkedFrom)
  return { sessionId, all, rows, title: all.at(-1)?.customTitle }
}

it('names a conversation by its trimmed title only', () => {
  expect(claudeTitleEntry(S, ' My title ')).toMatchObject({
    type: 'custom-title',
    customTitle: 'My title'
  })
  expect(() => claudeTitleEntry(S, '  ')).toThrow('cannot be empty')
})

describe('branching a conversation', () => {
  it('gives every row an id of its own and keeps the chain', () => {
    const { sessionId, rows, all } = branch(
      [row(1), row(2, { type: 'assistant', slug: 's' }), row(3), row(4)],
      { throughEntryId: 'u3' }
    )
    expect(rows).toHaveLength(3)
    expect(rows.map((r) => r.parentUuid)).toEqual([null, rows[0]!.uuid, rows[1]!.uuid])
    expect(all.every((entry) => entry.sessionId === sessionId)).toBe(true)
    expect(JSON.stringify(rows.map((r) => r.uuid))).not.toContain('"u')
    expect(rows[1]).toMatchObject({
      timestamp: 'T2',
      requestSessionId: S,
      forkedFrom: { sessionId: S, messageUuid: 'u2' }
    })
    expect(rows[1]).not.toHaveProperty('slug')
    expect(rows[2]!.timestamp).not.toBe('T3')
  })

  it('steps over progress rows and leaves out subagents', () => {
    const { rows } = branch([
      row(1),
      row(2, { type: 'progress' }),
      row(3, { type: 'progress' }),
      row(4),
      row(5, { isSidechain: true }),
      { type: 'file-history-snapshot' }
    ])
    expect(rows.map((r) => r.parentUuid)).toEqual([null, rows[0]!.uuid])
  })

  it('moves a compaction’s own links along', () => {
    const { rows } = branch([
      row(1),
      row(2, {
        type: 'system',
        subtype: 'compact_boundary',
        parentUuid: null,
        logicalParentUuid: 'u1',
        compactMetadata: { trigger: 'auto', preservedSegment: { headUuid: 'u1', anchorUuid: 'u2' } }
      })
    ])
    expect(rows[1]).toMatchObject({
      parentUuid: null,
      logicalParentUuid: rows[0]!.uuid,
      compactMetadata: {
        trigger: 'auto',
        preservedSegment: { headUuid: rows[0]!.uuid, anchorUuid: rows[1]!.uuid }
      }
    })
  })

  it('carries replaced contents and how requests were made', () => {
    const { all } = branch([
      { type: 'api-request-route', provider: 'anthropic', credential: 'login', sessionId: S },
      row(1),
      { type: 'content-replacement', sessionId: S, replacements: [{ a: 1 }] },
      { type: 'content-replacement', sessionId: 'other', replacements: [{ b: 1 }] },
      { type: 'tools-used', tools: ['Read'], sessionId: S },
      { type: 'tools-used', tools: ['Read', 'Write'], sessionId: S }
    ])
    expect(all.filter((entry) => entry.type === 'tools-used')).toMatchObject([
      { tools: ['Read', 'Write'] }
    ])
    expect(all[0]).toMatchObject({ provider: 'anthropic', credential: 'login' })
    expect(all.find((entry) => entry.type === 'content-replacement')?.replacements).toEqual([
      { a: 1 }
    ])
  })

  it('takes the given title, else marks the old one as a fork', () => {
    const named = { type: 'custom-title', customTitle: 'old', sessionId: S }
    expect(branch([row(1), named], { title: ' new ' }).title).toBe('new')
    expect(branch([row(1), named]).title).toBe('old (fork)')
    expect(branch([row(1)]).title).toBe('question 1 (fork)')
    const command = { message: { role: 'user', content: '<command-name>/clear</command-name>' } }
    expect(branch([row(1, command), row(2)]).title).toBe('question 2 (fork)')
  })

  it('refuses a message or conversation that is not there', () => {
    expect(() => branch([row(1)], { throughEntryId: 'u9' })).toThrow('not found')
    expect(() => branch([{ type: 'mode' }])).toThrow('no messages')
  })
})
