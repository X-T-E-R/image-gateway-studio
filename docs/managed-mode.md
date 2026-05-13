# 托管模式：Node + SQLite 网关

托管模式适合把 GPT Image Playground 部署成多人共用的小型图片生成门户。部署 Owner 在首次启动时创建唯一管理员账号，集中配置共享 provider / API Key 池；普通用户登录后通过同源 Node 后端的 `/api/gateway/v1` 生成图片，不需要手动填写上游 Base URL 或 API Key。

## 静态模式 vs 托管模式

| 项目 | 纯静态模式 | 托管模式 |
| --- | --- | --- |
| 部署方式 | 只部署 `dist/` | 运行 `npm run server`（先 `npm run build`） |
| API Key 存放位置 | 浏览器本地配置 | 服务端 SQLite |
| 登录 / 管理员 | 无 | 唯一 Owner/Admin + 普通用户 |
| 邀请码 / OIDC / 配额 | 无 | 有 |
| 请求出口 | 浏览器直连 provider | 服务器转发到 provider |
| 使用统计 | 仅本地历史 | 服务端 `usage_events` 聚合 |

如果你只是个人使用，继续部署静态模式就够了。只有运行 `npm run server` 时，根路径 `/` 才会进入托管登录门禁，`/admin` 才会显示 Owner 控制台；如果托管后端不可用，前端会自动回到原来的静态 / 浏览器本地 API 配置模式。

## 运行要求

- Node.js 环境，且已执行 `npm install`。
- 先执行 `npm run build`，因为 Node 服务会直接提供 `dist/`。
- 推荐让同一个公开域名同时服务页面和 `/api/*`。
- 当前后端**没有内建 CORS 支持**。不要把静态页面放在一个独立域名，再直接跨域请求另一个托管 API 域名；如需前置反向代理，请把两者整到同一公开 origin 下。
- 默认数据库文件写入 `data/gpt-image-playground.sqlite`，部署前确认运行用户有写权限。

## 启动命令

```bash
npm install
npm test
npm run build
npm run server
```

默认服务地址为 `http://localhost:8787`。

健康检查：

```bash
curl http://localhost:8787/api/health
```

成功时返回类似：

```json
{"ok":true,"managed":true,"bootstrapRequired":true}
```

如果在启动 `npm run server` 前没有构建，服务端会返回提示，要求先执行 `npm run build`。

## 常用环境变量

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | Node 服务监听地址。 |
| `PORT` | `8787` | Node 服务监听端口。 |
| `PUBLIC_BASE_URL` | 从请求头推断 | 公开访问地址。反向代理、HTTPS、OIDC 回调场景建议显式设置。 |
| `GPT_IMAGE_PLAYGROUND_DB` / `DATABASE_PATH` | `data/gpt-image-playground.sqlite` | SQLite 数据库路径。 |
| `APP_SECRET` | 空 | 用于加密新保存的 provider key 和 OIDC client secret。为空时仍可运行，但只做明文可逆封装，不适合生产。 |
| `COOKIE_SECURE` | 跟随 `PUBLIC_BASE_URL` 是否为 HTTPS | 设为 `true` 时 session cookie 带 `Secure`。 |
| `SESSION_COOKIE_NAME` | `gip_session` | 登录 session cookie 名称。 |
| `MAX_BODY_BYTES` | `83886080` | 网关请求体大小上限，默认 80 MiB。 |
| `GATEWAY_QUEUE_WAIT_TIMEOUT_SECONDS` | `900` | 单个 HTTP 请求在队列里等待可用容量的最长时间，超时后返回队列等待超时并释放预扣额度。 |
| `GATEWAY_QUEUE_STALE_SECONDS` | `900` | 无心跳的 queued/running 网关任务会被标记为 expired，避免断连或崩溃后的幽灵任务永久阻塞 FIFO。 |
| `VITE_ADMIN_API_URL` | 空 | 前端构建期 API 前缀。优先保持为空，让内置 Node 服务同源提供页面和 API；只有在你已通过反向代理把它们整理到同一公开 origin 下时，才需要改它。 |

生产部署建议至少设置：

