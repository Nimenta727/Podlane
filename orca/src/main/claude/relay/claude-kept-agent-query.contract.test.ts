import { expect, it, vi } from 'vitest'
import {
  ClaudeControlRequestTimeoutError,
  createClaudeControlSurface
} from '../sdk-transport/claude-agent-sdk-control-requests'
import { ClaudeKeptAgentQuery } from './claude-kept-agent-query'

type Line = Record<string, unknown> & { request_id?: string; request?: Record<string, unknown> }

/** The kept-agent query, answering each request it writes with `success`. */
function keptRig() {
  const written: Line[] = []
  const kept: ClaudeKeptAgentQuery = new ClaudeKeptAgentQuery(async (text) => {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the kept query's own wire lines.
    const line = JSON.parse(text) as Line
    written.push(line)
    queueMicrotask(() =>
      kept.observe({
        type: 'control_response',
        response: { subtype: 'success', request_id: line.request_id, response: {} }
      })
    )
  }, {})
  return { kept, written }
}

it('retires only the expired kept control request when replies arrive late', async () => {
  vi.useFakeTimers()
  const written: Line[] = []
  const query = new ClaudeKeptAgentQuery(async (text) => {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the kept query's own wire lines.
    written.push(JSON.parse(text) as Line)
  }, {})
  const controls = createClaudeControlSurface(query)
  const expired = expect(
    controls.setPermissionMode('plan', { timeoutMs: 10 })
  ).rejects.toBeInstanceOf(ClaudeControlRequestTimeoutError)
  const live = controls.setPermissionMode('acceptEdits', { timeoutMs: 100 })
  try {
    await vi.advanceTimersByTimeAsync(10)
    await expired

    const reply = (line: Line) => ({
      type: 'control_response',
      response: { request_id: line.request_id, subtype: 'success' }
    })
    expect(written).toHaveLength(2)
    const [oldReply, liveReply] = written.map(reply)
    const expiredStillMatched = query.answers(JSON.stringify(oldReply))
    expect(query.observe(oldReply)).toBe(true)
    expect(query.answers(JSON.stringify(liveReply))).toBe(true)
    expect(query.observe(liveReply)).toBe(true)
    await live
    expect(expiredStillMatched).toBe(false)
  } finally {
    query.close()
    await live.catch(() => {})
    vi.useRealTimers()
  }
})

// Each call the chat makes on a running Claude, with the request Claude Code reads for it.
const CALLS: [Record<string, unknown>, (query: ClaudeKeptAgentQuery) => Promise<unknown>][] = [
  [{ subtype: 'interrupt' }, (q) => q.interrupt()],
  [{ subtype: 'interrupt', cancel_queued: true }, (q) => q.interrupt({ cancelQueued: true })],
  [{ subtype: 'set_model', model: 'claude-opus-5-5' }, (q) => q.setModel('claude-opus-5-5')],
  [{ subtype: 'set_model' }, (q) => q.setModel(undefined)],
  [{ subtype: 'set_permission_mode', mode: 'plan' }, (q) => q.setPermissionMode('plan')],
  [
    { subtype: 'apply_flag_settings', settings: { fastMode: true } },
    (q) => q.applyFlagSettings({ fastMode: true })
  ],
  [{ subtype: 'stop_task', task_id: 'task-1' }, (q) => q.stopTask('task-1')],
  [{ subtype: 'background_tasks', tool_use_id: 'toolu-1' }, (q) => q.backgroundTasks('toolu-1')],
  [{ subtype: 'mcp_status' }, (q) => q.mcpServerStatus()],
  [
    { subtype: 'mcp_read_resource', serverName: 'srv', uri: 'ui://srv/app.html' },
    (q) => q.readMcpResource('srv', 'ui://srv/app.html')
  ],
  [
    { subtype: 'get_context_usage', detail: 'summary' },
    (q) => q.getContextUsage({ detail: 'summary' })
  ],
  [{ subtype: 'mcp_reconnect', serverName: 'srv' }, (q) => q.reconnectMcpServer('srv')],
  [
    { subtype: 'mcp_toggle', serverName: 'srv', enabled: false },
    (q) => q.toggleMcpServer('srv', false)
  ],
  [{ subtype: 'mcp_authenticate', serverName: 'srv' }, (q) => q.mcpAuthenticate('srv')],
  [
    { subtype: 'mcp_oauth_callback_url', serverName: 'srv', callbackUrl: 'http://127.0.0.1/cb' },
    (q) => q.mcpSubmitOAuthCallbackUrl('srv', 'http://127.0.0.1/cb')
  ],
  [
    { subtype: 'rename_session', title: 'Title', source: 'host', session_id: 'sess-1' },
    (q) => q.renameSession('Title', 'sess-1')
  ],
  [
    { subtype: 'set_prompt_suggestions_paused', paused: true },
    (q) => q.setPromptSuggestionsPaused(true)
  ],
  [{ subtype: 'get_settings' }, (q) => q.getSettings()],
  [
    { subtype: 'cancel_async_message', message_uuid: 'uuid-1' },
    (q) => q.cancelAsyncMessage('uuid-1')
  ]
]

it('writes every control request in the shape Claude Code reads', async () => {
  const { kept, written } = keptRig()
  for (const [request, call] of CALLS) {
    written.length = 0
    await call(kept)
    expect(written).toEqual([
      { type: 'control_request', request_id: expect.stringMatching(/./), request }
    ])
  }
})
