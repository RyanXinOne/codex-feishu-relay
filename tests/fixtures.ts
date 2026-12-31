import { createService } from '../src/server.ts'
import type { Resident } from '../src/codex/resident.ts'
import type { WriterControl } from '../src/codex/writer.ts'
import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { Bridge, type Run } from '../src/core/bridge.ts'
import {
  type Bot,
  type Destination,
  type Mention,
  type Outgoing,
  type Session,
  type SessionModel,
  type Transport,
  type HistoryQuery,
  type HistoryRow,
  type HistoryPage,
} from '../src/model.ts'

export const demoSessions: Session[] = [
  { id: 'demo-checkout', name: '订单服务重构', project: 'checkout-service' },
  { id: 'demo-console', name: '管理后台迭代', project: 'admin-console' },
  { id: 'demo-qa', name: '自动化回归测试', project: 'e2e-tests' },
  { id: 'demo-api', name: '网关鉴权优化', project: 'api-gateway' },
  { id: 'demo-design', name: '组件库升级', project: 'design-system' },
]
export function demoBot(name: string, index: number): Bot {
  return {
    name,
    appId: 'cli_demo' + index,
    openId: 'ou_bot' + index,
    tenant: 'local',
    secretEnv: 'RELAY_SECRET_DEMO',
    rooms: [
      { name: '研发协作群', chatId: 'oc_team', allowInvite: false },
      { name: '产品联调群', chatId: 'oc_product', allowInvite: false },
      { name: '测试验证群', chatId: 'oc_qa', allowInvite: false },
    ],
  }
}
export const demoBots = [demoBot('后端助手', 0), demoBot('前端助手', 1), demoBot('测试助手', 2)]
export const demoTopics = [
  { threadId: 'omt_payment', rootId: 'om_payment', name: '支付回归' },
  { threadId: 'omt_contract', rootId: 'om_contract', name: '接口变更' },
]
export function envelope(
  bot: Bot,
  from: string,
  text: string,
  rootId?: string,
  messageId = 'om_' + randomUUID(),
  chatId = 'oc_team',
  threadId?: string,
  senderType = 'user',
  parentId?: string
) {
  return {
    app_id: bot.appId,
    tenant_key: bot.tenant,
    sender: { sender_type: senderType, sender_id: { open_id: from } },
    message: {
      message_id: messageId,
      create_time: String(Date.now()),
      root_id: rootId,
      parent_id: parentId,
      thread_id: threadId,
      chat_id: chatId,
      chat_type: 'group',
      message_type: 'text',
      mentions: [{ key: '@_user_1', name: bot.name, id: { open_id: bot.openId } }],
      content: JSON.stringify({ text: '@_user_1 ' + text }),
    },
  }
}
export type WireMessage = {
  sender: string
  to?: string
  chatId: string
  rootId?: string
  parentId?: string
  threadId?: string
  messageId: string
  text: string
}
export type DemoProfile = {
  owner: string
  bots: Bot[]
  sessions: Session[]
  forward: (data: WireMessage) => void
}
export class Demo implements Transport {
  forward?: DemoProfile['forward']
  bridge!: Bridge
  state() {
    return 'connected' as const
  }
  async start() {}
  async topicPage(_appId: string, _chatId: string, _pageToken?: string): Promise<HistoryPage> {
    return { items: [] }
  }
  async joinedRooms(bot: Bot) {
    return bot.rooms.map(({ chatId, name }) => ({ chatId, name }))
  }
  close() {}
  // This simulates Feishu's history endpoint. Only synthetic background lines live here.
  private examples = new Map<string, HistoryRow[]>()
  setHistory(d: Destination, lines: string[], until: number) {
    const rows = lines.map((text, index) => ({
      message_id: 'om_' + randomUUID(),
      create_time: String(until - lines.length + index),
      chat_id: d.link.chatId,
      thread_id: d.link.threadId,
      msg_type: 'text',
      sender: { id: 'ou_example_' + index, sender_type: 'user', sender_name: '同事 ' + (index + 1) },
      body: { content: JSON.stringify({ text }) },
    }))
    this.examples.set(d.link.id, rows.reverse())
  }
  async listHistory(d: Destination, query: HistoryQuery): Promise<HistoryPage> {
    const rows = (this.examples.get(d.link.id) ?? []).filter(
      (row) => Number(row.create_time) <= query.until && Number(row.create_time) >= (query.since ?? 0)
    )
    const start = Number(query.pageToken ?? 0)
    return {
      items: rows.slice(start, start + 50),
      next: start + 50 < rows.length ? String(start + 50) : undefined,
    }
  }
  async post(d: Destination, message: Outgoing, parentId?: string, to?: Mention, startThread = false) {
    const text = typeof message === 'string' ? message : (message.text ?? message.markdown ?? '')
    const messageId = 'om_' + randomUUID()
    const rootId = d.link.threadId
      ? this.bridge.store.topicRoot(d.link.appId, d.link.chatId, d.link.threadId)
      : parentId
    const threadId = startThread && rootId ? 'omt_' + rootId.slice(3) : d.link.threadId
    const data = {
      sender: d.bot.openId,
      to: to?.openId,
      chatId: d.room.chatId,
      rootId,
      parentId,
      threadId,
      messageId,
      text,
    }
    if (to) {
      const target = this.bridge.bots.find((b) => b.openId === to.openId)
      if (target)
        this.bridge.receive(
          target.appId,
          envelope(target, data.sender, text, rootId, messageId, data.chatId, threadId, 'bot', parentId)
        )
    }
    this.forward?.(data)
    return { messageId, threadId }
  }
  async invite(_d: Destination, _id: string) {}
}
export const simulate: Run = async (first, _key, invoke, signal, ready) => {
  const inputs = [first]
  let accepting = true
  ready(async (c) => {
    if (!accepting) return false
    inputs.push(c)
    return true
  })
  await wait(300, undefined, { signal })
  accepting = false
  const text = inputs
    .map(({ message }) => JSON.parse(message.content).text.replace('@_user_1 ', ''))
    .join('」「')
  const total = inputs.reduce((n, c) => n + (c.history?.messages.length ?? 0), 0)
  const answer =
    '「' +
    first.destination.link.session.name +
    '」已收到「' +
    text +
    '」' +
    (inputs.length > 1 ? '，已在同一轮插入 ' + (inputs.length - 1) + ' 条补充消息。' : '') +
    (total ? '已补齐 ' + total + ' 条前文。' : '')
  await invoke('relay_reply', { text: answer, messageId: inputs.at(-1)!.message.messageId })
  return answer
}
export function seed(b: Bridge, sessions = demoSessions) {
  for (const bot of b.bots)
    for (const room of bot.rooms)
      for (const topic of demoTopics) {
        const suffix = room.chatId === 'oc_product' ? '_product' : ''
        b.store.observe({
          appId: bot.appId,
          chatId: room.chatId,
          threadId: topic.threadId + suffix,
          rootId: topic.rootId + suffix,
          name: topic.name,
        })
      }
  if (!b.store.db.prepare("INSERT OR IGNORE INTO flags VALUES ('seeded')").run().changes) return
  const primary = b.bots[0].appId
  b.bind(primary, 'oc_team', sessions[0])
  b.bind(primary, 'oc_product', sessions[1])
  b.bind(primary, 'oc_qa', sessions[2], { threadId: 'omt_payment', topicName: '支付回归' })
}