```bash
PUBLIC_BASE_URL=https://your-domain.example
APP_SECRET=<long-random-secret>
GPT_IMAGE_PLAYGROUND_DB=/data/gpt-image-playground.sqlite
npm run server
```

> `APP_SECRET` 一旦用于保存 provider key / OIDC secret，就不要随意更换；否则旧密钥将无法正常解密。

## `/admin` Owner/Admin 控制台

1. 启动服务并打开页面。
2. 直接打开 `/admin`。
3. 当后端尚无 Owner/Admin 时，页面会显示 **初始化部署 Owner** 表单。
4. 填写邮箱、显示名和至少 8 位密码，提交后即自动登录。

只有没有 Owner/Admin 时，`/api/auth/bootstrap` 才允许创建唯一管理员。后端和数据库都会阻止第二个管理员创建或普通用户被提升为管理员。后续登录走邮箱 + 密码，session 保存在 HTTP-only、SameSite=Lax cookie 中。

Owner 专属的 provider/key、队列、邀请码、OIDC、用户额度和统计都只在 `/admin` 渲染。普通 Settings 不再包含“托管后台”页签；普通用户访问 `/admin` 时只会看到无权限提示和返回首页 / 退出登录操作。

## 根路径登录门禁与普通用户体验

在托管后端可用时，根路径 `/` 会先读取 `/api/auth/me`：

- 后端不可用或返回的不是托管认证状态：继续渲染原来的静态 playground，保留 Settings 里的 API 配置能力。
- 后端可用但还没有 Owner：提示部署者前往 `/admin` 初始化。
- 已有 Owner 但当前未登录：先显示邮箱密码登录、邀请码注册和可用的 OIDC 登录入口，不显示 playground。
- 登录后：渲染 playground，并显示当前账号、额度、退出登录；Owner 还会看到 `/admin` 链接。

登录后的托管模式会自动创建或更新本地 API 配置：

```text
provider: openai
baseUrl: /api/gateway/v1
apiKey: managed-gateway
```

这个占位 `apiKey` 只用于满足前端配置结构；真正的上游密钥依然由服务端 provider/key 池决定。普通托管用户不需要、也不会在 Settings 里看到上游 Base URL、API Key、provider manifest 导入或 provider/key 管理控件。

## Provider、Key、优先级与轮转

Owner 可以配置多个 OpenAI 兼容 provider，每个 provider 又可以挂多个 API Key。普通用户不会看到 provider URL、API Key、邀请、OIDC secret 或全局统计，只使用 Owner 配好的共享网关。

当前可用的转发能力仍以 OpenAI-compatible HTTP 合同为主。后端可区分 `openai-compatible`、`openai-images`、`responses-image` 和保留的 `custom-http` provider 类型；其中 `custom-http` 的提交/轮询映射尚未实现为通用翻译层，不要把它当作已支持的自定义协议适配器。

实际路由规则：

1. 只考虑 **已启用** 且支持当前请求类型的 provider。
2. provider 按 `priority` **从小到大** 排序；相同优先级再按 ID 排序。
3. 进入某个 provider 后，在它的启用 key 之间按轮询方式选择。
4. 如果上游返回 `408`、`409`、`425`、`429` 或 `5xx`，后端会尝试下一个可用 key，必要时继续切到下一个 provider。
5. 非重试型错误会直接回传给浏览器，并写入使用记录。

API Key 只在创建或更新时提交给后端。列表和详情只返回脱敏预览，不返回明文。

## 队列与并发控制

托管网关保持同步 HTTP 合同：浏览器仍然调用 `/api/gateway/v1/images/generations`、`/api/gateway/v1/images/edits` 或 `/api/gateway/v1/responses`，请求在服务端进入内部队列并等待可用 provider/key 槽位，最终仍返回上游兼容的响应体和状态码。

Owner 可以在 `/admin` 设置：

- provider 级 `maxConcurrentRequests`：留空表示按启用 key 的容量汇总；设置后会限制该 provider 的总并发。
- key 级 `maxConcurrentRequests`：默认 `1`，小于 `1` 的输入会被服务端钳制到 `1`。
- 队列 `concurrency`：`0` 表示自动按启用 provider/key 容量推导；正数表示全局运行中请求上限。
- 队列 `maxAttempts`：控制可重试路由失败最多尝试多少个 route。

