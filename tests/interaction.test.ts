import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { Bridge, type Run } from '../src/core/bridge.ts'
import { Demo, demoBots, demoSessions, demoTopics, envelope, type WireMessage } from './fixtures.ts'
import { Store, ticket } from '../src/core/store.ts'
import { NativeTurn } from '../src/codex/native.ts'
import { Questions, type Interaction } from '../src/core/questions.ts'
import { reviewerFor } from '../src/codex/runtime.ts'
import { parseIntent, type Intent, type Interpret } from '../src/codex/intent.ts'

const bot = demoBots[0]
const topic = demoTopics[0]
const app = bot.appId
const base = { threadId: 'thread1', turnId: 'turn1', itemId: 'item1' }
const approval = 'item/commandExecution/requestApproval'
const input = 'item/tool/requestUserInput'
function setup(run: Run) {
  const demo = new Demo(),
    posts: WireMessage[] = []
  const key = ticket()
  const bridge = new Bridge(new Store(':memory:'), [bot], demo, run, key)
  demo.bridge = bridge
  demo.forward = (message) => posts.push(message)
  const link = bridge.bind(app, 'oc_product', demoSessions[0], { threadId: topic.threadId })
  const other = bridge.bind(app, 'oc_team', demoSessions[1])
  const send = (text: string, sender = 'user', from = 'ou_other', id?: string) => {
    return bridge.receive(
      app,
      envelope(bot, from, text, topic.rootId, id, 'oc_product', topic.threadId, sender)
    )
  }
  const quote = (post: WireMessage, text: string, sender = 'user', from = 'ou_other') =>
    bridge.receive(
      app,
      envelope(
        bot,
        from,
        text,
        post.rootId,
        undefined,
        post.chatId,
        post.threadId,
        sender,
        post.messageId
      )
    )
  return { bridge, key, link, other, send, posts, quote }
}
function nativeRunner(fn: (client: NativeTurn) => Promise<void>, interpret?: Interpret): Run {
  return async (_c, _t, invoke, signal, _ready, _external, dialog) => {
    const client = new NativeTurn('thread1', 'turn1', dialog!, signal, interpret)
    try {
      await fn(client)
      await invoke('relay_reply', { text: '继续工作', mention: 'sender' })
      return '完成'
    } finally {
      await client.close()
    }
  }
}
function waitingApproval(interpret: Interpret) {
  let result: unknown
  const env = setup(
    nativeRunner(async (client) => {
      result = await client.handle({
        id: 'natural',
        method: approval,
        params: { ...base, command: 'echo check', cwd: '/tmp/test' },
      })
    }, interpret)
  )
  return { ...env, work: env.send('帮我验证', 'app', 'ou_author'), result: () => result }
}

test('only a structured decision covering the entire reply can grant or decline', () => {
  const reply = '可以，但只读，不要改文件'
  const parse = (data: unknown) => parseIntent(JSON.stringify(data), reply)
  assert.equal(parse({ intent: 'clarify', evidence: '' }), 'clarify')
  assert.equal(parse({ intent: 'other', evidence: '' }), 'other')
  for (const intent of ['approve', 'decline']) {
    assert.throws(() => parse({ intent, evidence: '可以' }))
    assert.throws(() => parse({ intent, evidence: reply, extra: true }))
    assert.throws(() => parse({ intent }))
  }
  assert.throws(() => parse({ intent: 'yes', evidence: reply }))
  assert.throws(() => parseIntent('批准', reply))
  assert.equal(parseIntent('{"intent":"approve","evidence":"可以，继续吧"}', '可以，继续吧'), 'approve')
})

test('natural approval uses only the operation and the human reply in the correct topic', async (t) => {
  const inputs: string[][] = []
  const { bridge, posts, link, quote, send, work, result } = waitingApproval(async (operation, reply) => {
    inputs.push([operation, reply])
    return 'approve'
  })
  t.after(() => bridge.close())
  await tick()
  assert.equal(quote(posts[0], '可以，继续吧', 'app', 'ou_other'), undefined)
  assert.equal(quote(posts[0], '可以，继续吧', 'user', ''), undefined)
  const stale = envelope(
    bot,
    'ou_colleague',
    '可以，继续吧',
    topic.rootId,
    undefined,
    'oc_product',
    topic.threadId
  )
  stale.message.create_time = String(Date.now() - 10000)
  assert.equal(bridge.receive(app, stale), undefined)
  const bare = envelope(
    bot,
    'ou_colleague',
    '可以，继续吧',
    topic.rootId,
    undefined,
    'oc_product',
    topic.threadId
  )
  bare.message.mentions = []
  assert.equal(bridge.receive(app, bare), undefined)
  assert.equal(bridge.questions.state(link.id), 'approval')
  assert.equal(inputs.length, 0)
  await send('可以，继续吧', 'user', 'ou_colleague')
  assert.equal(await work, '完成')
  assert.deepEqual(result(), { decision: 'accept' })
  assert.equal(inputs.length, 1)
  assert.ok(posts[0].text.includes(inputs[0][0]))
  assert.match(inputs[0][0], /echo check/)
  assert.doesNotMatch(inputs[0][0], /帮我验证|ou_author/)
  assert.equal(inputs[0][1], '可以，继续吧')
})

