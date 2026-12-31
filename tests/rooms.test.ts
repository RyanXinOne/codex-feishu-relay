import assert from 'node:assert/strict'
import { test } from 'node:test'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Bridge } from '../src/core/bridge.ts'
import { Feishu } from '../src/feishu/transport.ts'
import { configSchema, type JoinedRoom } from '../src/model.ts'
import { Store } from '../src/core/store.ts'
import { TopicDirectory } from '../src/feishu/topics.ts'
import { Demo, demoBot, demoSessions, envelope, testApp } from './fixtures.ts'

const bot = demoBot('本机机器人', 0)
const { appId } = bot
const room = { chatId: 'oc_fresh', name: '新群' }

test('Feishu lists all pages of joined active groups for this bot without owner or member data', async () => {
  const api = new Feishu([])
  const tokens: string[] = []
  const list = async ({ params }: any) => {
    tokens.push(params.page_token)
    assert.equal(params.page_size, 100)
    const items = params.page_token
      ? [
          { chat_id: 'oc_1', name: '一群', owner_id: 'ou_private' },
          { chat_id: 'oc_2', name: '二群', external: true, chat_mode: 'topic' },
          { chat_id: 'oc_3' },
        ]
      : [
          { chat_id: 'oc_1', name: '一群', tenant_key: bot.tenant },
          { chat_id: 'oc_other', tenant_key: 'different' },
          { chat_id: 'oc_dm', chat_mode: 'p2p' },
          { chat_id: 'oc_gone', chat_status: 'dissolved_save' },
          { chat_id: 'not-a-chat' },
        ]
    return { code: 0, data: { items, has_more: !params.page_token, page_token: 'next' } }
  }
  api.clients.set(appId, { im: { chat: { list } } } as any)
  assert.deepEqual(await api.joinedRooms(bot), [
    { chatId: 'oc_1', name: '一群', external: false },
    { chatId: 'oc_2', name: '二群', external: true },
    { chatId: 'oc_3', name: 'oc_3', external: false },
  ])
  assert.deepEqual(tokens, [undefined, 'next'])
  await assert.rejects(api.joinedRooms(demoBot('其他机器人', 1)), /未找到/)
  api.clients.set(appId, {
    im: { chat: { list: async () => ({ code: 0, data: { has_more: true, page_token: 'loop' } }) } },
  } as any)
  await assert.rejects(api.joinedRooms(bot), /分页异常/)
})

test('discovering a room does not grant it access. Its group and topic bindings survive a restart without editing config', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-discovery-'))
  const path = join(dir, 'bindings.sqlite')
  const settings = configSchema.parse({ bots: [{ ...bot, rooms: undefined }] })
  const local = settings.bots[0]
  const open = () => {
    const t = new Demo()
    return (t.bridge = new Bridge(new Store(path), settings.bots, t, async (c, _token, invoke) => {
      const result = (await invoke('relay_context', {})) as any
      assert.equal(result.group, room.name)
      assert.equal(result.allowInvite, false)
      return c.destination.link.session.id
    }))
  }
  let b = open()
  const msg = (text: string, topic?: string) =>
    envelope(bot, 'ou_other', text, topic ? 'om_root' : undefined, undefined, room.chatId, topic)
  try {
    assert.equal(b.receive(appId, msg('未绑定')), undefined)
    b.receive(appId, msg('/relay-id', 'omt_topic'))
    assert.equal(b.store.topicRoot(appId, room.chatId, 'omt_topic'), 'om_root')
    assert.throws(() => b.bind(appId, room.chatId, demoSessions[0]))
    const group = b.bind(appId, room.chatId, demoSessions[0], {}, room)
    const key = b.store.issue(group.id)
    assert.equal(await b.receive(appId, msg('话题继承', 'omt_topic')), demoSessions[0].id)
    const topic = () => b.bind(appId, room.chatId, demoSessions[1], { threadId: 'omt_topic' }, room)
    assert.throws(topic, /整个群聊/)
    b.close()
    b.store.db.close()
    b = open()
    assert.deepEqual(local.rooms, [])
    assert.equal(await b.receive(appId, msg('群聊')), demoSessions[0].id)
    assert.equal(await b.receive(appId, msg('话题', 'omt_topic')), demoSessions[0].id)
    assert.equal(((await b.invoke(key, 'relay_context', {})) as any).chatId, room.chatId)
    await assert.rejects(b.invoke(key, 'relay_invite', { memberId: 'ou_user' }), /未开启邀请/)
    b.change(group.id)
    topic()
    b.close()
    b.store.db.close()
    b = open()
    assert.equal(b.receive(appId, msg('已解绑')), undefined)
    assert.equal(await b.receive(appId, msg('独立话题', 'omt_topic')), demoSessions[1].id)
  } finally {
    b.close()
    b.store.db.close()
    rmSync(dir, { force: true, recursive: true })
  }
})