后端会用 SQLite `route_locks` 记录活跃 `(provider_id, key_id)` 租约，请求结束、上游失败或超时后都会释放；租约也带过期时间，避免崩溃后永久占用容量。Provider 的 `timeout` 会通过 `AbortController` 取消上游请求，超时会作为可重试路由失败处理。

如果浏览器断开连接，当前排队请求会被标记为 `cancelled` 并退回预扣额度。若进程崩溃导致排队任务没有机会收到断连事件，后续请求或队列状态刷新会把超过 `GATEWAY_QUEUE_STALE_SECONDS` 且没有心跳的任务标记为 `expired`，避免旧任务永久挡住 FIFO。

## 托管网关配置怎么启用

普通用户和 Owner 登录托管模式后，前端会自动选择本地“托管网关”配置并指向 `/api/gateway/v1`。Owner 仍可在 `/admin` 控制台里手动刷新这份本地配置，但普通用户不需要点击额外开关，也不需要知道真实 provider 地址或密钥。

## 用户、邀请码与配额

- 管理接口都要求已登录且是唯一 Owner/Admin。
- 托管 MVP 不支持第二管理员、角色提升/降级、RBAC、组织或租户隔离。
- 普通用户可以通过 Owner 生成的邀请码注册。
- 邀请码可设置备注、最大使用次数、过期时间，以及注册后默认额度。
- Owner 只能在用户管理中调整普通用户的 `status` 和 `quota_limit`；`quota_limit` 留空表示不限额，`quota_used` 会随着托管网关请求递增。

网关会在请求转发前预扣额度：

- JSON 请求优先使用正数 `n` 作为消耗单位。
- 图片编辑、multipart 请求，或缺少 `n` 的请求按 `1` 个单位计算。
- 如果所有上游尝试都失败，会退回本次预扣额度。
- 成功或失败的转发尝试都会写入 `usage_events`，Owner 可在 `/admin` 查看 provider、key、用户维度的统计。

## OIDC 登录

OIDC 配置位于 `/admin` 的 **OIDC 配置** 区块，需要填写：

- `issuer`
- `clientId`
- 可选 `clientSecret`
- `scopes`
- 可选自定义回调地址

如果没有手动填写回调地址，后端默认使用：

```text
<PUBLIC_BASE_URL>/api/auth/oidc/callback
```

建议在 OIDC 服务商后台登记同一个回调地址。

- 开启 **允许 OIDC 自动注册** 后，新用户可直接创建账号。
- 关闭自动注册时，新 OIDC 用户必须带邀请码登录（`/api/auth/oidc/start?invite=...`）。
- 已存在同邮箱账号的用户，首次 OIDC 登录时会自动关联 OIDC subject。

## 验证清单

至少验证下面几项：

```bash
npm test
npm run build
curl http://localhost:8787/api/health
```

手动验证建议：

1. 首次打开 `/admin` 时能看到唯一 Owner/Admin 初始化表单。
2. 初始化后可以登录 / 退出登录。
3. 能新增 provider 和至少一个 API Key。
4. 登录普通用户后，根路径会自动把浏览器活跃配置指向 `/api/gateway/v1`，Settings 不显示普通上游 API 配置。
5. 第二次 bootstrap 会失败，用户管理里没有角色提升/降级入口。
6. 用邀请注册普通用户，确认额度和状态可由 Owner 修改，普通用户无法访问 provider/key/invite/OIDC/user/stats 管理接口。
7. 如启用 OIDC，确认回调能回到 `/?auth=oidc` 并带上登录 session。

## 回滚到静态模式

托管模式不会迁移或删除浏览器里的本地配置与历史记录。要回到静态模式：

1. 停止 Node 后端。
2. 在设置里切回原来的本地 API 配置，或删除“托管网关”配置。
3. 继续把 `dist/` 当作普通静态站点部署。

如果只是本地测试托管模式，删除 `data/gpt-image-playground.sqlite` 可重置后端状态。
