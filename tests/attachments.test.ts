import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { setTimeout as wait } from 'node:timers/promises'
import sharp from 'sharp'
import { Bridge, forward, type Run } from '../src/core/bridge.ts'
import { Store, ticket } from '../src/core/store.ts'
import { turnInput } from '../src/codex/runtime.ts'
import { Feishu } from '../src/feishu/transport.ts'
import { resources } from '../src/feishu/resources.ts'
import { mcpContent } from '../src/feishu/attachments.ts'
import type {
  Attachment,
  Conversation,
  HistoryRow,
  Resource,
  Transport,
  Destination,
} from '../src/model.ts'
import { Demo, demoBots, demoSessions, envelope } from './fixtures.ts'

const bot = demoBots[0],
  chat = bot.rooms[0].chatId
const png = await sharp({ create: { width: 1800, height: 50, channels: 3, background: '#0066ff' } })
  .png()
  .toBuffer()
const picture = { tag: 'img', image_key: 'img_1' }
const video = { tag: 'media', file_key: 'file_2', image_key: 'img_poster', file_name: '机器人.MP4' }
const file = { tag: 'file', file_key: 'file_3', file_name: '../../检查表.csv' }
const rich = {
  content: [
    [
      { tag: 'at', user_id: '@_user_1' },
      { tag: 'text', text: '对比前面的数据' },
    ],
    [picture],
    [video],
    [file],
  ],
}
const base = 1750000000000
function event(n: number, body: object = rich) {
  const ev = envelope(bot, 'ou_user', '', undefined, 'om_' + n)
  Object.assign(ev.message, {
    message_type: 'post',
    create_time: String(base + n),
    content: JSON.stringify(body),
  })
  return ev
}
function row(n: number, type: string, body: object): HistoryRow {
  return {
    message_id: 'om_' + n,
    chat_id: chat,
    create_time: String(base + n),
    msg_type: type,
    body: { content: JSON.stringify(body) },
  }
}
function fixture(t: TestContext, run?: Run) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-media-'))
  const demo = new Demo()
  const rows: HistoryRow[] = [],
    downloads: Resource[] = [],
    turns: Conversation[] = []
  demo.listHistory = async () => ({ items: rows })
  const transport: Transport = demo
  transport.resource = async function* (_d, ref) {
    downloads.push(ref)
    if (ref.kind === 'image') yield png
    else yield Buffer.from('data-' + ref.key)
  }
  const key = ticket()
  const store = new Store(':memory:')
  const bridge = new Bridge(
    store,
    [bot],
    demo,
    run ??
      (async (c) => {
        turns.push(c)
        return 'ok'
      }),
    key,
    dir
  )
  demo.bridge = bridge
  const link = bridge.bind(bot.appId, chat, demoSessions[0])
  const token = store.issue(link.id)
  t.after(() => {
    bridge.close()
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const read = async (attachmentId: string, auth = token) => {
    const result = (await bridge.invoke(auth, 'relay_context', { attachmentId })) as {
      attachments: Attachment[]
    }
    return result.attachments[0]
  }
  return {
    dir,
    transport,
    bridge,
    link,
    store,
    turns,
    rows,
    downloads,
    token,
    key,
    read,
    send: (n: number) => bridge.receive(bot.appId, event(n)),
  }
}

test('only Feishu media fields qualify, including localized posts, never nested text, cards, URLs or covers', () => {
  const parse = (type: string, body: object) => resources('om_orig', type, JSON.stringify(body))
  assert.deepEqual(
    parse('post', { post: { zh_cn: rich, en_us: rich } }).map((r) => r.key),
    ['img_1', 'file_2', 'file_3']
  )
  assert.equal(parse('media', video)[0].kind, 'video')
  assert.equal(parse('image', picture)[0].kind, 'image')
  assert.equal(parse('file', file)[0].name, '检查表.csv')
  const delivered = parse('post', {
    content: [[picture]],
    content_v2: [[{ tag: 'md', text: '评测结果' }], [picture], [video]],
    files: [
      { file_key: file.file_key, file_name: '评测.csv' },
      { key: 'file_folder', is_folder: true },
    ],
  })
  assert.deepEqual(
    delivered.map((r) => r.key),
    ['img_1', 'file_2', 'file_3']
  )
  assert.equal(delivered[2].name, '评测.csv')
  for (const type of ['text', 'interactive', 'merge_forward']) assert.deepEqual(parse(type, rich), [])
  assert.deepEqual(
    parse('post', {
      content: [
        [
          { tag: 'text', text: JSON.stringify(picture), image_key: 'img_fake' },
          { tag: 'img', image_key: '../other' },
          { tag: 'file', file_key: 'https://example.com' },
        ],
      ],
    }),
    []
  )
  assert.deepEqual(resources('om_x', 'image', 'not-json'), [])
})

test('live and incremental images are native Codex input; files and videos stay lazy and scoped', async (t) => {
  const { rows, downloads, turns, send, bridge, link, read, store, dir, token } = fixture(t)
  const unmentioned = event(2)
  unmentioned.message.mentions = []
  assert.equal(bridge.receive(bot.appId, unmentioned), undefined)
  assert.equal(downloads.length, 0)
  await send(5)
  rows.push(
    row(6, 'image', picture),
    row(7, 'media', video),
    row(8, 'file', file),
    { ...row(9, 'image', picture), thread_id: 'omt_elsewhere' },
    row(3, 'image', picture)
  )
  await send(10)
  const c = turns[1],
    items = c.attachments!
  assert.equal(c.history?.mode, 'incremental')
  assert.deepEqual(
    items.map((a) => a.messageId),
    ['om_10', 'om_10', 'om_10', 'om_8', 'om_7', 'om_6']
  )
  assert.deepEqual(downloads.map((a) => a.messageId).sort(), ['om_10', 'om_5', 'om_6'])
  assert.ok(downloads.every((ref) => ref.key === 'img_1'))
  const input = turnInput(c, false)
  assert.deepEqual(
    input.slice(1),
    items.filter((a) => a.preview).map((a) => ({ type: 'localImage', path: a.preview }))
  )
  assert.equal(input.length, 3)
  assert.equal(JSON.parse(forward(c)).message.content, JSON.stringify(rich))
  assert.doesNotMatch(forward(c), /base64|data:image/)
  assert.doesNotMatch(forward(c, 'queue'), /base64|data:image/)
  assert.equal((await sharp(items[0].preview!).metadata()).width, 1600)
  assert.deepEqual(readFileSync(items[0].path!), png)
  const other = bridge.bind(bot.appId, 'oc_product', demoSessions[1], {
    threadId: 'omt_other',
    rootId: 'om_other',
  })
  const otherKey = store.issue(other.id)
  await assert.rejects(read(items[1].attachmentId, otherKey), /当前绑定/)
  await assert.rejects(bridge.invoke(token, 'relay_context', { file_key: 'file_2', path: '/tmp/foo' }))
  assert.ok(items.filter((a) => a.kind !== 'image').every((a) => !a.path && !a.preview))
  const [one, two] = await Promise.all([read(items[1].attachmentId), read(items[1].attachmentId)])
  assert.equal(one.path, two.path)
  assert.equal(readFileSync(one.path!, 'utf8'), 'data-file_2')
  assert.equal(downloads.length, 4)
  const sheet = await read(items[3].attachmentId)
  assert.equal(downloads.at(-1)?.messageId, 'om_8')
  assert.ok(sheet.path!.startsWith(join(dir, 'attachments')))
  assert.equal(readFileSync(sheet.path!, 'utf8'), 'data-file_3')
  if (process.platform !== 'win32') assert.equal(statSync(sheet.path!).mode & 0o777, 0o600)
  bridge.change(link.id, false)
  bridge.change(link.id, true)
  await assert.rejects(read(items[1].attachmentId, store.issue(link.id)), /过期/)
  for (let i = 0; i < 40 && existsSync(sheet.path!); i++) await wait(10)
  assert.ok(!existsSync(sheet.path!))
})

test('manual history renders real MCP image blocks and preserves the 24k text budget, even for clipped posts', async (t) => {
  const { rows, downloads, bridge, token, read } = fixture(t)
  rows.push(
    { ...row(9, 'image', picture), deleted: true },
    { ...row(8, 'image', picture), chat_id: 'oc_other' },
    row(7, 'post', { ...rich, title: '测试'.repeat(18000) })
  )
  const page = (await bridge.invoke(token, 'relay_history', {})) as {
    attachments: Attachment[]
    messages: HistoryRow[]
  }
  assert.ok(JSON.stringify(page.messages).length <= 24000)
  assert.equal(page.attachments.length, 3)
  const data = await mcpContent(page)
  assert.deepEqual(
    data.map((c) => c.type),
    ['text', 'text', 'image']
  )
  const image = data[2]
  assert.ok(image.type === 'image' && image.mimeType === 'image/jpeg')
  assert.equal((await sharp(Buffer.from(image.data, 'base64')).metadata()).format, 'jpeg')
  assert.deepEqual(
    downloads.map((ref) => ref.key),
    ['img_1']
  )
  const fromHistory = await read(page.attachments[2].attachmentId)
  assert.equal(readFileSync(fromHistory.path!, 'utf8'), 'data-file_3')
  assert.equal(downloads.at(-1)?.messageId, 'om_7')
})

test('queued metadata stays with its individual @, context never eagerly downloads files or video', async (t) => {
  const { key, rows, bridge, send, downloads, link } = fixture(
    t,
    async (_c, _t, _i, _s, _r, external) => {
      external('queue')
      return ''
    }
  )
  rows.push(row(1, 'image', picture), row(2, 'media', video))
  await send(5)
  await send(10)
  const lookup = (n: number) =>
    bridge.invoke(key, 'relay_context', { messageId: 'om_' + n }, link.session.id)
  assert.equal((await mcpContent(await lookup(5))).filter((c) => c.type === 'image').length, 2)
  assert.equal((await mcpContent(await lookup(10))).filter((c) => c.type === 'image').length, 1)
  assert.ok(downloads.every((ref) => ref.kind === 'image'))
  await assert.rejects(bridge.invoke(key, 'relay_context', { messageId: 'om_5' }, demoSessions[1].id))
})

test('in-turn metadata stays with its own @, context never eagerly downloads files or video', async (t) => {
  const images: number[] = []
  const { key, rows, bridge, send, downloads, link } = fixture(t, async (c, _k, invoke) => {
    const content = await mcpContent(await invoke('relay_context', { messageId: c.message.messageId }))
    images.push(content.filter((item) => item.type === 'image').length)
    return 'ok'
  })
  rows.push(row(1, 'image', picture), row(2, 'media', video))
  await send(5)
  await send(10)
  assert.deepEqual(images, [2, 1])
  assert.ok(downloads.every((ref) => ref.kind === 'image'))
  for (const id of [demoSessions[1].id, link.session.id])
    await assert.rejects(bridge.invoke(key, 'relay_context', { messageId: 'om_5' }, id))
})

test('download and decode failures stay local to each attachment and retry succeeds without leaking raw SDK errors', async (t) => {
  const { transport, bridge, turns, link, send, read } = fixture(t)
  let attempt = 0
  transport.resource = async function* () {
    if (++attempt === 1) throw new Error('raw-private-sdk-detail')
    yield attempt === 2 ? Buffer.from('not-image') : png
  }
  await send(30)
  const a = turns[0].attachments![0]
  assert.ok(a.notice && !a.preview && !a.path)
  assert.doesNotMatch(forward(turns[0]), /raw-private-sdk-detail/)
  await send(31)
  assert.match(turns[1].attachments![0].notice!, /解码/)
  assert.ok((await read(a.attachmentId)).preview)
  assert.equal(bridge.errors.has(link.id), false)
})

test('Feishu uses the original message and typed resource, checks ranges, size and response completeness', async () => {
  const client = new Feishu([])
  const dest = { bot } as Destination
  const calls: any[] = []
  let pages: { data: Readable; headers: Record<string, string> }[] = []
  const page = (text: string, headers: Record<string, string> = {}) => ({
    data: Readable.from([Buffer.from(text)]),
    headers,
  })
  client.clients.set(bot.appId, {
    request: async (req: unknown) => {
      calls.push(req)
      return pages.shift()
    },
  } as any)
  async function download(kind: Resource['kind']) {
    const out: Uint8Array[] = []
    for await (const c of client.resource(
      dest,
      { messageId: 'om_321', key: 'abc-123', kind },
      new AbortController().signal
    ))
      out.push(c)
    return Buffer.concat(out).toString()
  }
  pages = [
    page('abc', { 'content-range': 'bytes 0-2/5' }),
    page('de', { 'content-range': 'bytes 3-4/5' }),
  ]
  assert.equal(await download('video'), 'abcde')
  assert.equal(calls[0].url, '/open-apis/im/v1/messages/om_321/resources/abc-123')
  assert.equal(calls[0].params.type, 'file')
  assert.equal(calls[1].headers.Range, 'bytes=3-4')
  pages = [page('img')]
  assert.equal(await download('image'), 'img')
  assert.equal(calls[2].headers.Range, undefined)
  assert.equal(calls[2].params.type, 'image')
  pages = [page('abc', { 'content-range': 'bytes 1-3/5' })]
  await assert.rejects(download('file'), /分片/)
  pages = [page('abc', { 'content-length': '6' })]
  await assert.rejects(download('file'), /不完整/)
  pages = [page('abc', { 'content-length': '300000000' })]
  await assert.rejects(download('file'), /256 MiB/)
})

test('additional pictures can be requested individually, and a paused download cannot return data', async (t) => {
  const { transport, bridge, turns, link, read, downloads } = fixture(t)
  await bridge.receive(
    bot.appId,
    event(40, {
      content: [Array.from({ length: 9 }, (_, n) => ({ tag: 'img', image_key: 'img_' + n })), [file]],
    })
  )
  const items = turns[0].attachments!
  assert.equal(downloads.length, 8)
  assert.equal(items[8].status, 'reference')
  assert.ok((await read(items[8].attachmentId)).preview)
  assert.equal(downloads.length, 9)
  const started = Promise.withResolvers<void>()
  const cancelled = Promise.withResolvers<void>()
  transport.resource = async function* (_d, _r, signal) {
    started.resolve()
    signal.addEventListener('abort', () => cancelled.resolve(), { once: true })
    await cancelled.promise
    yield Buffer.from('never exposed')
  }
  const pending = read(items[9].attachmentId)
  await started.promise
  bridge.change(link.id, false)
  await cancelled.promise
  await assert.rejects(pending, /失效/)
})

test('references expire after 24 hours, later history obtains a fresh reference', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: base + 100 })
  const { rows, read, bridge, token, downloads } = fixture(t)
  rows.push(row(7, 'file', file))
  const get = async () =>
    ((await bridge.invoke(token, 'relay_history', {})) as { attachments: Attachment[] }).attachments[0]
      .attachmentId
  const id = await get()
  t.mock.timers.tick(24 * 3600 * 1000 + 1)
  await assert.rejects(read(id), /过期/)
  assert.notEqual(await get(), id)
  assert.equal(downloads.length, 0)
})

