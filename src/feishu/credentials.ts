import { spawnSync } from 'node:child_process'
import { check, type Bot } from '../model.ts'

const service = 'Relay.Feishu'
function keychain(args: string[], input?: string) {
  check(process.platform === 'darwin', '当前系统不支持 macOS 钥匙串，请通过 secretEnv 指定环境变量')
  return spawnSync('/usr/bin/security', args, {
    input,
    encoding: 'utf8',
    timeout: 15000,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
}
export function readKeychain(appId: string) {
  const result = keychain(['find-generic-password', '-a', appId, '-s', service, '-w'])
  check(
    result.status === 0 && result.stdout.trim(),
    '无法读取此应用的钥匙串凭证，请运行 npm run pair 或使用 secretEnv'
  )
  return result.stdout.trim()
}
export function addKeychain(appId: string, secret: string) {
  check(/^cli_[\w-]+$/.test(appId) && /^[a-zA-Z0-9_+./=-]{12,128}$/.test(secret), '应用凭证格式不正确')
  // The secret is never in argv, shell history or the output. Do not replace
  // an existing item or change the system keychain access list.
  const existing = keychain(['find-generic-password', '-a', appId, '-s', service])
  if (existing.status === 0) {
    check(readKeychain(appId) === secret, '同一应用的钥匙串凭证已存在且不同，未覆盖')
    return
  }
  check(existing.status === 44, '无法检查钥匙串项目')
  const result = keychain(
    ['-i'],
    'add-generic-password -a ' + appId + ' -s ' + service + ' -w "' + secret + '"\n'
  )
  check(result.status === 0 && readKeychain(appId) === secret, '未能保存应用密钥')
}
export function botSecret(bot: Pick<Bot, 'appId' | 'secretEnv'>) {
  if (!bot.secretEnv) return readKeychain(bot.appId)
  const secret = process.env[bot.secretEnv]
  check(secret, '缺少环境变量 ' + bot.secretEnv)
  return secret
}
