import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as lark from '@larksuiteoapi/node-sdk'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { Feishu, logger } from '../src/feishu/transport.ts'
import { resources } from '../src/feishu/resources.ts'
import { toolInput } from '../src/model.ts'
import { demoBots, demoSessions, envelope, testApp } from './fixtures.ts'
import type { Run } from '../src/core/bridge.ts'

const bot = demoBots[0]
const image = { kind: 'image', path: 'loss.png' }
const video = { kind: 'video', path: 'sim.MP4' }
const file = { kind: 'file', path: '结果 1.csv' }
const report = '## 仿真结果\n\n| 场景 | 成功率 |\n| --- | --- |\n| 抓取 | **95%** |'

// Exercise the real SDK multipart encoding and message URLs against a local
// HTTP server. No bot credentials, Feishu traffic or desktop threads required.
async function fixture(t: TestContext, run?: Run) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-out-'))
  const workspace = join(dir, 'work')
  mkdirSync(workspace)
  for (const item of [image, video, file]) writeFileSync(join(workspace, item.path), 'data:' + item.path)
  const sent: { url: string; data: any; body: any }[] = []
  const uploads: { url: string; name: string; kind: string; bytes: string }[] = []
  const simulate = { bad: 0, deny: 0, pause: async () => {} }
  const server = createServer(async (req, res) => {
    try {
      const chunks = []
      for await (const c of req) chunks.push(c)
      const bytes = Buffer.concat(chunks)
      const url = req.url!
      res.setHeader('content-type', 'application/json')
      if (url.endsWith('/images') || url.endsWith('/files')) {
        const form = await new Response(bytes, {
          headers: { 'content-type': req.headers['content-type']! },
        }).formData()
        const photo = url.endsWith('/images')
        const kind = String(form.get(photo ? 'image_type' : 'file_type'))
        const part = form.get(photo ? 'image' : 'file')
        assert.ok(part instanceof File)
        if (!photo) assert.equal(part.name, form.get('file_name'))
        const i = uploads.push({ url, kind, name: part.name, bytes: await part.text() })
        await simulate.pause()
        if (i === simulate.deny)
          return void res.writeHead(403).end(JSON.stringify({ code: 99991672, msg: 'secret-detail' }))
        const data =
          i === simulate.bad ? {} : photo ? { image_key: 'img_' + i } : { file_key: 'file_' + i }
        return void res.end(JSON.stringify({ code: 0, data }))
      }
      const data = JSON.parse(bytes.toString())
      const i = sent.push({ url, data, body: JSON.parse(data.content) })
      res.end(
        JSON.stringify({
          code: 0,
          data: { message_id: 'om_out' + i, thread_id: data.reply_in_thread ? 'omt_payment' : undefined },
        })
      )
    } catch (e) {
      res.writeHead(400).end()
      throw e
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const remote = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  const transport = new Feishu([])
  transport.clients.set(
    bot.appId,
    new lark.Client({
      appId: bot.appId,
      appSecret: 'fixture',
      disableTokenCache: true,
      domain: remote,
      logger,
    })
  )
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const port = (probe.address() as AddressInfo).port
  await new Promise<void>((done) => probe.close(() => done()))
  const app = testApp({ port, dir: join(dir, 'data'), workspace, run })
  const { bridge } = app
  bridge.transport.post = transport.post.bind(transport)
  bridge.transport.upload = transport.upload.bind(transport)
  app.server.listen(port, '127.0.0.1')
  await once(app.server, 'listening')
  const group = bridge.store.forSession(demoSessions[0].id)!
  const topic = bridge.store.forSession(demoSessions[2].id)!
  const key = bridge.store.issue(group.id)
  const topicKey = bridge.store.issue(topic.id)
  const send = (args: unknown) => bridge.invoke(key, 'relay_send', args)
  t.after(async () => {
    server.close()
    server.closeAllConnections()
    const closed = once(app.server, 'close')
    app.close()
    await closed
    bridge.store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return {
    bridge,
    group,
    key,
    topicKey,
    dir,
    workspace,
    uploads,
    sent,
    simulate,
    send,
    port,
    desktopKeyFile: app.desktopKeyFile,
  }
}

test('MCP lists the new inputs and sends native images, MP4 with cover and files in the bound group', async (t) => {
  const { uploads, sent, key, port, workspace } = await fixture(t)
  const client = new Client({ name: 'test', version: '1' })
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ['src/mcp.ts'],
      env: { RELAY_TOKEN: key, RELAY_PORT: String(port), RELAY_DESKTOP_KEY_FILE: '' },
    })
  )
  try {
    const { tools } = await client.listTools()
    for (const name of ['relay_send', 'relay_reply', 'relay_topic']) {
      const schema = tools.find((t) => t.name === name)!.inputSchema
      assert.ok(schema.properties?.markdown && schema.properties?.attachments)
      assert.ok(!schema.required?.includes('text'))
    }
    for (const name of ['relay_reply', 'relay_send', 'relay_ask']) {
      const schema = tools.find((t) => t.name === name)!.inputSchema
      assert.deepEqual((schema.properties?.target as any).enum, ['source', 'group', 'topic'])
      assert.ok(schema.properties?.threadId)
      assert.ok(!schema.required?.includes('messageId'))
    }
    for (const attachment of [
      image,
      { ...video, coverPath: image.path },
      { ...file, path: join(workspace, file.path) },
    ]) {
      const result = await client.callTool({
        name: 'relay_send',
        arguments: { attachments: [attachment] },
      })
      assert.equal(result.isError, false, JSON.stringify(result.content))
    }
  } finally {
    await client.close()
  }
  assert.deepEqual(
    uploads.map((u) => u.kind),
    ['message', 'mp4', 'message', 'stream']
  )
  for (const [i, entry] of [image, video, image, file].entries()) {
    assert.equal(uploads[i].name, entry.path)
    assert.equal(uploads[i].bytes, 'data:' + entry.path)
    assert.equal(uploads[i].url, '/open-apis/im/v1/' + (entry.kind === 'image' ? 'images' : 'files'))
  }
  assert.deepEqual(
    sent.map((s) => [s.data.msg_type, s.body]),
    [
      ['image', { image_key: 'img_1' }],
      ['media', { file_key: 'file_2', image_key: 'img_3' }],
      ['file', { file_key: 'file_4' }],
    ]
  )
  for (const s of sent) {
    assert.equal(s.url, '/open-apis/im/v1/messages?receive_id_type=chat_id')
    assert.equal(s.data.receive_id, 'oc_team')
    assert.ok(s.data.uuid)
    assert.ok(!s.data.content.includes(workspace))
  }
})

test('a report, a typed mention and mixed attachments form one in-thread reply without a second fallback', async (t) => {
  const { bridge, sent, topicKey } = await fixture(t, async (c, _token, invoke) => {
    await invoke('relay_reply', {
      messageId: c.message.messageId,
      mention: 'sender',
      markdown: report,
      attachments: [image, video, file],
    })
    return 'do not send twice'
  })
  await bridge.receive(
    bot.appId,
    envelope(bot, 'ou_user', '交付结果', 'om_payment', 'om_child', 'oc_team', 'omt_payment')
  )
  assert.equal(bridge.errors.size, 0, [...bridge.errors.values()].join('\n'))
  assert.equal(sent.length, 1)
  const s = sent[0]
  assert.equal(s.url, '/open-apis/im/v1/messages/om_child/reply')
  assert.equal(s.data.msg_type, 'post')
  assert.equal(s.data.reply_in_thread, true)
  assert.deepEqual(s.body, {
    zh_cn: {
      content: [
        [{ tag: 'at', user_id: 'ou_user' }],
        [{ tag: 'md', text: report }],
        [{ tag: 'img', image_key: 'img_1' }],
        [{ tag: 'media', file_key: 'file_2' }],
      ],
    },
    files: [{ key: 'file_3' }],
  })
  const refs = resources('om_result', 'post', s.data.content)
  assert.deepEqual(refs.map((r) => r.key).sort(), ['file_2', 'file_3', 'img_1'])
  await bridge.invoke(topicKey, 'relay_send', { attachments: [video] })
  assert.equal(sent[1].url, '/open-apis/im/v1/messages/om_payment/reply')
  assert.equal(sent[1].data.reply_in_thread, true)
  assert.deepEqual(sent[1].body, { file_key: 'file_4' })
})

test('desktop queue acknowledges only successful rich replies and leaves explicit @ opt-in', async (t) => {
  const { bridge, group, desktopKeyFile, sent, simulate } = await fixture(
    t,
    async (_c, _k, _i, _s, _r, external) => {
      external('queue')
      return ''
    }
  )
  await bridge.receive(bot.appId, envelope(bot, 'ou_owner', '出报告', undefined, 'om_request'))
  assert.equal(bridge.awaitingReply(group.id), true)
  const key = readFileSync(desktopKeyFile, 'utf8').trim()
  const args = {
    messageId: 'om_request',
    attachments: [file],
    markdown: '结果 <at user_id="all">全员</at>',
  }
  const reply = (id = group.session.id) => bridge.invoke(key, 'relay_reply', args, id)
  await assert.rejects(reply(demoSessions[1].id))
  simulate.deny = 1
  await assert.rejects(
    reply(),
    (e) => e instanceof Error && /im:resource:upload/.test(e.message) && !/secret-detail/.test(e.message)
  )
  assert.equal(bridge.awaitingReply(group.id), true)
  assert.equal(sent.length, 0)
  await reply()
  assert.equal(bridge.awaitingReply(group.id), false)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].url, '/open-apis/im/v1/messages/om_request/reply')
  assert.equal(sent[0].data.reply_in_thread, false)
  assert.ok(!sent[0].data.content.includes('<at'))
  assert.deepEqual(sent[0].body.files, [{ key: 'file_2' }])
})

