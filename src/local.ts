import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import manifest from '../package.json' with { type: 'json' }
import { check } from './model.ts'

export const version = manifest.version
export const mcpPath = fileURLToPath(new URL('./mcp.ts', import.meta.url))

export function localSettings(env = process.env) {
  const port = Number(env.RELAY_PORT || 4317)
  check(
    Number.isInteger(port) && port >= 1024 && port <= 65535,
    'RELAY_PORT 需要是 1024 到 65535 之间的整数。'
  )
  const dir = resolve(env.RELAY_DATA_DIR || resolve(homedir(), '.local/share/relay'))
  return {
    port,
    dir,
    configPath: env.RELAY_CONFIG || 'relay.json',
    desktopKeyFile: resolve(dir, 'desktop-mcp.key'),
    nodePath: process.execPath,
    mcpPath,
  }
}
