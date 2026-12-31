import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Bridge, forward, type Run } from '../src/core/bridge.ts'
import { Demo, demoBots, demoSessions, envelope, type WireMessage } from './fixtures.ts'
import { Store } from '../src/core/store.ts'
import { type Conversation, type History, type Invoke, Problem } from '../src/model.ts'

const bot = demoBots[0]
const app = bot.appId
const base = 1700000000000
function local(run: Run) {
  const store = new Store(':memory:')
  const demo = new Demo()
  const bridge = new Bridge(store, [bot], demo, run)
  const posts: WireMessage[] = []
  demo.bridge = bridge
  demo.forward = (msg) => posts.push(msg)
  const link = bridge.bind(app, 'oc_team', demoSessions[0])
  const send = (n: number) => {
    const data = envelope(bot, 'ou_' + n, '内容' + n, undefined, 'om_' + n)
    data.message.create_time = String(base + n)
    return bridge.receive(app, data)
  }
  return { bridge, posts, store, demo, link, send }
}

test('three live mentions share one run but retain separate reply and history addresses', async () => {
  const collected: Conversation[] = []
  const finish = Promise.withResolvers<string>()
  const steered = Promise.withResolvers<void>()
  let calls = 0
  let invoke!: Invoke
  const { store, bridge, link, demo, send, posts } = local(async (c, _key, call, _signal, ready) => {
    invoke = call
    calls++
    collected.push(c)
    ready(async (extra) => {
      collected.push(extra)
      if (collected.length === 3) steered.resolve()
      return true
    })
    return finish.promise
  })
  demo.listHistory = async () => ({
    items: [25, 15, 5].map((n) => ({
      message_id: 'om_' + n,
      chat_id: 'oc_team',
      create_time: String(base + n),
      body: { content: '前文' + n },
    })),
  })
  const pending = [send(10), send(20), send(30)]
  await steered.promise
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(calls, 1)
  assert.equal(store.checkpoint(link.id), undefined)
  assert.deepEqual(
    collected.map((c) => c.history!.messages.map((m) => m.text)),
    [['前文5'], ['前文15'], ['前文25']]
  )
  const prompt = JSON.parse(forward(collected[2]))
  assert.equal(prompt.replyTo.messageId, 'om_30')
  assert.match(prompt.communicationPreference, /过程.*不传 mention/)
  assert.match(prompt.communicationPreference, /正式.*mention="sender"/)
  assert.equal(((await invoke('relay_context', {})) as any).messageId, 'om_30')
  const source = (await invoke('relay_context', { messageId: 'om_10' })) as any
  assert.equal(source.sender.openId, 'ou_10')
  assert.equal(source.received.length, 3)
  const early = (await invoke('relay_history', { messageId: 'om_20' })) as History
  assert.deepEqual(
    early.messages.map((m) => m.text),
    ['前文5', '前文15']
  )
  await invoke('relay_reply', { text: '给最近发送者', mention: 'sender' })
  assert.equal(posts.at(-1)?.to, 'ou_30')
  for (const name of ['relay_context', 'relay_history', 'relay_reply'] as const)
    await assert.rejects(
      invoke(name, { messageId: 'om_unknown', ...(name === 'relay_reply' ? { text: '私信' } : {}) }),
      /本轮/
    )
  await invoke('relay_send', { text: '正在看' })
  await invoke('relay_reply', { text: '阶段进展', messageId: 'om_20' })
  await invoke('relay_reply', { text: '第一个结论', messageId: 'om_10', mention: 'sender' })
  await invoke('relay_reply', { text: '最后一个结论', messageId: 'om_30', mention: 'sender' })
  finish.resolve('避免重复')
  await Promise.all(pending)
  assert.deepEqual(
    posts.map((p) => [p.rootId, p.to]),
    [
      ['om_30', 'ou_30'],
      [undefined, undefined],
      ['om_20', undefined],
      ['om_10', 'ou_10'],
      ['om_30', 'ou_30'],
    ]
  )
  assert.equal(store.checkpoint(link.id)?.messageId, 'om_30')
  assert.equal(bridge.errors.size, 0)
  await assert.rejects(invoke('relay_context', {}))
})

test('when a steer races completion, only definitive rejection starts a fresh turn', async () => {
  for (const accepted of [false, true]) {
    const finish = Promise.withResolvers<string>()
    const starts: string[] = []
    const { send, posts, store, link } = local(async (c, _t, invoke, _s, ready) => {
      starts.push(c.message.messageId)
      if (starts.length > 1) return '下一轮'
      ready(async () => {
        await invoke('relay_reply', { text: '原轮次', messageId: c.message.messageId })
        finish.resolve('原轮次')
        await new Promise((resolve) => setImmediate(resolve))
        return accepted
      })
      return finish.promise
    })
    await Promise.all([send(10), send(20)])
    assert.deepEqual(starts, accepted ? ['om_10'] : ['om_10', 'om_20'])
    assert.deepEqual(
      posts.map((p) => p.text),
      accepted ? ['原轮次'] : ['原轮次', '下一轮']
    )
    assert.equal(store.checkpoint(link.id)?.messageId, 'om_20')
  }
})