test('a clarification @s the actual respondent and quoting it resolves the original request', async (t) => {
  const { bridge, posts, link, quote, send, work, result } = waitingApproval(async (_, reply) =>
    reply === '可以吗？' ? 'clarify' : 'decline'
  )
  t.after(() => bridge.close())
  await tick()
  await send('可以吗？', 'user', 'ou_colleague')
  assert.equal(bridge.questions.state(link.id), 'approval')
  assert.equal(posts[1].threadId, topic.threadId)
  assert.equal(posts[1].to, 'ou_colleague')
  assert.match(posts[1].text, /尚未授权/)
  await quote(posts[1], '先别执行了')
  assert.equal(await work, '完成')
  assert.deepEqual(result(), { decision: 'decline' })
})

test('a failed interpretation or sensitive reply keeps the request pending, exact decisions stay local', async (t) => {
  let calls = 0
  const { bridge, posts, link, send, work, result } = waitingApproval(async () => {
    calls++
    throw new Error('private provider error')
  })
  t.after(() => bridge.close())
  await tick()
  await send('需要密码吗？')
  assert.equal(calls, 0)
  await send('请继续')
  assert.equal(bridge.questions.state(link.id), 'approval')
  assert.match(posts[2].text, /尚未授权/)
  assert.doesNotMatch(posts.map((m) => m.text).join(' '), /密码|private provider error/)
  await send('拒绝')
  assert.equal(await work, '完成')
  assert.equal(calls, 1)
  assert.deepEqual(result(), { decision: 'decline' })
})

test('a later instruction or pause cancels a pending positive interpretation before it can grant', async (t) => {
  for (const pause of [false, true]) {
    const earlier = Promise.withResolvers<Intent>()
    const observed: AbortSignal[] = []
    const { bridge, link, send, work, result } = waitingApproval(async (_, reply, signal) => {
      observed.push(signal)
      return reply === '先别执行了' ? 'decline' : earlier.promise
    })
    t.after(() => bridge.close())
    await tick()
    const late = send('可以，继续吧')
    assert.equal(observed[0].aborted, false)
    if (pause) bridge.change(link.id, false)
    else await send('先别执行了')
    assert.equal(observed[0].aborted, true)
    earlier.resolve('approve')
    await late
    await work
    assert.deepEqual(result(), { decision: 'decline' })
    assert.equal(bridge.questions.state(link.id), undefined)
  }
})

test('a delayed group approval cannot supersede a newer stop that is still being interpreted', async (t) => {
  const pending = Promise.withResolvers<Intent>()
  const interpreted: string[] = []
  let result: unknown
  const { bridge, other } = setup(
    nativeRunner(
      async (client) => {
        result = await client.handle({
          id: 'group',
          method: approval,
          params: { ...base, command: 'echo check' },
        })
      },
      async (_, reply) => {
        interpreted.push(reply)
        return pending.promise
      }
    )
  )
  t.after(() => bridge.close())
  const work = bridge.receive(app, envelope(bot, 'ou_author', '请检查'))
  await tick()
  const created = Date.now()
  const send = (text: string, at: number) => {
    const msg = envelope(bot, 'ou_person', text)
    msg.message.create_time = String(at)
    return bridge.receive(app, msg)
  }
  const newest = send('先缓一缓，等我回来', created + 1)
  assert.equal(send('批准', created), undefined)
  assert.equal(bridge.questions.state(other.id), 'approval')
  assert.deepEqual(interpreted, ['先缓一缓，等我回来'])
  pending.resolve('decline')
  await newest
  await work
  assert.deepEqual(result, { decision: 'decline' })
})

test('unrelated messages pass through, and a business answer cannot be inferred to grant permission', async (t) => {
  const q = new Questions()
  t.after(() => q.cancel())
  const calls: string[] = []
  const signal = new AbortController().signal
  const ask = (id: string, approval = false) =>
    q.ask(
      'binding',
      {
        text: 'test',
        approval,
        interpret: async (_, reply) => {
          calls.push(reply)
          return reply === '检查下日志' ? 'other' : 'approve'
        },
      },
      signal,
      async () => id,
      async () => {}
    )
  const receive = (value: string, parent?: string, link = 'binding', type = 'user') =>
    q.receive(
      link,
      {
        messageId: 'om_x',
        rootId: 'om_root',
        type: 'text',
        mentions: [],
        sender: { type, openId: 'ou_person' },
        content: JSON.stringify({ text: '@_user_1 ' + value }),
      },
      '@_user_1',
      parent
    )
  const first = ask('om_first', true)
  await tick()
  assert.equal(await receive('可以啊', undefined, 'elsewhere'), false)
  assert.equal(await receive('可以啊', 'om_other'), false)
  assert.equal(await receive('可以啊', undefined, 'binding', 'app'), false)
  assert.equal(await receive('检查下日志'), false)
  const business = ask('om_biz')
  assert.equal(await receive('可以啊'), true)
  assert.equal(await business, '可以啊')
  const second = ask('om_second', true)
  assert.equal(await receive('可以啊'), true)
  assert.deepEqual(calls, ['检查下日志'])
  assert.equal(await receive('可以啊', 'om_second'), true)
  assert.equal(await second, 'accept')
  assert.equal(await receive('拒绝'), true)
  assert.equal(await first, 'decline')
  assert.deepEqual(calls, ['检查下日志', '可以啊'])
})

