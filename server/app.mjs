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
  createProviderKeysBatch,
  createGroup,
  createAnnouncement,
  createGenerationTask,
  createTemplate,
  deleteAnnouncement,
  deleteGroup,
  deleteProvider,
  deleteProviderKey,
  deleteTemplate,
  dismissAnnouncement,
  getDefaultRegistrationGroupIds,
  getGatewayProfileHint,
  getGatewayQueueSnapshot,
  getGenerationTask,
  getManagedStorageSummary,
  hasAdmin,
  listAnnouncements,
  listAllowedGroupsForUser,
  listGenerationTasks,
  listGroups,
  listProviders,
  listTemplates,
  listUsers,
  openDatabase,
  setDefaultRegistrationGroupIds,
  setUserGroups,
  softDeleteGenerationTask,
  updateAnnouncement,
  updateGenerationTask,
  updateGroup,
  updateGatewayQueueSettings,
  updateOrdinaryUser,
  updateProvider,
  updateProviderKey,
  updateTemplate,
  writeAuditLog,
} from './db.mjs'
import { completeOidcCallback, createOidcAuthorizationUrl, getOidcConfig, updateOidcConfig } from './oidc.mjs'
import { proxyGatewayRequest } from './gateway.mjs'
import { createGatewayRequestId, gatewayDebugLog, gatewayElapsedMs } from './gatewayDiagnostics.mjs'
import { assertSingleOwnerAdmin } from './permissions.mjs'
import { nowIso, sanitizePersistedError } from './core.mjs'

const __dirname = fileURLToPath(new URL('.', import.meta.url))
const projectRoot = resolve(__dirname, '..')
const distDir = resolve(projectRoot, 'dist')
const db = openDatabase()
const maxBodyBytes = Number(process.env.MAX_BODY_BYTES || 80 * 1024 * 1024)
const rateLimitBuckets = new Map()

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

function securityHeaders() {
  return {
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'permissions-policy': 'camera=(), microphone=(), geolocation=()',
    'x-frame-options': 'SAMEORIGIN',
    'content-security-policy': "frame-ancestors 'self'",
    ...(process.env.PUBLIC_BASE_URL?.startsWith('https://') || process.env.COOKIE_SECURE === 'true'
      ? { 'strict-transport-security': 'max-age=15552000; includeSubDomains' }
      : {}),
  }
}

function sendJson(res, status, data, headers = {}) {
  const body = Buffer.from(JSON.stringify(data))
  res.writeHead(status, {
    ...securityHeaders(),
    ...headers,
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': body.length,
  })
  res.end(body)
}

function sendBuffer(res, status, body, headers = {}) {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(body || '')
  res.writeHead(status, {
    ...securityHeaders(),
    ...headers,
    'cache-control': 'no-store',
    'content-length': payload.length,
  })
  res.end(payload)
}

function redirect(res, location, headers = {}) {
  res.writeHead(302, {
    ...securityHeaders(),
    ...headers,
    'cache-control': 'no-store',
    location,
  })
  res.end()
}

function parsePositiveEnv(name, fallback) {
  const value = Number(process.env[name])
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : fallback
}

function isTruthyEnv(name) {
  return ['1', 'true', 'yes', 'on'].includes(String(process.env[name] || '').toLowerCase())
}

function trustProxyHeaders() {
  return isTruthyEnv('TRUST_PROXY_HEADERS')
}

function clientAddress(req) {
  const forwarded = trustProxyHeaders()
    ? String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()
    : ''
  return forwarded || req.socket.remoteAddress || 'unknown'
}

