import { useState } from 'react'
import { desktopToml } from '../src/codex/config.ts'
import { Copy, Server, FileCode2 } from 'lucide-react'
import { type Overview } from '../src/model.ts'
import { states, Avatar, accessLabel } from './shared.tsx'

export function Settings({ data, editAccess }: { data: Overview; editAccess: () => void }) {
  const [shown, setShown] = useState(false)
  const [copied, setCopied] = useState('')
  const toml = desktopToml(data)
  return (
    <>
      <section className="panel">
        <div className="panel-head">
          <h2>本机服务</h2>
        </div>
        <div className="body">
          <div className="hint">
            <Server />
            <span>
              Relay 独立执行时默认使用本机权限，可在绑定详情中单独更改。
              {data.deliveryMode === 'onDemand' &&
                data.desktopQueue &&
                '排队消息沿用 Codex App 中对应会话的权限。'}
            </span>
          </div>
          <p>
            本机机器人由 <code>relay.json</code>{' '}
            管理。新建绑定时会从飞书读取机器人已加入的群。要接入新群，先在群里添加机器人，再刷新群列表。只有启用绑定的位置才会转发
            @ 消息。
          </p>
          <dl>
            <dt>默认权限</dt>
            <dd className="access-row">
              <strong>{accessLabel(data)}</strong>
              <button className="inline" onClick={editAccess}>
                修改默认权限
              </button>
            </dd>
            <dt>管理地址</dt>
            <dd>127.0.0.1:{data.port}</dd>
            <dt>MCP 入口</dt>
            <dd>{data.mcpPath}</dd>
          </dl>
        </div>
      </section>
      <section className="panel">
        <div className="panel-head">
          <h2>飞书问答与审批</h2>
        </div>
        <div className="body">
          <p>
            群聊和话题都可以直接 @
            机器人回答、补充或修改需求。真人和机器人都能参与。想指定某个问题时，也可以引用那条提问。
          </p>
          <p>
            Full Access 下，独立执行时读写本机文件、联网和运行命令无需逐次审批。
            工作区模式需要人工审批时，请先核对操作范围。原位置的任一真人都可以在 4 分钟内直接 @
            机器人说「可以，继续吧」或「先别执行了」。Codex
            拿不准时会追问。多条审批同时等待时，请引用对应消息。
          </p>
          <p className="muted">
            {data.review === 'auto_review'
              ? '自动审批已拒绝的操作会通知飞书。若希望由群成员处理原生审批，可设置 RELAY_APPROVAL_MODE=feishu 后重启服务。'
              : 'Relay 持有会话时，原生审批请求将发到飞书。'}{' '}
            桌面端自己的审批窗口仍需在桌面处理。
          </p>
        </div>
      </section>
      {data.desktopKeyFile && (
        <section className="panel">
          <div className="panel-head">
            <h2>桌面端 MCP</h2>
            <button className="text-btn" aria-expanded={shown} onClick={() => setShown(!shown)}>
              <FileCode2 />
              {shown ? '收起配置' : '查看配置'}
            </button>
          </div>
          <div className="body">
            <div>
              {data.deliveryMode === 'resident'
                ? '常驻独占模式自动加载 MCP，无需配置桌面端。接管期间无法从 Codex App 直接操作会话。'
                : data.desktopQueue
                  ? '按需模式下，Codex App 处理排队消息时需要此配置才能读取图片、提问和回复飞书。可运行 npm run mcp:install，或展开配置手动安装。'
                  : '当前环境未启用桌面端排队。使用 Codex App 主动向飞书发消息时需要此配置。'}
            </div>
            {shown && (
              <>
                <p>
                  在本机 Codex 的 config.toml 中加入以下内容，替换已有的同名 relay 配置，再重新加载
                  MCP。仅授权自动查询上下文、查历史、提问、发送和回复。
                </p>
                <pre>{toml}</pre>
                {
                  <div className="actions">
                    <span role="status">{copied}</span>
                    <button
                      onClick={async () => {
                        try {
                          await navigator.clipboard.writeText(toml)
                          setCopied('配置已复制')
                        } catch {
                          setCopied('请手动复制')
                        }
                      }}
                    >
                      <Copy />
                      复制桌面配置
                    </button>
                  </div>
                }
              </>
            )}
          </div>
        </section>
      )}
      <section className="panel">
        <div className="panel-head">
          <h2>本机机器人</h2>
          <span className="count">{data.bots.length}</span>
        </div>
        {data.bots.map((bot, i) => (
          <div className="app-row" key={bot.appId}>
            <Avatar i={i} />
            <div className="node-body">
              <strong>{bot.name}</strong>
              <small>{bot.appId}</small>
            </div>
            <div>
              {!bot.rooms.length && <span className="muted">尚未配置或绑定群聊</span>}
              {bot.rooms.map((r) => (
                <div className="room" key={r.chatId}>
                  {r.name} · {r.chatId}
                  {r.allowInvite ? ' · 可邀请成员' : ''}
                </div>
              ))}
            </div>
            <span className={'led ' + (bot.state === 'connected' ? '' : 'red')}>
              <i />
              {states[bot.state]}
            </span>
          </div>
        ))}
      </section>
    </>
  )
}
