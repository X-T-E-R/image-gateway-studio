# Managed Mode Guide

Managed mode turns Image Gateway Studio into a shared image-generation gateway. One Node service serves the frontend, owns `/api/*`, stores SQLite data, and routes authenticated users through provider key pools configured by the deployment Owner.

Use this guide when you want a public self-hosted gateway, a team portal, quotas, invites, OIDC, server-side provider keys, or admin usage records. If you only need a personal static playground with your own API key in the browser, use Personal / static mode instead.

[中文版本](managed-mode.zh-CN.md) · [Back to README](../README.md)

## Architecture

| Area | Personal / static mode | Managed mode |
| --- | --- | --- |
| Runtime | Static files only | Node server + built frontend |
| API requests | Browser calls providers directly | Browser calls same-origin `/api/gateway/v1`; server calls providers |
| API keys | Browser storage | SQLite records protected by `APP_SECRET`; responses show masked previews only |
| Users | No login | Single Owner/Admin plus ordinary users |
| Access control | Local profile choice | Login, invites, OIDC, groups, quotas |
| History | Browser IndexedDB | Server task, asset, usage, and gateway job records |
| Public deployment fit | No | Yes |

Public managed deployments should fail loudly if auth or `/api/*` is unavailable. Set `IMAGE_GATEWAY_STUDIO_PUBLIC_MANAGED=true`, `IMAGE_GATEWAY_STUDIO_MANAGED_PUBLIC=true`, `GPT_IMAGE_PLAYGROUND_PUBLIC_MANAGED=true`, `GPT_IMAGE_PLAYGROUND_MANAGED_PUBLIC=true`, `MANAGED_PUBLIC_MODE=true`, or build with `VITE_MANAGED_PUBLIC_MODE=true` so the root page does not fall back to the personal direct-provider experience when the managed backend is expected.

## Requirements

- Node.js `>=24.0.0` for the managed server.
- A built frontend (`npm run build`) when running the Node server directly.
- A stable `APP_SECRET` before saving provider keys or OIDC client secrets.
- A persistent SQLite path, usually `/data/image-gateway-studio.sqlite` in Docker.
- Same-origin frontend and API. Do not deploy the page on one domain and expose `/api/*` on another unless you add and maintain a compatible CORS layer yourself.

## Docker Compose

The public image is:

```text
ghcr.io/x-t-e-r/image-gateway-studio:latest
```

Typical Compose shape:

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

Start a production-like deployment:

```bash
export PUBLIC_BASE_URL=https://images.example.com
export APP_SECRET="$(openssl rand -hex 32)"
docker compose up -d
```

PowerShell:

```powershell
$env:PUBLIC_BASE_URL="https://images.example.com"
$env:APP_SECRET=(openssl rand -hex 32)
docker compose up -d
```

Local HTTP evaluation:

```bash
export PUBLIC_BASE_URL=http://localhost:8787
export COOKIE_SECURE=false
export APP_SECRET="$(openssl rand -hex 32)"
docker compose up -d
```

Use `COOKIE_SECURE=false` only for local HTTP. Public deployments should use HTTPS and secure cookies.

Health checks:

```bash
curl http://localhost:8787/api/health
docker compose ps
docker compose logs -f
```

A fresh deployment returns a response similar to:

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

## Direct Node Server

```bash
npm install
npm test
npm run build
PUBLIC_BASE_URL=http://localhost:8787 APP_SECRET=dev-only-secret npm run server
```

The server listens on `http://localhost:8787` by default. If `dist/` is missing, build first.

## First-Run Owner Checklist

1. Open `/admin`.
2. When no Owner exists, create the first Owner/Admin account.
3. Add at least one provider.
4. Add at least one API key to the provider. The UI should show only masked previews after saving.
5. Configure provider/key concurrency and the global queue if needed.
6. Decide how users join: invites, OIDC, or both.
7. Set default groups and quotas for new users.
8. Visit `/`, log in as a normal user, and run a small generation through `/api/gateway/v1`.

Only `POST /api/auth/bootstrap` may create the Owner, and only while no admin exists. The database also protects the single-owner invariant.

