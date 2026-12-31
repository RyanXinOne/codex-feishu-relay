import { DatabaseSync } from 'node:sqlite'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  check,
  type Access,
  type DeliveryMode,
  type Link,
  type Topic,
  type HistoryPoint,
} from '../model.ts'

export const ticket = () => randomBytes(32).toString('base64url')
const digest = (key: string) => createHash('sha256').update(key).digest('hex')
function read(row?: Record<string, unknown>): Link | undefined {
  return row && JSON.parse(String(row.body))
}

// History watermarks and delivery deduplication contain IDs and times only.
export class Store {
  db: DatabaseSync
  constructor(path: string, previous?: string) {
    this.db = new DatabaseSync(path)
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS links(
        id TEXT PRIMARY KEY, app TEXT NOT NULL, chat TEXT NOT NULL, thread TEXT NOT NULL DEFAULT '',
        session TEXT UNIQUE NOT NULL, body TEXT NOT NULL, digest TEXT UNIQUE, UNIQUE(app,chat,thread));
      CREATE TABLE IF NOT EXISTS topics(
        app TEXT, chat TEXT, thread TEXT, root TEXT, name TEXT,
        PRIMARY KEY(app,chat,thread), UNIQUE(app,chat,root));
      CREATE TABLE IF NOT EXISTS seen(app TEXT, msg TEXT, created INTEGER, PRIMARY KEY(app,msg));
      CREATE INDEX IF NOT EXISTS expires ON seen(created);
      CREATE TABLE IF NOT EXISTS history_sync(
        link TEXT PRIMARY KEY, msg TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS flags(name TEXT PRIMARY KEY);
    `)
    if (!this.db.prepare("SELECT 1 FROM flags WHERE name='initialized'").get()) {
      this.db.exec('BEGIN IMMEDIATE')
      try {
        if (previous && existsSync(previous)) this.importLinks(previous)
        this.db.exec("INSERT INTO flags VALUES('initialized'); COMMIT")
      } catch (e) {
        this.db.exec('ROLLBACK')
        this.db.close()
        throw e
      }
    }
    // Keep overlapping pre-upgrade records, but pause their subscriptions and credentials.
    const covered = this.db
      .prepare(
        `
      SELECT t.body FROM links t JOIN links g ON g.app=t.app AND g.chat=t.chat
      WHERE g.thread='' AND t.thread<>''`
      )
      .all()
    for (const row of covered) {
      const topic = read(row)!
      if (topic.enabled) this.change(topic.id, false)
    }
    this.prune()
  }
  // Import the binding data just once, without touching the previous database or its history.
  private importLinks(path: string) {
    const legacy = new DatabaseSync(path, { readOnly: true })
    try {
      const has = (name: string) =>
        legacy.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)
      if (has('links')) {
        const save = this.db.prepare(
          'INSERT INTO links(id,app,chat,thread,session,body,digest) VALUES(?,?,?,?,?,?,?)'
        )
        for (const row of legacy
          .prepare('SELECT id,app,chat,session,body,digest FROM links ORDER BY rowid')
          .all()) {
          save.run(
            row.id,
            row.app,
            row.chat,
            read(row)?.threadId ?? '',
            row.session,
            row.body,
            row.digest
          )
        }
        this.db.exec("INSERT INTO flags VALUES('seeded')")
      }
      if (has('topics')) {
        const save = this.db.prepare('INSERT INTO topics(app,chat,thread,root,name) VALUES(?,?,?,?,?)')
        for (const row of legacy
          .prepare('SELECT app,chat,thread,root,name FROM topics ORDER BY rowid')
          .all()) {
          save.run(row.app, row.chat, row.thread, row.root, row.name)
        }
      }
    } finally {
      legacy.close()
    }
  }
  links() {
    return this.db
      .prepare('SELECT body FROM links ORDER BY rowid')
      .all()
      .map((r) => read(r)!)
  }
  link(id: string) {
    return read(this.db.prepare('SELECT body FROM links WHERE id=?').get(id))
  }
  // Existing rc.4 databases and fresh installations both start on demand.
  deliveryMode(): DeliveryMode {
    return this.db.prepare("SELECT 1 FROM flags WHERE name='resident'").get() ? 'resident' : 'onDemand'
  }
  setDeliveryMode(mode: DeliveryMode) {
    this.db.exec(
      mode === 'resident'
        ? "INSERT OR IGNORE INTO flags VALUES('resident')"
        : "DELETE FROM flags WHERE name='resident'"
    )
  }
  defaultAccess(): Access {
    return this.db.prepare("SELECT 1 FROM flags WHERE name='default-full-access'").get()
      ? 'full'
      : 'workspace'
  }
  setDefaultAccess(access: Access) {
    this.db.exec(
      access === 'full'
        ? "INSERT OR IGNORE INTO flags VALUES('default-full-access')"
        : "DELETE FROM flags WHERE name='default-full-access'"
    )
  }
  setAccess(id: string, access?: Access) {
    const link = this.link(id)
    check(link, '找不到绑定')
    this.db.prepare('UPDATE links SET body=? WHERE id=?').run(JSON.stringify({ ...link, access }), id)
  }
  forSession(session: string) {
    return read(this.db.prepare('SELECT body FROM links WHERE session=?').get(session))
  }
  resolve(app: string, chat: string, thread?: string) {
    return read(
      this.db
        .prepare('SELECT body FROM links WHERE app=? AND chat=? AND thread=?')
        .get(app, chat, thread ?? '')
    )
  }
  // Pausing a binding preserves its scope. Different bots are independent.
  checkScope(app: string, chat: string, thread?: string) {
    if (thread) {
      check(!this.resolve(app, chat), '该机器人已绑定整个群聊，包含全部话题。请先解除群聊绑定。')
    } else {
      const topics = this.db
        .prepare("SELECT 1 FROM links WHERE app=? AND chat=? AND thread<>'' LIMIT 1")
        .get(app, chat)
      check(!topics, '该机器人在此群已有话题绑定。请先解除全部话题绑定，再绑定整个群聊。')
    }
  }
  topics(): Topic[] {
    return this.db
      .prepare(
        'SELECT app AS appId, chat AS chatId, thread AS threadId, root AS rootId, name FROM topics ORDER BY rowid DESC'
      )
      .all() as Topic[]
  }
  topicRoot(app: string, chat: string, thread: string) {
    return this.db
      .prepare('SELECT root FROM topics WHERE app=? AND chat=? AND thread=?')
      .get(app, chat, thread)?.root as string | undefined
  }
  // Only advertise destinations this binding can use. Never expose another
  // bot's topic directory, even if the two bots share a Feishu group.
  replyTopics(link: Link) {
    return this.db
      .prepare(
        `SELECT thread AS threadId, name FROM topics
      WHERE app=? AND chat=? AND (? IS NULL OR thread=?) ORDER BY rowid DESC`
      )
      .all(link.appId, link.chatId, link.threadId ?? null, link.threadId ?? null)
  }
  isTopicRoot(app: string, chat: string, root: string) {
    return !!this.db
      .prepare('SELECT 1 FROM topics WHERE app=? AND chat=? AND root=?')
      .get(app, chat, root)
  }
  observe(topic: Topic) {
    const { appId, chatId, threadId, rootId, name } = topic
    this.db
      .prepare('INSERT OR IGNORE INTO topics(app,chat,thread,root,name) VALUES(?,?,?,?,?)')
      .run(appId, chatId, threadId, rootId, name ?? null)
    return this.topicRoot(appId, chatId, threadId) === rootId
  }
  bind(link: Link, rootId?: string) {
    this.db.exec('SAVEPOINT create_binding')
    try {
      this.checkScope(link.appId, link.chatId, link.threadId)
      if (rootId) {
        const { appId, chatId, threadId } = link
        check(
          threadId && this.observe({ appId, chatId, threadId, rootId }),
          '话题根消息不一致，请刷新后重试'
        )
      }
      const result = this.db
        .prepare('INSERT OR IGNORE INTO links(id,app,chat,thread,session,body) VALUES(?,?,?,?,?,?)')
        .run(link.id, link.appId, link.chatId, link.threadId ?? '', link.session.id, JSON.stringify(link))
      check(result.changes, '该 Codex 会话或机器人对应的群聊、话题已绑定')
      this.db.exec('RELEASE create_binding')
    } catch (e) {
      this.db.exec('ROLLBACK TO create_binding; RELEASE create_binding')
      throw e
    }
  }
  change(id: string, enabled?: boolean) {
    const link = this.link(id)
    check(link, '找不到绑定')
    if (enabled && link.threadId) this.checkScope(link.appId, link.chatId, link.threadId)
    if (enabled === undefined) {
      this.db.prepare('DELETE FROM links WHERE id=?').run(id)
      this.db.prepare('DELETE FROM history_sync WHERE link=? OR instr(link,?)=1').run(id, id + '#')
    } else
      this.db
        .prepare('UPDATE links SET body=?,digest=CASE WHEN ? THEN digest ELSE NULL END WHERE id=?')
        .run(JSON.stringify({ ...link, enabled }), Number(enabled), id)
  }
  issue(id: string) {
    check(this.link(id)?.enabled, '请先启用绑定')
    const token = ticket()
    this.db.prepare('UPDATE links SET digest=? WHERE id=?').run(digest(token), id)
    return token
  }
  authorize(token: string) {
    return read(this.db.prepare('SELECT body FROM links WHERE digest=?').get(digest(token)))
  }
  checkpoint(id: string): HistoryPoint | undefined {
    return this.db
      .prepare('SELECT msg AS messageId,created AS createdAt FROM history_sync WHERE link=?')
      .get(id) as HistoryPoint | undefined
  }
  advance(id: string, point: HistoryPoint) {
    this.db
      .prepare(
        `INSERT INTO history_sync(link,msg,created) VALUES (?,?,?)
      ON CONFLICT(link) DO UPDATE SET msg=excluded.msg,created=excluded.created
      WHERE excluded.created >= history_sync.created`
      )
      .run(id, point.messageId, point.createdAt)
  }
  seen(app: string, msg: string) {
    return !!this.db.prepare('SELECT 1 FROM seen WHERE app=? AND msg=?').get(app, msg)
  }
  prune() {
    this.db.prepare('DELETE FROM seen WHERE created<?').run(Date.now() - 86400000)
  }
  accept(app: string, msg: string) {
    this.prune()
    return !!this.db.prepare('INSERT OR IGNORE INTO seen VALUES(?,?,?)').run(app, msg, Date.now()).changes
  }
}
