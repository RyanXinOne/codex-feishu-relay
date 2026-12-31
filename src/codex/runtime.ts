import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { promisify } from 'node:util'
import { once } from 'node:events'
import { statSync } from 'node:fs'
import { createConnection } from 'node:net'
import { createInterface } from 'node:readline'
import { basename, isAbsolute } from 'node:path'
import { mcpPath, version } from '../local.ts'
import { setTimeout as delay } from 'node:timers/promises'
import WebSocket from 'ws'
import { check, Problem, type Access, type Conversation, type Session } from '../model.ts'
import {
  feedback,
  forward,
  trustedRequest,
  fullAccessInstruction,
  type Run,
  type Ready,
  type Steer,
} from '../core/bridge.ts'

import { interpreter, type Interpret } from './intent.ts'
import { NativeTurn, permissionFailure, type ServerRequest } from './native.ts'
import type { Interaction } from '../core/questions.ts'

type Reviewer = 'auto_review' | 'user'
export const reviewerFor = (env: NodeJS.ProcessEnv): Reviewer =>
  env.RELAY_APPROVAL_MODE === 'feishu' ? 'user' : 'auto_review'

// The CLI, thread/resume and turn/start each accept a different representation
// of the same policy. Only an independently owned turn can use the local choice.
type Execution = Access | 'read-only'
function policyFor(mode: Execution, reviewer: Reviewer) {
  if (mode === 'full')
    return {
      sandbox: 'danger-full-access',
      sandboxPolicy: { type: 'dangerFullAccess' },
      approvalPolicy: 'never',
    } as const
  if (mode === 'read-only')
    return {
      sandbox: 'read-only',
      sandboxPolicy: { type: 'readOnly', networkAccess: false },
      approvalPolicy: 'never',
    } as const
  return {
    sandbox: 'workspace-write',
    sandboxPolicy: { type: 'workspaceWrite', networkAccess: false },
    approvalPolicy: 'on-request',
    approvalsReviewer: reviewer,
  } as const
}
export { mcpPath }
type Thread = {
  id: string
  name?: string
  cwd: string
  ephemeral?: boolean
  status?: { type: string }
  model?: string | null
  reasoningEffort?: string | null
}
type Params = Record<string, unknown>
type Frame = {
  id?: number | string
  method?: string
  params?: any
  result?: unknown
  error?: { code: number; message?: string }
}
type Pending = { resolve: (result: any) => void; reject: (err: Error) => void; resumeId?: string }
const connectionError = () => new Problem('Codex App Server 已断开，请检查 CLI 版本和登录状态')
class RpcRejected extends Problem {}
// A specific rejection before any user input was submitted. Never infer
// ownership from the generic -32600 code or a local "notLoaded" status.
export class PermissionBlocked extends RpcRejected {}
export class WriterBusy extends RpcRejected {}
const cliEnv = (env: NodeJS.ProcessEnv) =>
  Object.fromEntries(
    Object.entries(env).filter(([k]) => !k.startsWith('RELAY_') && k !== 'CODEX_THREAD_ID')
  )

function writerOwnsThread(error: Frame['error'], threadId: string) {
  return (
    error?.code === -32600 &&
    /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(threadId) &&
    error.message === 'thread ' + threadId + ' already has an active writer'
  )
}

export const queueEnabled = (env: NodeJS.ProcessEnv) =>
  !env.RELAY_CODEX_SOCKET && env.RELAY_DESKTOP_QUEUE !== '0'

async function queueInput(env: NodeJS.ProcessEnv, c: Conversation, signal: AbortSignal) {
  const threadId = c.destination.link.session.id
  signal.throwIfAborted()
  // The native client already owns this thread. Do not resume it on a daemon
  // or put any Relay credential in the queued conversation or subprocess.
  let output: string
  try {
    const result = await promisify(execFile)(
      env.RELAY_CODEX_BIN || 'codex',
      ['queue', '--thread', threadId, '--message', forward(c, 'queue')],
      { env: cliEnv(env), timeout: 15000, maxBuffer: 65536, signal, windowsHide: true }
    )
    output = result.stdout.trim()
  } catch {
    // Node's raw error includes the complete command and therefore message text.
    throw new Problem('Codex Queue 未确认投递，请在原会话核对消息及 CLI 版本。为避免重复，未自动重发。')
  }
  const receipt = /^Queued message [\da-f-]+ for thread ([\da-f-]+)\.$/i.exec(output)
  check(receipt?.[1] === threadId, 'Codex Queue 未返回目标会话的入队确认，请在原会话核对。未自动重发。')
}

