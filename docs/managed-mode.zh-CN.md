# 托管模式指南

托管模式把 Image Gateway Studio 部署成共享图片生成网关。一个 Node 服务同时提供前端页面、`/api/*`、SQLite 持久化和 provider 路由；部署 Owner 负责配置服务商、API Key、用户、分组、配额、邀请和 OIDC。

当你需要公开自托管、团队入口、共享网关、服务端 provider key、用户配额或管理统计时，使用托管模式。只做个人静态体验时，使用 Personal / 静态模式即可。

[English version](managed-mode.md) · [返回 README](../README.zh-CN.md)

## 架构差异

| 项目 | Personal / 静态模式 | Managed / 托管模式 |
| --- | --- | --- |
| 运行方式 | 只部署静态文件 | Node 服务 + 构建后的前端 |
| API 请求 | 浏览器直连 provider | 浏览器请求同源 `/api/gateway/v1`，服务端再请求 provider |
| API Key | 浏览器本地保存 | SQLite 保存，受 `APP_SECRET` 保护；接口只返回脱敏预览 |
| 用户 | 无登录 | 唯一 Owner/Admin + 普通用户 |
| 权限 | 本地选择配置 | 登录、邀请、OIDC、分组、配额 |
| 历史记录 | 浏览器 IndexedDB | 服务端任务、资产、用量和网关 job 记录 |
| 公开部署 | 不适合多人 | 适合 |

公开托管部署应在认证或 `/api/*` 不可用时明确报错。设置 `IMAGE_GATEWAY_STUDIO_PUBLIC_MANAGED=true`、`IMAGE_GATEWAY_STUDIO_MANAGED_PUBLIC=true`、`GPT_IMAGE_PLAYGROUND_PUBLIC_MANAGED=true`、`GPT_IMAGE_PLAYGROUND_MANAGED_PUBLIC=true`、`MANAGED_PUBLIC_MODE=true`，或构建时设置 `VITE_MANAGED_PUBLIC_MODE=true`，可以避免根页面在托管后端异常时退回个人直连模式。

## 运行要求

- Node.js `>=24.0.0`。托管后端使用 `node:sqlite`。
- 直接运行 Node 服务前，需要先执行 `npm run build`。
- 保存 provider key 或 OIDC client secret 前，需要稳定的 `APP_SECRET`。
- SQLite 放在持久化路径；Docker 中通常使用 `/data/image-gateway-studio.sqlite`。
- 前端页面和 `/api/*` 保持同源。除非你自己维护兼容的 CORS 层，否则不要把页面和 API 分到不同域名。

## Docker Compose

公开镜像：

```text
ghcr.io/x-t-e-r/image-gateway-studio:latest
```

典型 Compose：

```yaml
services:
  image-gateway-studio:
    image: ghcr.io/x-t-e-r/image-gateway-studio:latest
    restart: unless-stopped
    ports:
      - "8787:8787"
    environment:
      HOST: "0.0.0.0"
      PORT: "8787"
      PUBLIC_BASE_URL: "${PUBLIC_BASE_URL:-https://images.example.com}"
      APP_SECRET: "${APP_SECRET:?set APP_SECRET to a long random value before starting}"
      IMAGE_GATEWAY_STUDIO_DB: "/data/image-gateway-studio.sqlite"
      GPT_IMAGE_PLAYGROUND_DB: "/data/image-gateway-studio.sqlite"
      IMAGE_GATEWAY_STUDIO_PUBLIC_MANAGED: "true"
      GPT_IMAGE_PLAYGROUND_PUBLIC_MANAGED: "true"
      COOKIE_SECURE: "${COOKIE_SECURE:-true}"
      MAX_BODY_BYTES: "${MAX_BODY_BYTES:-83886080}"
    volumes:
      - image-gateway-studio-data:/data

volumes:
  image-gateway-studio-data:
```

启动生产形态部署：

