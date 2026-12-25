// Podlane: Orca's browser client neither read the agents' permission settings from its server nor saved them there.
import type {
  AgentLaunchSettings,
  AgentLaunchSettingsMutation
} from '../../../../../shared/agent-launch/choices/agent-launch-settings'
import { isTuiAgent } from '../../../../../shared/agent-launch/catalog/tui-agent-config'
import type { GlobalSettings } from '../../../../../shared/settings/global-settings-types'
import { callRuntimeResult } from '../../runtime/client/web-runtime-calls'

type LaunchResult = { settings: AgentLaunchSettings }

const mutate = (mutation: AgentLaunchSettingsMutation): Promise<LaunchResult> =>
  callRuntimeResult<LaunchResult>('settings.mutateAgentLaunch', mutation, 15_000)

/** The server's own values; empty when it cannot say. */
export async function readAgentLaunchSettings(): Promise<Partial<GlobalSettings>> {
  try {
    const { settings } = await callRuntimeResult<LaunchResult>(
      'settings.getAgentLaunch',
      undefined,
      15_000
    )
    return {
      ...(settings.agentChoices
        ? {
            agentLaunchChoices: settings.agentChoices.defaults,
            agentDefaultArgs: settings.agentChoices.userArgs
          }
        : {}),
      ...(settings.agentPermission
        ? {
            agentPermissionDefault: settings.agentPermission.default,
            agentPermissionOverrides: settings.agentPermission.overrides
          }
        : {})
    }
  } catch {
    return {}
  }
}

export async function saveAgentPermissions(
  updates: Partial<GlobalSettings>,
  current: GlobalSettings
): Promise<void> {
  const choice = updates.agentPermissionDefault
  if (choice) {
    const mode = choice === 'full-access' ? 'yolo' : choice === 'own' ? 'manual' : choice
    // The older form also moves the chats that are open.
    await mutate(
      mode === 'yolo' || mode === 'manual' || mode === 'auto'
        ? { type: 'permissions', mode, syncNativeChat: true }
        : { type: 'permission', choice }
    )
    return
  }
  const next = updates.agentPermissionOverrides
  if (!next) {
    return
  }
  const before = current.agentPermissionOverrides ?? {}
  for (const agent of new Set([...Object.keys(before), ...Object.keys(next)])) {
    if (isTuiAgent(agent) && before[agent] !== next[agent]) {
      await mutate({ type: 'permission', agent, choice: next[agent] ?? 'default' })
    }
  }
}
