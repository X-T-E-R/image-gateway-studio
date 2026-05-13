import { randomUUID } from 'node:crypto'
import {
  estimateUnits,
  isRetryableStatus,
  nowIso,
  requestModeForGatewayPath,
  sortProvidersForRouting,
  withJsonModelOverride,
} from './core.mjs'
import {
  cleanExpiredRouteLocks,
  createGatewayJob,
  expireStaleGatewayJobs,
  finishGatewayJob,
  getGatewayQueueSettings,
  getRouteCapacitySnapshot,
  getRoutingProviders,
  markGatewayJobRunning,
  normalizePositiveInt,
  touchGatewayJob,
} from './db.mjs'

const QUEUE_POLL_MS = 25
const QUEUE_HEARTBEAT_MS = 1000
const ROUTE_LEASE_GRACE_MS = 30_000
const QUEUE_STALE_SECONDS = normalizePositiveInt(process.env.GATEWAY_QUEUE_STALE_SECONDS, 15 * 60, 24 * 60 * 60)
const QUEUE_WAIT_TIMEOUT_MS = normalizePositiveInt(process.env.GATEWAY_QUEUE_WAIT_TIMEOUT_SECONDS, 15 * 60, 24 * 60 * 60) * 1000

const BLOCKED_FORWARD_HEADERS = new Set([
  'host',
  'connection',
  'content-length',
  'cookie',
  'authorization',
  'origin',
  'referer',
])

function responseHeaders(upstreamHeaders) {
  const headers = {}
  for (const [key, value] of upstreamHeaders.entries()) {
    const lower = key.toLowerCase()
    if (
      lower === 'content-encoding' ||
      lower === 'transfer-encoding' ||
      lower === 'connection' ||
      lower === 'content-length' ||
      lower === 'set-cookie'
    ) continue
    headers[key] = value
  }
  return headers
}

function buildUpstreamUrl(provider, gatewayPath) {
  const base = String(provider.baseUrl || '').replace(/\/+$/, '')
  return `${base}/${gatewayPath.replace(/^\/+/, '')}`
}

function forwardHeaders(req, contentType) {
  const headers = {}
  for (const [key, value] of Object.entries(req.headers)) {
    if (BLOCKED_FORWARD_HEADERS.has(key.toLowerCase())) continue
    if (Array.isArray(value)) headers[key] = value.join(', ')
    else if (value != null) headers[key] = value
  }
  headers.authorization = ''
  if (contentType) headers['content-type'] = contentType
  return headers
}

export function reserveQuota(db, userId, units) {
  const user = db.prepare('SELECT id, quota_limit, quota_used FROM users WHERE id = ?').get(userId)
  if (!user) {
    const err = new Error('User not found')
    err.status = 404
    throw err
  }
  if (user.quota_limit != null && Number(user.quota_used) + units > Number(user.quota_limit)) {
    const err = new Error('Quota exceeded')
    err.status = 402
    throw err
  }
  db.prepare('UPDATE users SET quota_used = quota_used + ?, updated_at = ? WHERE id = ?').run(units, nowIso(), userId)
}

export function refundQuota(db, userId, units) {
  db.prepare(`
    UPDATE users
    SET quota_used = CASE WHEN quota_used - ? < 0 THEN 0 ELSE quota_used - ? END,
        updated_at = ?
    WHERE id = ?
  `).run(units, units, nowIso(), userId)
}