test('authenticated picker rechecks the selected bot at bind time, ignores stale membership and falls back only to configured rooms', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-directory-'))
  const probe = createServer()
  probe.listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const port = (probe.address() as AddressInfo).port
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  const app = testApp({ port, dir })
  let rooms: JoinedRoom[] = [room]
  const adapter = app.bridge.transport as Demo
  adapter.joinedRooms = async (b) => (b.appId === appId ? rooms : [])
  app.server.listen(port, '127.0.0.1')
  await once(app.server, 'listening')
  const action = (body: object, auth = true) =>
    fetch('http://127.0.0.1:' + port + '/api/action', {
      method: 'POST',
      body: JSON.stringify(body),
      headers: {
        'Content-Type': 'application/json',
        'X-Relay': 'console',
        Authorization: 'Bearer ' + (auth ? readFileSync(app.adminFile, 'utf8') : 'invalid'),
      },
    })
  const picker = { op: 'rooms', appId }
  const bind = { op: 'bind', appId, chatId: room.chatId, sessionId: demoSessions[3].id }
  try {
    assert.equal((await action(picker, false)).status, 401)
    const grant = { op: 'defaultAccess', access: 'full' }
    assert.equal((await action(grant, false)).status, 401)
    assert.equal((await action({ ...grant, access: 'invalid' })).status, 400)
    assert.equal((await action({ op: 'access', access: 'full', id: 'missing' })).status, 400)
    assert.equal(app.bridge.store.defaultAccess(), 'workspace')
    assert.deepEqual(await (await action(picker)).json(), { items: [room] })
    assert.equal((await action({ ...picker, appId: 'cli_unowned' })).status, 400)
    assert.equal((await action({ ...bind, appId: 'cli_demo1' })).status, 400)
    assert.equal((await action({ ...bind, discovered: room })).status, 400)
    const topicRequest = { op: 'topics', appId, chatId: room.chatId }
    assert.equal((await action(topicRequest, false)).status, 401)
    assert.equal((await action({ ...topicRequest, chatId: 'oc_other' })).status, 400)
    adapter.topicPage = async () => ({
      items: [
        {
          chat_id: room.chatId,
          message_id: 'om_start',
          thread_id: 'omt_result',
          msg_type: 'text',
          body: { content: JSON.stringify({ text: '仅限当前管理页面预览' }) },
        },
      ],
    })
    const result = await (await action(topicRequest)).json()
    assert.deepEqual(result.items, [{ threadId: 'omt_result', title: '仅限当前管理页面预览' }])
    assert.equal(app.bridge.store.topicRoot(appId, room.chatId, 'omt_result'), undefined)
    const bindTopic = { ...bind, threadId: 'omt_result', sessionId: demoSessions[4].id }
    assert.equal((await action({ ...bindTopic, rootId: 'om_fake' })).status, 400)
    assert.equal((await action({ ...bindTopic, sessionId: demoSessions[0].id })).status, 400)
    assert.equal(app.bridge.store.topicRoot(appId, room.chatId, 'omt_result'), undefined)
    const saved = await (await action(bindTopic)).json()
    assert.equal(app.bridge.store.topicRoot(appId, room.chatId, 'omt_result'), 'om_start')
    assert.doesNotMatch(
      JSON.stringify([app.bridge.store.links(), app.bridge.store.topics()]),
      /当前管理页面/
    )
    const posts: string[] = []
    adapter.forward = (post) => {
      if (post.rootId) posts.push(post.rootId)
    }
    await app.bridge.invoke(app.bridge.store.issue(saved.id), 'relay_send', { text: 'hello' })
    assert.deepEqual(posts, ['om_start'])
    rooms = []
    assert.equal((await action(bind)).status, 400)
    assert.deepEqual(await (await action(picker)).json(), { items: [] })
    adapter.joinedRooms = async () => {
      throw Error('private provider detail')
    }
    const response = await (await action(picker)).json()
    assert.match(response.warning, /读取群信息权限/)
    assert.doesNotMatch(response.warning, /private provider/)
    assert.deepEqual(
      response.items.map((r: JoinedRoom) => r.chatId),
      bot.rooms.map((r) => r.chatId)
    )
    assert.equal((await action(bind)).status, 400)
    const groupLink = app.bridge.store.resolve(appId, 'oc_product')!
    for (const enabled of [true, false]) {
      if (!enabled) app.bridge.change(groupLink.id, false)
      const rejected = await action({ ...bind, chatId: 'oc_product', threadId: 'omt_contract_product' })
      assert.equal(rejected.status, 400)
      assert.match((await rejected.json()).error, /整个群聊/)
    }
    app.bridge.change(groupLink.id)
    const identified = { ...bind, chatId: 'oc_product', threadId: 'omt_unique' }
    assert.equal((await action(identified)).status, 400)
    app.bridge.receive(
      appId,
      envelope(bot, 'ou_member', '/relay-id', 'om_seen', undefined, 'oc_product', 'omt_unique')
    )
    assert.equal((await action({ ...identified, chatId: 'oc_team' })).status, 400)
    assert.equal((await action(identified)).status, 200)
    assert.equal(app.bridge.store.topicRoot(appId, 'oc_product', 'omt_unique'), 'om_seen')
    assert.equal(app.bridge.store.resolve(appId, room.chatId), undefined)
  } finally {
    app.close()
    app.bridge.store.db.close()
    rmSync(dir, { force: true, recursive: true })
  }
})

