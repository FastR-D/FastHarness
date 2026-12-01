# FastHarness

Bun 1.4.0 客户端与 Harness Runtime。客户端可使用本地环境，也可通过 FastCAS 设备授权连接 AgentHost 云端环境；FastPPT、FastWrite、FastFigure 共用 v1 协议和 SDK。

## 运行

本机桥接客户端通过 [GitHub Releases](https://github.com/FastR-D/Fastharness/releases) 发布。Linux 和 macOS 解压后运行 `./fastharness`，Windows x64 ZIP 解压后在 PowerShell 运行 `.\fastharness.exe`。安装和校验见 [发布说明](RELEASING.md#standalone-local-client)。

```sh
bun install --frozen-lockfile
bun run typecheck
bun test packages/runtime/tests
bun run build
bun start
```

客户端默认监听 `127.0.0.1:4780`，启动时输出本地登录链接。数据默认位于 `~/.fastharness`；客户端 token 文件仅本机用户可读。客户端自动使用已有的本机执行配置。首次启动会探测本机已安装的 Codex 和 Claude，并按需建立工作台审阅配置。云端选择「通过 FastCAS 登录」并完成设备授权，即可获取 AgentHost 为账号分配的配置。支持续期的 FastCAS 会在安全中心登记本机安装。客户端将刷新凭据保存在 0600 的本机文件中，重启后恢复连接，并在访问令牌到期前自动续期。FastCAS 安全中心撤销安装后，本机需重新授权。旧版 FastCAS 暂只提供临时连接。

在支持 AppIndicator 的 Linux 桌面上，使用 `/usr/bin/python3 scripts/install-linux-tray.py` 安装应用菜单入口和登录自启。运行 `/usr/bin/python3 apps/client/tray.py background` 可驻留当前桌面的托盘。托盘菜单可打开配置、退出托盘，或停止本机服务并退出。在支持的线上产品里选用「本机 FastHarness」即可自动连接。浏览器首次连接可能会要求允许站点访问本机。


### 三个产品共用本机桥接

确保已安装并登录 Codex CLI 或 Claude Code。FastPPT 的工作区模式目前使用 Codex，其本地 MCP 依赖 FastPPT 已安装的工作区包。四个仓库作为同级目录时，在 Fastharness 运行以下命令。也可以给两个 setup 命令传入工作区父目录。

```sh
bun run setup:mcp
bun start
# 在另一个终端创建本地 profile
bun run setup:local
```

`setup:mcp` 生成本机 MCP 配置，`setup:local` 创建三个产品所需的 profile 和 FastPPT 发布主题技能。两个命令保留已有配置。Codex 使用 CLI 配置中的模型，可用 `FASTHARNESS_LOCAL_CODEX_MODEL` 指定。Claude 默认 `sonnet`，可用 `FASTHARNESS_LOCAL_CLAUDE_MODEL` 指定。已有 profile 的模型在 FastHarness 客户端中修改。修改 MCP 配置后需重启本机桥接。

本机进程使用 `~/.fastharness/client-token`。同一用户启动三个产品时会自动读取该文件。自定义数据目录时为各服务设置相同的 `FASTHARNESS_DATA` 或 `FASTHARNESS_TOKEN_FILE`。自定义端口时为各服务设置完整的 `FASTHARNESS_URL`，例如 `http://127.0.0.1:14780/api/harness/v1`。`GET /healthz` 可检查进程连通，产品内的 Harness 状态用于检查 profile。

- FastWrite 的写作、补全、修订、审阅和编译助手使用结构化审阅 profile。工作区会话使用支持文件同步和 MCP 的 Codex profile。
- FastPPT 使用带基础技能与主题技能的 Codex 工作区 profile。项目文件快照上传到运行目录，模型改动经冲突检查回写产品。
- FastFigure 使用 Codex 或 Claude 审阅 profile。绘图参考和技能目录可通过 MCP 查找，图像草稿走独立的 Codex 图像任务。

### 本机最近会话

FastHarness 客户端默认将新会话保存在数据目录的 `providers/codex` 和 `providers/claude`。这些会话可以在原产品继续，默认的 Codex 和 Claude Code 最近列表使用各自平时的目录。设 `FASTHARNESS_HIDE_PROVIDER_HISTORY=false` 后重启可让后续新会话恢复使用常规目录。已绑定的会话继续使用原目录。

Codex 的文件式登录可复用原凭据文件及其锁。使用系统钥匙串且没有凭据文件时，可在专用目录运行 `CODEX_HOME="$HOME/.fastharness/providers/codex" codex login`。Claude Code 已有的用户设置仍会传给 CLI。若账户需要在专用目录单独授权，可用 `CLAUDE_CONFIG_DIR="$HOME/.fastharness/providers/claude" claude auth login`。

### MCP 插件

本机默认加载 `~/.fastharness/mcp.json`。也可用 `FASTHARNESS_MCP_CONFIG` 指定。每项声明 `id`、`apps`、`transport`、可选的 `profiles`、`projectId` 和 `tools`。运行时按应用、profile 和项目绑定插件，图像草稿任务不加载 MCP。目录读取只接受清单中的 ID。

| transport | 配置 | 用途 |
| --- | --- | --- |
| `catalog` | `manifest` 为产品 `mcp.catalog.json` 的绝对路径 | 查询本地技能和参考、读取目录条目、通过 Crossref 查公开题名和 DOI |
| `stdio` | `command` 为可信可执行文件的绝对路径，`args` 为参数数组 | 接入本机插件。独立参数 `${workspace}` 替换为本轮运行目录 |
| `http` | HTTPS `url`，可选 `bearerTokenEnv` 填服务进程中的环境变量名 | 接入独立的 Streamable HTTP MCP。项目型服务应同时填写 `projectId` |

FastPPT 的工作区 MCP 提供主题查阅、素材搜索和幻灯片文件读写。FastWrite 可将现有项目 MCP 作为额外的 HTTPS 插件，用该项目签发的只读令牌查询文件和参考文献。目录搜索工具用本机清单，Crossref 只接收公开的检索关键词或 DOI。启用的 stdio 程序以本机用户身份运行，配置文件仅应包含可信程序。

配置 FastWrite 项目 MCP 时，将示例加入本机配置的 `plugins`，并在启动 FastHarness 的服务环境提供项目令牌。

```json
{
  "id": "paper_references",
  "transport": "http",
  "apps": ["fastwrite"],
  "profiles": ["local-codex"],
  "projectId": "YOUR_PROJECT_ID",
  "tools": ["list_files", "read_file", "search_files", "search_references"],
  "url": "https://YOUR_FASTWRITE_HOST/api/projects/YOUR_PROJECT_ID/mcp",
  "bearerTokenEnv": "FASTWRITE_PROJECT_MCP_TOKEN"
}
```

真实调用验收使用临时项目和当前 CLI 登录，运行前设置 `LIVE_FASTHARNESS_TOKEN_FILE=$HOME/.fastharness/client-token`。FastPPT 和 FastFigure 在各自仓库设置测试 PostgreSQL 的 `TEST_DATABASE_URL`，运行 `go test ./internal/product -run '^TestLiveLocalFastHarness$' -v`。FastWrite 运行 `bun test apps/server/src/harness/local-live.test.ts`。

## 云端

使用 `deploy/runtime.env.example` 和 `deploy/fastharness.service` 启动 Runtime；只监听 loopback，由 AgentHost 对外转发。Runtime 必须配置 CAS issuer、允许的 OAuth client IDs、32 字符以上的管理 token。管理 token 只供 AgentHost 已认证管理员编辑 profile，不能作为云端用户身份运行任务。

profile 管理模型、提供商、技能版本、根目录、应用范围、准确 CAS sub ACL、并发数和超时。真实密钥只存在服务端 profile env 与容器外模型代理中；普通 discovery 返回公开能力，管理读取也不返回 env。修改使用 expectedVersion，运行记录固化 profile 版本。Claude 当前仅支持 review，无命令执行、技能和写入能力；Codex workspace 支持受限写入和逐次审批。

## 协议与产品

入口 `/api/harness/v1`：`info`、`profiles`、`sessions`、`sessions/:id/runs`、`runs/:id/events?after=<sequence>`、取消、审批和产物下载。事件持久化，可在断线后按序重放；进程重启将未完成任务标记 interrupted。requestId 在会话内幂等。用户、应用和项目共同隔离资源，云端不接受客户端任意文件系统路径。

`@fastrd/harness-client` 同时提供浏览器 SDK 与 `/node` 产品集成。当前各产品携带同一 `third_party/fastrd-harness-client-1.0.1.tgz`，不依赖相邻源码目录或尚未发布的 npm 版本。只有文本/图片输入、明确能力和版本化工作区文件协议跨边界；产品自己的 PPT/图件/论文业务模型不进入基础协议。

参考 t3code 的会话、命令与事件分离方式：https://github.com/pingdotgg/t3code/blob/main/docs/internals/01_architecture.md 。不兼容旧的私有产品协议。

原始 JSONL transport 位于 `packages/transport`，仍可独立测试和发布；其发布说明见 `RELEASING.md`。

云端 profile 的 `subjects` 使用 `issuer|sub`，例如 `https://cas.fastrd.io|<用户 sub>`；本站 `ADMIN_SUBJECT` 仍仅填写原始 sub。这样切换 issuer 不会复用另一身份源的历史工作区。

管理员完整配置通过 `/api/harness/v1/configuration/profiles` 读取与更新，读取不返回 env，仅返回 hasSecrets；更新必须携带 expectedVersion。公共 profiles discovery 不返回配置目录、用户 ACL 或密钥。

云端任务现在强制使用固定镜像的隔离容器和容器外模型代理；未配置时返回 `ISOLATION_UNAVAILABLE`，不回退主机执行。见 [云端隔离配置、验证与剩余上线条件](docs/cloud-isolation.md)。当前仍未通过公共多租户上线验收，已验证独占运行锁与崩溃后的遗留容器回收；剩余包括持久目录总配额、真实提供商链路和目标主机验收。

云端发布使用 `v*-deploy.*` 标签：CI 验证 Runtime 和真实容器边界，构建自包含 Bun 入口，并随发布包携带同次验证的固定镜像。FastDeploy 按镜像 ID 激活、执行 `/healthz` 检查并在失败时回滚。该标签不发布 npm transport。服务端固定 Bun 1.4.5；`FASTHARNESS_MAX_CONCURRENT_RUNS` 限制所有 profiles 的总并发。`FASTHARNESS_PROFILES` 仅初始化不存在的配置，重启不会覆盖管理员的后续修改。
