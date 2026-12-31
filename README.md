# Relay · 在飞书里与 Codex 协作

[下载安装包](https://github.com/RyanXinOne/codex-feishu-relay/releases) · [版本记录](CHANGELOG.md) · [反馈问题](https://github.com/RyanXinOne/codex-feishu-relay/issues) · [Apache-2.0](LICENSE)

Relay 在每位同事的电脑上运行，把一个本机 Codex 会话绑定到一个飞书机器人所在的**普通群聊**或**指定话题**。群成员和其他机器人的真实 @ 会送到对应会话，Codex 通过 MCP 回复，也可以主动发消息。

绑定「研发群」后，群聊和群内全部话题共用一个 Codex 会话。你可以在「模型训练」话题里 @ 机器人，让它在话题里跟进进展、把最终曲线图发到群里。也可以只绑定指定话题，让「模型训练」和「仿真部署」分别使用独立会话。另一位同事只需把自己的机器人加入同一位置，在自己的电脑上完成绑定。双方无需交换应用密钥、Codex 会话 ID 或开放公网端口。

[安装](#1-准备电脑) · [创建机器人](#2-创建飞书机器人) · [权限清单](#3-配置应用权限) · [订阅事件](#4-建立长连接并发布) · [切换模式](#选择本机工作模式) · [桌面接入](#6-接入-codex-桌面端) · [联调](#8-验收) · [排障](#常见问题) · [升级](docs/upgrading.md) · [项目结构](docs/development.md)

> **绑定前先确认信任范围。** 普通群聊的信任范围包含群内全部话题。在已启用的群或话题里，任何真人或机器人直接 @ 都能向本机 Codex 发指令。未 @ 的消息只作为前文。首次安装默认用工作区模式。启用 Full Access 后，所有能在该位置 @ 的成员和机器人都能请求读写本机文件、查阅其他 Codex 会话、联网和运行命令，无需逐次审批。桌面端排队沿用目标会话权限。请先在内部测试群验证。

![Relay 管理页中的会话与群聊、话题绑定示例](docs/console.png)

## 选择本机工作模式

首次安装和从 rc.4 升级都默认使用**按需模式**。「会话绑定」页顶部的**常驻独占**开关控制本机全部绑定。切换后立即生效，重启保留选择。各绑定原有的权限和暂停状态不变。

| 开关 | 从飞书补充要求 | 在 Codex App 操作会话 |
| --- | --- | --- |
| 关闭 · 按需（rc.4 默认） | Relay 执行时优先用 Steer 插话。App 占用会话时默认通过原生 Queue 排队，通常等当前工作结束后处理。 | 日常可直接使用 App。排队消息沿用 App 会话的权限，回信需配置[桌面端 MCP](#6-接入-codex-桌面端)。 |
| 开启 · 常驻独占 | Relay 接管后可随时从飞书 @ 插入当前工作，不回退到 Queue。接管失败时会提示本条未执行，接管成功后请重新发送。 | **接管期间无法在 Codex App 中直接操作该会话**。暂停对应绑定或关闭开关，等释放后即可操作。 |

需要同时在 App 中工作时，保留按需模式。以飞书为主要入口、希望同事和机器人随时补充要求时，可开启常驻独占。先等本轮工作、提问和审批结束，并在 App 中核对排队消息。[切换步骤与占用处理](docs/deployment.md#7-接管和释放会话)

## 1. 准备电脑

从 [GitHub Releases](https://github.com/RyanXinOne/codex-feishu-relay/releases) 展开所需版本的 **Assets**，下载 `Relay-版本号.zip`。这个压缩包已经构建好管理页。使用 GitHub 自动生成的 Source code 压缩包或 `git clone` 时，请先按[源码安装](docs/development.md#源码安装)构建。

推荐先在 **macOS** 安装。准备一个能创建企业自建应用的飞书账号，以及已登录的 Codex 桌面端。长连接需要这台电脑能持续访问飞书和 Codex 服务。

1. 安装 [Node.js](https://nodejs.org/en/download/) **24.12 或更高版本**，包含 npm。使用 Node 24 时请安装该系列最新补丁版本。
2. 安装 [Codex CLI](https://github.com/openai/codex#installation) 并登录。已有 CLI 可跳过安装。桌面端和终端需使用同一用户、账号和 Codex 数据目录。
3. 解压发布包，把里面的 `Relay` 文件夹放在长期保留的位置。**在包含 `package.json` 的目录中**打开终端。macOS 下可输入 `cd` 和一个空格，把文件夹从访达拖到终端，再按回车。之后的命令均在此目录执行。

```sh
node --version
npm --version
npm install -g @openai/codex
codex --version
codex login status
```

如未登录，运行 `codex login`，完成后再次检查。安装 Relay 并自检。

```sh
npm ci --omit=dev --ignore-scripts
npm run doctor
```

发布包已包含构建好的管理页。首次自检显示「尚无飞书配置」或「尚未生成桌面端凭证」属于正常现象。若缺少 App Server 或 Queue，请更新 CLI。源码开发请改用 [开发安装步骤](docs/development.md)。

## 2. 创建飞书机器人

1. 登录[飞书开发者后台](https://open.feishu.cn/app/)，选对企业，点击「创建企业自建应用」。填写便于同事辨认的名称、描述和图标。
2. 进入应用，在「应用能力 → 添加应用能力」中添加「机器人」。若界面使用「机器人 / 智能体」名称，选择能接收应用消息事件的机器人能力。
3. 在「凭证与基础信息」找到 **App ID** 和 **App Secret**。稍后向导会用到。不要把密钥发到群里、粘到工单、写入 `relay.json` 或作为命令参数。
4. 每个独立监听的 Relay 实例使用自己的 App ID。同一应用的多条长连接会分摊事件。群内通过 Webhook 添加的自定义机器人无法完成这里的接收流程。

参阅[企业自建应用开发流程](https://open.feishu.cn/document/home/introduction-to-custom-app-development/self-built-application-development-process?lang=zh-CN)。

## 3. 配置应用权限

在「开发配置 → 权限管理」中选择「批量导入 / 导出权限 → 导入」，粘贴下面的完整 JSON，确认按**应用身份**添加。也可以打开 [docs/feishu-scopes.json](docs/feishu-scopes.json) 复制。若后台没有批量入口，按表逐项搜索权限标识。无需用户身份授权。

```json
{
  "scopes": {
    "tenant": [
      "im:message.group_at_msg.include_bot:readonly",
      "im:message:send_as_bot",
      "im:chat:readonly",
      "im:message:readonly",
      "im:message.group_msg",
      "im:resource:upload"
    ],
    "user": []
  }
}
```

| 应用权限 | Relay 用途 |
| --- | --- |
| `im:message.group_at_msg.include_bot:readonly` | 接收真人和其他机器人的群 @。仅开通普通群 @ 权限时，机器人的 @ 可能收不到。 |
| `im:message:send_as_bot` | 机器人发消息、回复群聊或话题，在群中发起话题。 |
| `im:chat:readonly` | 列出已加入的群、读取群信息，支持管理页选群。 |
| `im:message:readonly` | 读取历史和消息资源，用于话题搜索、补齐前文、`relay_history`、图片和附件。 |
| `im:message.group_msg` | 配合上一项读取群历史。应用可能收到全群用户消息，Relay 只在真实 @ 时触发工作。 |
| `im:resource:upload` | [上传图片](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/image/create.md)、[上传视频和文件](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/file/create.md)并随消息发送。已有 `im:resource` 时无需重复申请。 |

如企业暂不允许读取历史，可先开通前三项。会缺少历史补齐和基于群历史的话题搜索，仍可在未绑定的话题里主动识别。**仅在需要邀请群成员时**另申请 `im:chat.members:write_only` 并在指定群开启 `allowInvite`。桌面端默认工具集不包含邀请。

官方参考：[申请权限](https://open.feishu.cn/document/server-docs/application-scope/introduction) · [接收消息](https://open.feishu.cn/document/server-docs/im-v1/message/events/receive.md) · [发消息](https://open.feishu.cn/document/server-docs/im-v1/message/create.md) · [回复消息](https://open.feishu.cn/document/server-docs/im-v1/message/reply.md) · [列出群](https://open.feishu.cn/document/server-docs/group/chat/list.md) · [历史消息](https://open.feishu.cn/document/server-docs/im-v1/message/list.md)

## 4. 建立长连接并发布

**先启动向导，再去飞书后台保存订阅方式。** 第一次保存长连接时，飞书需要检测到应用在线。向导只用于配对，不发送消息，不调用 Codex，也不创建绑定。

在 macOS 终端运行以下命令。按提示输入 App ID 和 App Secret。密钥输入时不回显，配对成功后保存到本机钥匙串。

```sh
npm run setup
```

<details>
<summary>其他系统，或希望通过环境变量提供密钥</summary>

向导需要在当前终端读取 `RELAY_SECRET_APP`，配置文件只保存变量名。以下示例每次新开终端启动服务前都要重新设置密钥。请使用适合本机的凭证管理方式。macOS 上也可主动选择此模式。

Bash 或 zsh

```sh
printf 'App Secret > '
read -rs RELAY_SECRET_APP
printf '\n'
export RELAY_SECRET_APP
npm run setup -- --env
```

PowerShell 7

```powershell
$env:RELAY_SECRET_APP = Read-Host "App Secret" -MaskInput
npm run setup -- --env
```

Windows 请确保 Node 能直接启动 `codex.exe`，需要时用 `RELAY_CODEX_BIN` 指向可执行文件。桌面端和 Relay 应在同一系统环境中使用相同的 Codex 数据目录。Linux 和 Windows 的安装路径尚未完成真机验收。

</details>

等终端出现 **「临时长连接已建立」**，保持窗口打开，切到飞书开发者后台。

1. 「开发配置 → 事件与回调 → 事件配置」中，选择「使用长连接接收事件」并保存。无需公网回调 URL。
2. 在「添加事件」中选择**应用身份**的「接收消息」，确认标识为 **`im.message.receive_v1`**。界面可能标为「接收消息 v2.0」。保存后检查已订阅列表。标准部署只需这一个事件。
3. 进入「应用发布 → 版本管理与发布 → 创建版本」，填写版本号、说明，检查机器人能力、所选权限和事件。将应用可用范围设为参与联调的人员或部门，至少包括自己和需要添加机器人的同事。
4. 保存并申请发布。若企业需要管理员审核，等版本状态变为**已发布**，再检查权限已生效。等待较久时，可以在保存订阅后按 Ctrl+C 退出，发布后重新运行同一条 setup 命令。
5. 若应用已经发布，也要检查**当前发布版本**是否包含上述权限和事件。修改后按后台提示发布新版本。

参阅[长连接接收事件](https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/request-url-configuration-case.md)和[发布与审核](https://open.feishu.cn/document/best-practices/intro-to-custom-app-review?lang=zh-CN)。

## 5. 完成配对并启动

1. 在飞书桌面端创建一个内部测试群，先只加入自己和需要测试的机器人。打开群「··· → 设置 → 群机器人 → 添加机器人」，搜索并添加应用。[飞书入群说明](https://open.feishu.cn/document/client-docs/bot-v3/how-to-use-bot-in-feishu?lang=zh-CN)
2. 确认向导还在等待。在**普通群聊**中输入 `@`，从飞书列表中选择自己的机器人，接着输入 `/relay-id` 并发送。下文的 `@机器人` 都表示这个真实提及动作，手打同名字符串不会触发。
3. 看到终端输出「已生成 relay.json」即配对成功。向导自动退出，不在飞书中回信。它已识别应用、机器人和租户，无需手填群 ID、话题 ID 或 Open ID。若已有 `relay.json`，向导会保留原文件并退出。

```sh
npm start
```

保持服务运行。打开启动日志中的[本机管理页](http://127.0.0.1:4317/)，点击「选择管理凭证文件」，选中终端显示的 `admin` 文件。默认在 `~/.local/share/relay/admin`，macOS 文件选择窗口可按 **⇧⌘G** 输入路径。进入「接入配置」，确认本机机器人显示**已连接**。

> 三种场景下的 `/relay-id` 用途不同。安装向导运行时用于首次配对。正常运行时，可在没有群聊绑定的群内识别未绑定的话题。群聊绑定覆盖群内全部话题。在已启用的位置，机器人会把它当作普通消息交给 Codex。不要在已绑定位置用它检查在线状态。

## 6. 接入 Codex 桌面端

默认按需模式需要配置桌面端 MCP，才能让 Codex App 把排队消息的处理结果发回飞书。仅使用常驻独占时，Relay 会自动加载 MCP，可以跳过这一步。

保持服务运行，在同一目录打开**第二个终端**。若使用自定义端口或数据目录，两个终端使用相同设置。

```sh
npm run mcp:install
npm run doctor
```

安装命令会给当前 Codex 的 `config.toml` 增加一个本机 `relay` MCP，默认配置路径为 `~/.codex/config.toml`。原文件会先备份。已有同名配置不会被覆盖。五个自动批准的工具为 `relay_context`、`relay_history`、`relay_ask`、`relay_send` 和 `relay_reply`，允许读取绑定位置的消息及向该位置发言。它们不负责批准终端命令。

等手头工作结束后，**完全退出并重新打开 Codex 桌面端**，让配置生效。已有同名配置、目录移动或想先审阅时，可在「接入配置 → 桌面端 MCP → 查看配置」复制本机生成的内容，[手动合并](docs/deployment.md#桌面端-mcp)。不要使用同事电脑上的绝对路径或密钥。

## 7. 新建绑定

1. 在 Codex 桌面端选择专用项目，新建本地会话。先发送一句「只回复准备好了，不修改文件」，等它完成，确保会话已经保存。
2. 在 Relay「会话绑定 → 新建绑定」中选择该会话、本机机器人、已加入的飞书群。
3. 选择绑定范围和「独立执行权限」。确认这些权限适合该位置的所有参与者后，点击「确认绑定」。
4. 按需模式显示「已启用」即可使用。常驻独占请等「已接管」后再发消息。若显示「等待释放」，先在原客户端结束工作并离开会话，Relay 每 5 秒重试。[处理占用](docs/deployment.md#7-接管和释放会话)

| 范围 | 收发位置 | 如何选择 |
| --- | --- | --- |
| 普通群聊 | 群聊和全部话题共用会话和权限 | 选择群即可。默认在原处回复，Codex 也可以在群聊主界面或同群已识别的话题发言。 |
| 指定话题 | 只在选中的话题中收发 | 按话题标题或首条消息关键词搜索。找不到时，进入尚未绑定的目标话题，发送 `@机器人 /relay-id`，回到后台点击「飞书话题」旁的「刷新」再选择。 |

**同一机器人在同一个群里只能选一种绑定方式。** 已绑定整群时，切到「指定话题」也会显示已绑定的 Codex 会话，无法重复提交。使用话题绑定时，可以继续绑定同群的其他话题。切换方式前先解除原绑定，暂停仍保留绑定范围。其他机器人可以独立选择。飞书「话题形式群」按具体话题绑定。

群聊模式下，飞书前文和历史查询按来信位置区分，Codex 工作记忆和执行权限由整群共享。业务问题在提问位置等待回答，权限审批仍在原位置进行。[如何选择回复位置](docs/deployment.md#选择回复位置)

### 查看版本、模型和思考强度

管理页左上角的 Relay 标识旁会显示本机服务版本。连接图和列表会在每个 Codex 会话名下方显示该会话的模型和思考强度。点击绑定可查看完整模型名和原始强度值，例如「极高（xhigh）」。

打开管理页时，Relay 定期向 Codex 读取已绑定会话的配置。独立运行的桌面端可能只对外提供最近保存的值。切换配置后，发送一条消息并等页面刷新。常驻独占时先暂停对应绑定，等会话释放后在 App 完成切换，再启用绑定。Codex 暂时不可用或没有返回某个字段时，对应项显示「未知」。查看这些信息不会启动新对话或更改模型设置。

### 选择执行权限

在「接入配置 → 修改默认权限」设置这台电脑的独立执行权限。已有绑定和新建绑定都默认跟随本机。若某个群需要不同的权限，打开「绑定详情 → 独立执行权限」，选择后点「保存绑定权限」。切回「跟随本机」即可取消单独设置。

- **工作区** 允许修改工作区文件。默认使用 Approve for Me。发到飞书的人工审批可由原位置的任一真人处理。
- **Full Access** 允许直接使用当前系统账号能访问的文件和网络。适合信任所有参与者的群或话题。开启前请考虑今后新入群的成员以及其他机器人。绑定卡片会显示 Full Access 标记。

两种权限设置都会将本次 @ 作为用户请求交给 Codex。`relay_history` 只查绑定位置的飞书记录。明确要求回顾其他本机 Codex 会话时，Codex 会按实际权限使用本机工具查阅并汇总。按需模式中，排队消息沿用目标桌面会话的权限。详见[权限和问答](docs/deployment.md#权限和问答)。

![在新建绑定对话框中选择指定话题](docs/bind-topic.png)

## 8. 验收

先用无业务内容的消息验证。不要把密码、验证码或密钥发到飞书。

| 检查 | 操作 | 预期结果 |
| --- | --- | --- |
| 桌面端 MCP（按需） | 在绑定的 Codex 会话中说「只调用 relay_context，告诉我绑定位置，不发消息」 | 返回对应机器人和群或话题。 |
| 飞书发起 | 在绑定位置发送 `@机器人 请只回复“联调成功”` | 机器人在原群或原话题回复。 |
| 补齐上下文 | 先发「本轮代号是松树」，再发 `@机器人 本轮代号是什么？` | 历史权限生效时能答出「松树」。 |
| 图片 | 先发一张训练曲线截图，再发 `@机器人 这张图里哪一轮开始过拟合？` | 支持视觉的 Codex 模型能结合图片回答。也可在同一条图文里 @。 |
| 文件与视频 | 上传一份测试 CSV，再发 `@机器人 看看刚才的 CSV 有多少条数据` | Codex 可按需取回原件并统计。没有请求时，Relay 只传引用。 |
| 发送成果 | `@机器人 把这份 CSV 的统计结果整理成表格，附上生成的曲线图和汇总 CSV` | 在原群或话题收到富文本、图片和可下载的文件。 |
| 主动发言（按需） | 在对应 Codex 会话说「通过 relay_send 向绑定位置发送‘桌面回信测试’」 | 同一位置出现消息。 |
| 话题继承 | 在已绑定群的任意话题里 @ 机器人 | 群聊的 Codex 会话收到请求，机器人在该话题内回复。 |
| 跨位置汇报 | 在已绑定整群的话题里发 `@机器人 请把结论发到群聊主界面` | 群聊主界面收到结论。 |
| 绑定范围 | 在新建绑定中选择已按群聊绑定的机器人和群，切换「普通群聊」和「指定话题」 | 两处都提示已绑定的 Codex 会话，无法重复提交。 |

**同事间联调。** 两人各自按以上步骤部署。把两个应用机器人加入同一测试群，各自在自己电脑上绑定同一个群或同一话题。在飞书的 @ 列表中依次选中两个机器人，让甲通过 MCP 真实提及乙并问「准备好了吗」，请乙只回复一次、无需再 @。查看乙所在电脑的对应会话是否收到。详细方式见[协作示例](docs/deployment.md#机器人之间协作)。

## 日常使用

**发送成果**　可以请 Codex 直接把训练曲线、MP4 仿真回放、CSV 或 PDF 报告发到绑定位置。用自然语言说明希望交付哪些文件，也可以要求用 Markdown 排版，带表格、列表、链接和代码块。单张图片不超过 10 MB，单个视频或文件不超过 30 MB。发送本机文件时请把成品放在绑定会话的工作目录内。详见[发送附件与富文本](docs/deployment.md#发送附件与富文本)。

**图片、视频与文件**　当前 @、自动补齐的前文和 `relay_history` 都能携带附件。图片自动提供给支持视觉的模型，每次优先展示当前消息和最近前文中的最多 8 张，其余可补取。视频和文件只提供引用，Codex 根据需要下载。可以先发附件再 @，单独发附件不会唤起 Codex。

图片和按需下载的原件会暂存在本机，使用后约 24 小时清理，暂停或解绑时清理对应缓存。附件内容可能进入 Codex 会话和模型请求。请只在受信任的群或话题使用。详见[附件读取与缓存](docs/deployment.md#附件读取与缓存)。

- **启动与停止**　进入安装目录运行 `npm start`。停止前先让工作结束，在服务终端按 Ctrl+C。重启服务会保留绑定。电脑休眠、退出或断网期间没有离线补发保证。
- **补充需求**　工作进行中继续 @ 即可。Relay 能访问当前轮次时优先 Steer。按需模式下桌面端占用会话时默认走原生 Queue。常驻独占只在接管后处理新消息。模型和思考强度沿用已保存的会话设置。
- **提问与审批**　直接 @ 机器人用自然语言回答。审批仅接受原位置的真人，多个审批并存时请引用对应消息。桌面端自己发起的权限弹窗仍在桌面端处理。[执行权限与问答](docs/deployment.md#权限和问答)
- **暂停与解绑**　在「会话绑定」打开绑定详情。按需模式下暂停会中断 Relay 独立执行的工作。常驻独占下暂停会先停止接收新工作，等本轮完成再释放。解除绑定会中断该绑定的工作，解除后需重新绑定。暂停不能撤销已执行的操作或已交给桌面端的排队输入。

## 常见问题

| 现象 | 优先检查 |
| --- | --- |
| 飞书无法保存长连接 | 先等向导输出「临时长连接已建立」。核对应用和 App ID，停止同 App ID 的其他监听进程。 |
| 群里找不到机器人 | 检查机器人能力、已发布版本、人员可用范围和群管理员限制。先用内部群。 |
| 向导收不到 `/relay-id` | 核对应用身份事件、已发布权限、机器人已在群里。用飞书 @ 菜单选中它，另加一段 `/relay-id`，不要附带说明。 |
| 后台找不到群或话题 | 先把所选机器人添加进群，刷新群列表。检查群读取和历史权限。找不到话题时用主动识别。 |
| 管理页打不开 | 查看启动日志和 `npm run doctor`。使用 `127.0.0.1` 及实际端口。已有一个进程时先检查它，不要启动第二个监听器。 |
| 找不到 Codex 会话 | 检查同一电脑、账号、`CODEX_HOME` 和工作区。确认会话已发过消息、未归档、未被其他位置绑定。 |
| Codex 收到但飞书没回复 | 先看绑定状态和错误，再验收 `relay_context`，检查桌面端是否重载 MCP、是否仍在排队或等待审批，以及应用发信权限。 |
| 真人 @ 有效，机器人 @ 无效 | 核对接收应用的 `include_bot` 权限和真实提及。检查两边是否都绑定到同一范围。 |
| 升级或移动目录后不工作 | 检查启动路径、端口和桌面 MCP 绝对路径，按[升级说明](docs/upgrading.md)更新。 |

## 进一步阅读

[部署参考与手动配对](docs/deployment.md) · [配置示例](relay.example.json) · [运行机制和边界](docs/feasibility.md) · [桌面端验证记录](docs/desktop-integration.md) · [目录与发布检查](docs/development.md)

## 开源许可与反馈

Relay 按 [Apache License 2.0](LICENSE) 发布。管理页使用的第三方依赖许可声明随安装包提供。

欢迎提交 [Issues](https://github.com/RyanXinOne/codex-feishu-relay/issues) 和 Pull Requests。请提供操作系统、Relay 与 Codex CLI 版本、复现步骤和脱敏后的错误信息。请勿公开飞书应用密钥、管理凭证、私有群消息、真实会话 ID 或个人配置。
