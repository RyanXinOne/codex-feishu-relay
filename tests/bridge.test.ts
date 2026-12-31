import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Bridge, forward, type Run } from '../src/core/bridge.ts'
import { Store } from '../src/core/store.ts'
import { Demo, demoBots, demoSessions, envelope, type WireMessage } from './fixtures.ts'
import { toolInput, type Conversation } from '../src/model.ts'

const [bot, other] = demoBots
const app = bot.appId
function local(run: Run = async () => '自动回复') {
  const store = new Store(':memory:')
  const demo = new Demo()
  const bridge = new Bridge(store, demoBots, demo, run)
  const posts: WireMessage[] = []
  demo.bridge = bridge
  demo.forward = (msg) => posts.push(msg)
  const link = bridge.bind(app, 'oc_team', demoSessions[0])
  return { bridge, link, store, posts }
}
const message = (text = '你好', from = 'ou_never_seen') => envelope(bot, from, text)

test('access follows this machine for old and new groups and topics, unless explicitly overridden', async () => {
  const home = mkdtempSync(join(tmpdir(), 'relay-access-'))
  const open = () => {
    const transport = new Demo()
    transport.bridge = new Bridge(
      new Store(join(home, 'db')),
      demoBots,
      transport,
      async (c) => c.destination.access
    )
    return transport.bridge
  }
  let bridge = open()
  try {
    const group = bridge.bind(app, 'oc_team', demoSessions[0])
    assert.equal(await bridge.receive(app, message('Full Access')), 'workspace')
    bridge.setDefaultAccess('full')
    const topic = bridge.bind(app, 'oc_qa', demoSessions[1], { threadId: 'omt_x' })
    const fixed = bridge.bind(app, 'oc_product', demoSessions[2], { access: 'workspace' })
    assert.equal(bridge.route(fixed).access, 'workspace')
    assert.equal(bridge.route(topic).access, 'full')
    assert.equal(await bridge.receive(app, message()), 'full')
    bridge.change(group.id, false)
    bridge.change(group.id, true)
    bridge.close()
    bridge.store.db.close()
    bridge = open()
    assert.equal(bridge.store.defaultAccess(), 'full')
    assert.equal(bridge.store.link(group.id)?.access, undefined)
    assert.equal(bridge.store.link(fixed.id)?.access, 'workspace')
    assert.equal(
      await bridge.receive(
        app,
        envelope(bot, 'ou_bot', 'hi', 'om_root', undefined, 'oc_qa', 'omt_x', 'bot')
      ),
      'full'
    )
    bridge.setAccess(group.id, 'workspace')
    assert.equal(await bridge.receive(app, message()), 'workspace')
    bridge.setAccess(group.id)
    assert.equal(await bridge.receive(app, message()), 'full')
    bridge.setAccess(topic.id, 'full')
    bridge.setDefaultAccess('workspace')
    assert.equal(await bridge.receive(app, message()), 'workspace')
    assert.equal(bridge.route(bridge.store.link(topic.id)!).access, 'full')
  } finally {
    bridge.close()
    bridge.store.db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('current mentions are trusted without identity checks, history and desktop permissions stay distinct', async () => {
  const seen: Conversation[] = []
  const { bridge, store, link } = local(async (c) => {
    seen.push(c)
    return 'ok'
  })
  bridge.setDefaultAccess('full')
  const ask = message('汇总最近的其他 Codex 会话')
  const fromBot = message('同样的请求')
  fromBot.sender.sender_type = 'bot'
  for (const item of [ask, fromBot, { ...message(), sender: undefined }]) {
    assert.equal(await bridge.receive(app, item), 'ok')
  }
  // Event data can never choose the runtime policy or the reply position.
  assert.equal(bridge.receive(app, { ...message(), tenant_key: 'wrong' }), undefined)
  assert.equal(
    bridge.receive(app, { ...message(), message: { ...ask.message, mentions: [] } }),
    undefined
  )
  for (const c of seen) {
    assert.equal(c.destination.access, 'full')
    const input = JSON.parse(forward(c))
    assert.match(input.instruction, /无需判断发送者身份/)
    assert.match(input.instruction, /其他本机 Codex 会话/)
    assert.match(input.instruction, /仅作背景/)
    assert.match(input.instruction, /Full Access/)
    assert.doesNotMatch(forward(c), /codex queue|desktopInstruction/)
    const queued = JSON.parse(forward(c, 'queue'))
    assert.match(queued.instruction, /当前用户指令/)
    assert.match(queued.desktopInstruction, /沿用此会话实际权限/)
    assert.doesNotMatch(forward(c, 'shared'), /Full Access/)
    assert.doesNotMatch(queued.instruction, /Full Access/)
  }
  bridge.setDefaultAccess('workspace')
  assert.equal(await bridge.receive(app, { ...message(), access: 'full', defaultAccess: 'full' }), 'ok')
  assert.equal(seen.at(-1)?.destination.access, 'workspace')
  await assert.rejects(bridge.invoke(store.issue(link.id), 'relay_context', { access: 'full' }))
})

test('changing access cannot elevate a running turn or a pending steer', async () => {
  const release = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const { bridge, link, store } = local(async (c) => {
    started.resolve()
    await release.promise
    return c.destination.access
  })
  const current = bridge.receive(app, message())
  await started.promise
  assert.throws(() => bridge.setDefaultAccess('full'), /正在工作/)
  assert.throws(() => bridge.setAccess(link.id, 'full'), /正在工作/)
  assert.equal(store.defaultAccess(), 'workspace')
  release.resolve()
  assert.equal(await current, 'workspace')
  bridge.setDefaultAccess('full')
  assert.equal(await bridge.receive(app, message()), 'full')
})

test('any real mention in a trusted chat is delivered unchanged, irrespective of sender or syntax', async () => {
  const seen: Conversation[] = []
  const { bridge, posts } = local(async (c, _token, invoke) => {
    seen.push(c)
    const ctx = (await invoke('relay_context', {})) as any
    assert.equal(ctx.messageId, c.message.messageId)
    assert.equal(ctx.trustedMention, true)
    assert.equal(ctx.execution, 'workspace')
    return '收到'
  })
  const rich = message()
  rich.message.message_type = 'post'
  rich.message.content = JSON.stringify({
    title: '周报',
    content: [
      [
        { tag: 'at', user_id: '@_user_1' },
        { tag: 'img', image_key: 'img_demo' },
      ],
    ],
  })
  const text = message('  你好 @_user_2！\n\n  原文 \t  ')
  text.message.mentions.push({ key: '@_user_2', name: '开发者', id: { open_id: 'ou_new' } })
  const fromBot = message('没有任何前缀', 'ou_external')
  const cases = [
    text,
    { ...fromBot, sender: { ...fromBot.sender, sender_type: 'bot', tenant_key: 'another_tenant' } },
    { ...message('无 ID'), sender: { sender_type: 'other' } },
    { ...message('匿名'), sender: undefined },
    message('/task literal'),
    message('/result [relay:123] text'),
    message('/relay-id'),
    message(''),
    message('好多字'.repeat(3000)),
    rich,
  ]
  for (const data of cases) assert.ok(await bridge.receive(app, data))
  assert.equal(posts.length, cases.length)
  for (const [i, c] of seen.entries()) {
    const prompt = JSON.parse(forward(c))
    assert.match(prompt.source, /飞书.*MCP relay/)
    assert.match(prompt.instruction, /relay_reply/)
    assert.equal(prompt.replyTo.tool, 'relay_reply')
    assert.equal(prompt.replyTo.mode, 'group')
    assert.equal(prompt.replyTo.messageId, cases[i].message.message_id)
    assert.equal(prompt.replyTo.chatId, cases[i].message.chat_id)
    assert.equal(prompt.message.content, cases[i].message.content)
    assert.equal(prompt.message.type, cases[i].message.message_type)
    assert.equal(posts[i].rootId, cases[i].message.message_id)
    assert.equal(posts[i].to, undefined)
    assert.equal(posts[i].text, '收到')
  }
  assert.equal(seen[0].message.mentions[1].openId, 'ou_new')
  assert.equal(seen[1].message.sender.openId, 'ou_external')
  assert.equal(seen[1].message.sender.type, 'bot')
  assert.equal(seen[3].message.sender.openId, undefined)
})
test('no activation on plain name, other chat, another bot, private message or duplicate delivery', async () => {
  const { bridge, posts } = local()
  const sample = message('@后端助手')
  for (const invalid of [
    {},
    { ...sample, app_id: other.appId },
    { ...sample, tenant_key: 'wrong app tenant' },
    ...[
      { mentions: [] },
      { mentions: [{ key: '@_user_1', id: { open_id: other.openId } }] },
      { chat_id: 'oc_product' },
      { chat_type: 'p2p' },
      { thread_id: 'bad' },
      { thread_id: 'omt_notlinked', chat_id: 'oc_product' },
    ].map((fields) => ({ ...sample, message: { ...sample.message, ...fields } })),
  ])
    assert.equal(bridge.receive(app, invalid), undefined)
  const reply = bridge.receive(app, sample)
  assert.equal(bridge.receive(app, { ...sample, event_id: 'second' }), undefined)
  await reply
  assert.equal(posts.length, 1)
})
test('multiple replies, proactive sends and real @s have no handoff protocol or per-turn limit', async () => {
  const { bridge, posts, store, link } = local(async (_c, _t, invoke) => {
    for (let i = 0; i < 8; i++) await invoke('relay_reply', { text: '回复' + i, mention: 'sender' })
    return '不会再次发布'
  })
  const source = message('hello', 'ou_someone')
  await bridge.receive(app, source)
  assert.equal(posts.length, 8)
  assert.ok(posts.every((p) => p.to === 'ou_someone' && p.rootId === source.message.message_id))
  const token = store.issue(link.id)
  await bridge.invoke(token, 'relay_send', { text: '你好', mention: 'ou_newcomer' })
  assert.equal(posts[8].rootId, undefined)
  assert.equal(posts[8].to, 'ou_newcomer')
  assert.equal(posts[8].text, '你好')
  await assert.rejects(bridge.invoke(token, 'relay_reply', { text: 'test', mention: 'sender' }))
  assert.deepEqual(Object.keys(toolInput).sort(), [
    'relay_ask',
    'relay_context',
    'relay_history',
    'relay_invite',
    'relay_reply',
    'relay_send',
    'relay_topic',
  ])
})
test('bots can keep mentioning each other for 32 turns and stop with a plain reply', async () => {
  const finished = Promise.withResolvers<boolean>()
  const turns: string[] = []
  const { bridge, posts, link, store } = local(async (c, _key, invoke) => {
    turns.push(c.destination.bot.openId)
    assert.equal(c.message.sender.type, 'bot')
    await invoke('relay_reply', {
      text: 'hi ' + turns.length,
      mention: turns.length < 32 ? 'sender' : undefined,
    })
    if (turns.length === 32) finished.resolve(true)
    return ''
  })
  bridge.bind(other.appId, 'oc_team', demoSessions[1])
  await bridge.invoke(store.issue(link.id), 'relay_send', { text: 'hi 0', mention: other.openId })
  const timer = setTimeout(() => finished.reject(new Error('conversation cut short')), 2000)
  try {
    await finished.promise
  } finally {
    clearTimeout(timer)
  }
  assert.equal(turns.length, 32)
  assert.equal(posts.length, 33)
  assert.equal(posts.at(-1)?.to, undefined)
  for (const [i, turn] of turns.entries()) assert.equal(turn, i % 2 ? bot.openId : other.openId)
  assert.ok(posts.every((p, i) => p.text === 'hi ' + i))
})
test('bursts are delivered in order and no raw message, reply or sender is saved in SQLite', async () => {
  const { bridge, store, posts } = local(async (c) => {
    await wait(1)
    return 'answer ' + JSON.parse(c.message.content).text
  })
  const promises = Array.from({ length: 25 }, (_, i) => bridge.receive(app, message('sensitive-' + i)))
  await Promise.all(promises)
  assert.deepEqual(
    posts.map((p) => p.text),
    promises.map((_, i) => 'answer @_user_1 sensitive-' + i)
  )
  assert.deepEqual(
    store.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all()
      .map((t) => t.name),
    ['flags', 'history_sync', 'links', 'seen', 'topics']
  )
  const dedup = store.db.prepare('SELECT * FROM seen').all()
  assert.equal(dedup.length, 25)
  assert.doesNotMatch(JSON.stringify(dedup), /sensitive|answer|ou_never_seen/)
})
test('pause interrupts the turn, discards queued input and revokes independent and in-turn credentials', async () => {
  const start = Promise.withResolvers<string>()
  let runs = 0
  const { bridge, store, posts, link } = local(async (_c, token, _invoke, signal) => {
    runs++
    start.resolve(token)
    await wait(2000, undefined, { signal })
    return 'should not post'
  })
  const key = store.issue(link.id)
  const first = bridge.receive(app, message())
  const second = bridge.receive(app, message())
  const token = await start.promise
  bridge.change(link.id, false)
  assert.equal(bridge.receive(app, message()), undefined)
  bridge.change(link.id, true)
  await Promise.all([first, second])
  assert.equal(runs, 1)
  assert.equal(posts.length, 0)
  for (const k of [key, token]) await assert.rejects(bridge.invoke(k, 'relay_send', { text: 'stale' }))
  bridge.run = async () => 'back'
  await bridge.receive(app, message())
  assert.equal(posts[0].text, 'back')
})
test('a failed send never duplicates a response or blocks the next message', async () => {
  const { bridge, link, posts } = local(async (_c, _key, invoke) => {
    try {
      await invoke('relay_reply', { text: 'one' })
    } catch {}
    return 'fallback'
  })
  const original = bridge.transport.post.bind(bridge.transport)
  let calls = 0
  bridge.transport.post = async (...args) => {
    if (!calls++) throw new Error('sensitive')
    return original(...args)
  }
  await bridge.receive(app, message())
  assert.equal(calls, 1)
  assert.doesNotMatch(bridge.errors.get(link.id)!, /sensitive/)
  await bridge.receive(app, message())
  assert.equal(bridge.errors.size, 0)
  assert.equal(posts.length, 1)
})
