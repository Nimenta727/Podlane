// Podlane: how a launch's options reach `claude`: as flags, and in the first request on its stdin.
import type { ClaudeCliOptions, ClaudeCliSpawn } from './claude-cli-types'

/** Servers go over stdin unless a launch asks for the command line. */
export function claudeCliSendsServersFirst(options: ClaudeCliOptions): boolean {
  return Object.keys(options.mcpServers ?? {}).length > 0 && options.mcpServersDelivery !== 'argv'
}

export function claudeCliArgs(
  options: ClaudeCliOptions,
  { asksPermission }: { asksPermission: boolean }
): string[] {
  const args = ['--output-format', 'stream-json', '--verbose', '--input-format', 'stream-json']
  // One word each, so a value that starts with a dash is never read as a flag.
  const add = (flag: string, value: string | undefined): void => {
    if (value !== undefined) {
      args.push(`--${flag}=${value}`)
    }
  }
  const mark = (flag: string, on: boolean | undefined): void => {
    if (on) {
      args.push(`--${flag}`)
    }
  }
  add('effort', options.effort)
  add('model', options.model)
  mark('await-initialize', claudeCliSendsServersFirst(options))
  if (asksPermission) {
    add('permission-prompt-tool', 'stdio')
  }
  add('resume', options.resume)
  add('session-id', options.sessionId)
  add('disallowedTools', options.disallowedTools?.join(',') || undefined)
  add('tools', options.tools?.join(','))
  if (options.mcpServersDelivery === 'argv' && Object.keys(options.mcpServers ?? {}).length > 0) {
    args.push('--mcp-config', JSON.stringify({ mcpServers: options.mcpServers }))
  }
  add('setting-sources', options.settingSources?.join(','))
  mark('strict-mcp-config', options.strictMcpConfig)
  add('permission-mode', options.permissionMode)
  mark('allow-dangerously-skip-permissions', options.allowDangerouslySkipPermissions)
  mark('include-partial-messages', options.includePartialMessages)
  for (const directory of options.additionalDirectories ?? []) {
    add('add-dir', directory)
  }
  for (const plugin of options.plugins ?? []) {
    add('plugin-dir', plugin.path)
  }
  mark('fork-session', options.forkSession)
  add('resume-session-at', options.resumeSessionAt)
  mark('no-session-persistence', options.persistSession === false)
  if (options.settings !== undefined) {
    const { settings } = options
    args.push('--settings', typeof settings === 'string' ? settings : JSON.stringify(settings))
  }
  for (const [flag, value] of Object.entries(options.extraArgs ?? {})) {
    args.push(`--${flag}`, ...(value === null ? [] : [value]))
  }
  return args
}

/** A script is run by the runtime this app runs on; anything else is a program of its own. */
export function claudeCliSpawn(
  executable: string,
  args: string[],
  { cwd, env }: { cwd?: string; env: Record<string, string | undefined> }
): ClaudeCliSpawn {
  const script = /\.(?:js|mjs|ts|tsx|jsx)$/.test(executable)
  return {
    command: script ? (process.versions.bun ? 'bun' : 'node') : executable,
    args: script ? [executable, ...args] : args,
    ...(cwd === undefined ? {} : { cwd }),
    env: {
      ...env,
      // Claude tells a reader that asks for it when it starts and stops working.
      CLAUDE_CODE_SDK_READS_SESSION_STATE: '1',
      BUN_ENABLE_CRASH_REPORTING: '0'
    }
  }
}

function systemPromptFields(prompt: ClaudeCliOptions['systemPrompt']): Record<string, unknown> {
  if (prompt === undefined || typeof prompt === 'string') {
    return { systemPrompt: [prompt ?? ''] }
  }
  return prompt.append ? { appendSystemPrompt: prompt.append } : {}
}

/** Hooks are named `hook_<n>` in the options' own order; `claudeHookCallbacksById` reads them back. */
function hookFields(hooks: ClaudeCliOptions['hooks']): Record<string, unknown> {
  if (!hooks) {
    return {}
  }
  let next = 0
  return {
    hooks: Object.fromEntries(
      Object.entries(hooks).map(([event, matchers]) => [
        event,
        (matchers ?? []).map((entry) => ({
          matcher: entry.matcher,
          hookCallbackIds: entry.hooks.map(() => `hook_${next++}`),
          timeout: entry.timeout
        }))
      ])
    )
  }
}

export function claudeCliInitializeRequest(
  options: ClaudeCliOptions
): Record<string, unknown> & { subtype: 'initialize' } {
  return {
    subtype: 'initialize',
    ...hookFields(options.hooks),
    ...systemPromptFields(options.systemPrompt),
    ...(claudeCliSendsServersFirst(options) ? { mcpServers: options.mcpServers } : {}),
    ...(options.promptSuggestions === undefined
      ? {}
      : { promptSuggestions: options.promptSuggestions }),
    ...(options.supportedDialogKinds === undefined
      ? {}
      : { supportedDialogKinds: options.supportedDialogKinds })
  }
}
