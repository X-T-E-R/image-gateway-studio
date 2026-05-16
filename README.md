<div align="center">

# Image Gateway Studio

[![GitHub stars](https://img.shields.io/github/stars/X-T-E-R/image-gateway-studio?style=flat-square&color=eab308)](https://github.com/X-T-E-R/image-gateway-studio/stargazers)
[![GitHub forks](https://img.shields.io/github/forks/X-T-E-R/image-gateway-studio?style=flat-square&color=3b82f6)](https://github.com/X-T-E-R/image-gateway-studio/network/members)
[![License](https://img.shields.io/badge/license-MIT-10b981?style=flat-square)](LICENSE)
[![React](https://img.shields.io/badge/React-19-20232A?style=flat-square&logo=react&logoColor=61DAFB)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)

**A managed image-generation gateway and studio for OpenAI-compatible image APIs.**

Image Gateway Studio gives you a clean web studio for text-to-image, image editing, prompt iteration, provider routing, quotas, and shared image-generation access. Run it as a personal static app with browser-local settings, or deploy it as a managed multi-user gateway where an Owner controls provider keys, user access, quotas, and usage records.

[中文说明](README.zh-CN.md) · [Managed mode guide](docs/managed-mode.md) · [Public repository](https://github.com/X-T-E-R/image-gateway-studio)

</div>

---

## Two Ways To Run It

| Mode | Best for | Where data and keys live |
| --- | --- | --- |
| **Personal / static mode** | One person, static hosting, local experiments, bring-your-own provider key | Browser IndexedDB/localStorage. Requests go directly from the browser to the provider or to the local development proxy. |
| **Managed mode** | Public self-hosting, teams, shared gateways, cost control, provider key pools | A Node server exposes the app and `/api/*`, stores SQLite task/usage records, protects provider keys with `APP_SECRET`, and gates users through login, invites, OIDC, groups, and quotas. |

Privacy claims about browser-local API keys and history apply only to **Personal / static mode**. Public or multi-user deployments should use **Managed mode** and keep the app and `/api/*` on the same origin.

## Screenshots

<details>
<summary><strong>Open screenshots</strong></summary>

<p align="center">
  <strong>Desktop studio</strong><br>
  <img src="docs/images/example_pc_1.png" alt="Desktop studio" />
</p>

<p align="center">
  <strong>Task details and actual parameters</strong><br>
  <img src="docs/images/example_pc_2.png" alt="Task details and actual parameters" />
</p>

<p align="center">
  <strong>Batch selection</strong><br>
  <img src="docs/images/example_pc_3.png" alt="Batch selection" />
</p>

<p align="center">
  <strong>Mobile studio</strong><br>
  <img src="docs/images/example_mb_1.jpg" alt="Mobile studio" width="420" />
</p>

</details>

## Highlights

- **Images API and Responses API support**: use `/v1/images` or `/v1/responses` with OpenAI-compatible providers.
- **Image editing workflow**: upload reference images, paste or drag files, draw masks, and iterate from previous results.
- **Managed gateway**: central provider/key storage, masked key previews, per-user quotas, invites, OIDC, provider groups, queueing, usage records, and admin statistics.
- **Personal studio mode**: browser-local profiles, task history, image gallery, ZIP export, favorites, and direct provider access.
- **Provider flexibility**: OpenAI-compatible APIs, fal.ai queue support, custom HTTP provider manifests, model overrides, local mock API, and importable settings links.
- **Operational guardrails**: Docker image, SQLite persistence, health endpoint, secure-cookie defaults, `APP_SECRET` enforcement for managed Docker, and documented backup/rollback steps.

## Quick Start: Managed Docker Compose

Managed mode is the recommended path for public self-hosting.

1. Create deployment secrets:

```bash
export PUBLIC_BASE_URL=https://images.example.com
export APP_SECRET="$(openssl rand -hex 32)"
```

PowerShell:

```powershell
$env:PUBLIC_BASE_URL="https://images.example.com"
$env:APP_SECRET=(openssl rand -hex 32)
```

2. Start the service:

```bash
docker compose up -d
```

3. Check the service:

```bash
curl http://localhost:8787/api/health
docker compose logs -f
```

4. Open `https://images.example.com/admin`, create the first Owner account, add a provider and at least one API key, then invite users or configure OIDC.

For local HTTP evaluation, disable secure cookies so the browser can send the session cookie over `http://localhost:8787`:

```bash
export PUBLIC_BASE_URL=http://localhost:8787
export COOKIE_SECURE=false
export APP_SECRET="$(openssl rand -hex 32)"
docker compose up -d
```

Production deployments should use HTTPS and keep `COOKIE_SECURE=true`.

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

The container runs the managed Node server, serves the built frontend, exposes `/api/health`, and stores SQLite data under `/data`. Managed Docker refuses to start without `APP_SECRET` because provider keys and OIDC client secrets must not be stored without a stable encryption secret.

## Local Development

Requirements:

- Node.js `>=24.0.0` for the managed server, because it uses `node:sqlite`.
- npm, Docker only if you want to test the container path.

```bash
npm install
npm run dev
```

Useful development commands:

```bash
npm test
npm run build
npm run mock:api
PUBLIC_BASE_URL=http://localhost:8787 APP_SECRET=dev-only-secret npm run server
```

The Vite development server can use the optional local CORS helper:

```bash
cp dev-proxy.config.example.json dev-proxy.config.json
```

Edit `dev-proxy.config.json`, restart `npm run dev`, and enable **API proxy** in the app settings. This helper is for local development only; do not expose it as a public unauthenticated proxy.

## Deployment Modes

| Deployment | Use it for | Notes |
| --- | --- | --- |
| Managed Docker / Compose | Public or shared gateways | Recommended. One Node service serves the app and `/api/*`; SQLite lives on a persistent volume. |
| Direct Node server | Custom hosts, PaaS, local managed testing | Run `npm run build` first, then `npm run server` with a stable `APP_SECRET`. |
| Static build (`dist/`) | Personal mode and static demos | No login, quota, provider key pool, or server-side task storage. API keys stay in the browser. |
| Vercel / GitHub Pages / static hosts | Personal mode only | Fine for bring-your-own-key use. Not recommended as a public multi-user gateway. |

Do not deploy the static app on one origin and a bare `/api/*` gateway on another origin. Managed mode expects the app and API to share an origin.

## Core Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | Managed Node listen host. |
| `PORT` | `8787` | Managed Node listen port. |
| `PUBLIC_BASE_URL` | inferred from request | Public origin used for cookies, redirects, and OIDC callback URLs. Set it explicitly in production. |
| `APP_SECRET` | empty | Stable secret used to encrypt newly saved provider keys and OIDC client secrets. Required for managed Docker and production. |
| `IMAGE_GATEWAY_STUDIO_DB` / `GPT_IMAGE_PLAYGROUND_DB` / `DATABASE_PATH` | `data/image-gateway-studio.sqlite` | SQLite database path. Prefer the new `IMAGE_GATEWAY_STUDIO_DB` name; the older aliases remain supported for compatibility. |
| `IMAGE_GATEWAY_STUDIO_ASSETS_DIR` / `GPT_IMAGE_PLAYGROUND_ASSETS_DIR` / `ASSETS_DIR` | `data/assets` | Directory for persisted generated assets when the server stores inline image payloads. |
| `COOKIE_SECURE` | follows HTTPS/public URL | Set `false` only for local HTTP evaluation. Use `true` with HTTPS. |
| `TRUST_PROXY_HEADERS` | `false` | Set `true` only behind a proxy that strips untrusted `X-Forwarded-*` headers and rewrites them correctly. |
| `MAX_BODY_BYTES` | `83886080` | Gateway request body limit, default 80 MiB. |
| `GATEWAY_QUEUE_WAIT_TIMEOUT_SECONDS` | `900` | How long a synchronous gateway request waits for capacity. |
| `GATEWAY_QUEUE_STALE_SECONDS` | `900` | How long abandoned queued/running gateway jobs remain valid without heartbeat. |
| `IMAGE_GATEWAY_STUDIO_PUBLIC_MANAGED` / `IMAGE_GATEWAY_STUDIO_MANAGED_PUBLIC` / `GPT_IMAGE_PLAYGROUND_PUBLIC_MANAGED` / `GPT_IMAGE_PLAYGROUND_MANAGED_PUBLIC` / `MANAGED_PUBLIC_MODE` | unset | Runtime markers for public managed mode. The `*_MANAGED_PUBLIC` forms are legacy aliases that still work. |
| `VITE_MANAGED_PUBLIC_MODE` | unset | Build-time equivalent of the public managed marker for the frontend. |
| `VITE_ADMIN_API_URL` | empty | Optional frontend API prefix. Managed deployments should normally leave it empty for same-origin API calls. |

Keep `APP_SECRET` together with your database backup. Changing it after saving provider keys prevents old secrets from being decrypted.

## Backup And Restore

Managed mode uses SQLite. A single SQLite database should be written by one running app instance. Do not mount the same `/data` volume into multiple active containers as a scaling strategy.

Backup:

```bash
docker compose stop image-gateway-studio
docker run --rm -v image-gateway-studio-data:/data -v "$PWD:/backup" alpine \
  sh -c 'cd /data && tar czf /backup/image-gateway-studio-data.tgz *.sqlite*'
docker compose up -d
```

Restore:

```bash
docker compose down
docker run --rm -v image-gateway-studio-data:/data -v "$PWD:/backup" alpine \
  sh -c 'cd /data && rm -f *.sqlite* && tar xzf /backup/image-gateway-studio-data.tgz'
docker compose up -d
```

Use the same `APP_SECRET` when restoring a deployment.

## Upgrade And Rollback

Before upgrading:

1. Back up the SQLite files.
2. Record the current image tag.
3. Confirm you can retrieve the current `APP_SECRET`.

Upgrade:

```bash
docker compose pull
docker compose up -d
curl http://localhost:8787/api/health
```

For production, pin a version tag such as `ghcr.io/x-t-e-r/image-gateway-studio:vX.Y.Z` instead of relying on `latest` forever. To roll back, switch the image tag back, keep the same volume and `APP_SECRET`, and restore the pre-upgrade SQLite backup if the older version cannot read the migrated database.

## CI/CD Overview

This repository includes GitHub Actions for:

- building the static frontend on version tags;
- publishing a Docker image from `deploy/Dockerfile`;
- optionally triggering an external deployment hook.

Recommended release flow:

1. Run `npm test` and `npm run build`.
2. Tag a release, for example `v0.4.0`.
3. Let the Docker workflow publish `ghcr.io/x-t-e-r/image-gateway-studio` tags.
4. Update production to the pinned image tag after taking a database backup.

If you fork the project, update the workflow image target and deployment hooks to match your own GitHub owner and package name.

## Security Notes

- Set a long random `APP_SECRET` before saving provider keys or OIDC client secrets.
- Use HTTPS for public deployments and keep `COOKIE_SECURE=true`.
- Set `TRUST_PROXY_HEADERS=true` only behind a proxy you control that sanitizes forwarded headers.
- Keep `/admin` protected by the built-in login flow; do not put an unauthenticated reverse proxy in front of `/api/admin/*`.
- Do not expose the local development `/api-proxy/` as a public service.
- Rotate provider keys if they may have been exposed in browser-local Personal mode.
- Back up SQLite and `APP_SECRET` together; the database alone is not enough to restore encrypted secrets.

## Provider URL Presets

Personal mode supports URL query presets for bookmarks and integrations:

```text
?apiUrl=https://api.example.com/v1&apiKey=sk-...&apiMode=images&model=gpt-image-2
```

For custom providers, use the `settings` query parameter with a URL-encoded JSON object containing `customProviders` and `profiles`. See [the custom provider prompt](docs/custom-provider-llm-prompt.md) for help turning provider API documentation into an importable manifest.

Avoid sharing URLs that include real API keys.

## License And Acknowledgements

Image Gateway Studio is released under the [MIT License](LICENSE).

This project is a renamed and extended continuation of the MIT-licensed `CookSleep/gpt_image_playground`; the original copyright notice is preserved in `LICENSE`. Thanks to CookSleep and the LINUX DO community for the foundation and feedback.
