import { once } from 'node:events'
import { mainChain } from './claude-transcript-tail'
import { branchClaudeTranscript } from '../cli-protocol/claude-cli-transcript'
import type { SessionStoreEntry } from '../cli-protocol/claude-cli-types'
import { createReadStream } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { parentPort, workerData } from 'node:worker_threads'

import { publishClaudeConversationTranscript } from './claude-conversation-transcript-publication'
import { AgentConversationCopyError } from '../../native-chat/conversation-adoption/agent-conversation-copy-error'
import {
  claudeConversationForkBoundary,
  isClaudeConversationEntry,
  type ClaudeForkCheckpoint
} from './claude-conversation-fork-boundary'
import {
  installWorkerSendLedger,
  signalHostedUtilityWorkerLoaded
} from '../../worker-threads/worker-send-ledger'

installWorkerSendLedger('orca-claude-rewind-transcript')

export type ClaudeConversationForkWork = {
  sourcePath: string
  sourceSessionId: string
  throughEntryId?: string
  checkpoint?: ClaudeForkCheckpoint
  destinationDirectory: string
  temporaryPath: string
  title?: string
}

async function fork(input: ClaudeConversationForkWork) {
  const entries: SessionStoreEntry[] = []
  const stream = createReadStream(input.sourcePath)
  try {
    for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
      try {
        const value = JSON.parse(line)
        if (value && typeof value.type === 'string') {
          entries.push(value)
        }
      } catch {
        // Ignore a crash-torn line, as the native reader does.
      }
    }
  } finally {
    stream.destroy()
  }
  const throughEntryId = input.checkpoint
    ? claudeConversationForkBoundary(entries, input.checkpoint)
    : input.throughEntryId
  const branch = branchClaudeTranscript(entries, {
    sessionId: input.sourceSessionId,
    ...(throughEntryId === undefined ? {} : { throughEntryId }),
    ...(input.title ? { title: input.title } : {})
  })
  const resumeCursor = branch.entries.findLast(
    (entry) => entry.type === 'assistant' || entry.type === 'user'
  )?.uuid
  if (!resumeCursor) {
    return null
  }
  // Forked compaction boundaries get new uuids too; covered, catch-up does not redraw them.
  const coverage = branch.entries.flatMap((entry) =>
    isClaudeConversationEntry(entry)
      ? [entry.uuid]
      : entry.type === 'system' &&
          entry.subtype === 'compact_boundary' &&
          typeof entry.uuid === 'string'
        ? [entry.uuid]
        : []
  )
  const filePath = join(input.destinationDirectory, `${branch.sessionId}.jsonl`)
  await mkdir(input.destinationDirectory, { recursive: true })
  await publishClaudeConversationTranscript(input.temporaryPath, filePath, branch.entries)
  return {
    sessionId: branch.sessionId,
    resumeCursor,
    coverage: { unit: 'claude-entry' as const, ids: coverage },
    filePath
  }
}

async function recover(filePath: string) {
  const rows: Record<string, unknown>[] = []
  const stream = createReadStream(filePath)
  try {
    for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
      try {
        const value = JSON.parse(line)
        if (
          value &&
          typeof value.uuid === 'string' &&
          value.isSidechain !== true &&
          value.parent_tool_use_id == null
        ) {
          rows.push(value)
        }
      } catch {
        /* A torn line is left for the next read. */
      }
    }
  } finally {
    stream.destroy()
  }
  const chain = mainChain(rows, '').rows
  for (let index = 0; index < chain.length; index += 128) {
    const ack = once(parentPort!, 'message')
    parentPort?.postMessage({ rows: chain.slice(index, index + 128) })
    await ack
  }
  return null
}

signalHostedUtilityWorkerLoaded()
;(workerData.kind === 'recover' ? recover(workerData.filePath) : fork(workerData)).then(
  (result) => parentPort?.postMessage({ result }),
  (error) =>
    parentPort?.postMessage({
      error: error instanceof Error ? error.message : String(error),
      copyError: error instanceof AgentConversationCopyError
    })
)