test('typed file references can only be reused from the same binding and are uploaded with the original name', async (t) => {
  const { bridge, uploads, topicKey, send, sent } = await fixture(t, async () => 'ok')
  let downloads = 0
  bridge.transport.resource = async function* () {
    downloads++
    yield Buffer.from('original')
  }
  const event = envelope(bot, 'ou_owner', '转发', undefined, 'om_origin')
  Object.assign(event.message, {
    message_type: 'post',
    content: JSON.stringify({
      zh_cn: { content: [] },
      files: [
        { key: 'file_ref', name: '../实验.csv' },
        { key: 'file_skip', is_folder: true },
      ],
    }),
  })
  let attachmentId = ''
  bridge.run = async (c) => {
    assert.equal(c.attachments?.length, 1)
    attachmentId = c.attachments![0].attachmentId
    return 'ok'
  }
  await bridge.receive(bot.appId, event)
  assert.ok(attachmentId)
  const args = { attachments: [{ kind: 'file', attachmentId }] }
  await assert.rejects(bridge.invoke(topicKey, 'relay_send', args), /不属于/)
  assert.equal(downloads, 0)
  await send(args)
  assert.equal(downloads, 1)
  assert.equal(uploads[0].name, '实验.csv')
  assert.equal(uploads[0].bytes, 'original')
  assert.deepEqual(sent.at(-1)?.body, { file_key: 'file_1' })
})