test('default is auto-review, Feishu human review can be selected explicitly', () => {
  assert.equal(reviewerFor({}), 'auto_review')
  assert.equal(reviewerFor({ RELAY_APPROVAL_MODE: 'feishu' }), 'user')
})
test('only a human mentioning this bot in the exact topic can grant once, including a different colleague', async () => {
  let result: unknown
  const { bridge, link, posts, send, quote } = setup(
    nativeRunner(async (client) => {
      result = await client.handle({
        id: 'server1',
        method: approval,
        params: { ...base, command: 'echo example', cwd: '/tmp/project' },
      })
    })
  )
  const running = send('执行验证', 'app', 'ou_author')
  await tick()
  assert.equal(bridge.questions.state(link.id), 'approval')
  assert.equal(posts[0].threadId, topic.threadId)
  assert.equal(posts[0].to, 'ou_author')
  assert.match(posts[0].text, /echo example/)
  assert.match(posts[0].text, /直接 @ 我.*可以，继续吧.*先别执行了/)
  assert.doesNotMatch(posts[0].text, /编号|批准 [0-9A-F]{10}/)
  const decide = (sender = 'user', from = 'ou_other') => quote(posts[0], '批准', sender, from)
  assert.equal(decide('app'), undefined)
  assert.equal(decide('bot'), undefined)
  assert.equal(decide('user', ''), undefined)
  assert.equal(quote(posts[0], '同意'), undefined)
  assert.equal(quote(posts[0], '批准 明天再办'), undefined)
  assert.equal(quote(posts[0], '批准 0123456789'), undefined)
  assert.equal(send('批准', 'bot'), undefined)
  const fake = envelope(
    bot,
    'ou_new',
    '批准',
    topic.rootId,
    undefined,
    'oc_product',
    topic.threadId,
    'user',
    posts[0].messageId
  )
  fake.message.mentions = []
  assert.equal(bridge.receive(app, fake), undefined)
  assert.equal(quote({ ...posts[0], threadId: undefined, rootId: undefined }, '批准'), undefined)
  assert.equal(quote({ ...posts[0], messageId: 'om_unrelated' }, '批准'), undefined)
  assert.equal(bridge.questions.state(link.id), 'approval')
  assert.equal(decide('user', 'ou_colleague'), undefined)
  assert.equal(quote(posts[0], '拒绝'), undefined)
  assert.equal(await running, '完成')
  assert.deepEqual(result, { decision: 'accept' })
  assert.equal(posts.length, 2)
  assert.equal(bridge.questions.state(link.id), undefined)
  assert.equal(decide(), undefined)
  assert.equal(bridge.errors.size, 0)
})
test('a plain group accepts a human decision in that group, never a reply from a child topic', async () => {
  let response: unknown
  const { bridge, other, quote, posts } = setup(
    nativeRunner(async (client) => {
      response = await client.handle({
        id: 15,
        method: approval,
        params: { ...base, command: 'echo group' },
      })
    })
  )
  const running = bridge.receive(app, envelope(bot, 'ou_origin', '群里提问', undefined, 'om_question'))
  await tick()
  assert.equal(posts[0].rootId, 'om_question')
  assert.equal(posts[0].threadId, undefined)
  assert.equal(posts[0].to, 'ou_origin')
  assert.equal(quote({ ...posts[0], threadId: topic.threadId, rootId: topic.rootId }, '批准'), undefined)
  assert.equal(
    bridge.receive(
      app,
      envelope(bot, 'ou_other', '批准', undefined, undefined, 'oc_team', undefined, 'app')
    ),
    undefined
  )
  assert.equal(quote({ ...posts[0], messageId: 'om_question' }, '批准'), undefined)
  assert.equal(bridge.questions.state(other.id), 'approval')
  assert.equal(quote(posts[0], '拒绝', 'user', 'ou_another'), undefined)
  assert.equal(await running, '完成')
  assert.deepEqual(response, { decision: 'decline' })
  assert.match(posts[1].text, /拒绝/)
  assert.equal(posts[1].to, undefined)
  assert.ok(posts.every((post) => post.threadId === undefined))
})

test('an unquoted human @ can approve or decline a single group request without affecting a topic', async () => {
  for (const decision of ['批准', '拒绝']) {
    let response: unknown
    const { bridge, other, posts, send } = setup(
      nativeRunner(async (client) => {
        response = await client.handle({
          id: 'direct',
          method: approval,
          params: { ...base, command: 'echo isolated' },
        })
      })
    )
    const work = bridge.receive(app, envelope(bot, 'ou_owner', '检查'))
    await tick()
    assert.equal(bridge.questions.state(other.id), 'approval')
    assert.equal(send('批准'), undefined)
    const early = envelope(bot, 'ou_new', '批准')
    early.message.create_time = String(Date.now() - 10000)
    assert.equal(bridge.receive(app, early), undefined)
    const missing = envelope(bot, 'ou_new', '批准')
    missing.message.mentions = []
    assert.equal(bridge.receive(app, missing), undefined)
    assert.equal(
      bridge.receive(
        app,
        envelope(bot, 'ou_bot', '批准', undefined, undefined, 'oc_team', undefined, 'bot')
      ),
      undefined
    )
    assert.equal(bridge.questions.state(other.id), 'approval')
    const reply = envelope(bot, 'ou_colleague', ' ' + decision + '  ')
    assert.equal(bridge.receive(app, reply), undefined)
    assert.equal(bridge.receive(app, reply), undefined)
    assert.equal(bridge.questions.state(other.id), undefined)
    assert.equal(await work, '完成')
    assert.deepEqual(response, { decision: decision === '批准' ? 'accept' : 'decline' })
    assert.equal(posts[0].to, 'ou_owner')
    assert.ok(posts.every((post) => post.threadId === undefined))
  }
})

