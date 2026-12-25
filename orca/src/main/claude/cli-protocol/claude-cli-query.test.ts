import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import type { ProviderChild } from '../../provider-process/provider-child'
import { claudeCliArgs, claudeCliInitializeRequest } from './claude-cli-launch'
import { claudeCliQuery, type ClaudeCliQueryInput } from './claude-cli-query'
import type { ClaudeCliOptions, SDKUserMessage } from './claude-cli-types'

const hook = async () => ({})
const SERVERS = { s: { type: 'stdio' as const, command: 'c', env: { KEY: 'secret' } } }
const BASE = '--output-format stream-json --verbose --input-format stream-json'

// What Claude Code 2.1.357 was started with for these options when Orca still used the Agent SDK.
const LAUNCHES: [ClaudeCliOptions, string, Record<string, unknown>][] = [
  [{}, '', { systemPrompt: [''] }],
  [
    {
      includePartialMessages: true,
      systemPrompt: { type: 'preset', preset: 'claude_code' },
      settingSources: ['user', 'project', 'local'],
      supportedDialogKinds: [],
      extraArgs: { 'replay-user-messages': null, 'thinking-display': 'summarized' }
    },
    '--setting-sources=user,project,local --include-partial-messages --replay-user-messages --thinking-display summarized',
    { supportedDialogKinds: [] }
  ],
  [
    { systemPrompt: { type: 'preset', preset: 'claude_code', append: 'HI' } },
    '',
    { appendSystemPrompt: 'HI' }
  ],
  [{ settingSources: [] }, '--setting-sources=', { systemPrompt: [''] }],
  [
    { additionalDirectories: ['a', 'b'], plugins: [{ type: 'local', path: '/p' }] },
    '--add-dir=a --add-dir=b --plugin-dir=/p',
    { systemPrompt: [''] }
  ],
  [
    { model: 'm', effort: 'high', permissionMode: 'acceptEdits', settings: { a: 1 } },
    '--effort=high --model=m --permission-mode=acceptEdits --settings {"a":1}',
    { systemPrompt: [''] }
  ],
  [
    { resume: 'sess', resumeSessionAt: 'x', forkSession: true, sessionId: 'new' },
    '--resume=sess --session-id=new --fork-session --resume-session-at=x',
    { systemPrompt: [''] }
  ],
  [
    { mcpServers: SERVERS, mcpServersDelivery: 'argv' },
    `--mcp-config ${JSON.stringify({ mcpServers: SERVERS })}`,
    { systemPrompt: [''] }
  ],
  [{ mcpServers: SERVERS }, '--await-initialize', { systemPrompt: [''], mcpServers: SERVERS }],
  [
    { disallowedTools: ['A', 'B'], tools: [], strictMcpConfig: true, persistSession: false },
    '--disallowedTools=A,B --tools= --strict-mcp-config --no-session-persistence',
    { systemPrompt: [''] }
  ],
  [
    {
      promptSuggestions: true,
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [hook, hook] }], Stop: [{ hooks: [hook] }] }
    },
    '',
    {
      systemPrompt: [''],
      promptSuggestions: true,
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hookCallbackIds: ['hook_0', 'hook_1'] }],
        Stop: [{ hookCallbackIds: ['hook_2'] }]
      }
    }
  ]
]

type Line = Record<string, unknown> & { request_id: string; request?: Record<string, unknown> }

