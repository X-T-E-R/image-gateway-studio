import { randomUUID } from 'node:crypto'
import {
  estimateUnits,
  isRetryableStatus,
  nowIso,
  requestModeForGatewayPath,
  sanitizePersistedError,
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
  resolveGatewayGroupForUser,
  touchGatewayJob,
} from './db.mjs'
import {
  createGatewayRequestId,
  gatewayDebugLog,
  gatewayElapsedMs,
  safeErrorFields,
  safeProviderFields,
} from './gatewayDiagnostics.mjs'

const QUEUE_POLL_MS = 25
const QUEUE_HEARTBEAT_MS = 1000
const ROUTE_LEASE_GRACE_MS = 30_000
const QUEUE_STALE_SECONDS = normalizePositiveInt(process.env.GATEWAY_QUEUE_STALE_SECONDS, 15 * 60, 24 * 60 * 60)
const QUEUE_WAIT_TIMEOUT_MS = normalizePositiveInt(process.env.GATEWAY_QUEUE_WAIT_TIMEOUT_SECONDS, 15 * 60, 24 * 60 * 60) * 1000
const UPSTREAM_IDLE_DISCONNECT_MIN_MS = 55_000
const UPSTREAM_IDLE_DISCONNECT_MAX_MS = 75_000
const UPSTREAM_IDLE_DISCONNECT_HINT_CODE = 'upstream_idle_disconnect_suspected'
const UPSTREAM_IDLE_DISCONNECT_HINT = '上游连接在约 60 秒无响应后断开，疑似网络/CDN/反向代理空闲超时。请稍后重试，并把 requestId 提供给管理员排查；长耗时生成建议改用 Responses SSE 通道、绕过会断开的代理，或调整上游代理的 idle/read timeout。'
const SIZE_PROMPT_SUFFIX_PREFIX = 'Output size instruction: use size'

function headersWithRequestId(headers, requestId) {
  return {
    ...headers,
    'x-gateway-request-id': requestId,
  }
}

function abortSourceFromSignal(signal) {
  if (!signal?.aborted) return ''
  const reason = signal.reason
  if (reason && typeof reason === 'object' && 'abortSource' in reason) return reason.abortSource
  return 'caller_aborted'
}

function classifyUpstreamError(error, requestSignal) {
  const abortSource = error?.gatewayAbortSource || abortSourceFromSignal(requestSignal)
  if (abortSource) return abortSource
  if (error instanceof Error && error.name === 'AbortError') return 'upstream_abort'
  return 'upstream_fetch_error'
}

function upstreamDisconnectHintCode({ abortSource, forcedResponsesStream, headerReceived, latencyMs }) {
  if (abortSource !== 'upstream_fetch_error') return ''
  if (forcedResponsesStream || headerReceived) return ''
  if (latencyMs < UPSTREAM_IDLE_DISCONNECT_MIN_MS || latencyMs > UPSTREAM_IDLE_DISCONNECT_MAX_MS) return ''
  return UPSTREAM_IDLE_DISCONNECT_HINT_CODE
}

function upstreamFailureBody({ error, code, requestId, hint }) {
  const body = { error, code, requestId }
  if (hint) body.hint = hint
  return Buffer.from(JSON.stringify(body))
}

function shouldLogRouteWait(options, waitReason) {
  const now = Date.now()
  const last = options._lastRouteWaitLog || {}
  if (last.waitReason === waitReason && now - Number(last.at || 0) < 1000) return false
  options._lastRouteWaitLog = { waitReason, at: now }
  return true
}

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

function buildUpstreamHeaders(contentType) {
  const headers = {}
  headers.authorization = ''
  if (contentType) headers['content-type'] = contentType
  return headers
}

function setHeaderCaseInsensitive(headers, name, value) {
  const lowerName = name.toLowerCase()
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lowerName) delete headers[key]
  }
  headers[name] = value
}

function setHeaderCaseInsensitiveIfAbsent(headers, name, value) {
  const lowerName = name.toLowerCase()
  if (Object.keys(headers).some((key) => key.toLowerCase() === lowerName)) return
  headers[name] = value
}

