import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'

/**
 * Security policy for anything beyond read-only access.
 *
 * The current release registers NO tools that change device state. This module
 * exists so that any future write capability goes through one audited gate:
 *
 *  - FORBIDDEN operations can never be performed by the AI, whatever the config
 *    or the user says in chat. They weaken home security.
 *  - APPROVAL_REQUIRED operations need (a) RING_MCP_ALLOW_CONTROL=true set by the
 *    human operator AND (b) a per-action confirmation answered by the human
 *    through MCP elicitation. Model-supplied "the user said yes" is never enough.
 */

export const FORBIDDEN_OPERATIONS = [
  'disable_camera',
  'disable_motion_detection',
  'disable_motion_alerts',
  'disable_recording',
  'enable_motion_snooze',
  'disable_live_view',
  'modify_motion_zones',
  'disarm_alarm',
  'set_alarm_mode',
  'disable_location_modes',
  'delete_recording',
  'delete_event',
  'remove_shared_user',
  'change_account_credentials',
] as const

export const APPROVAL_REQUIRED_OPERATIONS = [
  'set_light',
  'set_siren',
  'change_device_setting',
  'two_way_audio',
  'set_chime_volume',
] as const

export type ForbiddenOperation = (typeof FORBIDDEN_OPERATIONS)[number]
export type ApprovalOperation = (typeof APPROVAL_REQUIRED_OPERATIONS)[number]

export class PolicyError extends Error {
  override name = 'PolicyError'
}

export function isForbidden(op: string): boolean {
  return (FORBIDDEN_OPERATIONS as readonly string[]).includes(op)
}

/**
 * Gate for a future control action. Returns only if every check passes;
 * otherwise throws PolicyError.
 */
export async function authorizeControlAction(
  server: McpServer,
  op: string,
  humanReadableAction: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (isForbidden(op)) {
    throw new PolicyError(`"${op}" is permanently disabled: this server never weakens camera or home security features.`)
  }
  if (!(APPROVAL_REQUIRED_OPERATIONS as readonly string[]).includes(op)) {
    throw new PolicyError(`Unknown control operation "${op}" is denied by default.`)
  }
  if (!['1', 'true', 'yes'].includes((env.RING_MCP_ALLOW_CONTROL ?? '').toLowerCase())) {
    throw new PolicyError('Device control is disabled. The server is read-only (RING_MCP_ALLOW_CONTROL is not set).')
  }
  const caps = server.server.getClientCapabilities()
  if (!caps?.elicitation) {
    throw new PolicyError('This MCP client cannot ask you for confirmation (no elicitation support), so control actions are denied.')
  }
  const result = await server.server.elicitInput({
    mode: 'form',
    message: `Ring MCP wants to: ${humanReadableAction}. Do you approve this single action?`,
    requestedSchema: {
      type: 'object',
      properties: { approve: { type: 'boolean', title: 'Approve this action', description: humanReadableAction } },
      required: ['approve'],
    },
  })
  if (result.action !== 'accept' || result.content?.approve !== true) {
    throw new PolicyError('Action was not approved by the user.')
  }
}