function rig(options: Partial<ClaudeCliQueryInput['options']> = {}) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const child = Object.assign(new EventEmitter(), { stdin, stdout })
  const written: Line[] = []
  let text = ''
  stdin.on('data', (chunk: Buffer) => {
    text += chunk.toString()
    const lines = text.split('\n')
    text = lines.pop() ?? ''
    written.push(...lines.map((line) => JSON.parse(line)))
  })
  const prompts: (SDKUserMessage | null)[] = []
  let wake = (): void => {}
  const query = claudeCliQuery({
    prompt: (async function* () {
      for (;;) {
        const next = prompts.shift()
        if (next === null) {
          return
        }
        if (next) {
          yield next
        } else {
          await new Promise<void>((resolve) => (wake = resolve))
        }
      }
    })(),
    options: {
      pathToClaudeCodeExecutable: '/bin/claude',
      env: {},
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a stand-in with the streams and events a conversation uses.
      spawnClaudeCodeProcess: () => child as unknown as ProviderChild,
      ...options
    }
  })
  const messages: unknown[] = []
  const over = (async () => {
    for await (const message of query) {
      messages.push(message)
    }
  })()
  over.catch(() => {})
  const say = (message: unknown): void => {
    stdout.write(`${JSON.stringify(message)}\n`)
  }
  const reply = (line: Line, response: unknown = {}): void =>
    say({
      type: 'control_response',
      response: { subtype: 'success', request_id: line.request_id, response }
    })
  const first = async (): Promise<Line> => {
    await vi.waitFor(() => expect(written.length).toBeGreaterThan(0))
    return written[0]!
  }
  return {
    query,
    child,
    stdin,
    stdout,
    written,
    messages,
    over,
    say,
    reply,
    first,
    prompt: (message: SDKUserMessage | null) => {
      prompts.push(message)
      wake()
    },
    exit: (code: number | null, signal: NodeJS.Signals | null = null) => {
      stdout.end()
      child.emit('exit', code, signal)
    }
  }
}

const HELLO: SDKUserMessage = {
  type: 'user',
  message: { role: 'user', content: 'hello' },
  parent_tool_use_id: null
}

const askFor = (id: string) => ({
  type: 'control_request',
  request_id: id,
  request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { a: 1 }, tool_use_id: `t-${id}` }
})

it('starts Claude with the flags and first request it reads for each option', () => {
  const words = (args: string): string[] => args.split(' ').sort()
  for (const [options, args, request] of LAUNCHES) {
    expect(claudeCliArgs(options, { asksPermission: false }).join(' ').split(' ').sort()).toEqual(
      words(args ? `${BASE} ${args}` : BASE)
    )
    expect(JSON.parse(JSON.stringify(claudeCliInitializeRequest(options)))).toEqual({
      subtype: 'initialize',
      ...request
    })
  }
  expect(claudeCliArgs({}, { asksPermission: true })).toContain('--permission-prompt-tool=stdio')
})

it('keeps server secrets off the command line unless told otherwise', () => {
  expect(claudeCliArgs({ mcpServers: SERVERS }, { asksPermission: false }).join()).not.toContain(
    'secret'
  )
})

describe('a conversation', () => {
  it('hands on messages in order and keeps transport lines to itself', async () => {
    const r = rig()
    r.reply(await r.first(), { models: [{ value: 'm' }] })
    r.stdout.write('a warning printed by a wrapper\n\n')
    for (const type of ['keep_alive', 'transcript_mirror', 'system', 'something_new']) {
      r.say({ type })
    }
    // A character and a line split across chunks, and a last line without its break.
    const bytes = Buffer.from('{"type":"assistant","text":"你好"}')
    r.stdout.write(bytes.subarray(0, 29))
    r.stdout.write(bytes.subarray(29))
    r.exit(0)
    await r.over
    expect(r.messages).toEqual([
      { type: 'system' },
      { type: 'something_new' },
      { type: 'assistant', text: '你好' }
    ])
    expect(await r.query.supportedModels()).toEqual([{ value: 'm' }])
    expect(r.stdin.writableEnded).toBe(true)
  })

  it('writes prompts before Claude has answered, and ends its input with them', async () => {
    const r = rig()
    r.prompt(HELLO)
    r.prompt(null)
    await vi.waitFor(() => expect(r.stdin.writableEnded).toBe(true))
    expect(r.written.slice(1)).toEqual([HELLO])
  })

  it('answers a permission request while messages wait unread', async () => {
    const r = rig({
      canUseTool: async (_tool, input) => ({ behavior: 'allow', updatedInput: input })
    })
    r.reply(await r.first())
    r.say(askFor('p1'))
    await vi.waitFor(() => expect(r.written).toHaveLength(2))
    expect(r.written[1]).toEqual({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: 'p1',
        response: { behavior: 'allow', updatedInput: { a: 1 }, toolUseID: 't-p1' }
      }
    })
    r.say({ type: 'control_request', request_id: 'p2', request: { subtype: 'new_thing' } })
    await vi.waitFor(() => expect(r.written).toHaveLength(3))
    expect(r.written[2]).toMatchObject({ response: { error_code: 'unsupported_request' } })
  })

  it('withdraws an open permission request when Claude ends', async () => {
    let withdrawn = false
    const r = rig({
      canUseTool: (_tool, _input, { signal }) =>
        new Promise((resolve) =>
          signal.addEventListener('abort', () => {
            withdrawn = true
            resolve(null)
          })
        )
    })
    r.reply(await r.first())
    r.say(askFor('p1'))
    r.exit(0)
    await r.over
    expect(withdrawn).toBe(true)
    expect(r.written).toHaveLength(1)
  })
})

