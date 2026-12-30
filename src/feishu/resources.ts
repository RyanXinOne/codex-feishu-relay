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
    type Post = { content?: unknown; content_v2?: unknown; files?: unknown }
    for (const part of [post, ...Object.values(post ?? {})] as Post[]) {
      for (const rows of [part?.content, part?.content_v2]) {
        if (!Array.isArray(rows)) continue
        for (const line of rows) if (Array.isArray(line)) for (const node of line) add(node?.tag, node)
      }
      if (Array.isArray(part?.files)) {
        for (const f of part.files)
          if (f && !f.is_folder)
            add('file', { file_key: f.key ?? f.file_key, file_name: f.name ?? f.file_name })
      }
    }
  }
  return [...out.values()]
}
