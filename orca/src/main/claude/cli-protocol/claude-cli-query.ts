// Podlane: one conversation with a `claude` this app starts, spoken in Claude Code's own stream-json lines.
// It stands where Orca used Anthropic's Agent SDK. The requests and answers are shared with the agents that
// Orca reattaches to (claude-kept-agent-*).
import { StringDecoder } from 'node:string_decoder'
import type { ProviderChild } from '../../provider-process/provider-child'
import { ClaudeKeptAgentQuery } from '../relay/claude-kept-agent-query'
import { ClaudeKeptAgentResponder } from '../relay/claude-kept-agent-responder'
import {
  claudeCliArgs,
  claudeCliInitializeRequest,
  claudeCliSendsServersFirst,
  claudeCliSpawn
} from './claude-cli-launch'
import type {
  CanUseTool,
  ClaudeCliOptions,
  ClaudeCliSpawn,
  OnElicitation,
  OnUserDialog,
  SDKUserMessage
} from './claude-cli-types'

export type ClaudeCliQueryInput = {
  /** Stays open for as long as the chat does; its end closes Claude's input. */
  prompt: AsyncIterable<SDKUserMessage>
  options: ClaudeCliOptions & {
    pathToClaudeCodeExecutable: string
    cwd?: string
    env: Record<string, string | undefined>
    spawnClaudeCodeProcess: (
      spawn: ClaudeCliSpawn
    ) => Pick<ProviderChild, 'stdin' | 'stdout' | 'on'>
    canUseTool?: CanUseTool
    onUserDialog?: OnUserDialog
    onElicitation?: OnElicitation
  }
}

export type ClaudeCliQuery = ClaudeKeptAgentQuery & AsyncIterable<unknown>

/** Lines that carry no message for the chat. */
const TRANSPORT_TYPES = new Set(['keep_alive', 'transcript_mirror'])

/** Claude before 2.1.326 starts without the servers it was sent; it doesn't say it took them. */
const SERVERS_NOT_TAKEN =
  'This Claude Code is too old to read MCP servers over stdin, so the session was ended. Update Claude Code to 2.1.326 or newer.'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** `errorClass` tells an ended process from an answer Claude gave (claude-startup-failure.ts). */
function tagged(message: string, errorClass: string, cause?: unknown): Error {
  return Object.assign(new Error(message, cause === undefined ? {} : { cause }), { errorClass })
}

function launchError(error: NodeJS.ErrnoException, executable: string): Error {
  const missing = error.code === 'ENOENT' || error.code === 'EACCES'
  return Object.assign(
    missing
      ? tagged(`Claude Code could not be run at ${executable}`, 'executable_not_found', error)
      : tagged(`Claude Code could not be started: ${error.message}`, 'process_error', error),
    error.code === undefined ? {} : { code: error.code }
  )
}

function failedResultText(result: Record<string, unknown>): string {
  const errors = Array.isArray(result.errors) ? result.errors.filter(isString) : []
  return errors.join('; ') || (isString(result.result) ? result.result : '') || 'unknown error'
}

function isString(value: unknown): value is string {
  return typeof value === 'string'
}

/** Messages wait here for the chat while requests from Claude are answered at once. */
class MessageQueue implements AsyncIterableIterator<unknown> {
  private messages: unknown[] = []
  private head = 0
  private waiting: PromiseWithResolvers<IteratorResult<unknown>> | null = null
  private ended = false
  private failure: Error | null = null

  constructor(private readonly onReturn: () => void) {}

  push(message: unknown): void {
    if (this.ended) {
      return
    }
    if (this.waiting) {
      this.waiting.resolve({ done: false, value: message })
      this.waiting = null
    } else {
      this.messages.push(message)
    }
  }

  /** What was already read is still handed on first. */
  end(failure: Error | null): void {
    if (this.ended) {
      return
    }
    this.ended = true
    this.failure = failure
    if (this.waiting) {
      const { waiting } = this
      this.waiting = null
      this.finish().then(waiting.resolve, waiting.reject)
    }
  }

  next(): Promise<IteratorResult<unknown>> {
    if (this.head < this.messages.length) {
      const value = this.messages[this.head]
      // Released at once, so a long backlog frees its memory as it is read.
      this.messages[this.head++] = undefined
      if (this.head === this.messages.length) {
        this.messages = []
        this.head = 0
      }
      return Promise.resolve({ done: false, value })
    }
    if (this.ended) {
      return this.finish()
    }
    this.waiting ??= Promise.withResolvers<IteratorResult<unknown>>()
    return this.waiting.promise
  }

  return(): Promise<IteratorResult<unknown>> {
    this.messages = []
    this.head = 0
    this.end(null)
    this.onReturn()
    return Promise.resolve({ done: true, value: undefined })
  }

  [Symbol.asyncIterator](): this {
    return this
  }

  private finish(): Promise<IteratorResult<unknown>> {
    const { failure } = this
    // An iterator fails once and is over after that.
    this.failure = null
    return failure ? Promise.reject(failure) : Promise.resolve({ done: true, value: undefined })
  }
}

