import { randomUUID } from 'node:crypto'

export function isGatewayDebugEnabled() {
  return process.env.GATEWAY_DEBUG === '1'
}

export function createGatewayRequestId() {
  return `gw_${randomUUID().replace(/-/g, '').slice(0, 16)}`
}

export function gatewayElapsedMs(startedAt) {
  return Math.max(0, Date.now() - startedAt)
}

function safeError(error) {
  if (!error) return {}
  return {
    errorName: error instanceof Error ? error.name : undefined,
    errorMessage: error instanceof Error ? error.message : String(error),
    errorCode: typeof error === 'object' && error ? error.code : undefined,
  }
}

function cleanValue(value) {
  if (value === undefined || value === null || value === '') return undefined
  return value
}

function isSensitiveField(key) {
  const normalized = key.toLowerCase()
  return normalized === 'authorization' ||
    normalized === 'cookie' ||
    normalized.includes('secret') ||
    normalized.includes('token') ||
    /api[_-]?key/.test(normalized) ||
    normalized.includes('password') ||
    normalized === 'body' ||
    normalized.endsWith('body') ||
    normalized === 'payload' ||
    normalized.endsWith('payload') ||
    normalized.includes('b64') ||
    normalized.includes('base64') ||
    normalized === 'image' ||
    normalized.endsWith('image') ||
    normalized.includes('imagedata') ||
    normalized === 'mask' ||
    normalized.endsWith('mask')
}

function redactValue(key, value) {
  if (isSensitiveField(key)) return '[redacted]'
  if (Array.isArray(value)) return value.map((entry) => {
    if (entry && typeof entry === 'object') return redactObject(entry)
    return cleanValue(entry)
  }).filter((entry) => entry !== undefined)
  if (value && typeof value === 'object') return redactObject(value)
  return cleanValue(value)
}

function redactObject(object) {
  const redacted = {}
  for (const [key, value] of Object.entries(object)) {
    const nextValue = redactValue(key, value)
    if (nextValue !== undefined) redacted[key] = nextValue
  }
  return redacted
}

function cleanEvent(event) {
  const cleaned = {}
  for (const [key, value] of Object.entries(event)) {
    const nextValue = redactValue(key, value)
    if (nextValue !== undefined) cleaned[key] = nextValue
  }
  return cleaned
}

export function gatewayDebugLog(event, fields = {}) {
  if (!isGatewayDebugEnabled()) return
  const record = cleanEvent({
    ts: new Date().toISOString(),
    event,
    ...fields,
  })
  console.error(JSON.stringify(record))
}

export function safeProviderFields(provider, key) {
  return {
    providerId: provider?.id,
    providerName: provider?.name,
    providerType: provider?.type,
    keyId: key?.id,
    keyName: key?.name,
    keyPreview: key?.preview,
  }
}

export function safeErrorFields(error) {
  return cleanEvent(safeError(error))
}