```bash
export PUBLIC_BASE_URL=https://images.example.com
export APP_SECRET="$(openssl rand -hex 32)"
docker compose up -d
```

PowerShell：

```powershell
$env:PUBLIC_BASE_URL="https://images.example.com"
$env:APP_SECRET=(openssl rand -hex 32)
docker compose up -d
```

本机 HTTP 评估：

```bash
export PUBLIC_BASE_URL=http://localhost:8787
export COOKIE_SECURE=false
export APP_SECRET="$(openssl rand -hex 32)"
docker compose up -d
```

`COOKIE_SECURE=false` 只用于本机 HTTP。公开部署应使用 HTTPS 并保持 Secure cookie。

健康检查：

```bash
curl http://localhost:8787/api/health
docker compose ps
docker compose logs -f
```

新部署通常会返回：

```json
{"ok":true,"managed":true,"bootstrapRequired":true}
```

## Docker CLI

```bash
docker run -d \
  --name image-gateway-studio \
  --restart unless-stopped \
  -p 8787:8787 \
  -v image-gateway-studio-data:/data \
  -e PUBLIC_BASE_URL=https://images.example.com \
  -e APP_SECRET=replace-with-a-long-random-secret \
  -e IMAGE_GATEWAY_STUDIO_DB=/data/image-gateway-studio.sqlite \
  -e IMAGE_GATEWAY_STUDIO_PUBLIC_MANAGED=true \
  ghcr.io/x-t-e-r/image-gateway-studio:latest
```

## 直接运行 Node 服务

```bash
npm install
npm test
npm run build
PUBLIC_BASE_URL=http://localhost:8787 APP_SECRET=dev-only-secret npm run server
```

默认服务地址是 `http://localhost:8787`。如果缺少 `dist/`，先构建前端。

## 首次启动清单

1. 打开 `/admin`。
2. 没有 Owner 时，页面会显示初始化表单；创建第一个 Owner/Admin。
3. 添加至少一个 provider。
4. 给 provider 添加至少一个 API Key。保存后界面应只显示脱敏预览。
5. 按需要设置 provider/key 并发和全局队列。
6. 决定用户加入方式：邀请码、OIDC，或两者都启用。
7. 设置默认分组和默认配额。
8. 打开 `/`，用普通用户登录，并通过 `/api/gateway/v1` 进行一次小图生成。

只有没有 Owner 时，`POST /api/auth/bootstrap` 才能创建 Owner；数据库也会保护单 Owner 约束。

