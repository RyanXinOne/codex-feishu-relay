import {
  check,
  messageIdSchema,
  threadIdSchema,
  type HistoryPage,
  type HistoryRow,
  type Topic,
  type TopicPage,
  type TopicPreview,
} from '../model.ts'
import { ticket } from '../core/store.ts'

export interface TopicSource {
  topicPage(appId: string, chatId: string, pageToken?: string): Promise<HistoryPage>
}

// The admin picker needs a short label, never the entire message or arbitrary card JSON.
function preview(row: HistoryRow): string {
  let text = ''
  try {
    const body = JSON.parse(row.body?.content || '{}')
    if (row.msg_type === 'text' && typeof body.text === 'string') text = body.text
    if (row.msg_type === 'post') {
      const post = body.zh_cn ?? body.en_us ?? body
      const title = typeof post.title === 'string' ? post.title : ''
      const pieces = Array.isArray(post.content)
        ? post.content
            .flat()
            .map((p: unknown) =>
              p && typeof p === 'object' && 'text' in p && typeof p.text === 'string' ? p.text : ''
            )
        : []
      text = [title, ...pieces].join(' ')
    }
  } catch {
    /* Non-text message. */
  }
  for (const m of row.mentions ?? []) {
    if (m.key && m.name) text = text.replaceAll(m.key, () => '@' + m.name)
  }
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean) return Array.from(clean).slice(0, 120).join('')
  if (row.msg_type === 'image') return '图片话题'
  if (row.msg_type === 'file') return '文件话题'
  return '无文字标题的话题'
}

type Paging = { appId: string; chatId: string; token: string; expires: number }
const lifetime = 15 * 60 * 1000
// Only the local admin may browse. Neither previews nor unselected messages go into SQLite or Codex.
export class TopicDirectory {
  private pages = new Map<string, Paging>()
  private roots = new Map<string, { rootId: string; expires: number }>()
  private key(appId: string, chatId: string, threadId: string) {
    return JSON.stringify([appId, chatId, threadId])
  }
  resolve(appId: string, chatId: string, threadId: string): Topic | undefined {
    const found = this.roots.get(this.key(appId, chatId, threadId))
    if (found && found.expires > Date.now()) return { appId, chatId, threadId, rootId: found.rootId }
  }
  async read(source: TopicSource, appId: string, chatId: string, cursor?: string): Promise<TopicPage> {
    const now = Date.now()
    for (const [id, row] of this.pages) if (row.expires <= now) this.pages.delete(id)
    for (const [id, row] of this.roots) if (row.expires <= now) this.roots.delete(id)
    const previous = cursor ? this.pages.get(cursor) : undefined
    if (cursor)
      check(
        previous && previous.appId === appId && previous.chatId === chatId,
        '话题分页已过期或不属于此群，请刷新话题列表'
      )
    let token = previous?.token
    const items = new Map<string, TopicPreview>()
    const used = new Set<string>()
    let scanned = 0
    // Up to two pages per request. The client may continue from an opaque, room-scoped cursor.
    for (let i = 0; i < 2; i++) {
      if (token) used.add(token)
      const page = await source.topicPage(appId, chatId, token)
      scanned += page.items.length
      for (const row of page.items) {
        if (row.chat_id !== chatId || row.deleted || !row.thread_id || !row.message_id) continue
        if (
          !threadIdSchema.safeParse(row.thread_id).success ||
          !messageIdSchema.safeParse(row.message_id).success
        )
          continue
        if (row.root_id && row.root_id !== row.message_id) continue
        if (items.has(row.thread_id)) continue
        const createdAt = Number(row.create_time)
        items.set(row.thread_id, {
          threadId: row.thread_id,
          title: preview(row),
          ...(Number.isSafeInteger(createdAt) && createdAt > 0 ? { createdAt } : {}),
        })
        const key = this.key(appId, chatId, row.thread_id)
        this.roots.delete(key)
        this.roots.set(key, { rootId: row.message_id, expires: now + lifetime })
      }
      token = page.next
      if (!token) break
      check(!used.has(token), '飞书重复返回同一页，请刷新话题列表')
    }
    const result: TopicPage = {
      items: [...items.values()],
      scanned,
    }
    if (token) {
      result.cursor = ticket()
      this.pages.set(result.cursor, { appId, chatId, token, expires: now + lifetime })
    }
    while (this.pages.size > 256) this.pages.delete(this.pages.keys().next().value!)
    while (this.roots.size > 5000) this.roots.delete(this.roots.keys().next().value!)
    return result
  }
}