## Core Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | Managed Node listen host. |
| `PORT` | `8787` | Managed Node listen port. |
| `PUBLIC_BASE_URL` | inferred from request | Public origin used for redirects, OIDC callback URLs, and cookie decisions. Set it explicitly in production. |
| `IMAGE_GATEWAY_STUDIO_DB` / `GPT_IMAGE_PLAYGROUND_DB` / `DATABASE_PATH` | `data/image-gateway-studio.sqlite` | SQLite database path. Prefer `IMAGE_GATEWAY_STUDIO_DB`; the older aliases still work for compatibility. |
| `IMAGE_GATEWAY_STUDIO_ASSETS_DIR` / `GPT_IMAGE_PLAYGROUND_ASSETS_DIR` / `ASSETS_DIR` | `data/assets` | Directory for persisted generated assets when the server stores inline image payloads. |
| `APP_SECRET` | empty | Stable secret used to encrypt newly saved provider keys and OIDC client secrets. Required for managed Docker and production. |
| `COOKIE_SECURE` | derived from HTTPS/public URL | Session cookie `Secure` flag. Set `false` only for local HTTP testing. |
| `SESSION_COOKIE_NAME` | `gip_session` | Session cookie name. |
| `MAX_BODY_BYTES` | `83886080` | Gateway request body limit, default 80 MiB. |
| `GATEWAY_QUEUE_WAIT_TIMEOUT_SECONDS` | `900` | Maximum time an HTTP caller waits for gateway capacity. |
| `GATEWAY_QUEUE_STALE_SECONDS` | `900` | Stale queued/running job expiry threshold. |
| `TRUST_PROXY_HEADERS` | `false` | Trust forwarded protocol, host, and IP headers only behind a sanitizing reverse proxy. |
| `AUTH_RATE_LIMIT_MAX` | server default | Auth endpoint rate limit. |
| `GATEWAY_RATE_LIMIT_MAX` | server default | Gateway ingress rate limit. |
| `IMAGE_GATEWAY_STUDIO_PUBLIC_MANAGED` / `IMAGE_GATEWAY_STUDIO_MANAGED_PUBLIC` / `GPT_IMAGE_PLAYGROUND_PUBLIC_MANAGED` / `GPT_IMAGE_PLAYGROUND_MANAGED_PUBLIC` | unset | Runtime public managed markers. The `*_MANAGED_PUBLIC` spellings are legacy aliases. |
| `MANAGED_PUBLIC_MODE` | unset | Additional runtime public managed marker. |
| `VITE_MANAGED_PUBLIC_MODE` | unset | Build-time public managed marker for the frontend. |
| `VITE_ADMIN_API_URL` | empty | Optional frontend API prefix. Leave empty for same-origin managed deployments. |

Do not rotate `APP_SECRET` casually. If it changes, existing encrypted provider keys and OIDC client secrets cannot be decrypted.

## Reverse Proxy And TLS

Recommended production shape:

- Put Caddy, Nginx, Traefik, or a platform load balancer in front of the container.
- Serve the public site over HTTPS.
- Proxy both `/` and `/api/*` to the same managed service.
- Set `PUBLIC_BASE_URL=https://your-domain.example`.
- Keep `COOKIE_SECURE=true`.
- Set `TRUST_PROXY_HEADERS=true` only when the proxy strips untrusted client-supplied `X-Forwarded-*` headers and writes correct values.
- Register the OIDC callback as `<PUBLIC_BASE_URL>/api/auth/oidc/callback`.

## Provider Routing, Quotas, And Jobs

Owner-configured providers can have multiple API keys. The gateway:

1. filters enabled providers that support the requested API mode;
2. applies group permissions and provider priority;
3. selects enabled keys with per-key concurrency limits;
4. queues requests when global/provider/key capacity is full;
5. reserves user quota before upstream attempts;
6. refunds reserved quota if all upstream attempts fail;
7. records usage events and gateway jobs for admin statistics.

Ordinary users do not see upstream base URLs, provider keys, OIDC secrets, invite internals, or global statistics.

