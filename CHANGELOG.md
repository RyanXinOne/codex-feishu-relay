# Relay 版本记录

## 1.2.0

Codex 可以把工作成果直接发到飞书。比如请它「用表格汇总仿真评测，附上曲线图、MP4 回放和 CSV」，即可在原群或原话题收到一条完整的图文汇报。

- **发送附件**　单发图片、MP4 视频或普通文件时使用飞书原生消息。支持自选视频封面，也能按当前绑定的附件引用发回原件。图片上限 10 MB，视频和文件上限 30 MB。
- **富文本汇报**　使用 Markdown 排版，支持表格、列表、链接和代码块。每次可随正文附带最多 8 个附件，通过 `mention` 指定提醒对象。
- **兼容原有流程**　沿用 `relay_send`、`relay_reply` 和 `relay_topic`，纯文本调用保持兼容。发送本机文件时，路径限定在绑定会话的工作目录内。详见[调用示例](https://github.com/RyanXinOne/codex-feishu-relay/blob/v1.2.0/docs/deployment.md#发送附件与富文本)。

### 安装与升级

下载 **`Relay-1.2.0.zip`** 和同名 `.sha256` 校验文件，解压后进入 `Relay` 目录，运行 `npm ci --omit=dev --ignore-scripts`。首次接入请按[安装指南](https://github.com/RyanXinOne/codex-feishu-relay/blob/v1.2.0/README.md)配置。

升级时保留原绑定和工作模式，等当前工作和排队消息处理完毕后重启 Relay，并重载桌面端 Relay MCP 或重启 Codex App。上传需要应用权限 `im:resource:upload` 或 `im:resource`，仅发 Markdown 无需额外授权。详见[升级指南](https://github.com/RyanXinOne/codex-feishu-relay/blob/v1.2.0/docs/upgrading.md)。

## 1.1.0

在「会话绑定」页顶部切换本机工作模式。开关对本机全部绑定生效，无需重启，重启后保留选择。切换不会改变绑定权限，已暂停的绑定保持暂停。

- **按需模式（默认）** 保留 rc.4 的行为。Relay 工作时优先使用 Steer 插话，Codex App 占用会话时默认使用原生 Queue。排队消息沿用 App 会话的权限，回信需要桌面端 MCP。
- **常驻独占（可选）** 所有启用的绑定共用一个 Relay App Server。接管后，飞书 @ 可随时插入当前工作，不回退到 Queue。接管期间无法从 Codex App 直接操作对应会话。暂停单条绑定可在本轮结束后释放它，关闭开关可交还全部会话。
- **接管状态与恢复** 管理页显示每条绑定的接管状态。遇到占用会自动重试，也可手动重试。macOS 支持查看占用进程并人工确认强制结束，操作会中断该进程上的所有会话。

### 安装与升级

下载 **`Relay-1.1.0.zip`** 和同名 `.sha256` 校验文件。解压后进入 `Relay` 目录，执行 `npm ci --omit=dev --ignore-scripts`。首次使用请按[安装指南](https://github.com/RyanXinOne/codex-feishu-relay/blob/v1.1.0/README.md)接入。

从 rc.4 升级前，先等工作和审批结束，核对桌面端队列。保留本机配置和数据目录，更新后重启 Relay。已有绑定和桌面端 MCP 配置可继续使用，无需重新发布飞书应用。详见[升级指南](https://github.com/RyanXinOne/codex-feishu-relay/blob/v1.1.0/docs/upgrading.md)。

## 1.0.0-rc.4

- 管理页左上角显示正在运行的 Relay 版本号。
- 连接图、列表和绑定详情按 Codex 会话显示模型与思考强度。管理页自动刷新，读取配置不会占用或唤醒会话。桌面端尚未保存的变更可能稍后才显示。
- 本次公开发布也包含 rc.3 的附件支持。当前消息、增量前文和 `relay_history` 均可传图，视频和文件由 Codex 按引用按需下载。

下载 **`Relay-1.0.0-rc.4.zip`** 获取已构建的管理页。解压后进入 `Relay` 目录，执行 `npm ci --omit=dev --ignore-scripts`。新用户请按[安装指南](https://github.com/RyanXinOne/codex-feishu-relay/blob/v1.0.0-rc.4/README.md)接入。从 rc.2 升级时请重启服务并重载桌面 MCP，已有绑定和推荐的五项飞书权限可继续使用。详见[升级指南](https://github.com/RyanXinOne/codex-feishu-relay/blob/v1.0.0-rc.4/docs/upgrading.md)。

## 1.0.0-rc.3

- 当前 @、增量前文和 `relay_history` 支持图片。独立运行和 Steer 直接传图，桌面端 Queue 通过 `relay_context` 取图。
- 视频和文件默认只传引用，Codex 需要时才下载原件。引用和缓存按绑定隔离。
- 升级时请重新安装依赖，重启 Relay 并重载桌面 MCP。原有的五项推荐权限和工具配置可继续使用。

## 1.0.0-rc.2

首个公开候选版本，推荐在 macOS 上用内部测试群试用。

### 安装

下载附件 **`Relay-1.0.0-rc.2.zip`**，其中包含构建好的管理页。解压后进入 `Relay` 目录，运行 `npm ci --omit=dev --ignore-scripts`，再按[安装指南](https://github.com/RyanXinOne/codex-feishu-relay/blob/v1.0.0-rc.2/README.md)创建机器人并完成配对。GitHub 自动生成的 Source code 压缩包需要自行构建管理页。

### 功能

- 每位同事独立部署，按机器人与普通群或指定话题绑定本机 Codex 会话。
- 支持真人和机器人互相 @，按需补齐飞书前文并通过 MCP 回到原位置。
- 运行中优先实时插话。桌面端持有会话时使用 Codex 原生队列。
- 新增本机默认权限和单独绑定的权限选择。工作区模式支持自动审批和飞书人工审批。

### 使用前请确认

已绑定位置内的任何真人或机器人都能通过直接 @ 发起工作。首次安装默认使用工作区模式。Full Access 允许读写工作区外文件、联网和运行命令，无需逐次审批。桌面端排队使用目标会话原有权限。

Windows、Linux 和真实跨电脑双机器人协作仍需实机验证。