export class Rpc {
  child?: ChildProcessWithoutNullStreams
  private socket?: WebSocket
  seq = 0
  pending = new Map<number, Pending>()
  onRequest?: (request: ServerRequest) => Promise<unknown>
  onEvent: (frame: Frame) => void = () => {}
  onClose: () => void = () => {}
  closed = false
  constructor(env = process.env, mode: Execution = 'read-only', cwd?: string) {
    // Opt in to a local App Server shared with an interactive client. Never
    // connect to an arbitrary network endpoint or take ownership of its process.
    const path = env.RELAY_CODEX_SOCKET
    if (path) {
      const info = isAbsolute(path) && statSync(path, { throwIfNoEntry: false })
      check(
        info && info.isSocket() && info.uid === process.getuid?.(),
        '请确认 RELAY_CODEX_SOCKET 指向本人运行的本机 Codex 套接字'
      )
      const socket = new WebSocket('ws://localhost/', {
        createConnection: () => createConnection(path),
        handshakeTimeout: 5000,
        perMessageDeflate: false,
      })
      this.socket = socket
      socket.on('message', (v) => this.receive(v.toString()))
      socket.on('error', () => this.disconnect())
      socket.on('close', () => this.disconnect())
      return
    }
    const policy = policyFor(mode, reviewerFor(env))
    this.child = spawn(
      env.RELAY_CODEX_BIN || 'codex',
      [
        'app-server',
        '--listen',
        'stdio://',
        '--disable',
        'apps',
        '--disable',
        'plugins',
        '--disable',
        'hooks',
        ...(mode === 'full' ? [] : ['-c', 'web_search="disabled"']),
        '-c',
        'sandbox_mode="' + policy.sandbox + '"',
        '-c',
        'approval_policy="' + policy.approvalPolicy + '"',
        ...(policy.approvalsReviewer
          ? ['-c', 'approvals_reviewer="' + policy.approvalsReviewer + '"']
          : []),
      ],
      { env: cliEnv(env), stdio: 'pipe', cwd }
    )
    this.child.stderr.resume()
    this.child.once('error', () => this.disconnect())
    this.child.once('exit', () => this.disconnect())
    this.child.stdin.on('error', () => this.disconnect())
    createInterface({ input: this.child.stdout }).on('line', (line) => this.receive(line))
  }
  private receive(line: string) {
    let frame: Frame
    try {
      frame = JSON.parse(line)
    } catch {
      return
    }
    if (frame.id != null && frame.method) {
      // Server requests use a separate id space. Keep consuming events while a person answers.
      const { id, method, params } = frame
      void Promise.resolve(this.onRequest?.({ id, method, params })).then(
        (result) =>
          this.send(
            result === undefined
              ? { id, error: { code: -32601, message: 'Unsupported server request' } }
              : { id, result }
          ),
        () => this.send({ id, error: { code: -32603, message: 'Could not resolve server request' } })
      )
    } else if (typeof frame.id === 'number') {
      const handler = this.pending.get(frame.id)
      if (handler?.resumeId && writerOwnsThread(frame.error, handler.resumeId))
        handler.reject(new WriterBusy('另一 Codex 客户端正在使用该会话'))
      else if (
        frame.error &&
        (permissionFailure(frame.error.message) ||
          /approval policy|approval[s_ ]reviewer|sandbox mode|approvalPolicy|approvalsReviewer/i.test(
            frame.error.message ?? ''
          ))
      )
        handler?.reject(new PermissionBlocked('Codex 拒绝了所请求的权限配置'))
      else if (frame.error)
        handler?.reject(
          new RpcRejected('Codex 请求失败（' + frame.error.code + '），请检查会话归属、模型与配置')
        )
      else handler?.resolve(frame.result)
    } else this.onEvent(frame)
  }
  private disconnect() {
    if (this.closed) return
    this.closed = true
    for (const p of this.pending.values()) p.reject(connectionError())
    this.onClose()
  }
  send(payload: unknown) {
    if (this.closed) return
    if (this.socket) this.socket.send(JSON.stringify(payload))
    else this.child?.stdin.write(JSON.stringify(payload) + '\n')
  }
  async call<T = any>(method: string, params: Params): Promise<T> {
    if (this.closed) throw connectionError()
    const id = ++this.seq
    const timer = setTimeout(
      () => this.pending.get(id)?.reject(new Problem('Codex 接口超时（' + method + '）')),
      30000
    )
    try {
      return await new Promise<T>((resolve, reject) => {
        this.pending.set(id, {
          resolve,
          reject,
          resumeId: method === 'thread/resume' ? (params.threadId as string) : undefined,
        })
        this.send({ id, method, params })
      })
    } finally {
      clearTimeout(timer)
      this.pending.delete(id)
    }
  }
  async isolation(cwd: string) {
    const { config } = await this.call('config/read', { cwd, includeLayers: false })
    // Explicitly enabled user plugins can add servers even when the global
    // feature is disabled. Scope these overrides to the child, never config.toml.
    return {
      features: { plugins: false, apps: false, remote_plugin: false, hooks: false },
      plugins: Object.fromEntries(
        Object.keys(config.plugins ?? {}).map((name) => [name, { enabled: false }])
      ),
      mcp_servers: Object.fromEntries(
        Object.keys(config.mcp_servers ?? {}).map((name) => [name, { enabled: false, required: false }])
      ),
    }
  }
  async init(interactive = false) {
    if (this.socket && this.socket.readyState === WebSocket.CONNECTING)
      await new Promise<void>((resolve, reject) => {
        this.socket!.once('open', resolve)
        this.socket!.once('error', () => reject(connectionError()))
      })
    await this.call('initialize', {
      clientInfo: { name: 'relay', title: 'Relay', version },
      capabilities: interactive ? { experimentalApi: true, requiredHumanApproval: true } : {},
    })
    this.send({ method: 'initialized' })
  }
  close() {
    this.socket?.close()
    this.child?.stdin.end()
    this.child?.kill()
    this.disconnect()
  }
}
const summary = (thread: Thread): Session => ({
  id: thread.id,
  name: thread.name || '会话 ' + thread.id.slice(-8),
  project: basename(thread.cwd),
})
export async function sessions(rpc: Rpc, searchTerm = '', cursor?: string) {
  const page = await rpc.call<{ data: Thread[]; nextCursor: string | null }>('thread/list', {
    archived: false,
    limit: 50,
    currentAccountOnly: true,
    modelProviders: [],
    sourceKinds: ['cli', 'vscode', 'appServer', 'exec'],
    searchTerm: searchTerm || undefined,
    cursor,
  })
  return { items: page.data.filter((t) => !t.ephemeral).map(summary), cursor: page.nextCursor }
}
export async function readThread(rpc: Pick<Rpc, 'call'>, id: string) {
  const { thread } = await rpc.call<{ thread: Thread }>('thread/read', {
    threadId: id,
    includeTurns: false,
  })
  check(thread.id === id && !thread.ephemeral, '会话不可绑定')
  return thread
}
export async function lookup(rpc: Rpc, id: string): Promise<Session | undefined> {
  check(/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id), '请输入本机可恢复的 Codex 会话 UUID')
  return summary(await readThread(rpc, id))
}

