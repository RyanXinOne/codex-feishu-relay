import { setTimeout as delay } from 'node:timers/promises'
import { ticket } from '../core/store.ts'
import { NotSubmitted, type Run } from '../core/bridge.ts'
import {
  check,
  Problem,
  safeError,
  type Destination,
  type Link,
  type Takeover,
  type SessionModel,
} from '../model.ts'
import { interpreter } from './intent.ts'
import {
  Rpc,
  WriterBusy,
  checkTools,
  lookup,
  options,
  readThread,
  reviewerFor,
  sessions,
  turn,
  verifyPolicy,
  type TurnRpc,
} from './runtime.ts'

type Flight = { view: TurnRpc; token: string; turnId?: string; finished: Promise<void> }
type Owner = {
  rpc: Rpc
  credential: string
  destination: Destination
  ready: boolean
  flight?: Flight
}
type Slot = {
  id: string
  desired?: Destination
  owner?: Owner
  status: Takeover
  timer?: NodeJS.Timeout
  transition?: Promise<void>
  dirty?: boolean
}

function same(a?: Destination, b?: Destination) {
  return (
    a?.link.id === b?.link.id && a?.access === b?.access && a?.room.allowInvite === b?.room.allowInvite
  )
}

// One stdio client owns all enabled bindings on this machine. Operations on
// a single Codex thread are serialized, including a fast unbind/rebind.
export class Resident {
  private slots = new Map<string, Slot>()
  private client?: { rpc: Rpc; ready: Promise<void> }
  private stopped = false
  private env: NodeJS.ProcessEnv
  private port: number
  private retryMs: number
  constructor(port: number, env = process.env, retryMs = 5000) {
    this.port = port
    this.env = { ...env, RELAY_CODEX_SOCKET: undefined }
    this.retryMs = retryMs
  }
  get pid() {
    return this.client?.rpc.child?.pid
  }
  private async connect() {
    check(!this.stopped, 'Relay 正在停止')
    if (!this.client) {
      const rpc = new Rpc(this.env)
      rpc.onClose = () => {
        if (this.client?.rpc !== rpc) return
        this.client = undefined
        for (const slot of this.slots.values()) {
          if (slot.owner?.rpc === rpc) this.lost(slot)
        }
      }
      rpc.onEvent = (frame) => {
        const slot = this.slots.get(frame.params?.threadId)
        if (!slot?.owner || slot.owner.rpc !== rpc) return
        if (frame.method === 'thread/closed') {
          this.lost(slot)
          return
        }
        const flight = slot.owner.flight
        if (flight && frame.method === 'turn/completed' && frame.params?.turn?.id === flight.turnId)
          flight.turnId = undefined
        flight?.view.onEvent(frame)
      }
      rpc.onRequest = async (frame) => {
        const owner = this.slots.get(frame.params?.threadId)?.owner
        if (owner?.rpc === rpc) return owner.flight?.view.onRequest?.(frame)
      }
      this.client = {
        rpc,
        ready: rpc.init(true).catch((e) => {
          rpc.close()
          throw e
        }),
      }
    }
    const client = this.client
    await client.ready
    check(!client.rpc.closed && client === this.client, 'Relay App Server 已断开')
    return client.rpc
  }
  async list(q?: string, cursor?: string) {
    return sessions(await this.connect(), q, cursor)
  }
  async find(id: string) {
    return lookup(await this.connect(), id)
  }
  async workspace(id: string) {
    return (await readThread(await this.connect(), id)).cwd
  }
  async read(ids: string[]) {
    const result = new Map<string, SessionModel>()
    if (!ids.length) return result
    // A slow read must never close the process that owns other conversations.
    const reads = this.connect()
      .then((rpc) =>
        Promise.allSettled(
          [...new Set(ids)].map(async (id) => {
            const t = await readThread(rpc, id)
            result.set(id, {
              model: t.model || undefined,
              reasoningEffort: t.reasoningEffort || undefined,
            })
          })
        )
      )
      .catch(() => {})
    await Promise.race([reads, delay(2000, undefined, { ref: false })])
    return result
  }
  status(link: Link): Takeover {
    const slot = this.slots.get(link.session.id)
    if (!link.enabled) return slot && !slot.desired ? slot.status : { state: 'paused' }
    if (!slot || slot.desired?.link.id !== link.id)
      return { state: 'error', detail: '该绑定的机器人或群已不在本机配置中' }
    if (slot.status.state === 'owned' && slot.owner?.flight) return { state: 'running' }
    return slot.status
  }
  sync(destinations: Destination[]) {
    if (this.stopped) return
    const desired = new Map(destinations.map((d) => [d.link.session.id, d]))
    for (const id of desired.keys())
      if (!this.slots.has(id)) this.slots.set(id, { id, status: { state: 'acquiring' } })
    for (const slot of this.slots.values()) {
      const next = desired.get(slot.id)
      if (same(slot.desired, next)) continue
      slot.desired = next
      slot.status = { state: next ? 'acquiring' : 'releasing' }
      this.schedule(slot)
    }
  }
  // A return to on-demand delivery must never queue into our own writer.
  // Let late resumes finish, verify all subscriptions are gone, then retire
  // only the owned stdio client. A future activation can connect again.
  async deactivate() {
    this.sync([])
    await Promise.all(
      [...this.slots.values()].map(async (slot) => {
        while (slot.transition) await slot.transition
        check(!slot.owner, '尚未释放全部会话，已保留常驻独占模式，请稍后重试。')
      })
    )
    this.client?.rpc.close()
  }
  retry(link: Link) {
    const slot = this.slots.get(link.session.id)
    check(link.enabled && slot?.desired?.link.id === link.id, '绑定已变更')
    if (['waiting', 'error'].includes(slot.status.state)) {
      slot.status = { state: 'acquiring' }
      this.schedule(slot)
    }
  }
  private lost(slot: Slot) {
    const owner = slot.owner
    slot.owner = undefined
    owner?.flight?.view.onClose()
    if (!owner?.ready || this.stopped) return
    if (slot.desired) {
      slot.status = {
        state: 'error',
        detail: '与 Codex 的连接已断开，正在重试。中断的工作不会自动重发。',
      }
      this.later(slot)
    }
  }
  private later(slot: Slot) {
    clearTimeout(slot.timer)
    if (!this.stopped) slot.timer = setTimeout(() => this.schedule(slot), this.retryMs).unref()
  }
  private schedule(slot: Slot) {
    clearTimeout(slot.timer)
    if (this.stopped) return
    if (slot.transition) {
      slot.dirty = true
      return
    }
    slot.transition = this.reconcile(slot)
      .catch((e) => {
        if (this.stopped || slot.dirty) return
        slot.status =
          e instanceof WriterBusy
            ? { state: 'waiting', detail: '其他 Codex 客户端正在占用该会话。释放后会自动接管。' }
            : { state: slot.desired ? 'error' : 'releasing', detail: safeError(e) }
        this.later(slot)
      })
      .finally(() => {
        slot.transition = undefined
        if (slot.dirty) {
          slot.dirty = false
          this.schedule(slot)
        } else if (!slot.desired && !slot.owner) {
          clearTimeout(slot.timer)
          this.slots.delete(slot.id)
        }
      })
  }
  private async release(slot: Slot, owner: Owner) {
    if (owner.flight) await owner.flight.finished
    if (slot.owner !== owner || owner.rpc.closed) return
    owner.ready = false
    const { rpc } = owner
    const { status } = await rpc.call('thread/unsubscribe', { threadId: slot.id })
    // Unsubscribing an active thread may defer the actual unload. Do not
    // claim success, or resume with new credentials, until it leaves memory.
    if (status !== 'notLoaded') {
      for (let i = 0; slot.owner === owner && i < 12; i++) {
        await delay(80)
        if (slot.owner !== owner) return
        const { thread } = await rpc.call('thread/read', { threadId: slot.id, includeTurns: false })
        if (thread.status?.type === 'notLoaded') break
        if (i === 11) throw new Problem('等待 Codex 释放会话，稍后会自动重试。')
      }
    }
    if (slot.owner === owner) slot.owner = undefined
  }
  private async reconcile(slot: Slot) {
    const target = slot.desired
    if (slot.owner) {
      if (slot.owner.ready && same(slot.owner.destination, target)) {
        slot.status = { state: 'owned' }
        return
      }
      await this.release(slot, slot.owner)
    }
    if (!target || slot.dirty || this.stopped) return
    const rpc = await this.connect()
    const threadId = slot.id
    const thread = await readThread(rpc, threadId)
    const key = ticket()
    const reviewer = reviewerFor(this.env)
    const settings = await options(
      rpc,
      thread.cwd,
      this.port,
      key,
      target.room.allowInvite,
      reviewer,
      target.access
    )
    if (slot.dirty || this.stopped) return
    const owner: Owner = { rpc, credential: key, destination: target, ready: false }
    slot.owner = owner
    try {
      const result = await rpc.call('thread/resume', {
        ...settings,
        threadId,
        excludeTurns: true,
        config: { ...settings.config, thread_unload_delay_secs: 0 },
      })
      check(result.thread?.id === threadId, 'Codex 返回的会话不匹配')
      verifyPolicy(result, target.access, reviewer)
      await checkTools(rpc, threadId)
      check(slot.owner === owner && !rpc.closed, 'Codex 在接管期间断开了连接')
      if (slot.dirty || this.stopped) return
      owner.ready = true
      slot.status = { state: 'owned' }
    } catch (error) {
      if (slot.owner === owner) {
        if (error instanceof WriterBusy) slot.owner = undefined
        else await this.release(slot, owner)
      }
      throw error
    }
  }
  // Translate the in-memory credential of a resident MCP into a temporary
  // grant only for the thread and exact Relay-started turn that own it.
  authorize(token: string, threadId: unknown, turnId: unknown) {
    const owner = typeof threadId === 'string' ? this.slots.get(threadId)?.owner : undefined
    if (!owner || token !== owner.credential) return token
    const flight = owner.flight
    check(owner.ready && flight?.turnId && flight.turnId === turnId, '本次调用不属于正在执行的飞书轮次')
    return flight.token
  }
  run: Run = async (conversation, token, _invoke, signal, ready, _shared, interaction) => {
    const { destination: d } = conversation
    const slot = this.slots.get(d.link.session.id)
    if (slot?.transition) await slot.transition
    signal.throwIfAborted()
    const owner = slot?.owner
    if (!owner?.ready || !same(owner.destination, d) || !same(slot?.desired, d) || owner.rpc.closed) {
      const reason =
        slot?.status.state === 'waiting' ? '该会话正由其他 Codex 客户端占用。' : 'Relay 尚未接管此会话。'
      await interaction
        ?.notice(reason + '本条消息未执行。请在管理页确认已接管后重新 @ 我。')
        .catch(() => {})
      throw new NotSubmitted(reason + ' 本条消息未执行，请在接管后重新发送。')
    }
    check(!owner.flight, '此绑定仍有未结束的工作')
    const { rpc } = owner
    const done = Promise.withResolvers<void>()
    const view: TurnRpc = {
      call: rpc.call.bind(rpc),
      get closed() {
        return rpc.closed || slot?.owner !== owner
      },
      onEvent: () => {},
      onClose: () => {},
      started: (id) => {
        if (owner.flight) owner.flight.turnId = id
      },
    }
    owner.flight = { view, token, finished: done.promise }
    try {
      const interpret = interpreter((cwd) => new Rpc(this.env, 'read-only', cwd))
      return await turn(
        view,
        conversation,
        signal,
        undefined,
        ready,
        false,
        interaction,
        reviewerFor(this.env),
        interpret
      )
    } finally {
      owner.flight = undefined
      done.resolve()
    }
  }
  close() {
    this.stopped = true
    for (const slot of this.slots.values()) clearTimeout(slot.timer)
    this.client?.rpc.close()
    this.slots.clear()
  }
}
