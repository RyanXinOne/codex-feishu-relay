import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Bridge, type Run } from '../src/core/bridge.ts'
import { setTimeout as wait } from 'node:timers/promises'
import { Resident } from '../src/codex/resident.ts'
import { WriterControl } from '../src/codex/writer.ts'
import { Demo, demoBots, demoSessions, envelope, type WireMessage } from './fixtures.ts'
import { type Conversation, type History } from '../src/model.ts'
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
test('resident steers retain addresses and incremental history until the turn ends', async () => {
  const inputs: Conversation[] = []
  const done = Promise.withResolvers<string>()
  const ready = Promise.withResolvers<void>()
  const { demo, bridge, store, key, link, posts, send } = local(
    async (c, _t, _i, _s, accept, external) => {
      inputs.push(c)
      external()
      accept(async (c) => {
        inputs.push(c)
        ready.resolve()
        return true
      })
      return done.promise
    }
  )
  demo.listHistory = async () => ({
    items: Array.from({ length: 45 }, (_, i) => ({
      message_id: 'om_line' + i,
      chat_id: link.chatId,
      body: { content: 'line' + i },
      create_time: String(start + i),
    })),
  })
  const pending = Promise.all([send(25), send(30)])
  await ready.promise
  await wait(0)
  assert.equal(inputs.length, 2)
  assert.equal(inputs[0].history?.messages.length, 20)
  assert.deepEqual(
    inputs[1].history?.messages.map((m) => m.text),
    ['line25', 'line26', 'line27', 'line28', 'line29']
  )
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
  await answer(25)
  done.resolve('ok')
  await pending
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
  const { bridge, store, key, link, send, posts } = local(async () => {
    throw Error()
  })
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
  await assert.rejects(bridge.invoke(key, 'relay_reply', args, session.id))
  bridge.change(link.id, true)
  await assert.rejects(bridge.invoke(key, 'relay_reply', args, session.id))
  bridge.change(link.id)
  bridge.bind(bot.appId, 'oc_team', session)
  await assert.rejects(bridge.invoke(key, 'relay_reply', args, session.id))
  assert.equal(posts.length, 0)
})

// No real process receives a signal in these tests. The preview is scoped to
// the exact binding, process start time and whole set of held locks.
function control() {
  const { link } = local(async () => '')
  const writer = {
    fileId: '1:10',
    pid: 1234,
    started: 'before',
    executable: '/test/codex',
    locks: [session.id + '.lock'],
  }
  const signals: number[] = []
  const actions = new WriterControl(
    async () => structuredClone(writer),
    (pid) => signals.push(pid)
  )
  const eligible = () => true
  return { link, writer, actions, signals, eligible }
}
test('manual stop requires a fresh, matching, single-use preview', async () => {
  const { link, actions, signals, eligible } = control()
  const preview = await actions.preview(link, [link], eligible)
  assert.deepEqual(preview.bindings, [link.session.name])
  await assert.rejects(actions.confirm(link, 'invented', eligible))
  await assert.rejects(actions.confirm({ ...link, id: 'other' }, preview.ticket, eligible))
  await Promise.all([
    actions.confirm(link, preview.ticket, eligible),
    assert.rejects(actions.confirm(link, preview.ticket, eligible)),
  ])
  assert.deepEqual(signals, [preview.pid])
})
test('changed owner, reused PID, newly loaded thread or lost conflict prevent manual termination', async () => {
  for (const change of ['pid', 'time', 'scope', 'eligible', 'file']) {
    const { link, actions, signals, eligible, writer } = control()
    const preview = await actions.preview(link, [link], eligible)
    if (change === 'file') writer.fileId = '1:11'
    if (change === 'pid') writer.pid++
    if (change === 'time') writer.started = 'after'
    if (change === 'scope') writer.locks.push('additional.lock')
    await assert.rejects(actions.confirm(link, preview.ticket, () => change !== 'eligible'))
    assert.deepEqual(signals, [])
  }
})
test('expired previews and Relay-owned processes never allow termination', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  const { link, actions, signals, eligible } = control()
  await assert.rejects(actions.preview(link, [link], () => false))
  const preview = await actions.preview(link, [link], eligible)
  t.mock.timers.tick(30001)
  await assert.rejects(actions.confirm(link, preview.ticket, eligible))
  assert.deepEqual(signals, [])
})

