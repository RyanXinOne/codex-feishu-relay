import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Bridge, forward } from '../src/core/bridge.ts'
import { Store } from '../src/core/store.ts'
import { Demo, demoBots, demoSessions, envelope } from './fixtures.ts'
import { Feishu } from '../src/feishu/transport.ts'
import { type Conversation, type History, type HistoryQuery, type HistoryRow } from '../src/model.ts'

const bot = demoBots[0],
  app = bot.appId,
  chat = bot.rooms[0].chatId
const base = 1700000000000
const row = (n: number, fields: HistoryRow = {}): HistoryRow => ({
  message_id: 'om_' + n,
  chat_id: chat,
  create_time: String(base + n),
  msg_type: 'text',
  sender: { id: 'ou_member', sender_type: 'user' },
  body: { content: JSON.stringify({ text: '消息' + n }) },
  ...fields,
})
const trigger = (n: number, thread?: string, room = chat) => {
  const data = envelope(
    bot,
    'ou_guest',
    '请根据上文解释',
    thread ? 'om_root' : undefined,
    'om_' + n,
    room,
    thread
  )
  data.message.create_time = String(base + n)
  return data
}
function fixture(store = new Store(':memory:')) {
  const demo = new Demo()
  const turns: Conversation[] = []
  const queries: HistoryQuery[] = []
  const rows: HistoryRow[] = []
  const bridge = new Bridge(store, [bot], demo, async (c) => {
    turns.push(c)
    return '回复'
  })
  demo.bridge = bridge
  demo.listHistory = async (_dest, q) => {
    queries.push(q)
    const index = Number(q.pageToken ?? 0)
    return {
      items: rows.slice(index, index + 50),
      next: index + 50 < rows.length ? String(index + 50) : undefined,
    }
  }
  const link = store.resolve(app, chat) ?? bridge.bind(app, chat, demoSessions[0])
  const read = (token: string, args: unknown = {}) =>
    bridge.invoke(token, 'relay_history', args) as Promise<History>
  return { bridge, turns, store, link, queries, rows, demo, read }
}
const ids = (c: Conversation) => c.history!.messages.map((m) => m.messageId)
test('only a live @ pulls background, skips self, repeated and deleted records and forwards one chronological input', async () => {
  const { bridge, queries, rows, turns, store, link } = fixture()
  const quiet = trigger(1)
  quiet.message.mentions = []
  assert.equal(bridge.receive(app, quiet), undefined)
  assert.equal(bridge.receive(app, trigger(2, 'omt_unknown', 'oc_product')), undefined)
  assert.equal(queries.length, 0)
  rows.push(
    row(11),
    row(10),
    row(9, { deleted: true }),
    row(8, { thread_id: 'omt_private' }),
    row(7, { chat_id: 'oc_other' }),
    row(6, { sender: { id: app, sender_type: 'app' } }),
    row(5, { sender: { id: bot.openId } }),
    row(4, { sender: { id: 'cli_other', sender_type: 'app', sender_name: '前端机器人' } }),
    row(3),
    row(3),
    row(2, {
      body: { content: JSON.stringify({ text: '你好 @_user_1' }) },
      mentions: [{ key: '@_user_1', id: 'ou_a', name: '同事' }],
    })
  )
  const current = trigger(10)
  await bridge.receive(app, current)
  assert.equal(bridge.receive(app, current), undefined)
  assert.equal(queries.length, 1)
  assert.equal(turns.length, 1)
  assert.deepEqual(ids(turns[0]), ['om_2', 'om_3', 'om_4'])
  const input = JSON.parse(forward(turns[0]))
  assert.equal(input.history.mode, 'recent')
  assert.equal(input.history.messages[0].text, '你好 @同事')
  assert.equal(input.history.messages[2].sender.name, '前端机器人')
  assert.equal(input.message.content, current.message.content)
  assert.equal(input.replyTo.messageId, 'om_10')
  assert.equal(store.checkpoint(link.id)?.createdAt, base + 10)
})
test('an @ while Codex is busy reads only intervening messages, even within the same millisecond', async () => {
  const { bridge, store, link, queries, rows, turns } = fixture()
  const release = Promise.withResolvers<void>(),
    started = Promise.withResolvers<void>(),
    accepted = Promise.withResolvers<void>()
  bridge.run = async (c, _token, _invoke, _signal, ready) => {
    turns.push(c)
    if (turns.length === 1) {
      ready(async (next) => {
        turns.push(next)
        accepted.resolve()
        return true
      })
      started.resolve()
      await release.promise
    }
    return '好'
  }
  const tied = (id: number, t: number) => row(id, { create_time: String(base + t) })
  rows.push(
    row(31),
    tied(36, 30),
    row(30),
    tied(37, 30),
    row(22),
    tied(21, 20),
    row(20),
    tied(19, 20),
    row(17)
  )
  const first = bridge.receive(app, trigger(20))
  await started.promise
  const second = bridge.receive(app, trigger(30))
  await accepted.promise
  assert.equal(queries.length, 2)
  assert.deepEqual(ids(turns[0]), ['om_17', 'om_19'])
  assert.equal(store.checkpoint(link.id), undefined)
  release.resolve()
  await Promise.all([first, second])
  assert.deepEqual(ids(turns[1]), ['om_21', 'om_22', 'om_37'])
  assert.equal(queries[1].since, base + 20)
  assert.equal(queries[1].until, base + 30)
  assert.equal(store.checkpoint(link.id)?.messageId, 'om_30')
  await bridge.receive(app, trigger(25))
  assert.equal(store.checkpoint(link.id)?.messageId, 'om_30')
})
test('a late @ in the same millisecond cannot rewind the last delivered message', async () => {
  const { bridge, store, link, rows, turns } = fixture()
  const tied = (n: number) => row(n, { create_time: String(base + 10) })
  rows.push(tied(13), tied(12), tied(11), row(10), tied(9), tied(8))
  await bridge.receive(app, trigger(10))
  for (const n of [8, 12]) {
    const current = trigger(n)
    current.message.create_time = String(base + 10)
    await bridge.receive(app, current)
    assert.equal(store.checkpoint(link.id)?.messageId, n === 8 ? 'om_10' : 'om_12')
  }
  assert.equal(turns[1].history?.status, 'skipped')
  assert.deepEqual(ids(turns[2]), ['om_11'])
  await bridge.receive(app, trigger(25))
  assert.deepEqual(ids(turns[3]), ['om_13'])
})
test('truncated automatic context continues in relay_history without replaying messages or losing ties', async () => {
  const { bridge, store, link, rows, read } = fixture()
  rows.push(...Array.from({ length: 22 }, (_, i) => row(22 - i, { create_time: String(base + 1) })))
  let cursor: string | undefined
  let earlier: History | undefined
  const independent = store.issue(link.id)
  bridge.run = async (c, _token, invoke) => {
    cursor = c.history?.nextCursor
    assert.ok(cursor)
    assert.equal(ids(c)[0], 'om_3')
    await assert.rejects(read(independent, { cursor }))
    earlier = (await invoke('relay_history', { cursor })) as History
    return '已补读'
  }
  await bridge.receive(app, trigger(30))
  assert.deepEqual(
    earlier?.messages.map((m) => m.messageId),
    ['om_1', 'om_2']
  )
  assert.equal(store.checkpoint(link.id)?.messageId, 'om_30')
  await assert.rejects(read(independent, { cursor }))
})
test('first 20, then latest 50 from multiple Feishu pages, plus an independent 20000 character budget', async () => {
  const { bridge, turns, rows, queries } = fixture()
  rows.push(...Array.from({ length: 26 }, (_, i) => row(26 - i)))
  await bridge.receive(app, trigger(30))
  assert.equal(turns[0].history?.truncated, true)
  assert.equal(ids(turns[0]).length, 20)
  assert.equal(ids(turns[0])[0], 'om_7')
  rows.unshift(...Array.from({ length: 71 }, (_, i) => row(101 - i)))
  await bridge.receive(app, trigger(100))
  assert.equal(queries.at(-1)?.pageToken, '50')
  assert.equal(ids(turns[1]).length, 50)
  assert.equal(ids(turns[1])[0], 'om_50')
  assert.equal(ids(turns[1]).at(-1), 'om_99')
  assert.equal(turns[1].history?.truncated, true)
  const long = '完整前文'.repeat(4000)
  rows.unshift(row(110, { body: { content: JSON.stringify({ text: long }) } }))
  await bridge.receive(app, trigger(120))
  assert.equal(turns[2].history!.messages.at(-1)?.text, long)
  assert.equal(turns[2].history!.truncated, false)
  rows.unshift(row(121, { body: { content: JSON.stringify({ text: '超长😀'.repeat(8000) }) } }))
  const data = trigger(130)
  data.message.content = JSON.stringify({ text: '@_user_1 ' + '长'.repeat(22000) })
  await bridge.receive(app, data)
  const length = JSON.stringify(turns[3].history!.messages).length
  assert.ok(length <= 20000 && length >= 19990)
  assert.ok(turns[3].history!.messages[0].clipped)
  assert.equal(turns[3].message.content, data.message.content)
})
test('topic history is isolated from both the group and other topics, with an independent watermark', async () => {
  const { bridge, turns, rows, link, store, read } = fixture()
  const topic = bridge.bind(app, 'oc_product', demoSessions[1], { threadId: 'omt_a', rootId: 'om_root' })
  rows.push(
    row(8, { thread_id: 'omt_b' }),
    row(7, { thread_id: 'omt_a', chat_id: 'oc_other' }),
    row(6, { thread_id: 'omt_a', chat_id: 'oc_product' }),
    row(5),
    row(4, { message_id: 'om_root', chat_id: 'oc_product' })
  )
  await bridge.receive(app, trigger(10, 'omt_a', 'oc_product'))
  await bridge.receive(app, trigger(15))
  assert.deepEqual(ids(turns[0]), ['om_root', 'om_6'])
  assert.deepEqual(ids(turns[1]), ['om_5'])
  assert.equal(store.checkpoint(topic.id)?.messageId, 'om_10')
  assert.equal(store.checkpoint(link.id)?.messageId, 'om_15')
  const token = store.issue(topic.id)
  const history = await read(token)
  assert.deepEqual(
    history.messages.map((m) => m.messageId),
    ids(turns[0])
  )
  assert.equal(store.checkpoint(topic.id)?.messageId, 'om_10')
  await assert.rejects(read(token, { chatId: 'oc_other' }))
  await assert.rejects(read(token, { threadId: 'omt_b' }))
  await assert.rejects(read(token, { pageToken: 'arbitrary' }))
  bridge.change(topic.id)
  assert.equal(store.checkpoint(topic.id), undefined)
})
test('relay_history pagination is scoped and read-only with stable boundaries, even on tied timestamps', async () => {
  const { bridge, store, link, rows, read } = fixture()
  const token = store.issue(link.id)
  const other = store.issue(bridge.bind(app, 'oc_product', demoSessions[1]).id)
  rows.push(...Array.from({ length: 110 }, (_, i) => row(110 - i, { create_time: String(base + 5) })))
  const a = await read(token, { limit: 48 })
  assert.equal(a.messages[0].messageId, 'om_63')
  assert.equal(a.messages.at(-1)?.messageId, 'om_110')
  assert.ok(a.nextCursor)
  await assert.rejects(read(other, { cursor: a.nextCursor }))
  await assert.rejects(read(token, { limit: 51 }))
  await assert.rejects(read(token, { limit: 0 }))
  await assert.rejects(read(token, { cursor: a.nextCursor, before: base }))
  const b = await read(token, { cursor: a.nextCursor, limit: 50 })
  const c = await read(token, { cursor: b.nextCursor, limit: 50 })
  assert.equal(c.nextCursor, undefined)
  assert.deepEqual(
    [...c.messages, ...b.messages, ...a.messages].map((m) => m.messageId),
    Array.from({ length: 110 }, (_, i) => 'om_' + (i + 1))
  )
  assert.equal((await read(token, { before: base + 5 })).messages.length, 0)
  assert.equal(store.checkpoint(link.id), undefined)
  bridge.change(link.id, false)
  await assert.rejects(read(token))
})
test('in-turn history excludes current and future messages and does not move the checkpoint', async () => {
  const { bridge, store, link, rows } = fixture()
  rows.push(row(21), row(20), row(19), row(18))
  let history: History | undefined, mark
  bridge.run = async (_c, _t, invoke) => {
    history = (await invoke('relay_history', { limit: 50, before: base + 99 })) as History
    mark = store.checkpoint(link.id)
    return 'done'
  }
  await bridge.receive(app, trigger(20))
  assert.deepEqual(
    history?.messages.map((m) => m.messageId),
    ['om_18', 'om_19']
  )
  assert.equal(mark, undefined)
  assert.equal(store.checkpoint(link.id)?.messageId, 'om_20')
})
test('history failure still forwards the @ and neither failed fetches nor failed turns advance the watermark', async () => {
  const { bridge, store, link, rows, demo, turns } = fixture()
  await bridge.receive(app, trigger(10))
  const list = demo.listHistory
  demo.listHistory = async () => {
    throw new Error('sensitive request body')
  }
  assert.equal(await bridge.receive(app, trigger(20)), '回复')
  assert.equal(turns[1].history?.status, 'unavailable')
  assert.doesNotMatch(JSON.stringify(turns[1].history), /sensitive/)
  assert.equal(store.checkpoint(link.id)?.messageId, 'om_10')
  assert.ok(bridge.contextWarnings.has(link.id))
  demo.listHistory = list
  rows.push(row(21), row(20), row(15), row(10))
  await bridge.receive(app, trigger(30))
  assert.deepEqual(ids(turns[2]), ['om_15', 'om_21'])
  assert.equal(bridge.contextWarnings.size, 0)
  bridge.run = async () => {
    throw new Error('offline')
  }
  await bridge.receive(app, trigger(40))
  assert.equal(store.checkpoint(link.id)?.messageId, 'om_30')
})
test('pausing or replacing a credential during a pending history request prevents later disclosure', async () => {
  const { bridge, store, link, demo, turns, read } = fixture()
  const start = Promise.withResolvers<void>(),
    finish = Promise.withResolvers<void>()
  demo.listHistory = async () => {
    start.resolve()
    await finish.promise
    return { items: [row(1)] }
  }
  const job = bridge.receive(app, trigger(10))
  await start.promise
  const request = read(store.issue(link.id))
  store.issue(link.id)
  bridge.change(link.id, false)
  finish.resolve()
  await assert.rejects(request)
  await job
  assert.equal(turns.length, 0)
  assert.equal(store.checkpoint(link.id), undefined)
})
test('the watermark survives restart without storing history bodies, sender metadata or model text', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-history-'))
  try {
    const file = join(dir, 'store.sqlite')
    const a = fixture(new Store(file))
    a.rows.push(row(5))
    await a.bridge.receive(app, trigger(10))
    a.store.db.close()
    const b = fixture(new Store(file))
    b.rows.push(row(15), row(5))
    await b.bridge.receive(app, trigger(20))
    assert.deepEqual(ids(b.turns[0]), ['om_15'])
    const saved = JSON.stringify(b.store.db.prepare('SELECT * FROM history_sync').all())
    assert.doesNotMatch(saved, /ou_member|消息|回复/)
    assert.equal(b.queries[0].since, base + 10)
    b.store.db.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
test('SDK uses second precision for chat and no server-side range for thread requests', async () => {
  const { bridge, link } = fixture()
  const topic = bridge.bind(app, 'oc_product', demoSessions[1], { threadId: 'omt_t' })
  const feishu = new Feishu([])
  const logged: unknown[] = []
  feishu.clients.set(app, {
    im: {
      message: {
        list: async ({ params }: any) => {
          logged.push(params)
          return { code: 0, data: { has_more: true, page_token: 'next', items: [row(1)] } }
        },
      },
    },
  } as any)
  const query = { since: base + 120, until: base + 2890, pageToken: 'page2' }
  const page = await feishu.listHistory(bridge.route(link), query)
  assert.equal(page.next, 'next')
  await feishu.listHistory(bridge.route(topic), query)
  const common = { page_size: 50, page_token: 'page2', sort_type: 'ByCreateTimeDesc' }
  assert.deepEqual(logged, [
    {
      ...common,
      container_id_type: 'chat',
      container_id: chat,
      start_time: '1700000000',
      end_time: '1700000003',
    },
    { ...common, container_id_type: 'thread', container_id: 'omt_t' },
  ])
})
