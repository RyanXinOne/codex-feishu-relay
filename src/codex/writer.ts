import { execFile } from 'node:child_process'
import { lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { promisify } from 'node:util'
import { ticket } from '../core/store.ts'
import { check, Problem, type Link, type WriterPreview } from '../model.ts'

const exec = promisify(execFile)
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const unknownOwner = '无法唯一确认本机 Codex App Server 的占用情况。请在原客户端释放会话。'
type Writer = { fileId: string; pid: number; executable: string; started: string; locks: string[] }
async function inspectFile(binary: string, args: string[]) {
  try {
    const { stdout } = await exec(binary, args, {
      timeout: 3500,
      maxBuffer: 4 * 1024 * 1024,
      env: { LC_ALL: 'C', PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
    })
    return stdout.trimEnd()
  } catch {
    throw new Problem(unknownOwner)
  }
}

// macOS lsof does not always expose advisory lock mode. Only a fresh
// WriterBusy rejection plus a unique, matching open writer file qualifies.
// Never trust a PID in a request, a lock file's contents, or the process name alone.
export async function inspectWriter(
  threadId: string,
  home = process.env.CODEX_HOME || join(homedir(), '.codex')
): Promise<Writer> {
  check(process.platform === 'darwin', '此系统暂不支持核验占用进程，请在原客户端释放会话。')
  check(uuid.test(threadId), unknownOwner)
  const path = join(realpathSync(join(home, 'thread-writer-locks')), threadId + '.lock')
  const info = lstatSync(path)
  const uid = process.getuid?.()
  check(info.isFile() && info.uid === uid && info.nlink === 1, unknownOwner)
  const files = await inspectFile('/usr/sbin/lsof', ['-nP', '-Fpcufain', path])
  const pids = files.match(/^p\d+$/gm)
  check(
    pids?.length === 1 &&
      files.split('\n').includes('u' + uid) &&
      files.includes('\ni' + info.ino + '\n'),
    unknownOwner
  )
  const pid = Number(pids[0].slice(1))
  check(Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid, unknownOwner)
  const [open, command, identity] = await Promise.all([
    inspectFile('/usr/sbin/lsof', ['-nP', '-p', String(pid), '-Fpuafin']),
    inspectFile('/bin/ps', ['-ww', '-p', String(pid), '-o', 'command=']),
    inspectFile('/bin/ps', ['-ww', '-p', String(pid), '-o', 'uid=,lstart=,comm=']),
  ])
  const processInfo = identity
    .trim()
    .match(/^(\d+)\s+(\w{3} \w{3}\s+\d+ \d\d:\d\d:\d\d \d{4})\s+(\/.*|codex)$/)
  check(processInfo && Number(processInfo[1]) === uid, unknownOwner)
  const [, , started, name] = processInfo
  const fields = open.split('\n')
  const mapped = fields
    .slice(fields.indexOf('ftxt'))
    .find((line) => line.startsWith('n/'))
    ?.slice(1)
  check(
    mapped && basename(mapped) === 'codex' && (name === 'codex' || realpathSync(name) === mapped),
    unknownOwner
  )
  const executable = mapped
  const prefix = [name, executable, 'codex'].find((name) => command.startsWith(name + ' '))
  check(
    prefix &&
      /^(?:(?:-c|--config|--enable|--disable)\s+\S+\s+)*app-server(?:\s+-|$)/.test(
        command.slice(prefix.length + 1)
      ),
    unknownOwner
  )
  const locks = fields
    .filter(
      (field) =>
        field.startsWith('n/') &&
        field.endsWith('.lock') &&
        basename(dirname(field.slice(1))) === 'thread-writer-locks' &&
        uuid.test(basename(field, '.lock'))
    )
    .map((field) => field.slice(1))
    .sort()
  check(locks.includes(path) && lstatSync(path).ino === info.ino, unknownOwner)
  return { fileId: info.dev + ':' + info.ino, pid, executable, started, locks }
}

// Only the authenticated console can preview and confirm a process-wide stop.
// A change in identity, scope, or binding invalidates the one-use preview.
export class WriterControl {
  private previews = new Map<
    string,
    { writer: Writer; threadId: string; ticket: string; expires: number }
  >()
  private inspect: typeof inspectWriter
  private terminate: (pid: number) => void
  constructor(
    inspect = inspectWriter,
    terminate = (pid: number) => {
      process.kill(pid, 'SIGKILL')
    }
  ) {
    this.inspect = inspect
    this.terminate = terminate
  }
  reset() {
    this.previews.clear()
  }
  async preview(link: Link, links: Link[], eligible: (pid: number) => boolean): Promise<WriterPreview> {
    const threadId = link.session.id
    const writer = await this.inspect(threadId)
    check(eligible(writer.pid), unknownOwner)
    const key = ticket(),
      expires = Date.now() + 30000
    for (const [id, entry] of this.previews) if (entry.expires <= Date.now()) this.previews.delete(id)
    this.previews.set(link.id, { writer, threadId, ticket: key, expires })
    return {
      ticket: key,
      expires,
      pid: writer.pid,
      started: writer.started,
      executable: writer.executable,
      threads: writer.locks.length,
      bindings: links
        .filter((l) => writer.locks.some((p) => basename(p, '.lock') === l.session.id))
        .map((l) => l.session.name),
    }
  }
  async confirm(link: Link, key: string, eligible: (pid: number) => boolean) {
    const prev = this.previews.get(link.id)
    const changed = '占用情况已变化或确认已过期，请重新查看占用进程。'
    check(prev && prev.ticket === key && prev.threadId === link.session.id, changed)
    this.previews.delete(link.id)
    check(prev.expires > Date.now(), changed)
    const current = await this.inspect(prev.threadId)
    check(
      prev.expires > Date.now() &&
        eligible(current.pid) &&
        JSON.stringify(current) === JSON.stringify(prev.writer),
      changed
    )
    this.terminate(current.pid)
  }
}
