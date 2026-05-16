export const MANAGED_GATEWAY_BASE_URL = '/api/gateway/v1'

export function nowIso() {
  return new Date().toISOString()
}

export function clampInt(value, fallback, min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(number)))
}

export function normalizeNullableInt(value) {
  if (value === null || value === undefined || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? Math.max(0, Math.trunc(number)) : null
}

export function safeJsonParse(text, fallback = null) {
  try {
    return JSON.parse(text)
  } catch {
    return fallback
  }
}

export function maskSecret(value) {
  if (!value) return ''
  const text = String(value)
  if (text.length <= 8) return '••••'
  return `${text.slice(0, 4)}••••${text.slice(-4)}`
}

function positiveUnitCount(value) {
  const number = Number(value)
  if (Number.isFinite(number) && number > 0) return Math.max(1, Math.trunc(number))
  return null
}

function multipartBoundary(contentType) {
  const match = String(contentType || '').match(/(?:^|;)\s*boundary=(?:"([^"]+)"|([^;]+))/i)
  const boundary = String(match?.[1] || match?.[2] || '').trim()
  return boundary && boundary.length <= 200 ? boundary : ''
}

export function multipartTextField(contentType, bodyBuffer, fieldName) {
  const boundary = multipartBoundary(contentType)
  if (!boundary || !bodyBuffer) return null
  const delimiter = `--${boundary}`
  const bodyText = Buffer.from(bodyBuffer).toString('latin1')
  for (const part of bodyText.split(delimiter)) {
    if (!part || part === '--' || part === '--\r\n') continue
    const headerEnd = part.indexOf('\r\n\r\n')
    if (headerEnd < 0) continue
    const headers = part.slice(0, headerEnd)
    const nameMatch = headers.match(/content-disposition:[^\r\n]*\bname="([^"]+)"/i)
    if (nameMatch?.[1] !== fieldName) continue
    let value = part.slice(headerEnd + 4)
    if (value.endsWith('\r\n')) value = value.slice(0, -2)
    if (value.endsWith('--')) value = value.slice(0, -2)
    return value.slice(0, 1024)
  }
  return null
}

export function estimateUnits(contentType, bodyBuffer) {
  const lowerContentType = String(contentType || '').toLowerCase()
  if (lowerContentType.includes('multipart/form-data')) {
    return positiveUnitCount(multipartTextField(contentType, bodyBuffer, 'n')) || 1
  }
  if (!lowerContentType.includes('application/json')) return 1
  const payload = safeJsonParse(Buffer.from(bodyBuffer).toString('utf8'), {})
  const directN = positiveUnitCount(payload?.n)
  if (directN) return directN

  const toolN = Array.isArray(payload?.tools)
    ? positiveUnitCount(payload.tools.find((tool) => positiveUnitCount(tool?.n))?.n)
    : null
  if (toolN) return toolN

  return 1
}

export function sanitizePersistedError(value, { code = '', httpStatus = null, maxLength = 240 } = {}) {
  const safeCode = String(code || '').trim()
  if (/^[a-z][a-z0-9_.:-]{0,120}$/i.test(safeCode)) return safeCode

  const statusNumber = Number(httpStatus)
  if (Number.isInteger(statusNumber) && statusNumber >= 400) {
    return `upstream_http_${statusNumber}`
  }

  const original = String(value || '').replace(/\s+/g, ' ').trim()
  if (!original) return ''

  let text = original
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[redacted_secret]')
    .replace(/\b(api[_-]?key|access[_-]?token|authorization|bearer)\s*[:=]\s*["']?[^"',\s}]+/gi, '$1=[redacted_secret]')
    .replace(/data:[^;,]+;base64,[A-Za-z0-9+/=_-]{40,}/gi, '[redacted_data_url]')
    .replace(/\b[A-Za-z0-9+/]{120,}={0,2}\b/g, '[redacted_blob]')

  const wasRedacted = text !== original
  const looksLikeRawPayload = /^[\[{]/.test(original) || /(?:prompt|image|mask|b64|base64|data_url|request|response|body)/i.test(original)
  if (wasRedacted && looksLikeRawPayload) return 'upstream_error_redacted'
  if (looksLikeRawPayload && original.length > maxLength) return 'upstream_error_redacted'

  if (text.length > maxLength) text = `${text.slice(0, maxLength - 1)}…`
  return text
}

export function requestModeForGatewayPath(gatewayPath) {
  if (gatewayPath === 'responses') return 'responses'
  if (gatewayPath === 'images/generations' || gatewayPath === 'images/edits') return 'images'
  return null
}

export function providerSupportsMode(provider, requestMode) {
  if (!requestMode) return false
  const type = provider.type || 'openai-compatible'
  if (type === 'openai-images' && requestMode !== 'images') return false
  if (type === 'responses-image' && requestMode !== 'responses') return false
  if (type === 'custom-http') return false
  const mode = provider.apiMode || provider.api_mode || 'both'
  return mode === 'both' || mode === requestMode
}

export function isRetryableStatus(status) {
  return status === 408 || status === 409 || status === 425 || status === 429 || status >= 500
}

export function sortProvidersForRouting(providers, requestMode) {
  return [...providers]
    .filter((provider) => provider.enabled !== false && providerSupportsMode(provider, requestMode))
    .sort((a, b) => {
      const priority = Number(a.priority ?? 100) - Number(b.priority ?? 100)
      if (priority !== 0) return priority
      return String(a.id).localeCompare(String(b.id))
    })
}

export function pickRoundRobinKey(keys, lastKeyId, excludedKeyIds = new Set()) {
  const enabledKeys = [...keys]
    .filter((key) => key.enabled !== false && !excludedKeyIds.has(String(key.id)))
    .sort((a, b) => String(a.id).localeCompare(String(b.id)))

  if (!enabledKeys.length) return null
  const lastIndex = enabledKeys.findIndex((key) => String(key.id) === String(lastKeyId))
  return enabledKeys[(lastIndex + 1 + enabledKeys.length) % enabledKeys.length]
}

export function withJsonModelOverride(contentType, bodyBuffer, model) {
  if (!model || !String(contentType || '').toLowerCase().includes('application/json')) {
    return { body: bodyBuffer, contentType }
  }

  const payload = safeJsonParse(Buffer.from(bodyBuffer).toString('utf8'))
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { body: bodyBuffer, contentType }
  }

  payload.model = model
  return {
    body: Buffer.from(JSON.stringify(payload)),
    contentType: 'application/json',
  }
}
