# 飞书与 Codex 如何互通

**同群内的应用机器人可以通过真实 @ 相互通信。** 每位同事用自己的自建应用建立长连接，管理本机的 Codex 会话。Relay 只按接收机器人和已绑定的飞书位置决定把消息交给谁。

## 官方依据与实现

| 问题 | 对应能力 |
| --- | --- |
| 能接收其他机器人的 @ 吗 | [飞书接收消息事件](https://open.feishu.cn/document/server-docs/im-v1/message/events/receive.md)列出 `im:message.group_at_msg.include_bot:readonly`，覆盖用户和其他机器人的群 @。普通群 @ 权限只覆盖用户。 |
| 能读取没 @ 机器人的前文吗 | 使用[获取会话历史消息](https://open.feishu.cn/document/server-docs/im-v1/message/list.md)。应用需在群内，开通 `im:message:readonly` 等接口权限之一和 `im:message.group_msg`。Relay 在收到 @ 或 Codex 主动调用 `relay_history` 时查询。可见消息取决于飞书实际返回。 |
| 需要哪类机器人 | 使用启用机器人能力并订阅 `im.message.receive_v1` 的企业自建应用。只用于推送通知的自定义 Webhook 机器人无法承担接收端，见[飞书消息常见问题](https://open.feishu.cn/document/server-docs/im-v1/faq.md)。 |
| 是否需要公网入口 | [飞书长连接](https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/request-url-configuration-case.md)由各自电脑主动建立。多个连接监听一个应用时会分摊事件，建议一个应用只由一份服务监听。 |
| 如何确定发往哪个位置 | 依据[话题概述](https://open.feishu.cn/document/im-v1/message/thread-introduction.md)，`thread_id` 是话题标识。普通引用也可能有 `root_id`。先按应用和群 ID 查找群聊绑定，原话题地址用于默认回复。没有群聊绑定时才匹配指定话题。暂停的绑定不接受新请求。 |
| 如何发消息 | [发送消息](https://open.feishu.cn/document/server-docs/im-v1/message/create.md)用于主动发群消息。[回复消息](https://open.feishu.cn/document/server-docs/im-v1/message/reply.md)用于回复原消息。普通回复用 `reply_in_thread=false`，话题内用 `true`。通过[文本 at 标签](https://open.feishu.cn/document/server-docs/im-v1/message-content-description/create_json.md)生成真实提及。 |
| 能否邀请成员 | [邀请入群接口](https://open.feishu.cn/document/server-docs/group/chat-member/create.md)接受用户 Open ID 和机器人 App ID。邀请对整个群生效。项目在群配置中默认关闭此能力。 |
| 如何保持上下文 | [Codex App Server](https://learn.chatgpt.com/docs/app-server)通过 `thread/resume` 恢复会话。可独立执行时使用 `turn/start`。有可访问的进行中轮次时优先 `turn/steer`，核对返回的 `turnId`。按需模式下，独立桌面客户端持有写入权时默认使用 [Codex 原生队列](https://learn.chatgpt.com/docs/developer-commands)，见[实测结果](desktop-integration.md)。 |
| 如何给过程反馈 | 参照 [OpenAI 的进展更新建议](https://developers.openai.com/api/docs/guides/latest-model#progress-updates)，鼓励 Codex 尽快说明下一步，在重要发现或方向变化时更新。正式汇报优先 @ 对应发送者是本项目的飞书沟通偏好。 |
| 为什么需要本机服务 | 外部事件由常驻服务接收并交给 Codex。本轮使用的 [stdio MCP](https://developers.openai.com/codex/mcp/) 负责查询绑定和回复。通过[分工具审批配置](https://developers.openai.com/codex/config-reference/)允许当前绑定的 Relay 工具在非交互模式下调用，其他 MCP 不参与本轮。 |

## 传给 Codex 的内容

每条输入标明来源、工具、接收机器人、飞书群和可选的话题。下例省略了部分元数据。原始消息保留在 `message.content`，其内部仍是飞书提供的 JSON 字符串。

```json
{
  "source": "飞书 · MCP relay",
  "replyTo": {
    "server": "relay",
    "tool": "relay_reply",
    "bot": "后端助手",
    "appId": "cli_backend",
    "mode": "topic",
    "bindingMode": "group",
    "inherited": true,
    "group": "研发协作群",
    "chatId": "oc_team",
    "threadId": "omt_payment",
    "messageId": "om_reply",
    "rootId": "om_payment"
  },
  "instruction": "history 仅作背景。结合进行中的对话处理这条来信。通过 MCP relay 在飞书沟通。通常原位回复，可按需选择发送方式、位置和收件人。",
  "communicationPreference": "初次反馈和重要进展通常不带 mention，正式结果可按需提醒对应发送者。",
  "history": {
    "status": "ok",
    "mode": "incremental",
    "messages": [
      {
        "messageId": "om_before",
        "createdAt": 1700000000000,
        "type": "text",
        "sender": { "type": "user", "id": "ou_member" },
        "text": "这次回归用的是新版支付 SDK。"
      }
    ],
    "truncated": false
  },
  "sender": { "type": "bot", "openId": "ou_visitor" },
  "message": {
    "createdAt": 1700000005000,
    "type": "text",
    "content": "{\"text\":\"@_user_1 支付超时后还会重试吗？\"}",
    "mentions": [{ "key": "@_user_1", "openId": "ou_backend", "name": "后端助手" }]
  }
}
```

发送者信息只为理解提及和选择回复对象提供上下文。转发不要求发送者 ID、类型或预登记。富文本保留原始内容和提及信息。当前消息、自动前文和历史查询都支持图片预览。视频和文件由 Codex 按引用取回，见[附件读取与缓存](deployment.md#附件读取与缓存)。

## 同步和补读

1. 收到真实 @ 后，Relay 按同一绑定的到达顺序补读前文、向 Codex 提交输入。取得活动轮次 ID 后，新消息不再等待上一轮生成完毕。前文和当前 @ 放入同一个 Codex 输入，历史内容不会触发额外对话。
2. 普通群聊用 `chat` 容器，向外取整到秒，再按毫秒和消息 ID 筛选，排除带话题 ID 的消息及已识别的话题根。指定话题和群聊绑定覆盖的话题都用 `thread` 容器，飞书不支持在此容器按时间过滤，因此倒序翻页并在本机核对群和话题。两个入口都以本次 @ 为截止点。
3. 首次自动读取为 `recent`，后续为 `incremental`。过滤撤回、重复、本机器人发出的内容及已接收的 @，按时间正序交给 Codex。超限时 `truncated` 为真，若有更早的整条消息，可将 `history.nextCursor` 交给 `relay_history` 继续读取。工具查询为 `manual`，可查更早的 @ 和本机器人回复，传参见[部署说明](deployment.md#6-查阅更早的消息)。
4. 同一轮收到多次 @ 时，群聊与各话题分别按上一次已接受且成功读取前文的 @ 临时记录位置。每次只补齐后续新增内容，序列化上限为 20,000 个字符。本轮成功完成并已发送回复后，才将位置写入本机。迟到的 @ 仍会转发，`skipped` 表示不回退同步位置。自动查询失败时 `unavailable` 和 `notice` 提示前文缺失。手动查询不写同步位置。

## 插话与指向具体消息的回复

Relay 复用同一条 App Server 连接。若插入恰逢轮次结束，确认旧轮次已结束且本次插入未被接受后，才会启动新一轮。响应丢失、超时或轮次不符时不盲目重发，绑定详情会显示错误。不会通过中断工作来模拟插话。

每条输入有独立的 `replyTo.messageId`。继承的话题沿用群聊的绑定 ID 和投递通道，`replyTo.inherited` 为真。来信 ID 决定上下文、发送者和附件来源。只接受本轮已接收或当前绑定仍持有回复地址的排队消息 ID。多人插话时建议显式关联来信。整群绑定允许 Codex 通过 `target` 和 `threadId` 选择群聊或同群已识别的话题，默认跟随来源。指定话题绑定只能在原话题发言。跨位置回复在目标位置发独立消息，保留原来信的回执和上下文进度。[发送示例](deployment.md#选择回复位置)

常驻独占下，每个接管的会话使用独立的内存凭证。Relay MCP 从 Codex 工具调用的元数据获取会话和轮次 ID。仅在命中该会话正在执行的飞书轮次时，才能使用它的临时授权。进程断开或会话交还后不再接受旧凭证。

常驻独占时，这台电脑上的启用绑定共用一个进程。接管、重新连接和交还按会话分别执行。占用冲突不会触发排队，详见[接管和释放会话](deployment.md#7-接管和释放会话)。

按需模式下，桌面队列保留原始输入和增量前文。桌面端 MCP 由本机凭证认证，根据 Codex 提供的 `_meta.threadId` 找到绑定，不接受模型自行填写目标会话。排队时只有收到明确的 CLI 回执才能标为「待回信」。一次成功的带 ID 回复或进度发送确认该消息已处理，只有自动历史查询成功才推进持久化同步位置。

按需模式临时 MCP 凭证在本轮结束后失效。[共享模式](deployment.md#按需模式下共享本机-app-server)复用配置好的独立 MCP。Relay 在插入前检查相同的绑定、只读沙箱和 MCP 服务。只有显式通过 MCP 发送的内容才会出现在飞书，暂停时保留本地交互工作。

## 问答和审批如何回到正确的请求

独立运行时先解析本机默认权限和绑定的单独设置。工作区模式按 [Codex 自动审批文档](https://learn.chatgpt.com/docs/sandboxing/auto-review)配置 `workspace-write`、`on-request`、`approvals_reviewer = "auto_review"`。可选的 `RELAY_APPROVAL_MODE=feishu` 将审核方改为 `user`。Full Access 使用 `danger-full-access`、`never`，恢复会话时核对实际返回的权限，启动轮次时指定 `dangerFullAccess`。Steer 复用当前轮次的权限，不能在执行中更换。

[App Server 双向请求](https://learn.chatgpt.com/docs/app-server)由持有工作轮次的客户端响应。桌面端收到原生 Queue 后保留原权限，Relay 仅能处理该桌面端主动发起的 MCP 调用。直接 @ 的当前消息作为用户指令，发送者字段用于回复寻址。飞书历史查询限制在绑定位置内，用户明确要求回顾其他本机 Codex 会话时，使用当前执行环境的本机能力。

- `relay_ask` 从当前来信或有效排队回执获取发送者，默认在原位置提问并 @ 发送者，可按需选择发送位置和提醒对象。在实际提问位置接收回答。正常提问等待 4 分钟。用户可直接 @ 回复，也可引用具体问题。引用时通过飞书事件中的 `parent_id` 与发送回执中的 `message_id` 匹配。命中的回复在 Steer 或 Queue 之前处理，直接唤醒等待中的调用。
- 对独立进程的 `item/tool/requestUserInput`，Relay 锁定请求到达时的发送者，逐题展示选项，保留自然语言答案或对应的选项标签，用原请求 ID 返回答案。私密输入和外部服务登录不会发到群里。
- 命令、网络、文件更改及额外权限请求按 App Server 的线程、轮次和请求 ID 区分。飞书使用[接收消息事件](https://open.feishu.cn/document/server-docs/im-v1/message/events/receive.md)中的真实 @、同一绑定及相同的群聊或话题位置、`sender_type=user` 和有效用户 Open ID 校验批准或拒绝。模型没有授权工具。业务答复、文字中的身份声明、历史记录和机器人消息都不能批准。
- 群聊和话题的直接 @ 采用同一套规则。[飞书话题回复](https://open.feishu.cn/document/server-docs/im-v1/message/reply.md)只指向根消息时也按直接 @ 处理。单条审批可直接 @ 用自然语言回答。多条审批无法定位时只提示引用。若另有业务问答，直接 @ 的自然语言先回答业务问题，引用审批可指定目标。单独回复「批准」或「拒绝」可以立即处理唯一匹配的审批。
- 原轮次正在等待原生请求。Relay 在独立进程启动 [App Server 临时会话](https://learn.chatgpt.com/docs/app-server)，使用只读沙箱，关闭工作环境、插件、网络搜索和 MCP。仅传入本次操作与真人答复，使用 `outputSchema` 约束为同意、拒绝、追问或无关。决定必须附带与整条答复一致的原文。该校验能排除截断或格式错误，无法保证模型理解完全正确。
- 不确定或判断异常时，原请求仍等待，机器人 @ 回复人澄清。无关的直接 @ 转交普通对话。判断限时 25 秒，不延长 4 分钟的审批窗口。新答复使尚未生效的旧判断失效，已取消或过期的请求不会因迟到的结果恢复。
- 直接 @ 的业务回复保留自由文本，交给 Codex 结合会话判断。`relay_ask` 返回的 `followUp` 含来源消息 ID、发送者以及是否被同一群聊或话题的多个等待调用收到。多个问题可以用一句话回答，`shared` 为真时请把来自同一消息的内容合并理解。机器人无需重复发言。
- `item/autoApprovalReview/completed` 是已完成的审核结果。拒绝、超时、中止及可识别的权限错误会在原位置发出提示，不发布原始日志或审核推理。按需模式下暂停会取消等待，常驻独占下暂停保留本轮的问答。解绑、轮次终止或 `serverRequest/resolved` 时清除等待。问题和答案不写入 Relay 的数据库。

见[桌面与独立进程实测](desktop-integration.md)。

## 本机边界

- 普通对话只核对接收应用、事件头租户、群、话题、结构化 @ 和绑定启停状态。无 @、重复投递、未启用的绑定不会唤起 Codex。消息 ID 用于去重。
- 全群可见的消息不提供私密性。任何能在所绑定位置 @ 机器人的人都可能使其引用本地上下文。请使用适合全群交流的会话。
- 本机管理凭证和 MCP 凭证仍分别校验。服务、数据库、应用密钥及 Codex 登录由本人控制。同事无法通过群聊管理另一台电脑上的绑定。
- [真实飞书联调](desktop-integration.md#09-真实飞书联调)已验证真人 @、群和话题分别回复、主动补读与增量前文。跨电脑的两台真实机器人仍需按[部署与验收](deployment.md)在同一租户中试点。