function isJsonContentType(contentType) {
  return String(contentType || '').toLowerCase().includes('application/json')
}

function isEventStreamContentType(contentType) {
  const normalized = String(contentType || '').toLowerCase()
  return normalized.includes('event-stream')
}

function gcd(a, b) {
  let x = Math.abs(Math.trunc(a))
  let y = Math.abs(Math.trunc(b))
  while (y) {
    const next = x % y
    x = y
    y = next
  }
  return x || 1
}

export function deriveAspectRatio(size) {
  const text = String(size || '').trim()
  const match = text.match(/^(\d+)\s*x\s*(\d+)$/i)
  if (!match) return 'auto'
  const width = Number(match[1])
  const height = Number(match[2])
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return 'auto'
  const divisor = gcd(width, height)
  return `${width / divisor}:${height / divisor}`
}

function sizePromptSuffix(size) {
  const normalizedSize = String(size || '').trim() || 'auto'
  return `\n\n${SIZE_PROMPT_SUFFIX_PREFIX} ${normalizedSize} and aspect ratio ${deriveAspectRatio(normalizedSize)}.`
}

function appendToPromptText(prompt, size) {
  const text = String(prompt || '')
  const suffix = sizePromptSuffix(size)
  return text.includes(SIZE_PROMPT_SUFFIX_PREFIX) ? text : `${text}${suffix}`
}

function appendPromptInstructionToResponses(payload, size) {
  if (typeof payload.input === 'string') {
    payload.input = appendToPromptText(payload.input, size)
    return
  }
  if (Array.isArray(payload.input)) {
    for (const message of payload.input) {
      if (!message || typeof message !== 'object') continue
      if (typeof message.content === 'string') {
        message.content = appendToPromptText(message.content, size)
        return
      }
      if (Array.isArray(message.content)) {
        for (const item of message.content) {
          if (!item || typeof item !== 'object') continue
          if ((item.type === 'input_text' || item.type === 'text') && typeof item.text === 'string') {
            item.text = appendToPromptText(item.text, size)
            return
          }
        }
      }
    }
  }
  payload.input = [
    ...(Array.isArray(payload.input) ? payload.input : []),
    { role: 'user', content: [{ type: 'input_text', text: sizePromptSuffix(size).trim() }] },
  ]
}