function logUsage(db, event) {
  db.prepare(`
    INSERT INTO usage_events (
      id, user_id, provider_id, key_id, model, path, http_status, success,
      units, latency_ms, error, created_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    randomUUID(),
    event.userId || null,
    event.providerId || null,
    event.keyId || null,
    event.model || '',
    event.path || '',
    event.httpStatus ?? null,
    event.success ? 1 : 0,
    event.units || 0,
    event.latencyMs || 0,
    String(event.error || '').slice(0, 1000),
    nowIso(),
  )
}

function markKeyAttempt(db, keyId, success) {
  db.prepare(`
    UPDATE provider_keys
    SET request_count = request_count + 1,
        failure_count = failure_count + ?,
        last_used_at = ?,
        updated_at = ?
    WHERE id = ?
  `).run(success ? 0 : 1, nowIso(), nowIso(), keyId)
}

function updateRouteState(db, providerId, keyId) {
  db.prepare(`
    INSERT INTO route_state (provider_id, last_key_id, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(provider_id) DO UPDATE SET
      last_key_id = excluded.last_key_id,
      updated_at = excluded.updated_at
  `).run(providerId, keyId, nowIso())
}

function sleep(ms, signal) {
  if (signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => {
      clearTimeout(timer)
      resolve()
    }, { once: true })
  })
}

function httpError(status, message, jobStatus = 'failed') {
  const error = new Error(message)
  error.status = status
  error.jobStatus = jobStatus
  return error
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw httpError(499, 'Gateway request was cancelled', 'cancelled')
}

function activeRouteCount(db, whereSql = '', params = []) {
  const row = db.prepare(`
    SELECT COUNT(*) AS count
    FROM route_locks
    WHERE expires_at > ?
    ${whereSql}
  `).get(nowIso(), ...params)
  return Number(row?.count || 0)
}

function keyCapacity(key) {
  return normalizePositiveInt(key.maxConcurrentRequests ?? key.max_concurrent_requests ?? 1, 1)
}

function providerCapacity(provider, keys) {
  const keySlots = keys.reduce((total, key) => total + keyCapacity(key), 0)
  if (keySlots <= 0) return 0
  const providerMax = provider.maxConcurrentRequests ?? provider.max_concurrent_requests
  if (providerMax == null) return keySlots
  return Math.min(normalizePositiveInt(providerMax, 1), keySlots)
}

function orderedRoundRobinKeys(keys, lastKeyId, excludedKeyIds) {
  const enabledKeys = [...keys]
    .filter((key) => key.enabled !== false && key.secret && !excludedKeyIds.has(String(key.id)))
    .sort((a, b) => String(a.id).localeCompare(String(b.id)))
  if (!enabledKeys.length) return []
  const lastIndex = enabledKeys.findIndex((key) => String(key.id) === String(lastKeyId))
  const start = (lastIndex + 1 + enabledKeys.length) % enabledKeys.length
  return [...enabledKeys.slice(start), ...enabledKeys.slice(0, start)]
}

function hasEarlierQueuedJob(db, job) {
  const row = db.prepare(`
    SELECT COUNT(*) AS count
    FROM gateway_jobs
    WHERE status = 'queued'
      AND id <> ?
      AND (queued_at < ? OR (queued_at = ? AND id < ?))
  `).get(job.id, job.queued_at, job.queued_at, job.id)
  return Number(row?.count || 0) > 0
}

function effectiveGlobalCapacity(db) {
  const settings = getGatewayQueueSettings(db)
  const snapshot = getRouteCapacitySnapshot(db)
  if (snapshot.autoCapacity <= 0) return { capacity: 0, active: snapshot.active }
  return {
    capacity: settings.concurrency > 0 ? Math.min(settings.concurrency, snapshot.autoCapacity) : snapshot.autoCapacity,
    active: snapshot.active,
  }
}

function reserveRouteSlot(db, jobId, requestMode, excludedKeyIds, options = {}) {
  db.exec('BEGIN IMMEDIATE;')
  try {
    cleanExpiredRouteLocks(db)
    expireStaleGatewayJobs(db, options.staleSeconds || QUEUE_STALE_SECONDS)
    const job = db.prepare('SELECT * FROM gateway_jobs WHERE id = ?').get(jobId)
    if (!job) {
      db.exec('ROLLBACK;')
      return { state: 'no_job' }
    }
    if (options.enforceFifo && hasEarlierQueuedJob(db, job)) {
      db.exec('ROLLBACK;')
      return { state: 'wait' }
    }

    const global = effectiveGlobalCapacity(db)
    if (global.capacity <= 0) {
      db.exec('ROLLBACK;')
      return { state: 'no_routes' }
    }
    if (global.active >= global.capacity) {
      db.exec('ROLLBACK;')
      return { state: 'wait' }
    }

    let eligibleKeyCount = 0
    const providers = sortProvidersForRouting(getRoutingProviders(db), requestMode)
    for (const provider of providers) {
      const providerKeys = (provider.keys || []).filter((key) => key.enabled !== false && key.secret)
      const providerCap = providerCapacity(provider, providerKeys)
      if (providerCap <= 0) continue
      const state = db.prepare('SELECT last_key_id FROM route_state WHERE provider_id = ?').get(provider.id)
      const orderedKeys = orderedRoundRobinKeys(providerKeys, state?.last_key_id, excludedKeyIds)
      eligibleKeyCount += orderedKeys.length
      const providerActive = activeRouteCount(db, 'AND provider_id = ?', [provider.id])
      if (providerActive >= providerCap) continue

      for (const key of orderedKeys) {
        const cap = keyCapacity(key)
        const active = activeRouteCount(db, 'AND provider_id = ? AND key_id = ?', [provider.id, key.id])
        if (active >= cap) continue

        const leaseId = randomUUID()
        const createdAt = nowIso()
        const timeoutSeconds = normalizePositiveInt(provider.timeout ?? 600, 600, 3600)
        const expiresAt = new Date(Date.now() + timeoutSeconds * 1000 + ROUTE_LEASE_GRACE_MS).toISOString()
        db.prepare(`
          INSERT INTO route_locks (id, provider_id, key_id, job_id, expires_at, created_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(leaseId, provider.id, key.id, jobId, expiresAt, createdAt)
        updateRouteState(db, provider.id, key.id)
        const updatedJob = markGatewayJobRunning(db, jobId, { provider, key })
        db.exec('COMMIT;')
        return { state: 'reserved', provider, key, leaseId, job: updatedJob }
      }
    }

    db.exec('ROLLBACK;')
    return { state: eligibleKeyCount > 0 ? 'wait' : 'no_routes' }
  } catch (error) {
    try {
      db.exec('ROLLBACK;')
    } catch {
      // Ignore rollback failures so the original error is preserved.
    }
    throw error
  }
}

