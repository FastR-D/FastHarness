# FastHarness

Bun 1.4.0 客户端与 Harness Runtime。客户端可使用本地环境，也可通过 FastCAS 设备授权连接 AgentHost 云端环境；FastPPT、FastWrite、FastFigure 共用 v1 协议和 SDK。

## 运行

```sh
bun install --frozen-lockfile
bun run typecheck
bun test packages/runtime/tests
bun run build
bun start
```

客户端默认监听 `127.0.0.1:4780`，启动时输出一次性本地登录链接。数据默认位于 `~/.fastharness`；客户端 token 文件仅本机用户可读。先在客户端配置本地 profile，或填写 AgentHost `/api/harness/v1` URL、FastCAS issuer 与 public device client ID，然后完成设备授权。云端凭据仅保存在进程内存，过期后重新授权，不回退到本地环境。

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