function appendPromptInstructionToJson(gatewayPath, bodyWithModel) {
  if (!isJsonContentType(bodyWithModel.contentType)) return bodyWithModel
  let payload
  try {
    payload = JSON.parse(Buffer.from(bodyWithModel.body).toString('utf8'))
  } catch {
    return bodyWithModel
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return bodyWithModel

  if (gatewayPath === 'images/generations' || gatewayPath === 'images/edits') {
    payload.prompt = appendToPromptText(payload.prompt, payload.size)
  } else if (gatewayPath === 'responses') {
    const imageTool = Array.isArray(payload.tools)
      ? payload.tools.find((tool) => tool && typeof tool === 'object' && tool.type === 'image_generation')
      : null
    appendPromptInstructionToResponses(payload, imageTool?.size || payload.size)
  }
  return { ...bodyWithModel, body: Buffer.from(JSON.stringify(payload)), contentType: 'application/json' }
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function findMultipartFieldRange(text, name) {
  const dispositionMatch = new RegExp(
    `Content-Disposition:[^\\r\\n]*name="${escapeRegExp(name)}"[^\\r\\n]*`,
    'i',
  ).exec(text)
  if (!dispositionMatch) return null
  const crlfHeaderEnd = text.indexOf('\r\n\r\n', dispositionMatch.index)
  const lfHeaderEnd = text.indexOf('\n\n', dispositionMatch.index)
  const usesCrlf = crlfHeaderEnd >= 0 && (lfHeaderEnd < 0 || crlfHeaderEnd <= lfHeaderEnd)
  const headerEnd = usesCrlf ? crlfHeaderEnd : lfHeaderEnd
  if (headerEnd < 0) return null
  const valueStart = headerEnd + (usesCrlf ? 4 : 2)
  const valueEndMatch = /\r?\n--/.exec(text.slice(valueStart))
  if (!valueEndMatch) return null
  const valueEnd = valueStart + valueEndMatch.index
  return {
    start: valueStart,
    end: valueEnd,
    value: text.slice(valueStart, valueEnd),
  }
}

function readMultipartField(text, name) {
  return findMultipartFieldRange(text, name)?.value.trim() || ''
}

function appendPromptInstructionToMultipart(bodyWithModel) {
  if (!String(bodyWithModel.contentType || '').toLowerCase().includes('multipart/form-data')) return bodyWithModel
  const text = Buffer.from(bodyWithModel.body).toString('latin1')
  const size = readMultipartField(text, 'size') || 'auto'
  const promptRange = findMultipartFieldRange(text, 'prompt')
  if (!promptRange || !promptRange.value) return bodyWithModel
  const updatedPrompt = appendToPromptText(promptRange.value, size)
  const updatedText = `${text.slice(0, promptRange.start)}${updatedPrompt}${text.slice(promptRange.end)}`
  return { ...bodyWithModel, body: Buffer.from(updatedText, 'latin1') }
}

export function appendSizeInstructionToUpstreamBody(gatewayPath, bodyWithModel) {
  if (isJsonContentType(bodyWithModel.contentType)) return appendPromptInstructionToJson(gatewayPath, bodyWithModel)
  return appendPromptInstructionToMultipart(bodyWithModel)
}

function clampResponsesPartialImages(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return 0
  return Math.min(3, Math.max(0, Math.trunc(number)))
}

function prepareResponsesStreamRequest(provider, gatewayPath, bodyWithModel) {
  if (gatewayPath !== 'responses' || provider.forceResponsesStream !== true || !isJsonContentType(bodyWithModel.contentType)) {
    return { ...bodyWithModel, forcedResponsesStream: false }
  }

  let payload
  try {
    payload = JSON.parse(Buffer.from(bodyWithModel.body).toString('utf8'))
  } catch {
    return { ...bodyWithModel, forcedResponsesStream: false }
  }

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ...bodyWithModel, forcedResponsesStream: false }
  }

  payload.stream = true
  const partialImages = clampResponsesPartialImages(provider.responsesStreamPartialImages)
  if (partialImages > 0 && Array.isArray(payload.tools)) {
    for (const tool of payload.tools) {
      if (tool && typeof tool === 'object' && tool.type === 'image_generation') {
        tool.partial_images = partialImages
      }
    }
  }

  return {
    body: Buffer.from(JSON.stringify(payload)),
    contentType: 'application/json',
    forcedResponsesStream: true,
    partialImages,
  }
}

function normalizeSseFieldValue(value) {
  return value.startsWith(' ') ? value.slice(1) : value
}

function hasImageGenerationResult(item) {
  return item && typeof item === 'object' && item.type === 'image_generation_call' && typeof item.result === 'string' && item.result.trim()
}

function findPartialImageB64(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 8) return ''
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findPartialImageB64(item, depth + 1)
      if (found) return found
    }
    return ''
  }
  if (typeof value.partial_image_b64 === 'string' && value.partial_image_b64.trim()) return value.partial_image_b64
  if (typeof value.b64_json === 'string' && value.b64_json.trim()) return value.b64_json
  for (const item of Object.values(value)) {
    const found = findPartialImageB64(item, depth + 1)
    if (found) return found
  }
  return ''
}

function synthesizeResponsesImagePayload(imageB64) {
  return {
    id: `resp_gateway_sse_${randomUUID()}`,
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    output: [
      {
        id: `ig_gateway_sse_${randomUUID()}`,
        type: 'image_generation_call',
        result: imageB64,
      },
    ],
  }
}

