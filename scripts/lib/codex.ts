import { spawnSync } from 'node:child_process'
import { chatTools } from '../../src/codex/config.ts'
import { localSettings } from '../../src/local.ts'

// Only return captured stdout to the caller. Neither stream is safe to print.
export function cli(args: string[], home?: string) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('RELAY_') && key !== 'CODEX_THREAD_ID')
  )
  if (home) env.CODEX_HOME = home
  const result = spawnSync(process.env.RELAY_CODEX_BIN || 'codex', args, {
    env,
    cwd: home,
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
  })
  return result.status === 0 ? result.stdout : undefined
}

export function desktopMatches(settings: ReturnType<typeof localSettings>, home?: string) {
  const raw = cli(['mcp', 'get', 'relay', '--json'], home)
  if (!raw) return false
  try {
    const row = JSON.parse(raw)
    const server = row.transport
    return Boolean(
      row.enabled &&
      server?.command === settings.nodePath &&
      server.args?.[0] === settings.mcpPath &&
      server.env?.RELAY_PORT === String(settings.port) &&
      server.env.RELAY_DESKTOP_KEY_FILE === settings.desktopKeyFile &&
      !server.env.RELAY_TOKEN &&
      row.tool_timeout_sec >= 290 &&
      row.enabled_tools?.length === chatTools.length &&
      chatTools.every((t) => row.enabled_tools.includes(t) && !row.disabled_tools?.includes(t))
    )
  } catch {
    return false
  }
}