/** Starts Claude at once. Messages come from iterating; everything else through the control methods. */
export function claudeCliQuery({ prompt, options }: ClaudeCliQueryInput): ClaudeCliQuery {
  const executable = options.pathToClaudeCodeExecutable
  const child = options.spawnClaudeCodeProcess(
    claudeCliSpawn(
      executable,
      claudeCliArgs(options, { asksPermission: options.canUseTool !== undefined }),
      options
    )
  )
  const { stdin, stdout } = child
  let inputEnded = false
  const endInput = (): void => {
    if (!inputEnded) {
      inputEnded = true
      stdin.end()
    }
  }
  const write = (line: string): Promise<void> =>
    new Promise((resolve, reject) => {
      if (inputEnded || stdin.destroyed || !stdin.writable) {
        reject(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
        return
      }
      stdin.write(line, (error) => (error ? reject(error) : resolve()))
    })

  const initialization = Promise.withResolvers<unknown>()
  // Whoever needs it asks; nobody asking is no fault of its own.
  initialization.promise.catch(() => {})
  const messages = new MessageQueue(() => settle(null))
  const query = Object.assign(new ClaudeKeptAgentQuery(write, initialization.promise), {
    [Symbol.asyncIterator]: () => messages
  })
  const responder = new ClaudeKeptAgentResponder(options, options.hooks, (line) => {
    // A broken input shows on the stream itself, which the connection watches.
    void write(line).catch(() => {})
  })

  let settled = false
  /** Nothing more comes: requests under way fail with `failure`, or as closed when it ended well. */
  const settle = (failure: Error | null): void => {
    if (settled) {
      return
    }
    settled = true
    responder.dispose()
    query.close(failure ?? undefined)
    messages.end(failure)
    endInput()
  }

  let failedResult: Record<string, unknown> | null = null
  const receive = (line: string): void => {
    let message: unknown
    try {
      message = JSON.parse(line)
    } catch {
      // Not Claude's own line: a wrapper script or a runtime warning can print to stdout too.
      return
    }
    if (!isRecord(message) || responder.observe(message) || query.observe(message)) {
      return
    }
    if (isString(message.type) && TRANSPORT_TYPES.has(message.type)) {
      return
    }
    if (message.type === 'result') {
      failedResult = message.is_error === true ? message : null
    }
    messages.push(message)
  }

  // Claude's last lines can still be in the pipe when it exits, so its end is both together.
  let outputEnded = false
  let exit: { code: number | null; signal: NodeJS.Signals | null } | null = null
  const settleOnceOver = (): void => {
    if (!outputEnded || !exit) {
      return
    }
    const { code, signal } = exit
    if (signal) {
      settle(
        tagged(`Claude Code process terminated by signal ${signal}`, 'process_killed_by_signal')
      )
    } else if (code === 0 || code === null) {
      settle(null)
    } else if (failedResult) {
      settle(
        tagged(
          `Claude Code returned an error result: ${failedResultText(failedResult)}`,
          'error_result'
        )
      )
    } else {
      settle(
        Object.assign(
          tagged(`Claude Code process exited with code ${code}`, 'process_exited_nonzero'),
          { exitCode: code }
        )
      )
    }
  }

  const decoder = new StringDecoder('utf8')
  // Pieces of an unfinished line, joined once: a large tool result can arrive in very many chunks.
  let pieces: string[] = []
  const take = (text: string): void => {
    let start = 0
    for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', start)) {
      const line = pieces.join('') + text.slice(start, at)
      pieces = []
      start = at + 1
      if (!settled && line.trim()) {
        receive(line)
      }
    }
    if (start < text.length) {
      pieces.push(text.slice(start))
    }
  }
  stdout.on('data', (chunk: Buffer | string) =>
    take(typeof chunk === 'string' ? chunk : decoder.write(chunk))
  )
  const outputOver = (): void => {
    if (!outputEnded) {
      outputEnded = true
      // The last line may lack its line break.
      take(`${decoder.end()}\n`)
      settleOnceOver()
    }
  }
  stdout.on('end', outputOver)
  stdout.on('close', outputOver)
  child.on('exit', (code: number | null, signal: NodeJS.Signals | null) => {
    exit ??= { code, signal }
    settleOnceOver()
  })
  child.on('error', (error: Error) => settle(launchError(error, executable)))

  const serversFirst = claudeCliSendsServersFirst(options)
  const initialize = async (): Promise<unknown> => {
    // No deadline: Claude can wait on a slow sign-in, and its exit ends the wait.
    const { response } = await query.request(claudeCliInitializeRequest(options), null)
    if (serversFirst && !(isRecord(response) && response.mcp_servers_applied === true)) {
      throw new Error(SERVERS_NOT_TAKEN)
    }
    return response ?? {}
  }
  const ready = initialize()
  ready.then(initialization.resolve, (error: unknown) => {
    initialization.reject(error)
    // Without its servers the chat would run with tools missing, so it doesn't start at all.
    if (serversFirst) {
      endInput()
    }
  })

  void (async () => {
    if (serversFirst) {
      await ready
    }
    for await (const message of prompt) {
      await write(`${JSON.stringify(message)}\n`)
    }
    endInput()
  })().catch(() => {
    // The message's own sender hears of it from the prompt; the connection watches the stream.
  })

  return query
}
