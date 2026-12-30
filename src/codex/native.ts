import type { Interpret } from './intent.ts'
import { check } from '../model.ts'
import { safeToShow, type Interaction } from '../core/questions.ts'

export type ServerRequest = { id: number | string; method: string; params: any }
const command = 'item/commandExecution/requestApproval'
const patch = 'item/fileChange/requestApproval'
const permissions = 'item/permissions/requestApproval'
const input = 'item/tool/requestUserInput'
const elicitation = 'mcpServer/elicitation/request'

function deny(method: string) {
  if (method === command || method === patch) return { decision: 'decline' }
  if (method === permissions) return { permissions: {}, scope: 'turn' }
  if (method === input) return { answers: {} }
  if (method === elicitation) return { action: 'decline', content: null }
  return undefined
}
function describe(method: string, p: any, files?: string[]) {
  const lines: string[] = []
  if (method === command) {
    if (p.networkApprovalContext) {
      const { protocol, host } = p.networkApprovalContext
      check(typeof host === 'string' && !!host, '缺少网络目标')
      lines.push('请求访问网络 ' + JSON.stringify({ protocol, host }))
    }
    if (p.command) {
      check(
        typeof p.command === 'string' && p.command.trim() && !/<\s*\/?\s*at\b/i.test(p.command),
        '无法安全展示命令'
      )
      lines.push((p.kind === 'writeStdin' ? '向已有进程输入 ' : '执行命令 ') + JSON.stringify(p.command))
    }
    check(lines.length, '缺少命令或网络目标')
    if (p.cwd) lines.push('工作目录 ' + JSON.stringify(p.cwd))
  } else if (method === patch) {
    check(files?.length, '未提供要修改的文件')
    lines.push('请求修改下列文件（本次变更）', ...files)
    if (p.grantRoot) lines.push('涉及目录 ' + JSON.stringify(p.grantRoot))
  } else {
    check(
      p.permissions &&
        typeof p.permissions === 'object' &&
        Object.keys(p.permissions).length > 0 &&
        Object.keys(p.permissions).every((k) => k === 'network' || k === 'fileSystem'),
      '未知权限范围'
    )
    lines.push('请求以下权限，仅在当前轮次有效')
    if (p.permissions.network?.enabled) lines.push('允许本轮联网')
    if (p.permissions.fileSystem) lines.push('文件访问范围')
    lines.push(JSON.stringify(p.permissions))
  }
  if (p.environmentId) lines.push('执行环境 ' + JSON.stringify(p.environmentId))
  if (p.reason) lines.push('请求原因 ' + JSON.stringify(p.reason))
  const summary = lines.join('\n')
  check(safeToShow(summary), '审批内容不适合在群内展示')
  return summary
}

export function permissionFailure(value: unknown) {
  if (typeof value !== 'string') return false
  return /permission[ _-]?denied|operation not permitted|access (?:is )?denied|sandbox(?:error| denied| restriction)|requires approval|approval (?:was )?(?:denied|declined|rejected)|not permitted by policy|权限不足|沙箱拒绝|审批被拒|未获授权/i.test(
    value
  )
}