async function waitFor(f: () => boolean) {
  for (let i = 0; i < 300; i++) {
    if (f()) return
    await wait(10)
  }
  assert.fail('Timeout waiting for fixture state')
}
function fixture(t: TestContext, mode = 'ok') {
  const home = mkdtempSync(join(tmpdir(), 'relay-ownership-'))
  const file = join(home, 'events'),
    bin = join(home, 'mock.cjs')
  writeFileSync(file, '')
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const fs=require('node:fs')
const mode=process.env.MODE
const record=data=>fs.appendFileSync(process.env.EVENTS,JSON.stringify(data)+'\\n')
const send=data=>console.log(JSON.stringify(data))
record({command:process.argv[2],pid:process.pid})
if(process.argv[2]!=='app-server')process.exit(1)
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const {method,id,params:p}=JSON.parse(line)
 if(!id)return
 const threadId=p.threadId
 record({method,threadId})
 const reply=result=>send({id,result})
 if(method==='thread/read')return reply({thread:{id:threadId,cwd:process.cwd(),status:{type:'notLoaded'}}})
 if(method==='config/read')return reply({config:{}})
 if(method==='thread/resume'){
  if(mode==='busy'||mode==='wrong')return send({id,error:{code:-32600,message:'thread '+(mode==='busy'?threadId:'wrong-id')+' already has an active writer'}})
  const full=p.sandbox==='danger-full-access'
  record({credential:p.config.mcp_servers.relay.env.RELAY_TOKEN,full,delay:p.config.thread_unload_delay_secs})
  return setTimeout(()=>reply({thread:{id:threadId},sandbox:{type:mode==='bad'?'invalid':full?'dangerFullAccess':'workspaceWrite',networkAccess:false},approvalPolicy:p.approvalPolicy,approvalsReviewer:p.approvalsReviewer}),mode==='slow'?90:0)
 }
 if(method==='mcpServerStatus/list')return reply({data:[{name:'relay',tools:{relay_context:{},relay_reply:{},relay_send:{},relay_history:{},relay_ask:{}}}]})
 if(method==='thread/unsubscribe'){
   reply({status:'unsubscribed'})
   return send({method:'thread/closed',params:{threadId}})
 }
 if(method==='turn/start'){
   const turn={id:'fixture-turn',status:'completed'}
   reply({turn})
   return setTimeout(()=>send({method:'turn/completed',params:{threadId,turn}}),180)
 }
 reply({})
})
`,
    { mode: 0o700 }
  )
  const resident = new Resident(
    1,
    {
      HOME: home,
      CODEX_HOME: home,
      PATH: process.env.PATH,
      RELAY_CODEX_BIN: bin,
      MODE: mode,
      EVENTS: file,
    },
    8000
  )
  const ctx = local(resident.run)
  const { bridge, store, link } = ctx
  t.after(() => {
    bridge.close()
    resident.close()
    store.db.close()
    rmSync(home, { recursive: true, force: true })
  })
  bridge.onBindingsChanged = () => resident.sync(bridge.destinations())
  bridge.onBindingsChanged()
  const events = () =>
    readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((s) => JSON.parse(s))
  const state = () => resident.status(store.link(link.id)!)
  return { ...ctx, resident, events, state }
}
const posix = { skip: process.platform === 'win32' }
test(
  'only precise writer conflicts offer manual action and no error triggers a queue subprocess',
  posix,
  async (t) => {
    for (const mode of ['busy', 'wrong', 'bad']) {
      const { state, events, send, posts, bridge, store, link } = fixture(t, mode)
      await waitFor(() => state().state !== 'acquiring')
      assert.equal(state().state, mode === 'busy' ? 'waiting' : 'error')
      await send(1)
      assert.match(posts[0].text, /未执行/)
      assert.equal(bridge.errors.size, 0)
      assert.equal(store.checkpoint(link.id), undefined)
      assert.deepEqual(
        events()
          .filter((e) => e.command)
          .map((e) => e.command),
        ['app-server']
      )
      assert.ok(!events().some((e) => e.method === 'turn/start'))
      if (mode === 'bad') assert.ok(events().some((e) => e.method === 'thread/unsubscribe'))
    }
  }
)
test(
  'pause while acquiring releases a late success and fast re-enable does not retain the old grant',
  posix,
  async (t) => {
    const { state, events, bridge, link } = fixture(t, 'slow')
    await waitFor(() => events().some((e) => e.credential))
    bridge.change(link.id, false)
    await waitFor(() => state().state === 'paused')
    assert.ok(events().some((e) => e.method === 'thread/unsubscribe'))
    bridge.change(link.id, true)
    await waitFor(() => state().state === 'owned')
    const grants = events().filter((e) => e.credential)
    assert.equal(grants.length, 2)
    assert.notEqual(grants[0].credential, grants[1].credential)
    assert.equal(grants[1].delay, 0)
  }
)
test(
  'access changes reload one subscription on the same App Server and unbind releases it',
  posix,
  async (t) => {
    const { bridge, link, events, state, resident } = fixture(t)
    await waitFor(() => state().state === 'owned')
    const pid = resident.pid
    bridge.setDefaultAccess('full')
    await waitFor(() => state().state === 'owned')
    bridge.setAccess(link.id, 'workspace')
    await waitFor(() => state().state === 'owned')
    assert.equal(pid, resident.pid)
    assert.deepEqual(
      events()
        .filter((e) => e.credential)
        .map((e) => e.full),
      [false, true, false]
    )
    bridge.change(link.id)
    await waitFor(() => events().filter((e) => e.method === 'thread/unsubscribe').length === 3)
  }
)
test('a resident credential only resolves during the matching Relay turn', posix, async (t) => {
  const { resident, state, send, events, bridge } = fixture(t)
  await waitFor(() => state().state === 'owned')
  const key = events().find((e) => e.credential).credential
  const resolve = (id: string) => resident.authorize(key, session.id, id)
  assert.throws(() => resolve('fixture-turn'))
  const pending = send(4)
  await waitFor(() => events().some((e) => e.method === 'turn/start'))
  await waitFor(() => {
    try {
      return !!resolve('fixture-turn')
    } catch {
      return false
    }
  })
  const ephemeral = resolve('fixture-turn')
  assert.notEqual(ephemeral, key)
  assert.throws(() => resolve('other'))
  await assert.rejects(
    bridge.invoke(resident.authorize(key, 'other', 'fixture-turn'), 'relay_context', {})
  )
  await bridge.invoke(ephemeral, 'relay_reply', { messageId: 'om_4', text: 'complete' })
  await pending
  assert.throws(() => resolve('fixture-turn'))
  await assert.rejects(bridge.invoke(ephemeral, 'relay_context', {}))
})
