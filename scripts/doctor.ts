import { existsSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { configSchema, safeError } from '../src/model.ts'
import { localSettings } from '../src/local.ts'
import { cli, desktopMatches } from './lib/codex.ts'

function report(ok: boolean, success: string, remedy: string) {
  console.log(ok ? '✓ ' + success : '✗ ' + remedy)
  if (!ok) process.exitCode = 1
}

function doctor() {
  const [major, minor] = process.versions.node.split('.').map(Number)
  report(
    major > 24 || (major === 24 && minor >= 12),
    'Node.js ' + process.versions.node,
    '需要 Node.js 24.12 或更高版本。'
  )
  const version = cli(['--version'])?.match(/\d+\.\d+\.\d+[\w.-]*/)?.[0]
  report(
    Boolean(version),
    'Codex CLI ' + version,
    '安装 Codex CLI，或把 RELAY_CODEX_BIN 设为可执行文件路径。'
  )
  if (version) {
    report(
      cli(['login', 'status']) !== undefined,
      'Codex CLI 已登录',
      '请运行 codex login，并确认桌面端使用同一账号。'
    )
    report(
      cli(['app-server', '--help']) !== undefined,
      '支持 App Server',
      '请更新 Codex CLI 以支持 App Server。'
    )
    if (process.env.RELAY_DESKTOP_QUEUE !== '0' && !process.env.RELAY_CODEX_SOCKET)
      console.log(
        cli(['queue', '--help'])?.includes('--thread')
          ? '✓ 按需模式支持原生 Queue'
          : '○ 按需模式缺少 codex queue，需更新 CLI 才能向桌面端排队。常驻独占不使用队列。'
      )
  }
  const settings = localSettings()
  if (!existsSync(settings.configPath)) {
    console.log('○ 尚无飞书配置。首次安装请按 README 运行 npm run setup。')
  } else {
    let parsed
    try {
      parsed = configSchema.parse(JSON.parse(readFileSync(settings.configPath, 'utf8')))
    } catch {
      report(false, '', '无法读取飞书配置，请对照 relay.example.json 检查 JSON、字段和 ID。')
      return
    }
    console.log('✓ 飞书配置有效，共 ' + parsed.bots.length + ' 个机器人')
    for (const [i, b] of parsed.bots.entries()) {
      const name = '机器人 ' + (i + 1)
      if (b.secretEnv) {
        report(
          !!process.env[b.secretEnv],
          name + ' 的密钥环境变量已设置',
          name + ' 缺少环境变量 ' + b.secretEnv
        )
      } else {
        const found =
          process.platform === 'darwin' &&
          spawnSync('/usr/bin/security', ['find-generic-password', '-a', b.appId, '-s', 'Relay.Feishu'], {
            stdio: 'ignore',
            timeout: 10000,
          }).status === 0
        report(
          found,
          name + ' 的钥匙串项目存在',
          name + ' 缺少钥匙串项目。macOS 可用 npm run pair 重新配对，其他系统使用 secretEnv。'
        )
      }
    }
  }
  if (!existsSync(settings.desktopKeyFile))
    console.log('○ 尚未生成桌面端凭证。首次运行 npm start 后可配置桌面端 MCP。')
  else if (version && desktopMatches(settings))
    console.log('✓ 桌面端 MCP 的启动路径、端口、凭证路径和工具列表匹配')
  else
    console.log(
      '○ 未检测到匹配的桌面端 MCP。按需模式下排队回信需要运行 npm run mcp:install。常驻独占自动加载 MCP。'
    )
  console.log('本机自检不收发飞书消息。请在「接入配置」确认已连接，再按 README 验收。')
}

try {
  doctor()
} catch (e) {
  console.error(safeError(e))
  process.exitCode = 1
}