test('invalid fields, escaped paths, invalid covers, empty and oversized files fail before upload', async (t) => {
  const { dir, workspace, send, uploads, sent } = await fixture(t)
  const invalid = [
    {},
    { text: ' ', markdown: 'hi' },
    { text: 'hi', markdown: 'hi' },
    { attachments: [] },
    { attachments: [{ kind: 'image' }] },
    { attachments: [{ ...file, coverPath: 'loss.png' }] },
    { attachments: [{ ...file, attachmentId: 'b3e16356-41e1-415c-943b-492fc7c743a2' }] },
    { attachments: [{ kind: 'file', file_key: 'file_raw' }] },
    { attachments: Array(9).fill(image) },
    { markdown: 'hi', chatId: 'oc_other' },
  ]
  for (const args of invalid) {
    assert.equal(toolInput.relay_send.safeParse(args).success, false)
    await assert.rejects(send(args))
  }
  const outside = join(dir, 'private')
  writeFileSync(outside, 'private')
  symlinkSync(outside, join(workspace, 'symlink'))
  writeFileSync(join(workspace, 'empty'), '')
  writeFileSync(join(workspace, '.env'), 'secret')
  writeFileSync(join(workspace, 'big.png'), 'a')
  truncateSync(join(workspace, 'big.png'), 10 * 1024 * 1024 + 1)
  writeFileSync(join(workspace, 'big.mp4'), 'b')
  truncateSync(join(workspace, 'big.mp4'), 30 * 1024 * 1024 + 1)
  for (const path of [
    '.env',
    'empty',
    '..',
    '../private',
    outside,
    'symlink',
    'https://bad.invalid/dir',
    'missing',
  ]) {
    await assert.rejects(send({ attachments: [image, { kind: 'file', path }] }))
  }
  for (const attachment of [
    { kind: 'video', path: file.path },
    { ...video, coverPath: file.path },
    { ...image, path: 'big.png' },
    { ...video, path: 'big.mp4' },
  ])
    await assert.rejects(send({ attachments: [attachment] }))
  await assert.rejects(send({ markdown: '多'.repeat(10240) }), /30 KB/)
  assert.equal(uploads.length, 0)
  assert.equal(sent.length, 0)
})

