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

function cleanDiagnosticText(value) {
  if (value === undefined || value === null) return undefined
  const text = String(value)
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[redacted-api-key]')
    .replace(/\b[A-Za-z0-9+/]{160,}={0,2}\b/g, '[redacted-long-token]')
  return text.length > 500 ? `${text.slice(0, 500)}...` : text
}

function errorCode(error) {
  return typeof error === 'object' && error ? cleanDiagnosticText(error.code) : undefined
}

function safeErrorCause(error, depth = 0) {
  if (!error || depth > 1) return undefined
  const cause = typeof error === 'object' && error ? error.cause : undefined
  if (!cause) return undefined
  if (cause instanceof Error) {
    return {
      errorName: cleanDiagnosticText(cause.name),
      errorMessage: cleanDiagnosticText(cause.message),
      errorCode: errorCode(cause),
      cause: safeErrorCause(cause, depth + 1),
    }
  }
  if (typeof cause === 'object') {
    return {
      errorName: cleanDiagnosticText(cause.name),
      errorMessage: cleanDiagnosticText(cause.message),
      errorCode: errorCode(cause),
      cause: safeErrorCause(cause, depth + 1),
    }
  }
  return {
    errorMessage: cleanDiagnosticText(cause),
  }
}

function safeError(error) {
  if (!error) return {}
  const safe = {
    errorName: error instanceof Error ? cleanDiagnosticText(error.name) : undefined,
    errorMessage: error instanceof Error ? cleanDiagnosticText(error.message) : cleanDiagnosticText(error),
    errorCode: errorCode(error),
  }
  const cause = safeErrorCause(error)
  if (cause) safe.cause = cause
  return safe
}

function cleanValue(value) {
  if (value === undefined || value === null || value === '') return undefined
  return typeof value === 'string' ? cleanDiagnosticText(value) : value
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