test('desktop inherited topic media stays in the source topic and is revoked when the group is paused', async (t) => {
  const { bridge, key, link, rows, downloads } = fixture(
    t,
    async (_c, _k, _invoke, _signal, _ready, external) => {
      external('queue')
      return ''
    }
  )
  rows.push(
    { ...row(5, 'file', file), thread_id: 'omt_media' },
    { ...row(6, 'image', picture), thread_id: 'omt_other' },
    row(7, 'image', picture)
  )
  const ev = event(10)
  Object.assign(ev.message, { thread_id: 'omt_media', root_id: 'om_root' })
  await bridge.receive(bot.appId, ev)
  const context = (args: object) =>
    bridge.invoke(key, 'relay_context', args, link.session.id) as Promise<{ attachments: Attachment[] }>
  const { attachments } = await context({ messageId: 'om_10' })
  assert.deepEqual(
    attachments.map((a) => a.messageId),
    ['om_10', 'om_10', 'om_10', 'om_5']
  )
  assert.deepEqual(
    downloads.map((r) => r.messageId),
    ['om_10']
  )
  const attachmentId = attachments.at(-1)!.attachmentId
  await assert.rejects(context({ attachmentId }), /messageId/)
  const fileContext = await context({ messageId: 'om_10', attachmentId })
  assert.equal(fileContext.attachments[0].status, 'ready')
  bridge.change(link.id, false)
  bridge.change(link.id, true)
  await assert.rejects(context({ attachmentId }), /附件引用过期/)
  await assert.rejects(context({ messageId: 'om_10' }), /messageId/)
})
