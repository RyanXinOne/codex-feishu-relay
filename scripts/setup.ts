/** First run only. Temporarily connect before event subscription can be saved. */
import { existsSync } from 'node:fs'
import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import * as lark from '@larksuiteoapi/node-sdk'
import { addKeychain } from '../src/feishu/credentials.ts'
import { botInfo, initialConfig, pairingMarker, saveInitialConfig } from '../src/feishu/provision.ts'
import { logger } from '../src/feishu/transport.ts'
import { check, Problem } from '../src/model.ts'

async function prompt(label: string, hidden = false) {
  check(
    process.stdin.isTTY && process.stdout.isTTY,
    '请在交互式终端运行 npm run setup，或参照部署说明使用环境变量。'
  )
  const sink = new Writable({
    write(_s, _enc, done) {
      done()
    },
  })
  const terminal = createInterface({
    input: process.stdin,
    output: hidden ? sink : process.stdout,
    terminal: true,
    historySize: 0,
  })
  const abort = new AbortController()
  terminal.once('SIGINT', () => abort.abort())
  terminal.once('close', () => abort.abort())
  try {
    if (hidden) process.stdout.write(label)
    return (await terminal.question(hidden ? '' : label, { signal: abort.signal })).trim()
  } catch {
    throw new Problem('已取消输入。')
  } finally {
    terminal.close()
    if (hidden) console.log()
  }
}

async function setup(useEnv: boolean) {
  const path = process.env.RELAY_CONFIG || 'relay.json'
  if (existsSync(path)) {
    console.log('已有配置，未修改，也没有新建连接。可运行 npm run doctor 检查，或用 npm start 启动。')
    return
  }
  console.log('在飞书开发者后台创建企业自建应用，添加机器人能力，导入 docs/feishu-scopes.json。')
  console.log('请先停止该应用的其他监听进程。向导不会发消息、调用 Codex 或创建绑定。')
  if (useEnv)
    check(process.env.RELAY_SECRET_APP, '请按 README 在当前终端安全设置 RELAY_SECRET_APP 后重试。')
  const appId = process.env.RELAY_PAIR_APP_ID || (await prompt('App ID（cli_ 开头）> '))
  check(/^cli_[\w-]+$/.test(appId), 'App ID 格式不正确，请在「凭证与基础信息」中复制。')
  const appSecret = useEnv
    ? process.env.RELAY_SECRET_APP
    : await prompt('App Secret（输入隐藏，验证后保存到 macOS 钥匙串）> ', true)
  check(
    appSecret && /^[a-zA-Z0-9_+./=-]{12,128}$/.test(appSecret),
    '请检查 App Secret 格式。请勿将密钥作为命令行参数。'
  )
  const client = new lark.Client({ appId, appSecret, logger })
  const end = Promise.withResolvers<void>()
  let stopped = false,
    checking = false
  const abort = () => end.reject(new Problem('已停止临时连接。可在应用发布后重新运行 npm run setup。'))
  const timer = setTimeout(
    () => end.reject(new Problem('连接超时，请检查 App ID、App Secret 和网络后重试。')),
    30000
  )
  const ws = new lark.WSClient({
    appId,
    appSecret,
    logger,
    handshakeTimeoutMs: 10000,
    onReady: () => {
      clearTimeout(timer)
      console.log('✓ 临时长连接已建立。请保留这个终端。')
      console.log('1. 在「事件与回调 → 事件配置」选择「使用长连接接收事件」并保存。')
      console.log('2. 添加应用身份事件「接收消息」im.message.receive_v1，创建版本并发布。')
      console.log('   如需等待审批，可按 Ctrl+C 退出，发布后重新运行向导。')
      console.log('3. 将机器人加入内部测试群，从飞书 @ 列表选中它，发送 @机器人 /relay-id。')
      console.log('等待群消息…')
    },
    onError: () => end.reject(new Problem('飞书长连接失败。检查应用凭证和网络，再运行 npm run setup。')),
    onReconnecting: () => console.log('临时连接中断，正在重连…'),
    onReconnected: () => console.log('已恢复连接，请重新发送 @机器人 /relay-id。'),
  })
  const dispatcher = new lark.EventDispatcher({ logger }).register({
    'im.message.receive_v1': async (data) => {
      const marker = pairingMarker(appId, data)
      if (!marker || stopped || checking) return
      checking = true
      try {
        // Before first publication the bot-info endpoint can still be unavailable.
        const identity = await botInfo(client, appId)
        if (stopped || marker.mentioned !== identity.openId) return
        const config = initialConfig(identity, marker.tenant, [], useEnv ? 'RELAY_SECRET_APP' : undefined)
        if (!useEnv) addKeychain(appId, appSecret)
        check(saveInitialConfig(path, config), '已存在同名配置，未覆盖。')
        console.log('✓ 收到真实 @，已生成', path, '。群和话题仍需在管理页绑定。')
        if (useEnv) console.log('配置只保存变量名。每次启动服务前需在当前终端设置 RELAY_SECRET_APP。')
        console.log('下一步运行 npm start，再打开启动日志中的管理页，按 README 接入桌面端 MCP。')
        stopped = true
        end.resolve()
      } catch (error) {
        end.reject(error)
      } finally {
        checking = false
      }
    },
  })
  process.once('SIGINT', abort)
  process.once('SIGTERM', abort)
  try {
    console.log('正在建立临时长连接…')
    void ws
      .start({ eventDispatcher: dispatcher })
      .catch(() => end.reject(new Problem('连接飞书失败，请检查网络和应用凭证。')))
    await end.promise
  } finally {
    stopped = true
    clearTimeout(timer)
    ws.close({ force: true })
    process.off('SIGINT', abort)
    process.off('SIGTERM', abort)
  }
}

process.umask(0o077)
const args = process.argv.slice(2)
if (args.includes('--help')) {
  console.log(
    'npm run setup [-- --env]  连接飞书并接收一次 @机器人 /relay-id，创建配置，不覆盖已有文件。'
  )
  console.log(
    'macOS 默认用钥匙串。其他系统或指定 --env 时使用 RELAY_SECRET_APP。可预设 RELAY_PAIR_APP_ID。'
  )
} else {
  try {
    check(
      args.length === 0 || (args.length === 1 && args[0] === '--env'),
      '仅支持 --env 或 --help。请勿传入密钥参数。'
    )
    await setup(process.platform !== 'darwin' || args.includes('--env'))
  } catch (e) {
    console.error(
      e instanceof Problem ? e.message : '配对失败。请确认应用已发布、机器人可用、网络正常后重试。'
    )
    process.exitCode = 1
  }
}