// Only a Relay-owned client can answer these server-initiated requests. A
// completed auto-review is a notification, never an outstanding authorization.
export class NativeTurn {
  private threadId: string
  private turnId: string
  private dialog: Interaction
  private parent: AbortSignal
  private interpret?: Interpret
  private requests = new Map<ServerRequest['id'], AbortController>()
  private files = new Map<string, string[]>()
  private notices = new Set<Promise<void>>()
  private closed = false
  private reported = new Set<string>()
  constructor(
    threadId: string,
    turnId: string,
    dialog: Interaction,
    signal: AbortSignal,
    interpret?: Interpret
  ) {
    this.interpret = interpret
    this.threadId = threadId
    this.turnId = turnId
    this.dialog = dialog
    this.parent = signal
  }
  private async report(text: string, key = text) {
    if (this.parent.aborted || this.reported.has(key)) return
    this.reported.add(key)
    const pending = this.dialog.notice(text).catch(() => {})
    this.notices.add(pending)
    try {
      await pending
    } finally {
      this.notices.delete(pending)
    }
  }
  event(method: string, params: any) {
    if (!params || params.threadId !== this.threadId) return
    if (method === 'serverRequest/resolved') {
      this.requests.get(params.requestId)?.abort()
      return
    }
    if (method === 'turn/completed' && params.turn?.id === this.turnId) {
      const error = params.turn?.error
      if (permissionFailure(error?.message) || error?.codexErrorInfo === 'sandboxError')
        void this.report('工作受到沙箱或权限策略阻止，未能完成该操作。')
      return
    }
    if (params.turnId !== this.turnId) return
    const item = params.item
    if (method === 'item/started' && item?.type === 'fileChange') this.trackFiles(item.id, item.changes)
    if (method === 'item/fileChange/patchUpdated') this.trackFiles(params.itemId, params.changes)
    if (method === 'item/autoApprovalReview/completed') {
      const status = params.review?.status
      if (['denied', 'timedOut', 'aborted'].includes(status)) {
        const why = status === 'denied' ? '拒绝了操作' : status === 'timedOut' ? '超时' : '已中止'
        // The reviewer rationale can quote private thread content.
        void this.report(
          'Codex 自动审批' + why + '，本次未获得授权。将继续处理允许的部分。',
          params.targetItemId || params.reviewId
        )
      }
    }
    if (
      method === 'item/completed' &&
      ['commandExecution', 'fileChange', 'mcpToolCall'].includes(item?.type)
    ) {
      this.files.delete(item.id)
      if (
        item.status === 'declined' ||
        item.status === 'denied' ||
        ((item.status === 'failed' || item.exitCode > 0) &&
          (permissionFailure(item.aggregatedOutput) || permissionFailure(item.error?.message)))
      )
        void this.report('当前操作受到权限限制，未能完成。Codex 将继续处理允许的部分。', item.id)
    }
    if (
      method === 'error' &&
      (permissionFailure(params.error?.message) || params.error?.codexErrorInfo === 'sandboxError')
    )
      void this.report('工作受到沙箱或权限策略阻止，未能完成该操作。')
  }
  private trackFiles(id: string, changes: any) {
    this.files.delete(id)
    if (!Array.isArray(changes)) return
    if (changes.some((c) => typeof c?.path !== 'string' || !c.path)) return
    const paths = changes.map((c) => {
      const label = c.kind?.type === 'delete' ? '删除' : c.kind?.type === 'add' ? '新增' : '修改'
      return (
        label +
        ' ' +
        JSON.stringify(c.path) +
        (c.kind?.move_path ? ' → ' + JSON.stringify(c.kind.move_path) : '')
      )
    })
    this.files.set(id, paths)
  }
  async handle({ id, method, params: p }: ServerRequest) {
    const refusal = deny(method)
    if (
      this.closed ||
      !refusal ||
      p?.threadId !== this.threadId ||
      p.turnId !== this.turnId ||
      this.requests.has(id) ||
      this.parent.aborted
    )
      return refusal
    const controller = new AbortController()
    const signal = AbortSignal.any([this.parent, controller.signal])
    this.requests.set(id, controller)
    try {
      if (method === input) {
        check(Array.isArray(p.questions) && p.questions.length > 0 && p.questions.length <= 3, '无效提问')
        const answers: Record<string, { answers: string[] }> = Object.create(null)
        const dialog = this.dialog.capture?.() ?? this.dialog
        for (const q of p.questions) {
          check(
            !q.isSecret &&
              typeof q.id === 'string' &&
              typeof q.question === 'string' &&
              safeToShow(q.question),
            '私密输入不转发'
          )
          const opts: { label: string; description?: string }[] = q.options ?? []
          const labels = opts.map((o) => o.label)
          const choices = opts.map((o) => o.label + (o.description ? ' — ' + o.description : ''))
          check(safeToShow(choices.join('\n')), '选项包含私密输入')
          // Connector approval prompts can also use the user-input envelope.
          // Never treat a bot's ordinary answer as actionable permission.
          const yes = labels.find((x) => /^(accept|approve|允许|同意|批准)$/i.test(x))
          const no = labels.find((x) => /^(decline|deny|拒绝|取消)$/i.test(x))
          const decision = !!(yes && no)
          const result = await dialog.ask(
            {
              text: q.question,
              approval: decision,
              interpret: decision ? this.interpret : undefined,
              choices: decision ? undefined : choices,
            },
            signal
          )
          if (!result || signal.aborted) return refusal
          const index = choices.indexOf(result)
          answers[q.id] = {
            answers: [
              decision ? (result === 'accept' ? yes! : no!) : index >= 0 ? labels[index] : result,
            ],
          }
        }
        return { answers }
      }
      if (method === elicitation) {
        await this.report('外部服务需要额外交互或登录，已停止该请求。请勿在群里提供口令或凭证。')
        return refusal
      }
      const text = describe(method, p, this.files.get(p.itemId))
      const result = await this.dialog.ask({ text, approval: true, interpret: this.interpret }, signal)
      if (signal.aborted) return refusal
      if (!result) {
        // Questions already sent the timeout notice.
        this.reported.add(p.itemId)
        return refusal
      }
      if (result !== 'accept') {
        await this.report('飞书审批已拒绝，未授予本次操作权限。', p.itemId)
        return refusal
      }
      if (method === permissions) return { permissions: p.permissions, scope: 'turn' }
      return { decision: 'accept' }
    } catch {
      if (!signal.aborted)
        await this.report(
          method === input
            ? '有一项提问包含敏感信息、超长或无法转发，已停止等待。请勿在群里发送凭证。'
            : '操作需要权限，但无法安全展示完整审批内容或发送请求。本次未授予权限。',
          p.itemId
        )
      return refusal
    } finally {
      this.requests.delete(id)
      controller.abort()
    }
  }
  async close() {
    this.closed = true
    for (const pending of this.requests.values()) pending.abort()
    this.requests.clear()
    await Promise.allSettled(this.notices)
  }
}
