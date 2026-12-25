// Podlane: our own description of what `claude --input-format stream-json` reads and writes. It names only
// what this app uses; Claude may send more fields than are listed here.

export type PermissionMode =
  | 'default'
  | 'acceptEdits'
  | 'bypassPermissions'
  | 'plan'
  | 'dontAsk'
  | 'auto'

// ---- Messages ----

/** A line for the chat, written to Claude as is. */
export type SDKUserMessage = {
  type: 'user'
  message: { role: 'user'; content: string | Record<string, unknown>[] }
  parent_tool_use_id: string | null
  session_id?: string
  uuid?: string
  priority?: 'now' | 'next' | 'later'
}

/** One row of a saved conversation (`<session id>.jsonl`). */
export type SessionStoreEntry = {
  type: string
  uuid?: string
  timestamp?: string
  [key: string]: unknown
}

// ---- Permissions ----

type PermissionDestination =
  | 'userSettings'
  | 'projectSettings'
  | 'localSettings'
  | 'session'
  | 'cliArg'

/** A rule change Claude suggests with a request, and takes back with the answer. */
export type PermissionUpdate = { destination: PermissionDestination } & (
  | {
      type: 'addRules' | 'replaceRules' | 'removeRules'
      rules: { toolName: string; ruleContent?: string }[]
      behavior: 'allow' | 'deny' | 'ask'
    }
  | { type: 'setMode'; mode: PermissionMode }
  | { type: 'addDirectories' | 'removeDirectories'; directories: string[] }
)

export type PermissionResult =
  | {
      behavior: 'allow'
      updatedInput?: Record<string, unknown>
      updatedPermissions?: PermissionUpdate[]
      toolUseID?: string
    }
  | { behavior: 'deny'; message: string; interrupt?: boolean; toolUseID?: string }

type RequestContext = { signal: AbortSignal; requestId: string }

/** Answers one permission request; null writes no answer. */
export type CanUseTool = (
  toolName: string,
  input: Record<string, unknown>,
  options: RequestContext & {
    toolUseID: string
    suggestions?: PermissionUpdate[]
    blockedPath?: string
    decisionReason?: string
    title?: string
    displayName?: string
    description?: string
    agentID?: string
    matchedAskRule?: { source: string; toolName: string; ruleContent?: string }
    requiresUserInteraction?: boolean
  }
) => Promise<PermissionResult | null>

export type OnUserDialog = (
  request: { dialogKind: string; payload: Record<string, unknown>; toolUseID?: string },
  options: RequestContext
) => Promise<{ behavior: 'completed'; result: unknown } | { behavior: 'cancelled' } | null>

/** An MCP server's request for input. */
export type ElicitationRequest = {
  serverName: string
  message: string
  mode?: 'form' | 'url'
  url?: string
  elicitationId?: string
  requestedSchema?: Record<string, unknown>
  title?: string
  displayName?: string
  description?: string
}

export type ElicitationResult = {
  action: 'accept' | 'decline' | 'cancel'
  content?: Record<string, string | number | boolean | string[]>
}

export type OnElicitation = (
  request: ElicitationRequest,
  options: RequestContext
) => Promise<ElicitationResult | null>

// ---- Hooks ----

type HookInput =
  | { hook_event_name: 'PreToolUse'; tool_name: string; tool_input: unknown; tool_use_id: string }
  | { hook_event_name: 'PostToolUse' | 'Stop' }

type HookOutput = {
  systemMessage?: string
  hookSpecificOutput?: {
    hookEventName: 'PreToolUse'
    permissionDecision?: 'allow' | 'deny' | 'ask'
    permissionDecisionReason?: string
  }
}

export type HookCallback = (
  input: HookInput,
  toolUseID: string | undefined,
  options: { signal: AbortSignal }
) => Promise<HookOutput>

export type HookMatchers = Partial<
  Record<
    HookInput['hook_event_name'],
    { matcher?: string; hooks: HookCallback[]; timeout?: number }[]
  >
>

// ---- MCP servers ----

export type McpStdioServerConfig = {
  type?: 'stdio'
  command: string
  args?: string[]
  env?: Record<string, string>
}

export type McpHttpServerConfig = {
  type: 'http'
  url: string
  headers?: Record<string, string>
}

export type McpServerConfig =
  | McpStdioServerConfig
  | McpHttpServerConfig
  | { type: 'sse'; url: string; headers?: Record<string, string> }

export type McpServerStatus = {
  name: string
  status: 'connected' | 'failed' | 'needs-auth' | 'pending' | 'disabled'
  error?: string
  config?:
    | McpServerConfig
    | { type: 'sdk'; name: string }
    | { type: 'claudeai-proxy'; url: string; id: string }
  scope?: string
  source?: string
  tools?: {
    name: string
    description?: string
    annotations?: { readOnly?: boolean; destructive?: boolean; openWorld?: boolean }
    _meta?: Record<string, unknown>
  }[]
}

// ---- Launch options ----

export type ClaudeCliOptions = {
  additionalDirectories?: string[]
  allowDangerouslySkipPermissions?: boolean
  disallowedTools?: string[]
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  /** Flags passed through; null for one without a value. */
  extraArgs?: Record<string, string | null>
  forkSession?: boolean
  hooks?: HookMatchers
  includePartialMessages?: boolean
  mcpServers?: Record<string, McpServerConfig>
  /** `initialize` keeps their env and headers off the command line, which every local user can read. */
  mcpServersDelivery?: 'initialize' | 'argv'
  model?: string
  permissionMode?: PermissionMode
  /** False leaves no transcript on disk. */
  persistSession?: boolean
  plugins?: { type: 'local'; path: string }[]
  promptSuggestions?: boolean
  resume?: string
  resumeSessionAt?: string
  sessionId?: string
  settings?: string | Record<string, unknown>
  settingSources?: ('user' | 'project' | 'local')[]
  strictMcpConfig?: boolean
  supportedDialogKinds?: string[]
  /** Claude Code's own instructions, with `append` after them; without this the prompt is empty. */
  systemPrompt?: string | { type: 'preset'; preset: 'claude_code'; append?: string }
  /** The built-in tools it gets; empty for none. */
  tools?: string[]
}

export type ClaudeCliSpawn = {
  command: string
  args: string[]
  cwd?: string
  env: Record<string, string | undefined>
}

// ---- Requests to a running Claude ----

export type ClaudeCliInitialization = {
  models: Record<string, unknown>[]
  [key: string]: unknown
}

export type SDKControlInterruptResponse = { still_queued: string[]; cancelled?: string[] }

export type ClaudeFlagSettings = {
  model?: string
  effortLevel?: string
  ultracode?: boolean
  fastMode?: boolean
  [key: string]: unknown
}

/** What a running Claude can be asked, whichever process started it. */
export type ClaudeCliControls = {
  initializationResult: () => Promise<ClaudeCliInitialization>
  supportedModels: () => Promise<Record<string, unknown>[]>
  setModel: (model?: string) => Promise<void>
  setPermissionMode: (mode: PermissionMode) => Promise<unknown>
  applyFlagSettings: (settings: ClaudeFlagSettings) => Promise<void>
  stopTask: (taskId: string) => Promise<void>
  backgroundTasks: (toolUseId: string) => Promise<boolean>
  getContextUsage: (options?: { detail?: 'summary' | 'full' }) => Promise<unknown>
  mcpServerStatus: () => Promise<McpServerStatus[]>
  reconnectMcpServer: (serverName: string) => Promise<void>
  toggleMcpServer: (serverName: string, enabled: boolean) => Promise<void>
}
