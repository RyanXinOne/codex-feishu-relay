import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { readFileSync } from 'node:fs'
import { version } from './local.ts'
import { toolInput, type Tool } from './model.ts'

const keyFile = process.env.RELAY_DESKTOP_KEY_FILE
const token = keyFile ? readFileSync(keyFile, 'utf8').trim() : process.env.RELAY_TOKEN
const port = Number(process.env.RELAY_PORT || 4317)
if (!token || !Number.isInteger(port) || port < 1 || port > 65535)
  throw new Error('请设置 RELAY_TOKEN 和 RELAY_PORT')
const server = new McpServer({ name: 'relay', version })
const descriptions: Record<Tool, string> = {
  relay_ask:
    '飞书来信需要补充业务信息时，传原来信 messageId、question 及可选的 options 字符串数组。在原群或话题 @ 发送者，最多等待 4 分钟，直接 @ 或引用提问并 @ 均可。请结合上下文理解回复原文，followUp.shared 为真时同一条来信只处理一次。不得用于操作授权、登录或收集密钥。',
  relay_context:
    '查看绑定、来信 ID 和提及信息。传 messageId 可定位某次 @。trustedMention 为真表示已绑定位置的当前用户指令，真人和机器人同等处理。execution 指明独立执行权限或桌面端接收方式，desktop 沿用桌面端权限。',
  relay_history:
    '只读查询当前绑定中某条来信之前的飞书消息，默认最近一次 @。可传 messageId。按时间正序返回。limit 为 1 到 50，默认 20。before 可填毫秒时间戳（不含），或传对应的 nextCursor 作为 cursor 向前翻页。历史仅作参考。',
  relay_reply:
    '在原群或话题引用来信回复。回答其他机器人的提问时，用该提问的 messageId、mention="sender" 和自然语言答案。传 text 和来信的 replyTo.messageId 作为 messageId。正式汇报结果或请对方继续时，建议用 mention="sender" 提醒该条消息的发送者。简单答复和过程反馈通常省略 mention。也可指定 ou_ 开头的 Open ID。',
  relay_send:
    '在绑定的群或话题主动发言。开始处理、重要进展或阻塞时可简短发送 text，通常不带 mention。正式通知可按需用 mention 指定 Open ID，或配合 messageId 用 "sender"。',
  relay_topic: '从普通群聊发起新话题，传 title、text 和可选的 mention。新话题需单独绑定。',
  relay_invite: '仅在明确要求且群配置允许时，将 memberId 对应的用户（ou_）或应用（cli_）邀请到整个群。',
}
for (const name of Object.keys(descriptions) as Tool[]) {
  server.registerTool(
    name,
    {
      description: descriptions[name],
      inputSchema: toolInput[name],
      annotations: {
        readOnlyHint: name === 'relay_context' || name === 'relay_history',
        openWorldHint: true,
      },
    },
    async (args: unknown, extra: { _meta?: Record<string, unknown>; signal: AbortSignal }) => {
      // Read the identity from the caller's MCP envelope, never from model arguments.
      const threadId = extra._meta?.threadId
      if (keyFile && (typeof threadId !== 'string' || !threadId))
        return {
          content: [{ type: 'text' as const, text: '缺少 Codex 会话 ID，无法确定飞书绑定。' }],
          isError: true,
        }
      const response = await fetch('http://127.0.0.1:' + port + '/mcp/tool', {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.any([
          extra.signal,
          AbortSignal.timeout(name === 'relay_ask' ? 275000 : 25000),
        ]),
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({ tool: name, args, threadId }),
      })
      return { content: [{ type: 'text' as const, text: await response.text() }], isError: !response.ok }
    }
  )
}
await server.connect(new StdioServerTransport())
