// Podlane: what naming and branching a conversation write to Claude Code's saved conversations.
import { randomUUID } from 'node:crypto'
import type { SessionStoreEntry } from './claude-cli-types'

const FIRST_PROMPT_TITLE_CHARS = 200
/** What Claude Code writes as the person's words: commands, their output, a stop. */
const NOT_TYPED = /^(?:<[a-z][\w-]*>|\[Request interrupted by user)/
/** Rows that make up the conversation; the rest describe it. */
const CONVERSATION_TYPES = new Set(['user', 'assistant', 'attachment', 'system', 'progress'])
/** Fields that tie a row to the conversation it came from. */
const SOURCE_ONLY_FIELDS = [
  'teamName',
  'agentName',
  'slug',
  'sourceToolAssistantUUID',
  'turnAttributionKey'
] as const
/** Rows about the whole conversation whose latest word still holds in a branch. */
const CARRIED_TYPES = ['atis-latch', 'tools-used'] as const

type Row = SessionStoreEntry & { uuid: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function claudeTitleEntry(sessionId: string, title: string): SessionStoreEntry {
  const customTitle = title.trim()
  if (!customTitle) {
    throw new Error('A conversation name cannot be empty')
  }
  return {
    type: 'custom-title',
    customTitle,
    sessionId,
    uuid: randomUUID(),
    timestamp: new Date().toISOString()
  }
}

function promptText(entry: SessionStoreEntry): string {
  const content = isRecord(entry.message) ? entry.message.content : undefined
  const text = Array.isArray(content)
    ? content
        .flatMap((part) =>
          isRecord(part) && part.type === 'text' && typeof part.text === 'string' ? [part.text] : []
        )
        .join(' ')
    : typeof content === 'string'
      ? content
      : ''
  return text.replace(/\s+/g, ' ').trim()
}

function branchTitle(entries: readonly SessionStoreEntry[]): string {
  const last = (type: string, field: string): string | undefined => {
    const value = entries.findLast((entry) => entry.type === type && entry[field])?.[field]
    return typeof value === 'string' ? value : undefined
  }
  const firstPrompt = (): string | undefined => {
    const text = entries
      .filter(
        (entry) => entry.type === 'user' && entry.isMeta !== true && entry.isCompactSummary !== true
      )
      .map(promptText)
      .find((prompt) => prompt && !NOT_TYPED.test(prompt))
    return text && text.length > FIRST_PROMPT_TITLE_CHARS
      ? `${text.slice(0, FIRST_PROMPT_TITLE_CHARS).trimEnd()}…`
      : text
  }
  const title =
    last('custom-title', 'customTitle') ??
    last('ai-title', 'aiTitle') ??
    firstPrompt() ??
    'Forked session'
  return `${title} (fork)`
}

/**
 * A new conversation holding `entries` up to and including `throughEntryId` (all without it). Every row gets
 * an id of its own, so Claude never takes the two conversations for one.
 */
export function branchClaudeTranscript(
  entries: readonly SessionStoreEntry[],
  source: { sessionId: string; throughEntryId?: string; title?: string }
): { sessionId: string; entries: SessionStoreEntry[] } {
  // Subagents' own rows belong to files of their own.
  const conversation = entries.filter(
    (entry): entry is Row =>
      typeof entry.uuid === 'string' &&
      CONVERSATION_TYPES.has(entry.type) &&
      entry.isSidechain !== true
  )
  let rows = conversation
  if (source.throughEntryId !== undefined) {
    const end = conversation.findIndex((entry) => entry.uuid === source.throughEntryId)
    if (end === -1) {
      throw new Error(`Message ${source.throughEntryId} not found in session ${source.sessionId}`)
    }
    rows = conversation.slice(0, end + 1)
  }
  // Progress rows are not kept; what followed one follows whatever came before it.
  const parents = new Map(rows.map((row) => [row.uuid, row.parentUuid]))
  const kept = rows.filter((row) => row.type !== 'progress')
  if (kept.length === 0) {
    throw new Error(`Session ${source.sessionId} has no messages to fork`)
  }
  const sessionId = randomUUID()
  const now = new Date().toISOString()
  const ids = new Map(kept.map((row) => [row.uuid, randomUUID()]))
  const renamed = (uuid: unknown): string | null =>
    typeof uuid === 'string' ? (ids.get(uuid) ?? null) : null
  const parentOf = (row: Row): string | null => {
    const seen = new Set<unknown>()
    let parent = row.parentUuid
    while (typeof parent === 'string' && !ids.has(parent) && !seen.has(parent)) {
      seen.add(parent)
      parent = parents.get(parent)
    }
    return renamed(parent)
  }

  const branched = kept.map((row, index): SessionStoreEntry => {
    const copy: SessionStoreEntry = {
      ...row,
      uuid: ids.get(row.uuid),
      parentUuid: parentOf(row),
      sessionId,
      // Conversations are listed by their last row's time, and this one is from now.
      timestamp: index === kept.length - 1 ? now : row.timestamp,
      isSidechain: false,
      forkedFrom: { sessionId: source.sessionId, messageUuid: row.uuid }
    }
    for (const field of SOURCE_ONLY_FIELDS) {
      delete copy[field]
    }
    if ('logicalParentUuid' in row) {
      copy.logicalParentUuid = renamed(row.logicalParentUuid)
    }
    if (row.type === 'assistant') {
      copy.requestSessionId = row.requestSessionId ?? source.sessionId
    }
    const compaction = isRecord(row.compactMetadata) ? row.compactMetadata : null
    if (compaction && isRecord(compaction.preservedSegment)) {
      copy.compactMetadata = {
        ...compaction,
        preservedSegment: Object.fromEntries(
          Object.entries(compaction.preservedSegment).map(([key, value]) => [
            key,
            typeof value === 'string' ? (ids.get(value) ?? value) : value
          ])
        )
      }
    }
    return copy
  })

  const replacements = entries.flatMap((entry) =>
    entry.type === 'content-replacement' &&
    entry.sessionId === source.sessionId &&
    Array.isArray(entry.replacements)
      ? entry.replacements
      : []
  )
  // Each way its requests were made, once.
  const routes = new Map(
    entries
      .filter((entry) => entry.type === 'api-request-route')
      .map(({ type, provider, credential }) => [
        JSON.stringify([provider, credential]),
        { type, provider, credential, sessionId }
      ])
  )
  const carried = CARRIED_TYPES.flatMap((type) => {
    const latest = entries.findLast((entry) => entry.type === type)
    return latest ? [{ ...latest, sessionId }] : []
  })
  return {
    sessionId,
    entries: [
      ...(routes.size > 0
        ? routes.values()
        : [
            {
              type: 'api-request-route',
              provider: 'unrecorded',
              credential: 'unrecorded',
              sessionId
            }
          ]),
      ...branched,
      ...(replacements.length > 0
        ? [
            {
              type: 'content-replacement',
              sessionId,
              replacements,
              uuid: randomUUID(),
              timestamp: now
            }
          ]
        : []),
      ...carried,
      claudeTitleEntry(sessionId, source.title?.trim() || branchTitle(entries))
    ]
  }
}
