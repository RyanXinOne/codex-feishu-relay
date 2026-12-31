import React, { useState, useEffect, useRef, type ReactNode, type FormEvent } from 'react'
import { clientToml } from '../src/codex/config.ts'
import {
  Play,
  X,
  MessagesSquare,
  CircleAlert,
  Copy,
  KeyRound,
  Pause,
  Trash2,
  Check,
  ArrowLeftRight,
  UsersRound,
  RefreshCw,
  Search,
} from 'lucide-react'
import {
  type Access,
  type Link,
  type Overview,
  type Session,
  type RoomChoices,
  type WriterPreview,
} from '../src/model.ts'
import { TopicPicker } from './TopicPicker.tsx'
import {
  type Dialog,
  Avatar,
  addressLabel,
  activity,
  takeoverLabel,
  api,
  detailError,
  accessLabel,
  workspaceLabel,
  modelLabel,
} from './shared.tsx'
import { Guide } from './Guide.tsx'

function Info({ items }: { items: [string, ReactNode][] }) {
  return (
    <dl>
      {items.map(([field, value]) => (
        <React.Fragment key={field}>
          <dt>{field}</dt>
          <dd>{value}</dd>
        </React.Fragment>
      ))}
    </dl>
  )
}
export function Modal({
  d,
  data,
  open,
  close,
  refresh,
  notify,
}: {
  d: Dialog
  data: Overview
  open: (d: Dialog) => void
  close: () => void
  refresh: () => Promise<void>
  notify: (m: string) => void
}) {
  const [error, fail] = useState(''),
    [working, busy] = useState(false)
  const [token, setToken] = useState(''),
    [shared, setShared] = useState(false),
    [list, setList] = useState<Session[]>([]),
    [cursor, next] = useState<string | undefined>()
  const [session, setSession] = useState(''),
    [manual, setManual] = useState(false)
  const available = data.bots.flatMap((b) => b.rooms.map((r) => ({ b, r })))
  const first =
    available.find(({ b, r }) => !data.links.some((l) => l.appId === b.appId && l.chatId === r.chatId)) ??
    available.find(
      ({ b, r }) => !data.links.some((l) => l.appId === b.appId && l.chatId === r.chatId && !l.threadId)
    )
  const [appId, setAppId] = useState(first?.b.appId || data.bots[0].appId)
  const [chatId, setChatId] = useState(first?.r.chatId || '')
  const [preferTopic, setTopicMode] = useState(false)
  const [rooms, setRooms] = useState<RoomChoices>()
  const [roomRevision, reloadRooms] = useState(0)
  const [filter, setFilter] = useState<string>()
  const query = filter?.trim().toLowerCase()
  const matches = (rooms?.items || []).filter(
    (r) => !query || r.name.toLowerCase().includes(query) || r.chatId.toLowerCase().includes(query)
  )
  const duplicates = new Set<string>()
  const names = new Set<string>()
  for (const { name } of rooms?.items || []) {
    if (names.has(name)) duplicates.add(name)
    names.add(name)
  }
  const currentBot = data.bots.find((b) => b.appId === appId)!
  const [pick, setPick] = useState('')
  const [name, setName] = useState('')
  const address = matches.find((r) => r.chatId === chatId)
  const topics = data.topics.filter((t) => t.appId === appId && t.chatId === chatId)
  const conflict = (thread?: string) =>
    data.links.find((l) => l.chatId === chatId && l.appId === appId && l.threadId === thread)
  const group = address && conflict()
  const hasTopics =
    !!address && data.links.some((l) => l.appId === appId && l.chatId === chatId && !!l.threadId)
  const topicMode = !group && (hasTopics || preferTopic)
  const threadId = topicMode ? pick : undefined
  const taken = !address || (topicMode && !threadId) ? undefined : conflict(threadId)
  const valid = !taken && (!topicMode || !!pick)
  const topicName = topicMode
    ? name.trim() || topics.find((t) => t.threadId === threadId)?.name || undefined
    : undefined
  function updateRoom(chat: string) {
    setChatId(chat)
    setPick('')
    setName('')
    fail('')
  }
  useEffect(() => {
    if (d.kind !== 'create') return
    let current = true
    void api({ op: 'rooms', appId }).then(
      (result: RoomChoices) => {
        if (!current) return
        setRooms(result)
        if (chatId && !result.items.some((r) => r.chatId === chatId)) updateRoom('')
      },
      (e) => {
        if (current) setRooms({ items: [], warning: detailError(e) })
      }
    )
    return () => {
      current = false
    }
  }, [d.kind, appId, roomRevision])
  const dialog = useRef<HTMLDialogElement>(null)
  const link = 'id' in d ? data.links.find((l) => l.id === d.id) : undefined
  const covered =
    !!link?.threadId &&
    data.links.some((l) => !l.threadId && l.appId === link.appId && l.chatId === link.chatId)
  const resident = data.deliveryMode === 'resident'
  const [acceptQueued, acknowledge] = useState(false)
  const model = link && modelLabel(link.session)
  const takeover = link && data.takeover[link.id]
  const [writer, showWriter] = useState<WriterPreview>()
  const [confirmed, confirmStop] = useState(false)
  useEffect(() => {
    if (takeover?.state !== 'waiting' || !writer) return
    const timer = setTimeout(
      () => {
        showWriter(undefined)
        confirmStop(false)
        fail('确认已过期，请重新查看占用进程。')
      },
      Math.max(0, writer.expires - Date.now())
    )
    return () => clearTimeout(timer)
  }, [writer, takeover?.state])
  useEffect(() => {
    if (takeover?.state !== 'waiting') {
      showWriter(undefined)
      confirmStop(false)
    }
  }, [takeover?.state])
  async function inspect() {
    if (!link || working) return
    busy(true)
    fail('')
    confirmStop(false)
    try {
      showWriter(await api({ op: 'inspectWriter', id: link.id }))
    } catch (e) {
      fail(detailError(e))
    } finally {
      busy(false)
    }
  }
  const saved = d.kind === 'access' ? data.defaultAccess : (link?.access ?? '')
  const [draft, setDraft] = useState<Access | ''>()
  const access = draft ?? saved
  const full = (access || data.defaultAccess) === 'full'
  const permissions = (
    <div className="access-editor">
      <label htmlFor="access">{d.kind === 'access' ? '本机默认权限' : '独立执行权限'}</label>
      <select
        id="access"
        value={access}
        disabled={working || takeover?.state === 'releasing'}
        onChange={(e) => setDraft(e.target.value as Access | '')}
      >
        {d.kind !== 'access' && <option value="">跟随本机 · {accessLabel(data)}</option>}
        <option value="workspace">{workspaceLabel(data)}</option>
        <option value="full">Full Access · 完全访问</option>
      </select>
      {full ? (
        <div className="access-warning">
          这里的任何真人或机器人都可通过 @ 让 Codex
          读写工作区外的文件、查看其他本机会话、联网和执行命令，无需逐次审批。回复对群成员可见。
        </div>
      ) : (
        <p className="muted">
          可直接修改工作区文件。
          {data.review === 'user' ? '需要授权时由飞书真人审批。' : '需要扩大权限时先自动审批。'}
          本位置任一真人都能处理发到这里的审批请求。
        </p>
      )}

      {d.kind === 'link' && link && saved !== access && (
        <div className="access-row">
          <button type="button" disabled={working} onClick={() => setDraft(undefined)}>
            取消更改
          </button>
          <button
            type="button"
            className="primary"
            disabled={working || takeover?.state === 'releasing'}
            onClick={() => act({ op: 'access', id: link.id, access: access || null }, '绑定权限已更新')}
          >
            保存绑定权限
          </button>
        </div>
      )}
    </div>
  )
  const bot = (l: Link) => data.bots.find((b) => b.appId === l.appId)
  const fetchList = async (page?: string) => {
    busy(true)
    try {
      const result = await api({ op: 'list', cursor: page })
      const options: Session[] = result.items.filter(
        (s: Session) => !data.links.some((l) => l.session.id === s.id)
      )
      setList((old) => (page ? [...old, ...options] : options))
      if (!page) setSession(options[0]?.id || '')
      next(result.cursor || undefined)
    } catch (e) {
      fail(detailError(e))
    } finally {
      busy(false)
    }
  }
  useEffect(() => {
    const el = dialog.current!
    el.showModal()
    if (d.kind === 'create') void fetchList()
    return () => el.close()
  }, [])
  async function act(payload: unknown, msg: string) {
    if (working) return
    busy(true)
    fail('')
    try {
      const result = await api(payload)
      if (result.token) {
        setToken(result.token)
        return
      }
      await refresh()
      close()
      notify(msg)
    } catch (e) {
      fail(detailError(e))
    } finally {
      busy(false)
    }
  }
  function submit(e: FormEvent) {
    e.preventDefault()
    if (d.kind === 'create' && address && valid && session.trim())
      void act(
        {
          op: 'bind',
          appId,
          chatId,
          threadId,
          topicName,
          sessionId: session.trim(),
          access: access || undefined,
        },
        resident ? '已保存绑定，Relay 正在尝试接管' : '已保存绑定，按需接收飞书消息'
      )
  }
  const titles = {
    mode: d.kind === 'mode' && d.target === 'resident' ? '开启常驻独占？' : '切回按需模式？',
    create: '新建绑定',
    guide: '接入指南',
    access: '修改默认权限',
    link: '绑定详情',
    remove: '解除绑定',
    token: '独立 MCP 配置',
  }
  const mcp = clientToml(data, token, shared)
  return (
    <dialog
      ref={dialog}
      onCancel={close}
      onClick={(e) => {
        if (e.target === dialog.current) close()
      }}
    >
      <div className="modal-inner">
        <div className="panel-head">
          <h2>{titles[d.kind]}</h2>
          <button className="close" aria-label="关闭" onClick={close}>
            <X />
          </button>
        </div>
        <div className="modal-body">
          {d.kind === 'guide' && <Guide />}
          {d.kind === 'mode' && (
            <>
              <p>
                统一应用于本机 {data.links.filter((l) => l.enabled).length}{' '}
                条已启用的绑定和以后新建的绑定。已暂停的绑定保持暂停，执行权限不变。
              </p>
              {d.target === 'resident' ? (
                <>
                  <p>
                    <strong>随时插话。</strong> Relay 持续接管会话，在飞书 @
                    机器人就能把补充要求直接插入当前工作，无需等下一轮。
                  </p>
                  <p>
                    <strong>限制 App 操作。</strong> 接管期间无法在 Codex App
                    中直接操作这些会话。暂停单条绑定或关闭此开关，等释放后就能继续使用 App。
                  </p>
                  <p className="muted">
                    请先处理完 App 中的工作和排队消息。接管前收到的新 @ 不会排队，需在接管后重新发送。
                  </p>
                  {data.awaitingReply.length > 0 && (
                    <div className="access-warning">
                      有 {data.awaitingReply.length}{' '}
                      条绑定仍在等桌面端回信。已提交的消息无法撤回，切换时不会重发。
                      <label className="shared-choice">
                        <input
                          type="checkbox"
                          checked={acceptQueued}
                          onChange={(e) => acknowledge(e.target.checked)}
                        />
                        已在 Codex App 中核对工作和队列
                      </label>
                    </div>
                  )}
                </>
              ) : (
                <>
                  <p>
                    释放本机所有已接管的会话，恢复 rc.4 的按需模式。之后可在 Codex App
                    中直接操作这些会话。
                  </p>
                  <p className="muted">
                    Relay 执行时仍可随时插话。App 占用会话时，飞书消息默认进入原生队列，沿用 App
                    会话的权限。回信需要配置桌面端 MCP。
                  </p>
                </>
              )}
              {data.modeBlocked && (
                <div className="hint" role="status">
                  <CircleAlert />
                  {data.modeBlocked}
                </div>
              )}
              <div className="actions">
                <button onClick={close} disabled={working}>
                  取消
                </button>
                <button
                  className="primary"
                  disabled={
                    working ||
                    !!data.modeBlocked ||
                    (d.target === 'resident' && data.awaitingReply.length > 0 && !acceptQueued)
                  }
                  onClick={() =>
                    act(
                      { op: 'deliveryMode', mode: d.target, ...(acceptQueued && { acceptQueued: true }) },
                      d.target === 'resident'
                        ? '已开启常驻独占，正在接管会话'
                        : '已释放会话，切回按需模式'
                    )
                  }
                >
                  {working ? '切换中…' : d.target === 'resident' ? '开启常驻独占' : '切回按需模式'}
                </button>
              </div>
            </>
          )}
          {d.kind === 'access' && (
            <>
              <p>
                影响本机跟随默认权限的 {data.links.filter((l) => !l.access).length}{' '}
                条绑定，以及以后新建的绑定。单独设置过权限的绑定保持不变。
              </p>
              {permissions}
              <div className="actions">
                <button onClick={close}>取消</button>
                <button
                  className="primary"
                  disabled={working || !access || access === saved}
                  onClick={() => act({ op: 'defaultAccess', access }, '本机默认权限已更新')}
                >
                  保存默认权限
                </button>
              </div>
            </>
          )}
          {d.kind === 'link' && link && (
            <>
              <div className="summary">
                <Avatar i={data.bots.findIndex((b) => b.appId === link.appId)} />
                <strong>{bot(link)?.name || link.appId}</strong>
                <ArrowLeftRight size={16} />
                <strong>{link.session.name}</strong>
              </div>
              <Info
                items={[
                  ['飞书群', bot(link)?.rooms.find((r) => r.chatId === link.chatId)?.name || link.chatId],
                  [
                    '绑定范围',
                    link.threadId
                      ? '指定话题 · ' + (link.topicName || link.threadId)
                      : '普通群聊及群内全部话题',
                  ],
                  ['群 ID', link.chatId],
                  ...(link.threadId ? [['话题 ID', link.threadId] as [string, string]] : []),
                  ['项目', link.session.project],
                  ['模型', model?.model],
                  ['思考强度', model?.fullEffort],
                  ['会话 ID', link.session.id],
                  ['应用 ID', link.appId],
                  [resident ? '接管状态' : '绑定状态', takeoverLabel[data.takeover[link.id].state]],
                  ...(data.waiting[link.id]
                    ? [['当前工作', activity(data, link.id)] as [string, string]]
                    : []),
                ]}
              />
              {takeover?.detail && (
                <div className="hint">
                  <CircleAlert />
                  {takeover.detail}
                </div>
              )}
              {resident && (takeover?.state === 'waiting' || takeover?.state === 'error') && (
                <div className="takeover-tools">
                  <p>Relay 会自动重试。接管前收到的 @ 不会执行或排队，请在接管成功后重新发送。</p>
                  <div className="actions">
                    {takeover.state === 'waiting' && !writer && (
                      <button disabled={working} onClick={inspect}>
                        查看占用进程
                      </button>
                    )}
                    <button
                      disabled={working}
                      onClick={() => act({ op: 'retry', id: link.id }, '正在重新接管会话')}
                    >
                      <RefreshCw />
                      重试接管
                    </button>
                  </div>
                  {takeover.state === 'waiting' && writer && (
                    <div className="writer-warning">
                      <strong>强制结束会中断整个 App Server 上的工作</strong>
                      <p>
                        建议先在原客户端释放会话。此进程持有 {writer.threads}{' '}
                        个会话的写锁，强制结束可能丢失未保存的进度。原客户端也可能自动重启。
                      </p>
                      <Info
                        items={[
                          ['进程号', String(writer.pid)],
                          ['启动时间', writer.started],
                          ['可执行文件', writer.executable],
                          ['涉及的绑定', writer.bindings.join('、') || link.session.name],
                        ]}
                      />
                      <label>
                        <input
                          type="checkbox"
                          disabled={working}
                          checked={confirmed}
                          onChange={(e) => confirmStop(e.target.checked)}
                        />
                        我确认可以中断该进程上的所有会话
                      </label>
                      <div className="actions">
                        <button
                          disabled={working}
                          onClick={() => {
                            showWriter(undefined)
                            confirmStop(false)
                          }}
                        >
                          取消
                        </button>
                        <button
                          className="danger"
                          disabled={working || !confirmed}
                          onClick={() => {
                            const key = writer.ticket
                            showWriter(undefined)
                            confirmStop(false)
                            void act(
                              { op: 'stopWriter', id: link.id, ticket: key, confirm: true },
                              '已发送结束信号，Relay 正在重试接管'
                            )
                          }}
                        >
                          强制结束进程
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
              {permissions}
              {data.errors[link.id] && (
                <div className="error" role="alert">
                  {data.errors[link.id]}
                </div>
              )}
              {covered && (
                <div className="hint">
                  <CircleAlert />
                  该群已由群聊绑定统一管理，此话题绑定已暂停。解除群聊绑定后才能重新启用。
                </div>
              )}
              {data.waiting[link.id] && (
                <div className="hint">
                  <CircleAlert />
                  {data.waiting[link.id] === 'approval'
                    ? '等待原位置的真人审批。直接 @ 机器人说「可以，继续吧」或「先别执行了」。多条审批时请引用对应消息。'
                    : '等待飞书答复。在原群或话题直接 @ 机器人回答即可。'}
                </div>
              )}
              {data.contextWarnings?.[link.id] && (
                <div className="hint">
                  <CircleAlert />
                  {data.contextWarnings[link.id]} 请核对历史读取权限和网络。
                </div>
              )}
              <p className="muted">
                {resident
                  ? '暂停后停止接收新工作，等当前轮次结束即可在 Codex App 中操作会话。'
                  : '按需模式下暂停会中断 Relay 正在执行的工作。已交给 Codex App 的消息无法撤回。'}
              </p>
              <div className="actions split">
                <button className="danger-text" onClick={() => open({ kind: 'remove', id: link.id })}>
                  <Trash2 />
                  解除绑定
                </button>
                <button disabled={!link.enabled} onClick={() => open({ kind: 'token', id: link.id })}>
                  <KeyRound />
                  MCP 配置
                </button>
                <button
                  disabled={working || covered || saved !== access || takeover?.state === 'releasing'}
                  className="primary"
                  onClick={() =>
                    act(
                      { op: 'toggle', id: link.id, enabled: !link.enabled },
                      resident
                        ? link.enabled
                          ? '已停止接收新工作，正在释放会话'
                          : '已启用绑定，正在接管'
                        : link.enabled
                          ? '已暂停绑定'
                          : '已启用绑定'
                    )
                  }
                >
                  {link.enabled ? <Pause /> : <Play />}
                  {link.enabled ? '暂停' : '启用'}
                </button>
              </div>
            </>
          )}
          {link && d.kind === 'remove' && (
            <>
              <p>
                解除「{link.session.name}」与「{bot(link)?.name || link.appId}·{' '}
                {addressLabel(link, bot(link))}
                」的绑定？解除后将中断这条绑定由 Relay 执行的工作并撤销独立 MCP 凭证。
                {resident ? 'Relay 将释放会话。' : '已入队的消息无法撤回。'}
                {!link.threadId && '群内全部话题也将停止接收新请求。已暂停的旧话题绑定需要手动启用。'}
              </p>
              <div className="actions">
                <button onClick={close}>取消</button>
                <button
                  className="danger"
                  disabled={working}
                  onClick={() => act({ op: 'delete', id: link.id }, '已解除绑定')}
                >
                  确认解除
                </button>
              </div>
            </>
          )}
          {link && d.kind === 'token' && (
            <>
              <p>
                多个桌面会话共用一份配置时，请使用「接入配置 → 桌面端
                MCP」。此处生成的凭证只对应当前绑定。
              </p>
              <div className="hint">
                <KeyRound />
                持有此配置的客户端可以代表「{bot(link)?.name}」在「{addressLabel(link, bot(link))}
                」发言，也能读取这个位置的历史消息。只在隔离的 Codex 配置中使用。
              </div>
              <label className="shared-choice">
                <input type="checkbox" checked={shared} onChange={(e) => setShared(e.target.checked)} />
                仅启用并预授权五个聊天工具
              </label>
              {shared && (
                <p className="muted">
                  允许免确认调用上下文、历史、提问、发送和回复工具。该配置不会改变会话的接管状态。
                </p>
              )}
              {token ? (
                <>
                  <pre>{mcp}</pre>
                  <p className="muted">凭证仅显示一次。暂停绑定或重新生成即可撤销。</p>
                  <div className="actions">
                    <button onClick={close}>完成</button>
                    <button
                      className="primary"
                      onClick={async () => {
                        try {
                          await navigator.clipboard.writeText(mcp)
                          notify('配置已复制')
                        } catch {
                          fail('请手动复制配置')
                        }
                      }}
                    >
                      <Copy />
                      复制配置
                    </button>
                  </div>
                </>
              ) : (
                <div className="actions">
                  <button onClick={close}>取消</button>
                  <button
                    className="primary"
                    disabled={working}
                    onClick={() => act({ op: 'token', id: link.id }, '')}
                  >
                    生成并替换旧凭证
                  </button>
                </div>
              )}
            </>
          )}
          {d.kind === 'create' && (
            <form onSubmit={submit}>
              <label>
                Codex 会话
                {
                  <button
                    type="button"
                    className="inline"
                    onClick={() => {
                      setManual(!manual)
                      setSession('')
                      fail('')
                    }}
                  >
                    {manual ? '选择已有会话' : '输入会话 ID'}
                  </button>
                }
              </label>
              {manual ? (
                <input
                  autoFocus
                  required
                  value={session}
                  placeholder="本机 Codex 会话 UUID"
                  onChange={(e) => setSession(e.target.value)}
                />
              ) : (
                <select
                  required
                  value={session}
                  aria-label="Codex 会话"
                  onChange={(e) => setSession(e.target.value)}
                >
                  <option value="">
                    {working ? '正在读取本机会话…' : list.length ? '请选择会话' : '暂无可用会话'}
                  </option>
                  {list.map((s) => (
                    <option value={s.id} key={s.id}>
                      {s.name} · {s.project}
                    </option>
                  ))}
                </select>
              )}
              {!manual && cursor && (
                <button
                  className="inline"
                  type="button"
                  disabled={working}
                  onClick={() => fetchList(cursor)}
                >
                  加载更多
                </button>
              )}
              <label htmlFor="bot">本机机器人</label>
              <select
                id="bot"
                value={appId}
                onChange={(e) => {
                  if (e.target.value === appId) return
                  setRooms(undefined)
                  setAppId(e.target.value)
                  setFilter(undefined)
                  updateRoom('')
                }}
              >
                {data.bots.map((b) => (
                  <option value={b.appId} key={b.appId}>
                    {b.name}
                  </option>
                ))}
              </select>
              <div className="room-heading">
                <label htmlFor="room">飞书群</label>
                {rooms && !rooms.warning && (
                  <span className="muted" role="status">
                    已加入 {rooms.items.length} 个群
                  </span>
                )}
                <button
                  className="inline"
                  type="button"
                  aria-label="搜索群聊"
                  aria-expanded={filter !== undefined}
                  onClick={() => setFilter(filter === undefined ? '' : undefined)}
                >
                  <Search size={14} />
                  {filter === undefined ? '搜索' : '收起'}
                </button>
                <button
                  className="inline"
                  type="button"
                  aria-label="刷新群列表"
                  disabled={!rooms}
                  onClick={() => {
                    setRooms(undefined)
                    fail('')
                    reloadRooms((n) => n + 1)
                  }}
                >
                  <RefreshCw size={14} className={rooms ? '' : 'spin'} />
                  {rooms ? '刷新' : '读取中'}
                </button>
              </div>
              {filter !== undefined && (
                <input
                  autoFocus
                  className="room-search"
                  type="search"
                  placeholder="搜索群名或群 ID"
                  aria-label="搜索群名或群 ID"
                  value={filter}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') e.preventDefault()
                  }}
                  onChange={(e) => setFilter(e.target.value)}
                />
              )}
              <select
                id="room"
                required
                value={address?.chatId || ''}
                disabled={!matches.length}
                title={address?.chatId}
                onChange={(e) => updateRoom(e.target.value)}
              >
                <option value="">
                  {!rooms
                    ? '正在读取飞书群…'
                    : matches.length
                      ? '请选择飞书群'
                      : query
                        ? '没有匹配的群'
                        : rooms.warning
                          ? '群列表暂不可用'
                          : '机器人尚未加入可用群'}
                </option>
                {matches.map((r) => (
                  <option key={r.chatId} value={r.chatId}>
                    {r.name}
                    {r.external ? ' · 外部群' : ''}
                    {duplicates.has(r.name) ? ' · ' + r.chatId : ''}
                  </option>
                ))}
              </select>
              {rooms?.warning && (
                <div className="error" role="alert">
                  {rooms.warning}
                </div>
              )}
              <div className="room-help">
                找不到目标群？在飞书目标群的「设置 → 群机器人」中添加「{currentBot.name}」，再刷新群列表。
              </div>
              <label>绑定范围</label>
              <div className="mode-switch" role="group" aria-label="绑定范围">
                <button
                  type="button"
                  aria-pressed={!topicMode}
                  disabled={hasTopics && !group}
                  onClick={() => {
                    setTopicMode(false)
                    setPick('')
                    setName('')
                  }}
                >
                  <UsersRound />
                  普通群聊
                </button>
                <button
                  type="button"
                  disabled={!!group}
                  aria-pressed={topicMode}
                  onClick={() => setTopicMode(true)}
                >
                  <MessagesSquare />
                  指定话题
                </button>
              </div>
              {topicMode && hasTopics && (
                <div className="room-help">若要改绑整群，请先解除该机器人在此群的全部话题绑定。</div>
              )}
              {topicMode && !address && (
                <div className="room-help">先选择飞书群，即可自动查找群内话题。</div>
              )}
              {topicMode && address && (
                <>
                  <TopicPicker
                    key={appId + ':' + chatId}
                    api={api}
                    appId={appId}
                    chatId={chatId}
                    known={topics}
                    botName={currentBot.name}
                    refreshKnown={refresh}
                    pick={pick}
                    taken={(id) => !!conflict(id)}
                    onPick={(id) => {
                      setPick(id)
                      setName('')
                    }}
                  />
                  <label htmlFor="topicName">
                    话题备注 <small>可选，仅本机显示</small>
                  </label>
                  <input
                    id="topicName"
                    maxLength={60}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder={
                      topics.find((t) => t.threadId === threadId)?.name || '例如，支付接口联调'
                    }
                  />
                </>
              )}
              {taken ? (
                <div className="error" role="alert">
                  {topicMode ? '该话题' : '该机器人的普通群聊'}已绑定「{taken.session.name}」。
                  {topicMode ? '请选择其他话题。' : '群聊绑定包含全部话题，解除后才能单独绑定话题。'}
                </div>
              ) : (
                <div className="hint binding-hint">
                  <CircleAlert />
                  {topicMode
                    ? '只响应此话题内的 @，其他话题可绑定不同会话。'
                    : '群聊和全部话题共用同一会话和权限。任何成员或机器人都能 @ 它发指令，回复留在原群或原话题。Codex 可读取该位置未 @ 它的前文。'}
                </div>
              )}
              {permissions}
              <p className="muted">
                {resident
                  ? '常驻独占已开启。接管后可随时从飞书插话。要在 Codex App 中直接操作，请先暂停绑定。'
                  : data.desktopQueue
                    ? '按需模式下可直接使用 Codex App。App 占用时消息会排队并沿用该会话的权限，回信需要桌面端 MCP。'
                    : '按需模式下可直接使用 Codex App。当前环境未启用桌面端排队。'}
              </p>
              <div className="actions">
                <button type="button" onClick={close}>
                  取消
                </button>
                <button className="primary" disabled={working || !session.trim() || !address || !valid}>
                  <Check />
                  确认绑定
                </button>
              </div>
            </form>
          )}
          {error && (
            <div className="error" role="alert">
              {error}
            </div>
          )}
        </div>
      </div>
    </dialog>
  )
}