## Storage Scalability And Asset Lifecycle

Managed mode should keep SQLite as the default persistence layer for the current single-instance deployment target. SQLite is a good fit for one active Node server, dozens to low hundreds of users, and ordinary team-scale generation history. The earlier bottlenecks are usually queue pressure, synchronous admin statistics, and filesystem asset growth rather than provider/user configuration tables.

Treat the following as planning ranges, not hard limits:

| Area | Practical range | Watch for |
| --- | --- | --- |
| Provider, key, user, group, invite, and template tables | Small operational tables; SQLite is sufficient | Unexpectedly large admin lists or slow Owner pages |
| `gateway_jobs` and `usage_events` | Hundreds of thousands of rows are usually manageable on a single server | `1M+` rows can make all-time stats and P95 calculations noticeably slow; `5M+` rows should use retention, summaries, or a separate analytics store |
| `generation_tasks` | Tens of thousands of task records are reasonable | `100k+` rows need careful indexing, pagination, and retention; `1M+` rows should be treated as archival/analytics territory |
| Asset directory | Bounded by disk and backup policy | At 2 MiB per image, 100k images is about 200 GiB before thumbnails or duplicates |
| Queued HTTP callers | Keep waiting callers low and bounded | Dozens of simultaneous waiters can create more pressure than the SQLite file size because each waiter polls for capacity |

Near-term improvements should stay compatible with SQLite:

1. Replace tight queue polling with an event-driven or backoff-based wait strategy. Prefer a maintained OSS package for generic retry/backoff behavior instead of maintaining a hand-rolled exponential-backoff primitive. For this Node `>=24` ESM project, `p-retry` is the first package to evaluate; `async-retry` or `exponential-backoff` can be considered if their APIs better fit a specific path. Any retry loop still needs jitter, maximum delay caps, retry predicates, `AbortSignal` cancellation, and gateway observability.
2. Add targeted indexes and/or cached summaries before changing databases: examples include queue/job time indexes, usage-event composite indexes for common stat windows, and task indexes for admin filters.
3. Bound operational history. A retention or archive job for old `usage_events`, `gateway_jobs`, deleted tasks, and stale sessions will keep the single-file database predictable.
4. Avoid all-time stats as the default dashboard query. Prefer recent windows, cached aggregates, or precomputed daily summaries for long-running deployments.

Image assets currently have two different lifecycles:

- Personal/static mode stores task records, full images, and thumbnails in browser IndexedDB. It deduplicates images by content hash, cleans local orphan images on startup, and removes unreferenced local images when tasks are deleted. Large exports still read all selected images into memory to build the ZIP.
- Managed mode stores task metadata in SQLite. The current managed frontend syncs prompts, params, image ids, and raw image URLs; it does not upload inline generated image bytes as managed `assets` by default. The backend API can accept asset metadata and can persist inline `dataUrl`, `b64Json`, or `base64` payloads under `IMAGE_GATEWAY_STUDIO_ASSETS_DIR`.

Server-side asset files need explicit lifecycle work before they should be treated as fully managed storage:

- Replacing a task's `assets` list deletes old SQLite asset rows but does not remove previously written files.
- User and admin task deletion are soft deletes. Deleted tasks disappear from normal lists and storage summaries, but their asset rows and files can remain.
- Storage summaries count active task assets only; they do not expose bytes from deleted tasks or filesystem files that no longer have a live metadata row.
- Admins can see task/storage summaries and per-task safe asset metadata, but there is no full asset browser, per-asset delete/download action, orphan-file report, retention policy, hard purge, or filesystem garbage collector yet.

If server-side asset files are enabled, monitor both SQLite and the asset directory. Backups must include the SQLite files, the asset directory, and the matching `APP_SECRET`.

## OIDC

OIDC is configured in `/admin`:

- `issuer`
- `clientId`
- optional `clientSecret`
- scopes, usually `openid email profile`
- optional explicit redirect URI

If no redirect URI is provided, the backend uses:

```text
<PUBLIC_BASE_URL>/api/auth/oidc/callback
```

