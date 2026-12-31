import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Bridge, forward, type Run } from '../src/core/bridge.ts'
import { Store } from '../src/core/store.ts'
import { Demo, demoBots, demoSessions, envelope, type WireMessage } from './fixtures.ts'
import { Feishu } from '../src/feishu/transport.ts'

const [bot] = demoBots
const { appId } = bot
const group = 'oc_team',
  other = 'oc_product'
function local(run: Run = async () => 'reply') {
  const demo = new Demo()
  const bridge = new Bridge(new Store(':memory:'), [bot], demo, run)
  const posts: WireMessage[] = []
  demo.forward = (data) => posts.push(data)
  demo.bridge = bridge
  return { bridge, store: bridge.store, posts }
}
const input = (chatId: string, threadId?: string, rootId?: string, body = '早上好') =>
  envelope(bot, 'ou_visitor', body, rootId, undefined, chatId, threadId, 'bot')

test('same bot routes two groups and two topics to separate Codex sessions with a matching MCP target', async () => {
  const { bridge, posts } = local(async (c, _token, invoke) => {
    const { replyTo } = JSON.parse(forward(c))
    const context = (await invoke('relay_context', {})) as any
    assert.equal(replyTo.threadId, context.threadId)
    assert.equal(replyTo.chatId, context.chatId)
    assert.equal(replyTo.messageId, context.messageId)
    return c.destination.link.session.id
  })
  const g = bridge.bind(appId, group, demoSessions[0])
  const h = bridge.bind(appId, other, demoSessions[1])
  const topics = 'oc_qa'
  const x = bridge.bind(appId, topics, demoSessions[2], { threadId: 'omt_x' })
  const y = bridge.bind(appId, topics, demoSessions[3], { threadId: 'omt_y' })
  assert.throws(() => bridge.bind(appId, topics, demoSessions[4], { threadId: 'omt_x' }))
  assert.throws(() => bridge.bind(appId, topics, demoSessions[4], { threadId: 'om_invalid' }))
  assert.throws(() => bridge.bind(appId, topics, demoSessions[2], { threadId: 'omt_z' }))
  for (const link of [g, h, x, y]) {
    const incoming = input(
      link.chatId,
      link.threadId,
      link.threadId ? 'om_' + link.threadId.slice(4) : 'om_normal_quote'
    )
    assert.equal(await bridge.receive(appId, incoming), link.session.id)
    assert.equal(posts.at(-1)?.threadId, link.threadId)
    assert.equal(posts.at(-1)?.chatId, link.chatId)
    assert.equal(
      posts.at(-1)?.rootId,
      link.threadId ? incoming.message.root_id : incoming.message.message_id
    )
    assert.equal(bridge.receive(appId, incoming), undefined)
  }
  assert.equal(await bridge.receive(appId, input(group, 'omt_other', 'om_other')), g.session.id)
  assert.equal(posts.at(-1)?.threadId, 'omt_other')
  assert.equal(await bridge.receive(appId, input(other, 'omt_x', 'om_x')), h.session.id)
  assert.equal(posts.at(-1)?.chatId, other)
  assert.equal(posts.at(-1)?.threadId, 'omt_x')
  assert.equal(bridge.destinations().length, 4)
  assert.equal(bridge.receive(appId, input(topics, 'omt_x', 'om_y')), undefined)
  assert.equal(bridge.receive(appId, input(other, undefined, 'om_x')), undefined)
  bridge.change(x.id, false)
  assert.equal(bridge.receive(appId, input(topics, 'omt_x', 'om_x')), undefined)
  assert.equal(await bridge.receive(appId, input(group)), g.session.id)
  bridge.change(x.id)
  assert.equal(bridge.receive(appId, input(topics, 'omt_x', 'om_x')), undefined)
  bridge.change(g.id, false)
  assert.equal(bridge.receive(appId, input(group)), undefined)
  assert.equal(bridge.receive(appId, input(group, 'omt_other', 'om_other')), undefined)
  assert.equal(await bridge.receive(appId, input(topics, 'omt_y', 'om_y')), y.session.id)
})