async function waitForRouteSlot(db, jobId, requestMode, excludedKeyIds, options = {}) {
  const startedAt = Date.now()
  let lastHeartbeatAt = 0
  while (true) {
    if (options.signal?.aborted) return { state: 'cancelled' }
    if (Date.now() - startedAt > (options.queueWaitTimeoutMs || QUEUE_WAIT_TIMEOUT_MS)) {
      return { state: 'expired' }
    }
    if (Date.now() - lastHeartbeatAt >= QUEUE_HEARTBEAT_MS) {
      touchGatewayJob(db, jobId)
      lastHeartbeatAt = Date.now()
    }
    const result = reserveRouteSlot(db, jobId, requestMode, excludedKeyIds, options)
    if (result.state === 'reserved') return result
    if (result.state === 'no_routes' || result.state === 'no_job') return result
    await sleep(QUEUE_POLL_MS, options.signal)
  }
}

function releaseRouteLease(db, leaseId) {
  if (!leaseId) return
  db.prepare('DELETE FROM route_locks WHERE id = ?').run(leaseId)
}

async function fetchWithProviderTimeout(url, init, provider, requestSignal) {
  throwIfAborted(requestSignal)
  const timeoutSeconds = normalizePositiveInt(provider.timeout ?? 600, 600, 3600)
  const controller = new AbortController()
  const abortFromRequest = () => controller.abort(requestSignal?.reason)
  const timeout = setTimeout(() => controller.abort(), timeoutSeconds * 1000)
  requestSignal?.addEventListener('abort', abortFromRequest, { once: true })
  try {
    return await fetch(url, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timeout)
    requestSignal?.removeEventListener('abort', abortFromRequest)
  }
}

