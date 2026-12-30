# Relay 版本记录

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
