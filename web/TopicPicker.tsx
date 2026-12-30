import { useEffect, useRef, useState } from 'react'
import { Search, RefreshCw } from 'lucide-react'
import type { Topic, TopicPage } from '../src/model.ts'

export function RelayIdHelp({ botName = '机器人', expanded }: { botName?: string; expanded: boolean }) {
  return (
    <details className="relay-id-help" open={expanded}>
      <summary>
        找不到话题？用 <code>@{botName} /relay-id</code> 主动识别
      </summary>
      <ol>
        <li>
          在飞书打开尚未绑定的目标话题，从 @ 列表选中要绑定的机器人，再输入 <code>/relay-id</code>{' '}
          并发送，不加其他文字。
        </li>
        <li>
          回到「新建绑定」，点击「飞书话题」旁的「刷新」。如果看不到标题，可按「主动识别」后的时间查找。
        </li>
        <li>选中目标话题，点击「确认绑定」。</li>
      </ol>
      <div>识别时，Relay 只把话题加入本机列表，不会在飞书回复、启动 Codex 或自动绑定。</div>
    </details>
  )
}

type Props = {
  appId: string
  chatId: string
  known: Topic[]
  botName: string
  refreshKnown: () => Promise<void>
  pick: string
  onPick: (id: string) => void
  taken: (id: string) => boolean
  api: (payload: unknown) => Promise<TopicPage>
}

// Each instance belongs to exactly one (app, chat) pair. On a room switch React
// unmounts it, discarding ephemeral previews, paging tokens and late responses.
export function TopicPicker({
  appId,
  chatId,
  known,
  botName,
  refreshKnown,
  pick,
  onPick,
  taken,
  api,
}: Props) {
  const [page, setPage] = useState<TopicPage>({ items: [], scanned: 0 })
  const [loading, setLoading] = useState(true)
  const [warning, setWarning] = useState('')
  const [filter, setFilter] = useState<string>()
  const [request, setRequest] = useState<{ cursor?: string }>({})
  const remaining = useRef(0)
  const query = filter?.toLowerCase().trim()
  const byId = new Map(page.items.map((t) => [t.threadId, t.title]))
  const aliases = new Map(known.map((t) => [t.threadId, t.name]))
  for (const t of known) if (!byId.has(t.threadId)) byId.set(t.threadId, t.name || '')
  const matches = [...byId].filter(
    ([id, title]) => !query || [title, aliases.get(id)].some((s) => s?.toLowerCase().includes(query))
  )
  const times = new Map(page.items.map((t) => [t.threadId, t.createdAt]))
  const counts = new Map<string, number>()
  for (const title of byId.values()) counts.set(title, (counts.get(title) || 0) + 1)
  const label = (id: string, title: string) => {
    const date = times.get(id)
    if (date && counts.get(title)! > 1)
      return new Date(date).toLocaleString('zh-CN', { hour12: false }) + ' · ' + title
    return title || aliases.get(id) || '已识别的话题'
  }

  useEffect(() => {
    let current = true
    void api({ op: 'topics', appId, chatId, cursor: request.cursor })
      .then(
        (result) => {
          if (!current) return
          setPage((old) =>
            request.cursor
              ? {
                  items: old.items.concat(result.items),
                  scanned: old.scanned + result.scanned,
                  cursor: result.cursor,
                }
              : result
          )
          setWarning('')
        },
        (e) => {
          if (current)
            setWarning(
              (e instanceof Error ? e.message : '读取飞书话题失败') +
                '。可以刷新重试，或选择已主动识别的话题。'
            )
        }
      )
      .finally(() => {
        if (current) setLoading(false)
      })
    return () => {
      current = false
    }
  }, [api, appId, chatId, request])

  function load(cursor?: string) {
    setLoading(true)
    setRequest({ cursor })
  }
  // Search locally. On a miss, look further back without continuously crawling the chat.
  useEffect(() => {
    if (!query || matches.length || loading || warning || !page.cursor || !remaining.current) return
    const timer = setTimeout(() => {
      remaining.current--
      load(page.cursor)
    }, 400)
    return () => clearTimeout(timer)
  }, [query, matches.length, loading, warning, page.cursor])

  function choose(value: string) {
    setFilter(undefined)
    onPick(value)
  }
  const searching = loading || Boolean(query && page.cursor && !warning && remaining.current)
  return (
    <>
      <div className="room-heading">
        <label htmlFor={filter === undefined ? 'topic' : 'topic-search'}>飞书话题</label>
        <span className="muted" role="status">
          {loading ? '正在查找…' : query ? '匹配 ' + matches.length + ' 个' : '找到 ' + byId.size + ' 个'}
        </span>
        <button
          type="button"
          className="inline"
          aria-label="搜索话题"
          aria-expanded={filter !== undefined}
          onClick={() => setFilter(filter === undefined ? '' : undefined)}
        >
          <Search size={14} />
          {filter === undefined ? '搜索' : '收起'}
        </button>
        <button
          type="button"
          className="inline"
          aria-label="刷新话题列表"
          disabled={loading}
          onClick={() => {
            remaining.current = 0
            if (pick) onPick('')
            setFilter(undefined)
            void refreshKnown()
            load()
          }}
        >
          <RefreshCw size={14} className={loading ? 'spin' : ''} />
          刷新
        </button>
      </div>
      {filter !== undefined ? (
        <>
          <input
            id="topic-search"
            autoFocus
            type="search"
            className="room-search"
            aria-label="搜索话题关键词"
            placeholder="输入话题标题或首条消息关键词"
            value={filter}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.preventDefault()
            }}
            onChange={(e) => {
              if (pick) onPick('')
              setFilter(e.target.value)
              remaining.current = 2
            }}
          />
          <div className="topic-results">
            {matches.map(([id, title]) => (
              <button key={id} type="button" disabled={taken(id)} onClick={() => choose(id)}>
                <span>{label(id, title)}</span>
                {taken(id) && <small>已绑定</small>}
              </button>
            ))}
            {!matches.length && (
              <div className="muted">{searching ? '正在查找话题…' : '没有匹配的话题'}</div>
            )}
          </div>
        </>
      ) : (
        <select
          id="topic"
          required
          disabled={!byId.size}
          value={pick}
          onChange={(e) => choose(e.target.value)}
        >
          <option value="">
            {byId.size ? '请选择话题' : loading ? '正在读取群内话题…' : '暂未找到话题'}
          </option>
          {matches.map(([id, title]) => (
            <option key={id} value={id} disabled={taken(id)}>
              {label(id, title)}
              {taken(id) ? '（已绑定）' : ''}
            </option>
          ))}
        </select>
      )}
      {warning && (
        <div className="error" role="alert">
          {warning}
        </div>
      )}
      {page.cursor && (
        <div className="topic-more">
          <span className="muted">已查最近 {page.scanned} 条群消息</span>
          <button
            type="button"
            className="inline"
            disabled={loading}
            onClick={() => {
              remaining.current = 0
              load(page.cursor)
            }}
          >
            {query ? '继续搜索更早话题' : '加载更早话题'}
          </button>
        </div>
      )}
      <RelayIdHelp botName={botName} expanded={!!warning || (!searching && !matches.length)} />
    </>
  )
}
