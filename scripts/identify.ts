/** Advanced, read-only discovery. No regular Relay connection should be running. */
import * as lark from '@larksuiteoapi/node-sdk'
import { readKeychain } from '../src/feishu/credentials.ts'
import { botInfo, pairingMarker } from '../src/feishu/provision.ts'
import { logger } from '../src/feishu/transport.ts'
import { check, Problem } from '../src/model.ts'

try {
  const appId = process.env.RELAY_PAIR_APP_ID
  check(appId && /^cli_[\w-]+$/.test(appId), '请先设置 RELAY_PAIR_APP_ID')
  const appSecret = process.env.RELAY_SECRET_PAIR || readKeychain(appId)
  const options = { appId, appSecret, logger }
  const { name, openId } = await botInfo(new lark.Client(options), appId)
  console.log(JSON.stringify({ name, openId }))
  const ws = new lark.WSClient({
    ...options,
    onReady: () =>
      console.log(
        '已连接。请在测试群或话题内从 @ 列表选中机器人，再输入 /relay-id 并发送。按 Ctrl+C 退出。'
      ),
    onError: () => {
      console.error('连接失败，请核对应用信息和网络。')
      process.exitCode = 1
    },
  })
  const events = new lark.EventDispatcher({ logger }).register({
    'im.message.receive_v1': async (data) => {
      const marker = pairingMarker(appId, data)
      if (!marker || marker.mentioned !== openId) return
      const { tenant, chatId, threadId, rootId } = marker
      console.log(JSON.stringify({ tenant, chatId, threadId, rootId }, null, 2))
    },
  })
  process.once('SIGINT', () => ws.close({ force: true }))
  await ws.start({ eventDispatcher: events })
} catch (e) {
  console.error(e instanceof Problem ? e.message : '无法读取机器人信息，请核对自建应用凭证和网络。')
  process.exitCode = 1
}