## 核心环境变量

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | Node 服务监听地址。 |
| `PORT` | `8787` | Node 服务监听端口。 |
| `PUBLIC_BASE_URL` | 从请求推断 | 公开访问 origin，用于重定向、OIDC 回调和 cookie 决策。生产环境建议显式设置。 |
| `IMAGE_GATEWAY_STUDIO_DB` / `GPT_IMAGE_PLAYGROUND_DB` / `DATABASE_PATH` | `data/image-gateway-studio.sqlite` | SQLite 数据库路径。优先使用 `IMAGE_GATEWAY_STUDIO_DB`；旧别名仍保留兼容。 |
| `IMAGE_GATEWAY_STUDIO_ASSETS_DIR` / `GPT_IMAGE_PLAYGROUND_ASSETS_DIR` / `ASSETS_DIR` | `data/assets` | 服务端保存内联图片资产时使用的目录。 |
| `APP_SECRET` | 空 | 加密新保存的 provider key 和 OIDC client secret。托管 Docker 和生产环境必须设置。 |
| `COOKIE_SECURE` | 根据 HTTPS/公开地址推断 | Session cookie 的 `Secure` 标记。只在本机 HTTP 测试时设为 `false`。 |
| `SESSION_COOKIE_NAME` | `gip_session` | Session cookie 名称。 |
| `MAX_BODY_BYTES` | `83886080` | 网关请求体大小上限，默认 80 MiB。 |
| `GATEWAY_QUEUE_WAIT_TIMEOUT_SECONDS` | `900` | 同步 HTTP 请求等待网关容量的最长时间。 |
| `GATEWAY_QUEUE_STALE_SECONDS` | `900` | queued/running 网关任务没有心跳后的过期时间。 |
| `TRUST_PROXY_HEADERS` | `false` | 只有当前置代理会清理并重写转发头时才设为 `true`。 |
| `AUTH_RATE_LIMIT_MAX` | 服务端默认值 | 认证接口限流。 |
| `GATEWAY_RATE_LIMIT_MAX` | 服务端默认值 | 网关入口限流。 |
| `IMAGE_GATEWAY_STUDIO_PUBLIC_MANAGED` / `IMAGE_GATEWAY_STUDIO_MANAGED_PUBLIC` / `GPT_IMAGE_PLAYGROUND_PUBLIC_MANAGED` / `GPT_IMAGE_PLAYGROUND_MANAGED_PUBLIC` | 未设置 | 运行时公共托管标记。`*_MANAGED_PUBLIC` 这种写法属于保留兼容别名。 |
| `MANAGED_PUBLIC_MODE` | 未设置 | 另一种运行时公共托管标记。 |
| `VITE_MANAGED_PUBLIC_MODE` | 未设置 | 前端构建期公共托管标记。 |
| `VITE_ADMIN_API_URL` | 空 | 可选前端 API 前缀。托管部署通常保持为空，使用同源 API。 |

不要随意更换 `APP_SECRET`。更换后，旧的 provider key 和 OIDC client secret 将无法解密。

## 反向代理与 TLS

生产部署建议：

- 在容器前放 Caddy、Nginx、Traefik 或平台负载均衡。
- 对外使用 HTTPS。
- 将 `/` 和 `/api/*` 都转发到同一个托管服务。
- 设置 `PUBLIC_BASE_URL=https://your-domain.example`。
- 保持 `COOKIE_SECURE=true`。
- 只有代理会丢弃客户端伪造的 `X-Forwarded-*` 并写入可信值时，才设置 `TRUST_PROXY_HEADERS=true`。
- OIDC 回调地址注册为 `<PUBLIC_BASE_URL>/api/auth/oidc/callback`。

## Provider 路由、配额和任务

Owner 可以配置多个 provider，每个 provider 可以挂多个 API Key。网关会：

1. 筛选启用且支持当前 API 模式的 provider；
2. 应用分组权限和 provider 优先级；
3. 按 key 并发限制选择启用的 key；
4. 容量不足时进入队列；
5. 上游请求前预扣用户额度；
6. 所有上游尝试失败时退回预扣额度；
7. 记录 usage event 和 gateway job，供管理统计查看。

普通用户不会看到上游 Base URL、provider key、OIDC secret、邀请内部信息或全局统计。

## 存储扩展性与图片资产生命周期

托管模式现阶段应继续把 SQLite 作为默认持久化层。它适合单个活跃 Node 服务、几十到一两百普通用户，以及团队规模的生成历史。更早出现压力的通常不是 provider、用户或配置表，而是队列等待、同步管理统计和文件资产目录增长。

下面是规划用估算，不是硬性上限：

| 区域 | 可接受范围 | 需要观察的信号 |
| --- | --- | --- |
| Provider、Key、用户、分组、邀请、模板 | 这类运维配置表规模通常很小，SQLite 足够 | Owner 页面或管理列表异常变慢 |
| `gateway_jobs` 与 `usage_events` | 单机几十万行通常仍可管理 | `100万+` 行后 all-time 统计和 P95 可能明显变慢；`500万+` 行应考虑保留策略、汇总表或独立分析存储 |
| `generation_tasks` | 几万条任务记录比较合理 | `10万+` 行需要索引、分页和保留策略；`100万+` 行应视为归档/分析场景 |
| 资产目录 | 主要受磁盘和备份策略限制 | 按 2 MiB/图估算，10 万张约 200 GiB，不含缩略图或重复文件 |
| 排队中的 HTTP 调用者 | 应保持较低且有上限 | 几十个同时等待容量的请求就可能比 SQLite 文件大小更早制造压力，因为每个等待者都会轮询容量 |