export async function options(
  rpc: Rpc,
  cwd: string,
  port: number,
  token: string,
  allowInvite = false,
  reviewer: Reviewer = 'auto_review',
  access: Access = 'workspace'
) {
  const isolation = await rpc.isolation(cwd)
  const { sandbox, approvalPolicy, approvalsReviewer } = policyFor(access, reviewer)
  const tools = [
    'relay_context',
    'relay_history',
    'relay_ask',
    'relay_reply',
    'relay_send',
    'relay_topic',
  ]
  if (allowInvite) tools.push('relay_invite')
  return {
    sandbox,
    approvalPolicy,
    approvalsReviewer,
    config: {
      ...isolation,
      mcp_servers: {
        ...isolation.mcp_servers,
        relay: {
          enabled: true,
          command: process.execPath,
          args: [mcpPath],
          required: true,
          // Scope this MCP to the bound conversation. Resident credentials are checked per turn.
          enabled_tools: tools,
          tool_timeout_sec: 290,
          tools: Object.fromEntries(tools.map((name) => [name, { approval_mode: 'approve' }])),
          // Codex merges nested environment overrides with config.toml.
          // Do not reuse the desktop identity on a Relay-owned turn.
          env: { RELAY_PORT: String(port), RELAY_TOKEN: token, RELAY_DESKTOP_KEY_FILE: '' },
        },
      },
    },
    developerInstructions: [
      '本轮消息来自飞书，来源为 MCP relay。replyTo 标明本机机器人、来信位置和绑定方式。通常原位回复，具体位置由你在绑定范围内选择。',
      trustedRequest,
      '按 message.mentions 的 key 识别被 @ 的对象。sender 用于寻址回复。history.messages 按时间正序排列。',
      '前文不够时可调用 relay_history。传对应的 messageId，优先用 cursor=history.nextCursor 补读。没有游标时可用 limit 或 before（不含该毫秒）。历史不可用时说明必要的限制，不能猜测讨论内容。',
      '工作期间可能收到其他来信。及时结合新信息调整，兼顾之前还没有回答的问题，可选择合并回复或分开发送。建议用 messageId（取自 replyTo.messageId）关联所处理的来信，用 target 选择发布位置。mention="sender" 指向这条来信的发送者。',
      feedback,
      '飞书看不到本地进度文字。实际发言请调用 MCP relay，包括最终需要交付的结果。回复前可用 relay_context 核对本轮各条来信及其发送者。可按讨论需要新建话题。仅在明确要求时邀请成员。',
      access === 'full'
        ? fullAccessInstruction
        : '本轮使用工作区沙箱。按需使用 Codex 原生审批。最终文字也必须可以直接发到当前飞书会话。',
    ].join('\n'),
  }
}
export async function checkTools(rpc: Rpc, threadId: string) {
  for (let i = 0; i < 25; i++) {
    const page = await rpc.call('mcpServerStatus/list', { threadId, limit: 100 })
    check(
      !page.nextCursor &&
        page.data.every((s: any) => s.name === 'relay' || s.runtimeStatus === 'disabled'),
      '该会话加载了其他 MCP 服务，请隔离 Codex 配置后再试'
    )
    const relay = page.data.find((s: any) => s.name === 'relay')
    if (
      relay?.tools?.relay_ask &&
      relay?.tools?.relay_reply &&
      relay?.tools?.relay_send &&
      relay?.tools?.relay_history
    )
      return
    await delay(200)
  }
  throw new Problem('当前会话未能加载 Relay MCP 工具')
}
export function turnInput(c: Conversation, shared: boolean) {
  return [
    { type: 'text', text: forward(c, shared ? 'shared' : 'independent') },
    ...(c.attachments ?? []).flatMap((a) => (a.preview ? [{ type: 'localImage', path: a.preview }] : [])),
  ]
}
// A resident App Server multiplexes these callbacks by thread. Each turn
// gets its own view, never the process-wide notification handlers.
export type TurnRpc = Pick<Rpc, 'call' | 'closed' | 'onEvent' | 'onRequest' | 'onClose'> & {
  started?: (turnId: string) => void
}
async function steerInput(
  rpc: TurnRpc,
  c: Conversation,
  turnId: string,
  ended: () => boolean,
  shared: boolean
) {
  const threadId = c.destination.link.session.id
  try {
    const accepted = await rpc.call('turn/steer', {
      threadId,
      expectedTurnId: turnId,
      input: turnInput(c, shared),
    })
    check(accepted.turnId === turnId, 'Codex 确认的轮次与当前轮次不一致')
    return true
  } catch (err) {
    // A definite rejection at turn completion can safely start a fresh turn.
    // Never replay after a lost response, timeout or mismatched confirmation.
    if (err instanceof RpcRejected) {
      if (ended()) return false
      const { thread } = await rpc.call('thread/read', { threadId, includeTurns: false })
      if (thread.id === threadId && thread.status?.type === 'idle') return false
    }
    throw err
  }
}
async function submit(
  rpc: TurnRpc,
  c: Conversation,
  signal: AbortSignal,
  shared: boolean,
  reviewer: Reviewer
): Promise<string> {
  const threadId = c.destination.link.session.id
  if (shared) {
    const { data } = await rpc.call('thread/turns/list', {
      threadId,
      limit: 1,
      sortDirection: 'desc',
      itemsView: 'notLoaded',
    })
    const live = data[0]
    if (live?.status === 'inProgress') {
      signal.throwIfAborted()
      if (await steerInput(rpc, c, live.id, () => false, true)) return live.id
    } else {
      const { thread } = await rpc.call('thread/read', { threadId, includeTurns: false })
      check(
        thread.id === threadId && thread.status?.type === 'idle',
        '未能确认当前活动轮次，已停止投递以免启动并行会话'
      )
    }
  }
  signal.throwIfAborted()
  const { sandboxPolicy, approvalPolicy, approvalsReviewer } = policyFor(
    shared ? 'read-only' : c.destination.access,
    reviewer
  )
  const result = await rpc.call('turn/start', {
    threadId,
    input: turnInput(c, shared),
    approvalPolicy,
    approvalsReviewer,
    sandboxPolicy,
  })
  const turnId = result.turn?.id
  check(typeof turnId === 'string' && turnId, 'Codex 未返回活动轮次 ID')
  return turnId
}
export async function turn(
  rpc: TurnRpc,
  conversation: Conversation,
  signal: AbortSignal,
  timeout = 900000,
  ready?: Ready,
  shared = false,
  interaction?: Interaction,
  reviewer: Reviewer = 'auto_review',
  interpret?: Interpret
): Promise<string> {
  const threadId = conversation.destination.link.session.id
  let current: string | undefined
  let answer = ''
  let native: NativeTurn | undefined
  let ended = false
  let pending: Promise<boolean> | undefined
  const finished = Promise.withResolvers<string>()
  // Completion/notification may race the turn/start response on a fast provider.
  const early: (() => void)[] = []
  function receive(frame: Frame) {
    const p = frame.params
    if (!p || p.threadId !== threadId) return
    if (!current) {
      early.push(() => {
        if (current) receive(frame)
      })
      return
    }
    if (frame.method) native?.event(frame.method, p)
    if (frame.method === 'item/completed' && p.turnId === current) timer.refresh()
    if (
      frame.method === 'item/completed' &&
      p.turnId === current &&
      p.item?.type === 'agentMessage' &&
      p.item.phase !== 'commentary'
    ) {
      answer = p.item.text || answer
    }
    if (frame.method === 'turn/completed' && p.turn?.id === current) {
      ended = true
      if (p.turn.status === 'completed') finished.resolve(answer)
      else finished.reject(new Problem('Codex 未完成此轮对话，请在原会话查看详情'))
    }
  }
  rpc.onEvent = receive
  signal.throwIfAborted()
  if (!shared && interaction)
    rpc.onRequest = (frame) => {
      // Replay requests and notifications in wire order, including any
      // serverRequest/resolved emitted before turn/start has returned.
      if (native) return native.handle(frame)
      return new Promise((resolve) => early.push(() => resolve(native?.handle(frame))))
    }
  const turnId = await submit(rpc, conversation, signal, shared, reviewer).catch((error) => {
    rpc.onRequest = undefined
    early.forEach((next) => next())
    throw error
  })
  current = turnId
  rpc.started?.(turnId)
  if (!shared && interaction) native = new NativeTurn(threadId, turnId, interaction, signal, interpret)
  const stop = () => {
    if (!ended && !shared) void rpc.call('turn/interrupt', { threadId, turnId }).catch(() => {})
    ended = true
    finished.reject(new Problem('对话已取消或回复超时'))
  }
  const timer = setTimeout(stop, timeout)
  const steer: Steer = async (next) => {
    signal.throwIfAborted()
    check(next.destination.link.id === conversation.destination.link.id, '无法将消息插入其他绑定')
    if (ended) return false
    check(next.destination.access === conversation.destination.access, '当前轮次的执行权限已变化')
    const accepted = await steerInput(rpc, next, turnId, () => ended, shared)
    if (!accepted && !ended) {
      ended = true
      finished.reject(new Problem('已确认旧轮次结束，未收到完成通知，保留原同步位置'))
    }
    if (accepted && !ended) timer.refresh()
    return accepted
  }
  try {
    rpc.onClose = () => finished.reject(connectionError())
    if (rpc.closed || signal.aborted) stop()
    signal.addEventListener('abort', stop, { once: true })
    early.forEach((next) => next())
    early.length = 0
    if (!ended) ready?.((next) => (pending = steer(next)))
    return await finished.promise
  } finally {
    ended = true
    signal.removeEventListener('abort', stop)
    rpc.onClose = () => {}
    rpc.onRequest = undefined
    rpc.onEvent = () => {}
    await native?.close()
    // Keep this exact RPC alive until a racing steer request is acknowledged.
    if (pending && !signal.aborted && !rpc.closed) await pending.catch(() => {})
    clearTimeout(timer)
  }
}
export function verifyPolicy(
  result: {
    sandbox?: { type: string; networkAccess?: boolean }
    approvalPolicy: string
    approvalsReviewer?: string
  },
  access: Execution,
  reviewer: Reviewer
) {
  const expected = policyFor(access, reviewer)
  if (
    result.sandbox?.type !== expected.sandboxPolicy.type ||
    (expected.sandboxPolicy.type !== 'dangerFullAccess' && result.sandbox?.networkAccess !== false) ||
    result.approvalPolicy !== expected.approvalPolicy ||
    (expected.approvalsReviewer && result.approvalsReviewer !== expected.approvalsReviewer)
  )
    throw new PermissionBlocked('未获得预期的 Codex 权限及审批策略，已停止执行')
}

