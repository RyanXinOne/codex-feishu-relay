import type { Interpret } from '../codex/intent.ts'
import { Problem, check, type Incoming } from '../model.ts'

export const waitMs = 240_000
export type FollowUp = { sourceMessageId: string; sender: Incoming['sender']; shared: boolean }
export type Prompt = {
  text: string
  choices?: string[]
  approval?: boolean
  interpret?: Interpret
  onFollowUp?: (info: FollowUp) => void
}
export type Interaction = {
  capture?: () => Interaction
  ask: (prompt: Prompt, signal: AbortSignal) => Promise<string | undefined>
  notice: (text: string) => Promise<void>
}
type Pending = {
  link: string
  threadId?: string
  prompt: Prompt
  messageId?: string
  clarifications: Set<string>
  post: (text: string, approver?: string) => Promise<string>
  reviewing?: AbortController
  lastReviewAt?: number
  posted: ReturnType<typeof Promise.withResolvers<void>>
  started: number
  expires: number
  finish: (reply?: string) => void
  notify: (text: string) => Promise<void>
  reminded?: boolean
}

// Only native requests can open an approval. Business replies are ordinary
// conversation, interpreted by Codex in the originating thread.
export class Questions {
  private entries = new Set<Pending>()
  private timeout: number
  constructor(timeout = waitMs) {
    this.timeout = timeout
  }
  cancel(link?: string) {
    for (const p of this.entries) if (!link || link === p.link) p.finish()
  }
  state(link: string) {
    let state: 'approval' | 'answer' | undefined
    for (const p of this.entries) {
      if (p.link !== link) continue
      if (p.prompt.approval) return 'approval'
      state = 'answer'
    }
    return state
  }
  async ask(
    link: string,
    prompt: Prompt,
    signal: AbortSignal,
    post: Pending['post'],
    notify: (text: string) => Promise<void>,
    threadId?: string
  ) {
    signal.throwIfAborted()
    check(prompt.text.trim() && prompt.text.length <= 3000, '问题过长或为空')
    const body = prompt.approval
      ? [
          '需要真人审批',
          prompt.text,
          '请在 4 分钟内直接 @ 我说明是否执行，例如「可以，继续吧」或「先别执行了」。有多条审批或同时有其他问题时，请引用这条消息。',
        ].join('\n')
      : [prompt.text, ...(prompt.choices?.map((choice) => '• ' + choice) ?? [])].join('\n')
    const waiting = Promise.withResolvers<string | undefined>()
    const started = Date.now()
    const entry: Pending = {
      link,
      threadId,
      prompt,
      post,
      clarifications: new Set(),
      posted: Promise.withResolvers<void>(),
      notify,
      started,
      expires: started + this.timeout,
      finish: (reply) => {
        if (this.entries.delete(entry)) {
          entry.reviewing?.abort()
          entry.posted.resolve()
          waiting.resolve(reply)
        }
      },
    }
    this.entries.add(entry)
    const stop = () => entry.finish()
    let expired = false
    const timer = setTimeout(() => {
      expired = true
      stop()
    }, this.timeout)
    signal.addEventListener('abort', stop, { once: true })
    try {
      entry.messageId = await post(body)
      check(entry.messageId, '飞书未返回提问消息 ID')
      entry.posted.resolve()
      const result = await waiting.promise
      // Let Codex handle an unanswered business question in context.
      if (prompt.approval && !result && !signal.aborted && expired)
        await notify('飞书审批已超时，未授予权限。').catch(() => {})
      return result
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', stop)
      stop()
    }
  }

