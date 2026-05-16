<div align="center">

# Image Gateway Studio

[![GitHub stars](https://img.shields.io/github/stars/X-T-E-R/image-gateway-studio?style=flat-square&color=eab308)](https://github.com/X-T-E-R/image-gateway-studio/stargazers)
[![GitHub forks](https://img.shields.io/github/forks/X-T-E-R/image-gateway-studio?style=flat-square&color=3b82f6)](https://github.com/X-T-E-R/image-gateway-studio/network/members)
[![License](https://img.shields.io/badge/license-MIT-10b981?style=flat-square)](LICENSE)
[![React](https://img.shields.io/badge/React-19-20232A?style=flat-square&logo=react&logoColor=61DAFB)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)

**面向 OpenAI 兼容图片接口的托管网关与创作工作台。**

Image Gateway Studio 提供图片生成、图片编辑、提示词迭代、服务商路由、用户配额和共享访问管理。你可以把它当作个人静态工具使用，也可以部署成多人共用的托管网关，由 Owner 统一管理服务商密钥、用户、配额和使用记录。

[English README](README.md) · [托管模式文档](docs/managed-mode.zh-CN.md) · [公开仓库](https://github.com/X-T-E-R/image-gateway-studio)

</div>

---

## 两种使用模式

| 模式 | 适合场景 | 数据与密钥位置 |
| --- | --- | --- |
| **Personal / 静态模式** | 单人使用、静态站点、本地实验、自带 provider API Key | 浏览器 IndexedDB/localStorage。请求从浏览器直连 provider，或走本地开发代理。 |
| **Managed / 托管模式** | 公开自托管、团队入口、共享网关、成本控制、provider key 池 | Node 服务提供页面和 `/api/*`，SQLite 保存任务和用量，`APP_SECRET` 保护服务端密钥，并提供登录、邀请、OIDC、分组和配额。 |

“API Key 和历史只保存在浏览器本地”只适用于 **Personal / 静态模式**。公开或多人使用请部署 **Managed / 托管模式**，并让页面和 `/api/*` 保持同源。

## 界面预览

<details>
<summary><strong>展开截图</strong></summary>

<p align="center">
  <strong>桌面端工作台</strong><br>
  <img src="docs/images/example_pc_1.png" alt="桌面端工作台" />
</p>

<p align="center">
  <strong>任务详情与实际参数</strong><br>
  <img src="docs/images/example_pc_2.png" alt="任务详情与实际参数" />
</p>

<p align="center">
  <strong>批量选择</strong><br>
  <img src="docs/images/example_pc_3.png" alt="批量选择" />
</p>

<p align="center">
  <strong>移动端工作台</strong><br>
  <img src="docs/images/example_mb_1.jpg" alt="移动端工作台" width="420" />
</p>

</details>

## 主要能力

- **Images API / Responses API**：支持 OpenAI 兼容的 `/v1/images` 与 `/v1/responses`。
- **图片编辑流程**：上传参考图、粘贴或拖拽文件、绘制遮罩，并从历史结果继续迭代。
- **托管网关**：服务端保存 provider/key，提供密钥脱敏、用户配额、邀请、OIDC、分组、队列、用量记录和管理统计。
- **个人工作台**：浏览器本地保存配置、任务历史、画廊、收藏和 ZIP 导出。
- **服务商扩展**：支持 OpenAI 兼容接口、fal.ai 队列、自定义 HTTP provider manifest、模型覆盖、本地模拟 API 和可导入配置链接。
- **部署防护**：提供 Docker 镜像、SQLite 持久化、健康检查、Secure cookie 默认值、托管 Docker 的 `APP_SECRET` 强制检查，以及备份/回滚说明。

## 快速开始：Managed Docker Compose

公开自托管推荐使用托管模式。

1. 准备部署变量：

```bash
export PUBLIC_BASE_URL=https://images.example.com
export APP_SECRET="$(openssl rand -hex 32)"
```

PowerShell：

```powershell
$env:PUBLIC_BASE_URL="https://images.example.com"
$env:APP_SECRET=(openssl rand -hex 32)
```

2. 启动服务：

```bash
docker compose up -d
```

3. 检查状态：

```bash
curl http://localhost:8787/api/health
docker compose logs -f
```

4. 打开 `https://images.example.com/admin`，创建第一个 Owner 账号，添加 provider 和 API Key，再配置邀请码或 OIDC。

本机只用 HTTP 评估时，需要关闭 Secure cookie，否则浏览器不会在 `http://localhost:8787` 下发送登录 cookie：

```bash
export PUBLIC_BASE_URL=http://localhost:8787
export COOKIE_SECURE=false
export APP_SECRET="$(openssl rand -hex 32)"
docker compose up -d
```

生产部署应使用 HTTPS，并保持 `COOKIE_SECURE=true`。

### Docker CLI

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

容器运行的是托管 Node 服务：它会提供构建后的前端、`/api/*`、`/api/health`，并把 SQLite 数据放在 `/data`。托管 Docker 没有 `APP_SECRET` 时会拒绝启动，避免把 provider key 或 OIDC client secret 保存到没有稳定加密密钥的部署里。

## 本地开发

要求：

- Node.js `>=24.0.0`。托管后端使用 `node:sqlite`。
- npm；只有测试 Docker 路径时才需要 Docker。

```bash
npm install
npm run dev
```

常用命令：

```bash
npm test
npm run build
npm run mock:api
PUBLIC_BASE_URL=http://localhost:8787 APP_SECRET=dev-only-secret npm run server
```

本地开发遇到 CORS 时，可以启用 Vite 代理：

```bash
cp dev-proxy.config.example.json dev-proxy.config.json
```

修改 `dev-proxy.config.json` 后重启 `npm run dev`，再在页面设置里开启 **API proxy**。这个功能只用于本地开发，不要部署成公开的未认证代理。

## 部署方式

| 部署方式 | 适合场景 | 说明 |
| --- | --- | --- |
| Managed Docker / Compose | 公开或团队共享网关 | 推荐路径。一个 Node 服务同时提供页面和 `/api/*`，SQLite 放在持久化 volume。 |
| 直接运行 Node 服务 | 自定义主机、PaaS、本地托管测试 | 先执行 `npm run build`，再带稳定 `APP_SECRET` 运行 `npm run server`。 |
| 静态构建 `dist/` | 个人静态模式 | 没有登录、配额、服务端 key 池或服务端任务存储，API Key 留在浏览器。 |
| Vercel / GitHub Pages / 静态托管 | 个人模式展示 | 可用于自带 key 的个人体验，不建议作为多人公共网关。 |

不要把静态页面部署在一个域名，再把裸 `/api/*` 放在另一个域名让浏览器跨域访问。托管模式默认要求页面和 API 同源。

## 核心环境变量

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | Node 服务监听地址。 |
| `PORT` | `8787` | Node 服务监听端口。 |
| `PUBLIC_BASE_URL` | 从请求推断 | 公开访问 origin，用于 cookie、重定向和 OIDC 回调。生产环境建议显式设置。 |
| `APP_SECRET` | 空 | 加密新保存的 provider key 和 OIDC client secret。托管 Docker 和生产环境必须设置。 |
| `IMAGE_GATEWAY_STUDIO_DB` / `GPT_IMAGE_PLAYGROUND_DB` / `DATABASE_PATH` | `data/image-gateway-studio.sqlite` | SQLite 数据库路径。优先使用新的 `IMAGE_GATEWAY_STUDIO_DB` 名称；旧别名仍保留兼容。 |
| `IMAGE_GATEWAY_STUDIO_ASSETS_DIR` / `GPT_IMAGE_PLAYGROUND_ASSETS_DIR` / `ASSETS_DIR` | `data/assets` | 服务端保存内联图片资产时使用的目录。 |
| `COOKIE_SECURE` | 跟随 HTTPS/公开地址 | 设为 `false` 只适合本机 HTTP 评估；生产 HTTPS 保持 `true`。 |
| `TRUST_PROXY_HEADERS` | `false` | 只有当前置代理会清理并重写 `X-Forwarded-*` 时才设为 `true`。 |
| `MAX_BODY_BYTES` | `83886080` | 网关请求体大小上限，默认 80 MiB。 |
| `GATEWAY_QUEUE_WAIT_TIMEOUT_SECONDS` | `900` | 同步网关请求等待容量的最长时间。 |
| `GATEWAY_QUEUE_STALE_SECONDS` | `900` | queued/running 任务没有心跳后的过期时间。 |
| `IMAGE_GATEWAY_STUDIO_PUBLIC_MANAGED` / `IMAGE_GATEWAY_STUDIO_MANAGED_PUBLIC` / `GPT_IMAGE_PLAYGROUND_PUBLIC_MANAGED` / `GPT_IMAGE_PLAYGROUND_MANAGED_PUBLIC` / `MANAGED_PUBLIC_MODE` | 未设置 | 运行时公共托管标记。`*_MANAGED_PUBLIC` 这种旧写法也仍然可用。设置后，认证服务不可用时根页面会明确报错，而不是回到个人模式。 |
| `VITE_MANAGED_PUBLIC_MODE` | 未设置 | 前端构建期公共托管标记。 |
| `VITE_ADMIN_API_URL` | 空 | 可选 API 前缀。托管部署通常保持为空，使用同源 `/api/*`。 |

`APP_SECRET` 一旦用于保存 provider key，就应和数据库备份一起保存。只恢复数据库、不恢复对应 `APP_SECRET`，旧密钥无法解密。

## 备份与恢复

托管模式使用 SQLite。一个 SQLite 数据库只应由一个运行中的应用实例写入，不要把同一个 `/data` volume 挂到多个正在运行的容器做横向扩容。

备份：

```bash
docker compose stop image-gateway-studio
docker run --rm -v image-gateway-studio-data:/data -v "$PWD:/backup" alpine \
  sh -c 'cd /data && tar czf /backup/image-gateway-studio-data.tgz *.sqlite*'
docker compose up -d
```

恢复：

```bash
docker compose down
docker run --rm -v image-gateway-studio-data:/data -v "$PWD:/backup" alpine \
  sh -c 'cd /data && rm -f *.sqlite* && tar xzf /backup/image-gateway-studio-data.tgz'
docker compose up -d
```

恢复时必须使用同一个 `APP_SECRET`。

## 升级与回滚

升级前：

1. 备份 SQLite 文件。
2. 记录当前镜像标签。
3. 确认可以取回当前 `APP_SECRET`。

升级：

```bash
docker compose pull
docker compose up -d
curl http://localhost:8787/api/health
```

生产环境建议固定版本标签，例如 `ghcr.io/x-t-e-r/image-gateway-studio:vX.Y.Z`，不要长期依赖 `latest`。回滚时，把镜像标签改回上一版，保留同一个 volume 和 `APP_SECRET`；如果旧版无法读取迁移后的数据库，就恢复升级前备份。

## CI/CD 概览

仓库包含 GitHub Actions，用于构建静态前端、基于 `deploy/Dockerfile` 发布 Docker 镜像，并可选触发外部部署 hook。

推荐发布流程：

1. 执行 `npm test` 和 `npm run build`。
2. 创建版本标签，例如 `v0.4.0`。
3. 让 Docker workflow 发布 `ghcr.io/x-t-e-r/image-gateway-studio` 镜像标签。
4. 生产环境备份数据库后，升级到固定镜像标签。

Fork 后请同步修改 workflow 里的镜像名、包 owner、部署 hook 和公开徽章链接。

## 安全注意事项

- 保存 provider key 或 OIDC client secret 前，先设置足够长的随机 `APP_SECRET`。
- 公开部署使用 HTTPS，并保持 `COOKIE_SECURE=true`。
- 只有在可信反向代理会清理 `X-Forwarded-*` 时才设置 `TRUST_PROXY_HEADERS=true`。
- 不要把本地开发 `/api-proxy/` 暴露成公开服务。
- 如果曾在个人静态模式里分享过包含真实 key 的 URL，应轮换对应 provider key。
- 备份时同时保管 SQLite 和 `APP_SECRET`。

## Provider URL 预设

个人模式支持通过 URL 查询参数快速填入配置，适合书签或集成入口：

```text
?apiUrl=https://api.example.com/v1&apiKey=sk-...&apiMode=images&model=gpt-image-2
```

自定义 provider 可使用 `settings` 参数传入 URL 编码后的 JSON，其中包含 `customProviders` 和 `profiles`。可参考 [自定义服务商提示词](docs/custom-provider-llm-prompt.md) 根据 provider 文档生成可导入配置。

不要公开分享带真实 API Key 的 URL。

## 许可证与致谢

Image Gateway Studio 基于 [MIT License](LICENSE) 开源。

本项目是 MIT 许可项目 `CookSleep/gpt_image_playground` 的重命名与扩展版本，原始版权声明保留在 `LICENSE` 中。感谢 CookSleep 和 LINUX DO 社区提供基础与反馈。
