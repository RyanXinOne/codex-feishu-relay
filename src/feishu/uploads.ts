import { constants } from 'node:fs'
import { open, realpath, type FileHandle } from 'node:fs/promises'
import { basename, extname, isAbsolute, relative, resolve, sep } from 'node:path'
import {
  check,
  Problem,
  type Destination,
  type Transport,
  type Upload,
  type Uploaded,
  type UploadInput,
} from '../model.ts'
import type { Attachments } from './attachments.ts'
import { validKey } from './resources.ts'

type Source = { handle: FileHandle; size: number; kind: Upload['kind']; name: string }
type Context = {
  destination: Destination
  source: Destination
  workspace?: (id: string) => Promise<string>
  dataDir?: string
  media: Attachments
  transport: Transport
  signal: AbortSignal
  guard: () => void
}

function inside(root: string, path: string) {
  const sub = relative(root, path)
  return sub !== '..' && !sub.startsWith('..' + sep) && !isAbsolute(sub)
}

// The MCP client may hold a long-lived sending credential. Resolve the live
// thread's cwd on this machine, never an MCP-supplied root or Relay's own cwd.
async function localPath(root: string, dir: string | undefined, input: string) {
  check(
    isAbsolute(root) && !/^(?:[a-z][\w+.-]*:)?[\\/]{2}/i.test(input),
    '请指定绑定会话工作目录内的本机文件'
  )
  const base = await realpath(root)
  const path = await realpath(resolve(root, input))
  check(inside(base, path) && base !== path, '只能上传绑定会话工作目录内的文件')
  const parts = relative(base, path).split(sep)
  check(
    !(dir && inside(await realpath(dir), path)) &&
      !parts.some((part) => /^\.(git|ssh|codex|relay|aws|gnupg|env(\..*)?|npmrc|netrc)$/i.test(part)) &&
      !/^(relay\.json|id_(rsa|ecdsa|ed25519)|.*\.(key|pem|p12|pfx))$/i.test(basename(path)),
    '不能上传本机配置、凭证或 Relay 数据'
  )
  return path
}

export async function uploadFiles(inputs: UploadInput[], ctx: Context): Promise<Uploaded[]> {
  const { destination, media, transport, signal } = ctx
  const upload = transport.upload?.bind(transport)
  check(upload, '当前连接不支持附件上传')
  function guard() {
    signal.throwIfAborted()
    ctx.guard()
  }
  const handles: FileHandle[] = []
  let root: string | undefined
  async function source(kind: Upload['kind'], path?: string, id?: string): Promise<Source> {
    guard()
    let file: string
    let original: string | undefined
    if (id) {
      const item = await media.read(ctx.source, id)
      check(item.status === 'ready' && item.path, item.notice || '原附件不可用，请重新读取历史消息')
      check(item.kind === kind || kind === 'file', '请按原附件类型发送，或作为普通文件发送')
      file = item.path
      original = item.name
    } else {
      check(path && ctx.workspace, '无法确认绑定会话的工作目录')
      root ??= await ctx.workspace(destination.link.session.id)
      file = await localPath(root, ctx.dataDir, path)
    }
    guard()
    const name = (original || basename(file)).replace(/[\p{Cc}\p{Cf}"\\/]/gu, '_')
    check(name && name !== '.' && name !== '..', '请使用有效的文件名')
    if (kind === 'image')
      check(
        /\.(jpe?g|png|gif|webp|bmp|ico|tiff?|heic)$/i.test(name),
        '请使用飞书支持的图片格式或作为文件发送'
      )
    if (kind === 'video')
      check(extname(name).toLowerCase() === '.mp4', '视频消息需要 MP4，其他格式请使用 kind="file"')
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    handles.push(handle)
    const stat = await handle.stat()
    check(stat.isFile(), '请上传普通文件')
    const size = stat.size
    const limit = kind === 'image' ? 10 : 30
    check(size > 0, '飞书不支持上传空文件')
    check(
      size <= limit * 1024 * 1024,
      '单个' + (kind === 'image' ? '图片' : '视频或文件') + '不能超过 ' + limit + ' MB'
    )
    return { handle, name, kind, size }
  }
  const send = async ({ handle, size, name, kind }: Source) => {
    guard()
    // Stream only the checked byte range, using the same descriptor. Multipart
    // gets a basename even when the source is a private cached original.
    const stream = handle.createReadStream({ start: 0, end: size - 1 })
    stream.path = name
    try {
      const key = await upload(destination, { kind, name, stream }, signal)
      check(validKey(key), '飞书未返回有效的上传凭证，消息未发送')
      return key
    } finally {
      stream.destroy()
    }
  }
  try {
    // Check the complete set before uploading anything. Publish exactly one
    // message only after all images, optional covers and files have succeeded.
    const files = []
    for (const a of inputs) {
      const main = await source(a.kind, a.path, a.attachmentId)
      const cover = a.coverPath ? await source('image', a.coverPath) : undefined
      files.push({ main, cover })
    }
    const results: Uploaded[] = []
    for (const { main, cover } of files) {
      const key = await send(main)
      const coverKey = cover ? await send(cover) : undefined
      results.push({ kind: main.kind, key, coverKey })
    }
    guard()
    return results
  } catch (e) {
    if (signal.aborted) throw new Problem('附件发送已取消或超时')
    if (e instanceof Problem) throw e
    throw new Problem('附件读取失败，请检查工作目录、文件名和读取权限')
  } finally {
    await Promise.allSettled(handles.map((h) => h.close()))
  }
}