  // Called only after checking the event, binding, actual @ and duplicate id.
  receive(
    link: string,
    msg: Incoming,
    atKey: string,
    parent?: string,
    topicRoot?: string
  ): boolean | Promise<boolean> {
    if (msg.type !== 'text' || !atKey) return false
    let text
    try {
      text = JSON.parse(msg.content).text
    } catch {
      return false
    }
    if (typeof text !== 'string' || !text.includes(atKey)) return false
    const value = text.replace(atKey, ' ').trim()
    const decision = value === '批准' || value === '拒绝'
    const human = msg.sender.type === 'user' && /^ou_[\w-]+$/.test(msg.sender.openId ?? '')
    // Take a snapshot before waiting for any outstanding send receipts:
    // an event must never resolve a question opened after that event.
    const now = Date.now()
    const active = Array.from(this.entries).filter(
      (p) => p.link === link && p.threadId === msg.threadId && p.expires > now
    )
    const quoted = parent && parent !== topicRoot
    const isLive = (p: Pending) => this.entries.has(p) && p.expires > Date.now()
    const review = (entry: Pending) => {
      if (!isLive(entry) || !human || !value) return true
      // Feishu can deliver two replies out of order. An earlier "yes" must
      // never supersede a newer "stop" while its interpretation is pending.
      if (msg.createdAt !== undefined) {
        if (msg.createdAt < (entry.lastReviewAt ?? entry.started)) return true
        entry.lastReviewAt = msg.createdAt
      }
      if (decision) {
        entry.finish(value === '批准' ? 'accept' : 'decline')
        return true
      }
      if (!entry.prompt.interpret) return !!quoted
      return this.interpret(entry, value, msg.sender.openId!, !!quoted)
    }
    if (quoted) {
      // A quote always names a particular prompt, even while other requests wait.
      const matches = (p: Pending) => p.messageId === parent || p.clarifications.has(parent!)
      const match = () => {
        const entry = active.find(matches)
        if (!entry) return decision
        if (!isLive(entry)) return true
        if (entry.prompt.approval) return review(entry)
        if (value) entry.finish(value)
        return true
      }
      if (active.some(matches)) return match()
      const sending = active.filter((p) => !p.messageId)
      return sending.length ? Promise.all(sending.map((p) => p.posted.promise)).then(match) : decision
    }

    const approvals = active.filter((p) => p.prompt.approval)
    const questions = active.filter(
      (p) => !p.prompt.approval && (msg.createdAt === undefined || msg.createdAt >= p.started)
    )
    // A free-text answer to an open business question cannot issue a grant.
    // Direct, explicit decisions and quoted replies remain unambiguous.
    if (approvals.length && (decision || (!questions.length && human && value))) {
      if (!human) return true
      if (approvals.length > 1) {
        // An unscoped correction may refer to any in-flight interpretation.
        for (const p of approvals) p.reviewing?.abort()
        this.remind(approvals, '有多条待审批，请引用对应审批消息并 @ 我。本次未授权。')
        return true
      }
      const entry = approvals[0]
      return entry.messageId ? review(entry) : entry.posted.promise.then(() => review(entry))
    }
    if (!value || !questions.length) return decision
    // Wake all waiting calls on the same business follow-up, without a second steer.
    const followUp = { sourceMessageId: msg.messageId, sender: msg.sender, shared: questions.length > 1 }
    const answer = () => {
      for (const entry of questions) {
        if (!entry.messageId || !isLive(entry)) continue
        entry.prompt.onFollowUp?.(followUp)
        entry.finish(value)
      }
      return true
    }
    const sending = questions.filter((p) => !p.messageId)
    return sending.length ? Promise.all(sending.map((p) => p.posted.promise)).then(answer) : answer()
  }
  private async interpret(entry: Pending, reply: string, approver: string, quoted: boolean) {
    // A newer human reply or a resolved/cancelled request invalidates an
    // in-flight interpretation. A late completion may never grant access.
    entry.reviewing?.abort()
    const review = (entry.reviewing = new AbortController())
    const signal = AbortSignal.any([review.signal, AbortSignal.timeout(25_000)])
    const live = () => !review.signal.aborted && this.entries.has(entry) && entry.expires > Date.now()
    let prompt: string
    try {
      check(safeToShow(reply) && !reply.includes('@_user_'), '无法判断这条回复')
      const intent = await entry.prompt.interpret!(entry.prompt.text, reply, signal)
      if (!live()) return true
      signal.throwIfAborted()
      if (intent === 'other' && !quoted) return false
      if (intent === 'approve' || intent === 'decline') {
        entry.finish(intent === 'approve' ? 'accept' : 'decline')
        return true
      }
      prompt = '尚未授权。你希望现在按申请的范围执行，还是先停下？请直接 @ 我说明。'
    } catch {
      prompt = '这次没能确认你的意思，尚未授权。请 @ 我重新说明，或直接回复「批准」或「拒绝」。'
    }
    if (live()) {
      try {
        const id = await entry.post(prompt, approver)
        if (id && live()) entry.clarifications.add(id)
      } catch {
        if (live())
          await entry.notify('无法确认审批意见，尚未授权。请在原位置 @ 我重试。').catch(() => {})
      }
    }
    return true
  }
  private remind(entries: Pending[], text: string) {
    const target = entries.find((p) => this.entries.has(p) && !p.reminded)
    if (!target) return
    for (const entry of entries) entry.reminded = true
    void target.notify(text).catch(() => {})
  }
}

// All questions, including model-generated ones, go into a group. Do not
// publish a secret field, a token-like argument or a private key to that group.
export function safeToShow(text: string) {
  return (
    text.length <= 3000 &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]|-----BEGIN [^\n]*PRIVATE KEY|(?:password|api[-_]?key|passphrase|authorization|access[-_]?token|\btoken\b|credential|cookie|secret|密码|口令|验证码|密钥|私钥|令牌)|\bBearer\s+\S+|\b(?:sk|ghp|xoxb)[-_][a-z\d_-]{10,}|:\/\/[^/\s]+:[^/\s]+@/i.test(
      text
    )
  )
}
export function requirePublic(text: string) {
  if (!safeToShow(text))
    throw new Problem('内容包含敏感字段或过长，未向飞书发送。请改用不含敏感信息的提问。')
}
