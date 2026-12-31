import {
  check,
  historyKey,
  Problem,
  safeError,
  type Destination,
  type History,
  type HistoryItem,
  type HistoryPoint,
  type HistoryQuery,
  type HistoryRow,
  type Incoming,
  type Transport,
  type Resource,
} from '../model.ts'
import { resources } from './resources.ts'
import { Store, ticket } from '../core/store.ts'

const FIRST = 20,
  DELTA = 50,
  AUTO_CHARS = 20000,
  TOOL_CHARS = 24000
type Position = HistoryQuery & { anchor?: string; passedAnchor?: boolean; resumeAt?: string }
type Bookmark = { link: string; turn?: string; expires: number; position: Position }
type ReadOptions = { limit?: number; before?: number; cursor?: string }
type Selection = History & { sources?: Resource[] }

function skipLateMention(): History {
  return {
    mode: 'incremental',
    status: 'skipped',
    messages: [],
    truncated: false,
    notice: '本次 @ 早于上次同步位置或顺序暂时无法确认。仅回复当前消息，保留原同步位置。',
  }
}

function belongs(store: Store, d: Destination, row: HistoryRow) {
  const { link } = d
  if (row.chat_id !== link.chatId || !row.message_id) return false
  if (link.threadId) {
    if (row.thread_id) return row.thread_id === link.threadId
    // A root can predate the creation of its topic. Only a known root may lack a thread ID.
    return row.message_id === store.topicRoot(link.appId, link.chatId, link.threadId)
  }
  return !row.thread_id && !store.isTopicRoot(link.appId, link.chatId, row.root_id || row.message_id)
}

function item(row: HistoryRow, createdAt: number): HistoryItem {
  let text = row.body?.content ?? ''
  try {
    const body = JSON.parse(text)
    if (typeof body?.text === 'string') text = body.text
  } catch {
    /* Preserve content that isn't JSON. */
  }
  const names = new Map(row.mentions?.map((m) => [m.key, m.name || m.id]))
  if (names.size)
    text = text.replace(/@_user_\d+/g, (key) => (names.has(key) ? '@' + names.get(key) : key))
  const sender = row.sender
  return {
    messageId: row.message_id!,
    createdAt,
    type: row.msg_type || 'unknown',
    sender: { type: sender?.sender_type, id: sender?.id, name: sender?.sender_name },
    replyTo: row.parent_id || undefined,
    text,
  }
}

// Bound the serialized history array, including metadata and JSON escaping.
// Only an oversized single entry needs splitting. Never edit the live @ message.
function fit(entry: HistoryItem, budget: number) {
  if (JSON.stringify(entry).length <= budget) return entry
  const shortened = { ...entry, text: '', clipped: true }
  let low = 0,
    high = Math.min(entry.text.length, budget)
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    shortened.text = entry.text.slice(0, mid)
    if (JSON.stringify(shortened).length <= budget) low = mid
    else high = mid - 1
  }
  shortened.text = entry.text.slice(0, low).replace(/[\uD800-\uDBFF]$/, '')
  check(JSON.stringify(shortened).length <= budget, '历史消息元数据过长')
  return shortened
}

