import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Bridge, type Run } from '../src/core/bridge.ts'
import { runner } from '../src/codex/runtime.ts'
import { Demo, demoBots, demoSessions, envelope, type WireMessage } from './fixtures.ts'
import { Problem, type Conversation, type History } from '../src/model.ts'
import { Store, ticket } from '../src/core/store.ts'

const bot = demoBots[0]
const start = 1700000000000
const session = { ...demoSessions[0], id: randomUUID() }
function local(run: Run) {
  const store = new Store(':memory:')
  const demo = new Demo(),
    posts: WireMessage[] = []
  const key = ticket()
  const bridge = new Bridge(store, [bot], demo, run, key)
  demo.bridge = bridge
  demo.forward = (post) => posts.push(post)
  const link = bridge.bind(bot.appId, 'oc_team', session)
  const send = (offset: number, text = '消息' + offset) => {
    const event = envelope(bot, 'ou_' + offset, text, undefined, 'om_' + offset)
    event.message.create_time = String(start + offset)
    return bridge.receive(bot.appId, event)
  }
  return { store, bridge, demo, posts, key, link, send }
}
const queue: Run = async (_c, _k, _i, _s, _r, external) => {
  external('queue')
  return ''
}

test('queued @s retain scoped addresses, incremental context and pagination until a real MCP post', async () => {
  const inputs: Conversation[] = []
  const { demo, bridge, store, key, link, posts, send } = local(async (...args) => {
    inputs.push(args[0])
    return queue(...args)
  })
  demo.listHistory = async () => ({
    items: Array.from({ length: 45 }, (_, i) => ({
      message_id: 'om_line' + i,
      chat_id: link.chatId,
      body: { content: 'line' + i },
      create_time: String(start + i),
    })),
  })
  await Promise.all([send(25), send(30)])
  assert.equal(inputs.length, 2)
  assert.equal(inputs[0].history?.messages.length, 20)
  assert.deepEqual(
    inputs[1].history?.messages.map((m) => m.text),
    ['line25', 'line26', 'line27', 'line28', 'line29']
  )
  assert.equal(bridge.awaitingReply(link.id), true)
  assert.equal(store.checkpoint(link.id), undefined)
  assert.equal(posts.length, 0)
  assert.equal(send(25), undefined)
  const cursor = inputs[0].history?.nextCursor
  assert.ok(cursor)
  const older = (await bridge.invoke(
    key,
    'relay_history',
    { messageId: 'om_25', cursor },
    session.id
  )) as History
  assert.deepEqual(
    older.messages.map((m) => m.text),
    ['line0', 'line1', 'line2', 'line3', 'line4']
  )
  await assert.rejects(bridge.invoke(key, 'relay_history', { messageId: 'om_30', cursor }, session.id))
  const answer = (n: number) =>
    bridge.invoke(
      key,
      'relay_reply',
      { text: '回复' + n, mention: 'sender', messageId: 'om_' + n },
      session.id
    )
  await answer(30)
  assert.equal(bridge.awaitingReply(link.id), true)
  await answer(25)
  assert.equal(bridge.awaitingReply(link.id), false)
  assert.equal(store.checkpoint(link.id)?.messageId, 'om_30')
  assert.deepEqual(
    posts.map((m) => [m.rootId, m.to]),
    [
      ['om_30', 'ou_30'],
      ['om_25', 'ou_25'],
    ]
  )
  assert.equal(bridge.errors.size, 0)
})

test('native MCP refuses absent or different thread, arbitrary IDs, invitation, replay after pause and rebinding', async () => {
  const { bridge, store, key, link, send, posts } = local(queue)
  bridge.bind(bot.appId, 'oc_product', demoSessions[1])
  await send(1)
  const args = { messageId: 'om_1', text: 'x', mention: 'sender' }
  for (const wrong of [undefined, 'nonexistent', demoSessions[1].id])
    await assert.rejects(bridge.invoke(key, 'relay_reply', args, wrong))
  await assert.rejects(bridge.invoke(store.issue(link.id), 'relay_reply', args, demoSessions[1].id))
  await assert.rejects(bridge.invoke(key, 'relay_reply', { ...args, messageId: 'om_other' }, session.id))
  await assert.rejects(bridge.invoke(key, 'relay_topic', { title: 'x', text: 'y' }, session.id))
  await assert.rejects(bridge.invoke(key, 'relay_invite', { memberId: 'ou_a' }, session.id))
  bridge.change(link.id, false)
  assert.equal(bridge.awaitingReply(link.id), false)
  await assert.rejects(bridge.invoke(key, 'relay_reply', args, session.id))
  bridge.change(link.id, true)
  await assert.rejects(bridge.invoke(key, 'relay_reply', args, session.id))
  bridge.change(link.id)
  bridge.bind(bot.appId, 'oc_team', session)
  await assert.rejects(bridge.invoke(key, 'relay_reply', args, session.id))
  assert.equal(posts.length, 0)
})

