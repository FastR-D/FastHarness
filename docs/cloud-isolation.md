# 云端执行隔离

云端不再直接启动主机 Codex/Claude。未配置 `FASTHARNESS_RUNNER_IMAGE` 时，创建运行返回 503 `ISOLATION_UNAVAILABLE`；不存在回退或绕过开关。管理 token 仅用于配置和状态，不能创建用户会话或运行。

## 运行边界

- Runtime 控制面在容器外验证 FastCAS、ACL、项目和文件版本；每次执行创建独立容器，固定本地 image ID 或 registry digest，禁止浮动 tag。
- 容器使用独立 PID/IPC/网络、只读根文件系统、非特权 UID、全部 capabilities 移除、no-new-privileges；只绑定当前工作区、当前会话 HOME、当前输入图片与选中的技能文件。review 工作区只读；image 任务需要写本项目产物。
- 映射 HOME 不包含服务账户的配置、CAS token、Docker socket 或提供商真实 key。取消、失败和正常结束都清理容器，子进程随容器结束。每个规范化数据目录持有独占 SQLite 运行锁，拒绝第二实例；进程崩溃由 OS 释放锁，新实例在访问用户任务/文件前按 owner 标签清理本目录遗留容器，不清理其他实例容器。
- 模型代理仅通过本次运行的 Unix socket 提供服务。容器内 loopback bridge 连接该 socket；真实 key 在代理发起 HTTPS 请求时注入，CLI 环境只有占位凭据。
- 代理固定模型和提供商端点，仅允许生成请求；拒绝跨响应读取、远程 conversation、后台响应、模型覆盖和未经许可的托管工具，禁止跳转，强制 Responses `store=false`。
- 每次运行最多 64 次代理请求、同时 2 个请求，输入 24 MB、输出 64 MB；容器内存 1 GiB、2 CPU、128 PID、128 MiB 临时目录、单文件 64 MiB，执行时间沿用 profile timeout。

## 配置与验收

先构建 `docker build -t fastharness-runner:verification deploy/runner`，核对 CLI 版本，再用 `docker image inspect --format '{{.Id}}' fastharness-runner:verification` 取得不可变 ID。将该 ID 设为 `FASTHARNESS_RUNNER_IMAGE`。引擎固定为本机 Unix socket，默认 `/var/run/docker.sock`，可通过 `FASTHARNESS_DOCKER_SOCKET` 指定本机 rootless socket；不继承 Docker context 或远程 DOCKER_HOST。

Codex profile env 只允许 `OPENAI_API_KEY`、可选 `OPENAI_BASE_URL`；Claude 为 `ANTHROPIC_API_KEY`、可选 `ANTHROPIC_BASE_URL`。base URL 必须 HTTPS。禁止 cloud profile 自定义 command、args 或其他环境变量。镜像发布前检查镜像内容不含凭据；服务账号的 Docker 管理权限不能交给产品用户。

CI 构建固定 CLI 版本的镜像，使用真实容器攻击性夹具验证主机文件、其他用户文件、符号链接、主机网络、环境密钥、review 写入及取消清理；另用真实 Codex/Claude CLI 和合成模型 SSE 验证完整协议链路。CI 不调用真实收费模型、不携带生产密钥。

## 尚未满足的生产验收

这些代码与本地测试不表示公共多租户环境已经上线。仍需完成：真实 CAS 与 Codex/Claude/图片任务端到端、工作区和持久 HOME 的总磁盘配额（单文件限制不等于总量限制）、服务原生审批/恢复/技能组合、镜像扫描和更新流程、目标服务器的引擎与安全策略检查。跨主机分布式执行与调度也不在本轮实现中。

[Docker run 官方参数说明](https://docs.docker.com/reference/cli/docker/container/run/)是容器启动限制的参考；运行时缺少引擎、固定镜像或必要内核支持时失败，不退回宿主执行。
