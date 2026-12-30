import * as lark from '@larksuiteoapi/node-sdk'
import { randomUUID } from 'node:crypto'
import type { Readable } from 'node:stream'
import { MAX_RESOURCE_BYTES, validKey } from './resources.ts'
import { botSecret } from './credentials.ts'
import {
  Problem,
  check,
  type Bot,
  type Connection,
  type Destination,
  type JoinedRoom,
  type HistoryQuery,
  type HistoryPage,
  type Mention,
  type Transport,
  type Resource,
  messageIdSchema,
} from '../model.ts'

const noop = () => {}
// Keep SDK request bodies, authentication headers and chat text out of logs.
export const logger = { info: noop, debug: noop, warn: noop, error: noop, trace: noop }

export function formatPost(text: string, to?: Mention) {
  const prefix = to ? '<at user_id="' + to.openId + '">' + (to.name || '对方') + '</at> ' : ''
  return { msg_type: 'text', content: JSON.stringify({ text: prefix + text }), uuid: randomUUID() }
}
async function request<T extends { code?: number }>(send: () => Promise<T>) {
  try {
    const result = await send()
    check(result.code === 0, '飞书接口返回错误码 ' + Number(result.code))
    return result
  } catch (e) {
    if (e instanceof Problem) throw e
    const code = Number((e as any)?.response?.data?.code)
    throw new Problem('飞书请求失败，请检查网络、机器人权限和群配置' + (code ? '（' + code + '）' : ''))
  }
}