export async function proxyGatewayRequest(db, req, bodyBuffer, user, gatewayPath, options = {}) {
  const requestMode = requestModeForGatewayPath(gatewayPath)
  if (!requestMode) {
    const err = new Error('Unsupported gateway path')
    err.status = 404
    throw err
  }

  const contentType = req.headers['content-type'] || ''
  const units = estimateUnits(contentType, bodyBuffer)
  reserveQuota(db, user.id, units)
  const queueSettings = getGatewayQueueSettings(db)
  const job = createGatewayJob(db, {
    userId: user.id,
    path: gatewayPath,
    requestMode,
    units,
    maxAttempts: queueSettings.maxAttempts,
  })

  const excluded = new Set()
  let lastFailure = null
  let refunded = false

  try {
    while (true) {
      throwIfAborted(options.signal)
      const currentJob = db.prepare('SELECT * FROM gateway_jobs WHERE id = ?').get(job.id)
      if (currentJob && Number(currentJob.attempts || 0) >= Number(currentJob.max_attempts || queueSettings.maxAttempts)) break

      const route = await waitForRouteSlot(db, job.id, requestMode, excluded, {
        enforceFifo: !currentJob || currentJob.status === 'queued',
        signal: options.signal,
        queueWaitTimeoutMs: options.queueWaitTimeoutMs,
        staleSeconds: options.staleSeconds,
      })
      if (!route || route.state === 'no_routes' || route.state === 'no_job') break
      if (route.state === 'cancelled') throw httpError(499, 'Gateway request was cancelled', 'cancelled')
      if (route.state === 'expired') throw httpError(503, 'Gateway queue wait timed out', 'expired')

      const { provider, key, leaseId } = route
      excluded.add(String(key.id))
      throwIfAborted(options.signal)

      const upstreamUrl = buildUpstreamUrl(provider, gatewayPath)
      const bodyWithModel = withJsonModelOverride(contentType, bodyBuffer, provider.model)
      const headers = forwardHeaders(req, bodyWithModel.contentType)
      headers.authorization = `Bearer ${key.secret}`

      const startedAt = Date.now()
      let upstreamResponse
      let payload
      try {
        upstreamResponse = await fetchWithProviderTimeout(upstreamUrl, {
          method: req.method,
          headers,
          body: bodyWithModel.body,
        }, provider, options.signal)
        payload = Buffer.from(await upstreamResponse.arrayBuffer())
      } catch (error) {
        const latencyMs = Date.now() - startedAt
        releaseRouteLease(db, leaseId)
        if (options.signal?.aborted) throw httpError(499, 'Gateway request was cancelled', 'cancelled')
        markKeyAttempt(db, key.id, false)
        logUsage(db, {
          userId: user.id,
          providerId: provider.id,
          keyId: key.id,
          model: provider.model,
          path: gatewayPath,
          success: false,
          units: 0,
          latencyMs,
          error: error instanceof Error ? error.message : String(error),
        })
        const isAbort = error instanceof Error && error.name === 'AbortError'
        lastFailure = {
          status: isAbort ? 504 : 502,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify({ error: isAbort ? 'Upstream request timed out' : 'Upstream request failed' })),
        }
        continue
      }

      const latencyMs = Date.now() - startedAt
      const ok = upstreamResponse.ok
      releaseRouteLease(db, leaseId)
      markKeyAttempt(db, key.id, ok)
      logUsage(db, {
        userId: user.id,
        providerId: provider.id,
        keyId: key.id,
        model: provider.model,
        path: gatewayPath,
        httpStatus: upstreamResponse.status,
        success: ok,
        units: ok ? units : 0,
        latencyMs,
        error: ok ? '' : payload.toString('utf8').slice(0, 1000),
      })

      if (ok || !isRetryableStatus(upstreamResponse.status)) {
        finishGatewayJob(db, job.id, {
          status: ok ? 'succeeded' : 'failed',
          httpStatus: upstreamResponse.status,
          error: ok ? '' : payload.toString('utf8').slice(0, 1000),
        })
        if (!ok) {
          refundQuota(db, user.id, units)
          refunded = true
        }
        return {
          status: upstreamResponse.status,
          headers: responseHeaders(upstreamResponse.headers),
          body: payload,
        }
      }

      lastFailure = {
        status: upstreamResponse.status,
        headers: responseHeaders(upstreamResponse.headers),
        body: payload,
      }
    }

    refundQuota(db, user.id, units)
    refunded = true
    finishGatewayJob(db, job.id, {
      status: 'failed',
      httpStatus: lastFailure?.status,
      error: lastFailure ? lastFailure.body.toString('utf8').slice(0, 1000) : 'No enabled provider keys are available',
    })
    if (lastFailure) return lastFailure
    const err = new Error('No enabled provider keys are available')
    err.status = 503
    throw err
  } catch (error) {
    if (!refunded) refundQuota(db, user.id, units)
    finishGatewayJob(db, job.id, {
      status: error.jobStatus || 'failed',
      httpStatus: error.status,
      error: error instanceof Error ? error.message : String(error),
    })
    throw error
  }
}
