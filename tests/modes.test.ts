import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createServer, type AddressInfo } from 'node:net'
import { setImmediate as tick } from 'node:timers/promises'
import { demoBots, envelope, testApp, type Demo } from './fixtures.ts'
import { Problem } from '../src/model.ts'
import type { Run } from '../src/core/bridge.ts'

const enable = { op: 'deliveryMode', mode: 'resident' }
const disable = { op: 'deliveryMode', mode: 'onDemand' }

async function fixture(t: TestContext, run: Run = async () => 'classic') {
  const dir = mkdtempSync(join(tmpdir(), 'relay-mode-'))
  const probe = createServer()
  probe.listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address() as AddressInfo
  await new Promise<void>((done) => probe.close(() => done()))
  const open = async () => {
    const app = testApp({ port, dir, run })
    let owned: string[] = []
    app.engine.sync = (ds) => {
      owned = ds.map((d) => d.link.id)
    }
    app.engine.run = async () => 'resident'
    app.server.listen(port, '127.0.0.1')
    await once(app.server, 'listening')
    const close = async () => {
      if (!app.server.listening) return
      const done = once(app.server, 'close')
      app.close()
      await done
      app.bridge.store.db.close()
    }
    const admin = readFileSync(app.adminFile, 'utf8')
    const request = async (body?: object, key = admin) => {
      const response = await fetch(
        'http://127.0.0.1:' + port + (body ? '/api/action' : '/api/overview'),
        {
          method: body ? 'POST' : 'GET',
          headers: {
            // The next request can follow an immediate restart on this same port.
            // Do not reuse a keep-alive connection to the previous test server.
            Connection: 'close',
            'X-Relay': 'console',
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + key,
          },
          body: body ? JSON.stringify(body) : undefined,
        }
      )
      return response.json()
    }
    const send = (id = 'om_hello') =>
      app.bridge.receive(demoBots[0].appId, envelope(demoBots[0], 'ou_sender', 'test', undefined, id))
    return { ...app, request, send, owned: () => owned, close }
  }
  let current = await open()
  t.after(async () => {
    await current.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return {
    app: current,
    restart: async () => {
      await current.close()
      current = await open()
      return current
    },
  }
}

test('mode is local, opt-in, authenticated and durable without re-enabling paused bindings or changing access', async (t) => {
  const { app, restart } = await fixture(t)
  const [a, b, c] = app.bridge.store.links()
  app.bridge.change(b.id, false)
  app.bridge.setAccess(a.id, 'full')
  const original = app.bridge.store.links()
  assert.ok((await app.request(enable, 'wrong')).error)
  assert.ok((await app.request({ ...enable, mode: 'other' })).error)
  assert.ok((await app.request({ ...enable, id: a.id })).error)
  assert.equal((await app.request()).deliveryMode, 'onDemand')
  assert.deepEqual(app.owned(), [])
  assert.equal(await app.send(), 'classic')
  assert.ok((await app.request(enable)).ok)
  assert.deepEqual(app.owned(), [a.id, c.id])
  const second = await restart()
  assert.equal((await second.request()).deliveryMode, 'resident')
  assert.equal((await second.request()).desktopQueue, false)
  assert.deepEqual(second.owned(), [a.id, c.id])
  assert.deepEqual(second.bridge.store.links(), original)
  assert.equal(await second.send('om_again'), 'resident')
  assert.ok((await second.request(disable)).ok)
  const third = await restart()
  assert.equal((await third.request()).deliveryMode, 'onDemand')
  assert.deepEqual(third.owned(), [])
  assert.deepEqual(third.bridge.store.links(), original)
})

test('a queued mention stays addressable without replay across the mode change', async (t) => {
  let submitted = 0
  const { app } = await fixture(t, async (_c, _t, _i, _s, _r, external) => {
    submitted++
    external('queue')
    return ''
  })
  const link = app.bridge.store.links()[0]
  const key = readFileSync(app.desktopKeyFile, 'utf8')
  const posts: string[] = []
  const transport = app.bridge.transport as Demo
  transport.forward = (p) => posts.push(p.text)
  await app.send()
  assert.equal((await app.request()).takeover[link.id].state, 'queued')
  assert.match((await app.request(enable)).error, /待回信/)
  assert.ok((await app.request({ ...enable, acceptQueued: true })).ok)
  assert.equal(submitted, 1)
  assert.deepEqual(posts, [])
  await app.bridge.invoke(
    key,
    'relay_reply',
    { messageId: 'om_hello', text: 'complete' },
    link.session.id
  )
  assert.deepEqual(posts, ['complete'])
  assert.deepEqual((await app.request()).awaitingReply, [])
  assert.equal(await app.send('om_next'), 'resident')
  assert.equal(submitted, 1)
})

test('on-demand submissions and pending answers block switching before any ownership changes', async (t) => {
  const done = Promise.withResolvers<string>()
  const { app } = await fixture(t, async () => done.promise)
  const active = app.send()
  assert.match((await app.request(enable)).error, /正在工作/)
  done.resolve('done')
  await active
  const signal = new AbortController()
  const pending = app.bridge.questions.ask(
    app.bridge.store.links()[0].id,
    { text: 'which?', approval: true },
    signal.signal,
    async () => 'om_ask',
    async () => {}
  )
  await tick()
  assert.match((await app.request(enable)).error, /审批/)
  assert.deepEqual(app.owned(), [])
  signal.abort()
  await pending
  assert.ok((await app.request(enable)).ok)
})

for (const success of [true, false]) {
  test(
    'mentions during release are delivered once after ' + (success ? 'commit' : 'rollback'),
    async (t) => {
      const calls: string[] = []
      const { app } = await fixture(t, async () => {
        calls.push('classic')
        return 'classic'
      })
      app.engine.run = async () => {
        calls.push('resident')
        return 'resident'
      }
      const releasing = Promise.withResolvers<void>()
      const gate = Promise.withResolvers<void>()
      app.engine.deactivate = async () => {
        releasing.resolve()
        await gate.promise
        if (!success) throw new Problem('failed to release')
      }
      await app.request(enable)
      const changed = app.request(disable)
      await releasing.promise
      const message = app.send()
      await tick()
      assert.ok((await app.request(enable)).error)
      assert.ok((await app.request({ op: 'retry', id: app.bridge.store.links()[0].id })).error)
      assert.deepEqual(calls, [])
      gate.resolve()
      assert.equal(!!(await changed).ok, success)
      assert.equal(await message, success ? 'classic' : 'resident')
      assert.deepEqual(calls, [success ? 'classic' : 'resident'])
      assert.equal(app.bridge.store.deliveryMode(), success ? 'onDemand' : 'resident')
    }
  )
}