test('a direct group decision cannot select between concurrent approvals', async () => {
  let results: unknown[] = []
  const { bridge, posts, quote, other } = setup(
    nativeRunner(async (client) => {
      results = await Promise.all(
        [1, 2].map((i) =>
          client.handle({
            id: i,
            method: approval,
            params: { ...base, itemId: 'op' + i, command: 'echo ' + i },
          })
        )
      )
    })
  )
  const group = (text: string) => bridge.receive(app, envelope(bot, 'ou_person', text))
  const work = group('检查两项')
  await tick()
  assert.equal(group('批准'), undefined)
  assert.equal(group('拒绝'), undefined)
  await tick()
  assert.equal(posts.length, 3)
  assert.match(posts[2].text, /多条待审批/)
  assert.equal(bridge.questions.state(other.id), 'approval')
  assert.equal(quote(posts[0], '拒绝'), undefined)
  assert.equal(group('批准'), undefined)
  assert.equal(bridge.questions.state(other.id), undefined)
  assert.equal(await work, '完成')
  assert.deepEqual(results, [{ decision: 'decline' }, { decision: 'accept' }])
})

test('direct @ preserves free text and caller for Codex across group, topic, human and bot replies', async (t) => {
  const release = Promise.withResolvers<string>()
  t.after(() => {
    release.resolve('')
  })
  let turns = 0
  const { bridge, link, other, key, posts } = setup(async (_c, _k, _invoke, _signal, _r, external) => {
    turns++
    external()
    return release.promise
  })
  const group = envelope(bot, 'ou_author', '原群来信')
  const thread = envelope(
    bot,
    'ou_author',
    '原话题来信',
    topic.rootId,
    undefined,
    'oc_product',
    topic.threadId
  )
  void Promise.all([bridge.receive(app, group), bridge.receive(app, thread)])
  await tick()
  const ask = (id: string, session: string) =>
    bridge.invoke(
      key,
      'relay_ask',
      { messageId: id, question: '选哪个环境？', options: ['测试', '预发'] },
      session
    )
  const x = ask(group.message.message_id, other.session.id),
    y = ask(thread.message.message_id, link.session.id)
  await tick()
  assert.deepEqual(
    posts.map((p) => p.text),
    ['选哪个环境？\n• 测试\n• 预发', '选哪个环境？\n• 测试\n• 预发']
  )
  const words = '先不选环境，帮我看看订单为什么超时。\n还要查退款。'
  const follow = envelope(bot, 'ou_new', words)
  assert.equal(bridge.receive(app, follow), undefined)
  assert.equal(bridge.questions.state(other.id), undefined)
  assert.equal(bridge.questions.state(link.id), 'answer')
  assert.deepEqual(await x, {
    status: 'answered',
    messageId: group.message.message_id,
    answer: words,
    followUp: {
      sourceMessageId: follow.message.message_id,
      sender: { type: 'user', openId: 'ou_new' },
      shared: false,
    },
  })
  const peer = envelope(
    bot,
    'ou_peer',
    '预发',
    topic.rootId,
    undefined,
    'oc_product',
    topic.threadId,
    'app'
  )
  assert.equal(bridge.receive(app, peer), undefined)
  assert.equal(bridge.questions.state(link.id), undefined)
  assert.partialDeepStrictEqual(await y, {
    answer: '预发',
    followUp: { sender: { openId: 'ou_peer' }, shared: false },
  })
  assert.equal(turns, 2)
})

test('one follow-up can address several business questions without opening an extra turn', async (t) => {
  const release = Promise.withResolvers<string>()
  t.after(() => {
    release.resolve('')
  })
  let turns = 0
  const { bridge, link, send, posts, key } = setup(async (_c, _t, _i, _s, _r, external) => {
    turns++
    external()
    return release.promise
  })
  void send('检查', 'user', 'ou_owner', 'om_request')
  await tick()
  const answers = Promise.all(
    ['查哪个环境？', '查什么？'].map((question) =>
      bridge.invoke(key, 'relay_ask', { messageId: 'om_request', question }, link.session.id)
    )
  )
  await tick()
  const words = '查预发的订单和退款，先别发版。'
  assert.equal(send(words, 'user', 'ou_visitor', 'om_follow'), undefined)
  assert.equal(bridge.questions.state(link.id), undefined)
  for (const result of await answers)
    assert.partialDeepStrictEqual(result, {
      answer: words,
      followUp: { sourceMessageId: 'om_follow', shared: true },
    })
  assert.equal(posts.length, 2)
  assert.equal(turns, 1)
})