test('pausing or a missing upload key prevents publishing the entire batch, including new topic roots', async (t) => {
  const { bridge, group, send, simulate, uploads, sent, key } = await fixture(t)
  simulate.bad = 2
  await assert.rejects(
    bridge.invoke(key, 'relay_topic', { title: '检查', markdown: report, attachments: [file, video] }),
    /上传/
  )
  assert.equal(uploads.length, 2)
  assert.equal(sent.length, 0)
  simulate.pause = async () => {
    bridge.change(group.id, false)
  }
  await assert.rejects(send({ text: '报告', attachments: [image, video] }), /失效/)
  assert.equal(uploads.length, 3)
  assert.equal(sent.length, 0)
})

test('plain text is unchanged and rich posts work without media upload permissions', async (t) => {
  const { send, sent, uploads } = await fixture(t)
  await send({ text: '**literal**' })
  await send({ markdown: report })
  assert.equal(uploads.length, 0)
  assert.equal(sent[0].data.msg_type, 'text')
  assert.deepEqual(sent[0].body, { text: '**literal**' })
  assert.equal(sent[1].data.msg_type, 'post')
  assert.deepEqual(sent[1].body.zh_cn.content, [[{ tag: 'md', text: report }]])
})

test('a disconnected MCP caller cannot finish sending a batch in the background', async (t) => {
  const { bridge, key, simulate, uploads, sent } = await fixture(t)
  const client = new AbortController()
  simulate.pause = async () => client.abort()
  await assert.rejects(
    bridge.invoke(key, 'relay_send', { attachments: [image, file] }, undefined, client.signal),
    /取消/
  )
  assert.equal(uploads.length, 1)
  assert.equal(sent.length, 0)
})

test('a topic file can be reported to the group and progress sent back to the topic via the real SDK', async (t) => {
  const { bridge, sent, uploads, group } = await fixture(t, async (c, _token, invoke) => {
    const attachmentId = c.attachments![0].attachmentId
    await invoke('relay_reply', {
      target: 'group',
      markdown: report,
      mention: 'sender',
      attachments: [{ kind: 'file', attachmentId }],
    })
    await invoke('relay_send', { target: 'source', text: '已同步到群里' })
    return 'ok'
  })
  bridge.transport.resource = async function* (d) {
    assert.equal(d.link.threadId, 'omt_payment')
    yield Buffer.from('source data')
  }
  const event = envelope(
    bot,
    'ou_researcher',
    '同步',
    'om_payment',
    'om_child',
    group.chatId,
    'omt_payment'
  )
  Object.assign(event.message, {
    message_type: 'post',
    content: JSON.stringify({
      zh_cn: { content: [] },
      files: [{ key: 'file_incoming', name: '训练.csv' }],
    }),
  })
  assert.equal(await bridge.receive(bot.appId, event), 'ok')
  assert.equal(uploads.length, 1)
  assert.equal(uploads[0].bytes, 'source data')
  assert.equal(sent.length, 2)
  assert.match(sent[0].url, /messages\?receive_id_type=chat_id/)
  assert.equal(sent[0].data.receive_id, group.chatId)
  assert.equal(sent[0].data.reply_in_thread, undefined)
  assert.match(JSON.stringify(sent[0].body), /ou_researcher/)
  assert.match(sent[1].url, /om_payment\/reply/)
  assert.equal(sent[1].data.reply_in_thread, true)
})