// On-demand delivery owns the connection for one turn. Only this path may queue.
export function runner(port: number, env = process.env): Run {
  const interpret = interpreter(
    (cwd) => new Rpc({ ...env, RELAY_CODEX_SOCKET: undefined }, 'read-only', cwd)
  )
  return async (conversation, token, _invoke, signal, ready, externalMcp, interaction) => {
    const reviewer = reviewerFor(env)
    const access = conversation.destination.access
    let rpc = new Rpc(env, access)
    try {
      await rpc.init(!env.RELAY_CODEX_SOCKET)
      const threadId = conversation.destination.link.session.id
      const { thread } = await rpc.call('thread/read', { threadId, includeTurns: false })
      check(thread.id === threadId && !thread.ephemeral, '目标会话不可用')
      const shared = !!env.RELAY_CODEX_SOCKET && thread.status?.type !== 'notLoaded'
      if (env.RELAY_CODEX_SOCKET && !shared) {
        // The interactive server doesn't own this thread. Use a fresh scoped
        // MCP as usual, without leaving a stale turn token on that server.
        rpc.close()
        rpc = new Rpc({ ...env, RELAY_CODEX_SOCKET: undefined }, access)
        await rpc.init(true)
      }
      let result
      try {
        result = await rpc.call('thread/resume', {
          threadId,
          excludeTurns: true,
          ...(shared
            ? {}
            : await options(
                rpc,
                thread.cwd,
                port,
                token,
                conversation.destination.room.allowInvite,
                reviewer,
                access
              )),
        })
      } catch (error) {
        if (!(error instanceof WriterBusy) || !queueEnabled(env)) throw error
        signal.throwIfAborted()
        externalMcp('queue')
        await queueInput(env, conversation, signal)
        return ''
      }
      check(
        result.thread.id === threadId && (shared || result.thread.status?.type !== 'active'),
        '目标会话由另一进程运行或 ID 不匹配，请检查共享 App Server'
      )
      verifyPolicy(result, shared ? 'read-only' : access, reviewer)
      await checkTools(rpc, threadId)
      if (shared) {
        // Do not steer private work or a session whose existing MCP points elsewhere.
        const context = await rpc.call('mcpServer/tool/call', {
          threadId,
          server: 'relay',
          tool: 'relay_context',
          arguments: {},
        })
        check(
          !context.isError &&
            JSON.parse(context.content[0].text).bindingId === conversation.destination.link.id,
          '当前会话的独立 Relay MCP 与此绑定不匹配，未插入飞书消息'
        )
        externalMcp()
      }
      return await turn(
        rpc,
        conversation,
        signal,
        undefined,
        ready,
        shared,
        interaction,
        reviewer,
        interpret
      )
    } catch (error) {
      if (error instanceof PermissionBlocked && !signal.aborted)
        await interaction
          ?.notice('本机 Codex 的权限或审批配置不符合要求，未能继续。请检查本机版本和组织策略。')
          .catch(() => {})
      throw error
    } finally {
      // Release our writer lock before accepting the next independent turn.
      const child = rpc.child
      const exit =
        child && child.exitCode === null && child.signalCode === null
          ? once(child, 'exit').catch(() => {})
          : undefined
      rpc.close()
      if (exit) await Promise.race([exit, delay(1500, undefined, { ref: false })])
    }
  }
}
