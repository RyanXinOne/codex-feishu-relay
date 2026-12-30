import { Rpc, readThread, runner, sessions, lookup } from './runtime.ts'
import type { SessionModel } from '../model.ts'

// Session discovery must not claim a writer or leave a resident client behind.
async function query<T>(read: (rpc: Rpc) => Promise<T>) {
  const rpc = new Rpc()
  try {
    await rpc.init()
    return await read(rpc)
  } finally {
    rpc.close()
  }
}
export function onDemand(port: number) {
  const models = new SessionModels()
  return {
    run: runner(port),
    list: (q?: string, cursor?: string) => query((rpc) => sessions(rpc, q, cursor)),
    find: (id: string) => query((rpc) => lookup(rpc, id)),
    workspace: (id: string) => query(async (rpc) => (await readThread(rpc, id)).cwd),
    read: (ids: string[]) => models.read(ids),
    close: () => models.close(),
  }
}
type Reader = Pick<Rpc, 'call' | 'init' | 'close' | 'closed'>
const field = (value: unknown) => (typeof value === 'string' && value.trim()) || undefined

// Reuse one read-only connection while a console is open. Reading metadata must
// never claim the thread's writer lock or require loading its conversation.
export class SessionModels {
  private connect: () => Reader
  private client?: { rpc: Reader; ready: Promise<void> }
  private idle?: NodeJS.Timeout

  constructor(connect: () => Reader = () => new Rpc()) {
    this.connect = connect
  }

  async read(ids: string[]) {
    const result = new Map<string, SessionModel>()
    if (!ids.length) return result
    let deadline: NodeJS.Timeout | undefined
    try {
      if (!this.client || this.client.rpc.closed) {
        const rpc = this.connect()
        this.client = { rpc, ready: rpc.init() }
      }
      const client = this.client
      clearTimeout(this.idle)
      this.idle = setTimeout(() => this.close(), 15000).unref()
      // Closing the RPC rejects outstanding reads. A slow or missing CLI must
      // not block the dashboard, or prevent successful rows from being shown.
      deadline = setTimeout(() => {
        if (this.client === client) this.close()
      }, 2000)
      await client.ready
      await Promise.allSettled(
        [...new Set(ids)].map(async (id) => {
          const thread = await readThread(client.rpc, id)
          result.set(id, {
            model: field(thread.model),
            reasoningEffort: field(thread.reasoningEffort),
          })
        })
      )
    } catch {
      // An unavailable App Server has no reliable defaults to display.
      this.close()
    } finally {
      clearTimeout(deadline)
    }
    return result
  }

  close() {
    clearTimeout(this.idle)
    this.client?.rpc.close()
    this.client = undefined
  }
}
