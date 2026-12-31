/** A shared Relay process and a separate, disposable desktop writer. No real home, account or messages. */
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { Rpc, runner } from '../../src/codex/runtime.ts'
import { Resident } from '../../src/codex/resident.ts'
import { inspectWriter, WriterControl } from '../../src/codex/writer.ts'
import { demoBots, demoSessions, demoTopics, envelope, testApp, type WireMessage } from '../fixtures.ts'

const home = mkdtempSync(join(tmpdir(), 'relay-resident-test-'))
const env = {
  HOME: home,
  CODEX_HOME: home,
  PATH: process.env.PATH,
  RELAY_CODEX_BIN: process.env.RELAY_CODEX_BIN || 'codex',
}
const binary = process.argv.includes('--desktop')
  ? process.env.RELAY_DESKTOP_CODEX_BIN ||
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'
  : env.RELAY_CODEX_BIN
async function listen(s: Server) {
  s.listen(0, '127.0.0.1')
  await once(s, 'listening')
  return (s.address() as AddressInfo).port
}
async function until(f: () => boolean, desc: string) {
  for (let n = 0; n < 360; n++) {
    if (f()) return
    await wait(40)
  }
  throw Error('Timeout: ' + desc)
}
let count = 0
const gated = new Set<string>()
const release = Promise.withResolvers<void>()
const observed: string[][] = []
const model = createServer(async (req, res) => {
  if (!req.url?.endsWith('/responses')) {
    res.writeHead(404)
    res.end()
    return
  }
  const parts: Buffer[] = []
  for await (const part of req) parts.push(part)
  const input = JSON.parse(Buffer.concat(parts).toString()).input
  const mentions = input
    .filter((x: any) => x.role === 'user')
    .flatMap((x: any) => x.content)
    .flatMap((x: any) => {
      try {
        return JSON.parse(x.text).replyTo?.messageId ?? []
      } catch {
        return []
      }
    })
  const last: string | undefined = mentions.at(-1)
  observed.push(mentions)
  const i = ++count
  if (last?.startsWith('om_gate') && !gated.has(last)) {
    gated.add(last)
    await release.promise
  }
  const answer = input.at(-1)?.type === 'function_call_output'
  const item =
    last && !answer
      ? {
          id: 'fc_' + i,
          type: 'function_call',
          call_id: 'call_' + i,
          status: 'completed',
          namespace: 'mcp__relay',
          name: last === 'om_ask' ? 'relay_ask' : 'relay_reply',
          arguments: JSON.stringify(
            last === 'om_ask'
              ? { messageId: last, question: '选哪个环境？' }
              : {
                  messageId: last,
                  text: 'reply ' + last,
                  mention: 'sender',
                  ...(last === 'om_more0' && { target: 'group' }),
                  ...(last === 'om_next' && { target: 'topic', threadId: 'omt_inherited' }),
                }
          ),
        }
      : {
          id: 'msg_' + i,
          type: 'message',
          role: 'assistant',
          status: 'completed',
          phase: 'final_answer',
          content: [{ type: 'output_text', text: 'local fixture', annotations: [] }],
        }
  const reply = {
    id: 'resp_' + i,
    model: 'gpt-5',
    created_at: Math.floor(Date.now() / 1000),
    object: 'response',
  }
  const send = (type: string, d: object) =>
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...d }) + '\n\n')
  res.setHeader('content-type', 'text/event-stream')
  send('response.created', { response: { ...reply, status: 'in_progress', output: [] } })
  if (item.type === 'function_call')
    send('response.output_item.added', {
      output_index: 0,
      item: { ...item, arguments: '', status: 'in_progress' },
    })
  send('response.output_item.done', { output_index: 0, item })
  send('response.completed', {
    response: {
      ...reply,
      status: 'completed',
      output: [item],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    },
  })
  res.end()
})
const base = await listen(model)
writeFileSync(
  join(home, 'config.toml'),
  [
    'model="gpt-5"',
    'model_provider="fixture"',
    '[model_providers.fixture]',
    'name="isolated"',
    'base_url="http://127.0.0.1:' + base + '/v1"',
    'wire_api="responses"',
    'request_max_retries=0',
    'stream_max_retries=0',
  ].join('\n')
)
const tmp = createServer(),
  port = await listen(tmp)