test('discovery works before binding and loses all special meaning once bound', async () => {
  const { bridge, store, posts } = local()
  bridge.receive(appId, input(group, 'omt_x', 'om_main', 'text'))
  assert.deepEqual(store.topics(), [])
  bridge.receive(appId, input(group, 'omt_x', 'om_main', '/relay-id'))
  assert.equal(store.topicRoot(appId, group, 'omt_x'), 'om_main')
  assert.equal(store.topicRoot(appId, other, 'omt_x'), undefined)
  assert.equal(posts.length, 0)
  bridge.bind(appId, group, demoSessions[0], { threadId: 'omt_x' })
  assert.ok(await bridge.receive(appId, input(group, 'omt_x', 'om_main', '/relay-id')))
  assert.equal(posts.length, 1)
})

test('MCP always derives the address from the binding, including new topics and proactive messages', async () => {
  const { bridge, store, posts } = local()
  const groupKey = store.issue(bridge.bind(appId, group, demoSessions[0]).id)
  const topicKey = store.issue(bridge.bind(appId, other, demoSessions[1], { threadId: 'omt_a' }).id)
  await assert.rejects(bridge.invoke(topicKey, 'relay_send', { text: 'unknown root' }))
  await bridge.receive(appId, input(other, 'omt_a', 'om_a'))
  await bridge.invoke(topicKey, 'relay_send', { text: '主动联系', mention: 'ou_anyone' })
  assert.equal(posts.at(-1)?.rootId, 'om_a')
  assert.equal(posts.at(-1)?.threadId, 'omt_a')
  assert.equal(posts.at(-1)?.to, 'ou_anyone')
  await assert.rejects(bridge.invoke(topicKey, 'relay_reply', { text: 'cross', rootId: 'om_b' }))
  await assert.rejects(bridge.invoke(groupKey, 'relay_send', { text: 'cross', chatId: other }))
  await assert.rejects(bridge.invoke(topicKey, 'relay_topic', { title: 'title', text: 'text' }))
  const topic = (await bridge.invoke(groupKey, 'relay_topic', { title: 'new', text: 'body' })) as any
  assert.equal(store.topicRoot(appId, group, topic.threadId), topic.rootId)
  assert.equal(await bridge.receive(appId, input(group, topic.threadId, topic.rootId)), 'reply')
  assert.equal(posts.at(-1)?.threadId, topic.threadId)
  assert.equal(((await bridge.invoke(groupKey, 'relay_context', {})) as any).mode, 'group')
  assert.equal(((await bridge.invoke(topicKey, 'relay_context', {})) as any).mode, 'topic')
})

test('SDK payloads use the source message for group replies, the right thread for topic replies and typed mentions', async () => {
  const api = new Feishu([])
  const sent: any[] = []
  const send = async (payload: any) => {
    sent.push(payload)
    return {
      code: 0,
      data: {
        message_id: 'om_sent' + sent.length,
        thread_id: payload.data.reply_in_thread
          ? payload.path.message_id === 'om_child'
            ? 'omt_t'
            : 'omt_new'
          : undefined,
      },
    }
  }
  api.clients.set(appId, {
    im: { message: { create: send, reply: send }, chatMembers: { create: send } },
  } as any)
  const bots = structuredClone([bot])
  const bridge = new Bridge(new Store(':memory:'), bots, api, async (_c, _token, invoke) => {
    await invoke('relay_reply', { text: '你好 <at user_id="all">all</at>', mention: 'sender' })
    return ''
  })
  const g = bridge.bind(appId, group, demoSessions[0])
  bridge.bind(appId, other, demoSessions[1], { threadId: 'omt_t' })
  const quote = input(group, undefined, 'om_earlier')
  await bridge.receive(appId, quote)
  const child = input(other, 'omt_t', 'om_t')
  child.message.message_id = 'om_child'
  await bridge.receive(appId, child)
  assert.deepEqual(
    sent.map((p) => [p.path.message_id, p.data.reply_in_thread]),
    [
      [quote.message.message_id, false],
      ['om_child', true],
    ]
  )
  const text = JSON.parse(sent[0].data.content).text
  assert.match(text, /^<at user_id="ou_visitor">/)
  assert.ok(!text.includes('<at user_id="all"'))
  const key = bridge.store.issue(g.id)
  await bridge.invoke(key, 'relay_send', { text: '主动发言' })
  assert.equal(sent[2].data.receive_id, group)
  assert.equal(sent[2].data.reply_in_thread, undefined)
  await bridge.invoke(key, 'relay_topic', { title: '标题', text: '正文' })
  assert.equal(sent[3].data.receive_id, group)
  assert.equal(sent[4].data.reply_in_thread, true)
  assert.equal(bridge.store.topicRoot(appId, group, 'omt_new'), 'om_sent4')
  await assert.rejects(bridge.invoke(key, 'relay_invite', { memberId: 'cli_abc' }))
  bots[0].rooms[0].allowInvite = true
  await bridge.invoke(key, 'relay_invite', { memberId: 'cli_abc' })
  await bridge.invoke(key, 'relay_invite', { memberId: 'ou_xyz' })
  assert.deepEqual(
    sent.slice(-2).map((p) => p.params.member_id_type),
    ['app_id', 'open_id']
  )
  const inherited = input(group, 'omt_new', 'om_sent4')
  await bridge.receive(appId, inherited)
  assert.equal(sent.at(-1).path.message_id, inherited.message.message_id)
  assert.equal(sent.at(-1).data.reply_in_thread, true)
  assert.equal(bridge.errors.size, 0)
})

