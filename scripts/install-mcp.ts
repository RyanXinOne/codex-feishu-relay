/** Explicit first-time registration. Never replace an existing relay server. */
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { desktopToml } from '../src/codex/config.ts'
import { localSettings } from '../src/local.ts'
import { check, Problem } from '../src/model.ts'
import { cli, desktopMatches } from './lib/codex.ts'

function install() {
  const settings = localSettings()
  check(
    existsSync(settings.desktopKeyFile),
    '请先运行 npm start 生成桌面端凭证，再在第二个终端执行本命令。'
  )
  const home = resolve(process.env.CODEX_HOME || join(homedir(), '.codex'))
  const path = join(home, 'config.toml')
  const stat = lstatSync(path, { throwIfNoEntry: false })
  check(!stat || stat.isFile(), 'config.toml 不是普通文件。请从「接入配置」复制并手动合并。')
  if (desktopMatches(settings)) {
    console.log('桌面端 MCP 已匹配，未修改任何设置。')
    return
  }
  check(
    !cli(['mcp', 'get', 'relay', '--json']),
    '已存在其他 relay 配置，未覆盖。请在「接入配置」复制桌面配置后手动核对。'
  )
  const original = stat ? readFileSync(path, 'utf8') : ''
  const candidate = original + (original ? '\n\n' : '') + desktopToml(settings) + '\n'
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const stage = mkdtempSync(join(home, '.relay-install-'))
  const file = join(stage, 'config.toml')
  try {
    writeFileSync(file, candidate, { flag: 'wx', mode: 0o600 })
    check(
      desktopMatches(settings, stage),
      'Codex 无法验证合并后的配置，原文件未修改。请检查 CLI 或从管理页复制配置后手动合并。'
    )
    if (stat) {
      const backup = path + '.before-relay-' + Date.now()
      writeFileSync(backup, original, { flag: 'wx', mode: 0o600 })
      check(
        lstatSync(path).ino === stat.ino && readFileSync(path, 'utf8') === original,
        '检测到并发修改，已停止安装。'
      )
      renameSync(file, path)
      console.log('原配置已备份到', backup)
    } else {
      linkSync(file, path)
    }
    console.log('已注册 Relay 桌面端 MCP。请完全退出并重新打开 Codex，然后运行 npm run doctor。')
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}
process.umask(0o077)
if (process.argv.includes('--help')) {
  console.log(
    '首次注册桌面端 Relay。仅向当前 CODEX_HOME 的 config.toml 添加五个自动批准的聊天工具，备份原文件。已有 relay 配置不覆盖。'
  )
} else {
  try {
    install()
  } catch (e) {
    console.error(
      e instanceof Problem
        ? e.message
        : '注册失败，请检查 Codex 配置路径和文件权限。可在「接入配置」手动复制桌面配置。'
    )
    process.exitCode = 1
  }
}