test('topic previews scan only roots, hide other chat content, and isolate continuation tokens by bot and chat', async () => {
  const directory = new TopicDirectory()
  const { chatId } = room
  const root = {
    msg_type: 'post',
    chat_id: chatId,
    thread_id: 'omt_rich',
    message_id: 'om_start',
    body: {
      content: JSON.stringify({ title: '需求评审', content: [[{ tag: 'text', text: '测试接口' }]] }),
    },
  }
  const privateRow = {
    ...root,
    thread_id: 'omt_secret',
    message_id: 'om_secret',
    body: { content: 'hidden' },
  }
  const received: (string | undefined)[] = []
  const source = {
    topicPage: async (app: string, chat: string, token?: string) => {
      assert.equal(app, appId)
      assert.equal(chat, chatId)
      received.push(token)
      if (token === 'last')
        return { items: [{ ...root, thread_id: 'omt_image', message_id: 'om_image', msg_type: 'image' }] }
      if (token === 'next') return { items: [root], next: 'last' }
      return {
        items: [
          root,
          { ...privateRow, root_id: root.message_id },
          { ...privateRow, deleted: true },
          { ...privateRow, chat_id: 'oc_another' },
          { ...privateRow, thread_id: undefined },
        ],
        next: 'next',
      }
    },
  }
  const first = await directory.read(source, appId, chatId)
  assert.deepEqual(first.items, [{ threadId: 'omt_rich', title: '需求评审 测试接口' }])
  assert.ok(first.cursor)
  assert.doesNotMatch(JSON.stringify(first), /last|hidden|om_secret|omt_secret/)
  await assert.rejects(directory.read(source, 'cli_other', chatId, first.cursor), /分页已过期/)
  await assert.rejects(directory.read(source, appId, 'oc_other', first.cursor), /分页已过期/)
  const rest = await directory.read(source, appId, chatId, first.cursor)
  assert.deepEqual(rest.items, [{ threadId: 'omt_image', title: '图片话题' }])
  assert.deepEqual(received, [undefined, 'next', 'last'])
  assert.equal(directory.resolve(appId, chatId, 'omt_rich')?.rootId, 'om_start')
  assert.equal(directory.resolve(appId, 'oc_other', 'omt_rich'), undefined)
  assert.equal(directory.resolve(appId, chatId, 'omt_secret'), undefined)
})