test('fast native reply before CLI exits does not trigger a duplicate or leak local text', async () => {
  const setup = local(async (_c, _k, _i, _s, _r, external) => {
    external('queue')
    await setup.bridge.invoke(
      setup.key,
      'relay_reply',
      { text: 'visible', messageId: 'om_3' },
      session.id
    )
    return 'private'
  })
  await setup.send(3)
  assert.deepEqual(
    setup.posts.map((p) => p.text),
    ['visible']
  )
  assert.equal(setup.bridge.awaitingReply(setup.link.id), false)
  assert.equal(setup.store.checkpoint(setup.link.id)?.messageId, 'om_3')
})

test('cancellation and queue failure do not report acceptance or leave a reply address', async () => {
  for (const cancel of [false, true]) {
    const entered = Promise.withResolvers<void>(),
      gate = Promise.withResolvers<void>()
    const { bridge, store, link, key, send } = local(async (_c, _k, _i, _s, _r, external) => {
      external('queue')
      entered.resolve()
      await gate.promise
      if (!cancel) throw new Problem('未确认')
      return ''
    })
    const pending = send(3)
    await entered.promise
    assert.equal(bridge.awaitingReply(link.id), false)
    if (cancel) bridge.change(link.id, false)
    gate.resolve()
    await pending
    assert.equal(bridge.errors.has(link.id), !cancel)
    assert.equal(bridge.awaitingReply(link.id), false)
    assert.equal(store.checkpoint(link.id), undefined)
    await assert.rejects(bridge.invoke(key, 'relay_context', { messageId: 'om_3' }, session.id))
  }
})