Disable auto-registration when users should need an invite. Enable it only when the identity provider and domain policy are trusted.

## Backup And Restore

SQLite is suitable for one active writer. Do not run multiple application instances against the same SQLite file.

Back up with the app stopped or idle. Include `assets/` when server-side asset files are present:

```bash
docker compose stop image-gateway-studio
docker run --rm -v image-gateway-studio-data:/data -v "$PWD:/backup" alpine \
  sh -c 'cd /data && tar czf /backup/image-gateway-studio-data.tgz *.sqlite* assets 2>/dev/null || tar czf /backup/image-gateway-studio-data.tgz *.sqlite*'
docker compose up -d
```

Restore:

```bash
docker compose down
docker run --rm -v image-gateway-studio-data:/data -v "$PWD:/backup" alpine \
  sh -c 'cd /data && rm -f *.sqlite* && rm -rf assets && tar xzf /backup/image-gateway-studio-data.tgz'
docker compose up -d
```

If your Compose project creates a prefixed volume name, check it with:

```bash
docker volume ls
```

Restore with the same `APP_SECRET` used when the provider keys were saved. If the backup contains managed asset files, restore the matching `assets/` directory with the database.

## Upgrade And Rollback

Before upgrading:

1. Back up SQLite.
2. Record the current image tag.
3. Confirm `APP_SECRET` is recoverable.

Upgrade:

```bash
docker compose pull
docker compose up -d
curl http://localhost:8787/api/health
```

Production deployments should pin versioned images, for example:

```text
ghcr.io/x-t-e-r/image-gateway-studio:v0.4.0
```

Rollback:

1. Stop the container.
2. Switch the image tag back.
3. Keep the same data volume and `APP_SECRET`.
4. Restore the pre-upgrade SQLite backup if the old version cannot read the migrated database.
5. Start the service and verify `/api/health`, login, provider list, and one small generation.

## CI/CD

The repository uses GitHub Actions to build the static app, publish the Docker image from `deploy/Dockerfile`, and optionally trigger a deployment hook. A typical release flow is:

1. Run `npm test`.
2. Run `npm run build`.
3. Create a version tag such as `v0.4.0`.
4. Let the Docker workflow publish `ghcr.io/x-t-e-r/image-gateway-studio` tags.
5. Upgrade production to the pinned tag after taking a backup.

Forks should update workflow image names, package ownership, deployment hooks, and any public badge links.

## Validation Checklist

Run:

```bash
npm test
npm run build
curl http://localhost:8787/api/health
```

Manual smoke checks:

1. `/admin` shows first-run bootstrap when no Owner exists.
2. Bootstrap creates exactly one Owner and logs in.
3. Provider and key creation works; saved keys are masked in responses and UI.
4. `/` shows login for unauthenticated users after Owner setup.
5. A normal user can generate through `/api/gateway/v1`.
6. Settings for ordinary managed users do not expose upstream API-key controls.
7. Quota changes, invites, OIDC login, logout, and `/api/health` behave as expected.

## Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| Login works on HTTPS but not local HTTP | Secure cookie on HTTP | Set `PUBLIC_BASE_URL=http://localhost:8787` and `COOKIE_SECURE=false` for local evaluation. |
| Provider keys cannot be decrypted after restore | `APP_SECRET` changed | Restore the original `APP_SECRET` used with that database. |
| OIDC callback URL mismatch | Wrong public origin | Set `PUBLIC_BASE_URL` and register `<PUBLIC_BASE_URL>/api/auth/oidc/callback`. |
| Root page falls back to personal mode on a public deployment | Public managed marker missing or `/api/health` not managed | Set `IMAGE_GATEWAY_STUDIO_PUBLIC_MANAGED=true` (or one of its compatibility aliases) or `VITE_MANAGED_PUBLIC_MODE=true`, and make `/api/*` same-origin. |
| Rate limits show proxy IPs | Forwarded headers are not trusted or proxy is not sanitizing | Configure the proxy correctly, then set `TRUST_PROXY_HEADERS=true`. |
