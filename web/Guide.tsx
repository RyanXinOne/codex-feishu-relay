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
      <p>
        发送图片、视频和文件需开通 <code>im:resource:upload</code>。已有 <code>im:resource</code>{' '}
        的应用可直接使用。纯文字和 Markdown 富文本沿用发消息权限。
      </p>
      <h3>2　选择受信任的会话</h3>
      <p>
        应用发布后，把机器人加入内部测试群。首次安装时，在向导等待期间发送 <code>@机器人 /relay-id</code>
        ，生成 <code>relay.json</code>。
      </p>
      <p>
        运行 <code>npm start</code>，点击「新建绑定」，选择已保存的本机 Codex
        会话、机器人和群。「会话绑定」页顶部的「常驻独占」开关控制本机所有绑定，重启后保留选择。
      </p>
      <p>
        在飞书目标群中打开「··· → 设置 → 群机器人 →
        添加机器人」。添加后，在「新建绑定」中点击「刷新」，按群名或群 ID 搜索。自动读取已加入的群需要{' '}
        <code>im:chat:read</code> 或 <code>im:chat:readonly</code> 权限。
      </p>
      <p>
        同一机器人在同一群里只能选一种方式。绑定普通群聊后，全部话题共用群聊的 Codex 会话和权限。
        通常在提问处回复，也可以让 Codex
        把话题里的结论发到群里或同群其他话题。若要分别使用不同会话，选群后点击「指定话题」，按标题或首条消息的关键词搜索。指定话题绑定仅在该话题收发。
        切换方式前先解除原绑定，暂停仍保留绑定范围。
      </p>
      <RelayIdHelp expanded />
      <p>
        正式服务运行后，<code>/relay-id</code>{' '}
        仅用于识别没有绑定的话题。群聊绑定覆盖群内全部话题。在已启用的群聊或话题中，这条消息会像其他 @
        消息一样转给 Codex。已暂停的绑定会忽略这条消息。
      </p>
      <p>
        本机信任绑定位置内的直接
        @，真人和机器人都可以发指令。可在「接入配置」修改默认权限，或在绑定详情单独设置。 Full Access
        允许独立执行时读写工作区外文件、联网和运行命令，无需逐次审批。仅在所有参与者都可信的位置开启。
      </p>
      <h3>3　直接 @ 机器人</h3>
      <pre>@机器人 订单接口支持分页吗？</pre>
      <p>
        默认使用 rc.4 的按需模式，可直接在 Codex App 操作会话。Relay 工作时可随时插话。App
        占用会话时默认排队，按 App 中的权限执行。请运行 <code>npm run mcp:install</code> 并在 App 中重载
        MCP，以便排队消息回信。
      </p>
      <p>
        开启常驻独占后，等状态变为「已接管」再 @
        机器人。工作中随时补充的要求都会插入当前轮次。接管期间无法在 Codex App
        中直接操作会话。若显示「等待释放」，请先在原客户端释放会话，Relay 会自动重试，未接管时不会排队。
      </p>
      <p>
        遇到耗时问题，建议 Codex 尽快回应，并在有重要进展时主动更新。过程反馈通常不 @ 人，正式结果优先 @
        对应发送者。具体由 Codex 判断。
      </p>
      <p>
        群聊、各话题分别补齐前文。首次 @ 最多带入 20 条，之后最多 50 条，上限为 20,000 个字符。Codex
        可通过 relay_history 补读原群或原话题的历史。
      </p>
      <p>
        可以先发图片、视频或文件，再在同一群聊或话题里 @ 机器人。图片会随消息和前文提供给 Codex，
        视频和文件按需下载。单独发附件不会唤起会话。下载的原件会暂存在本机。
      </p>
      <p>
        也可以请 Codex 把工作目录里的成果发回来，例如「把评测结果整理成表格，附上曲线图、仿真视频和
        CSV」。图片上限 10 MB，MP4 视频和文件上限 30 MB。其他视频格式可作为文件发送。
      </p>
      <h3>4　回答问题与审批</h3>
      <p>
        在机器人发出问题或审批的群聊或话题里直接 @
        机器人回答。审批时，真人可以说「可以，继续吧」或「先别执行了」，也可以用「批准」或「拒绝」立即表态。
        如果还有其他审批或问题在等待，请引用对应审批消息。请勿发送密码或密钥。
      </p>
      <p>
        Codex 可通过 <code>relay_send</code> 主动向绑定位置发消息。按需模式下暂停会中断 Relay
        执行的工作。常驻独占下暂停会让当前轮次先完成，再把会话交还给 App。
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
