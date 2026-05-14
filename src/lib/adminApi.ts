export interface ManagedUser {
  id: string
  email: string
  name: string
  role: 'admin' | 'user'
  status: 'active' | 'disabled'
  quotaLimit: number | null
  quotaUsed: number
  hasPassword: boolean
  hasOidc: boolean
  createdAt: string
  updatedAt: string
}

export interface ManagedProviderKey {
  id: string
  providerId: string
  name: string
  enabled: boolean
  maxConcurrentRequests: number
  secretPreview: string
  requestCount: number
  failureCount: number
  lastUsedAt: string | null
  createdAt: string
  updatedAt: string
}

export interface ManagedProvider {
  id: string
  name: string
  type: 'openai-compatible' | 'openai-images' | 'responses-image' | 'custom-http'
  baseUrl: string
  model: string
  apiMode: 'images' | 'responses' | 'both'
  priority: number
  timeout: number
  maxConcurrentRequests: number | null
  forceResponsesStream: boolean
  responsesStreamPartialImages: number
  enabled: boolean
  notes: string
  createdAt: string
  updatedAt: string
  keys: ManagedProviderKey[]
}

export interface ManagedInvite {
  id: string
  codePreview: string
  code?: string
  note: string
  maxUses: number | null
  usedCount: number
  quotaLimit: number | null
  expiresAt: string | null
  disabled: boolean
  createdBy: string | null
  createdAt: string
  updatedAt: string
}

export interface ManagedOidcConfig {
  enabled: boolean
  issuer: string
  clientId: string
  redirectUri: string
  scopes: string
  allowAutoRegister: boolean
  defaultQuota: number | null
  hasClientSecret: boolean
  updatedAt?: string
}

export interface ManagedGatewayProfileHint {
  model: string
  timeout: number
  apiMode: 'images' | 'responses'
}

export interface ManagedStats {
  totals: {
    totalRequests: number
    successCount: number
    totalUnits: number
    averageLatencyMs: number
  }
  byProvider: Array<{ providerId: string | null, name: string, requests: number, successes: number, units: number }>
  byKey: Array<{ keyId: string | null, name: string, requests: number, successes: number, units: number }>
  byUser: Array<{ userId: string | null, email: string, requests: number, successes: number, units: number }>
  recent: Array<{
    id: string
    userEmail?: string
    providerName?: string
    keyName?: string
    model: string
    path: string
    http_status: number | null
    success: 0 | 1
    units: number
    latency_ms: number
    error: string
    created_at: string
  }>
}

export interface ManagedQueueSnapshot {
  settings: {
    concurrency: number
    maxAttempts: number
    updatedAt: string | null
  }
  summary: {
    queued: number
    running: number
    succeeded: number
    failed: number
    cancelled: number
    expired: number
    recent: Array<{
      id: string
      userEmail?: string
      providerName?: string
      keyName?: string
      path: string
      status: string
      attempts: number
      max_attempts: number
      http_status: number | null
      error: string
      queued_at: string
      started_at: string | null
      finished_at: string | null
    }>
  }
  capacity: {
    configuredConcurrency: number
    effectiveConcurrency: number
    autoCapacity: number
    active: number
    available: number
    routes: Array<{
      providerId: string
      providerName: string
      enabled: boolean
      maxConcurrentRequests: number | null
      capacity: number
      active: number
      available: number
      keys: Array<{
        keyId: string
        keyName: string
        enabled: boolean
        maxConcurrentRequests: number
        capacity: number
        active: number
        available: number
      }>
    }>
  }
}

export interface AuthMeResponse {
  bootstrapRequired: boolean
  user: ManagedUser | null
  oidc: ManagedOidcConfig
  gatewayProfile?: ManagedGatewayProfileHint
}

export const ADMIN_API_BASE = (import.meta.env.VITE_ADMIN_API_URL ?? '').replace(/\/+$/, '')

export function adminApiUrl(path: string) {
  return `${ADMIN_API_BASE}${path}`
}

function adminBrowserUrl(path: string) {
  const url = adminApiUrl(path)
  if (/^[a-zA-Z][a-zA-Z\d+.-]*:\/\//.test(url) || typeof window === 'undefined') {
    return url
  }
  return new URL(url, window.location.origin).toString().replace(/\/+$/, '')
}

export const MANAGED_GATEWAY_BASE_URL = adminBrowserUrl('/api/gateway/v1')

