import type { ReadStream } from 'node:fs'
import { z } from 'zod'

const alias = z
  .string()
  .trim()
  .min(1)
  .max(48)
  .regex(/^[^<>\r\n]+$/)
const appId = z.string().regex(/^cli_[\w-]+$/)
const openId = z.string().regex(/^ou_[\w-]+$/)
const unique = (values: string[]) => new Set(values).size === values.length
// Older files may still contain per-person lists. Never load or expose these fields.
const room = z.preprocess(
  (row) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return row
    const { users, peers, publishFinal, ...current } = row as Record<string, unknown>
    return current
  },
  z
    .object({
      chatId: z.string().regex(/^oc_[\w-]+$/),
      name: alias,
      allowInvite: z.boolean().default(false),
    })
    .strict()
)
export const configSchema = z
  .object({
    owner: alias.optional(),
    bots: z
      .array(
        z
          .object({
            name: alias,
            appId,
            openId,
            tenant: z.string().min(1),
            secretEnv: z
              .string()
              .regex(/^RELAY_SECRET_[A-Z0-9_]+$/)
              .optional(),
            rooms: z.array(room).default([]),
          })
          .strict()
          .refine((b) => unique(b.rooms.map((r) => r.chatId)), '同一机器人下的群 ID 不能重复')
      )
      .min(1),
  })
  .strict()
  .refine((c) => unique(c.bots.map((b) => b.appId)), '同一应用只能启动一个监听器')

export type Bot = z.output<typeof configSchema>['bots'][number]
export type Room = Bot['rooms'][number]
export type JoinedRoom = { chatId: string; name: string; external?: boolean }
export type RoomChoices = { items: JoinedRoom[]; warning?: string }
export type Session = { id: string; name: string; project: string }
// Display-only metadata from Codex. Do not store it as a binding setting.
export type SessionModel = { model?: string; reasoningEffort?: string }
export const threadIdSchema = z
  .string()
  .trim()
  .regex(/^omt_[\w-]{1,150}$/)
export const topicNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .regex(/^[^\r\n]+$/)
export type ThreadScope = { threadId?: string; topicName?: string }
export type Topic = { appId: string; chatId: string; threadId: string; rootId: string; name?: string }
export type TopicPreview = { threadId: string; title: string; createdAt?: number }
export type TopicPage = { items: TopicPreview[]; scanned: number; cursor?: string }
export const accessSchema = z.enum(['workspace', 'full'])
export type Access = z.infer<typeof accessSchema>
export type Link = ThreadScope & {
  id: string
  appId: string
  chatId: string
  session: Session
  // Only for rooms verified at bind time that have no entry in relay.json.
  discovered?: { name: string; tenant: string }
  // Missing on older bindings and when following the local machine's default.
  access?: Access
  enabled: boolean
}
// An inherited topic retains the group's binding ID, session and permissions.
// Its effective link carries the thread for Feishu I/O only, never for storage.
export type Destination = { bot: Bot; room: Room; link: Link; access: Access; inherited?: true }
export function historyKey(d: Destination) {
  return d.inherited ? d.link.id + '#' + d.link.threadId : d.link.id
}
// A single in-memory event. Exact Feishu content and mention keys stay untouched.
export type Incoming = {
  messageId: string
  threadId?: string
  rootId: string
  createdAt?: number
  type: string
  content: string
  mentions: { key: string; name?: string; openId?: string }[]
  sender: { type?: string; openId?: string }
}
export type HistoryPoint = { messageId: string; createdAt: number }
export type HistoryItem = HistoryPoint & {
  type: string
  sender: { id?: string; name?: string; type?: string }
  text: string
  replyTo?: string
  clipped?: boolean
}
export type History = {
  status: 'ok' | 'unavailable' | 'skipped'
  mode: 'recent' | 'incremental' | 'manual'
  messages: HistoryItem[]
  truncated: boolean
  nextCursor?: string
  notice?: string
}
// The transport returns Feishu list entries, not live event envelopes.
export type HistoryRow = {
  message_id?: string
  chat_id?: string
  thread_id?: string
  root_id?: string
  parent_id?: string
  msg_type?: string
  create_time?: string
  deleted?: boolean
  sender?: { id?: string; sender_type?: string; sender_name?: string; open_bot_id?: string }
  body?: { content: string }
  mentions?: { key: string; name: string; id: string }[]
}
export type HistoryQuery = { since?: number; until: number; pageToken?: string }
export type HistoryPage = { items: HistoryRow[]; next?: string }
export type Resource = {
  messageId: string
  kind: 'image' | 'video' | 'file'
  key: string
  name?: string
}
export type Attachment = {
  attachmentId: string
  messageId: string
  kind: Resource['kind']
  status: 'reference' | 'pending' | 'ready' | 'unavailable'
  name?: string
  path?: string
  size?: number
  preview?: string
  notice?: string
}
export type Conversation = {
  destination: Destination
  message: Incoming
  history?: History
  attachments?: Attachment[]
}
export type Connection = 'idle' | 'connected' | 'connecting' | 'failed' | 'reconnecting'
export const deliveryModeSchema = z.enum(['onDemand', 'resident'])
export type DeliveryMode = z.output<typeof deliveryModeSchema>
export type Takeover = {
  state:
    | 'onDemand'
    | 'queued'
    | 'acquiring'
    | 'waiting'
    | 'owned'
    | 'running'
    | 'releasing'
    | 'paused'
    | 'error'
  detail?: string
}
export type WriterPreview = {
  ticket: string
  pid: number
  executable: string
  started: string
  threads: number
  bindings: string[]
  expires: number
}
export type Overview = {
  version: string
  owner?: string
  defaultAccess: Access
  links: (Link & { session: Session & SessionModel })[]
  topics: Topic[]
  bots: (Omit<Bot, 'secretEnv'> & { state: Connection })[]
  errors: Record<string, string>
  contextWarnings: Record<string, string>
  deliveryMode: DeliveryMode
  modeBlocked?: string
  awaitingReply: string[]
  desktopQueue: boolean
  takeover: Record<string, Takeover>
  waiting: Record<string, 'approval' | 'answer'>
  review: 'auto_review' | 'user'
  desktopKeyFile: string
  mcpPath: string
  nodePath: string
  port: number
}
export type Receipt = { messageId: string; threadId?: string }
export type Mention = { openId: string; name?: string }
export type Upload = { kind: Resource['kind']; name: string; stream: ReadStream }
export type Uploaded = { kind: Resource['kind']; key: string; coverKey?: string }
export type Outgoing = string | { text?: string; markdown?: string; attachments: Uploaded[] }
export interface Transport {
  resource?(dest: Destination, ref: Resource, signal: AbortSignal): AsyncIterable<Uint8Array>
  upload?(dest: Destination, file: Upload, signal: AbortSignal): Promise<string>
  listHistory(dest: Destination, query: HistoryQuery): Promise<HistoryPage>
  post(
    dest: Destination,
    message: Outgoing,
    replyTo?: string,
    mention?: Mention,
    startThread?: boolean
  ): Promise<Receipt>
  invite(dest: Destination, memberId: string): Promise<void>
}
export class Problem extends Error {}
export function check(value: unknown, message: string): asserts value {
  if (!value) throw new Problem(message)
}
export const safeError = (e: unknown) =>
  e instanceof Problem ? e.message : '操作失败，请检查本机服务和配置'