test('mixed business and approval requests never turn an ordinary answer into permission', async () => {
  let answer: unknown, approvalResponse: unknown
  const { bridge, other } = setup(async (c, _key, invoke, signal, _ready, _external, dialog) => {
    const client = new NativeTurn('thread1', 'turn1', dialog!, signal)
    try {
      ;[answer, approvalResponse] = await Promise.all([
        invoke('relay_ask', { messageId: c.message.messageId, question: '要检查什么？' }),
        client.handle({ id: 'ask', method: approval, params: { ...base, command: 'echo test' } }),
      ])
      return '完成'
    } finally {
      await client.close()
    }
  })
  const group = (text: string) => bridge.receive(app, envelope(bot, 'ou_other', text))
  const work = group('检查')
  await tick()
  assert.equal(group('可以，先查退款吧'), undefined)
  assert.equal(bridge.questions.state(other.id), 'approval')
  assert.equal(group('拒绝'), undefined)
  assert.equal(bridge.questions.state(other.id), undefined)
  assert.equal(await work, '完成')
  assert.partialDeepStrictEqual(answer, { answer: '可以，先查退款吧' })
  assert.deepEqual(approvalResponse, { decision: 'decline' })
})

test('root-only topic decision requires a current, single approval and a real human', async () => {
  let answer: unknown
  const { bridge, link, posts, send, quote } = setup(
    nativeRunner(async (client) => {
      answer = await client.handle({
        id: 16,
        method: approval,
        params: { ...base, command: 'echo test' },
      })
    })
  )
  const running = send('检查')
  await tick()
  const root = { ...posts[0], messageId: topic.rootId }
  const delayed = envelope(
    bot,
    'ou_human',
    '批准',
    topic.rootId,
    undefined,
    'oc_product',
    topic.threadId,
    'user',
    topic.rootId
  )
  delayed.message.create_time = String(Date.now() - 60000)
  assert.equal(bridge.receive(app, delayed), undefined)
  assert.equal(quote(root, '批准', 'app'), undefined)
  assert.equal(quote(root, '批准', 'user', ''), undefined)
  assert.equal(quote({ ...root, messageId: 'om_wrong' }, '批准'), undefined)
  assert.equal(bridge.questions.state(link.id), 'approval')
  assert.equal(quote(root, '批准', 'user', 'ou_colleague'), undefined)
  assert.equal(await running, '完成')
  assert.deepEqual(answer, { decision: 'accept' })
  assert.equal(posts.length, 2)
})

test('two pending approvals in a topic cannot be decided by guessing the reference', async () => {
  let answers: unknown[] = []
  const { bridge, link, send, quote, posts } = setup(
    nativeRunner(async (client) => {
      answers = await Promise.all(
        [1, 2].map((i) =>
          client.handle({
            id: i,
            method: approval,
            params: { ...base, itemId: 'item' + i, command: 'echo ' + i },
          })
        )
      )
    })
  )
  const running = send('需要两项权限')
  await tick()
  assert.equal(posts.length, 2)
  assert.equal(send('批准'), undefined)
  assert.equal(quote({ ...posts[0], messageId: topic.rootId }, '拒绝'), undefined)
  await tick()
  assert.equal(posts.length, 3)
  assert.match(posts[2].text, /多条待审批/)
  assert.equal(posts[2].to, undefined)
  assert.equal(bridge.questions.state(link.id), 'approval')
  assert.equal(quote(posts[1], '批准'), undefined)
  assert.equal(quote(posts[1], '拒绝'), undefined)
  assert.equal(bridge.questions.state(link.id), 'approval')
  assert.equal(send('拒绝'), undefined)
  assert.equal(await running, '完成')
  assert.deepEqual(answers, [{ decision: 'decline' }, { decision: 'accept' }])
})

test('two simultaneous relay_ask calls receive the correct answers in reverse order', async (t) => {
  const release = Promise.withResolvers<string>()
  t.after(() => {
    release.resolve('')
  })
  const { bridge, link, send, posts, key, quote } = setup(async (_c, _t, _i, _s, _r, external) => {
    external()
    return release.promise
  })
  void send('检查', 'user', 'ou_requester', 'om_first')
  await tick()
  const ask = (question: string) =>
    bridge.invoke(key, 'relay_ask', { messageId: 'om_first', question }, link.session.id)
  const a = ask('检查什么？'),
    b = ask('在哪个环境？')
  await tick()
  assert.equal(posts.length, 2)
  assert.equal(quote(posts[1], '先看预发环境', 'bot'), undefined)
  assert.equal(quote(posts[0], '订单和退款'), undefined)
  assert.deepEqual(await a, { status: 'answered', messageId: 'om_first', answer: '订单和退款' })
  assert.deepEqual(await b, { status: 'answered', messageId: 'om_first', answer: '先看预发环境' })
})

test('topic root-only answer resumes a single business question without granting any permission', async (t) => {
  const release = Promise.withResolvers<string>()
  t.after(() => {
    release.resolve('')
  })
  const { bridge, link, send, posts, key, quote } = setup(async (_c, _t, _i, _s, _r, external) => {
    external()
    return release.promise
  })
  void send('确认', 'user', 'ou_requester', 'om_topic')
  await tick()
  const answer = bridge.invoke(
    key,
    'relay_ask',
    { messageId: 'om_topic', question: '查什么？' },
    link.session.id
  )
  await tick()
  assert.equal(quote({ ...posts[0], messageId: topic.rootId }, '查订单', 'bot'), undefined)
  assert.partialDeepStrictEqual(await answer, {
    status: 'answered',
    messageId: 'om_topic',
    answer: '查订单',
    followUp: { shared: false },
  })
})

