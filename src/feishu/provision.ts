import { writeFileSync } from 'node:fs'
import { z } from 'zod'
import type { Client } from '@larksuiteoapi/node-sdk'
import { check, configSchema, Problem } from '../model.ts'

// The setup connection never calls Bridge, runs Codex, or sends a message.
const marker = z.object({
  app_id: z.string(),
  tenant_key: z.string().min(1),
  message: z.object({
    chat_type: z.literal('group'),
    chat_id: z.string().regex(/^oc_[\w-]+$/),
    message_type: z.literal('text'),
    message_id: z.string().min(1),
    root_id: z.string().optional(),
    thread_id: z.string().optional(),
    content: z.string(),
    mentions: z
      .array(
        z.object({ key: z.string().min(1), id: z.object({ open_id: z.string().regex(/^ou_[\w-]+$/) }) })
      )
      .length(1),
  }),
})

export function pairingMarker(appId: string, raw: unknown) {
  const result = marker.safeParse(raw)
  if (!result.success || result.data.app_id !== appId) return
  const { message, tenant_key: tenant } = result.data
  const at = message.mentions[0]
  try {
    const text = JSON.parse(message.content)?.text
    if (
      typeof text !== 'string' ||
      !text.includes(at.key) ||
      text.replace(at.key, '').trim() !== '/relay-id'
    )
      return
    return {
      tenant,
      chatId: message.chat_id,
      mentioned: at.id.open_id,
      threadId: message.thread_id || undefined,
      rootId: message.root_id || message.message_id,
    }
  } catch {
    return
  }
}

export async function botInfo(client: Client, appId: string) {
  const info = await client.request({ method: 'GET', url: '/open-apis/bot/v3/info', timeout: 12000 })
  check(
    info.code === 0 && /^ou_[\w-]+$/.test(info.bot?.open_id || ''),
    '无法确认飞书机器人，请核对应用凭证、机器人能力和发布状态。'
  )
  return { appId, name: String(info.bot.app_name || appId), openId: String(info.bot.open_id) }
}

export type Identity = Awaited<ReturnType<typeof botInfo>>
export function initialConfig(
  identity: Identity,
  tenant: string,
  rooms: { chatId: string; name: string }[] = [],
  secretEnv?: string
) {
  const result = configSchema.safeParse({ bots: [{ ...identity, tenant, rooms, secretEnv }] })
  check(result.success, '无法生成配置。请核对企业、应用与群信息，或参照部署说明手动设置。')
  return result.data
}

// Exclusive create protects an existing installation even if two shells raced.
export function saveInitialConfig(path: string, config: ReturnType<typeof initialConfig>) {
  try {
    writeFileSync(path, JSON.stringify(config, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    return true
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw new Problem('无法写入配置文件，请检查目录是否存在及写入权限。')
  }
}
