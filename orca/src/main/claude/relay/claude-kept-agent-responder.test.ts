import { describe, expect, it } from 'vitest'
import { claudeCliInitializeRequest } from '../cli-protocol/claude-cli-launch'
import type { ClaudeCliOptions, HookCallback } from '../cli-protocol/claude-cli-types'
import { ClaudeKeptAgentResponder, claudeHookCallbacksById } from './claude-kept-agent-responder'
import { CLAUDE_AGENT_ENDED_ABORT } from '../claude-agent-ended-abort'

const settle = () => new Promise((resolve) => setImmediate(resolve))

function named(name: string): HookCallback {
  const callback: HookCallback = async () => ({ systemMessage: name })
  return callback
}

describe('ClaudeKeptAgentResponder', () => {
  it('names each hook callback with the id it was given at launch', async () => {
    const hooks: ClaudeCliOptions['hooks'] = {
      PreToolUse: [{ hooks: [named('pre-a'), named('pre-b')] }, { hooks: [named('pre-c')] }],
      PostToolUse: [{ hooks: [named('post-a')] }]
    }
    const byId = claudeHookCallbacksById(hooks)
    const ids = [...JSON.stringify(claudeCliInitializeRequest({ hooks })).matchAll(/hook_\d+/g)]
    const resolved = ids.map(async ([id]) => {
      const callback = byId.get(id)
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: these callbacks ignore their arguments.
      const output = await callback?.({} as never, undefined, {
        signal: new AbortController().signal
      })
      return output && 'systemMessage' in output ? output.systemMessage : undefined
    })
    expect(await Promise.all(resolved)).toEqual(['pre-a', 'pre-b', 'pre-c', 'post-a'])
  })

  it('answers an approval in the wire shape, and a cancelled one not at all', async () => {
    const lines: string[] = []
    const answers: ((allow: boolean) => void)[] = []
    const responder = new ClaudeKeptAgentResponder(
      {
        canUseTool: (_tool, input) =>
          new Promise((resolve) =>
            answers.push((allow) =>
              resolve(
                allow
                  ? { behavior: 'allow', updatedInput: input }
                  : { behavior: 'deny', message: 'no' }
              )
            )
          )
      },
      undefined,
      (line) => lines.push(line)
    )
    const ask = (id: string) => ({
      type: 'control_request',
      request_id: id,
      request: {
        subtype: 'can_use_tool',
        tool_name: 'Bash',
        input: { command: 'ls' },
        tool_use_id: `tu-${id}`
      }
    })
    expect(responder.observe(ask('r1'))).toBe(true)
    // A held request re-sent on reattach is the same request, asked once.
    expect(responder.observe(ask('r1'))).toBe(true)
    responder.observe(ask('r2'))
    responder.observe({ type: 'control_cancel_request', request_id: 'r2' })
    expect(answers).toHaveLength(2)
    answers[1](true)
    answers[0](true)
    await settle()
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      {
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: 'r1',
          response: { behavior: 'allow', updatedInput: { command: 'ls' }, toolUseID: 'tu-r1' }
        }
      }
    ])
    expect(responder.observe({ type: 'assistant' })).toBe(false)
  })

  it('tells a request the agent ended apart from one Claude withdrew', () => {
    const signals: AbortSignal[] = []
    const responder = new ClaudeKeptAgentResponder(
      {
        canUseTool: (_tool, _input, { signal }) => {
          signals.push(signal)
          return new Promise(() => {})
        }
      },
      undefined,
      () => {}
    )
    const ask = (id: string) => ({
      type: 'control_request',
      request_id: id,
      request: { subtype: 'can_use_tool', tool_name: 'Bash', input: {}, tool_use_id: `tu-${id}` }
    })
    responder.observe(ask('withdrawn'))
    responder.observe(ask('ended'))
    responder.observe({ type: 'control_cancel_request', request_id: 'withdrawn' })
    responder.dispose()
    expect(signals.map((signal) => signal.reason === CLAUDE_AGENT_ENDED_ABORT)).toEqual([
      false,
      true
    ])
  })

  it('routes MCP elicitations to onElicitation and declines unknown modes or missing handlers', async () => {
    const lines: string[] = []
    const asked: unknown[] = []
    const req = (id: string, mode = 'form') => ({
      type: 'control_request',
      request_id: id,
      request: { subtype: 'elicitation', mcp_server_name: 'deploy', message: 'OK?', mode }
    })
    const write = (line: string) => lines.push(line)
    const onElicitation = async (r: unknown) => (asked.push(r), { action: 'accept' as const })
    const responder = new ClaudeKeptAgentResponder({ onElicitation }, undefined, write)
    responder.observe(req('r1'))
    responder.observe(req('r3', 'future_mode'))
    new ClaudeKeptAgentResponder({}, undefined, write).observe(req('r2'))
    await settle()
    expect(asked).toEqual([{ serverName: 'deploy', message: 'OK?', mode: 'form' }])
    const replies = Object.fromEntries(
      lines.map((l) => [JSON.parse(l).response.request_id, JSON.parse(l).response.response])
    )
    expect(replies).toEqual({
      r1: { action: 'accept' },
      r2: { action: 'decline' },
      r3: { action: 'decline' }
    })
  })
})
