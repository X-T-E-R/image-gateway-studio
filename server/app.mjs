import { createReadStream, existsSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  bootstrapAdmin,
  authenticatePassword,
  clearSessionCookie,
  createInvite,
  createPasswordUserFromInvite,
  createSession,
  deleteSession,
  getUserFromRequest,
  listInvites,
  parseCookies,
  SESSION_COOKIE_NAME,
  sessionCookie,
  userSessionResponse,
} from './auth.mjs'
import {
  createProvider,
  createProviderKey,
  deleteProvider,
  deleteProviderKey,
  getGatewayQueueSnapshot,
  hasAdmin,
  listProviders,
  listUsers,
  openDatabase,
  updateGatewayQueueSettings,
  updateOrdinaryUser,
  updateProvider,
  updateProviderKey,
  writeAuditLog,
} from './db.mjs'
import { completeOidcCallback, createOidcAuthorizationUrl, getOidcConfig, updateOidcConfig } from './oidc.mjs'
import { proxyGatewayRequest } from './gateway.mjs'
import { createGatewayRequestId, gatewayDebugLog, gatewayElapsedMs } from './gatewayDiagnostics.mjs'
import { assertSingleOwnerAdmin } from './permissions.mjs'
import { nowIso, providerSupportsMode } from './core.mjs'

const __dirname = fileURLToPath(new URL('.', import.meta.url))
const projectRoot = resolve(__dirname, '..')
const distDir = resolve(projectRoot, 'dist')
const db = openDatabase()
const maxBodyBytes = Number(process.env.MAX_BODY_BYTES || 80 * 1024 * 1024)

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
}

class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

function sendJson(res, status, data, headers = {}) {
  const body = Buffer.from(JSON.stringify(data))
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': body.length,
    ...headers,
  })
  res.end(body)
}

function sendBuffer(res, status, body, headers = {}) {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(body || '')
  res.writeHead(status, {
    'cache-control': 'no-store',
    'content-length': payload.length,
    ...headers,
  })
  res.end(payload)
}

function redirect(res, location, headers = {}) {
  res.writeHead(302, { location, ...headers })
  res.end()
}