近期优化应保持 SQLite 兼容：

1. 将紧密队列轮询改成事件驱动或带退避的等待策略。通用 retry/backoff 行为优先选维护良好的开源包，不要长期维护手写指数退避基础设施。这个项目运行时是 Node `>=24` 且使用 ESM，后续优先评估 `p-retry`；如果具体路径更适合，也可以比较 `async-retry` 或 `exponential-backoff`。任何重试循环仍必须具备 jitter、最大延迟上限、可重试错误判断、`AbortSignal` 取消和网关观测字段。
2. 换数据库前先补有针对性的索引或缓存汇总，例如 queue/job 时间索引、usage event 常用统计窗口复合索引、admin task 筛选索引。
3. 限制运维历史增长。对旧 `usage_events`、`gateway_jobs`、已删除任务和过期 session 做保留或归档，可以让单文件数据库保持可预测。
4. 管理面板默认不要依赖 all-time 统计。长期运行部署应优先使用近期窗口、缓存聚合或按日预计算汇总。

图片资产目前有两套生命周期：

- Personal / 静态模式把任务记录、原图和缩略图保存在浏览器 IndexedDB。它按内容 hash 去重，启动时清理本地孤立图片，删除任务时会移除不再被其他任务或输入区引用的本地图片。大量导出仍会把选中的图片读入内存并打包 ZIP。
- Managed / 托管模式把任务元数据保存在 SQLite。当前托管前端同步的是提示词、参数、图片 id 和原始图片 URL，默认不会把生成图片二进制作为 managed `assets` 上传。后端 API 可以接收资产元数据，也可以把内联 `dataUrl`、`b64Json` 或 `base64` 写入 `IMAGE_GATEWAY_STUDIO_ASSETS_DIR`。

服务端文件资产在成为完整托管存储前，还需要补生命周期管理：

- 替换某个任务的 `assets` 列表时，会删除旧 SQLite 资产行，但不会删除此前已经写入的文件。
- 用户和管理员删除任务都是软删除。被删除任务会从普通列表和存储汇总中消失，但资产行和文件可能仍然存在。
- 存储汇总只统计活跃任务的资产，不会展示已删除任务资产或已经失去元数据引用的文件占用。
- 管理员目前能看到任务/存储汇总和单个任务的安全资产元数据，但还没有完整资产浏览、单资产删除/下载、孤立文件报告、保留策略、硬清理或文件系统垃圾回收。

如果启用了服务端资产文件存储，需要同时监控 SQLite 和资产目录。备份必须包含 SQLite 文件、资产目录以及对应的 `APP_SECRET`。

## OIDC

OIDC 在 `/admin` 配置：

- `issuer`
- `clientId`
- 可选 `clientSecret`
- scopes，通常是 `openid email profile`
- 可选显式 redirect URI

未填写 redirect URI 时，后端默认使用：

```text
<PUBLIC_BASE_URL>/api/auth/oidc/callback
```

如果希望新用户必须带邀请码，关闭自动注册。只有在身份提供方和域名策略可信时，才开启 OIDC 自动注册。

## 备份与恢复

SQLite 适合单活写入。不要让多个应用实例同时写同一个 SQLite 文件。

建议在应用停止或空闲时备份。如果存在服务端资产文件，也要包含 `assets/`：

```bash
docker compose stop image-gateway-studio
docker run --rm -v image-gateway-studio-data:/data -v "$PWD:/backup" alpine \
  sh -c 'cd /data && tar czf /backup/image-gateway-studio-data.tgz *.sqlite* assets 2>/dev/null || tar czf /backup/image-gateway-studio-data.tgz *.sqlite*'
docker compose up -d
```