export function testApp({
  port,
  dir,
  workspace,
  profile,
  resident,
  writers,
  run = simulate,
}: {
  port: number
  dir: string
  workspace?: string
  profile?: DemoProfile
  run?: Run
  resident?: Resident
  writers?: WriterControl
}) {
  const local = profile?.sessions ?? demoSessions
  const transport = new Demo()
  const sessionModels = new Map<string, SessionModel>([
    ['demo-checkout', { model: 'gpt-5.5', reasoningEffort: 'high' }],
    ['demo-console', { model: 'gpt-5.4-mini', reasoningEffort: 'medium' }],
    ['demo-qa', { model: 'gpt-5.4', reasoningEffort: 'xhigh' }],
  ])
  const classic = {
    run,
    list: async (q?: string) => ({ items: local.filter((s) => s.name.includes(q || '')), cursor: null }),
    find: async (id: string) => local.find((s) => s.id === id),
    workspace: async () => workspace ?? dir,
    read: async () => sessionModels,
    close() {},
  }
  const engine: Parameters<typeof createService>[0]['resident'] = resident ?? {
    ...classic,
    pid: undefined,
    sync() {},
    async deactivate() {},
    status: (l) => ({ state: l.enabled ? 'owned' : 'paused' }),
    authorize: (token) => token,
    retry() {},
  }
  const app = createService({
    port,
    dir,
    owner: profile?.owner,
    bots: profile?.bots ?? demoBots,
    transport,
    classic,
    resident: engine,
    writers,
  })
  transport.bridge = app.bridge
  transport.forward = profile?.forward
  seed(app.bridge, local)
  return { ...app, sessionModels, engine }
}
