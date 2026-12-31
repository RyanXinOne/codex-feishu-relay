# 开发和发布

桌面端使用者请从 [README](../README.md) 开始。本页适合维护代码和准备团队分发包的人。

## 代码地图

| 目录或文件 | 职责 |
| --- | --- |
| `src/server.ts` | 服务入口，本机鉴权、管理 API、静态页面和单实例锁 |
| `src/mcp.ts` | 稳定的 stdio MCP 入口。桌面客户端通过请求元数据提供 Codex 会话 ID |
| `src/local.ts`、`src/model.ts` | 本机路径、端口及各模块共用的类型和输入校验 |
| `src/core/` | `bridge.ts` 按位置路由和投递，`questions.ts` 处理问答与审批，`store.ts` 持久化绑定和同步位置 |
| `src/feishu/` | `transport.ts` 管理长连接和开放接口，`history.ts` 和 `topics.ts` 负责补读和话题查找，`resources.ts` 与 `attachments.ts` 提取附件引用、下载和生成预览，`uploads.ts` 校验并上传待发送的文件，`provision.ts` 和 `credentials.ts` 负责应用配对与凭证 |
| `src/codex/` | `resident.ts` 管理会话订阅和按会话分发事件，`writer.ts` 核验外部进程和人工确认，`runtime.ts` 实现 App Server 连接和 Steer，`native.ts` 与 `intent.ts` 处理提问和审批。 |
| `web/` | 管理台入口、会话绑定视图、弹窗、话题选择、接入指南和设置。`shared.tsx` 提供共享组件、样式标记和 API 请求 |
| `scripts/` | 用户安装向导、自检、桌面端注册、手动配对、前端构建及发布 |
| `tests/`、`tests/smoke/` | 单元测试、临时数据和隔离的多进程联调 |
| `docs/` | 权限模板、部署配置、升级、技术说明和实测边界 |

每个机器人按 App ID 和租户接收消息。先按应用和群 ID 查找群聊绑定。若不存在，才按话题 ID 精确查找。群聊绑定和同一机器人在此群的话题绑定互斥，暂停仍保留范围。绑定 ID 确定 Codex 会话和投递通道，来信的 `messageId` 标识来源。`target` 和 `threadId` 在绑定范围内选择发送位置，默认跟随来信。已绑定位置的真实 @ 经过问答与审批处理后，补齐本位置前文，交给 Codex。MCP 根据凭证和会话定位绑定，再由飞书适配器发回。详见[运行机制](feasibility.md)和[桌面接入实测](desktop-integration.md)。

控制台通过已鉴权的 `/api/overview` 获取服务版本和绑定信息。服务按会话 ID 调用 `thread/read`，设置 `includeTurns: false`，仅读取结果中的 `model` 和 `reasoningEffort` 用于展示。查询不会执行 `thread/resume`，也不会把模型配置写入绑定。按需模式下，多个绑定复用一个只读连接，停止刷新 15 秒后断开。常驻独占下，查询复用负责接管的 App Server。工作模式由本机管理接口切换，按需模式不创建常驻进程。

## 源码安装

使用 Node.js 24.12 以上和 npm。保持 `package-lock.json` 与 `package.json` 配套。开发安装需要 esbuild 对应系统及架构的原生包，不要从其他电脑拷贝 `node_modules`。

```sh
npm ci --include=dev
npm run build
npm run check
npm test
```

没有飞书凭证也能构建和运行离线测试。希望启动实际服务时，按 README 创建自己的应用并运行 `npm run setup` 和 `npm start`。开发安装会在启动时重建管理页，发布包使用预构建资源。仅修改管理页时运行 `npm run build`，刷新浏览器即可。后端修改需要重启。

## 发布前检查