test('a peer Relay quotes the right Feishu question in a group and inside a topic', async () => {
  for (const isTopic of [false, true]) {
    const peer = demoBots[1]
    const from = new Demo(),
      to = new Demo()
    const records: WireMessage[] = []
    const asker = new Bridge(new Store(':memory:'), [bot], from, async (c, _k, invoke) => {
      const answer = (await invoke('relay_ask', {
        messageId: c.message.messageId,
        question: '先检查哪个环境？',
      })) as { answer: string }
      return answer.answer
    })
    const responder = new Bridge(new Store(':memory:'), [peer], to, async (c, _k, invoke) => {
      await invoke('relay_reply', { messageId: c.message.messageId, text: '预发环境', mention: 'sender' })
      return '完成'
    })
    const scope = isTopic ? { threadId: topic.threadId } : {}
    asker.bind(app, 'oc_team', demoSessions[0], scope)
    responder.bind(peer.appId, 'oc_team', demoSessions[1], scope)
    const deliver = (target: Bridge, robot: typeof bot) => (m: WireMessage) => {
      records.push(m)
      target.receive(
        robot.appId,
        envelope(robot, m.sender, m.text, m.rootId, m.messageId, m.chatId, m.threadId, 'app', m.parentId)
      )
    }
    from.bridge = asker
    to.bridge = responder
    from.forward = deliver(responder, peer)
    to.forward = deliver(asker, bot)
    const work = asker.receive(
      app,
      envelope(
        bot,
        peer.openId,
        '开始检查',
        isTopic ? topic.rootId : undefined,
        'om_start',
        'oc_team',
        scope.threadId,
        'app'
      )
    )
    try {
      for (let n = 0; n < 30 && records.length < 2; n++) await tick()
      await tick()
      assert.equal(records.length, 2)
      assert.equal(records[0].parentId, 'om_start')
      assert.equal(records[1].parentId, records[0].messageId)
      assert.equal(records[1].threadId, scope.threadId)
      assert.equal(records[1].to, bot.openId)
      assert.equal(asker.questions.state(asker.store.links()[0].id), undefined)
      assert.equal(await work, '预发环境')
    } finally {
      asker.close()
      responder.close()
    }
  }
})

test('native multi-question answers preserve option labels and text from an app quoting the question', async () => {
  let result: unknown
  const { posts, link, bridge, send, quote } = setup(
    nativeRunner(async (client) => {
      result = await client.handle({
        id: 7,
        method: input,
        params: {
          ...base,
          questions: [
            {
              id: 'choice',
              question: '使用哪个？',
              options: [
                { label: '甲', description: '第一种' },
                { label: '乙', description: '第二种' },
              ],
            },
            { id: 'comment', question: '补充说明' },
          ],
        },
      })
    })
  )
  const running = send('请帮忙', 'user', 'ou_person')
  await tick()
  assert.equal(bridge.questions.state(link.id), 'answer')
  assert.match(posts[0].text, /• 乙 — 第二种/)
  assert.doesNotMatch(posts[0].text, /编号|回答 [0-9A-F]{10}|2\. 乙/)
  assert.equal(quote(posts[0], '乙', 'bot'), undefined)
  await tick()
  assert.equal(quote(posts[1], '只处理订单', 'app', 'ou_robot'), undefined)
  assert.equal(await running, '完成')
  assert.deepEqual(JSON.parse(JSON.stringify(result)), {
    answers: { choice: { answers: ['乙'] }, comment: { answers: ['只处理订单'] } },
  })
  assert.deepEqual(
    posts.map((m) => m.to),
    ['ou_person', 'ou_person', 'ou_person']
  )
  assert.equal(bridge.questions.state(link.id), undefined)
})
test('in-turn MCP relay_ask resumes in place, limited to its original message and never creates approvals', async (t) => {
  const release = Promise.withResolvers<string>()
  t.after(() => {
    release.resolve('')
  })
  let submitted = 0
  const { bridge, key, link, posts, send, other, quote } = setup(
    async (_c, _t, _inv, _s, _r, external) => {
      external()
      submitted++
      return release.promise
    }
  )
  void send('核对', 'bot', 'ou_requester', 'om_incoming')
  await tick()
  const args = { messageId: 'om_incoming', question: '检查哪些？', options: ['订单', '客户'] }
  await assert.rejects(bridge.invoke(key, 'relay_ask', args, other.session.id))
  await assert.rejects(bridge.invoke(key, 'relay_ask', { ...args, approval: true }, link.session.id))
  await assert.rejects(
    bridge.invoke(key, 'relay_ask', { ...args, question: '提供你的密码' }, link.session.id)
  )
  assert.equal(posts.length, 0)
  const call = bridge.invoke(key, 'relay_ask', args, link.session.id)
  await tick()
  assert.equal(posts[0].to, 'ou_requester')
  assert.equal(bridge.questions.state(link.id), 'answer')
  assert.equal(quote(posts[0], '订单', 'app'), undefined)
  assert.deepEqual(await call, { status: 'answered', messageId: 'om_incoming', answer: '订单' })
  assert.equal(submitted, 1)
  const interrupted = bridge.invoke(key, 'relay_ask', args, link.session.id)
  await tick()
  bridge.change(link.id, false)
  await assert.rejects(interrupted)
  assert.equal(bridge.questions.state(link.id), undefined)
})
test('pause invalidates outstanding approvals, late decisions never re-enter Codex', async () => {
  let answer: unknown
  const { send, posts, bridge, link, quote } = setup(
    nativeRunner(async (client) => {
      answer = await client.handle({ id: 2, method: approval, params: { ...base, command: 'echo test' } })
    })
  )
  const pending = send('验证')
  await tick()
  bridge.change(link.id, false)
  await pending
  bridge.change(link.id, true)
  assert.deepEqual(answer, { decision: 'decline' })
  assert.equal(bridge.questions.state(link.id), undefined)
  assert.equal(quote(posts[0], '批准'), undefined)
  assert.equal(posts.length, 1)
})
test('business waiting ends quietly and a later @ remains a normal message', async () => {
  const questions = new Questions(15)
  const sent: string[] = []
  const result = await questions.ask(
    'link',
    { text: '先看什么？' },
    new AbortController().signal,
    async (text) => {
      sent.push(text)
      return 'om_question'
    },
    async (text) => {
      sent.push(text)
    }
  )
  assert.equal(result, undefined)
  assert.deepEqual(sent, ['先看什么？'])
  assert.equal(questions.state('link'), undefined)
  assert.equal(
    questions.receive(
      'link',
      {
        messageId: 'om_reply',
        rootId: 'om_reply',
        type: 'text',
        content: JSON.stringify({ text: '@_user_1 先看预发' }),
        mentions: [],
        sender: { type: 'user', openId: 'ou_new' },
      },
      '@_user_1'
    ),
    false
  )
})

