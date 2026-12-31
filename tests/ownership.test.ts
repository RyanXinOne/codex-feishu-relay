import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type AddressInfo } from 'node:net'
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { demoSessions } from './fixtures.ts'
import { Store } from '../src/core/store.ts'
import { configSchema } from '../src/model.ts'
import { createApp } from '../src/server.ts'
import { version } from '../src/local.ts'
import { Feishu } from '../src/feishu/transport.ts'
import { botSecret } from '../src/feishu/credentials.ts'

const examples = ['relay.example.json', 'docs/colleague.example.json']
const [lin, zhou] = examples.map(
  (path) => configSchema.parse(JSON.parse(readFileSync(path, 'utf8'))).bots[0]
)

test('local configurations contain only owned apps and rooms, legacy sender rules are ignored', () => {
  assert.notEqual(lin.appId, zhou.appId)
  const old = structuredClone(lin)
  Object.assign(old.rooms[0], {
    users: [{ name: 'old user' }],
    peers: [{ name: 'old bot' }],
    publishFinal: false,
  })
  const fresh = configSchema.parse({ bots: [old] })
  assert.deepEqual(fresh.bots[0], lin)
  assert.doesNotMatch(JSON.stringify(fresh), /old bot|old user|peers|users/)
  assert.ok(!configSchema.safeParse({ bots: [{ ...lin, appSecret: 'no' }] }).success)
})

