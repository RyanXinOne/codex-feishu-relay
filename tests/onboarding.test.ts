import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pairingMarker, initialConfig, saveInitialConfig } from '../src/feishu/provision.ts'
import { localSettings } from '../src/local.ts'
import { demoBots, envelope } from './fixtures.ts'

test('setup requires an exact mention and marker in the selected application and group', () => {
  const bot = demoBots[0]
  const event = envelope(bot, 'ou_first', '/relay-id', 'om_seed', undefined, 'oc_setup', 'omt_info')
  const read = (message: unknown) => pairingMarker(bot.appId, { ...event, message })
  assert.equal(read(event.message)?.mentioned, bot.openId)
  assert.equal(read(event.message)?.threadId, 'omt_info')
  assert.equal(pairingMarker('cli_other', event), undefined)
  for (const patch of [
    { chat_type: 'p2p' },
    { message_type: 'post' },
    { mentions: [] },
    { content: '{' },
    { content: '{"text":"/relay-id"}' },
    { content: '{"text":"@_user_1 /relay-id more"}' },
  ])
    assert.equal(read({ ...event.message, ...patch }), undefined)
})

test('initial config stores no binding or credential and cannot overwrite an existing file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay initial '))
  try {
    const path = join(dir, 'relay.json')
    const id = { appId: 'cli_test', name: '测试', openId: 'ou_one' }
    const data = initialConfig(id, 'tenant')
    assert.equal(saveInitialConfig(path, data), true)
    assert.equal(saveInitialConfig(path, initialConfig(id, 'other')), false)
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), {
      bots: [{ ...id, tenant: 'tenant', rooms: [] }],
    })
    if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('temporary pairing connection completes only for this bot and leaves no secret in logs or JSON', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay setup '))
  const secret = 'test-only-placeholder-secret'
  const path = join(dir, 'relay.json')
  const run = (env: NodeJS.ProcessEnv) =>
    spawnSync(
      process.execPath,
      ['--import', './tests/feishu-setup-fixture.ts', 'scripts/setup.ts', '--env'],
      {
        encoding: 'utf8',
        timeout: 12000,
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          RELAY_CONFIG: path,
          RELAY_PAIR_APP_ID: 'cli_setup',
          ...env,
        },
      }
    )
  try {
    assert.equal(run({}).status, 1)
    assert.equal(existsSync(path), false)
    const result = run({ RELAY_SECRET_APP: secret })
    assert.equal(result.status, 0, result.stderr)
    const text = readFileSync(path, 'utf8')
    assert.ok(!(result.stdout + result.stderr + text).includes(secret))
    assert.match(result.stdout, /临时长连接已建立/)
    assert.deepEqual(JSON.parse(text).bots, [
      {
        appId: 'cli_setup',
        tenant: 'tenant_fixture',
        openId: 'ou_setup',
        name: '测试机器人',
        rooms: [],
        secretEnv: 'RELAY_SECRET_APP',
      },
    ])
    const again = run({})
    assert.equal(again.status, 0)
    assert.doesNotMatch(again.stdout, /临时长连接已建立/)
    assert.equal(readFileSync(path, 'utf8'), text)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('recommended application scopes including media uploads match the README and import file', () => {
  const json = JSON.parse(readFileSync('docs/feishu-scopes.json', 'utf8'))
  const doc = readFileSync('README.md', 'utf8')
  const block = doc.match(/\x60{3}json\n([^]*?)\n\x60{3}/)
  assert.ok(block)
  assert.deepEqual(JSON.parse(block[1]), json)
  assert.deepEqual(json.scopes.user, [])
  assert.deepEqual(
    new Set(json.scopes.tenant),
    new Set([
      'im:message:readonly',
      'im:message:send_as_bot',
      'im:resource:upload',
      'im:chat:readonly',
      'im:message.group_msg',
      'im:message.group_at_msg.include_bot:readonly',
    ])
  )
  assert.ok(doc.includes('im.message.receive_v1'))
})

test('server, doctor and installer resolve the same absolute MCP entry, data directory and port', () => {
  const config = localSettings({ RELAY_DATA_DIR: './local dir', RELAY_PORT: '4322' })
  assert.equal(config.port, 4322)
  assert.equal(config.desktopKeyFile, join(process.cwd(), 'local dir', 'desktop-mcp.key'))
  assert.ok(existsSync(config.mcpPath))
  assert.throws(() => localSettings({ RELAY_PORT: '808' }), /RELAY_PORT/)
})