function extractResponsesStreamPayload(eventPayload, state) {
  if (!eventPayload || typeof eventPayload !== 'object') return

  if (Array.isArray(eventPayload.output) && eventPayload.output.length > 0) {
    state.finalResponse = eventPayload
  }

  if (
    eventPayload.response &&
    typeof eventPayload.response === 'object' &&
    Array.isArray(eventPayload.response.output) &&
    eventPayload.response.output.length > 0
  ) {
    state.finalResponse = eventPayload.response
  }

  if (Array.isArray(eventPayload.output)) {
    for (const item of eventPayload.output) {
      if (hasImageGenerationResult(item)) state.outputItems.set(item.id || `item-${state.outputItems.size}`, item)
    }
  }

  if (eventPayload.item && hasImageGenerationResult(eventPayload.item)) {
    state.outputItems.set(eventPayload.item.id || `item-${state.outputItems.size}`, eventPayload.item)
  }

  if (hasImageGenerationResult(eventPayload)) {
    state.outputItems.set(eventPayload.id || `item-${state.outputItems.size}`, eventPayload)
  }

  const partialImageB64 = findPartialImageB64(eventPayload)
  if (partialImageB64) state.latestPartialImageB64 = partialImageB64
}

async function readResponsesSsePayload(upstreamResponse, context) {
  const reader = upstreamResponse.body?.getReader()
  if (!reader) {
    return {
      payload: Buffer.from(JSON.stringify({ output: [] })),
      eventCount: 0,
      synthesized: false,
    }
  }

  const decoder = new TextDecoder()
  const state = {
    eventCount: 0,
    parseFailures: 0,
    finalResponse: null,
    outputItems: new Map(),
    latestPartialImageB64: '',
  }
  let textBuffer = ''

  const processBlock = (block) => {
    if (!block.trim()) return
    let eventType = ''
    const dataLines = []
    for (const rawLine of block.split('\n')) {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
      if (!line || line.startsWith(':')) continue
      const separator = line.indexOf(':')
      const field = separator >= 0 ? line.slice(0, separator) : line
      const value = separator >= 0 ? normalizeSseFieldValue(line.slice(separator + 1)) : ''
      if (field === 'event') eventType = value
      if (field === 'data') dataLines.push(value)
    }
    if (!dataLines.length) return
    const data = dataLines.join('\n').trim()
    if (!data || data === '[DONE]') return
    state.eventCount += 1
    try {
      const parsed = JSON.parse(data)
      extractResponsesStreamPayload(parsed, state)
      gatewayDebugLog('gateway.upstream.stream.event', {
        ...context,
        streamEventType: eventType || parsed?.type || 'message',
        eventCount: state.eventCount,
      })
    } catch {
      state.parseFailures += 1
      gatewayDebugLog('gateway.upstream.stream.error', {
        ...context,
        streamEventType: eventType || 'message',
        eventCount: state.eventCount,
        resultClass: 'sse_parse_error',
      })
    }
  }

  const consume = (text, final = false) => {
    textBuffer += text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
    let boundary = textBuffer.indexOf('\n\n')
    while (boundary >= 0) {
      processBlock(textBuffer.slice(0, boundary))
      textBuffer = textBuffer.slice(boundary + 2)
      boundary = textBuffer.indexOf('\n\n')
    }
    if (final && textBuffer.trim()) {
      processBlock(textBuffer)
      textBuffer = ''
    }
  }

  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    consume(decoder.decode(value, { stream: true }))
  }
  consume(decoder.decode(), true)

  let payload
  let synthesized = false
  if (state.finalResponse) {
    payload = state.finalResponse
  } else if (state.outputItems.size > 0) {
    payload = {
      id: `resp_gateway_sse_${randomUUID()}`,
      object: 'response',
      created_at: Math.floor(Date.now() / 1000),
      output: [...state.outputItems.values()],
    }
    synthesized = true
  } else if (state.latestPartialImageB64) {
    payload = synthesizeResponsesImagePayload(state.latestPartialImageB64)
    synthesized = true
  } else {
    payload = { output: [] }
    synthesized = true
  }

  return {
    payload: Buffer.from(JSON.stringify(payload)),
    eventCount: state.eventCount,
    parseFailures: state.parseFailures,
    synthesized,
  }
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
    sanitizePersistedError(event.error, { code: event.errorCode, httpStatus: event.httpStatus }).slice(0, 1000),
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
      gatewayDebugLog('gateway.route.no_job', {
        requestId: options.requestId,
        jobId,
        elapsedMs: gatewayElapsedMs(options.requestStartedAt || options.queueStartedAt),
      })
      return { state: 'no_job' }
    }
    if (options.enforceFifo && hasEarlierQueuedJob(db, job)) {
      db.exec('ROLLBACK;')
      if (shouldLogRouteWait(options, 'fifo')) {
        gatewayDebugLog('gateway.route.wait', {
          requestId: options.requestId,
          jobId,
          elapsedMs: gatewayElapsedMs(options.requestStartedAt || options.queueStartedAt),
          waitReason: 'fifo',
        })
      }
      return { state: 'wait' }
    }

    const global = effectiveGlobalCapacity(db)
    if (global.capacity <= 0) {
      db.exec('ROLLBACK;')
      gatewayDebugLog('gateway.route.no_route', {
        requestId: options.requestId,
        jobId,
        elapsedMs: gatewayElapsedMs(options.requestStartedAt || options.queueStartedAt),
        routeState: 'no_routes',
        activeRoutes: global.active,
        globalCapacity: global.capacity,
      })
      return { state: 'no_routes' }
    }
    if (global.active >= global.capacity) {
      db.exec('ROLLBACK;')
      if (shouldLogRouteWait(options, 'global_capacity')) {
        gatewayDebugLog('gateway.route.wait', {
          requestId: options.requestId,
          jobId,
          elapsedMs: gatewayElapsedMs(options.requestStartedAt || options.queueStartedAt),
          waitReason: 'global_capacity',
          activeRoutes: global.active,
          globalCapacity: global.capacity,
        })
      }
      return { state: 'wait' }
    }

    let eligibleKeyCount = 0
    const providers = sortProvidersForRouting(getRoutingProviders(db, process.env.APP_SECRET || '', { groupId: options.groupId }), requestMode)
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
        gatewayDebugLog('gateway.route.reserved', {
          requestId: options.requestId,
          jobId,
          leaseId,
          requestMode,
          elapsedMs: gatewayElapsedMs(options.requestStartedAt || options.queueStartedAt),
          providerTimeoutSeconds: timeoutSeconds,
          ...safeProviderFields(provider, key),
        })
        return { state: 'reserved', provider, key, leaseId, job: updatedJob }
      }
    }

    db.exec('ROLLBACK;')
    const state = eligibleKeyCount > 0 ? 'wait' : 'no_routes'
    if (state !== 'wait' || shouldLogRouteWait(options, 'route_capacity')) {
      gatewayDebugLog(state === 'wait' ? 'gateway.route.wait' : 'gateway.route.no_route', {
        requestId: options.requestId,
        jobId,
        elapsedMs: gatewayElapsedMs(options.requestStartedAt || options.queueStartedAt),
        routeState: state,
        waitReason: state === 'wait' ? 'route_capacity' : 'no_eligible_keys',
        eligibleKeyCount,
      })
    }
    return { state }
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
    if (options.signal?.aborted) {
      gatewayDebugLog('gateway.route.cancelled', {
        requestId: options.requestId,
        jobId,
        elapsedMs: gatewayElapsedMs(options.requestStartedAt || startedAt),
        queueWaitMs: gatewayElapsedMs(startedAt),
        abortSource: abortSourceFromSignal(options.signal) || 'caller_aborted',
      })
      return { state: 'cancelled' }
    }
    if (Date.now() - startedAt > (options.queueWaitTimeoutMs || QUEUE_WAIT_TIMEOUT_MS)) {
      gatewayDebugLog('gateway.route.expired', {
        requestId: options.requestId,
        jobId,
        elapsedMs: gatewayElapsedMs(options.requestStartedAt || startedAt),
        queueWaitMs: gatewayElapsedMs(startedAt),
        queueWaitTimeoutMs: options.queueWaitTimeoutMs || QUEUE_WAIT_TIMEOUT_MS,
      })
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

async function withProviderTimeout(provider, requestSignal, operation) {
  throwIfAborted(requestSignal)
  const timeoutSeconds = normalizePositiveInt(provider.timeout ?? 600, 600, 3600)
  const controller = new AbortController()
  let abortSource = ''
  const abortFromRequest = () => {
    abortSource = abortSourceFromSignal(requestSignal) || 'caller_aborted'
    controller.abort(requestSignal?.reason || { abortSource: 'caller_aborted' })
  }
  const timeout = setTimeout(() => {
    abortSource = 'provider_timeout'
    controller.abort({ abortSource: 'provider_timeout' })
  }, timeoutSeconds * 1000)
  requestSignal?.addEventListener('abort', abortFromRequest, { once: true })
  try {
    return await operation(controller.signal, timeoutSeconds)
  } catch (error) {
    if (error && typeof error === 'object') {
      error.gatewayAbortSource = abortSource || abortSourceFromSignal(controller.signal) || undefined
      error.gatewayProviderTimeoutSeconds = timeoutSeconds
    }
    throw error
  } finally {
    clearTimeout(timeout)
    requestSignal?.removeEventListener('abort', abortFromRequest)
  }
}

export async function proxyGatewayRequest(db, req, bodyBuffer, user, gatewayPath, options = {}) {
  const requestId = options.requestId || createGatewayRequestId()
  const requestStartedAt = options.requestStartedAt || Date.now()
  const requestMode = requestModeForGatewayPath(gatewayPath)
  if (!requestMode) {
    const err = new Error('Unsupported gateway path')
    err.status = 404
    throw err
  }

  if (!options.requestStartLogged) {
    gatewayDebugLog('gateway.request.start', {
      requestId,
      userId: user.id,
      gatewayPath,
      requestMode,
      method: req.method,
    })
  }

  const contentType = req.headers['content-type'] || ''
  const groupId = resolveGatewayGroupForUser(db, user, req.headers['x-provider-group-id'] || req.headers['X-Provider-Group-Id'])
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
  gatewayDebugLog('gateway.job.create', {
    requestId,
    jobId: job.id,
    userId: user.id,
    gatewayPath,
    requestMode,
    units,
    maxAttempts: queueSettings.maxAttempts,
    queueConcurrency: queueSettings.concurrency,
    queueWaitTimeoutMs: options.queueWaitTimeoutMs || QUEUE_WAIT_TIMEOUT_MS,
    elapsedMs: gatewayElapsedMs(requestStartedAt),
  })

  const excluded = new Set()
  let lastFailure = null
  let lastFailureClass = ''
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
        requestId,
        requestStartedAt,
        groupId,
      })
      if (!route || route.state === 'no_routes' || route.state === 'no_job') break
      if (route.state === 'cancelled') throw httpError(499, 'Gateway request was cancelled', 'cancelled')
      if (route.state === 'expired') throw httpError(503, 'Gateway queue wait timed out', 'expired')

      const { provider, key, leaseId } = route
      excluded.add(String(key.id))
      throwIfAborted(options.signal)

      const upstreamUrl = buildUpstreamUrl(provider, gatewayPath)
      const baseBodyWithModel = provider.appendSizeToPrompt
        ? appendSizeInstructionToUpstreamBody(gatewayPath, withJsonModelOverride(contentType, bodyBuffer, provider.model))
        : withJsonModelOverride(contentType, bodyBuffer, provider.model)
      const bodyWithModel = prepareResponsesStreamRequest(
        provider,
        gatewayPath,
        baseBodyWithModel,
      )
      const headers = buildUpstreamHeaders(bodyWithModel.contentType)
      headers.authorization = `Bearer ${key.secret}`
      if (bodyWithModel.forcedResponsesStream) {
        setHeaderCaseInsensitive(headers, 'accept', 'text/event-stream')
        setHeaderCaseInsensitiveIfAbsent(headers, 'chatgpt-account-id', '')
        setHeaderCaseInsensitiveIfAbsent(headers, 'version', '0.122.0')
        setHeaderCaseInsensitiveIfAbsent(headers, 'originator', 'codex_cli_rs')
        setHeaderCaseInsensitiveIfAbsent(headers, 'session_id', `gpt-playground-${job.id}`)
      }

      const startedAt = Date.now()
      let upstreamResponse
      let payload
      let parsedForcedStream = false
      try {
        await withProviderTimeout(provider, options.signal, async (upstreamSignal, timeoutSeconds) => {
          gatewayDebugLog('gateway.upstream.fetch.start', {
            requestId,
            jobId: job.id,
            leaseId,
            userId: user.id,
            gatewayPath,
            requestMode,
            providerTimeoutSeconds: timeoutSeconds,
            elapsedMs: gatewayElapsedMs(requestStartedAt),
            ...safeProviderFields(provider, key),
          })
          if (bodyWithModel.forcedResponsesStream) {
            gatewayDebugLog('gateway.upstream.stream.start', {
              requestId,
              jobId: job.id,
              leaseId,
              userId: user.id,
              gatewayPath,
              requestMode,
              partialImages: bodyWithModel.partialImages || 0,
              elapsedMs: gatewayElapsedMs(requestStartedAt),
              ...safeProviderFields(provider, key),
            })
          }
          upstreamResponse = await fetch(upstreamUrl, {
            method: req.method,
            headers,
            body: bodyWithModel.body,
            signal: upstreamSignal,
          })
          gatewayDebugLog('gateway.upstream.response.headers', {
            requestId,
            jobId: job.id,
            leaseId,
            userId: user.id,
            gatewayPath,
            requestMode,
            httpStatus: upstreamResponse.status,
            upstreamFetchMs: gatewayElapsedMs(startedAt),
            elapsedMs: gatewayElapsedMs(requestStartedAt),
            resultClass: 'upstream_http_status',
            ...safeProviderFields(provider, key),
          })
          const upstreamContentType = upstreamResponse.headers.get('content-type') || ''
          if (bodyWithModel.forcedResponsesStream && upstreamResponse.ok && isEventStreamContentType(upstreamContentType)) {
            parsedForcedStream = true
            const streamResult = await readResponsesSsePayload(upstreamResponse, {
              requestId,
              jobId: job.id,
              leaseId,
              userId: user.id,
              gatewayPath,
              requestMode,
              ...safeProviderFields(provider, key),
            })
            payload = streamResult.payload
            gatewayDebugLog('gateway.upstream.stream.complete', {
              requestId,
              jobId: job.id,
              leaseId,
              userId: user.id,
              gatewayPath,
              requestMode,
              eventCount: streamResult.eventCount,
              parseFailures: streamResult.parseFailures,
              synthesized: streamResult.synthesized,
              payloadBytes: payload.length,
              elapsedMs: gatewayElapsedMs(requestStartedAt),
              ...safeProviderFields(provider, key),
            })
          } else {
            payload = Buffer.from(await upstreamResponse.arrayBuffer())
          }
        })
      } catch (error) {
        const latencyMs = Date.now() - startedAt
        releaseRouteLease(db, leaseId)
        const abortSource = classifyUpstreamError(error, options.signal)
        const headerReceived = Boolean(upstreamResponse)
        const disconnectHintCode = upstreamDisconnectHintCode({
          abortSource,
          forcedResponsesStream: bodyWithModel.forcedResponsesStream,
          headerReceived,
          latencyMs,
        })
        gatewayDebugLog('gateway.upstream.error', {
          requestId,
          jobId: job.id,
          leaseId,
          userId: user.id,
          gatewayPath,
          requestMode,
          latencyMs,
          elapsedMs: gatewayElapsedMs(requestStartedAt),
          abortSource,
          headerReceived,
          disconnectHintCode,
          providerTimeoutSeconds: error?.gatewayProviderTimeoutSeconds,
          ...safeProviderFields(provider, key),
          ...safeErrorFields(error),
        })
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
          errorCode: abortSource,
        })
        const isTimeout = abortSource === 'provider_timeout' || abortSource === 'upstream_abort'
        const code = disconnectHintCode || abortSource
        lastFailure = {
          status: isTimeout ? 504 : 502,
          headers: headersWithRequestId({ 'content-type': 'application/json' }, requestId),
          body: upstreamFailureBody({
            error: isTimeout ? 'Upstream request timed out' : 'Upstream request failed',
            code,
            requestId,
            hint: disconnectHintCode === UPSTREAM_IDLE_DISCONNECT_HINT_CODE ? UPSTREAM_IDLE_DISCONNECT_HINT : '',
          }),
        }
        lastFailureClass = abortSource
        continue
      }

      const latencyMs = Date.now() - startedAt
      const ok = upstreamResponse.ok
      gatewayDebugLog('gateway.upstream.body.done', {
        requestId,
        jobId: job.id,
        leaseId,
        userId: user.id,
        gatewayPath,
        requestMode,
        httpStatus: upstreamResponse.status,
        latencyMs,
        elapsedMs: gatewayElapsedMs(requestStartedAt),
        payloadBytes: payload.length,
        resultClass: 'upstream_http_status',
        ...safeProviderFields(provider, key),
      })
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
        error: ok ? '' : payload.toString('utf8'),
        errorCode: ok ? '' : `upstream_http_${upstreamResponse.status}`,
      })

      if (ok || !isRetryableStatus(upstreamResponse.status)) {
        finishGatewayJob(db, job.id, {
          status: ok ? 'succeeded' : 'failed',
          httpStatus: upstreamResponse.status,
          error: ok ? '' : `upstream_http_${upstreamResponse.status}`,
        })
        gatewayDebugLog(ok ? 'gateway.job.finish' : 'gateway.job.failure', {
          requestId,
          jobId: job.id,
          userId: user.id,
          gatewayPath,
          requestMode,
          jobStatus: ok ? 'succeeded' : 'failed',
          httpStatus: upstreamResponse.status,
          latencyMs,
          elapsedMs: gatewayElapsedMs(requestStartedAt),
          resultClass: ok ? 'success' : 'upstream_http_status',
          ...safeProviderFields(provider, key),
        })
        if (!ok) {
          refundQuota(db, user.id, units)
          refunded = true
        }
        const returnedHeaders = responseHeaders(upstreamResponse.headers)
        if (parsedForcedStream && ok) {
          returnedHeaders['content-type'] = 'application/json'
        }
        return {
          status: upstreamResponse.status,
          headers: headersWithRequestId(returnedHeaders, requestId),
          body: payload,
        }
      }

      lastFailure = {
        status: upstreamResponse.status,
        headers: headersWithRequestId(responseHeaders(upstreamResponse.headers), requestId),
        body: payload,
      }
      lastFailureClass = 'upstream_http_status'
    }

    refundQuota(db, user.id, units)
    refunded = true
    finishGatewayJob(db, job.id, {
      status: 'failed',
      httpStatus: lastFailure?.status,
      error: lastFailure ? `upstream_http_${lastFailure.status}` : 'no_route',
    })
    gatewayDebugLog('gateway.job.failure', {
      requestId,
      jobId: job.id,
      userId: user.id,
      gatewayPath,
      requestMode,
      jobStatus: 'failed',
      httpStatus: lastFailure?.status,
      elapsedMs: gatewayElapsedMs(requestStartedAt),
      resultClass: lastFailure ? lastFailureClass || 'upstream_http_status' : 'no_route',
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
    gatewayDebugLog(error.jobStatus === 'cancelled' ? 'gateway.job.finish' : 'gateway.job.failure', {
      requestId,
      jobId: job.id,
      userId: user.id,
      gatewayPath,
      requestMode,
      jobStatus: error.jobStatus || 'failed',
      httpStatus: error.status,
      elapsedMs: gatewayElapsedMs(requestStartedAt),
      abortSource: error.jobStatus === 'cancelled' ? 'caller_aborted' : undefined,
      resultClass: error.jobStatus === 'cancelled' ? 'caller_aborted' : 'gateway_error',
      ...safeErrorFields(error),
    })
    throw error
  }
}