function readBody(req) {
  return new Promise((resolveBody, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > maxBodyBytes) {
        reject(new HttpError(413, 'Request body is too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolveBody(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

async function readJson(req) {
  const body = await readBody(req)
  if (!body.length) return {}
  try {
    return JSON.parse(body.toString('utf8'))
  } catch {
    throw new HttpError(400, 'Invalid JSON body')
  }
}

function publicBaseUrl(req) {
  if (process.env.PUBLIC_BASE_URL) return process.env.PUBLIC_BASE_URL.replace(/\/+$/, '')
  const proto = req.headers['x-forwarded-proto'] || (req.socket.encrypted ? 'https' : 'http')
  const host = req.headers['x-forwarded-host'] || req.headers.host || `localhost:${process.env.PORT || 8787}`
  return `${String(proto).split(',')[0]}://${String(host).split(',')[0]}`.replace(/\/+$/, '')
}

function requireUser(req) {
  const user = getUserFromRequest(db, req)
  if (!user) throw new HttpError(401, 'Authentication required')
  return user
}

function requireAdmin(req) {
  const user = requireUser(req)
  return assertSingleOwnerAdmin(db, user)
}

function adminStats() {
  const totals = db.prepare(`
    SELECT
      COUNT(*) AS totalRequests,
      COALESCE(SUM(success), 0) AS successCount,
      COALESCE(SUM(units), 0) AS totalUnits,
      COALESCE(AVG(latency_ms), 0) AS averageLatencyMs
    FROM usage_events
  `).get()
  const byProvider = db.prepare(`
    SELECT
      COALESCE(providers.name, usage_events.provider_id, 'unknown') AS name,
      usage_events.provider_id AS providerId,
      COUNT(*) AS requests,
      COALESCE(SUM(usage_events.success), 0) AS successes,
      COALESCE(SUM(usage_events.units), 0) AS units
    FROM usage_events
    LEFT JOIN providers ON providers.id = usage_events.provider_id
    GROUP BY usage_events.provider_id
    ORDER BY requests DESC
  `).all()
  const byKey = db.prepare(`
    SELECT
      COALESCE(provider_keys.name, usage_events.key_id, 'unknown') AS name,
      usage_events.key_id AS keyId,
      COUNT(*) AS requests,
      COALESCE(SUM(usage_events.success), 0) AS successes,
      COALESCE(SUM(usage_events.units), 0) AS units
    FROM usage_events
    LEFT JOIN provider_keys ON provider_keys.id = usage_events.key_id
    GROUP BY usage_events.key_id
    ORDER BY requests DESC
    LIMIT 20
  `).all()
  const byUser = db.prepare(`
    SELECT
      COALESCE(users.email, usage_events.user_id, 'unknown') AS email,
      usage_events.user_id AS userId,
      COUNT(*) AS requests,
      COALESCE(SUM(usage_events.success), 0) AS successes,
      COALESCE(SUM(usage_events.units), 0) AS units
    FROM usage_events
    LEFT JOIN users ON users.id = usage_events.user_id
    GROUP BY usage_events.user_id
    ORDER BY units DESC, requests DESC
    LIMIT 20
  `).all()
  const recent = db.prepare(`
    SELECT
      usage_events.*,
      users.email AS userEmail,
      providers.name AS providerName,
      provider_keys.name AS keyName
    FROM usage_events
    LEFT JOIN users ON users.id = usage_events.user_id
    LEFT JOIN providers ON providers.id = usage_events.provider_id
    LEFT JOIN provider_keys ON provider_keys.id = usage_events.key_id
    ORDER BY usage_events.created_at DESC
    LIMIT 30
  `).all()

  return { totals, byProvider, byKey, byUser, recent }
}

function providerHasUsableKey(provider) {
  return (provider.keys || []).some((key) => key.enabled !== false)
}

function publicGatewayProfileHint() {
  const provider = listProviders(db)
    .filter((item) => item.enabled !== false && providerHasUsableKey(item))
    .sort((a, b) => {
      const priority = Number(a.priority ?? 100) - Number(b.priority ?? 100)
      if (priority !== 0) return priority
      return String(a.id).localeCompare(String(b.id))
    })
    .find((item) => providerSupportsMode(item, 'images') || providerSupportsMode(item, 'responses'))

  if (!provider) {
    return { model: 'gpt-image-2', timeout: 600, apiMode: 'images' }
  }

  const supportsResponses = providerSupportsMode(provider, 'responses')
  const supportsImages = providerSupportsMode(provider, 'images')
  const apiMode = supportsResponses && (provider.forceResponsesStream || !supportsImages)
    ? 'responses'
    : 'images'

  return {
    model: provider.model || 'gpt-image-2',
    timeout: provider.timeout || 600,
    apiMode,
  }
}

async function handleAuth(req, res, url) {
  if (req.method === 'GET' && url.pathname === '/api/auth/me') {
    const user = getUserFromRequest(db, req)
    return sendJson(res, 200, {
      bootstrapRequired: !hasAdmin(db),
      user: userSessionResponse(user),
      oidc: getOidcConfig(db),
      gatewayProfile: publicGatewayProfileHint(),
    })
  }

  if (req.method === 'POST' && url.pathname === '/api/auth/bootstrap') {
    const user = await bootstrapAdmin(db, await readJson(req))
    const token = createSession(db, user.id)
    writeAuditLog(db, user.id, 'auth.bootstrap', `user:${user.id}`)
    return sendJson(res, 200, { user: userSessionResponse(user) }, { 'set-cookie': sessionCookie(token) })
  }

  if (req.method === 'POST' && url.pathname === '/api/auth/login') {
    const body = await readJson(req)
    const user = await authenticatePassword(db, body.email, body.password)
    const token = createSession(db, user.id)
    writeAuditLog(db, user.id, 'auth.login', `user:${user.id}`)
    return sendJson(res, 200, { user: userSessionResponse(user) }, { 'set-cookie': sessionCookie(token) })
  }

  if (req.method === 'POST' && url.pathname === '/api/auth/register') {
    const user = await createPasswordUserFromInvite(db, await readJson(req))
    const token = createSession(db, user.id)
    writeAuditLog(db, user.id, 'auth.register', `user:${user.id}`)
    return sendJson(res, 200, { user: userSessionResponse(user) }, { 'set-cookie': sessionCookie(token) })
  }

  if (req.method === 'POST' && url.pathname === '/api/auth/logout') {
    const cookies = parseCookies(req.headers.cookie)
    deleteSession(db, cookies[SESSION_COOKIE_NAME])
    return sendJson(res, 200, { ok: true }, { 'set-cookie': clearSessionCookie() })
  }

  if (req.method === 'GET' && url.pathname === '/api/auth/oidc/start') {
    const location = await createOidcAuthorizationUrl(db, publicBaseUrl(req), url.searchParams.get('invite') || '')
    return redirect(res, location)
  }

  if (req.method === 'GET' && url.pathname === '/api/auth/oidc/callback') {
    const user = await completeOidcCallback(db, publicBaseUrl(req), url.searchParams)
    const token = createSession(db, user.id)
    writeAuditLog(db, user.id, 'auth.oidc', `user:${user.id}`)
    return redirect(res, '/?auth=oidc', { 'set-cookie': sessionCookie(token) })
  }

  throw new HttpError(404, 'Auth endpoint not found')
}

async function handleAdmin(req, res, url) {
  const actor = requireAdmin(req)
  const parts = url.pathname.split('/').filter(Boolean).slice(2)

  if (req.method === 'GET' && parts[0] === 'providers' && parts.length === 1) {
    return sendJson(res, 200, { providers: listProviders(db) })
  }
  if (req.method === 'POST' && parts[0] === 'providers' && parts.length === 1) {
    const provider = createProvider(db, await readJson(req))
    writeAuditLog(db, actor.id, 'provider.create', `provider:${provider.id}`)
    return sendJson(res, 201, { provider })
  }
  if (req.method === 'PUT' && parts[0] === 'providers' && parts[1] && parts.length === 2) {
    const provider = updateProvider(db, parts[1], await readJson(req))
    if (!provider) throw new HttpError(404, 'Provider not found')
    writeAuditLog(db, actor.id, 'provider.update', `provider:${provider.id}`)
    return sendJson(res, 200, { provider })
  }
  if (req.method === 'DELETE' && parts[0] === 'providers' && parts[1] && parts.length === 2) {
    if (!deleteProvider(db, parts[1])) throw new HttpError(404, 'Provider not found')
    writeAuditLog(db, actor.id, 'provider.delete', `provider:${parts[1]}`)
    return sendJson(res, 200, { ok: true })
  }
  if (req.method === 'POST' && parts[0] === 'providers' && parts[1] && parts[2] === 'keys') {
    const key = createProviderKey(db, parts[1], await readJson(req))
    if (!key) throw new HttpError(404, 'Provider not found')
    writeAuditLog(db, actor.id, 'provider_key.create', `provider:${parts[1]}`)
    return sendJson(res, 201, { key })
  }
  if (req.method === 'PUT' && parts[0] === 'keys' && parts[1]) {
    const key = updateProviderKey(db, parts[1], await readJson(req))
    if (!key) throw new HttpError(404, 'Provider key not found')
    writeAuditLog(db, actor.id, 'provider_key.update', `key:${parts[1]}`)
    return sendJson(res, 200, { key })
  }
  if (req.method === 'DELETE' && parts[0] === 'keys' && parts[1]) {
    if (!deleteProviderKey(db, parts[1])) throw new HttpError(404, 'Provider key not found')
    writeAuditLog(db, actor.id, 'provider_key.delete', `key:${parts[1]}`)
    return sendJson(res, 200, { ok: true })
  }

  if (req.method === 'GET' && parts[0] === 'users') {
    return sendJson(res, 200, { users: listUsers(db) })
  }
  if (req.method === 'PUT' && parts[0] === 'users' && parts[1]) {
    const user = updateOrdinaryUser(db, parts[1], await readJson(req))
    writeAuditLog(db, actor.id, 'user.update', `user:${parts[1]}`)
    return sendJson(res, 200, { user })
  }

  if (req.method === 'GET' && parts[0] === 'invites') {
    return sendJson(res, 200, { invites: listInvites(db) })
  }
  if (req.method === 'POST' && parts[0] === 'invites') {
    const invite = createInvite(db, actor.id, await readJson(req))
    writeAuditLog(db, actor.id, 'invite.create', `invite:${invite.id}`)
    return sendJson(res, 201, { invite })
  }
  if (req.method === 'PUT' && parts[0] === 'invites' && parts[1]) {
    const body = await readJson(req)
    const changed = db.prepare('UPDATE invites SET disabled = ?, updated_at = ? WHERE id = ?')
      .run(body.disabled === false ? 0 : 1, nowIso(), parts[1]).changes
    if (!changed) throw new HttpError(404, 'Invite not found')
    writeAuditLog(db, actor.id, 'invite.update', `invite:${parts[1]}`)
    return sendJson(res, 200, { ok: true })
  }

  if (req.method === 'GET' && parts[0] === 'oidc') {
    return sendJson(res, 200, { oidc: getOidcConfig(db) })
  }
  if (req.method === 'PUT' && parts[0] === 'oidc') {
    const oidc = updateOidcConfig(db, await readJson(req))
    writeAuditLog(db, actor.id, 'oidc.update', 'oidc')
    return sendJson(res, 200, { oidc })
  }

  if (req.method === 'GET' && parts[0] === 'stats') {
    return sendJson(res, 200, { stats: adminStats() })
  }

  if (req.method === 'GET' && parts[0] === 'queue') {
    return sendJson(res, 200, { queue: getGatewayQueueSnapshot(db) })
  }
  if (req.method === 'PUT' && parts[0] === 'queue') {
    const settings = updateGatewayQueueSettings(db, await readJson(req))
    writeAuditLog(db, actor.id, 'queue.update', 'gateway_queue_settings')
    return sendJson(res, 200, { queue: getGatewayQueueSnapshot(db), settings })
  }

  throw new HttpError(404, 'Admin endpoint not found')
}

async function handleGateway(req, res, url) {
  if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed')
  const user = requireUser(req)
  const gatewayPath = url.pathname.replace(/^\/api\/gateway\/v1\/?/, '')
  const requestId = createGatewayRequestId()
  const startedAt = Date.now()
  const controller = new AbortController()
  res.setHeader('x-gateway-request-id', requestId)
  gatewayDebugLog('gateway.request.start', {
    requestId,
    userId: user.id,
    gatewayPath,
    requestMode: gatewayPath.split('/')[0],
    method: req.method,
  })
  res.on('close', () => {
    gatewayDebugLog('gateway.response.close', {
      requestId,
      userId: user.id,
      gatewayPath,
      elapsedMs: gatewayElapsedMs(startedAt),
      writableEnded: res.writableEnded,
    })
    if (!res.writableEnded) {
      controller.abort({ abortSource: 'caller_aborted' })
      gatewayDebugLog('gateway.caller.abort', {
        requestId,
        userId: user.id,
        gatewayPath,
        elapsedMs: gatewayElapsedMs(startedAt),
        abortSource: 'caller_aborted',
      })
    }
  })
  const body = await readBody(req)
  const upstream = await proxyGatewayRequest(db, req, body, user, gatewayPath, {
    signal: controller.signal,
    requestId,
    requestStartedAt: startedAt,
    requestStartLogged: true,
  })
  return sendBuffer(res, upstream.status, upstream.body, upstream.headers)
}

function serveStatic(req, res, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed')
  if (!existsSync(distDir)) {
    return sendJson(res, 503, {
      error: 'Built assets not found. Run `npm run build` before `npm run server`.',
    })
  }

  const requestPath = decodeURIComponent(url.pathname)
  const candidate = requestPath === '/' ? 'index.html' : requestPath.replace(/^\/+/, '')
  let filePath = resolve(join(distDir, candidate))
  if (!filePath.startsWith(distDir) || !existsSync(filePath) || statSync(filePath).isDirectory()) {
    filePath = join(distDir, 'index.html')
  }

  const stat = statSync(filePath)
  res.writeHead(200, {
    'content-type': mimeTypes[extname(filePath)] || 'application/octet-stream',
    'content-length': stat.size,
  })
  if (req.method === 'HEAD') return res.end()
  createReadStream(filePath).pipe(res)
}

async function handleRequest(req, res) {
  try {
    const url = new URL(req.url || '/', publicBaseUrl(req))
    if (req.method === 'GET' && url.pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, managed: true, bootstrapRequired: !hasAdmin(db) })
    }
    if (url.pathname.startsWith('/api/auth/')) return await handleAuth(req, res, url)
    if (url.pathname.startsWith('/api/admin/')) return await handleAdmin(req, res, url)
    if (url.pathname.startsWith('/api/gateway/v1/')) return await handleGateway(req, res, url)
    if (url.pathname.startsWith('/api/')) throw new HttpError(404, 'API endpoint not found')
    return serveStatic(req, res, url)
  } catch (error) {
    const status = error.status || 500
    const message = status >= 500 ? 'Internal server error' : error.message
    if (status >= 500) console.error(error)
    return sendJson(res, status, { error: message })
  }
}

const server = createServer((req, res) => {
  void handleRequest(req, res)
})

const port = Number(process.env.PORT || 8787)
const host = process.env.HOST || '0.0.0.0'
server.listen(port, host, () => {
  console.log(`Managed GPT Image Playground server listening on http://${host}:${port}`)
})
