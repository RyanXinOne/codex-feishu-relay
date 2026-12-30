import type { Overview } from '../model.ts'

export const chatTools = ['relay_context', 'relay_history', 'relay_send', 'relay_reply', 'relay_ask']
const chatPermissions = [
  'enabled_tools = ' + JSON.stringify(chatTools),
  ...chatTools.map((name) => 'tools.' + name + '.approval_mode = "approve"'),
]
export function desktopToml(data: Pick<Overview, 'nodePath' | 'mcpPath' | 'port' | 'desktopKeyFile'>) {
  return [
    '[mcp_servers.relay]',
    'command = ' + JSON.stringify(data.nodePath),
    'args = [' + JSON.stringify(data.mcpPath) + ']',
    'tool_timeout_sec = 290',
    ...chatPermissions,
    '[mcp_servers.relay.env]',
    'RELAY_PORT = "' + data.port + '"',
    'RELAY_DESKTOP_KEY_FILE = ' + JSON.stringify(data.desktopKeyFile),
  ].join('\n')
}

// Use the same TOML in the console and in the interactive App Server test.
export function clientToml(
  data: Pick<Overview, 'nodePath' | 'mcpPath' | 'port'>,
  token: string,
  shared = false
) {
  const lines = [
    '[mcp_servers.relay]',
    'command = ' + JSON.stringify(data.nodePath),
    'args = [' + JSON.stringify(data.mcpPath) + ']',
    'tool_timeout_sec = 290',
  ]
  if (shared) lines.push(...chatPermissions)
  return [
    ...lines,
    '[mcp_servers.relay.env]',
    'RELAY_PORT = "' + data.port + '"',
    'RELAY_TOKEN = "' + token + '"',
  ].join('\n')
}