| 命令 | 前置条件与验证内容 |
| --- | --- |
| `npm run check` | TypeScript 类型检查 |
| `npm test` | 临时数据库、首次配对、配置保护、文档权限一致性、会话隔离、历史、图片、按需下载、接管、问答和审批 |
| `npm run smoke:install` | 本机 CLI、临时数据目录、模拟飞书。验证首次配对、管理页、MCP 注册、重复安装和冲突处理 |
| `npm run smoke:ui` | 本机安装 Chrome。通过临时管理页验证登录、动态群组、话题搜索、切换机器人、绑定和移动布局 |
| `npm run smoke:ui -- --docs` | 使用测试数据重新生成管理台截图，避免真实群信息出现在文档里 |
| `npm run smoke:team` | 两个本机进程和模拟飞书，测试跨机器人收发与隔离 |
| `npm run smoke:codex` | 本机 Codex CLI、隔离的 HOME 和本地模拟模型。验证实际协议，包括 Full Access 下的临时工作区外读写和本机 HTTP 请求 |
| `npm run smoke:resident` | 隔离数据目录，验证默认按需、切换模式、写入冲突、三条并发 Steer、按绑定释放和进程恢复。在 macOS 只对测试自行创建的临时进程验证人工结束流程。 |
| `npm run probe:desktop` | macOS 桌面端内置 Codex 可执行文件、独立 CLI 和本机 Unix 套接字。若安装目录不同可设置 `RELAY_DESKTOP_CODEX_BIN` |

协议测试只与本地响应流和模拟飞书通信。不会向真实群发消息，也不会取得真实桌面会话的写入权。真实双机器人联调、租户策略、外部群限制及应用审批仍需在实际企业环境验收。

## 制作发布包

在有 `zip` 和 `unzip` 的 macOS 或 Linux 环境执行。发布脚本读取 [文件清单](../scripts/release-files.json)，只复制列出的文件。添加或移动模块后请同步更新清单。大范围的历史试点权限、真实配置、密钥、本机数据库、依赖目录及旧发布包不参与分发。

```sh
npm run release
```

发布命令依次运行类型检查、单元测试、管理页构建、文件和文档链接检查、压缩包验证，输出 `release/Relay-<版本>.zip` 和同名 `.sha256`。浏览器依赖的许可声明位于包内 `dist/THIRD_PARTY_NOTICES.txt`。本地命令只生成文件。App Server 和 MCP 客户端都会从 `package.json` 读取版本。

**最后一次验证用解压后的副本。** 在空目录按 README 执行生产安装和自检，确认没有沿用开发目录的 `node_modules`、`relay.json` 或编译工具。首次验证 MCP 注册时请设置隔离的 `CODEX_HOME` 和 `RELAY_DATA_DIR`，不要修改个人配置。测试已有配置、重复安装、路径包含空格以及凭证失效的情况。确认接收方拿到的是压缩包和校验文件，避免分享整个开发目录。

在 macOS 上把两个文件放到同一目录，在该目录运行 `shasum -a 256 -c Relay-<版本>.zip.sha256`。Linux 使用 `sha256sum -c`。文件名里的 `<版本>` 换成实际版本号。

## 在 GitHub 发布版本

主仓库为 [RyanXinOne/codex-feishu-relay](https://github.com/RyanXinOne/codex-feishu-relay)，默认分支为 `main`。推送到 `main` 或发起 Pull Request 时，[GitHub Actions](https://github.com/RyanXinOne/codex-feishu-relay/actions/workflows/relay.yml) 会测试、打包、校验并解压重装。CI 使用测试数据，无需飞书应用密钥或 Codex 账号。

1. 在待发布分支运行 `npm version --no-git-tag-version <版本>`，版本号不带 `v`。再在 [CHANGELOG.md](../CHANGELOG.md) 顶部添加 `## <版本>` 和本次发布说明，更新其中的下载文件名和指南链接。
2. 运行 `npm run release` 和适用的联调检查，审阅文件清单和差异。提交并合入 `main`，确认对应提交通过 CI。
3. 在包含该提交的 `main` 分支根目录执行以下命令，推送带 `v` 的版本标签。

```sh
git switch main
git pull --ff-only
version=$(node -p "require('./package.json').version")
git tag -a "v$version" -m "Relay v$version"
git push origin "refs/tags/v$version"
```

工作流核对标签和版本号，从版本记录提取对应章节，再将安装包和校验文件上传到 [GitHub Releases](https://github.com/RyanXinOne/codex-feishu-relay/releases)。带 `-rc.1` 等后缀的版本自动标为 Pre-release。发布失败时先检查 Actions 日志。相同代码因网络等临时原因失败可重跑。若要修复已发布版本，请使用新版本号并保留旧标签。
