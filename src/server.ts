import { createServer, type IncomingMessage } from 'node:http'
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { localSettings, version } from './local.ts'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { Bridge } from './core/bridge.ts'
import { mcpPath, reviewerFor, queueEnabled } from './codex/runtime.ts'
import { Resident } from './codex/resident.ts'
import { WriterControl } from './codex/writer.ts'
import { onDemand } from './codex/models.ts'
import type { Bot, Link, Transport, Connection, Takeover, DeliveryMode } from './model.ts'
import { Feishu } from './feishu/transport.ts'
import { mcpContent } from './feishu/attachments.ts'
import {
  accessSchema,
  deliveryModeSchema,
  check,
  configSchema,
  Problem,
  safeError,
  type Overview,
  type JoinedRoom,
  type RoomChoices,
  threadIdSchema,
  topicNameSchema,
} from './model.ts'
import { Store, ticket } from './core/store.ts'
import { TopicDirectory, type TopicSource } from './feishu/topics.ts'

const staticFiles = new Map([
  ['/', ['web/index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['dist/app.js', 'text/javascript']],
  ['/app.css', ['dist/app.css', 'text/css']],
  ['/logo.svg', ['web/logo.svg', 'image/svg+xml']],
])
const id = z.string().min(1).max(150)
const action = z.discriminatedUnion('op', [
  z.object({ op: z.literal('rooms'), appId: id }).strict(),
  z
    .object({
      op: z.literal('topics'),
      appId: id,
      chatId: id,
      cursor: z
        .string()
        .regex(/^[\w-]{43}$/)
        .optional(),
    })
    .strict(),
  z.object({
    op: z.literal('list'),
    q: z.string().max(120).optional(),
    cursor: z.string().max(2000).optional(),
  }),
  z
    .object({
      op: z.literal('bind'),
      appId: id,
      chatId: id,
      sessionId: id,
      access: accessSchema.optional(),
      threadId: threadIdSchema.optional(),
      topicName: topicNameSchema.optional(),
    })
    .strict(),
  z
    .object({
      op: z.literal('deliveryMode'),
      mode: deliveryModeSchema,
      acceptQueued: z.literal(true).optional(),
    })
    .strict(),
  z.object({ op: z.literal('defaultAccess'), access: accessSchema }).strict(),
  z.object({ op: z.literal('access'), id, access: accessSchema.nullable() }).strict(),
  z.object({ op: z.literal('toggle'), id, enabled: z.boolean() }),
  z.object({ op: z.literal('delete'), id }),
  z.object({ op: z.literal('token'), id }),
  z.object({ op: z.literal('retry'), id }).strict(),
  z.object({ op: z.literal('inspectWriter'), id }).strict(),
  z
    .object({
      op: z.literal('stopWriter'),
      id,
      ticket: z.string().regex(/^[\w-]{43}$/),
      confirm: z.literal(true),
    })
    .strict(),
])
async function json(req: IncomingMessage, maxBytes = 32768) {
  check(req.headers['content-type']?.split(';')[0] === 'application/json', '仅支持 JSON')
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    size += chunk.length
    check(size <= maxBytes, '请求过大')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

type Options = { port: number; dir: string; configPath?: string }
export function createApp({ port, dir, configPath = 'relay.json' }: Options) {
  check(existsSync(configPath), '未找到飞书配置。请先运行 npm run setup 或指定 RELAY_CONFIG。')
  const { bots, owner } = configSchema.parse(JSON.parse(readFileSync(configPath, 'utf8')))
  return createService({
    port,
    dir,
    bots,
    owner,
    transport: new Feishu(bots),
    resident: new Resident(port),
    classic: onDemand(port),
  })
}

type Adapter = Transport &
  TopicSource & {
    joinedRooms: (bot: Bot) => Promise<JoinedRoom[]>
    state: (id: string) => Connection
    start: (bot: Bot, receive: (app: string, data: unknown) => unknown) => Promise<void>
    close: () => void
  }
export function createService({
  port,
  dir,
  bots,
  owner,
  transport,
  classic,
  resident,
  writers = new WriterControl(),
}: {
  resident: Pick<
    Resident,
    | 'run'
    | 'read'
    | 'list'
    | 'find'
    | 'workspace'
    | 'close'
    | 'sync'
    | 'status'
    | 'authorize'
    | 'pid'
    | 'retry'
    | 'deactivate'
  >
  classic: ReturnType<typeof onDemand>
  writers?: WriterControl
  port: number
  dir: string
  bots: Bot[]
  owner?: string
  transport: Adapter
}) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const adminFile = join(dir, 'admin')
  if (!existsSync(adminFile)) writeFileSync(adminFile, ticket(), { mode: 0o600, flag: 'wx' })
  const admin = readFileSync(adminFile, 'utf8').trim()
  check(/^[a-zA-Z0-9_-]{43}$/.test(admin), '管理凭证无效')
  // Protect crash recovery from another Relay using the same data directory.
  const lock = new DatabaseSync(join(dir, 'live.lock'))
  try {
    lock.exec('BEGIN EXCLUSIVE')
  } catch {
    lock.close()
    throw new Problem('此数据目录已有 Relay 实例运行')
  }
  const store = new Store(join(dir, 'live-chat.sqlite'), join(dir, 'live.sqlite'))
  const desktopKeyFile = resolve(dir, 'desktop-mcp.key')
  if (!existsSync(desktopKeyFile)) writeFileSync(desktopKeyFile, ticket(), { mode: 0o600, flag: 'wx' })
  const desktopKey = readFileSync(desktopKeyFile, 'utf8').trim()
  check(/^[a-zA-Z0-9_-]{43}$/.test(desktopKey), '桌面 MCP 凭证文件无效')
  let mode = store.deliveryMode()
  let switching: Promise<void> | undefined
  const current = () => (mode === 'resident' ? resident : classic)
  const bridge = new Bridge(
    store,
    bots,
    transport,
    async (...args) => {
      // A mention arriving during release follows the final, committed mode.
      // Looking up the runner any earlier could queue into our own App Server.
      if (switching) await switching.catch(() => {})
      args[3].throwIfAborted()
      return current().run(...args)
    },
    desktopKey,
    resolve(dir),
    (id) => current().workspace(id)
  )
  const sync = () => resident.sync(bridge.destinations())
  const blocked = (links: Link[]) => {
    if (switching) return '正在释放本机会话，请稍后再切换。'
    if (links.some((l) => bridge.working(l.id)))
      return '有绑定正在工作或等待回答、审批。请等本轮结束后再切换。'
  }
  const pendingReplies = (links: Link[]) =>
    links.filter((l) => bridge.awaitingReply(l.id)).map((l) => l.id)
  async function changeMode(next: DeliveryMode, acceptQueued = false) {
    check(!switching, '当前正在切换工作模式，请稍后再试。')
    if (next === mode) return
    const links = store.links()
    const reason = blocked(links)
    if (reason) throw new Problem(reason)
    check(
      next !== 'resident' || acceptQueued || !pendingReplies(links).length,
      '还有桌面端消息待回信，请先核对 Codex App 中的工作和队列。'
    )
    writers.reset()
    if (next === 'resident') {
      store.setDeliveryMode(next)
      classic.close()
      mode = next
      bridge.onBindingsChanged = sync
      sync()
      return
    }

    // Disable further subscriptions before the first await. On failure the
    // saved mode is unchanged and all enabled subscriptions are reconciled.
    bridge.onBindingsChanged = undefined
    switching = resident.deactivate()
    try {
      await switching
      store.setDeliveryMode(next)
      mode = next
    } finally {
      switching = undefined
      if (mode === 'resident') {
        bridge.onBindingsChanged = sync
        sync()
      }
    }
  }
  function status(link: Link): Takeover {
    if (bridge.draining.has(link.id))
      return { state: 'releasing', detail: '本轮结束后将释放会话，仍可答复本轮提问和审批。' }
    if (switching && link.enabled) return { state: 'releasing', detail: '正在切回按需模式。' }
    if (mode === 'resident') return resident.status(link)
    if (!link.enabled) return { state: 'paused' }
    if (bridge.working(link.id)) return { state: 'running' }
    if (bridge.awaitingReply(link.id))
      return {
        state: 'queued',
        detail:
          '消息已进入 Codex 原生队列，等待桌面端通过 MCP 回信。可在 App 中查看进度，或到「接入配置」核对桌面端 MCP。',
      }
    return { state: 'onDemand' }
  }
  // Query only for the selected local app. Do not poll Feishu on each dashboard refresh.
  async function roomChoices(appId: string): Promise<RoomChoices> {
    const bot = bots.find((b) => b.appId === appId)
    check(bot, '未找到本机机器人')
    try {
      return { items: await transport.joinedRooms(bot) }
    } catch (e) {
      return {
        items: bot.rooms.map(({ chatId, name }) => ({ chatId, name })),
        warning: safeError(e) + '。请检查网络和读取群信息权限，当前仅显示本机配置的群。',
      }
    }
  }
  const topics = new TopicDirectory()
  async function selectedRoom(appId: string, chatId: string) {
    const choices = await roomChoices(appId)
    const room = choices.items.find((r) => r.chatId === chatId)
    check(room, choices.warning || '机器人未加入该群，或群已不可用。请确认已添加机器人后刷新群列表。')
    return room
  }
  async function overview(): Promise<Overview> {
    const links = store.links()
    const settings = await current().read(links.map((l) => l.session.id))
    return {
      version,
      owner,
      defaultAccess: store.defaultAccess(),
      links: links.map((l) => ({ ...l, session: { ...l.session, ...settings.get(l.session.id) } })),
      desktopKeyFile,
      deliveryMode: mode,
      modeBlocked: blocked(links),
      awaitingReply: pendingReplies(links),
      desktopQueue: mode === 'onDemand' && queueEnabled(process.env),
      takeover: Object.fromEntries(links.map((link) => [link.id, status(link)])),
      waiting: Object.fromEntries(
        links.flatMap((l) => {
          const state = bridge.questions.state(l.id)
          return state ? [[l.id, state]] : []
        })
      ),
      review: reviewerFor(process.env),
      topics: store.topics().filter((t) => bots.some((b) => b.appId === t.appId)),
      errors: Object.fromEntries(bridge.errors),
      contextWarnings: Object.fromEntries(bridge.contextWarnings),
      port,
      mcpPath,
      nodePath: process.execPath,
      bots: bots.map(({ secretEnv, ...bot }) => {
        const rooms = new Map(bot.rooms.map((r) => [r.chatId, r]))
        for (const l of links) {
          if (l.appId === bot.appId && l.discovered?.tenant === bot.tenant && !rooms.has(l.chatId))
            rooms.set(l.chatId, { chatId: l.chatId, name: l.discovered.name, allowInvite: false })
        }
        return { ...bot, rooms: [...rooms.values()], state: transport.state(bot.appId) }
      }),
    }
  }
  async function apply(input: unknown) {
    const body = action.parse(input)
    switch (body.op) {
      case 'list':
        return current().list(body.q, body.cursor)
      case 'rooms':
        return roomChoices(body.appId)
      case 'topics': {
        // Further pages use the same authenticated app and group as the initial request.
        if (!body.cursor) await selectedRoom(body.appId, body.chatId)
        return topics.read(transport, body.appId, body.chatId, body.cursor)
      }
      case 'bind': {
        store.checkScope(body.appId, body.chatId, body.threadId)
        // Recheck membership on submit. A browser cannot assert a name or grant invitations.
        const room = await selectedRoom(body.appId, body.chatId)
        // Accept only a result from this room's history or a topic already observed in this room.
        const thread = body.threadId
        const rootId = thread
          ? (topics.resolve(body.appId, body.chatId, thread)?.rootId ??
            store.topicRoot(body.appId, body.chatId, thread))
          : undefined
        check(!thread || rootId, '未在当前群识别到该话题，请刷新话题列表后重新选择。')
        const session = await current().find(body.sessionId)
        check(session, '未找到对应会话')
        return bridge.bind(
          body.appId,
          body.chatId,
          session,
          {
            threadId: body.threadId,
            topicName: body.topicName,
            access: body.access,
            rootId,
          },
          room
        )
      }
      case 'deliveryMode':
        await changeMode(body.mode, body.acceptQueued)
        break
      case 'defaultAccess':
        bridge.setDefaultAccess(body.access)
        break
      case 'access':
        bridge.setAccess(body.id, body.access ?? undefined)
        break
      case 'toggle':
        bridge.change(body.id, body.enabled)
        break
      case 'delete':
        bridge.change(body.id)
        break
      case 'retry':
      case 'inspectWriter':
      case 'stopWriter': {
        const link = store.link(body.id)
        check(mode === 'resident' && !switching, '仅在常驻独占模式下可管理占用进程')
        check(link?.enabled, '该绑定未启用')
        if (body.op === 'retry') {
          resident.retry(link)
          break
        }
        const eligible = (pid: number) =>
          mode === 'resident' &&
          !switching &&
          pid !== process.pid &&
          pid !== resident.pid &&
          store.link(link.id)?.enabled === true &&
          resident.status(link).state === 'waiting'
        check(resident.status(link).state === 'waiting', '该会话当前未被其他客户端占用')
        if (body.op === 'inspectWriter') return writers.preview(link, store.links(), eligible)
        await writers.confirm(link, body.ticket, eligible)
        resident.retry(link)
        break
      }
      case 'token':
        return { token: store.issue(body.id) }
    }
    return { ok: true }
  }
  const host = '127.0.0.1:' + port
  const server = createServer(async (req, res) => {
    const send = (code: number, obj: unknown) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(obj))
    }
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
    )
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== 'http://' + host))
      return send(403, { error: '来源未授权' })
    const path = req.url || ''
    try {
      const file = staticFiles.get(path)
      if (file && req.method === 'GET') {
        const data = readFileSync(new URL('../' + file[0], import.meta.url))
        res.writeHead(200, { 'Content-Type': file[1] })
        res.end(data)
        return
      }
      if (path === '/mcp/tool' && req.method === 'POST') {
        const { args, tool, threadId, turnId } = await json(req)
        const token = req.headers.authorization?.match(/^Bearer ([a-zA-Z0-9_-]{43})$/)?.[1]
        check(token, 'MCP 鉴权失败')
        const client = new AbortController()
        res.once('close', () => client.abort())
        const result = await bridge.invoke(
          resident.authorize(token, threadId, turnId),
          tool,
          args,
          threadId,
          client.signal,
          turnId
        )
        if (
          req.headers['x-relay-content'] === 'multimodal' &&
          (tool === 'relay_history' || tool === 'relay_context')
        ) {
          res.setHeader('X-Relay-Content', 'multimodal')
          return send(200, { content: await mcpContent(result) })
        }
        return send(200, result)
      }
      if (req.headers['x-relay'] !== 'console' || req.headers.authorization !== 'Bearer ' + admin)
        return send(401, { error: '请使用本机管理凭证登录' })
      if (req.method === 'GET' && path === '/api/overview') return send(200, await overview())
      if (req.method === 'POST' && path === '/api/action') return send(200, await apply(await json(req)))
      send(404, { error: '接口不存在' })
    } catch (e) {
      send(400, { error: e instanceof z.ZodError ? '输入参数格式不正确' : safeError(e) })
    }
  })
  server.on('listening', () => {
    if (mode === 'resident') {
      bridge.onBindingsChanged = sync
      sync()
    }
    for (const bot of bots) void transport.start(bot, (id, data) => bridge.receive(id, data))
  })
  function close() {
    bridge.close()
    resident.close()
    classic.close()
    transport.close()
    server.close(() => lock.close())
    server.closeAllConnections()
  }
  return { server, bridge, close, adminFile, desktopKeyFile }
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.umask(0o077)
  try {
    const { port, dir, configPath } = localSettings()
    const app = createApp({ port, dir, configPath })
    app.server.on('error', (error: NodeJS.ErrnoException) => {
      console.error(
        error.code === 'EADDRINUSE'
          ? '端口已占用，请检查是否已经启动 Relay，或设置 RELAY_PORT。'
          : '无法监听本机端口，请检查 RELAY_PORT。'
      )
      app.close()
      process.exitCode = 1
    })
    app.server.listen(port, '127.0.0.1', () => {
      console.log('Relay · 飞书接入  http://127.0.0.1:' + port)
      console.log('本机管理凭证文件 ' + app.adminFile)
    })
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => app.close())
  } catch (e) {
    console.error(
      e instanceof z.ZodError
        ? z.prettifyError(e)
        : e instanceof Problem
          ? e.message
          : '无法启动。请检查 relay.json 和数据目录。'
    )
    process.exitCode = 1
  }
}
