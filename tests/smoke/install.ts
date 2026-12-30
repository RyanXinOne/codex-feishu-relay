/** Exercise the real CLI and service only under a disposable account and fake Feishu transport. */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'

const tmp = mkdtempSync(join(tmpdir(), 'relay 本机安装 '))
const home = join(tmp, 'codex home')
const data = join(tmp, 'data')
const path = join(home, 'config.toml')
const probe = createServer().listen(0, '127.0.0.1')
await once(probe, 'listening')
const port = (probe.address() as AddressInfo).port
await new Promise<void>((resolve) => probe.close(() => resolve()))
const env = {
  PATH: process.env.PATH,
  HOME: tmp,
  USERPROFILE: tmp,
  CODEX_HOME: home,
  RELAY_CODEX_BIN: process.env.RELAY_CODEX_BIN,
  RELAY_PORT: String(port),
  RELAY_CONFIG: join(tmp, 'relay.json'),
  RELAY_DATA_DIR: data,
  RELAY_PAIR_APP_ID: 'cli_setup',
  RELAY_SECRET_APP: 'only-used-with-the-offline-adapter',
}
const offline = ['--import', new URL('../feishu-setup-fixture.ts', import.meta.url).href]
function run(args: string[], expected = 0) {
  const cmd = spawnSync(process.execPath, args, { env, encoding: 'utf8', timeout: 30000 })
  assert.equal(cmd.status, expected, cmd.stderr)
  assert(!cmd.stdout.includes(env.RELAY_SECRET_APP))
  return cmd.stdout
}
const install = ['scripts/install-mcp.ts']
try {
  mkdirSync(home)
  run([...offline, 'scripts/setup.ts', '--env'])
  assert(existsSync(env.RELAY_CONFIG))
  run(install, 1)
  const child = spawn(process.execPath, [...offline, 'src/server.ts'], { env, stdio: 'pipe' })
  const exited = once(child, 'exit')
  try {
    for (let i = 0; !existsSync(join(data, 'desktop-mcp.key')) && i < 100; i++) await delay(50)
    const url = 'http://127.0.0.1:' + port
    const admin = readFileSync(join(data, 'admin'), 'utf8').trim()
    const headers = { 'X-Relay': 'console', Authorization: 'Bearer ' + admin }
    const page = await fetch(url + '/app.js')
    assert.equal(page.status, 200)
    assert((await page.text()).length > 0)
    assert.equal((await fetch(url + '/api/overview', { headers: { 'X-Relay': 'console' } })).status, 401)
    const info = await (await fetch(url + '/api/overview', { headers })).json()
    assert.equal(info.bots[0].state, 'connected')
    assert.equal(info.links.length, 0)
    run(install)
    const toml = readFileSync(path, 'utf8')
    assert(
      toml.includes('[mcp_servers.relay]') &&
        !toml.includes(admin) &&
        !toml.includes(env.RELAY_SECRET_APP)
    )
    assert.match(run(install), /已匹配/)
    assert.equal(readFileSync(path, 'utf8'), toml)
    const existing = '[mcp_servers.relay]\ncommand = "existing"\n'
    writeFileSync(path, existing)
    run(install, 1)
    assert.equal(readFileSync(path, 'utf8'), existing)
    const base = '[mcp_servers.other]\ncommand = "other"\n'
    writeFileSync(path, base)
    run(install)
    assert.ok(readFileSync(path, 'utf8').startsWith(base))
    const backup = readdirSync(home).filter((f) => f.startsWith('config.toml.before-relay-'))
    assert.equal(backup.length, 1)
    assert.equal(readFileSync(join(home, backup[0]), 'utf8'), base)
    console.log(
      'Offline pairing, local service, authentication, assets, real Codex MCP registration, backup, duplicate and conflict checks OK'
    )
  } finally {
    child.kill()
    await exited
  }
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
