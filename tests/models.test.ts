import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SessionModels } from '../src/codex/models.ts'

function reader(lookup: (id: string) => unknown) {
  return {
    closed: false,
    calls: [] as [string, Record<string, unknown>][],
    async init() {},
    async call<T>(method: string, params: Record<string, unknown>) {
      this.calls.push([method, params])
      return { thread: await lookup(String(params.threadId)) } as T
    },
    close() {
      this.closed = true
    },
  }
}

test('dashboard reads only bound thread metadata and follows changes without cache or writer locks', async () => {
  let effort = 'medium'
  const rpc = reader((id) => ({
    id,
    model: id === 'a' ? 'model-one' : 'model-two',
    reasoningEffort: id === 'a' ? effort : 'custom',
    preview: 'private',
    cwd: '/private',
  }))
  let count = 0
  const models = new SessionModels(() => {
    count++
    return rpc
  })
  try {
    await models.read([])
    assert.equal(count, 0)
    const results = await models.read(['a', 'b', 'a'])
    assert.deepEqual(results.get('a'), { model: 'model-one', reasoningEffort: 'medium' })
    assert.deepEqual(results.get('b'), { model: 'model-two', reasoningEffort: 'custom' })
    effort = 'max'
    const next = await models.read(['a'])
    assert.equal(next.size, 1)
    assert.equal(next.get('a')?.reasoningEffort, 'max')
    assert.equal(count, 1)
    assert.deepEqual(
      rpc.calls,
      ['a', 'b', 'a'].map((threadId) => ['thread/read', { threadId, includeTurns: false }])
    )
  } finally {
    models.close()
  }
  assert.equal(rpc.closed, true)
})

test('missing settings, failed and mismatched reads cannot substitute another thread or global defaults', async () => {
  const rpc = reader((id) => {
    if (id === 'missing') throw new Error('not found')
    if (id === 'partial') return { id, model: 'known', reasoningEffort: null }
    if (id === 'other') return { id: 'partial', model: 'wrong' }
    if (id === 'temporary') return { id, ephemeral: true, model: 'ignore' }
    return { id, model: ' ', reasoningEffort: 'none' }
  })
  const models = new SessionModels(() => rpc)
  try {
    const result = await models.read(['partial', 'other', 'temporary', 'missing', 'blank'])
    assert.equal(result.size, 2)
    assert.deepEqual(result.get('partial'), { model: 'known', reasoningEffort: undefined })
    assert.deepEqual(result.get('blank'), { model: undefined, reasoningEffort: 'none' })
  } finally {
    models.close()
  }
})

test('read-only client recovers after startup failure and releases the idle connection', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const first = reader(() => null)
  first.init = async () => {
    throw new Error('offline')
  }
  const second = reader((id) => ({ id, model: 'online' }))
  const models = new SessionModels(() => (first.closed ? second : first))
  assert.equal((await models.read(['a'])).size, 0)
  assert.equal(first.closed, true)
  assert.equal((await models.read(['a'])).get('a')?.model, 'online')
  t.mock.timers.tick(14000)
  assert.equal(second.closed, false)
  await models.read(['a'])
  t.mock.timers.tick(15001)
  assert.equal(second.closed, true)
})

test('one slow read cannot hold up the console or hide a successful binding', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const stalled = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const rpc = reader((id) => {
    if (id === 'fast') return { id, model: 'known' }
    started.resolve()
    return stalled.promise
  })
  rpc.close = () => {
    rpc.closed = true
    stalled.reject(new Error('disconnected'))
  }
  const models = new SessionModels(() => rpc)
  const pending = models.read(['slow', 'fast'])
  await started.promise
  t.mock.timers.tick(2001)
  const result = await pending
  assert.equal(rpc.closed, true)
  assert.equal(result.size, 1)
  assert.equal(result.get('fast')?.model, 'known')
})
