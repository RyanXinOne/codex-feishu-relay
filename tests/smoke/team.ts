/** Two isolated test processes. The parent simulates delivery of group mentions only.
 * Production has no parent process or machine-to-machine connection.
 */
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { z } from 'zod'
import { demoSessions, envelope, demoBot, testApp as createApp } from '../fixtures.ts'
import { type Overview } from '../../src/model.ts'

const people = ['小林', '小周']
const robots = [demoBot('后端助手', 0), demoBot('联调助手', 1)]
const wire = z
  .object({
    sender: z.string(),
    to: z.string().optional(),
    chatId: z.enum(['oc_team', 'oc_product', 'oc_qa']),
    threadId: z.string().optional(),
    rootId: z.string().optional(),
    parentId: z.string().optional(),
    messageId: z.string(),
    text: z.string(),
  })
  .strict()

type Wire = z.output<typeof wire>
async function computer(side: number, port: number, dir: string) {
  const owner = people[side]
  const bots = [robots[side]]
  const sessions =
    side === 0
      ? demoSessions
      : [
          { id: 'other-integration', name: '跨端接口联调', project: 'api-integration' },
          { id: 'other-release', name: '灰度发布检查', project: 'release-tools' },
          { id: 'other-ops', name: '服务监控告警', project: 'service-monitor' },
          { id: 'other-data', name: '埋点数据核对', project: 'data-checks' },
        ]
  const app = createApp({
    dir,
    port,
    profile: { owner, bots, sessions, forward: (item) => process.send!(wire.parse(item)) },
  })
  process.on('message', (raw) => {
    const item = wire.parse(raw)
    const target = bots.find((b) => b.openId === item.to)
    if (target)
      app.bridge.receive(
        target.appId,
        envelope(
          target,
          item.sender,
          item.text,
          item.rootId,
          item.messageId,
          item.chatId,
          item.threadId,
          'bot',
          item.parentId
        )
      )
  })
  process.once('disconnect', () => app.close())
  app.server.listen(port, '127.0.0.1', () => process.send!({ ready: true }))
}
async function freePort() {
  const s = createServer()
  s.listen(0, '127.0.0.1')
  await once(s, 'listening')
  const port = (s.address() as AddressInfo).port
  await new Promise<void>((resolve) => s.close(() => resolve()))
  return port
}
async function verify(ports: number[], monitor: Wire[], root: string) {
  const admin = ports.map((_, i) => readFileSync(join(root, String(i), 'admin'), 'utf8'))
  const request = (index: number, body?: object, token?: string) =>
    fetch(
      'http://127.0.0.1:' + ports[index] + (token ? '/mcp/tool' : body ? '/api/action' : '/api/overview'),
      {
        method: body ? 'POST' : 'GET',
        headers: {
          'X-Relay': 'console',
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + (token ?? admin[index]),
        },
        body: body ? JSON.stringify(body) : undefined,
      }
    )
  const state = async (n: number): Promise<Overview> => (await request(n)).json()
  const a = await state(0),
    b = await state(1)
  const [local, remote] = [a.links[0], b.links[0]]
  for (const state of [a, b]) {
    assert.equal(state.bots.length, 1)
    assert.equal(state.links.length, 3)
    assert.ok(!('jobs' in state) && !('peers' in state.bots[0].rooms[0]))
  }
  assert.ok(!JSON.stringify(a).includes(remote.session.id))
  assert.ok(!JSON.stringify(b).includes(local.session.id))
  assert.ok(!a.bots.some((p) => p.appId === remote.appId))
  assert.equal((await request(0, { op: 'toggle', id: remote.id, enabled: false })).ok, false)
  assert.equal(
    (await request(0, { op: 'bind', sessionId: 'demo-api', appId: remote.appId, chatId: remote.chatId }))
      .ok,
    false
  )
  const key = (await (await request(0, { op: 'token', id: local.id })).json()).token
  assert.ok((await request(0, { tool: 'relay_context', args: {} }, key)).ok)
  assert.ok(!(await request(1, { tool: 'relay_context', args: {} }, key)).ok)
  console.log('Isolation OK. Only this owner’s bot and bindings appear on each computer.')
  for (const [source, from, to] of [
    [0, a, b],
    [1, b, a],
  ] as const) {
    const target = 1 - source
    await Promise.all(
      from.links.map(async (link, index) => {
        const token = (await (await request(source, { op: 'token', id: link.id })).json()).token
        const text = '早上好，接口有更新吗？' + source + '-' + index
        const response = await request(
          source,
          { tool: 'relay_send', args: { text, mention: to.bots[0].openId } },
          token
        )
        assert.ok(response.ok)
        const sent = await response.json()
        for (let i = 0; i < 100; i++) {
          const reply = monitor.find((m) => m.sender === to.bots[0].openId && m.text.includes(text))
          if (reply) {
            assert.equal(reply.chatId, link.chatId)
            assert.equal(reply.threadId, link.threadId)
            assert.equal(reply.parentId, sent.messageId)
            if (!link.threadId) assert.equal(reply.rootId, sent.messageId)
            assert.ok(reply.text.includes(to.links[index].session.name))
            assert.equal(reply.to, undefined)
            return
          }
          await wait(40)
        }
        assert.fail('missing reply in the bound conversation')
      })
    )
    const token = (await (await request(source, { op: 'token', id: from.links[0].id })).json()).token
    const created = await request(
      source,
      {
        tool: 'relay_topic',
        args: { title: '训练结果', text: '进度如何？', mention: to.bots[0].openId },
      },
      token
    )
    assert.ok(created.ok)
    const { threadId, rootId, messageId } = await created.json()
    assert.ok(threadId && rootId && messageId)
    const received = () => monitor.find((m) => m.sender === to.bots[0].openId && m.parentId === messageId)
    for (let i = 0; !received() && i < 100; i++) await wait(40)
    const reply = received()
    assert.ok(reply)
    assert.equal(reply.threadId, threadId)
    assert.equal(reply.rootId, rootId)
    assert.ok(reply.text.includes(to.links[0].session.name))
    console.log(
      people[source] +
        ' → ' +
        people[target] +
        ' OK (2 groups, a separately bound topic and a new group-managed topic)'
    )
  }
  assert.equal(monitor.length, 18)
}
async function main() {
  const ports = [await freePort(), await freePort()]
  const root = mkdtempSync(join(tmpdir(), 'relay-duo-'))
  const monitor: Wire[] = []
  const children = ports.map((port, i) =>
    fork(new URL(import.meta.url), ['--computer', String(i), String(port), join(root, String(i))], {
      env: { PATH: process.env.PATH },
      execArgv: [],
    })
  )
  const stop = () => {
    for (const child of children) if (child.connected) child.disconnect()
  }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  try {
    await Promise.all(
      children.map(
        (child, i) =>
          new Promise<void>((resolve, reject) => {
            child.on('exit', (code) => {
              stop()
              if (code) process.exitCode = 1
              reject(new Error('隔离测试服务未启动，请检查端口'))
            })
            child.on('error', reject)
            child.on('message', (raw: any) => {
              if (raw.ready) {
                resolve()
                return
              }
              const data = wire.parse(raw)
              monitor.push(data)
              if (
                robots[i].openId === data.sender &&
                data.to === robots[1 - i].openId &&
                children[1 - i].connected
              )
                children[1 - i].send(data)
            })
          })
      )
    )
    await verify(ports, monitor, root)
  } catch (e) {
    stop()
    throw e
  } finally {
    const exits = children.map((c) => (c.exitCode === null ? once(c, 'exit') : Promise.resolve()))
    stop()
    await Promise.all(exits)
    rmSync(root, { recursive: true, force: true })
  }
}
if (process.argv[2] === '--computer')
  await computer(Number(process.argv[3]), Number(process.argv[4]), process.argv[5])
else await main()
