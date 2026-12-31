import { randomUUID } from 'node:crypto'
import { createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, extname } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import sharp from 'sharp'
import {
  check,
  Problem,
  type Attachment,
  type Destination,
  type Resource,
  type Transport,
} from '../model.ts'
import { MAX_RESOURCE_BYTES } from './resources.ts'

const TTL = 24 * 60 * 60 * 1000
const MAX_CACHE = 1024 ** 3
const MAX_IMAGES = 8
const MAX_ENTRIES = 4096
type Entry = {
  link: string
  threadId?: string
  ref: Resource
  info: Attachment
  expires: number
  bytes: number
  ready?: Attachment
  loading?: Promise<Attachment>
  controller: AbortController
}

// One private, disposable cache per service. No arbitrary paths, URLs, resource
// keys, other bindings' handles or message ids are accepted as download inputs.
export class Attachments {
  private root: string
  private transport: Transport
  private entries = new Map<string, Entry>()
  private bySource = new Map<string, string>()
  private bytes = 0
  private running = 0
  private sweep?: NodeJS.Timeout
  constructor(dir: string | undefined, transport: Transport) {
    this.root = dir ? join(dir, 'attachments') : join(tmpdir(), 'relay-attachments-' + randomUUID())
    this.transport = transport
    // The per-data-directory lock is already held. No handles survive a restart.
    if (existsSync(this.root)) {
      check(lstatSync(this.root).isDirectory(), '附件缓存目录无效')
      for (const file of readdirSync(this.root))
        if (/^item-[a-f0-9-]{36}$/.test(file))
          rmSync(join(this.root, file), { recursive: true, force: true })
    }
  }
  private folder(e: Entry) {
    return join(this.root, 'item-' + e.info.attachmentId)
  }
  private key(link: string, threadId: string | undefined, r: Resource) {
    return JSON.stringify([link, threadId, r.messageId, r.kind, r.key])
  }
  private remove(e: Entry) {
    e.controller.abort()
    this.entries.delete(e.info.attachmentId)
    this.bySource.delete(this.key(e.link, e.threadId, e.ref))
    if (!e.loading) this.discard(e)
  }
  private discard(e: Entry) {
    if (!e.ready) return
    this.bytes -= e.bytes
    e.bytes = 0
    void rm(this.folder(e), { recursive: true, force: true }).catch(() => {})
  }
  private expire() {
    const now = Date.now()
    for (const e of this.entries.values()) if (e.expires <= now) this.remove(e)
  }
  forget(link: string) {
    for (const e of this.entries.values()) if (e.link === link) this.remove(e)
  }
  close() {
    clearInterval(this.sweep)
    for (const e of this.entries.values()) this.remove(e)
  }
  private register(d: Destination, ref: Resource) {
    const link = d.link.id
    const key = this.key(link, d.link.threadId, ref)
    const cached = this.entries.get(this.bySource.get(key) ?? '')
    if (cached) {
      cached.expires = Date.now() + TTL
      return cached
    }
    if (this.entries.size >= MAX_ENTRIES) this.remove(this.entries.values().next().value!)
    const info: Attachment = {
      attachmentId: randomUUID(),
      status: 'reference',
      messageId: ref.messageId,
      kind: ref.kind,
      name: ref.name,
    }
    const e: Entry = {
      ref,
      link,
      threadId: d.link.threadId,
      info,
      bytes: 0,
      expires: Date.now() + TTL,
      controller: new AbortController(),
    }
    this.entries.set(info.attachmentId, e)
    this.bySource.set(key, info.attachmentId)
    return e
  }
  // Current @ first, then newest history. Video and file refs never fetch
  // bytes here, even if they have a cover image or have been read previously.
  async collect(
    d: Destination,
    refs: Resource[],
    signal?: AbortSignal
  ): Promise<Attachment[] | undefined> {
    if (!refs.length) return undefined
    signal?.throwIfAborted()
    this.sweep ??= setInterval(() => this.expire(), 60000).unref()
    this.expire()
    let images = 0
    const entries = refs.map((ref) => this.register(d, ref))
    const selected = entries.map((e) => {
      if (e.ref.kind !== 'image') return undefined
      if (++images > MAX_IMAGES) return undefined
      return e
    })
    const pending = selected.map((e, i) => (e ? this.fetch(d, e) : entries[i].info))
    if (!images) return entries.map((e) => e.info)
    // A slow CDN must not hold up a text request or a live steer. A subsequent
    // relay_context call can join the same in-flight download.
    const timeout = new AbortController()
    try {
      return await Promise.race([
        Promise.all(pending),
        delay(5000, undefined, {
          signal: signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal,
        }).then(() =>
          selected.map((e, i): Attachment =>
            e
              ? (e.ready ?? {
                  ...e.info,
                  status: 'pending',
                  notice: '请用 relay_context 按 attachmentId 读取图片',
                })
              : entries[i].info
          )
        ),
      ])
    } finally {
      timeout.abort()
    }
  }
  async read(d: Destination, id: string) {
    this.expire()
    const e = this.entries.get(id)
    check(e && e.link === d.link.id, '附件引用过期或不属于当前绑定，请重新查询原位置的历史消息')
    check(e.threadId === d.link.threadId, '附件不属于当前群聊或话题，请传原来信的 messageId')
    e.expires = Date.now() + TTL
    return this.fetch(d, e)
  }
  // Only refresh already authorized images on a queued turn's relay_context.
  // In particular, a plain context lookup must never trigger a file download.
  current(link: string, list: Attachment[] | undefined) {
    return list?.map((info) => {
      const e = this.entries.get(info.attachmentId)
      if (!e || e.link !== link || e.expires <= Date.now())
        return {
          attachmentId: info.attachmentId,
          messageId: info.messageId,
          kind: info.kind,
          status: 'unavailable',
          notice: '引用已过期',
        }
      return info.status === 'pending' ? (e.ready ?? info) : info
    })
  }
  private fetch(d: Destination, e: Entry) {
    if (e.ready) return e.ready
    if (!e.loading)
      e.loading = this.download(d, e).finally(() => {
        e.loading = undefined
      })
    return e.loading
  }
  private reserve(e: Entry, n: number) {
    check(this.bytes + n <= MAX_CACHE, '本机附件缓存已满，请稍后重试')
    this.bytes += n
    e.bytes += n
  }
  private async download(d: Destination, e: Entry): Promise<Attachment> {
    const signal = AbortSignal.any([e.controller.signal, AbortSignal.timeout(90000)])
    const { ref, info } = e
    const dir = this.folder(e)
    const ext = extname(ref.name ?? '').toLowerCase()
    const suffix = /^\.[a-z0-9]{1,12}$/.test(ext)
      ? ext
      : ref.kind === 'video'
        ? '.mp4'
        : ref.kind === 'image'
          ? '.img'
          : '.bin'
    const path = join(dir, 'original' + suffix)
    let acquired = false,
      created = false
    try {
      check(this.transport.resource, '当前连接不支持飞书资源下载')
      while (this.running >= 4) await delay(60, undefined, { signal })
      signal.throwIfAborted()
      acquired = true
      this.running++
      mkdirSync(this.root, { recursive: true, mode: 0o700 })
      check(lstatSync(this.root).isDirectory(), '附件缓存目录无效')
      mkdirSync(dir, { mode: 0o700 })
      created = true
      const src = this.transport.resource(d, ref, signal)
      let size = 0
      const account = (n: number) => {
        size += n
        check(size <= MAX_RESOURCE_BYTES, '单个附件超过 256 MiB')
        this.reserve(e, n)
      }
      await pipeline(
        async function* () {
          for await (const chunk of src) {
            signal.throwIfAborted()
            account(chunk.byteLength)
            yield chunk
          }
        },
        createWriteStream(path, { flags: 'wx', mode: 0o600 }),
        { signal }
      )
      signal.throwIfAborted()
      const item: Attachment = { ...info, status: 'ready', path, size }
      if (ref.kind === 'image') {
        check(size > 0, '飞书返回了空图片')
        try {
          // Render one bounded, correctly oriented frame. Never pass untrusted
          // bytes straight to Codex or put base64 in text / queue arguments.
          const input = sharp(path, { limitInputPixels: 64000000, pages: 1 })
          const meta = await input.metadata()
          check(
            ['png', 'jpeg', 'webp', 'gif', 'tiff', 'heif'].includes(meta.format),
            '暂不支持该图片格式'
          )
          const data = await input
            .autoOrient()
            .resize(1600, 1600, { fit: 'inside', withoutEnlargement: true })
            .flatten({ background: 'white' })
            .jpeg({ quality: 90 })
            .timeout({ seconds: 8 })
            .toBuffer()
          this.reserve(e, data.length)
          const preview = join(dir, 'preview.jpg')
          await writeFile(preview, data, { flag: 'wx', mode: 0o600 })
          const original = join(dir, 'original.' + meta.format)
          if (path !== original) await rename(path, original)
          item.path = original
          item.preview = preview
        } catch (err) {
          item.notice =
            err instanceof Problem ? err.message : '无法解码图片，请检查原件或请发送者重新发送'
        }
      }
      signal.throwIfAborted()
      e.ready = item
      return item
    } catch (err) {
      if (created) await rm(dir, { recursive: true, force: true }).catch(() => {})
      this.bytes -= e.bytes
      e.bytes = 0
      return {
        ...info,
        status: 'unavailable',
        notice:
          err instanceof Problem
            ? err.message
            : signal.aborted
              ? '附件下载超时或取消'
              : '附件下载失败，请按 attachmentId 重试',
      }
    } finally {
      if (acquired) this.running--
    }
  }
}

// Only the local Relay process reads generated preview files. Never interpret
// file paths embedded in MCP arguments, Feishu text or history as local reads.
export async function mcpContent(result: unknown) {
  const content: (
    { type: 'text'; text: string } | { type: 'image'; mimeType: 'image/jpeg'; data: string }
  )[] = []
  const attachments = (result as { attachments?: Attachment[] }).attachments
  if (attachments) {
    for (const item of attachments) {
      if (!item.preview) continue
      const data = await readFile(item.preview).catch(() => undefined)
      if (!data) continue
      content.push(
        { type: 'text', text: '飞书图片 ' + item.attachmentId + ' · ' + item.messageId },
        { type: 'image', mimeType: 'image/jpeg', data: data.toString('base64') }
      )
    }
  }
  content.unshift({ type: 'text', text: JSON.stringify(result) })
  return content
}