async function apiRequest<T>(path: string, options: RequestInit & { json?: unknown } = {}): Promise<T> {
  const headers = new Headers(options.headers)
  let body = options.body
  if (options.json !== undefined) {
    headers.set('Content-Type', 'application/json')
    body = JSON.stringify(options.json)
  }

  const response = await fetch(adminApiUrl(path), {
    ...options,
    headers,
    body,
    credentials: 'include',
    cache: 'no-store',
  })

  let payload: unknown = null
  const text = await response.text()
  if (text) {
    try {
      payload = JSON.parse(text)
    } catch {
      payload = { error: text }
    }
  }

  if (!response.ok) {
    const message = payload && typeof payload === 'object' && 'error' in payload
      ? String((payload as { error: unknown }).error)
      : `Request failed (${response.status})`
    throw new Error(message)
  }

  return payload as T
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object'
}

function assertAuthMeResponse(payload: unknown): AuthMeResponse {
  if (!isRecord(payload) || typeof payload.bootstrapRequired !== 'boolean' || !isRecord(payload.oidc)) {
    throw new Error('Managed backend auth endpoint returned an unexpected response')
  }
  const user = payload.user
  if (user !== null && (!isRecord(user) || (user.role !== 'admin' && user.role !== 'user'))) {
    throw new Error('Managed backend auth endpoint returned an invalid user')
  }
  return payload as unknown as AuthMeResponse
}

export const adminApi = {
  me: async () => assertAuthMeResponse(await apiRequest<unknown>('/api/auth/me')),
  bootstrap: (json: { email: string, name: string, password: string }) =>
    apiRequest<{ user: ManagedUser }>('/api/auth/bootstrap', { method: 'POST', json }),
  login: (json: { email: string, password: string }) =>
    apiRequest<{ user: ManagedUser }>('/api/auth/login', { method: 'POST', json }),
  register: (json: { email: string, name: string, password: string, inviteCode: string }) =>
    apiRequest<{ user: ManagedUser }>('/api/auth/register', { method: 'POST', json }),
  logout: () => apiRequest<{ ok: true }>('/api/auth/logout', { method: 'POST' }),
  providers: () => apiRequest<{ providers: ManagedProvider[] }>('/api/admin/providers'),
  createProvider: (json: Partial<ManagedProvider>) =>
    apiRequest<{ provider: ManagedProvider }>('/api/admin/providers', { method: 'POST', json }),
  updateProvider: (id: string, json: Partial<ManagedProvider>) =>
    apiRequest<{ provider: ManagedProvider }>(`/api/admin/providers/${encodeURIComponent(id)}`, { method: 'PUT', json }),
  deleteProvider: (id: string) =>
    apiRequest<{ ok: true }>(`/api/admin/providers/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  createKey: (providerId: string, json: { name: string, secret: string, enabled?: boolean, maxConcurrentRequests?: number }) =>
    apiRequest<{ key: ManagedProviderKey }>(`/api/admin/providers/${encodeURIComponent(providerId)}/keys`, { method: 'POST', json }),
  updateKey: (id: string, json: { name?: string, secret?: string, enabled?: boolean, maxConcurrentRequests?: number }) =>
    apiRequest<{ key: ManagedProviderKey }>(`/api/admin/keys/${encodeURIComponent(id)}`, { method: 'PUT', json }),
  deleteKey: (id: string) =>
    apiRequest<{ ok: true }>(`/api/admin/keys/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  users: () => apiRequest<{ users: ManagedUser[] }>('/api/admin/users'),
  updateUser: (id: string, json: { status?: ManagedUser['status'], quotaLimit?: number | null }) =>
    apiRequest<{ user: ManagedUser }>(`/api/admin/users/${encodeURIComponent(id)}`, { method: 'PUT', json }),
  invites: () => apiRequest<{ invites: ManagedInvite[] }>('/api/admin/invites'),
  createInvite: (json: { note?: string, maxUses?: number | null, quotaLimit?: number | null, expiresAt?: string | null }) =>
    apiRequest<{ invite: ManagedInvite }>('/api/admin/invites', { method: 'POST', json }),
  updateInvite: (id: string, json: { disabled: boolean }) =>
    apiRequest<{ ok: true }>(`/api/admin/invites/${encodeURIComponent(id)}`, { method: 'PUT', json }),
  oidc: () => apiRequest<{ oidc: ManagedOidcConfig }>('/api/admin/oidc'),
  updateOidc: (json: ManagedOidcConfig & { clientSecret?: string }) =>
    apiRequest<{ oidc: ManagedOidcConfig }>('/api/admin/oidc', { method: 'PUT', json }),
  stats: () => apiRequest<{ stats: ManagedStats }>('/api/admin/stats'),
  queue: () => apiRequest<{ queue: ManagedQueueSnapshot }>('/api/admin/queue'),
  updateQueue: (json: { concurrency?: number, maxAttempts?: number }) =>
    apiRequest<{ queue: ManagedQueueSnapshot }>('/api/admin/queue', { method: 'PUT', json }),
}