const mention = z.union([z.literal('sender'), openId]).optional()
const text = z
  .string()
  .min(1)
  .refine((v) => !!v.trim())
export const messageIdSchema = z.string().regex(/^om_[\w-]+$/)
const messageId = messageIdSchema
  .optional()
  .describe('关联的来信 replyTo.messageId，用于选择来源、发送者和附件。当前轮次默认最近来信')
const address = {
  target: z
    .enum(['source', 'group', 'topic'])
    .optional()
    .describe('默认 source 跟随来信。整群绑定可选 group 发到群主界面，或 topic 发到同群话题'),
  threadId: threadIdSchema
    .optional()
    .describe(
      '目标飞书话题 ID（omt_…），可从 relay_context 的 topics 中选择。单独传此项等同于 target="topic"'
    ),
}
const localFile = z
  .string()
  .min(1)
  .max(4096)
  .regex(/^[^\p{Cc}]+$/u)
const upload = z
  .object({
    kind: z.enum(['image', 'video', 'file']).describe('图片、可播放的 MP4 视频或普通文件'),
    path: localFile.optional().describe('绑定会话工作目录内的文件，支持相对或绝对路径'),
    attachmentId: z.string().uuid().optional().describe('转发关联来信或其前文中的附件，与 path 二选一'),
    coverPath: localFile.optional().describe('仅视频可指定本地封面图片'),
  })
  .strict()
  .refine((a) => !!a.path !== !!a.attachmentId, '每个附件需提供 path 或 attachmentId，二选一')
  .refine((a) => !a.coverPath || a.kind === 'video', '只有视频可以指定封面')
export type UploadInput = z.output<typeof upload>
const content = {
  text: text.optional().describe('纯文本，与 markdown 二选一。只发附件时可省略'),
  markdown: text.optional().describe('飞书富文本正文，支持标题、表格、列表、链接和代码块'),
  attachments: z.array(upload).min(1).max(8).optional().describe('单发附件或与正文一起发送，最多 8 个'),
  mention,
  messageId,
}
function hasContent(v: { text?: string; markdown?: string; attachments?: UploadInput[] }) {
  return !(v.text && v.markdown) && !!(v.text || v.markdown || v.attachments?.length)
}
const contentError = '请提供 text、markdown 或 attachments。text 与 markdown 只能选一个'
const say = z
  .object({ ...content, ...address })
  .strict()
  .refine(hasContent, contentError)
export type ReplyAddress = Pick<z.output<typeof say>, 'target' | 'threadId'>
export const historyInput = z
  .object({
    messageId,
    limit: z.number().int().min(1).max(50).optional(),
    before: z.number().int().positive().max(8640000000000000).optional(),
    cursor: z
      .string()
      .regex(/^[a-zA-Z0-9_-]{43}$/)
      .optional(),
  })
  .strict()
export const toolInput = {
  relay_context: z
    .object({
      messageId,
      attachmentId: z
        .string()
        .uuid()
        .optional()
        .describe('只取已在原群或原话题返回过的指定附件，含预览和本机路径'),
    })
    .strict(),
  relay_history: historyInput,
  relay_ask: z
    .object({
      messageId,
      ...address,
      mention: z
        .union([z.literal('sender'), z.literal('none'), openId])
        .optional()
        .describe('提问默认提醒来信发送者。none 不提醒，也可指定 Open ID'),
      question: z.string().trim().min(1).max(1500),
      options: z.array(z.string().trim().min(1).max(180)).min(1).max(8).optional(),
    })
    .strict(),
  relay_reply: say,
  relay_send: say,
  relay_topic: z
    .object({
      title: z
        .string()
        .trim()
        .min(1)
        .max(100)
        .regex(/^[^\r\n]+$/),
      ...content,
    })
    .strict()
    .refine(hasContent, contentError),
  relay_invite: z.object({ memberId: z.union([openId, appId]) }).strict(),
}
export type Tool = keyof typeof toolInput
export type Invoke = (tool: Tool, args: unknown) => Promise<unknown>