test('timed out and cancelled prompts close without granting', async () => {
  const questions = new Questions(12),
    notices: string[] = []
  const controller = new AbortController()
  const start = () =>
    questions.ask(
      'link',
      { text: 'test', approval: true },
      controller.signal,
      async () => 'om_1',
      async (text) => {
        notices.push(text)
      }
    )
  assert.equal(await start(), undefined)
  assert.match(notices[0], /超时/)
  const second = start()
  controller.abort()
  assert.equal(await second, undefined)
  assert.equal(notices.length, 1)
  assert.equal(questions.state('link'), undefined)
})
test('file, scoped permissions and native request cancellation fail closed on mismatches and secrets', async () => {
  const prompts: string[] = [],
    notices: string[] = []
  const dialog: Interaction = {
    ask: async (p) => {
      prompts.push(p.text)
      return 'accept'
    },
    notice: async (text) => {
      notices.push(text)
    },
  }
  const client = new NativeTurn('thread1', 'turn1', dialog, new AbortController().signal)
  const handle = (method: string, extra: object = {}) =>
    client.handle({ id: '1', method, params: { ...base, ...extra } })
  const permissions = { fileSystem: { write: ['/tmp/project'] } }
  assert.deepEqual(await handle('item/permissions/requestApproval', { permissions }), {
    permissions,
    scope: 'turn',
  })
  assert.deepEqual(
    await handle('item/permissions/requestApproval', { permissions: { fullAccess: true } }),
    { permissions: {}, scope: 'turn' }
  )
  const edit = 'item/fileChange/requestApproval'
  assert.deepEqual(await handle(edit), { decision: 'decline' })
  client.event('item/started', {
    ...base,
    item: {
      type: 'fileChange',
      id: 'item1',
      changes: [{ path: '/tmp/old', kind: { move_path: '/tmp/new' } }],
    },
  })
  assert.deepEqual(await handle(edit), { decision: 'accept' })
  assert.match(prompts[1], /\/tmp\/old[\s\S]*\/tmp\/new/)
  assert.deepEqual(
    await handle(approval, { networkApprovalContext: { host: 'example.org', protocol: 'https' } }),
    { decision: 'accept' }
  )
  assert.match(prompts[2], /example.org/)
  assert.deepEqual(await handle(approval, { threadId: 'other', command: 'test' }), {
    decision: 'decline',
  })
  assert.deepEqual(await handle(approval, { command: 'tool --token hidden' }), { decision: 'decline' })
  assert.deepEqual(
    await handle(input, { questions: [{ isSecret: true, id: 'q', question: 'private' }] }),
    { answers: {} }
  )
  assert.equal(prompts.length, 3)
  assert.doesNotMatch(notices.join(' '), /hidden|private/)
  dialog.ask = async (_p, signal) =>
    new Promise((resolve) => signal.addEventListener('abort', () => resolve('accept')))
  const waiting = handle(approval, { command: 'echo ok' })
  client.event('serverRequest/resolved', { threadId: 'thread1', requestId: '1' })
  assert.deepEqual(await waiting, { decision: 'decline' })
  await client.close()
})
test('terminal sandbox failures notify even if only the turn error arrived', async () => {
  const messages: string[] = []
  const client = new NativeTurn(
    'thread1',
    'turn1',
    {
      ask: async () => undefined,
      notice: async (text) => {
        messages.push(text)
      },
    },
    new AbortController().signal
  )
  client.event('turn/completed', {
    threadId: 'thread1',
    turn: { id: 'turn1', error: { codexErrorInfo: 'sandboxError', message: 'hidden' } },
  })
  await client.close()
  assert.equal(messages.length, 1)
  assert.match(messages[0], /沙箱/)
  assert.doesNotMatch(messages[0], /hidden/)
})