恢复：

```bash
docker compose down
docker run --rm -v image-gateway-studio-data:/data -v "$PWD:/backup" alpine \
  sh -c 'cd /data && rm -f *.sqlite* && rm -rf assets && tar xzf /backup/image-gateway-studio-data.tgz'
docker compose up -d
```

如果 Compose 项目名给 volume 加了前缀，用下面命令查看实际名称：

```bash
docker volume ls
```

恢复时必须使用保存 provider key 时对应的 `APP_SECRET`。如果备份中包含托管资产文件，也要恢复与数据库匹配的 `assets/` 目录。

## 升级与回滚

升级前：

1. 备份 SQLite。
2. 记录当前镜像标签。
3. 确认能取回 `APP_SECRET`。

升级：

```bash
docker compose pull
docker compose up -d
curl http://localhost:8787/api/health
```

生产环境建议固定版本镜像，例如：

```text
ghcr.io/x-t-e-r/image-gateway-studio:v0.4.0
```

回滚：

1. 停止容器。
2. 把镜像标签改回上一版。
3. 保持同一个数据 volume 和 `APP_SECRET`。
4. 如果旧版无法读取迁移后的数据库，恢复升级前备份。
5. 启动服务并检查 `/api/health`、登录、provider 列表和一次小图生成。

## CI/CD

仓库使用 GitHub Actions 构建静态前端、基于 `deploy/Dockerfile` 发布 Docker 镜像，并可选触发部署 hook。常见发布流程：

1. 执行 `npm test`。
2. 执行 `npm run build`。
3. 创建版本标签，例如 `v0.4.0`。
4. Docker workflow 发布 `ghcr.io/x-t-e-r/image-gateway-studio` 镜像标签。
5. 生产环境备份后升级到固定标签。

Fork 项目后，需要修改 workflow 镜像名、包 owner、部署 hook 和公开徽章链接。

## 验证清单

运行：

```bash
npm test
npm run build
curl http://localhost:8787/api/health
```

手动检查：

1. 没有 Owner 时，`/admin` 显示初始化表单。
2. Bootstrap 创建唯一 Owner 并自动登录。
3. Provider 和 key 创建可用；保存后的 key 在响应和界面中只显示脱敏预览。
4. Owner 设置完成后，未登录访问 `/` 会看到登录入口。
5. 普通用户可以通过 `/api/gateway/v1` 生成图片。
6. 普通托管用户的设置里不显示上游 API Key 管理入口。
7. 配额修改、邀请、OIDC 登录、退出登录和 `/api/health` 符合预期。

## 常见问题

| 现象 | 常见原因 | 处理 |
| --- | --- | --- |
| HTTPS 下能登录，本机 HTTP 下不能登录 | HTTP 使用了 Secure cookie | 本机评估时设置 `PUBLIC_BASE_URL=http://localhost:8787` 和 `COOKIE_SECURE=false`。 |
| 恢复后 provider key 无法解密 | `APP_SECRET` 变了 | 使用该数据库原来的 `APP_SECRET`。 |
| OIDC 回调地址不匹配 | 公开 origin 配错 | 设置 `PUBLIC_BASE_URL`，并在 OIDC 服务商处登记 `<PUBLIC_BASE_URL>/api/auth/oidc/callback`。 |
| 公开部署根页面退回个人模式 | 缺少公共托管标记，或 `/api/health` 没返回 managed | 设置 `IMAGE_GATEWAY_STUDIO_PUBLIC_MANAGED=true`（或使用它的兼容别名）或 `VITE_MANAGED_PUBLIC_MODE=true`，并保持 `/api/*` 同源。 |
| 限流记录的是代理 IP | 没信任转发头，或代理没有清理转发头 | 正确配置代理后，再设置 `TRUST_PROXY_HEADERS=true`。 |
