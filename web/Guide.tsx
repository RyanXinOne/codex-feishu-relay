import { ArrowUpRight, BookOpen } from 'lucide-react'
import { RelayIdHelp } from './TopicPicker.tsx'

export function Guide() {
  return (
    <div className="guide">
      <h3>1　接入自己的机器人</h3>
      <p>
        每人使用自己的飞书企业自建应用。开启机器人能力，导入 <code>docs/feishu-scopes.json</code>。运行{' '}
        <code>npm run setup</code> 建立长连接，订阅 <code>im.message.receive_v1</code>
        ，发布应用。收发消息需要以下权限。
      </p>
      <pre>im:message.group_at_msg.include_bot:readonly{'\n'}im:message:send_as_bot</pre>
      <p>自动补齐前文和 relay_history 需要飞书群历史读取权限。权限不足时仍会转发本次 @。</p>
      <pre>im:message:readonly{'\n'}im:message.group_msg</pre>
      <h3>2　选择受信任的会话</h3>
      <p>
        应用发布后，把机器人加入内部测试群。首次安装时，在向导等待期间发送 <code>@机器人 /relay-id</code>
        ，生成 <code>relay.json</code>。
      </p>
      <p>
        运行 <code>npm start</code>，在第二个终端执行 <code>npm run mcp:install</code>，重启桌面端。
        已有配置可以在「接入配置」中核对。点击「新建绑定」，选择专用 Codex 会话、机器人和群。
      </p>
      <p>
        在飞书目标群中打开「··· → 设置 → 群机器人 →
        添加机器人」。添加后，在「新建绑定」中点击「刷新」，按群名或群 ID 搜索。自动读取已加入的群需要{' '}
        <code>im:chat:read</code> 或 <code>im:chat:readonly</code> 权限。
      </p>
      <p>
        普通群聊直接选群即可。要绑定群内的话题，选群后点击「指定话题」，按标题或首条消息的关键词搜索。
      </p>
      <RelayIdHelp expanded />
      <p>
        正式服务运行后，<code>/relay-id</code>{' '}
        仅用于识别未绑定的话题。在已启用的群聊或话题中，这条消息会像其他 @ 消息一样转给
        Codex。已暂停的绑定会忽略这条消息。
      </p>
      <p>
        本机信任绑定位置内的直接
        @，真人和机器人都可以发指令。可在「接入配置」修改默认权限，或在绑定详情单独设置。 Full Access
        允许独立执行时读写工作区外文件、联网和运行命令，无需逐次审批。仅在所有参与者都可信的位置开启。
      </p>
      <h3>3　直接 @ 机器人</h3>
      <pre>@机器人 订单接口支持分页吗？</pre>
      <p>
        从飞书 @ 列表选择机器人。Relay 优先向它能访问的当前轮次插话。独立的桌面端占用会话时，消息进入
        Codex 原生队列，当前工作结束后再处理。请在「接入配置」查看桌面端 MCP 配置，用于把回复发回飞书。
      </p>
      <p>
        遇到耗时问题，建议 Codex 尽快回应，并在有重要进展时主动更新。过程反馈通常不 @ 人，正式结果优先 @
        对应发送者。具体由 Codex 判断。
      </p>
      <p>
        首次 @ 最多补齐 20 条前文，之后最多补齐 50 条新增消息，前文上限为 20,000 个字符。Codex 可通过
        relay_history 向前翻页，只能查当前绑定。
      </p>
      <p>
        可以先发图片、视频或文件，再在同一群聊或话题里 @ 机器人。图片会随消息和前文提供给 Codex，
        视频和文件按需下载。单独发附件不会唤起会话。下载的原件会暂存在本机。
      </p>
      <h3>4　回答问题与审批</h3>
      <p>
        在原群或话题直接 @
        机器人回答。审批时，真人可以说「可以，继续吧」或「先别执行了」，也可以用「批准」或「拒绝」立即表态。
        如果还有其他审批或问题在等待，请引用对应审批消息。请勿发送密码或密钥。
      </p>
      <p>
        桌面端接入 MCP 后，可在对应的 Codex 会话中要求它用 <code>relay_send</code> 主动发言。
        暂停绑定会停止后续收发，已排队的消息无法撤回。
      </p>
      <a
        href="https://open.feishu.cn/document/server-docs/im-v1/message/events/receive"
        target="_blank"
        rel="noreferrer"
      >
        <BookOpen size={15} /> 飞书接收消息文档 <ArrowUpRight size={14} />
      </a>
    </div>
  )
}
