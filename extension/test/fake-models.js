'use strict'
// Local stand-ins for the model services, so the real Codex program can be tested without an account.
const http = require('http')

function reply(res, events) {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
  res.end()
}

function codex(body, n) {
  const last = body.input[body.input.length - 1]
  const text = JSON.stringify(last)
  const id = `resp_${n}`
  const events = [{ type: 'response.created', response: { id } }]
  if (last.type === 'message' && text.includes('MAKEFILE')) {
    // PowerShell has no heredoc, so Windows writes the file with a plain command.
    const cmd = process.platform === 'win32' ? "Set-Content -Path hello.py -Value \"print('hi')`nprint('two')\"" : "apply_patch <<'EOF'\n*** Begin Patch\n*** Add File: hello.py\n+print('hi')\n+print('two')\n*** End Patch\nEOF"
    events.push({ type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', id: `fc_${n}`, call_id: `call_${n}`, name: 'exec_command', arguments: JSON.stringify({ cmd }) } })
  } else {
    const item = { type: 'message', id: `m_${n}`, role: 'assistant', content: [] }
    events.push({ type: 'response.output_item.added', output_index: 0, item })
    for (const delta of ['Codex ', '**done**']) events.push({ type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta })
    events.push({ type: 'response.output_item.done', output_index: 0, item: { ...item, content: [{ type: 'output_text', text: 'Codex **done**' }] } })
  }
  events.push({ type: 'response.completed', response: { id, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: null, output_tokens_details: null } } })
  return events
}

function startModels() {
  let n = 0
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (d) => (raw += d)).on('end', () => {
      const body = raw ? JSON.parse(raw) : {}
      n++
      const respond = () => {
        if (/\/responses(\?|$)/.test(req.url)) return reply(res, codex(body, n))
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ input_tokens: 5, data: [], models: [] }))
      }
      // A real agent thinks on for a while after an edit.
      setTimeout(respond, raw.includes('call_output') ? 2500 : 0)
    })
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections(); server.close() } })))
}

module.exports = { startModels }
