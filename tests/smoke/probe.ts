/** Run real Codex against a canned, offline Responses stream. Never use the user's home, model or account. */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { once } from 'node:events'
import { existsSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import WebSocket from 'ws'
import sharp from 'sharp'
import { Rpc, options, checkTools, turn, runner, mcpPath } from '../../src/codex/runtime.ts'
import { SessionModels } from '../../src/codex/models.ts'
import { clientToml, desktopToml } from '../../src/codex/config.ts'
import { testApp as createApp } from '../fixtures.ts'
import { demoBots, envelope, type WireMessage, Demo } from '../fixtures.ts'

// This is an isolated protocol test. Never attach to a real desktop session.
const desktop = process.argv.includes('--desktop')
const binary = desktop
  ? (process.env.RELAY_DESKTOP_CODEX_BIN ??
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex')
  : 'codex'
if (desktop) {
  assert.notEqual(process.platform, 'win32', '当前桌面协议验证使用 Unix 套接字')
  assert.ok(existsSync(binary), '请将 RELAY_DESKTOP_CODEX_BIN 设为桌面端自带的 codex 可执行文件路径')
  console.log('Desktop runtime:', execFileSync(binary, ['--version'], { encoding: 'utf8' }).trim())
}
async function listen(s: Server) {
  s.listen(0, '127.0.0.1')
  await once(s, 'listening')
  return (s.address() as AddressInfo).port
}
const inputs: string[] = []
function withImage(event: ReturnType<typeof envelope>) {
  const m = event.message
  m.message_type = 'post'
  m.content = JSON.stringify({
    content: [
      [{ tag: 'text', text: JSON.parse(m.content).text }],
      [{ tag: 'img', image_key: 'img_current' }],
    ],
  })
  return event
}
const interpreted: string[] = []
function toolResult(index: number) {
  const call = JSON.parse(inputs[index]).findLast((item: any) => item.type === 'function_call_output')
  assert.ok(call, 'no tool result at input ' + index)
  return JSON.stringify(call.output)
}
let testingReviewer = false
const busy = Promise.withResolvers<void>()
const inserted = Promise.withResolvers<void>()
const editing = Promise.withResolvers<void>()
const joined = Promise.withResolvers<void>()
const progress = Promise.withResolvers<void>()
const finish = Promise.withResolvers<void>()
const occupied = Promise.withResolvers<void>()
const release = Promise.withResolvers<void>()
const scenario: Record<number, [string, object]> = {
  4: ['relay_reply', { text: 'MCP 已在群里回复', mention: 'sender' }],
  6: ['relay_reply', { text: 'MCP 已在话题里回复', mention: 'sender' }],
  8: ['relay_send', { text: '我先核对支付回调。' }],
  10: ['relay_send', { text: '已定位重试配置，正在核对测试。' }],
  11: ['relay_reply', { messageId: 'om_first', text: '原问题的结果', mention: 'sender' }],
  12: ['relay_reply', { messageId: 'om_steer', text: '补充问题的结果', mention: 'sender' }],
  15: [
    'relay_reply',
    { messageId: 'om_interactive', text: '已结合本机正在进行的检查', mention: 'sender' },
  ],
  17: ['relay_send', { text: '开始检查订单状态' }],
  18: ['relay_reply', { text: '订单状态核对完成', messageId: 'om_from_chat', mention: 'sender' }],
  20: ['relay_context', {}],
  22: ['relay_context', {}],
  25: ['relay_context', { messageId: 'om_queued' }],
  26: ['relay_send', { messageId: 'om_queued', text: '开始核对排队消息' }],
  27: [
    'relay_ask',
    { messageId: 'om_queued', question: '先核对哪个订单？', options: ['甲订单', '乙订单'] },
  ],
  28: ['relay_reply', { messageId: 'om_queued', text: '桌面端已处理', mention: 'sender' }],
  31: ['relay_reply', { messageId: 'om_idle', text: '群聊已处理', mention: 'sender' }],
  33: ['relay_reply', { messageId: 'om_release', text: '独立恢复成功', mention: 'sender' }],
}
const sse = createServer(async (req, res) => {
  if (req.url === '/access-test') {
    res.end('local-network-ok')
    return
  }
  if (!req.url?.endsWith('/responses')) {
    res.writeHead(404)
    res.end()
    return
  }
  const parts: Buffer[] = []
  for await (const chunk of req) parts.push(chunk)
  const fixture = JSON.parse(Buffer.concat(parts).toString())
  const interpreting = !!fixture.text?.format?.schema?.properties?.intent
  let verdict: string | undefined
  if (interpreting) {
    // A fresh Codex thread receives just the pending action and a real
    // event's reply. No original conversation, Relay MCP or command tools.
    const data = JSON.parse(fixture.input.at(-1).content.at(-1).text)
    assert.deepEqual(Object.keys(data).sort(), ['operation', 'reply'])
    assert.ok(
      !fixture.tools?.some((tool: any) =>
        [
          'exec_command',
          'shell',
          'apply_patch',
          'mcp__relay',
          'view_image',
          'request_permissions',
        ].includes(tool.name)
      )
    )
    assert.doesNotMatch(JSON.stringify(fixture.input), /om_native|选择本次检查范围|om_queued|RELAY_TOKEN/)
    interpreted.push(data.reply)
    if (data.reply === '先别执行了') {
      assert.match(data.operation, /echo relay-test/)
      verdict = JSON.stringify({ intent: 'decline', evidence: data.reply })
    } else if (data.reply === '可以，继续吧') {
      assert.match(data.operation, /test\.txt/)
      verdict = JSON.stringify({ intent: 'approve', evidence: data.reply })
    } else verdict = JSON.stringify({ intent: 'clarify', evidence: '' })
  } else inputs.push(JSON.stringify(fixture.input))
  const requests = interpreting ? 1000 + interpreted.length : inputs.length
  const reviewRequest = testingReviewer && fixture.text?.format?.schema?.properties?.outcome
  if (requests === 3) {
    const prompt = fixture.input.findLast((entry: { role?: string }) => entry.role === 'user')
    const cursor = JSON.parse(prompt.content.find((v: any) => v.text?.startsWith('{"source"')).text)
      .history.nextCursor
    assert.ok(cursor)
    scenario[3] = ['relay_history', { cursor, limit: 50 }]
  }
  if (requests === 9) {
    // The model cannot finish this request until another @ was accepted in the same turn.
    busy.resolve()
    await inserted.promise
    if (res.destroyed) return
  }
  if (requests === 14) {
    editing.resolve()
    await joined.promise
    if (res.destroyed) return
  }
  if (requests === 18) {
    progress.resolve()
    await finish.promise
    if (res.destroyed) return
  }
  if (desktop && requests === 24) {
    occupied.resolve()
    await release.promise
    if (res.destroyed) return
  }
  const call = scenario[requests]
  const item = call
    ? {
        id: 'fc_mcp_reply' + requests,
        type: 'function_call',
        call_id: 'call_relay_' + requests,
        status: 'completed',
        name: call[0],
        namespace: call[0].startsWith('relay_') ? 'mcp__relay' : undefined,
        arguments: JSON.stringify(call[1]),
      }
    : {
        id: 'msg_' + requests,
        type: 'message',
        role: 'assistant',
        status: 'completed',
        phase: 'final_answer',
        content: [
          {
            type: 'output_text',
            text: interpreting
              ? verdict
              : reviewRequest
                ? JSON.stringify({
                    risk_level: 'high',
                    user_authorization: 'low',
                    outcome: 'deny',
                    rationale: 'fixture auto-review denial',
                  })
                : 'offline response ' + requests,
            annotations: [],
          },
        ],
      }
  const response = {
    id: 'resp_' + requests,
    object: 'response',
    model: 'gpt-5',
    created_at: Math.floor(Date.now() / 1000),
  }
  res.setHeader('Content-Type', 'text/event-stream')
  const send = (type: string, fields: object) =>
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n')
  send('response.created', { response: { ...response, status: 'in_progress', output: [] } })
  const output: object[] = []
  if (requests === 17 || requests === 18) {
    const part = {
      type: 'output_text',
      text: requests === 17 ? '正在核对模拟订单' : '核对完成，准备回复',
      annotations: [],
    }
    const progressItem = {
      id: 'msg_progress' + requests,
      type: 'message',
      role: 'assistant',
      phase: 'commentary',
    }
    send('response.output_item.added', {
      output_index: 0,
      item: { ...progressItem, status: 'in_progress', content: [] },
    })
    send('response.content_part.added', {
      output_index: 0,
      item_id: progressItem.id,
      content_index: 0,
      part: { ...part, text: '' },
    })
    send('response.output_text.delta', {
      output_index: 0,
      item_id: progressItem.id,
      content_index: 0,
      delta: part.text,
    })
    output.push({ ...progressItem, status: 'completed', content: [part] })
    send('response.output_item.done', { output_index: 0, item: output[0] })
  }
  if (item.type === 'function_call')
    send('response.output_item.added', {
      output_index: output.length,
      item: { ...item, arguments: '', status: 'in_progress' },
    })
  send('response.output_item.done', { output_index: output.length, item })
  send('response.completed', {
    response: {
      ...response,
      status: 'completed',
      output: [...output, item],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    },
  })
  res.end()
})
const home = mkdtempSync(join(tmpdir(), 'relay-codex-'))
const base = await listen(sse)
writeFileSync(
  join(home, 'config.toml'),
  `
model = "gpt-5"
model_reasoning_effort = "high"
model_provider = "fixture"
[model_providers.fixture]
name = "Local test stream"
base_url = "http://127.0.0.1:${base}/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
[mcp_servers.other]
command = "node"
args = ["-e","process.exit(1)"]
`
)
const tmp = createServer()
const port = await listen(tmp)
await new Promise<void>((r) => tmp.close(() => r()))
const app = createApp({ dir: home, port })
app.server.listen(port, '127.0.0.1')
const env = { PATH: process.env.PATH, HOME: home, CODEX_HOME: home, RELAY_CODEX_BIN: binary }
async function checkModel(readerEnv: NodeJS.ProcessEnv, id: string, reasoningEffort: string) {
  const models = new SessionModels(() => new Rpc(readerEnv))
  try {
    assert.deepEqual((await models.read([id])).get(id), { model: 'gpt-5', reasoningEffort })
    console.log('Separate thread/read reported model and effort without taking over the session')
  } finally {
    models.close()
  }
}
let rpc = new Rpc(env)
try {
  const link = app.bridge.store.links()[0]
  const token = app.bridge.store.issue(link.id)
  const conversation = {
    destination: app.bridge.route(structuredClone(link)),
    message: {
      messageId: 'om_probe',
      rootId: 'om_probe',
      type: 'text',
      content: JSON.stringify({ text: '@_user_1 hello' }),
      mentions: [],
      sender: { type: 'user', openId: 'ou_new' },
    },
  }
  const delivered: WireMessage[] = []
  ;(app.bridge.transport as Demo).forward = (message) => delivered.push(message)
  await rpc.init()
  const list = await rpc.call('thread/list', { limit: 1, currentAccountOnly: true })
  assert.equal(list.data.length, 0)
  console.log('Isolated thread/list OK')
  const result = await rpc.call('thread/start', { cwd: home, ...(await options(rpc, home, port, token)) })
  assert.equal(result.sandbox.type, 'workspaceWrite')
  assert.equal(result.sandbox.networkAccess, false)
  assert.equal(result.approvalPolicy, 'on-request')
  assert.equal(result.approvalsReviewer, 'auto_review')
  conversation.destination.link.session.id = result.thread.id
  await checkTools(rpc, result.thread.id)
  console.log('Workspace-write + on-request + auto_review and MCP discovery OK')
  const initial = await turn(rpc, conversation, new AbortController().signal, 25000)
  assert.equal(initial, 'offline response 1')
  console.log('Local SSE turn/start + turn/completed OK')
  await wait(300)
  await checkModel(env, result.thread.id, 'high')
  rpc.close()
  await once(rpc.child!, 'exit')
  rpc = new Rpc(env)
  await rpc.init()
  const threadId = conversation.destination.link.session.id
  const history = await rpc.call('thread/list', {
    currentAccountOnly: true,
    modelProviders: [],
    sourceKinds: ['cli', 'vscode', 'appServer', 'exec'],
  })
  assert.ok(history.data.some((s: any) => s.id === threadId))
  const resumed = await rpc.call('thread/resume', {
    threadId,
    excludeTurns: true,
    ...(await options(rpc, home, port, token)),
  })
  assert.equal(resumed.thread.id, threadId)
  await checkTools(rpc, threadId)
  const res = await rpc.call('mcpServer/tool/call', {
    threadId,
    server: 'relay',
    tool: 'relay_context',
    arguments: {},
  })
  assert.equal(JSON.parse(res.content[0].text).bot, demoBots[0].name)
  console.log('Fresh app-server thread/resume + authenticated MCP call OK')
  const demo = app.bridge.transport as Demo
  const historyPage = demo.listHistory.bind(demo)
  const fetched: string[] = []
  demo.listHistory = async () => ({
    items: ['file', 'media'].map((type, i) => ({
      chat_id: link.chatId,
      message_id: 'om_attachment_' + i,
      msg_type: type,
      create_time: String(Date.now() - 100 - i),
      body: {
        content: JSON.stringify({ file_key: 'file_' + i, file_name: i ? 'clip.mp4' : 'data.csv' }),
      },
    })),
  })
  app.bridge.transport.resource = async function* (_dest, ref) {
    fetched.push(ref.key)
    yield Buffer.from('mock-' + ref.key)
  }
  const page = await rpc.call('mcpServer/tool/call', {
    threadId,
    server: 'relay',
    tool: 'relay_history',
    arguments: {},
  })
  const references = JSON.parse(page.content[0].text).attachments
  assert.equal(references.length, 2)
  assert.deepEqual(fetched, [])
  for (const { attachmentId } of references) {
    const result = await rpc.call('mcpServer/tool/call', {
      threadId,
      server: 'relay',
      tool: 'relay_context',
      arguments: { attachmentId },
    })
    const [original] = JSON.parse(result.content[0].text).attachments
    assert.equal(readFileSync(original.path, 'utf8'), 'mock-' + fetched.at(-1))
  }
  assert.deepEqual(fetched, ['file_0', 'file_1'])
  demo.listHistory = historyPage
  console.log('Lazy video and file downloads via real MCP references OK')
  const answer = await turn(rpc, conversation, new AbortController().signal, 25000)
  assert.equal(answer, 'offline response 2')
  console.log('Second turn in the same session OK')
  const root = await rpc.call('mcpServer/tool/call', {
    threadId,
    server: 'relay',
    tool: 'relay_topic',
    arguments: { title: 'test', text: 'body' },
  })
  const rootId = JSON.parse(root.content[0].text).rootId
  assert.match(rootId, /^om_/)
  const reply = await rpc.call('mcpServer/tool/call', {
    threadId,
    server: 'relay',
    tool: 'relay_reply',
    arguments: { mention: 'sender', text: 'no incoming mention to target' },
  })
  assert.equal(reply.isError, true)
  const inGroup = await rpc.call('mcpServer/tool/call', {
    threadId,
    server: 'relay',
    tool: 'relay_send',
    arguments: { text: 'group reply', mention: 'ou_someone' },
  })
  assert.ok(JSON.parse(inGroup.content[0].text).ok)
  assert.equal(JSON.parse(inGroup.content[0].text).threadId, undefined)
  console.log('Codex → stdio MCP → simulated group reply, topic creation and isolation OK')
  rpc.close()
  await once(rpc.child!, 'exit')
  app.bridge.change(link.id)
  const groupLink = app.bridge.bind(link.appId, link.chatId, { ...link.session, id: threadId })
  app.bridge.run = runner(port, env)
  assert.equal(delivered.at(-1)?.to, 'ou_someone')
  const before = delivered.length
  const incoming = envelope(demoBots[0], 'ou_new_visitor', '确认一下分页方式？')
  const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#6699ff' } })
    .png()
    .toBuffer()
  app.bridge.transport.resource = async function* () {
    yield png
  }
  demo.listHistory = async (d, q) => {
    const page = await historyPage(d, q)
    for (const row of page.items)
      if (row.body?.content.includes('图片样例')) {
        row.msg_type = 'image'
        row.body.content = JSON.stringify({ image_key: 'img_history' })
      }
    return page
  }
  const previous = [
    '最早讨论的字段叫 page_size',
    '图片样例 · MCP',
    ...Array.from({ length: 20 }, (_, i) => '普通消息 ' + i),
    '图片样例 · 自动前文',
  ]
  demo.setHistory(app.bridge.route(groupLink), previous, Number(incoming.message.create_time))
  const groupReply = await app.bridge.receive(link.appId, withImage(incoming))
  assert.equal(app.bridge.errors.size, 0, Array.from(app.bridge.errors.values()).join(','))
  assert.equal(groupReply, 'offline response 5')
  assert.match(inputs[2], /普通消息 19/)
  assert.doesNotMatch(inputs[2], /最早讨论的字段/)
  assert.match(inputs[3], /最早讨论的字段叫 page_size/)
  assert.equal(inputs[2].match(/"type":"input_image"/g)?.length, 2, 'expected @ and history images')
  assert.match(toolResult(3), /input_image/, 'expected relay_history to supply image content')
  assert.equal(inputs[3].match(/普通消息 19/g)?.length, 1)
  console.log('Auto history (last 20) + model-requested relay_history (older messages) via stdio MCP OK')
  assert.ok(inputs.at(-1)?.includes('确认一下分页方式？'))
  assert.ok(inputs.at(-1)?.includes('飞书 · MCP relay'))
  assert.ok(inputs.at(-1)?.includes('relay_reply'))
  assert.ok(inputs.at(-1)?.includes(incoming.message.message_id))
  assert.equal(delivered.at(-1)?.rootId, incoming.message.message_id)
  assert.equal(delivered.at(-1)?.threadId, undefined)
  assert.equal(delivered.at(-1)?.text, 'MCP 已在群里回复')
  assert.equal(delivered.at(-1)?.to, 'ou_new_visitor')
  assert.equal(delivered.length, before + 1)
  app.bridge.change(app.bridge.store.resolve(link.appId, link.chatId)!.id)
  const feishuThread = JSON.parse(root.content[0].text).threadId
  const topic = app.bridge.bind(
    link.appId,
    link.chatId,
    { ...link.session, id: threadId },
    { threadId: feishuThread }
  )
  const next = await app.bridge.receive(
    link.appId,
    envelope(demoBots[0], 'ou_new_bot', '继续聊', rootId, undefined, link.chatId, feishuThread, 'bot')
  )
  assert.equal(next, 'offline response 7')
  assert.equal(delivered.at(-1)?.threadId, feishuThread)
  assert.equal(delivered.at(-1)?.rootId, rootId)
  assert.equal(delivered.at(-1)?.text, 'MCP 已在话题里回复')
  assert.equal(delivered.at(-1)?.to, 'ou_new_bot')
  assert.equal(delivered.length, before + 2)
  assert.ok(inputs.at(-1)?.includes(feishuThread))
  assert.ok(inputs.at(-1)?.includes('ou_new_bot'))
  console.log(
    'Unregistered user and bot → CLI resume → MCP origin + destination → group/topic replies OK'
  )
  const count = delivered.length
  let starts = 0
  const run = app.bridge.run
  app.bridge.run = (c, t, i, s, ready, shared) => {
    starts++
    return run(
      c,
      t,
      i,
      s,
      (steer) =>
        ready(async (incoming) => {
          const accepted = await steer(incoming)
          if (accepted) inserted.resolve()
          return accepted
        }),
      shared
    )
  }
  const first = envelope(
    demoBots[0],
    'ou_a',
    '检查支付流程',
    rootId,
    'om_first',
    link.chatId,
    feishuThread
  )
  const working = app.bridge.receive(link.appId, first)
  const deadline = wait(30000, undefined, { ref: false }).then(() => {
    throw new Error('Timed out waiting for Codex protocol events')
  })
  await Promise.race([deadline, busy.promise])
  assert.equal(delivered.length, count + 1)
  const addition = envelope(
    demoBots[0],
    'ou_robot',
    '还要覆盖退款',
    rootId,
    'om_steer',
    link.chatId,
    feishuThread,
    'bot'
  )
  demo.setHistory(app.bridge.route(topic), ['改用新版 SDK'], Number(addition.message.create_time))
  const supplement = app.bridge.receive(link.appId, withImage(addition))
  await Promise.race([deadline, inserted.promise])
  assert.deepEqual(await Promise.all([working, supplement]), [
    'offline response 13',
    'offline response 13',
  ])
  assert.equal(starts, 1)
  assert.equal(app.bridge.errors.size, 0)
  assert.ok(inputs[9].includes('还要覆盖退款') && inputs[9].includes('改用新版 SDK'))
  assert.match(inputs[9], /还要覆盖退款.*input_image/, 'expected steered image in Responses request')
  assert.deepEqual(
    delivered.slice(count).map((m) => m.to),
    [undefined, undefined, 'ou_a', 'ou_robot']
  )
  assert.ok(delivered.slice(count).every((m) => m.threadId === feishuThread && m.rootId === rootId))
  assert.equal(app.bridge.store.checkpoint(topic.id)?.messageId, 'om_steer')
  console.log(
    'Live turn/steer before completion → one turn, two quiet updates and two correctly addressed final replies OK'
  )
  if (process.platform !== 'win32') {
    const socket = join(home, 'test.sock')
    const configFile = join(home, 'config.toml')
    const credential = app.bridge.store.issue(topic.id)
    const originalConfig = readFileSync(configFile, 'utf8').split('[mcp_servers.other]')[0]
    writeFileSync(
      configFile,
      originalConfig + clientToml({ nodePath: process.execPath, mcpPath, port }, credential, true) + '\n'
    )
    const daemon = spawn(
      binary,
      [
        'app-server',
        '--listen',
        'unix://' + socket,
        '--disable',
        'apps',
        '--disable',
        'plugins',
        '--disable',
        'hooks',
        '-c',
        'web_search="disabled"',
        '-c',
        'sandbox_mode="read-only"',
        '-c',
        'approval_policy="never"',
      ],
      { env, cwd: home, stdio: 'ignore' }
    )
    const exit = once(daemon, 'exit')
    const sharedEnv = { ...env, RELAY_CODEX_SOCKET: socket }
    try {
      for (let i = 0; i < 100 && !existsSync(socket); i++) await wait(50)
      assert.ok(existsSync(socket))
      rpc = new Rpc(sharedEnv)
      await rpc.init()
      await rpc.call('thread/resume', {
        threadId,
        excludeTurns: true,
        approvalPolicy: 'never',
        sandbox: 'read-only',
      })
      await checkTools(rpc, threadId)
      const original = await rpc.call('turn/start', {
        threadId,
        input: [{ type: 'text', text: '本机用户先开始验证' }],
      })
      await Promise.race([deadline, editing.promise])
      if (desktop) {
        // Same CODEX_HOME and thread UUID, different App Server. The caller
        // deliberately knows the true turn ID for this synthetic conversation.
        const separate = new Rpc(env)
        try {
          await separate.init()
          const stored = await separate.call('thread/read', { threadId, includeTurns: false })
          assert.equal(stored.thread.id, threadId)
          assert.equal(stored.thread.status?.type, 'notLoaded')
          await assert.rejects(
            separate.call('turn/steer', {
              threadId,
              expectedTurnId: original.turn.id,
              input: [{ type: 'text', text: 'separate-server-test' }],
            }),
            /Codex 请求失败/
          )
          console.log(
            'Separate process: stored thread readable, runtime status notLoaded, steer rejected'
          )
        } finally {
          separate.close()
        }
      }
      const follow = runner(port, sharedEnv)
      app.bridge.run = (c, t, i, s, ready, shared) =>
        follow(
          c,
          t,
          i,
          s,
          (steer) => {
            ready(steer)
            joined.resolve()
          },
          shared
        )
      const extra = envelope(
        demoBots[0],
        'ou_guest',
        '飞书补充对照组',
        rootId,
        'om_interactive',
        link.chatId,
        feishuThread
      )
      const n = delivered.length
      const attached = app.bridge.receive(link.appId, extra)
      await Promise.race([
        deadline,
        joined.promise,
        attached?.then(() => {
          if (!inputs[14]) throw new Error(app.bridge.errors.get(topic.id) ?? 'could not attach')
        }),
      ])
      assert.equal(await attached, 'offline response 16')
      assert.ok(inputs[14].includes('本机用户先开始验证') && inputs[14].includes('飞书补充对照组'))
      const recent = await rpc.call('thread/turns/list', { threadId, limit: 1, itemsView: 'notLoaded' })
      assert.equal(recent.data[0].id, original.turn.id)
      assert.equal(delivered.length, n + 1)
      assert.equal(delivered.at(-1)?.to, 'ou_guest')
      assert.equal(delivered.at(-1)?.text, '已结合本机正在进行的检查')
      assert.equal(app.bridge.store.checkpoint(topic.id)?.messageId, 'om_interactive')
      console.log(
        'Second client → existing interactive App Server turn steered via local socket, scoped MCP response OK'
      )
      if (desktop) {
        // Test a local ws+unix transport in isolation, with no Desktop launch
        // or environment changes. This checks the URL, not GUI support for it.
        const observer = new WebSocket('ws+unix://localhost' + socket + ':/rpc', {
          handshakeTimeout: 3000,
        })
        try {
          await once(observer, 'open')
          const hello = once(observer, 'message')
          observer.send(
            JSON.stringify({
              id: 1,
              method: 'initialize',
              params: { clientInfo: { name: 'local_lab', version: '1' } },
            })
          )
          const [raw] = await Promise.race([hello, deadline])
          assert.ok(JSON.parse(raw.toString()).result?.userAgent)
          console.log('Local Unix WebSocket /rpc handshake OK (Node ws, not the GUI)')
        } finally {
          observer.close()
        }
        const events: { method?: string; params?: any }[] = []
        const sawProgress = Promise.withResolvers<void>()
        const sawCompletion = Promise.withResolvers<void>()
        rpc.onEvent = (frame) => {
          if (frame.params?.threadId !== threadId) return
          events.push(frame)
          if (frame.method === 'item/completed' && frame.params.item?.type === 'mcpToolCall')
            sawProgress.resolve()
          if (frame.method === 'turn/completed' && frame.params.turn.id !== original.turn.id)
            sawCompletion.resolve()
        }
        app.bridge.run = follow
        const fromChat = envelope(
          demoBots[0],
          'ou_chat',
          '飞书先发起检查',
          rootId,
          'om_from_chat',
          link.chatId,
          feishuThread
        )
        const running = app.bridge.receive(link.appId, fromChat)
        await Promise.race([Promise.all([progress.promise, sawProgress.promise]), deadline])
        const started = events.find((e) => e.method === 'turn/started')?.params.turn.id
        assert.ok(started && started !== original.turn.id)
        assert.ok(
          events.some(
            (e) =>
              e.method === 'item/completed' &&
              e.params.turnId === started &&
              e.params.item?.type === 'mcpToolCall'
          )
        )
        assert.ok(!events.some((e) => e.method === 'turn/completed' && e.params.turn.id === started))
        assert.ok(
          events.some(
            (e) =>
              e.method === 'item/agentMessage/delta' &&
              e.params.turnId === started &&
              e.params.delta?.includes('正在核对模拟订单')
          )
        )
        assert.ok(
          events.some(
            (e) =>
              e.method === 'item/completed' &&
              e.params.turnId === started &&
              e.params.item?.phase === 'commentary'
          )
        )
        assert.equal(delivered.at(-1)?.text, '开始检查订单状态')
        console.log(
          'Relay → subscribed client: turn start, text delta, commentary and MCP progress before completion'
        )
        const late = new Rpc(sharedEnv)
        try {
          await late.init()
          const rejoin = await late.call('thread/resume', { threadId, excludeTurns: true })
          assert.equal(rejoin.thread.status.type, 'active')
          const page = await late.call('thread/turns/list', { threadId, limit: 1, itemsView: 'full' })
          assert.equal(page.data[0].id, started)
          assert.ok(page.data[0].items.some((i: any) => i.type === 'mcpToolCall'))
          assert.ok(page.data[0].items.some((i: any) => i.type === 'agentMessage'))
          const liveText = Promise.withResolvers<void>()
          late.onEvent = ({ method, params }) => {
            if (
              params?.threadId === threadId &&
              params.turnId === started &&
              method === 'item/agentMessage/delta' &&
              params.delta?.includes('核对完成，准备回复')
            )
              liveText.resolve()
          }
          console.log(
            'Late subscriber: same active turn; visible items:',
            page.data[0].items.map((i: any) => i.type).join(',')
          )
          finish.resolve()
          assert.equal(await Promise.race([running, deadline]), 'offline response 19')
          await Promise.race([Promise.all([sawCompletion.promise, liveText.promise]), deadline])
          console.log('Late subscriber: subsequent text streamed on the same turn')
          assert.ok(events.some((e) => e.method === 'turn/completed' && e.params.turn.id === started))
          assert.equal(delivered.at(-1)?.to, 'ou_chat')
        } finally {
          late.close()
        }
        // Exercise real model-originated MCP calls, not synthetic mcpServer/tool/call.
        for (const n of [20, 22]) {
          const config = await options(rpc, home, port, 'test-only')
          config.config.mcp_servers.relay.args = [
            fileURLToPath(new URL('./meta-probe.ts', import.meta.url)),
          ]
          const other = await rpc.call('thread/start', { cwd: home, ...config })
          const id = other.thread.id
          const end = Promise.withResolvers<void>()
          rpc.onEvent = (e) => {
            if (e.method === 'turn/completed' && e.params.threadId === id) end.resolve()
          }
          await rpc.call('turn/start', {
            threadId: id,
            input: [{ type: 'text', text: '检查模拟工具的会话标识' }],
          })
          await Promise.race([end.promise, deadline])
          const output = JSON.parse(inputs[n]).findLast(
            (item: any) => item.type === 'function_call_output'
          )
          const payload = JSON.stringify(output)
          assert.ok(
            payload?.includes(id) && payload.includes('probeThreadId'),
            'Missing or mismatched MCP _meta.threadId'
          )
          const direct = await rpc.call('mcpServer/tool/call', {
            threadId: id,
            server: 'relay',
            tool: 'relay_context',
            arguments: {},
          })
          assert.equal(JSON.parse(direct.content[0].text).probeThreadId, id)
        }
        console.log('MCP _meta.threadId matches both threads for model calls and mcpServer/tool/call')
      }
    } finally {
      finish.resolve()
      joined.resolve()
      rpc.close()
      daemon.kill()
      await exit
    }
    if (desktop) {
      // Two separate stdio processes, with only the test CODEX_HOME in common.
      // Relay's normal CLI and the desktop runtime can be different versions.
      writeFileSync(
        configFile,
        originalConfig +
          desktopToml({
            nodePath: process.execPath,
            mcpPath,
            port,
            desktopKeyFile: app.desktopKeyFile,
          }) +
          '\n'
      )
      const independent = { ...env, RELAY_CODEX_BIN: process.env.RELAY_CODEX_BIN || 'codex' }
      app.bridge.run = runner(port, independent)
      rpc = new Rpc(env)
      await rpc.init()
      const budget = wait(35000, undefined, { ref: false }).then(() => {
        throw new Error('Timeout waiting for automatic queue consumption')
      })
      const done = Promise.withResolvers<void>()
      const events: string[] = []
      rpc.onEvent = ({ method, params }) => {
        if (params?.threadId !== threadId) return
        if (method === 'turn/started' || method === 'turn/completed') events.push(method)
        if (method === 'turn/completed' && events.length === 4) done.resolve()
      }
      const desktopMode = await rpc.call('thread/resume', {
        threadId,
        excludeTurns: true,
        sandbox: 'read-only',
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
      })
      assert.equal(desktopMode.sandbox.type, 'readOnly')
      assert.equal(desktopMode.approvalsReviewer, 'user')
      assert.equal(desktopMode.approvalPolicy, 'on-request')
      await checkTools(rpc, threadId)
      await rpc.call('turn/start', {
        threadId,
        effort: 'low',
        input: [{ type: 'text', text: '仅供本机用户的工作' }],
      })
      await Promise.race([occupied.promise, budget])
      await checkModel(independent, threadId, 'low')
      const before = delivered.length
      const incoming = envelope(
        demoBots[0],
        'ou_visitor',
        '检查排队订单',
        rootId,
        'om_queued',
        link.chatId,
        feishuThread,
        'bot'
      )
      demo.setHistory(app.bridge.route(topic), ['桌面排队前文'], Number(incoming.message.create_time))
      const checkpoint = app.bridge.store.checkpoint(topic.id)
      app.bridge.setDefaultAccess('full')
      await app.bridge.receive(link.appId, withImage(incoming))
      assert.equal(app.bridge.errors.get(topic.id), undefined)
      assert.ok(app.bridge.awaitingReply(topic.id))
      assert.equal(app.bridge.receive(link.appId, incoming), undefined)
      assert.deepEqual(app.bridge.store.checkpoint(topic.id), checkpoint)
      assert.deepEqual(events, ['turn/started'])
      assert.equal(inputs.length, 24)
      assert.equal(delivered.length, before)
      demo.forward = (post) => {
        delivered.push(post)
        if (post.text.includes('先核对哪个订单？'))
          app.bridge.receive(
            link.appId,
            envelope(
              demoBots[0],
              'ou_visitor',
              '乙订单',
              rootId,
              undefined,
              link.chatId,
              feishuThread,
              'bot'
            )
          )
      }
      release.resolve()
      await Promise.race([done.promise, budget])
      assert.deepEqual(events, ['turn/started', 'turn/completed', 'turn/started', 'turn/completed'])
      assert.doesNotMatch(inputs[23], /检查排队订单/)
      assert.match(inputs[24], /检查排队订单/)
      assert.match(inputs[24], /桌面排队前文/)
      assert.match(inputs[24], /codex queue/)
      assert.match(inputs[24], /无需判断发送者身份/)
      assert.doesNotMatch(inputs[24], /本轮独立执行使用本机用户选定的 Full Access/)
      assert.ok(!inputs[24].includes(readFileSync(app.desktopKeyFile, 'utf8').trim()))
      assert.ok(inputs[25].includes(topic.id), 'Desktop MCP relay_context returned wrong binding')
      assert.match(toolResult(25), /trustedMention.*true/)
      assert.match(toolResult(25), /input_image/, 'expected queued image from relay_context')
      assert.match(toolResult(25), /execution.*desktop/)
      assert.match(toolResult(27), /乙订单/)
      assert.match(toolResult(27), /followUp/)
      assert.doesNotMatch(toolResult(27), /甲订单/)
      const afterQueue = await rpc.call('thread/resume', { threadId, excludeTurns: true })
      assert.deepEqual(afterQueue.sandbox, desktopMode.sandbox)
      assert.equal(afterQueue.approvalsReviewer, desktopMode.approvalsReviewer)
      assert.equal(afterQueue.approvalPolicy, desktopMode.approvalPolicy)
      app.bridge.setDefaultAccess('workspace')
      console.log('Queue preserved the active desktop sandbox and human reviewer')
      assert.match(delivered[before + 1].text, /先核对哪个订单/)
      assert.deepEqual(
        delivered.slice(before).map((m, i) => [i === 1 ? '提问' : m.text, m.threadId, m.to]),
        [
          ['开始核对排队消息', feishuThread, undefined],
          ['提问', feishuThread, 'ou_visitor'],
          ['桌面端已处理', feishuThread, 'ou_visitor'],
        ]
      )
      assert.ok(!app.bridge.awaitingReply(topic.id))
      assert.equal(app.bridge.store.checkpoint(topic.id)?.messageId, 'om_queued')
      console.log(
        'Non-shared: desktop busy → queued once → automatic next turn → native MCP progress + relay_ask + in-turn answer + topic reply OK'
      )

      // A second thread on the very same desktop MCP configuration. Here the
      // writer remains open but the initial turn has already finished.
      const groupId = (await rpc.call('thread/start', { cwd: home })).thread.id
      const group = app.bridge.bind(
        link.appId,
        'oc_idle',
        { ...link.session, id: groupId },
        {},
        { chatId: 'oc_idle', name: '空闲测试' }
      )
      const idle = Promise.withResolvers<void>(),
        replied = Promise.withResolvers<void>()
      rpc.onEvent = ({ method, params }) => {
        if (params?.threadId === groupId && method === 'turn/completed') {
          if (inputs.length === 30) idle.resolve()
          else replied.resolve()
        }
      }
      await rpc.call('turn/start', {
        threadId: groupId,
        input: [{ type: 'text', text: '原会话空闲测试' }],
      })
      await Promise.race([idle.promise, budget])
      await wait(360)
      const next = envelope(
        demoBots[0],
        'ou_colleague',
        '空闲中收到补充',
        undefined,
        'om_idle',
        group.chatId
      )
      await app.bridge.receive(link.appId, next)
      assert.equal(app.bridge.errors.get(group.id), undefined)
      await Promise.race([replied.promise, budget])
      assert.match(inputs[30], /空闲中收到补充/)
      assert.equal(delivered.at(-1)?.rootId, 'om_idle')
      assert.equal(delivered.at(-1)?.threadId, undefined)
      assert.equal(delivered.at(-1)?.to, 'ou_colleague')
      assert.equal(app.bridge.store.checkpoint(group.id)?.messageId, 'om_idle')
      console.log(
        'Non-shared: idle desktop writer → automatic group reply, two bindings on one desktop MCP OK'
      )
      const exited = once(rpc.child!, 'exit')
      rpc.close()
      await exited
      const renewed = envelope(demoBots[0], 'ou_next', '独立恢复', undefined, 'om_release', group.chatId)
      await app.bridge.receive(link.appId, renewed)
      assert.equal(app.bridge.errors.get(group.id), undefined)
      assert.equal(delivered.at(-1)?.text, '独立恢复成功')
      assert.equal(delivered.at(-1)?.to, 'ou_next')
      assert.equal(app.bridge.store.checkpoint(group.id)?.messageId, 'om_release')
      console.log('After desktop exits: ordinary isolated MCP and turn/start resume correctly')
    }
  }
  // Exercise server-initiated JSON-RPC against the actual Codex binary with
  // a synthetic model, isolated configuration and only simulated Feishu posts.
  const cfg = join(home, 'config.toml')
  writeFileSync(
    cfg,
    readFileSync(cfg, 'utf8').split('[mcp_servers.')[0] +
      '\n[features]\ndefault_mode_request_user_input=true\nrequest_permissions_tool=true\n'
  )
  const offset = inputs.length
  const marker = delivered.length
  scenario[offset + 1] = [
    'request_user_input',
    {
      questions: [
        {
          id: 'scope',
          question: '选择本次检查范围',
          header: '范围',
          options: [
            { label: '目标甲', description: '仅检查甲' },
            { label: '目标乙', description: '仅检查乙' },
          ],
        },
      ],
    },
  ]
  scenario[offset + 2] = [
    'exec_command',
    {
      cmd: 'echo relay-test',
      sandbox_permissions: 'require_escalated',
      justification: '验证人工拒绝后能否继续',
    },
  ]
  scenario[offset + 3] = [
    'request_permissions',
    { permissions: { file_system: { write: [join(home, 'test.txt')] } }, reason: '授权测试文件' },
  ]
  scenario[offset + 4] = [
    'relay_reply',
    { messageId: 'om_native', text: '已完成可执行的部分', mention: 'sender' },
  ]
  const seen = Promise.withResolvers<void>()
  const observer = new Rpc(env)
  await observer.init()
  let observed = false
  demo.forward = (post) => {
    delivered.push(post)
    const reply = (body: string) =>
      app.bridge.receive(
        link.appId,
        envelope(demoBots[0], 'ou_other', body, rootId, undefined, link.chatId, feishuThread, 'user')
      )
    if (post.text.includes('选择本次检查范围')) reply('目标乙')
    if (post.text.startsWith('需要真人审批') && post.text.includes('test.txt')) {
      reply('可以吗？')
    } else if (post.text.startsWith('尚未授权。')) {
      assert.equal(post.to, 'ou_other')
      reply('可以，继续吧')
    } else if (post.text.startsWith('需要真人审批')) {
      void (async () => {
        const state = await observer.call('thread/read', { threadId, includeTurns: false })
        assert.equal(state.thread.status.type, 'notLoaded')
        await assert.rejects(
          observer.call('thread/resume', { threadId, excludeTurns: true }),
          /另一 Codex 客户端/
        )
        observed = true
        reply('先别执行了')
      })().catch(seen.reject)
    }
  }
  app.bridge.run = runner(port, { ...env, RELAY_APPROVAL_MODE: 'feishu' })
  try {
    const result = app.bridge.receive(
      link.appId,
      envelope(demoBots[0], 'ou_owner', '原生交互验证', rootId, 'om_native', link.chatId, feishuThread)
    )
    await Promise.race([
      result,
      seen.promise,
      wait(22000, undefined, { ref: false }).then(() => {
        throw new Error('Native request timed out')
      }),
    ])
    assert.equal(app.bridge.errors.get(topic.id), undefined)
    const posts = delivered.slice(marker)
    assert.match(posts[0].text, /选择本次检查范围/)
    assert.equal(posts[0].to, 'ou_owner')
    assert.match(toolResult(offset + 1), /目标乙/)
    assert.doesNotMatch(toolResult(offset + 1), /目标甲/)
    assert.match(posts[1].text, /直接 @ 我.*可以，继续吧.*先别执行了/)
    assert.deepEqual(interpreted, ['先别执行了', '可以吗？', '可以，继续吧'])
    assert.ok(posts.every((p) => !/编号|(?:批准|回答) [0-9A-F]{10}/.test(p.text)))
    assert.equal(observed, true)
    assert.match(posts[2].text, /已拒绝/)
    assert.match(posts[3].text, /test\.txt/)
    const granted = toolResult(offset + 3)
    assert.match(granted, /test\.txt/)
    assert.match(granted, /turn/)
    assert.equal(posts.at(-1)?.text, '已完成可执行的部分')
    assert.ok(posts.every((p) => p.threadId === feishuThread))
    console.log('Native answer → semantic refusal → clarification → scoped human consent on same turn OK')
    console.log('Separate process during Relay approval: notLoaded + writer lock, no approval stream')
  } finally {
    observer.close()
  }
  testingReviewer = true
  const number = inputs.length
  scenario[number + 1] = [
    'exec_command',
    {
      cmd: 'echo relay-test-auto',
      sandbox_permissions: 'require_escalated',
      justification: '检查自动审核',
    },
  ]
  const auto: WireMessage[] = []
  demo.forward = (post) => {
    auto.push(post)
    if (post.text.startsWith('需要真人审批'))
      app.bridge.receive(
        link.appId,
        envelope(
          demoBots[0],
          'ou_other',
          '拒绝',
          rootId,
          undefined,
          link.chatId,
          feishuThread,
          'user',
          post.messageId
        )
      )
  }
  app.bridge.run = runner(port, env)
  const autoResult = await Promise.race([
    app.bridge.receive(
      link.appId,
      envelope(demoBots[0], 'ou_owner', '自动审核', rootId, 'om_auto', link.chatId, feishuThread)
    ),
    wait(25000, undefined, { ref: false }).then(() => {
      throw Error('Auto-review timed out')
    }),
  ])
  assert.equal(app.bridge.errors.get(topic.id), undefined)
  assert.equal(auto.length, 1)
  assert.match(auto[0].text, /自动审批.*拒绝/)
  assert.equal(auto[0].threadId, feishuThread)
  assert.equal(auto[0].to, undefined)
  assert.equal(autoResult, 'offline response ' + inputs.length)
  console.log('Auto-review denial → original topic notified once, automatic continuation OK')

  // Give a fresh thread its own project inside a temporary home. All paths,
  // model responses, HTTP requests and bot messages in this check are fixtures.
  testingReviewer = false
  const project = mkdtempSync(join(home, 'workspace-'))
  const outside = join(home, 'access-result.txt')
  writeFileSync(join(home, 'mock-history.txt'), 'unrelated-session-progress')
  writeFileSync(
    join(project, 'verify.cjs'),
    [
      "const fs = require('node:fs')",
      "const sample = fs.readFileSync('../mock-history.txt', 'utf8')",
      "fetch('http://127.0.0.1:" + base + "/access-test').then(res => res.text()).then(data => {",
      "  fs.writeFileSync('../access-result.txt', sample + '/' + data, {flag:'wx'})",
      "  console.log('permission-check-ok')",
      '})',
    ].join('\n')
  )
  rpc = new Rpc(env)
  await rpc.init()
  const seeded = await rpc.call('thread/start', { cwd: project })
  const seedDone = Promise.withResolvers<string>()
  rpc.onEvent = ({ method, params }) => {
    if (method === 'turn/completed' && params?.threadId === seeded.thread.id)
      seedDone.resolve(params.turn.status)
  }
  await rpc.call('turn/start', {
    threadId: seeded.thread.id,
    input: [{ type: 'text', text: '仅初始化临时项目' }],
  })
  assert.equal(await Promise.race([seedDone.promise, wait(8000, 'timeout', { ref: false })]), 'completed')
  await wait(300)
  const exited = once(rpc.child!, 'exit')
  rpc.close()
  await exited
  const fullBot = demoBots[1]
  const fullLink = app.bridge.bind(fullBot.appId, 'oc_product', { ...link.session, id: seeded.thread.id })
  app.bridge.setDefaultAccess('full')
  app.bridge.run = runner(port, { ...env, RELAY_APPROVAL_MODE: 'feishu' })
  const fullStart = inputs.length
  scenario[fullStart + 1] = ['exec_command', { cmd: 'node verify.cjs', login: false }]
  scenario[fullStart + 2] = [
    'relay_reply',
    { messageId: 'om_full', text: '完成临时项目检查', mention: 'sender' },
  ]
  const received: WireMessage[] = []
  demo.forward = (post) => received.push(post)
  await Promise.race([
    app.bridge.receive(
      fullBot.appId,
      envelope(
        fullBot,
        'ou_another_bot',
        '整理其他临时会话的工作进展',
        undefined,
        'om_full',
        'oc_product',
        undefined,
        'bot'
      )
    ),
    wait(20000, undefined, { ref: false }).then(() => {
      throw Error('Full Access timed out')
    }),
  ])
  assert.equal(app.bridge.errors.get(fullLink.id), undefined)
  assert.match(inputs[fullStart], /本轮独立执行使用本机用户选定的 Full Access/)
  assert.match(toolResult(fullStart + 1), /permission-check-ok/)
  assert.equal(readFileSync(outside, 'utf8'), 'unrelated-session-progress/local-network-ok')
  assert.deepEqual(
    received.map((m) => [m.text, m.to]),
    [['完成临时项目检查', 'ou_another_bot']]
  )
  console.log(
    'Full Access: bot mention → CLI resume → outside-workspace read/write + loopback HTTP without approval → original group OK'
  )
} finally {
  release.resolve()
  inserted.resolve()
  rpc.close()
  app.close()
  sse.close()
  sse.closeAllConnections()
  await wait(150)
  app.bridge.store.db.close()
  rmSync(home, { recursive: true, force: true, maxRetries: 3 })
}