async function interruptible<T>(work: Promise<T>, signal: AbortSignal) {
  signal.throwIfAborted()
  const stop = Promise.withResolvers<never>()
  const cancel = () => stop.reject(new Problem('读取飞书历史消息超时或已取消'))
  signal.addEventListener('abort', cancel, { once: true })
  try {
    return await Promise.race([work, stop.promise])
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}

export class HistoryReader {
  private store: Store
  private transport: Transport
  // Only paging positions are retained. Raw Feishu page tokens never come from the model.
  private bookmarks = new Map<string, Bookmark>()
  constructor(store: Store, transport: Transport) {
    this.store = store
    this.transport = transport
  }
  private remember(d: Destination, turn: string | undefined, position: Position) {
    const now = Date.now()
    for (const [key, b] of this.bookmarks) if (b.expires <= now) this.bookmarks.delete(key)
    if (this.bookmarks.size >= 512) this.bookmarks.delete(this.bookmarks.keys().next().value!)
    const key = ticket()
    this.bookmarks.set(key, { link: d.link.id, turn, expires: now + 900000, position })
    return key
  }
  forget(link: string, turn?: string) {
    for (const [key, b] of this.bookmarks)
      if (b.link === link && (!turn || turn === b.turn)) this.bookmarks.delete(key)
  }
  async automatic(
    d: Destination,
    current: Incoming,
    signal: AbortSignal,
    previous = this.store.checkpoint(historyKey(d))
  ): Promise<Selection> {
    const mode = previous ? 'incremental' : 'recent'
    try {
      check(current.createdAt, '当前消息缺少飞书发送时间，无法确定前文范围')
      if (previous && current.createdAt < previous.createdAt) return skipLateMention()
      const start = { since: previous?.createdAt, until: current.createdAt, anchor: current.messageId }
      const timeout = AbortSignal.any([signal, AbortSignal.timeout(4000)])
      const history = await interruptible(
        this.read(d, mode, start, previous ? DELTA : FIRST, timeout, previous),
        timeout
      )
      // Continue directly before the oldest supplied row. A manual read is allowed
      // to go past the prior checkpoint, so it needs its own unbounded query.
      const oldest = history.messages[0]
      if (history.truncated && oldest && !oldest.clipped)
        history.nextCursor = this.remember(d, current.messageId, {
          until: oldest.createdAt,
          anchor: oldest.messageId,
        })
      return history
    } catch (e) {
      signal.throwIfAborted()
      return {
        mode,
        status: 'unavailable',
        messages: [],
        truncated: false,
        notice: '前文未获取，仍请回复当前消息。' + safeError(e),
      }
    }
  }
  async manual(
    d: Destination,
    current: Incoming | undefined,
    options: ReadOptions,
    valid: () => boolean
  ): Promise<Selection> {
    check(!options.cursor || options.before === undefined, 'cursor 和 before 不能同时使用')
    check(!current || current.createdAt, '当前消息缺少飞书发送时间，无法确定历史范围')
    let start: Position
    if (options.cursor) {
      const bookmark = this.bookmarks.get(options.cursor)
      check(
        bookmark &&
          bookmark.link === d.link.id &&
          bookmark.turn === current?.messageId &&
          bookmark.expires > Date.now(),
        '历史分页凭证无效或过期，请从第一页重新查询'
      )
      start = bookmark.position
    } else {
      const at = current?.createdAt ?? Date.now() + 1
      const until = Math.min(options.before ?? at, at)
      start = { until, anchor: until === at && options.before !== at ? current?.messageId : undefined }
    }
    const timeout = AbortSignal.timeout(12000)
    const result = await interruptible(
      this.read(
        d,
        'manual',
        start,
        options.limit ?? FIRST,
        timeout,
        undefined,
        valid,
        current?.messageId
      ),
      timeout
    )
    check(valid(), 'MCP 凭证已失效')
    return result
  }

  private async read(
    d: Destination,
    mode: History['mode'],
    start: Position,
    limit: number,
    signal: AbortSignal,
    previous?: HistoryPoint,
    valid?: () => boolean,
    turn?: string
  ): Promise<Selection> {
    const manual = mode === 'manual'
    const collected: HistoryItem[] = []
    const sources: Resource[] = []
    let remaining = (manual ? TOOL_CHARS : AUTO_CHARS) - 2
    const ids = new Set<string>(),
      pages = new Set<string>()
    let passed = !!start.passedAnchor
    let pageToken = start.pageToken
    let resume = start.resumeAt
    const done = (more?: Position): Selection => {
      if (previous?.createdAt === start.until && !passed) return skipLateMention()
      return {
        status: 'ok',
        mode,
        messages: collected.reverse(),
        sources,
        truncated: !!more || collected.some((m) => m.clipped),
        ...(more && manual ? { nextCursor: this.remember(d, turn, more) } : {}),
      }
    }
    // Read the newest rows first to keep the most relevant context when the budget runs out.
    for (let page = 0; page < 10; page++) {
      signal.throwIfAborted()
      check(!valid || valid(), 'MCP 凭证已失效')
      check(!pages.has(pageToken ?? ''), '飞书历史消息分页重复')
      pages.add(pageToken ?? '')
      const query = { since: start.since, until: start.until, pageToken }
      const result = await this.transport.listHistory(d, query)
      signal.throwIfAborted()
      check(!valid || valid(), 'MCP 凭证已失效')
      const rows = result.items.slice().sort((a, b) => Number(b.create_time) - Number(a.create_time))
      if (resume) {
        const index = rows.findIndex((row) => row.message_id === resume)
        check(index >= 0, '历史页已更新，请从第一页重新查询')
        rows.splice(0, index)
        resume = undefined
      }
      for (const row of rows) {
        if (!belongs(this.store, d, row)) continue
        const id = row.message_id!
        const time = Number(row.create_time)
        if (!Number.isSafeInteger(time) || time <= 0) continue
        if (id === start.anchor) {
          passed = true
          continue
        }
        if (previous && (id === previous.messageId || time < previous.createdAt)) return done()
        // IDs are not ordered. Use provider order for ties only once the anchor is visible.
        if (time > start.until || (time === start.until && !passed)) continue
        if (row.deleted || ids.has(id)) continue
        ids.add(id)
        if (!manual) {
          const sender = row.sender
          if (
            sender?.id === d.bot.appId ||
            sender?.id === d.bot.openId ||
            sender?.open_bot_id === d.bot.openId
          )
            continue
          if (this.store.seen(d.bot.appId, id)) continue
        }
        const entry = item(row, time)
        const size = JSON.stringify(entry).length
        if (collected.length >= limit || (collected.length > 0 && size + 1 > remaining))
          return done({ ...query, anchor: start.anchor, passedAnchor: passed, resumeAt: id })
        // Extract from the original post, even if its text needs clipping.
        // Only include selected rows after scope, cursor and deletion checks.
        sources.push(...resources(id, entry.type, row.body?.content ?? ''))
        collected.push(fit(entry, remaining))
        remaining -= size + 1
      }
      if (!result.next) return done()
      pageToken = result.next
    }
    if (!manual && collected.length === 0) throw new Problem('本次查询尚未找到触发消息之前的历史')
    return done({ ...start, resumeAt: undefined, passedAnchor: passed, pageToken })
  }
}