await new Promise<void>((resolve) => tmp.close(() => resolve()))
const desktop = new Rpc({ ...env, RELAY_CODEX_BIN: binary })
const reader = new Rpc(env)
const resident = new Resident(port, env, 800)
let app: ReturnType<typeof testApp> | undefined
try {
  await desktop.init(true)
  await reader.init(true)
  const ids: string[] = []
  for (let i = 0; i < 3; i++) {
    const threadId = (
      await desktop.call('thread/start', { cwd: home, config: { thread_unload_delay_secs: 0 } })
    ).thread.id
    const done = Promise.withResolvers<void>()
    desktop.onEvent = (f) => {
      if (f.method === 'turn/completed' && f.params.threadId === threadId) done.resolve()
    }
    await desktop.call('turn/start', { threadId, input: [{ type: 'text', text: 'test seed' }] })
    await Promise.race([
      done.promise,
      wait(10000, undefined, { ref: false }).then(() => {
        throw Error('missing seed')
      }),
    ])
    ids.push(threadId)
  }
  await desktop.call('thread/unsubscribe', { threadId: ids[1] })
  const posts: WireMessage[] = []
  const writers = new WriterControl(
    (id) => inspectWriter(id, home),
    (pid) => {
      // Even if process detection regresses, this test can only end its own fixture.
      assert.equal(pid, desktop.child!.pid)
      desktop.child!.kill('SIGKILL')
    }
  )
  app = testApp({
    port,
    dir: join(home, 'data'),
    resident,
    run: runner(port, env),
    writers,
    profile: {
      owner: 'local test',
      bots: [demoBots[0]],
      sessions: ids.map((id, i) => ({ ...demoSessions[i], id })),
      forward: (p) => posts.push(p),
    },
  })
  const { bridge } = app
  const links = bridge.store.links()
  const admin = readFileSync(app.adminFile, 'utf8')
  const request = async (body?: object) => {
    const response = await fetch('http://127.0.0.1:' + port + (body ? '/api/action' : '/api/overview'), {
      method: body ? 'POST' : 'GET',
      headers: {
        'X-Relay': 'console',
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + admin,
      },
      body: body ? JSON.stringify(body) : undefined,
    })
    return response.json()
  }
  app.server.listen(port, '127.0.0.1')
  await once(app.server, 'listening')
  const state = (i: number) => resident.status(bridge.store.link(links[i].id) ?? links[i]).state
  const allOwned = () => until(() => links.every((_, i) => state(i) === 'owned'), 'all owned')
  const send = (i: number, id: string, inherited = false) =>
    bridge.receive(
      links[i].appId,
      envelope(
        demoBots[0],
        'ou_' + i,
        id,
        inherited ? 'om_inherited' : i === 2 ? demoTopics[0].rootId : undefined,
        id,
        links[i].chatId,
        inherited ? 'omt_inherited' : links[i].threadId,
        'bot'
      )
    )
  const change = (mode: string) => request({ op: 'deliveryMode', mode })
  const initial = await request()
  assert.equal(initial.deliveryMode, 'onDemand')
  assert.ok(links.every((l) => initial.takeover[l.id].state === 'onDemand'))
  assert.equal(resident.pid, undefined)
  assert.ok((await request({ op: 'inspectWriter', id: links[0].id })).error)
  assert.ok((await change('resident')).ok)
  await until(
    () => state(0) === 'waiting' && state(1) === 'owned' && state(2) === 'waiting',
    'initial ownership'
  )
  const overview = await request()
  assert.equal(overview.takeover[links[0].id].state, 'waiting')
  await send(0, 'om_blocked')
  assert.match(posts.at(-1)?.text ?? '', /未执行/)
  assert.deepEqual((await desktop.call('thread/queue/list', { threadId: ids[0] })).data, [])
  const id = links[0].id
  assert.ok((await request({ op: 'stopWriter', id, pid: desktop.child?.pid, confirm: true })).error)
  if (process.platform === 'darwin') {
    const old = await request({ op: 'inspectWriter', id })
    assert.equal(old.threads, 2, old.error)
    assert.equal(old.pid, desktop.child!.pid)
    await desktop.call('thread/unsubscribe', { threadId: ids[2] })
    await until(() => state(2) === 'owned', 'released second desktop lock')
    assert.ok((await request({ op: 'stopWriter', id, ticket: old.ticket, confirm: true })).error)
    const verified = await request({ op: 'inspectWriter', id })
    assert.equal(verified.threads, 1, verified.error)
    const end = once(desktop.child!, 'exit')
    assert.ok((await request({ op: 'stopWriter', id, ticket: verified.ticket, confirm: true })).ok)
    assert.equal((await end)[1], 'SIGKILL')
  } else desktop.close()
  await allOwned()
  const serverPid = resident.pid
  console.log('Initial conflict, no queue, automatic retry and manual handoff OK')
  const steered = new Set<string>()
  const ownedRun = resident.run
  resident.run = (c, k, i, s, ready, h, q) =>
    ownedRun(
      c,
      k,
      i,
      s,
      (steer) =>
        ready(async (follow) => {
          const accepted = await steer(follow)
          if (accepted) steered.add(follow.message.messageId)
          return accepted
        }),
      h,
      q
    )
  const first = links.map((_, i) => send(i, 'om_gate' + i))
  await until(() => gated.size === 3, 'three active turns')
  assert.match((await change('onDemand')).error, /正在工作/)
  assert.equal((await request()).deliveryMode, 'resident')
  const follow = links.map((_, i) => send(i, 'om_more' + i, i === 0))
  await until(() => steered.size === 3, 'three native steers')
  release.resolve()
  await Promise.all([...first, ...follow])
  assert.equal(resident.pid, serverPid)
  for (const [i, link] of links.entries()) {
    assert.equal(bridge.errors.get(link.id), undefined)
    assert.ok(observed.some((b) => b.includes('om_gate' + i) && b.includes('om_more' + i)))
    const post = posts.find((p) => p.text === 'reply om_more' + i)
    assert.equal(post?.to, 'ou_' + i)
    assert.equal(post?.threadId, link.threadId)
    if (i === 0) assert.equal(post?.parentId, undefined)
    assert.equal(post?.chatId, link.chatId)
    const turns = await reader.call('thread/turns/list', { threadId: ids[i], itemsView: 'notLoaded' })
    assert.equal(turns.data.length, 2)
  }
  console.log(
    'One App Server, native steers and MCP target overrides between an inherited topic and the group OK'
  )
  await send(0, 'om_next')
  assert.equal(posts.at(-1)?.text, 'reply om_next')
  assert.equal(posts.at(-1)?.threadId, 'omt_inherited')
  assert.equal(posts.at(-1)?.rootId, 'om_inherited')
  const question = send(2, 'om_ask')
  await until(() => bridge.questions.state(links[2].id) === 'answer', 'ask')
  assert.match((await change('onDemand')).error, /等待回答/)
  bridge.change(links[2].id, false)
  assert.equal(state(2), 'releasing')
  assert.throws(() => bridge.setAccess(links[2].id, 'full'), /正在工作/)
  assert.throws(() => bridge.setDefaultAccess('full'), /正在工作/)
  await send(2, 'om_answer')
  await question
  await until(() => state(2) === 'paused', 'pause and release')
  assert.equal(send(2, 'om_paused'), undefined)
  const params = { threadId: ids[2], excludeTurns: true, config: { thread_unload_delay_secs: 0 } }
  await reader.call('thread/resume', params)
  await assert.rejects(reader.call('thread/resume', { ...params, threadId: ids[1] }), /正在使用/)
  bridge.change(links[2].id, true)
  await until(() => state(2) === 'waiting', 'blocked after enable')
  await reader.call('thread/unsubscribe', { threadId: ids[2] })
  await allOwned()
  assert.equal(resident.pid, serverPid)
  console.log('Later turn, in-flight question during pause, selective release and reacquisition OK')
  bridge.setAccess(links[1].id, 'full')
  await allOwned()
  await send(1, 'om_full')
  assert.equal(posts.at(-1)?.text, 'reply om_full')
  bridge.setAccess(links[1].id)
  await allOwned()
  assert.equal(resident.pid, serverPid)
  console.log('Mixed workspace and full-access bindings, subscription reload on the same server OK')
  assert.ok(serverPid)
  process.kill(serverPid, 'SIGTERM')
  await until(() => !!resident.pid && resident.pid !== serverPid, 'resident restart')
  await allOwned()
  await send(1, 'om_restored')
  assert.equal(posts.at(-1)?.text, 'reply om_restored')
  console.log('Crash recovery and fresh MCP credentials OK')
  assert.ok((await change('onDemand')).ok)
  assert.equal(resident.pid, undefined)
  assert.equal((await request()).deliveryMode, 'onDemand')
  for (const threadId of ids) await reader.call('thread/resume', { ...params, threadId })
  for (const threadId of ids) await reader.call('thread/unsubscribe', { threadId })
  await send(1, 'om_classic', true)
  assert.equal(posts.at(-1)?.text, 'reply om_classic')
  assert.equal(posts.at(-1)?.threadId, 'omt_inherited')
  assert.equal(posts.at(-1)?.rootId, 'om_inherited')
  assert.equal(resident.pid, undefined)
  assert.ok((await change('resident')).ok)
  await allOwned()
  assert.ok((await change('onDemand')).ok)
  assert.equal(resident.pid, undefined)
  console.log(
    'Default on-demand, global opt-in, busy guard, full release, rc.4 delivery and reactivation OK'
  )
} catch (e) {
  console.error(app?.bridge.store.links().map((l) => [resident.status(l), app?.bridge.errors.get(l.id)]))
  throw e
} finally {
  release.resolve()
  app?.close()
  resident.close()
  desktop.close()
  reader.close()
  model.closeAllConnections()
  model.close()
  await wait(300)
  rmSync(home, { recursive: true, force: true })
}
