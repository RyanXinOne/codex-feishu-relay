import { useState } from 'react'
import { LayoutGrid, Cable, ChevronRight, Plus, Terminal, ArrowLeftRight } from 'lucide-react'
import { type Overview } from '../src/model.ts'
import {
  type Dialog,
  Bird,
  Avatar,
  Project,
  Empty,
  DestinationLabel,
  activity,
  modelLabel,
} from './shared.tsx'

function SessionLabel({ link, data }: { link: Overview['links'][number]; data: Overview }) {
  const { model, effort, fullEffort } = modelLabel(link.session)
  return (
    <span className="node-body session-label">
      <strong>{link.session.name}</strong>
      <small title={link.session.project}>
        {(link.access ?? data.defaultAccess) === 'full' && (
          <span className="access-badge">Full Access</span>
        )}
        {link.session.project}
      </small>
      <small
        className="model-line"
        title={model + ' · 思考强度 ' + fullEffort + ' · 来自 Codex 当前或最近保存的配置'}
      >
        <span>{model}</span>
        <span className="effort">思考强度 {effort}</span>
      </small>
    </span>
  )
}

export function Diagram({ data, open }: { data: Overview; open: (d: Dialog) => void }) {
  const [compact, setCompact] = useState(data.links.length > 5)
  const links = data.links
  const rowHeight = 92
  const gap = 18
  const height = links.length * rowHeight + (links.length - 1) * gap
  const mid = height / 2
  const rows = links.map((link) => {
    const i = data.bots.findIndex((b) => b.appId === link.appId)
    return {
      link,
      i,
      bot: data.bots[i],
      failed: !!data.errors[link.id],
    }
  })
  return (
    <section className="panel">
      <div className="panel-head">
        <h2>受信任的会话</h2>
        <span className="count">{data.links.length}</span>
        {links.length > 0 && (
          <button className="text-btn" onClick={() => setCompact((v) => !v)}>
            {compact ? <LayoutGrid size={15} /> : <Cable size={15} />}
            {compact ? '连接图' : '列表视图'}
          </button>
        )}
      </div>
      {links.length === 0 ? (
        <Empty>
          <p>选择一个 Codex 会话，绑定机器人所在的群聊或话题。</p>
          <button className="primary" onClick={() => open({ kind: 'create' })}>
            <Plus />
            新建绑定
          </button>
        </Empty>
      ) : compact ? (
        <Links data={data} open={open} />
      ) : (
        <div className="canvas">
          <div className="columns">
            <span>
              <Terminal className="terminal" size={19} />
              Codex 会话
            </span>
            <span>
              <Bird />
              飞书机器人与会话
            </span>
          </div>
          <div className="diagram" style={{ gridAutoRows: rowHeight, rowGap: gap }}>
            <div className="wires">
              <svg
                viewBox={'0 0 400 ' + height}
                preserveAspectRatio="none"
                width="100%"
                height="100%"
                aria-hidden
              >
                {rows.map(({ link }, i) => {
                  const y = rowHeight / 2 + i * (rowHeight + gap)
                  const path =
                    'M0 ' +
                    y +
                    ' C110 ' +
                    y +
                    ' 90 ' +
                    mid +
                    ' 174 ' +
                    mid +
                    ' H226 C310 ' +
                    mid +
                    ' 290 ' +
                    y +
                    ' 400 ' +
                    y
                  return (
                    <g key={link.id} className={link.enabled ? '' : 'off'}>
                      <path d={path} className="base" />
                      <path d={path} className="flow" />
                    </g>
                  )
                })}
              </svg>
              <div className="hub">
                <span></span>
                <span></span>
                <img src="/logo.svg" alt="Relay" />
              </div>
            </div>
            {rows.map(({ link, i, bot, failed }, index) => (
              <button
                className={'pair ' + (link.enabled ? '' : 'off')}
                key={link.id}
                onClick={() => open({ kind: 'link', id: link.id })}
              >
                <span className="node source">
                  <Project i={index} />
                  <SessionLabel data={data} link={link} />
                  <b />
                </span>
                <ArrowLeftRight className="mobile-link" size={17} />
                <span className="node target">
                  <b />
                  <Avatar i={i} />
                  <DestinationLabel link={link} bot={bot} />
                  <span
                    className={
                      'led ' +
                      (!link.enabled
                        ? 'gray'
                        : bot?.state !== 'connected' || failed
                          ? 'red'
                          : data.waiting[link.id]
                            ? 'violet'
                            : '')
                    }
                  >
                    <i />
                    {!link.enabled
                      ? '已暂停'
                      : bot?.state !== 'connected'
                        ? '离线'
                        : failed
                          ? '回复失败'
                          : activity(data, link.id)}
                  </span>
                </span>
              </button>
            ))}
          </div>
        </div>
      )}
    </section>
  )
}
function Links({ data, open }: { data: Overview; open: (d: Dialog) => void }) {
  return (
    <div className="link-list">
      {data.links.map((link, index) => {
        const i = data.bots.findIndex((b) => b.appId === link.appId),
          bot = data.bots[i]
        return (
          <button className="link-card" key={link.id} onClick={() => open({ kind: 'link', id: link.id })}>
            <Project i={index} />
            <SessionLabel data={data} link={link} />
            <ArrowLeftRight size={18} />
            <Avatar i={i} />
            <DestinationLabel link={link} bot={bot} />
            <span
              className={
                'led ' +
                (!link.enabled
                  ? 'gray'
                  : data.errors[link.id] || bot?.state !== 'connected'
                    ? 'red'
                    : data.waiting[link.id]
                      ? 'violet'
                      : '')
              }
            >
              <i />
              {!link.enabled
                ? '已暂停'
                : bot?.state !== 'connected'
                  ? '离线'
                  : data.errors[link.id]
                    ? '回复失败'
                    : activity(data, link.id)}
            </span>
            <ChevronRight size={17} />
          </button>
        )
      })}
    </div>
  )
}