function assertRateLimit(req, bucket, options = {}) {
  const max = options.max ?? parsePositiveEnv(options.maxEnv || 'AUTH_RATE_LIMIT_MAX', 20)
  const windowMs = options.windowMs ?? parsePositiveEnv(options.windowEnv || 'AUTH_RATE_LIMIT_WINDOW_MS', 60_000)
  const key = `${bucket}:${options.identity || clientAddress(req)}`
  const now = Date.now()
  const current = rateLimitBuckets.get(key)
  if (!current || current.resetAt <= now) {
    rateLimitBuckets.set(key, { count: 1, resetAt: now + windowMs })
    return
  }
  current.count += 1
  if (current.count > max) {
    const err = new HttpError(429, 'Too many requests. Please wait and try again.')
    err.retryAfter = Math.max(1, Math.ceil((current.resetAt - now) / 1000))
    throw err
  }
  if (rateLimitBuckets.size > 10_000) {
    for (const [bucketKey, value] of rateLimitBuckets) {
      if (value.resetAt <= now) rateLimitBuckets.delete(bucketKey)
    }
  }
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
  const proto = trustProxyHeaders()
    ? req.headers['x-forwarded-proto'] || (req.socket.encrypted ? 'https' : 'http')
    : (req.socket.encrypted ? 'https' : 'http')
  const host = trustProxyHeaders()
    ? req.headers['x-forwarded-host'] || req.headers.host || `localhost:${process.env.PORT || 8787}`
    : req.headers.host || `localhost:${process.env.PORT || 8787}`
  return `${String(proto).split(',')[0]}://${String(host).split(',')[0]}`.replace(/\/+$/, '')
}

function parseStatsWindow(searchParams) {
  const value = String(searchParams?.get('range') || searchParams?.get('window') || 'all').toLowerCase()
  const windows = {
    '1h': 60 * 60 * 1000,
    '6h': 6 * 60 * 60 * 1000,
    '24h': 24 * 60 * 60 * 1000,
    '7d': 7 * 24 * 60 * 60 * 1000,
    '30d': 30 * 24 * 60 * 60 * 1000,
  }
  if (value === 'all') return { range: 'all', since: null }
  const durationMs = windows[value] || windows['24h']
  return {
    range: windows[value] ? value : '24h',
    since: new Date(Date.now() - durationMs).toISOString(),
  }
}

function withWindow(column, since) {
  return since ? { where: `WHERE ${column} >= ?`, params: [since] } : { where: '', params: [] }
}

function percentile(values, percent) {
  const numbers = values.map(Number).filter((value) => Number.isFinite(value)).sort((a, b) => a - b)
  if (!numbers.length) return 0
  const index = Math.min(numbers.length - 1, Math.max(0, Math.ceil((percent / 100) * numbers.length) - 1))
  return numbers[index]
}

function rate(numerator, denominator) {
  const total = Number(denominator || 0)
  if (!total) return 0
  return Number((Number(numerator || 0) / total).toFixed(4))
}

function taskFiltersFromSearch(searchParams, defaults = {}) {
  return {
    ...defaults,
    userId: searchParams.get('user') || searchParams.get('userId') || defaults.userId || null,
    status: searchParams.get('status') || defaults.status || null,
    groupId: searchParams.get('group') || searchParams.get('groupId') || defaults.groupId || null,
    templateId: searchParams.get('template') || searchParams.get('templateId') || defaults.templateId || null,
    createdFrom: searchParams.get('from') || searchParams.get('since') || defaults.createdFrom || null,
    createdTo: searchParams.get('to') || searchParams.get('until') || defaults.createdTo || null,
    limit: searchParams.get('limit') || defaults.limit || 100,
  }
}

