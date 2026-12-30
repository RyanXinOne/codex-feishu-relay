import type { Resource } from '../model.ts'
import { messageIdSchema } from '../model.ts'

export const MAX_RESOURCE_BYTES = 256 * 1024 * 1024

// Only structured fields issued by Feishu qualify. Never interpret JSON, URLs or
// resource-looking strings inside plain messages, Markdown or quoted text.
export const validKey = (key: unknown): key is string =>
  typeof key === 'string' && /^[\w-]{1,256}$/.test(key)

export function resources(messageId: string, type: string, raw: string): Resource[] {
  if (!['image', 'file', 'media', 'video', 'post'].includes(type)) return []
  if (!messageIdSchema.safeParse(messageId).success) return []
  let body
  try {
    body = JSON.parse(raw)
  } catch {
    return []
  }
  const out = new Map<string, Resource>()
  function add(tag: string, node: Record<string, unknown>) {
    if (!node || typeof node !== 'object') return
    const kind =
      tag === 'image' || tag === 'img'
        ? 'image'
        : tag === 'media' || tag === 'video'
          ? 'video'
          : tag === 'file'
            ? 'file'
            : undefined
    if (!kind) return
    const key = kind === 'image' ? node.image_key : node.file_key
    if (!validKey(key) || out.has(key)) return
    const name =
      typeof node.file_name === 'string'
        ? node.file_name
            .split(/[\\/]/)
            .pop()
            ?.replace(/[\p{Cc}\p{Cf}]/gu, '')
            .slice(-160)
        : undefined
    out.set(key, { messageId, kind, key, name })
  }
  if (type !== 'post') add(type, body)
  else {
    const post = body?.post ?? body
    for (const part of [post, ...Object.values(post ?? {})] as { content?: unknown }[]) {
      if (!Array.isArray(part?.content)) continue
      for (const line of part.content)
        if (Array.isArray(line)) for (const node of line) add(node?.tag, node)
    }
  }
  return [...out.values()]
}