// The fake executable records only our local fixture. Exercise exactly which
// errors are allowed to reach the native CLI without accessing any real thread.
test(
  'only an exact thread/resume writer rejection can queue, and only a matching receipt confirms',
  { skip: process.platform === 'win32' },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relay queue test-'))
    const bin = join(dir, 'mock.cjs')
    const calls = join(dir, 'calls')
    writeFileSync(
      bin,
      `#!/usr/bin/env node
const fs=require('node:fs'), mode=process.env.MODE
const [, ,command,...args]=process.argv
if(command==='queue'){
 fs.appendFileSync(process.env.DEST,JSON.stringify({args,token:process.env.RELAY_SECRET_X,thread:process.env.CODEX_THREAD_ID})+'\\n')
 if(mode==='broken') {console.error(args[3]);process.exit(2)}
 console.log('Queued message 00000000-1111-2222-3333-444444444444 for thread '+(mode==='wrong'?'other':args[1])+'.')
} else {
 require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  const {method,params,id}=JSON.parse(line)
  if(!id)return
  let output={id,result:{}}
  if(method==='thread/read')output.result={thread:{id:params.threadId,cwd:process.cwd(),status:{type:'notLoaded'}}}
  if(method==='config/read')output.result={config:{}}
  if(method==='thread/resume'){
   const thread=mode==='different'?'elsewhere':params.threadId
   const message=mode==='invalid'?'invalid config':'thread '+thread+' already has an active writer'
   output={id,error:{code:mode==='other'?-32603:-32600,message}}
  }
  console.log(JSON.stringify(output))
 })
}
`,
      { mode: 0o700 }
    )
    try {
      for (const mode of ['invalid', 'different', 'other', 'disabled', 'broken', 'wrong', 'normal']) {
        rmSync(calls, { force: true })
        const { bridge, store, send, link, posts } = local(
          runner(1234, {
            PATH: process.env.PATH,
            HOME: dir,
            CODEX_HOME: dir,
            MODE: mode,
            DEST: calls,
            RELAY_CODEX_BIN: bin,
            RELAY_SECRET_X: 'noleak',
            CODEX_THREAD_ID: 'wrong-thread',
            RELAY_DESKTOP_QUEUE: mode === 'disabled' ? '0' : '1',
          })
        )
        const text = '私密输入 "a b" $HOME \n第二行'
        await send(7, text)
        const executed = ['broken', 'wrong', 'normal'].includes(mode)
        assert.equal(existsSync(calls), executed, mode)
        assert.equal(bridge.errors.has(link.id), mode !== 'normal', mode)
        assert.doesNotMatch(bridge.errors.get(link.id) ?? '', /私密输入|noleak/)
        assert.equal(bridge.awaitingReply(link.id), mode === 'normal')
        assert.equal(store.checkpoint(link.id), undefined)
        assert.equal(posts.length, 0)
        if (!executed) continue
        const recorded = JSON.parse(readFileSync(calls, 'utf8'))
        assert.equal(recorded.args.length, 4)
        assert.deepEqual(recorded.args.slice(0, 3), ['--thread', session.id, '--message'])
        const json = JSON.parse(recorded.args[3])
        assert.equal(JSON.parse(json.message.content).text, '@_user_1 ' + text)
        assert.equal(json.replyTo.messageId, 'om_7')
        assert.equal(json.source, '飞书 · MCP relay')
        assert.equal(recorded.token, undefined)
        assert.equal(recorded.thread, undefined)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
)

test('desktop queue remembers inherited topic addresses even when a conflicting topic binding is attempted', async () => {
  const inputs: Conversation[] = []
  const { bridge, key, link, posts, demo, store, send } = local(async (...args) => {
    inputs.push(args[0])
    return queue(...args)
  })
  const reads: [string | undefined, number | undefined][] = []
  demo.listHistory = async (d, q) => {
    reads.push([d.link.threadId, q.since])
    return { items: [] }
  }
  const topic = (id: string, n: number) => {
    const ev = envelope(bot, 'ou_a', '排队', 'om_root' + id, 'om_' + n, link.chatId, 'omt_' + id)
    ev.message.create_time = String(start + n)
    return bridge.receive(bot.appId, ev)
  }
  await Promise.all([topic('a', 10), send(20), topic('b', 30), topic('a', 40)])
  assert.deepEqual(reads, [
    ['omt_a', undefined],
    [undefined, undefined],
    ['omt_b', undefined],
    ['omt_a', start + 10],
  ])
  assert.equal(inputs.length, 4)
  await bridge.invoke(key, 'relay_send', { text: '最新话题的进度' }, session.id, undefined, 'turn1')
  await bridge.invoke(
    key,
    'relay_reply',
    { target: 'group', text: '向全群同步', mention: 'sender' },
    session.id,
    undefined,
    'turn1'
  )
  assert.equal(posts.at(-1)?.to, 'ou_a')
  await bridge.invoke(key, 'relay_reply', { text: '回到同一来信' }, session.id, undefined, 'turn1')
  await bridge.invoke(
    key,
    'relay_send',
    { messageId: 'om_30', text: '切换到更早的话题' },
    session.id,
    undefined,
    'turn1'
  )
  await bridge.invoke(key, 'relay_reply', { text: '继续反馈' }, session.id, undefined, 'turn1')
  const context = (await bridge.invoke(key, 'relay_context', { messageId: 'om_10' }, session.id)) as any
  assert.deepEqual([context.inherited, context.threadId, context.rootId], [true, 'omt_a', 'om_roota'])
  const reply = (n: number) =>
    bridge.invoke(key, 'relay_reply', { messageId: 'om_' + n, text: '完成' }, session.id)
  await reply(40)
  await reply(10)
  assert.equal(store.checkpoint(link.id), undefined)
  assert.throws(
    () => bridge.bind(bot.appId, link.chatId, demoSessions[1], { threadId: 'omt_b' }),
    /整个群聊/
  )
  await reply(30)
  await reply(20)
  assert.equal(bridge.awaitingReply(link.id), false)
  assert.deepEqual(
    posts.map((p) => [p.threadId, p.parentId]),
    [
      ['omt_a', 'om_roota'],
      [undefined, undefined],
      ['omt_a', 'om_40'],
      ['omt_b', 'om_rootb'],
      ['omt_b', 'om_30'],
      ['omt_a', 'om_40'],
      ['omt_a', 'om_10'],
      ['omt_b', 'om_30'],
      [undefined, 'om_20'],
    ]
  )
  await topic('a', 50)
  assert.deepEqual(reads.at(-1), ['omt_a', start + 40])
  assert.equal(store.checkpoint(link.id)?.messageId, 'om_20')
  assert.equal(bridge.errors.size, 0)
})