test('production requires explicit configuration and never seeds simulated sessions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-empty-'))
  try {
    assert.throws(
      () => createApp({ port: 4317, dir, configPath: join(dir, 'relay.json') }),
      /未找到飞书配置/
    )
    assert.deepEqual(readdirSync(dir), [])
    const keychain = configSchema.parse({ bots: [{ ...lin, secretEnv: undefined }] })
    assert.equal(keychain.bots[0].secretEnv, undefined)
    assert.throws(
      () => botSecret({ ...lin, secretEnv: 'RELAY_SECRET_MISSING_' + process.pid }),
      /缺少环境变量/
    )
    assert.equal(configSchema.safeParse({ bots: [lin], demo: true }).success, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('upgrade imports bindings, topic addresses and credentials only once and leaves the legacy database untouched', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-import-'))
  const file = join(dir, 'live-chat.sqlite')
  const previous = join(dir, 'live.sqlite')
  try {
    const legacy = new Store(previous)
    const link = {
      id: 'one',
      appId: lin.appId,
      chatId: 'oc_pilot',
      session: demoSessions[0],
      enabled: true,
    }
    const thread = {
      ...link,
      chatId: 'oc_topics',
      id: 'two',
      threadId: 'omt_x',
      session: demoSessions[1],
    }
    legacy.bind(link)
    legacy.bind(thread)
    legacy.observe({ ...thread, rootId: 'om_x' })
    const key = legacy.issue(thread.id)
    legacy.db.exec("CREATE TABLE jobs(body TEXT); INSERT INTO jobs VALUES('old-private-data')")
    legacy.db.close()
    const current = new Store(file, previous)
    assert.deepEqual(current.resolve(lin.appId, 'oc_pilot'), link)
    assert.deepEqual(current.authorize(key), thread)
    assert.equal(current.topicRoot(lin.appId, 'oc_topics', 'omt_x'), 'om_x')
    assert.equal(current.db.prepare("SELECT name FROM sqlite_master WHERE name='jobs'").get(), undefined)
    current.change(link.id)
    current.db.close()
    const again = new Store(file, previous)
    assert.deepEqual(again.links(), [thread])
    again.db.close()
    const old = new DatabaseSync(previous, { readOnly: true })
    assert.equal(old.prepare('SELECT body FROM jobs').get()?.body, 'old-private-data')
    assert.equal(old.prepare('SELECT count(*) AS n FROM links').get()?.n, 2)
    old.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('live console requires a separate admin key and refuses simulated inputs, wrong origins and duplicate services', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'relay-auth-'))
  const listener = createServer()
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const port = (listener.address() as AddressInfo).port
  await new Promise<void>((resolve) => listener.close(() => resolve()))
  process.env[lin.secretEnv!] = 'synthetic-test-secret'
  const opts = { port, dir: tmp, configPath: examples[0] }
  const app = createApp(opts)
  const transport = app.bridge.transport as Feishu
  // A true live HTTP surface with the Feishu connection disabled before listen.
  transport.start = async () => {}
  try {
    assert.throws(() => createApp(opts), /已有 Relay/)
    app.server.listen(port, '127.0.0.1')
    await once(app.server, 'listening')
    const url = 'http://127.0.0.1:' + port
    const admin = readFileSync(app.adminFile, 'utf8')
    const headers = {
      'X-Relay': 'console',
      Authorization: 'Bearer ' + admin,
      'Content-Type': 'application/json',
    }
    assert.equal((await fetch(url + '/api/overview', { headers: { 'X-Relay': 'console' } })).status, 401)
    assert.equal(
      (await fetch(url + '/api/overview', { headers: { ...headers, Origin: 'https://example.com' } }))
        .status,
      403
    )
    const response = await fetch(url + '/api/overview', { headers })
    const content = await response.text()
    assert.equal(response.status, 200)
    const overview = JSON.parse(content)
    assert.equal(overview.version, version)
    assert.equal('demo' in overview, false)
    assert.equal('secretEnv' in overview.bots[0], false)
    assert.deepEqual(overview.links, [])
    assert.ok(!content.includes('synthetic-test-secret') && !content.includes(admin))
    const desktopKey = readFileSync(app.desktopKeyFile, 'utf8')
    assert.notEqual(desktopKey, admin)
    assert.ok(!content.includes(desktopKey))
    const desktopHeaders = { ...headers, Authorization: 'Bearer ' + desktopKey }
    assert.equal((await fetch(url + '/api/overview', { headers: desktopHeaders })).status, 401)
    const link = app.bridge.bind(lin.appId, lin.rooms[0].chatId, demoSessions[0])
    const context = async (threadId?: string) =>
      fetch(url + '/mcp/tool', {
        method: 'POST',
        headers: desktopHeaders,
        body: JSON.stringify({ tool: 'relay_context', args: {}, threadId }),
      })
    assert.equal((await context()).status, 400)
    assert.equal((await context('other')).status, 400)
    assert.equal((await (await context(link.session.id)).json()).bindingId, link.id)
    app.bridge.change(link.id, false)
    assert.equal((await context(link.session.id)).status, 400)
    assert.equal(JSON.parse(content).bots.length, 1)
    assert.ok(!('demo' in JSON.parse(content)))
    assert.doesNotMatch(content, /jobs|users|peers|history|messages/)
    assert.equal(
      (
        await fetch(url + '/api/action', {
          method: 'POST',
          headers,
          body: JSON.stringify({ op: 'simulate', id: 'x', text: 'demo', sender: 'user' }),
        })
      ).status,
      400
    )
    assert.equal(
      (
        await fetch(url + '/mcp/tool', {
          method: 'POST',
          headers,
          body: JSON.stringify({ tool: 'relay_context', args: {} }),
        })
      ).status,
      400
    )
  } finally {
    app.close()
    app.bridge.store.db.close()
    delete process.env[lin.secretEnv!]
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('upgrading an overlapping legacy group and topic keeps topic settings paused until explicitly enabled', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-overlap-'))
  const file = join(dir, 'live-chat.sqlite')
  const group = { id: 'g', appId: lin.appId, chatId: 'oc_pilot', session: demoSessions[0], enabled: true }
  const topic = {
    ...group,
    id: 't',
    session: demoSessions[1],
    threadId: 'omt_pilot',
    topicName: '旧话题',
    access: 'workspace' as const,
  }
  try {
    const before = new Store(file)
    before.bind(topic, 'om_pilot')
    const key = before.issue(topic.id)
    // Recreate a v1.2 database, bypassing the new mutual exclusion on creation.
    before.db
      .prepare('INSERT INTO links(id,app,chat,thread,session,body) VALUES(?,?,?,?,?,?)')
      .run(group.id, group.appId, group.chatId, '', group.session.id, JSON.stringify(group))
    before.db.close()
    const after = new Store(file)
    assert.deepEqual(after.link(group.id), group)
    assert.deepEqual(after.link(topic.id), { ...topic, enabled: false })
    assert.equal(after.authorize(key), undefined)
    assert.throws(() => after.change(topic.id, true), /整个群聊/)
    after.change(group.id, false)
    assert.throws(() => after.change(topic.id, true), /整个群聊/)
    after.change(group.id, true)
    after.change(group.id)
    assert.equal(after.link(topic.id)?.enabled, false)
    after.change(topic.id, true)
    assert.deepEqual(after.link(topic.id), topic)
    assert.equal(after.topicRoot(topic.appId, topic.chatId, topic.threadId), 'om_pilot')
    after.db.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
