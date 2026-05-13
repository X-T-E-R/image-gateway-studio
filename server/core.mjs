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

export function estimateUnits(contentType, bodyBuffer) {
  if (!String(contentType || '').toLowerCase().includes('application/json')) return 1
  const payload = safeJsonParse(Buffer.from(bodyBuffer).toString('utf8'), {})
  const directN = Number(payload?.n)
  if (Number.isFinite(directN) && directN > 0) return Math.max(1, Math.trunc(directN))

  const toolN = Array.isArray(payload?.tools)
    ? Number(payload.tools.find((tool) => Number.isFinite(Number(tool?.n)))?.n)
    : NaN
  if (Number.isFinite(toolN) && toolN > 0) return Math.max(1, Math.trunc(toolN))

  return 1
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