export class Feishu implements Transport {
  clients = new Map<string, lark.Client>()
  sockets = new Map<string, lark.WSClient>()
  states = new Map<string, Connection>()
  constructor(bots: Bot[]) {
    for (const bot of bots) {
      const appId = bot.appId,
        appSecret = botSecret(bot)
      this.clients.set(appId, new lark.Client({ appId, appSecret, logger }))
      this.sockets.set(appId, new lark.WSClient({ appId, appSecret, logger, handshakeTimeoutMs: 10000 }))
    }
  }
  async start(bot: Bot, receive: (app: string, data: unknown) => unknown) {
    const id = bot.appId
    this.states.set(id, 'connecting')
    try {
      const info = await request(() =>
        this.clients.get(id)!.request<{ code: number; bot: { open_id: string } }>({
          method: 'GET',
          url: '/open-apis/bot/v3/info',
          timeout: 12000,
        })
      )
      check(info.bot.open_id === bot.openId, '机器人 Open ID 与配置不匹配')
      const dispatcher = new lark.EventDispatcher({ logger }).register({
        'im.message.receive_v1': async (data) => {
          receive(id, data)
        },
      })
      await this.sockets.get(id)!.start({ eventDispatcher: dispatcher })
      this.states.delete(id)
    } catch (e) {
      this.states.set(id, 'failed')
      console.error(bot.name, e instanceof Problem ? e.message : '飞书连接失败')
    }
  }
  state(id: string): Connection {
    return this.states.get(id) || this.sockets.get(id)?.getConnectionStatus().state || 'idle'
  }
  close() {
    for (const ws of this.sockets.values()) ws.close({ force: true })
  }
  async joinedRooms(bot: Bot): Promise<JoinedRoom[]> {
    const client = this.clients.get(bot.appId)
    check(client, '未找到本机机器人')
    const rooms = new Map<string, JoinedRoom>()
    const tokens = new Set<string>()
    let pageToken: string | undefined
    do {
      const response = await request(() =>
        client.im.chat.list({
          params: { page_size: 100, ...(pageToken ? { page_token: pageToken } : {}) },
        })
      )
      const page = response.data
      check(page, '飞书未返回群列表')
      for (const item of page.items ?? []) {
        const id = item.chat_id
        if (!id || !/^oc_[\w-]+$/.test(id) || item.chat_mode === 'p2p') continue
        if (item.chat_status && item.chat_status !== 'normal') continue
        if (item.tenant_key && item.tenant_key !== bot.tenant) continue
        // A group may be unnamed. Preserve its address and avoid exposing owner data.
        const name = item.name?.trim() || id
        rooms.set(id, { chatId: id, name, external: !!item.external })
      }
      if (!page.has_more) break
      pageToken = page.page_token
      check(pageToken && !tokens.has(pageToken), '飞书群列表分页异常，请刷新重试')
      tokens.add(pageToken)
    } while (pageToken)
    return [...rooms.values()]
  }
  listHistory(d: Destination, q: HistoryQuery) {
    return this.messages(d.bot.appId, d.room.chatId, d.link.threadId, q)
  }
  async *resource(d: Destination, ref: Resource, signal: AbortSignal) {
    const client = this.clients.get(d.bot.appId)
    check(
      client && messageIdSchema.safeParse(ref.messageId).success && validKey(ref.key),
      '无效的飞书资源'
    )
    const url = '/open-apis/im/v1/messages/' + ref.messageId + '/resources/' + ref.key
    const type = ref.kind === 'image' ? 'image' : 'file'
    // The SDK's generated download helper cannot pass an AbortSignal. Use the
    // same authenticated client with a streamed response and bounded ranges.
    let parts = 0,
      start = 0,
      total: number | undefined
    do {
      signal.throwIfAborted()
      check(++parts <= 32, '飞书附件分片数异常')
      const end = Math.min(start + 16 * 1024 * 1024, total ?? Infinity) - 1
      const options = {
        url,
        method: 'GET',
        params: { type },
        signal,
        timeout: 20000,
        responseType: 'stream' as const,
        $return_headers: true,
        maxRedirects: 0,
        headers: type === 'file' ? { Range: 'bytes=' + start + '-' + end } : {},
      }
      const result = await client
        .request<{ data: Readable; headers: Record<string, string> }>(options)
        .catch((error) => {
          error?.response?.data?.destroy?.()
          throw new Problem('飞书附件下载失败，请检查消息可见性、保密设置和 im:message:readonly 权限')
        })
      const stream = result.data
      try {
        const range = result.headers['content-range']
        const match = range?.match(/^bytes (\d+)-(\d+)\/(\d+)$/i)
        if (match) {
          check(
            +match[1] === start &&
              +match[2] >= start &&
              +match[2] <= end &&
              +match[3] > +match[2] &&
              (!total || +match[3] === total),
            '飞书附件分片不连续'
          )
          total = +match[3]
        } else check(!range && !start, '飞书附件分片响应无效')
        const length = match ? +match[2] - start + 1 : Number(result.headers['content-length'])
        check(!((total ?? length) > MAX_RESOURCE_BYTES), '单个附件超过 256 MiB')
        let bytes = 0
        for await (const chunk of stream) {
          signal.throwIfAborted()
          bytes += chunk.length
          yield chunk as Buffer
        }
        check(!Number.isFinite(length) || bytes === length, '飞书附件下载不完整')
        start += bytes
      } finally {
        stream.destroy()
      }
    } while (total !== undefined && start < total)
  }
  topicPage(appId: string, chatId: string, pageToken?: string) {
    return this.messages(appId, chatId, undefined, { pageToken })
  }
  private async messages(
    appId: string,
    chatId: string,
    thread: string | undefined,
    q: Partial<HistoryQuery>
  ): Promise<HistoryPage> {
    // Chat filters use whole seconds. Include both boundary seconds, then
    // enforce the exact message and millisecond boundaries in the reader.
    const params = {
      container_id_type: thread ? 'thread' : 'chat',
      container_id: thread ?? chatId,
      sort_type: 'ByCreateTimeDesc' as const,
      page_size: 50,
      ...(thread || q.until === undefined
        ? {}
        : {
            ...(q.since === undefined ? {} : { start_time: String(Math.floor(q.since / 1000)) }),
            end_time: String(Math.floor(q.until / 1000) + 1),
          }),
      ...(q.pageToken ? { page_token: q.pageToken } : {}),
    }
    const response = await request(() => this.clients.get(appId)!.im.message.list({ params }))
    const page = response.data
    check(page && (!page.has_more || page.page_token), '飞书历史消息分页信息不完整')
    return { items: page.items ?? [], next: page.has_more ? page.page_token : undefined }
  }
  async post(d: Destination, text: string, replyTo?: string, to?: Mention, startThread = false) {
    check(!d.link.threadId || replyTo, '话题绑定缺少根消息 ID')
    const im = this.clients.get(d.bot.appId)!.im
    const data = formatPost(text, to)
    const response = replyTo
      ? await request(() =>
          im.message.reply({
            path: { message_id: replyTo },
            data: { ...data, reply_in_thread: startThread || !!d.link.threadId },
          })
        )
      : await request(() =>
          im.message.create({
            params: { receive_id_type: 'chat_id' },
            data: { ...data, receive_id: d.room.chatId },
          })
        )
    check(response.data?.message_id, '飞书未返回消息 ID，请检查目标群聊或话题')
    return { messageId: response.data.message_id, threadId: response.data.thread_id }
  }
  async invite(d: Destination, id: string) {
    check(d.room.allowInvite, '该群未开启邀请能力')
    const res = await request(() =>
      this.clients.get(d.bot.appId)!.im.chatMembers.create({
        path: { chat_id: d.room.chatId },
        params: { member_id_type: id.startsWith('cli_') ? 'app_id' : 'open_id', succeed_type: 2 },
        data: { id_list: [id] },
      })
    )
    check(!res.data?.pending_approval_id_list?.length, '已提交入群申请，等待群管理员同意')
    check(
      !res.data?.invalid_id_list?.length && !res.data?.not_existed_id_list?.length,
      '成员不可用，请检查可见范围'
    )
  }
}