test('uncertain steer does not retry or advance past an unconfirmed message', async () => {
  const finish = Promise.withResolvers<string>()
  let count = 0
  const { send, store, link, bridge } = local(async (_c, _t, _i, _s, ready) => {
    count++
    ready(async () => {
      throw new Problem('插入未确认')
    })
    return finish.promise
  })
  const first = send(10)
  assert.equal(await send(20), undefined)
  finish.resolve('原消息')
  await first
  assert.equal(count, 1)
  assert.equal(store.checkpoint(link.id)?.messageId, 'om_10')
  assert.equal(bridge.errors.get(link.id), '插入未确认')
})
test('pausing while steering revokes the entire turn and discards provisional checkpoints', async () => {
  const inserting = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  let call!: Invoke
  const { send, store, link, bridge, posts } = local(async (_c, _t, invoke, _s, ready) => {
    call = invoke
    ready(async () => {
      inserting.resolve()
      await gate.promise
      return true
    })
    await gate.promise
    return '不应发送'
  })
  const pending = [send(10), send(20)]
  await inserting.promise
  bridge.change(link.id, false)
  gate.resolve()
  await Promise.all(pending)
  await assert.rejects(call('relay_reply', { text: '不应发送', messageId: 'om_10' }))
  assert.equal(posts.length, 0)
  assert.equal(store.checkpoint(link.id), undefined)
})
test('a shared interactive run cannot publish its local answer automatically', async () => {
  const { bridge, posts, store, link, send } = local(async (_c, _t, _i, _s, _ready, shared) => {
    shared()
    return '仅供本机用户阅读'
  })
  await send(10)
  assert.equal(posts.length, 0)
  assert.equal(store.checkpoint(link.id), undefined)
  assert.match(bridge.errors.get(link.id)!, /未通过 MCP/)
})

test(
  'a group turn can be steered from two inherited topics without mixing addresses or history',
  { timeout: 5000 },
  async () => {
    const collected: Conversation[] = []
    const finish = Promise.withResolvers<string>()
    const steered = Promise.withResolvers<void>()
    let invoke!: Invoke
    let calls = 0
    const { store, bridge, link, demo, send, posts } = local(async (c, _key, call, _signal, ready) => {
      calls++
      invoke = call
      collected.push(c)
      ready(async (extra) => {
        collected.push(extra)
        if (collected.length === 4) steered.resolve()
        return true
      })
      return finish.promise
    })
    const topics = [undefined, 'omt_a', 'omt_b']
    demo.listHistory = async () => ({
      items: topics.flatMap((thread_id, index) =>
        [5, 25].map((n) => ({
          message_id: 'om_line' + index + '_' + n,
          chat_id: link.chatId,
          thread_id,
          create_time: String(base + n),
          body: { content: (thread_id ?? 'group') + n },
        }))
      ),
    })
    const topic = (name: string, n: number) => {
      const data = envelope(
        bot,
        'ou_' + n,
        '工作',
        'om_root_' + name,
        'om_' + n,
        link.chatId,
        'omt_' + name
      )
      data.message.create_time = String(base + n)
      return bridge.receive(app, data)
    }
    const work = [send(10), topic('a', 20), topic('b', 30), topic('a', 40)]
    await steered.promise
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(calls, 1)
    assert.deepEqual(
      collected.map((c) => c.destination.link.id),
      Array(4).fill(link.id)
    )
    assert.deepEqual(
      collected.map((c) => c.history?.messages.map((m) => m.text)),
      [['group5'], ['omt_a5'], ['omt_b5', 'omt_b25'], ['omt_a25']]
    )
    const addr = JSON.parse(forward(collected[1])).replyTo
    assert.deepEqual(
      [addr.mode, addr.threadId, addr.rootId, addr.inherited],
      ['topic', 'omt_a', 'om_root_a', true]
    )
    const lookup = (await invoke('relay_context', { messageId: 'om_30' })) as any
    assert.equal(lookup.bindingId, link.id)
    assert.equal(lookup.threadId, 'omt_b')
    assert.equal(lookup.inherited, true)
    assert.deepEqual(
      lookup.received.map((m: any) => m.threadId),
      [...topics, 'omt_a']
    )
    const manual = (await invoke('relay_history', { messageId: 'om_30' })) as History
    assert.deepEqual(
      manual.messages.map((m) => m.text),
      ['omt_b5', 'omt_b25']
    )
    await invoke('relay_send', { text: '默认跟随最近来信' })
    await invoke('relay_send', { target: 'group', text: '群里汇总', mention: 'sender' })
    await invoke('relay_reply', {
      messageId: 'om_20',
      target: 'topic',
      threadId: 'omt_b',
      text: '在 B 同步 A',
      mention: 'sender',
    })
    await invoke('relay_send', { text: '进度', messageId: 'om_30' })
    await invoke('relay_reply', { markdown: '**结论**', messageId: 'om_10', mention: 'sender' })
    await invoke('relay_reply', { text: '结果', messageId: 'om_20', mention: 'sender' })
    await invoke('relay_send', { text: '在群里', messageId: 'om_10' })
    await invoke('relay_reply', { text: '继续', messageId: 'om_40' })
    finish.resolve('')
    await Promise.all(work)
    assert.deepEqual(
      posts.map((p) => [p.threadId, p.parentId, p.to]),
      [
        ['omt_a', 'om_root_a', undefined],
        [undefined, undefined, 'ou_40'],
        ['omt_b', 'om_root_b', 'ou_20'],
        ['omt_b', 'om_root_b', undefined],
        [undefined, 'om_10', 'ou_10'],
        ['omt_a', 'om_20', 'ou_20'],
        [undefined, undefined, undefined],
        ['omt_a', 'om_40', undefined],
      ]
    )
    assert.equal(store.checkpoint(link.id)?.messageId, 'om_10')
    assert.equal(bridge.errors.size, 0)
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM history_sync').get()?.n, 3)
    bridge.change(link.id)
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM history_sync').get()?.n, 0)
  }
)
