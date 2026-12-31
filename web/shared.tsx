import { type ReactNode } from 'react'
import { Cable, Terminal, PanelsTopLeft, Braces, FlaskConical, Box, FileCode2 } from 'lucide-react'
import { type Link, type Overview, type SessionModel } from '../src/model.ts'

export type Dialog =
  | { kind: 'mode'; target: Overview['deliveryMode'] }
  | { kind: 'create' | 'guide' | 'access' }
  | { kind: 'link' | 'remove' | 'token'; id: string }
export function workspaceLabel(data: Overview) {
  return data.review === 'user' ? '工作区 · 飞书人工审批' : '工作区 · Approve for Me'
}
export function accessLabel(data: Overview) {
  return data.defaultAccess === 'full' ? 'Full Access' : workspaceLabel(data)
}
export type Bot = Overview['bots'][number]
export const states = {
  connected: '已连接',
  idle: '空闲',
  connecting: '连接中',
  failed: '连接失败',
  reconnecting: '重连中',
}
const tone = (i: number) => ['purple', 'blue', 'orange', 'green', 'rose'][i % 5] || 'purple'
export function Avatar({ i = 0 }: { i?: number }) {
  return (
    <span className={'avatar ' + tone(i)}>
      <svg viewBox="0 0 40 40" fill="none" aria-hidden>
        <g stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
          {i % 3 === 1 ? (
            <path d="M12 14 9 8m19 6 3-6" />
          ) : i % 3 === 2 ? (
            <path d="M15 15V8h10v7" />
          ) : (
            <path d="M20 14V8" />
          )}
          <path d="M5 21v5m30-5v5" strokeWidth="3.5" />
        </g>
        {i % 3 === 0 && <circle cx="20" cy="7" r="3" fill="currentColor" />}
        <rect x="7" y="12" width="26" height="21" rx={i % 3 === 2 ? 6 : 9} fill="currentColor" />
        <rect x="11" y="17" width="18" height="11" rx="5.5" fill="white" />
        <g stroke="currentColor" strokeWidth="2.7" strokeLinecap="round">
          <path d="M16 21.5v2M24 21.5v2" />
        </g>
      </svg>
    </span>
  )
}
export function Project({ i }: { i: number }) {
  const Icon = [Braces, PanelsTopLeft, FlaskConical, Box, FileCode2][i % 5] || Terminal
  return (
    <span className={'project ' + tone(i)}>
      <Icon size={21} />
    </span>
  )
}
export function Bird() {
  return (
    <svg viewBox="0 0 28 28" width="21" height="21" aria-hidden>
      <path fill="#13c5b5" d="M2 2.8Q11 12 25.4 10L18 16.6Q4 15.5 2 2.8" />
      <path fill="#2876f4" d="M1.6 19q12.6.3 21-9.9 2-2.4 4.3-1.4-3.6 15.5-14.2 17Q6 25 1.6 19" />
      <path fill="#00a4ff" d="M1.6 19q8.7.2 15.6-5.4L21 15Q10 24.8 1.6 19" />
    </svg>
  )
}
export function Brand({ version }: { version?: string }) {
  return (
    <div className="brand">
      <img src="/logo.svg" alt="" />
      <span>
        Relay
        {version && (
          <small className="version" title="当前运行的 Relay 版本">
            v{version}
          </small>
        )}
      </span>
    </div>
  )
}
const effortNames = new Map([
  ['none', '关闭'],
  ['minimal', '最低'],
  ['low', '低'],
  ['medium', '中'],
  ['high', '高'],
  ['xhigh', '极高'],
  ['max', '最高'],
  ['auto', '自动'],
])
export function modelLabel({ model, reasoningEffort }: SessionModel) {
  const raw = reasoningEffort || '未知'
  const effort = effortNames.get(raw)
  return {
    model: model || '模型未知',
    effort: effort || raw,
    fullEffort: effort ? effort + '（' + raw + '）' : raw,
  }
}
export function Empty({ children }: { children: ReactNode }) {
  return (
    <div className="empty">
      <Cable size={25} />
      {children}
    </div>
  )
}

export function addressLabel(link: Link, bot?: Bot) {
  const room = bot?.rooms.find((r) => r.chatId === link.chatId)?.name || link.chatId
  return link.threadId ? room + ' / ' + (link.topicName || link.threadId) : room
}
export function DestinationLabel({ link, bot }: { link: Link; bot?: Bot }) {
  return (
    <span className="node-body route-label" title={addressLabel(link, bot)}>
      <strong>
        {bot?.name || link.appId}{' '}
        <span className={'scope-tag ' + (link.threadId ? 'thread' : '')}>
          {link.threadId ? '指定话题' : '群聊含全部话题'}
        </span>
      </strong>
      <small>{addressLabel(link, bot)}</small>
    </span>
  )
}
export const takeoverLabel = {
  onDemand: '已启用',
  queued: '待回信',
  acquiring: '接管中',
  waiting: '等待释放',
  owned: '已接管',
  running: '工作中',
  releasing: '释放中',
  paused: '已暂停',
  error: '接管失败',
}
export function activity(data: Overview, id: string) {
  const waiting = data.waiting[id]
  if (waiting === 'approval') return '待审批'
  if (waiting === 'answer') return '待回答'
  return takeoverLabel[data.takeover[id].state]
}
export async function api(body?: unknown) {
  const res = await fetch(body ? '/api/action' : '/api/overview', {
    method: body ? 'POST' : 'GET',
    headers: {
      'X-Relay': 'console',
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + (sessionStorage.getItem('admin') || ''),
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  const data = await res.json()
  if (res.status === 401) throw new Error('login')
  if (!res.ok) throw new Error(data.error || '操作未成功')
  return data
}
export function detailError(e: unknown) {
  return e instanceof Error ? e.message : '本机服务未响应'
}
