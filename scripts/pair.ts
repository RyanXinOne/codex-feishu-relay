/** Validate an app token without opening a second WebSocket or sending any messages. */
import { botInfo, initialConfig, saveInitialConfig } from '../src/feishu/provision.ts'
import { logger } from '../src/feishu/transport.ts'
import * as lark from '@larksuiteoapi/node-sdk'
import { addKeychain, readKeychain } from '../src/feishu/credentials.ts'
import { check, Problem } from '../src/model.ts'

async function pair() {
  const appId = process.env.RELAY_PAIR_APP_ID
  const rooms = [...new Set(process.argv.slice(2))]
  check(
    process.platform === 'darwin',
    '钥匙串配对仅适用于 macOS。其他系统请使用 secretEnv 和 npm run identify。'
  )
  check(appId && /^cli_[\w-]+$/.test(appId), '请先设置本机飞书应用的 RELAY_PAIR_APP_ID')
  check(
    rooms.every((id) => /^oc_[\w-]+$/.test(id)),
    '参数只接受群 ID。请勿将应用密钥作为参数传入。'
  )
  const appSecret = process.env.RELAY_SECRET_PAIR || readKeychain(appId)
  const client = new lark.Client({ appId, appSecret, logger })
  const identity = await botInfo(client, appId)
  const { name, openId } = identity
  addKeychain(appId, appSecret)
  console.log('已验证机器人和本机钥匙串凭证', JSON.stringify({ name, openId }))
  if (!rooms.length) {
    console.log('可用 npm run identify 识别群 ID，或使用 npm run pair -- oc_群ID 创建初始配置。')
    return
  }
  const row = { tenant: '', rooms: [] as { chatId: string; name: string }[] }
  for (const chatId of rooms) {
    const result = await client.im.chat.get({ path: { chat_id: chatId } })
    const group = result.data
    check(
      result.code === 0 && group?.tenant_key && group.name,
      '无法获取群信息，请核对群 ID、机器人入群状态和读取群信息权限。'
    )
    check(!row.tenant || row.tenant === group.tenant_key, '请使用同一租户内的飞书群。')
    row.tenant = group.tenant_key
    row.rooms.push({ name: group.name, chatId })
  }
  const config = initialConfig(identity, row.tenant, row.rooms)
  const path = process.env.RELAY_CONFIG || 'relay.json'
  if (saveInitialConfig(path, config)) {
    console.log('已创建初始配置', path, '。启动后请在本机管理页选择需要绑定的 Codex 会话。')
  } else {
    console.log('已有配置未修改。可按需合并本次验证的机器人和群。')
    console.log(JSON.stringify(config, null, 2))
  }
}
try {
  await pair()
} catch (error) {
  console.error(
    error instanceof Problem ? error.message : '未完成配对，请核对飞书应用、读取群信息权限和网络。'
  )
  process.exitCode = 1
}