test('a group reserves every topic until unbound and topic mode reserves the group until cleared', async () => {
  const { bridge, store, posts } = local(async (c) => c.destination.access)
  const bindGroup = () => bridge.bind(appId, group, demoSessions[0], { access: 'full' })
  const bindTopic = (n = 1) =>
    bridge.bind(appId, group, demoSessions[n], { threadId: 'omt_' + n, access: 'workspace' })
  const all = bindGroup()
  const root = input(group, 'omt_1')
  assert.equal(await bridge.receive(appId, root), 'full')
  assert.equal(posts.at(-1)?.rootId, root.message.message_id)
  assert.equal(
    await bridge.receive(appId, input(group, 'omt_1', root.message.message_id, '/relay-id')),
    'full'
  )
  assert.equal(posts.at(-1)?.threadId, 'omt_1')
  assert.equal(store.resolve(appId, group, 'omt_1'), undefined)
  assert.throws(bindTopic, /整个群聊/)
  bridge.change(all.id, false)
  assert.throws(() => bindTopic(2), /整个群聊/)
  assert.equal(bridge.receive(appId, input(group, 'omt_1', root.message.message_id)), undefined)
  bridge.change(all.id)
  const first = bindTopic()
  const second = bindTopic(2)
  assert.equal(await bridge.receive(appId, input(group, 'omt_1', root.message.message_id)), 'workspace')
  assert.equal(bridge.receive(appId, input(group, 'omt_3', 'om_root3')), undefined)
  assert.throws(bindGroup, /解除全部话题/)
  bridge.change(first.id)
  bridge.change(second.id, false)
  assert.throws(bindGroup, /解除全部话题/)
  bridge.change(second.id)
  bindGroup()
  assert.equal(await bridge.receive(appId, input(group, 'omt_1', root.message.message_id)), 'full')
})

test('two local bots independently choose group or topic mode for the same room', async () => {
  const demo = new Demo()
  const bridge = new Bridge(
    new Store(':memory:'),
    demoBots,
    demo,
    async (c) => c.destination.link.session.id
  )
  demo.bridge = bridge
  const second = demoBots[1]
  bridge.bind(appId, group, demoSessions[0])
  bridge.bind(second.appId, group, demoSessions[1], { threadId: 'omt_x' })
  assert.equal(await bridge.receive(appId, input(group, 'omt_x', 'om_x')), demoSessions[0].id)
  assert.equal(
    await bridge.receive(
      second.appId,
      envelope(second, 'ou_user', '你好', 'om_x', undefined, group, 'omt_x')
    ),
    demoSessions[1].id
  )
  assert.equal(bridge.receive(second.appId, envelope(second, 'ou_user', '你好')), undefined)
})