describe('MCP servers sent in the first request', () => {
  it('hold the prompt until Claude has taken them', async () => {
    const r = rig({ mcpServers: SERVERS })
    r.prompt(HELLO)
    const first = await r.first()
    await new Promise((resolve) => setImmediate(resolve))
    expect(r.written).toHaveLength(1)
    r.reply(first, { mcp_servers_applied: true })
    await vi.waitFor(() => expect(r.written).toHaveLength(2))
  })

  it('end a session whose Claude ignored them, before any prompt', async () => {
    const r = rig({ mcpServers: SERVERS })
    r.prompt(HELLO)
    r.reply(await r.first(), {})
    // claude-cli-flag-support.ts reads this text and sends them as a flag next time.
    await expect(r.query.initializationResult()).rejects.toThrow(/too old to read MCP servers/)
    await vi.waitFor(() => expect(r.stdin.writableEnded).toBe(true))
    expect(r.written).toHaveLength(1)
  })
})

describe('how Claude ended', () => {
  const failed = { type: 'result', is_error: true, errors: ['boom'] }
  type Ending = [string, unknown[], [number | null, NodeJS.Signals | null], string, string]
  it.each<Ending>([
    ['a failed exit', [], [1, null], 'exited with code 1', 'process_exited_nonzero'],
    ['a signal', [], [null, 'SIGTERM'], 'signal SIGTERM', 'process_killed_by_signal'],
    ['a failed result', [failed], [1, null], 'boom', 'error_result'],
    [
      'a recovered result',
      [failed, { type: 'result' }],
      [1, null],
      'code 1',
      'process_exited_nonzero'
    ]
  ])('%s reaches the reader and open requests', async (_name, lines, exit, text, tag) => {
    const r = rig()
    r.reply(await r.first())
    const open = expect(r.query.setModel('m')).rejects.toMatchObject({ errorClass: tag })
    lines.forEach(r.say)
    r.exit(...exit)
    await expect(r.over).rejects.toMatchObject({
      message: expect.stringContaining(text),
      errorClass: tag
    })
    await open
    expect(r.messages).toHaveLength(lines.length)
    await expect(r.query.setModel('m')).rejects.toThrow('Query closed before response received')
  })

  it('a clean exit closes open requests without a failure', async () => {
    const r = rig()
    await r.first()
    r.exit(0)
    await r.over
    await expect(r.query.initializationResult()).rejects.toThrow('Query closed')
  })

  it('waits for the last output when the exit is seen first', async () => {
    const r = rig()
    r.reply(await r.first())
    r.child.emit('exit', 0, null)
    r.say({ type: 'result' })
    r.stdout.end()
    await r.over
    expect(r.messages).toEqual([{ type: 'result' }])
  })

  it.each([
    ['ENOENT', 'executable_not_found'],
    ['EMFILE', 'process_error']
  ])('a launch that failed with %s says so', async (code, errorClass) => {
    const r = rig()
    r.child.emit('error', Object.assign(new Error(`spawn ${code}`), { code }))
    await expect(r.over).rejects.toMatchObject({ errorClass, code })
    await expect(r.query.initializationResult()).rejects.toMatchObject({ errorClass })
  })
})