function latencySummary(table, column, since) {
  const window = withWindow(column, since)
  const rows = db.prepare(`
    SELECT latency_ms
    FROM ${table}
    ${window.where}
    ORDER BY latency_ms ASC
  `).all(...window.params)
  const latencies = rows.map((row) => Number(row.latency_ms || 0))
  const average = latencies.length
    ? Math.round(latencies.reduce((sum, value) => sum + value, 0) / latencies.length)
    : 0
  return {
    averageMs: average,
    p95Ms: percentile(latencies, 95),
  }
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

function safeErrorBreakdown(rows) {
  const grouped = new Map()
  for (const row of rows) {
    const error = sanitizePersistedError(row.error)
    if (!error) continue
    grouped.set(error, (grouped.get(error) || 0) + Number(row.count || 0))
  }
  return [...grouped.entries()]
    .map(([error, count]) => ({ error, count }))
    .sort((a, b) => b.count - a.count || a.error.localeCompare(b.error))
    .slice(0, 20)
}

function safeErrorRows(rows) {
  return rows.map((row) => ({
    ...row,
    error: sanitizePersistedError(row.error, { httpStatus: row.http_status ?? row.httpStatus }),
  }))
}

function adminStats(searchParams = new URLSearchParams()) {
  const window = parseStatsWindow(searchParams)
  const windowEnd = new Date().toISOString()
  const usageWindow = withWindow('usage_events.created_at', window.since)
  const jobWindow = withWindow('gateway_jobs.queued_at', window.since)
  const totals = db.prepare(`
    SELECT
      COUNT(*) AS totalRequests,
      COALESCE(SUM(success), 0) AS successCount,
      COUNT(*) - COALESCE(SUM(success), 0) AS failureCount,
      COALESCE(SUM(units), 0) AS totalUnits,
      COALESCE(AVG(latency_ms), 0) AS averageLatencyMs
    FROM usage_events
    ${usageWindow.where}
  `).get(...usageWindow.params)
  const usageLatency = latencySummary('usage_events', 'created_at', window.since)
  totals.totalRequests = Number(totals.totalRequests || 0)
  totals.successCount = Number(totals.successCount || 0)
  totals.failureCount = Number(totals.failureCount || 0)
  totals.totalUnits = Number(totals.totalUnits || 0)
  totals.averageLatencyMs = Math.round(Number(totals.averageLatencyMs || 0))
  totals.p95LatencyMs = usageLatency.p95Ms
  totals.successRate = rate(totals.successCount, totals.totalRequests)
  totals.failureRate = rate(totals.failureCount, totals.totalRequests)
  const byProvider = db.prepare(`
    SELECT
      COALESCE(providers.name, usage_events.provider_id, 'unknown') AS name,
      usage_events.provider_id AS providerId,
      COUNT(*) AS requests,
      COALESCE(SUM(usage_events.success), 0) AS successes,
      COUNT(*) - COALESCE(SUM(usage_events.success), 0) AS failures,
      COALESCE(SUM(usage_events.units), 0) AS units,
      COALESCE(AVG(usage_events.latency_ms), 0) AS averageLatencyMs
    FROM usage_events
    LEFT JOIN providers ON providers.id = usage_events.provider_id
    ${usageWindow.where}
    GROUP BY usage_events.provider_id
    ORDER BY requests DESC
  `).all(...usageWindow.params).map((row) => ({
    ...row,
    requests: Number(row.requests || 0),
    successes: Number(row.successes || 0),
    failures: Number(row.failures || 0),
    units: Number(row.units || 0),
    averageLatencyMs: Math.round(Number(row.averageLatencyMs || 0)),
    successRate: rate(row.successes, row.requests),
  }))
  const byKey = db.prepare(`
    SELECT
      COALESCE(provider_keys.name, usage_events.key_id, 'unknown') AS name,
      usage_events.key_id AS keyId,
      COUNT(*) AS requests,
      COALESCE(SUM(usage_events.success), 0) AS successes,
      COUNT(*) - COALESCE(SUM(usage_events.success), 0) AS failures,
      COALESCE(SUM(usage_events.units), 0) AS units,
      COALESCE(AVG(usage_events.latency_ms), 0) AS averageLatencyMs
    FROM usage_events
    LEFT JOIN provider_keys ON provider_keys.id = usage_events.key_id
    ${usageWindow.where}
    GROUP BY usage_events.key_id
    ORDER BY requests DESC
    LIMIT 20
  `).all(...usageWindow.params).map((row) => ({
    ...row,
    requests: Number(row.requests || 0),
    successes: Number(row.successes || 0),
    failures: Number(row.failures || 0),
    units: Number(row.units || 0),
    averageLatencyMs: Math.round(Number(row.averageLatencyMs || 0)),
    successRate: rate(row.successes, row.requests),
  }))
  const byUser = db.prepare(`
    SELECT
      COALESCE(users.email, usage_events.user_id, 'unknown') AS email,
      usage_events.user_id AS userId,
      COUNT(*) AS requests,
      COALESCE(SUM(usage_events.success), 0) AS successes,
      COUNT(*) - COALESCE(SUM(usage_events.success), 0) AS failures,
      COALESCE(SUM(usage_events.units), 0) AS units,
      COALESCE(AVG(usage_events.latency_ms), 0) AS averageLatencyMs
    FROM usage_events
    LEFT JOIN users ON users.id = usage_events.user_id
    ${usageWindow.where}
    GROUP BY usage_events.user_id
    ORDER BY units DESC, requests DESC
    LIMIT 20
  `).all(...usageWindow.params).map((row) => ({
    ...row,
    requests: Number(row.requests || 0),
    successes: Number(row.successes || 0),
    failures: Number(row.failures || 0),
    units: Number(row.units || 0),
    averageLatencyMs: Math.round(Number(row.averageLatencyMs || 0)),
    successRate: rate(row.successes, row.requests),
  }))
  const statusBreakdown = db.prepare(`
    SELECT COALESCE(CAST(http_status AS TEXT), 'none') AS status, COUNT(*) AS count
    FROM usage_events
    ${usageWindow.where}
    GROUP BY COALESCE(CAST(http_status AS TEXT), 'none')
    ORDER BY count DESC, status ASC
    LIMIT 20
  `).all(...usageWindow.params)
  const errorBreakdown = safeErrorBreakdown(db.prepare(`
    SELECT error, COUNT(*) AS count
    FROM usage_events
    ${usageWindow.where ? `${usageWindow.where} AND` : 'WHERE'} error <> ''
    GROUP BY error
    ORDER BY count DESC, error ASC
    LIMIT 20
  `).all(...usageWindow.params))
  const recent = safeErrorRows(db.prepare(`
    SELECT
      usage_events.*,
      users.email AS userEmail,
      providers.name AS providerName,
      provider_keys.name AS keyName
    FROM usage_events
    LEFT JOIN users ON users.id = usage_events.user_id
    LEFT JOIN providers ON providers.id = usage_events.provider_id
    LEFT JOIN provider_keys ON provider_keys.id = usage_events.key_id
    ${usageWindow.where}
    ORDER BY usage_events.created_at DESC
    LIMIT 30
  `).all(...usageWindow.params))
  const gatewayJobs = db.prepare(`
    SELECT
      COUNT(*) AS totalJobs,
      COALESCE(SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END), 0) AS succeeded,
      COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS failed,
      COALESCE(SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END), 0) AS cancelled,
      COALESCE(SUM(CASE WHEN status = 'expired' THEN 1 ELSE 0 END), 0) AS expired,
      COALESCE(SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END), 0) AS queued,
      COALESCE(SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END), 0) AS running,
      COALESCE(SUM(units), 0) AS totalUnits,
      COALESCE(AVG(CASE
        WHEN finished_at IS NOT NULL THEN (julianday(finished_at) - julianday(queued_at)) * 86400000
        ELSE NULL
      END), 0) AS averageLatencyMs
    FROM gateway_jobs
    ${jobWindow.where}
  `).get(...jobWindow.params)
  const jobLatencies = db.prepare(`
    SELECT CAST((julianday(finished_at) - julianday(queued_at)) * 86400000 AS INTEGER) AS latency_ms
    FROM gateway_jobs
    ${jobWindow.where ? `${jobWindow.where} AND` : 'WHERE'} finished_at IS NOT NULL
    ORDER BY latency_ms ASC
  `).all(...jobWindow.params).map((row) => Number(row.latency_ms || 0))
  gatewayJobs.totalJobs = Number(gatewayJobs.totalJobs || 0)
  gatewayJobs.succeeded = Number(gatewayJobs.succeeded || 0)
  gatewayJobs.failed = Number(gatewayJobs.failed || 0)
  gatewayJobs.cancelled = Number(gatewayJobs.cancelled || 0)
  gatewayJobs.expired = Number(gatewayJobs.expired || 0)
  gatewayJobs.queued = Number(gatewayJobs.queued || 0)
  gatewayJobs.running = Number(gatewayJobs.running || 0)
  gatewayJobs.totalUnits = Number(gatewayJobs.totalUnits || 0)
  gatewayJobs.averageLatencyMs = Math.round(Number(gatewayJobs.averageLatencyMs || 0))
  gatewayJobs.p95LatencyMs = percentile(jobLatencies, 95)
  gatewayJobs.successRate = rate(gatewayJobs.succeeded, gatewayJobs.totalJobs)
  gatewayJobs.failureRate = rate(gatewayJobs.failed + gatewayJobs.cancelled + gatewayJobs.expired, gatewayJobs.totalJobs)
  const jobStatusBreakdown = db.prepare(`
    SELECT status, COUNT(*) AS count
    FROM gateway_jobs
    ${jobWindow.where}
    GROUP BY status
    ORDER BY count DESC, status ASC
  `).all(...jobWindow.params)
  const jobErrorBreakdown = safeErrorBreakdown(db.prepare(`
    SELECT error, COUNT(*) AS count
    FROM gateway_jobs
    ${jobWindow.where ? `${jobWindow.where} AND` : 'WHERE'} error <> ''
    GROUP BY error
    ORDER BY count DESC, error ASC
    LIMIT 20
  `).all(...jobWindow.params))
  const recentJobs = safeErrorRows(db.prepare(`
    SELECT
      gateway_jobs.*,
      users.email AS userEmail,
      providers.name AS providerName,
      provider_keys.name AS keyName
    FROM gateway_jobs
    LEFT JOIN users ON users.id = gateway_jobs.user_id
    LEFT JOIN providers ON providers.id = gateway_jobs.provider_id
    LEFT JOIN provider_keys ON provider_keys.id = gateway_jobs.key_id
    ${jobWindow.where}
    ORDER BY gateway_jobs.queued_at DESC
    LIMIT 30
  `).all(...jobWindow.params))
  const range = {
    key: window.range,
    from: window.since,
    to: windowEnd,
  }

  return {
    window,
    range,
    totals,
    upstreamAttempts: totals,
    jobs: gatewayJobs,
    gatewayJobs,
    byProvider,
    byKey,
    byUser,
    byStatus: statusBreakdown,
    statusBreakdown,
    byError: errorBreakdown,
    topErrors: errorBreakdown,
    errorBreakdown,
    jobStatusBreakdown,
    jobErrorBreakdown,
    recent,
    recentUsage: recent,
    recentJobs,
  }
}

async function handleAuth(req, res, url) {
  if (req.method === 'GET' && url.pathname === '/api/auth/me') {
    const user = getUserFromRequest(db, req)
    const gatewayGroups = user ? listAllowedGroupsForUser(db, user) : []
    const gatewayProfilesByGroup = Object.fromEntries(
      gatewayGroups.flatMap((group) => group.gatewayProfile ? [[group.id, group.gatewayProfile]] : []),
    )
    return sendJson(res, 200, {
      bootstrapRequired: !hasAdmin(db),
      user: userSessionResponse(user),
      oidc: getOidcConfig(db),
      gatewayProfile: getGatewayProfileHint(db),
      gatewayGroups,
      gatewayProfilesByGroup,
      defaultGatewayGroupId: user ? (user.role === 'admin' ? null : db.prepare('SELECT group_id FROM user_group_members WHERE user_id = ? AND is_default = 1 LIMIT 1').get(user.id)?.group_id || null) : null,
      promptTemplates: user ? listTemplates(db, user) : [],
    })
  }

  if (req.method === 'POST' && url.pathname === '/api/auth/bootstrap') {
    assertRateLimit(req, 'auth.bootstrap', { maxEnv: 'BOOTSTRAP_RATE_LIMIT_MAX' })
    const user = await bootstrapAdmin(db, await readJson(req))
    const token = createSession(db, user.id)
    writeAuditLog(db, user.id, 'auth.bootstrap', `user:${user.id}`)
    return sendJson(res, 200, { user: userSessionResponse(user) }, { 'set-cookie': sessionCookie(token) })
  }

  if (req.method === 'POST' && url.pathname === '/api/auth/login') {
    assertRateLimit(req, 'auth.login', { maxEnv: 'LOGIN_RATE_LIMIT_MAX' })
    const body = await readJson(req)
    const user = await authenticatePassword(db, body.email, body.password)
    const token = createSession(db, user.id)
    writeAuditLog(db, user.id, 'auth.login', `user:${user.id}`)
    return sendJson(res, 200, { user: userSessionResponse(user) }, { 'set-cookie': sessionCookie(token) })
  }

  if (req.method === 'POST' && url.pathname === '/api/auth/register') {
    assertRateLimit(req, 'auth.register', { maxEnv: 'REGISTER_RATE_LIMIT_MAX' })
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
    assertRateLimit(req, 'auth.oidc.start', { maxEnv: 'OIDC_START_RATE_LIMIT_MAX' })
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
  if (req.method === 'POST' && parts[0] === 'providers' && parts[1] && parts[2] === 'keys' && parts.length === 3) {
    const key = createProviderKey(db, parts[1], await readJson(req))
    if (!key) throw new HttpError(404, 'Provider not found')
    writeAuditLog(db, actor.id, 'provider_key.create', `provider:${parts[1]}`)
    return sendJson(res, 201, { key })
  }
  if (req.method === 'POST' && parts[0] === 'providers' && parts[1] && parts[2] === 'keys' && parts[3] === 'batch' && parts.length === 4) {
    const keys = createProviderKeysBatch(db, parts[1], await readJson(req))
    if (!keys.length) throw new HttpError(404, 'Provider not found')
    writeAuditLog(db, actor.id, 'provider_key.batch_create', `provider:${parts[1]}`, { count: keys.length })
    return sendJson(res, 201, { keys })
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

  if (req.method === 'GET' && parts[0] === 'users' && parts.length === 1) {
    return sendJson(res, 200, { users: listUsers(db) })
  }
  if (req.method === 'PUT' && parts[0] === 'users' && parts[1] && parts[2] === 'groups' && parts.length === 3) {
    const body = await readJson(req)
    const user = setUserGroups(db, parts[1], body.groupIds || [], body.defaultGroupId || null)
    writeAuditLog(db, actor.id, 'user.groups.update', `user:${parts[1]}`)
    return sendJson(res, 200, { user })
  }
  if (req.method === 'PUT' && parts[0] === 'users' && parts[1] && parts.length === 2) {
    const user = updateOrdinaryUser(db, parts[1], await readJson(req))
    writeAuditLog(db, actor.id, 'user.update', `user:${parts[1]}`)
    return sendJson(res, 200, { user })
  }

  if (req.method === 'GET' && parts[0] === 'groups' && parts.length === 1) {
    return sendJson(res, 200, { groups: listGroups(db) })
  }
  if (req.method === 'POST' && parts[0] === 'groups' && parts.length === 1) {
    const group = createGroup(db, await readJson(req))
    writeAuditLog(db, actor.id, 'group.create', `group:${group.id}`)
    return sendJson(res, 201, { group })
  }
  if (req.method === 'PUT' && parts[0] === 'groups' && parts[1] && parts.length === 2) {
    const group = updateGroup(db, parts[1], await readJson(req))
    if (!group) throw new HttpError(404, 'Group not found')
    writeAuditLog(db, actor.id, 'group.update', `group:${parts[1]}`)
    return sendJson(res, 200, { group })
  }
  if (req.method === 'DELETE' && parts[0] === 'groups' && parts[1] && parts.length === 2) {
    if (!deleteGroup(db, parts[1])) throw new HttpError(404, 'Group not found')
    writeAuditLog(db, actor.id, 'group.delete', `group:${parts[1]}`)
    return sendJson(res, 200, { ok: true })
  }
  if (req.method === 'GET' && parts[0] === 'default-groups' && parts.length === 1) {
    return sendJson(res, 200, { groupIds: getDefaultRegistrationGroupIds(db) })
  }
  if (req.method === 'PUT' && parts[0] === 'default-groups' && parts.length === 1) {
    const body = await readJson(req)
    const groupIds = setDefaultRegistrationGroupIds(db, body.groupIds || [])
    writeAuditLog(db, actor.id, 'groups.default_registration.update', 'managed_settings')
    return sendJson(res, 200, { groupIds })
  }

  if (req.method === 'GET' && parts[0] === 'templates' && parts.length === 1) {
    return sendJson(res, 200, { templates: listTemplates(db, actor, { includeDisabled: true, scope: 'shared' }) })
  }
  if (req.method === 'POST' && parts[0] === 'templates' && parts.length === 1) {
    const template = createTemplate(db, await readJson(req), actor, 'shared')
    writeAuditLog(db, actor.id, 'template.shared.create', `template:${template.id}`)
    return sendJson(res, 201, { template })
  }
  if (req.method === 'PUT' && parts[0] === 'templates' && parts[1] && parts.length === 2) {
    const template = updateTemplate(db, parts[1], await readJson(req), actor, { admin: true, scope: 'shared' })
    if (!template) throw new HttpError(404, 'Template not found')
    writeAuditLog(db, actor.id, 'template.shared.update', `template:${parts[1]}`)
    return sendJson(res, 200, { template })
  }
  if (req.method === 'DELETE' && parts[0] === 'templates' && parts[1] && parts.length === 2) {
    if (!deleteTemplate(db, parts[1], actor, { admin: true, scope: 'shared' })) throw new HttpError(404, 'Template not found')
    writeAuditLog(db, actor.id, 'template.shared.delete', `template:${parts[1]}`)
    return sendJson(res, 200, { ok: true })
  }

  if (req.method === 'GET' && parts[0] === 'tasks' && parts.length === 1) {
    return sendJson(res, 200, { tasks: listGenerationTasks(db, taskFiltersFromSearch(url.searchParams)) })
  }
  if (req.method === 'DELETE' && parts[0] === 'tasks' && parts[1] && parts.length === 2) {
    if (!softDeleteGenerationTask(db, parts[1], actor, { admin: true })) throw new HttpError(404, 'Task not found')
    writeAuditLog(db, actor.id, 'generation_task.admin_delete', `task:${parts[1]}`)
    return sendJson(res, 200, { ok: true })
  }
  if (req.method === 'GET' && parts[0] === 'storage' && parts.length === 1) {
    return sendJson(res, 200, { storage: getManagedStorageSummary(db) })
  }

  if (req.method === 'GET' && parts[0] === 'announcements' && parts.length === 1) {
    return sendJson(res, 200, { announcements: listAnnouncements(db, { admin: true, userId: actor.id }) })
  }
  if (req.method === 'POST' && parts[0] === 'announcements' && parts.length === 1) {
    const announcement = createAnnouncement(db, await readJson(req), actor.id)
    writeAuditLog(db, actor.id, 'announcement.create', `announcement:${announcement.id}`)
    return sendJson(res, 201, { announcement })
  }
  if (req.method === 'PUT' && parts[0] === 'announcements' && parts[1] && parts.length === 2) {
    const announcement = updateAnnouncement(db, parts[1], await readJson(req))
    if (!announcement) throw new HttpError(404, 'Announcement not found')
    writeAuditLog(db, actor.id, 'announcement.update', `announcement:${parts[1]}`)
    return sendJson(res, 200, { announcement })
  }
  if (req.method === 'DELETE' && parts[0] === 'announcements' && parts[1] && parts.length === 2) {
    if (!deleteAnnouncement(db, parts[1])) throw new HttpError(404, 'Announcement not found')
    writeAuditLog(db, actor.id, 'announcement.delete', `announcement:${parts[1]}`)
    return sendJson(res, 200, { ok: true })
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
    return sendJson(res, 200, { stats: adminStats(url.searchParams) })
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

async function handleTemplates(req, res, url) {
  const user = requireUser(req)
  const parts = url.pathname.split('/').filter(Boolean).slice(1)
  if (req.method === 'GET' && parts.length === 1) {
    return sendJson(res, 200, { templates: listTemplates(db, user) })
  }
  if (req.method === 'POST' && parts.length === 1) {
    const template = createTemplate(db, await readJson(req), user, 'user')
    writeAuditLog(db, user.id, 'template.user.create', `template:${template.id}`)
    return sendJson(res, 201, { template })
  }
  if (req.method === 'PUT' && parts[1] && parts.length === 2) {
    const template = updateTemplate(db, parts[1], await readJson(req), user)
    if (!template) throw new HttpError(404, 'Template not found')
    writeAuditLog(db, user.id, 'template.user.update', `template:${parts[1]}`)
    return sendJson(res, 200, { template })
  }
  if (req.method === 'DELETE' && parts[1] && parts.length === 2) {
    if (!deleteTemplate(db, parts[1], user)) throw new HttpError(404, 'Template not found')
    writeAuditLog(db, user.id, 'template.user.delete', `template:${parts[1]}`)
    return sendJson(res, 200, { ok: true })
  }
  throw new HttpError(404, 'Template endpoint not found')
}

async function handleTasks(req, res, url) {
  const user = requireUser(req)
  const parts = url.pathname.split('/').filter(Boolean).slice(1)
  if (req.method === 'GET' && parts.length === 1) {
    return sendJson(res, 200, { tasks: listGenerationTasks(db, taskFiltersFromSearch(url.searchParams, { userId: user.id })) })
  }
  if (req.method === 'GET' && parts[1] && parts.length === 2) {
    const task = getGenerationTask(db, parts[1], { userId: user.id })
    if (!task) throw new HttpError(404, 'Task not found')
    return sendJson(res, 200, { task })
  }
  if (req.method === 'POST' && parts.length === 1) {
    const task = createGenerationTask(db, user, await readJson(req))
    writeAuditLog(db, user.id, 'generation_task.create', `task:${task.id}`)
    return sendJson(res, 201, { task })
  }
  if (req.method === 'PUT' && parts[1] && parts.length === 2) {
    const task = updateGenerationTask(db, parts[1], user, await readJson(req))
    if (!task) throw new HttpError(404, 'Task not found')
    writeAuditLog(db, user.id, 'generation_task.update', `task:${parts[1]}`)
    return sendJson(res, 200, { task })
  }
  if (req.method === 'DELETE' && parts[1] && parts.length === 2) {
    if (!softDeleteGenerationTask(db, parts[1], user)) throw new HttpError(404, 'Task not found')
    writeAuditLog(db, user.id, 'generation_task.delete', `task:${parts[1]}`)
    return sendJson(res, 200, { ok: true })
  }
  throw new HttpError(404, 'Task endpoint not found')
}

async function handleAnnouncements(req, res, url) {
  const user = requireUser(req)
  const parts = url.pathname.split('/').filter(Boolean).slice(1)
  if (req.method === 'GET' && parts.length === 1) {
    return sendJson(res, 200, { announcements: listAnnouncements(db, { userId: user.id }) })
  }
  if (req.method === 'POST' && parts[1] && parts[2] === 'dismiss' && parts.length === 3) {
    const announcement = dismissAnnouncement(db, parts[1], user.id)
    if (!announcement) throw new HttpError(404, 'Announcement not found')
    writeAuditLog(db, user.id, 'announcement.dismiss', `announcement:${parts[1]}`)
    return sendJson(res, 200, { announcement })
  }
  throw new HttpError(404, 'Announcement endpoint not found')
}

async function handleGateway(req, res, url) {
  if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed')
  const user = requireUser(req)
  assertRateLimit(req, `gateway.${user.id}`, {
    maxEnv: 'GATEWAY_RATE_LIMIT_MAX',
    windowEnv: 'GATEWAY_RATE_LIMIT_WINDOW_MS',
    identity: user.id,
  })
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
  const basename = filePath.split(/[\\/]/).pop()
  const cacheControl = basename === 'index.html' || basename === 'sw.js'
    ? 'no-cache, no-store, must-revalidate'
    : 'public, max-age=31536000, immutable'
  res.writeHead(200, {
    ...securityHeaders(),
    'content-type': mimeTypes[extname(filePath)] || 'application/octet-stream',
    'content-length': stat.size,
    'cache-control': cacheControl,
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
    if (url.pathname.startsWith('/api/templates')) return await handleTemplates(req, res, url)
    if (url.pathname.startsWith('/api/tasks')) return await handleTasks(req, res, url)
    if (url.pathname.startsWith('/api/announcements')) return await handleAnnouncements(req, res, url)
    if (url.pathname.startsWith('/api/gateway/v1/')) return await handleGateway(req, res, url)
    if (url.pathname.startsWith('/api/')) throw new HttpError(404, 'API endpoint not found')
    return serveStatic(req, res, url)
  } catch (error) {
    const status = error.status || 500
    const message = status >= 500 ? 'Internal server error' : error.message
    if (status >= 500) console.error(error)
    return sendJson(res, status, { error: message }, error.retryAfter ? { 'retry-after': String(error.retryAfter) } : {})
  }
}

const server = createServer((req, res) => {
  void handleRequest(req, res)
})

const port = Number(process.env.PORT || 8787)
const host = process.env.HOST || '0.0.0.0'
server.listen(port, host, () => {
  console.log(`Managed Image Gateway Studio server listening on http://${host}:${port}`)
})
