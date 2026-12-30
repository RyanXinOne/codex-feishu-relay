import { useState, useEffect, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import {
  Cable,
  Settings2,
  ChevronRight,
  CheckCircle2,
  Plus,
  CircleHelp,
  Monitor,
  CircleAlert,
  Loader2,
  Menu,
  BookOpen,
} from 'lucide-react'
import { type Overview } from '../src/model.ts'
import { type Dialog, Brand, api, detailError } from './shared.tsx'
import { Diagram, ModeControl } from './Bindings.tsx'
import { Settings } from './Settings.tsx'
import { Modal } from './Modal.tsx'
import './style.css'

const pages = [
  {
    name: '会话绑定',
    icon: Cable,
    sub: '在已绑定的群聊或话题里，任何成员和机器人都能通过 @ 与 Codex 对话。',
  },
  { name: '接入配置', icon: Settings2, sub: '检查本机服务、飞书应用和已配置或绑定的群聊。' },
]
function App() {
  const [data, update] = useState<Overview>(),
    [error, fail] = useState(''),
    [dialog, open] = useState<Dialog>(),
    [page, go] = useState(0)
  const [menu, expand] = useState(false),
    [toast, notify] = useState('')
  const rev = useRef(0)
  async function refresh() {
    const seq = ++rev.current
    try {
      const result = await api()
      if (seq === rev.current) {
        update(result)
        fail('')
      }
    } catch (e) {
      if (seq === rev.current) fail(detailError(e))
    }
  }
  useEffect(() => {
    document.title = (data?.owner ? data.owner + ' · ' : '') + 'Relay · Codex 与飞书协作'
  }, [data?.owner])
  useEffect(() => {
    void refresh()
  }, [])
  useEffect(() => {
    if (!data) return
    const timer = setInterval(() => {
      if (!document.hidden) void refresh()
    }, 3500)
    return () => clearInterval(timer)
  }, [data])
  useEffect(() => {
    const t = setTimeout(() => notify(''), 2400)
    return () => clearTimeout(t)
  }, [toast])
  if (error === 'login')
    return (
      <div className="login panel">
        <Brand />
        <h2>本机管理登录</h2>
        <p>
          选择本机管理凭证文件，或输入其中的内容。默认文件位于 <code>~/.local/share/relay/admin</code>。
        </p>
        <form
          onSubmit={(e) => {
            e.preventDefault()
            sessionStorage.setItem('admin', String(new FormData(e.currentTarget).get('key')).trim())
            fail('')
            void refresh()
          }}
        >
          <label className="file-key">
            选择管理凭证文件
            <input
              type="file"
              aria-label="选择管理凭证文件"
              onChange={async (e) => {
                const file = e.currentTarget.files?.[0]
                if (!file) return
                const key = file.size <= 128 ? (await file.text()).trim() : ''
                if (!/^[A-Za-z0-9_-]{43}$/.test(key)) {
                  notify('请选择有效的本机管理凭证文件')
                  return
                }
                sessionStorage.setItem('admin', key)
                fail('')
                void refresh()
              }}
            />
          </label>
          <input
            type="password"
            required
            name="key"
            autoComplete="current-password"
            placeholder="管理凭证"
          />
          <button className="primary">进入控制台</button>
          {(toast || sessionStorage.getItem('admin')) && (
            <div className="error" role="alert">
              {toast || '管理凭证无效'}
            </div>
          )}
        </form>
      </div>
    )
  if (!data)
    return (
      <div className="loading">
        {error ? (
          <>
            <p>{error}</p>
            <button onClick={refresh}>重试</button>
          </>
        ) : (
          <Loader2 className="spin" />
        )}
      </div>
    )
  const navigate = (n: number) => {
    go(n)
    expand(false)
    window.scrollTo(0, 0)
  }
  return (
    <>
      <header className="mobile-top">
        <Brand version={data.version} />
        <button onClick={() => expand(!menu)} aria-label="打开导航">
          <Menu />
        </button>
      </header>
      {menu && <div className="scrim" onClick={() => expand(false)} />}
      <aside className={menu ? 'expanded' : ''}>
        <Brand version={data.version} />
        <div className="nav-title">{data.owner ? data.owner + '的工作空间' : '本机工作空间'}</div>
        <nav>
          {pages.map(({ name, icon: Icon }, i) => (
            <button key={name} onClick={() => navigate(i)} className={page === i ? 'active' : ''}>
              <Icon />
              {name}
            </button>
          ))}
        </nav>
        <div className="aside-bottom">
          <button
            className="help"
            onClick={() => {
              expand(false)
              open({ kind: 'guide' })
            }}
          >
            <CircleHelp />
            接入指南
            <ChevronRight />
          </button>
          <div className="local">
            <span>
              <Monitor />
            </span>
            <div>
              <strong>{data.owner ? data.owner + ' · 本机' : '本机服务'}</strong>
              <small>
                <i className={error ? 'bad' : ''} />
                {error ? '服务断开' : '服务运行中'}
              </small>
            </div>
          </div>
        </div>
      </aside>
      <main>
        <div className="wrap">
          <div className="heading">
            <div>
              <h1>{pages[page].name}</h1>
              <p>{pages[page].sub}</p>
            </div>
            <div className="buttons">
              {page === 0 && (
                <button className="primary" onClick={() => open({ kind: 'create' })}>
                  <Plus />
                  新建绑定
                </button>
              )}
              {page === 1 && (
                <button onClick={() => open({ kind: 'guide' })}>
                  <BookOpen />
                  接入指南
                </button>
              )}
            </div>
          </div>
          {error && <div className="error">服务连接中断，正在重试…</div>}
          {page === 0 && (
            <>
              <ModeControl
                data={data}
                toggle={() =>
                  open({
                    kind: 'mode',
                    target: data.deliveryMode === 'resident' ? 'onDemand' : 'resident',
                  })
                }
              />
              {Object.keys(data.contextWarnings ?? {}).length > 0 && (
                <div className="hint">
                  <CircleAlert />
                  部分会话未能读取前文，仍会转发当前 @。请在绑定详情中查看原因。
                </div>
              )}
              <Diagram data={data} open={open} />
            </>
          )}
          {page === 1 && <Settings data={data} editAccess={() => open({ kind: 'access' })} />}
        </div>
      </main>
      {toast && (
        <div className="toast" role="status">
          <CheckCircle2 size={16} />
          {toast}
        </div>
      )}
      {dialog && (
        <Modal
          key={dialog.kind}
          data={data}
          d={dialog}
          open={open}
          close={() => open(undefined)}
          refresh={refresh}
          notify={notify}
        />
      )}
    </>
  )
}
createRoot(document.getElementById('root')!).render(<App />)