test('auto-review rejection and sandbox failures notify once per item with no raw command output', async () => {
  const notices: string[] = []
  const client = new NativeTurn(
    'thread1',
    'turn1',
    {
      ask: async () => {
        throw Error('unexpected prompt')
      },
      notice: async (text) => {
        notices.push(text)
      },
    },
    new AbortController().signal
  )
  const review = 'item/autoApprovalReview/completed'
  client.event(review, {
    ...base,
    targetItemId: '1',
    review: { status: 'denied', rationale: 'password=hidden' },
  })
  client.event(review, { ...base, targetItemId: '2', review: { status: 'approved' } })
  client.event(review, { ...base, targetItemId: '3', turnId: 'another', review: { status: 'timedOut' } })
  const item = {
    id: '1',
    status: 'failed',
    aggregatedOutput: 'operation not permitted: private',
    type: 'commandExecution',
  }
  client.event('item/completed', { ...base, item })
  client.event('item/completed', { ...base, item: { ...item, id: '4' } })
  await client.close()
  assert.equal(notices.length, 2)
  assert.match(notices[0], /自动审批/)
  assert.match(notices[1], /权限/)
  assert.doesNotMatch(notices.join(' '), /hidden|private/)
})

test(
  'group and inherited topics cannot answer or approve on behalf of one another',
  { timeout: 5000 },
  async (t) => {
    const finish = Promise.withResolvers<string>()
    let live!: Interaction
    let question!: Promise<unknown>
    const { bridge, other, posts } = setup(
      async (_c, _token, invoke, signal, ready, _external, dialog) => {
        live = dialog!
        ready(async () => true)
        question = invoke('relay_ask', { messageId: 'om_group', question: '群里选哪个？' })
        return finish.promise
      }
    )
    t.after(() => bridge.close())
    const sendAt = (id: string, text: string, name?: string) =>
      bridge.receive(
        app,
        envelope(
          bot,
          'ou_person',
          text,
          name ? 'om_root' + name : undefined,
          'om_' + id,
          other.chatId,
          name ? 'omt_' + name : undefined
        )
      )
    const group = sendAt('group', '开始')
    await tick()
    const a = sendAt('a', '接着做', 'a')
    await tick()
    const { ask } = live.capture!()
    const b = sendAt('b', '另一件事', 'b')
    await tick()
    const signal = AbortSignal.timeout(3000)
    const approval = ask({ text: '授权运行检查？', approval: true }, signal)
    await tick()
    assert.equal(posts.at(-1)?.threadId, 'omt_a')
    assert.equal(bridge.questions.state(other.id), 'approval')
    sendAt('other_yes', '批准', 'b')
    await tick()
    assert.equal(bridge.questions.state(other.id), 'approval')
    sendAt('here_no', '拒绝', 'a')
    assert.equal(await approval, 'decline')
    assert.equal(bridge.questions.state(other.id), 'answer')
    sendAt('other_answer', '话题选择丙', 'b')
    await tick()
    assert.equal(bridge.questions.state(other.id), 'answer')
    sendAt('group_answer', '群聊选择甲')
    assert.equal(((await question) as any).answer, '群聊选择甲')
    finish.resolve('')
    await Promise.all([group, a, b])
    assert.equal(bridge.errors.size, 0)
  }
)

test(
  'business questions wait at the chosen location and can use an explicit or silent mention',
  { timeout: 5000 },
  async (t) => {
    const { bridge, posts, other } = setup(async (_c, _key, invoke) => {
      const one = (await invoke('relay_ask', {
        target: 'group',
        question: '群里确认',
        mention: 'none',
      })) as any
      const two = (await invoke('relay_ask', {
        target: 'topic',
        threadId: 'omt_review',
        question: '话题确认',
        mention: 'ou_peer',
      })) as any
      await invoke('relay_reply', { text: one.answer + two.answer })
      return '完成'
    })
    t.after(() => bridge.close())
    bridge.store.observe({
      appId: app,
      chatId: other.chatId,
      threadId: 'omt_review',
      rootId: 'om_review',
    })
    const work = bridge.receive(
      app,
      envelope(bot, 'ou_user', '开始', 'om_origin', 'om_start', other.chatId, 'omt_origin')
    )
    await tick()
    assert.equal(posts[0].threadId, undefined)
    assert.equal(posts[0].to, undefined)
    assert.equal(posts[0].parentId, undefined)
    assert.equal(bridge.questions.state(other.id), 'answer')
    await bridge.receive(app, envelope(bot, 'ou_user', '甲', undefined, 'om_a', other.chatId))
    await tick()
    assert.equal(posts[1].threadId, 'omt_review')
    assert.equal(posts[1].parentId, 'om_review')
    assert.equal(posts[1].to, 'ou_peer')
    await bridge.receive(
      app,
      envelope(bot, 'ou_peer', '乙', 'om_review', 'om_b', other.chatId, 'omt_review')
    )
    assert.equal(await work, '完成')
    assert.equal(posts[2].threadId, 'omt_origin')
    assert.equal(posts[2].text, '甲乙')
    assert.equal(bridge.questions.state(other.id), undefined)
  }
)
