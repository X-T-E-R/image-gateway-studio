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
  created_at?: string
  updatedAt: string
  updated_at?: string
  groupIds?: string[]
  defaultGroupId?: string | null
}

export interface ManagedProviderGroup {
  id: string
  name: string
  description: string
  enabled: boolean
  gatewayProfile?: ManagedGatewayProfileHint
  createdAt: string
  updatedAt: string
}

export interface ManagedPromptTemplate {
  id: string
  scope: 'shared' | 'user'
  ownerUserId: string | null
  name: string
  body: string
  enabled: boolean
  createdAt: string
  updatedAt: string
}

export interface ManagedGenerationAsset {
  id: string
  taskId: string
  kind: 'input' | 'mask' | 'output'
  storageKind: string
  url?: string | null
  mimeType: string
  bytes: number
  width?: number | null
  height?: number | null
  metadata?: Record<string, unknown>
  createdAt: string
  updatedAt: string
}

export interface ManagedGenerationTask {
  id: string
  clientTaskId?: string | null
  userId: string | null
  userEmail?: string | null
  status: string
  rawPrompt: string
  raw_prompt?: string | null
  sourcePrompt?: string | null
  submittedPrompt: string
  submitted_prompt?: string | null
  prompt: string
  params: Record<string, unknown> | unknown
  paramsJson?: unknown
  params_json?: unknown
  apiProvider?: string | null
  api_provider?: string | null
  apiProfileId?: string | null
  api_profile_id?: string | null
  apiProfileName?: string | null
  api_profile_name?: string | null
  apiModel?: string | null
  api_model?: string | null
  providerId?: string | null
  providerName?: string
  profileId?: string | null
  profileName?: string
  gatewayGroupId?: string | null
  gateway_group_id?: string | null
  gatewayGroupName?: string | null
  gateway_group_name?: string | null
  groupId?: string | null
  groupName?: string
  promptTemplateId?: string | null
  prompt_template_id?: string | null
  promptTemplateName?: string | null
  prompt_template_name?: string | null
  templateId?: string | null
  templateName?: string
  inputImageIds?: string[]
  input_image_ids?: string[]
  maskTargetImageId?: string | null
  maskImageId?: string | null
  outputImages?: string[]
  output_images?: string[]
  rawImageUrls?: string[]
  raw_image_urls?: string[]
  gatewayJobId?: string | null
  error?: string | null
  metadata?: Record<string, unknown>
  favorite?: boolean
  deleted?: boolean
  createdAt: string | number
  created_at?: string | number
  updatedAt: string
  finishedAt?: string | number | null
  finished_at?: string | number | null
  elapsed?: number | null
  elapsed_ms?: number | null
  assets?: ManagedGenerationAsset[]
}

export interface ManagedStorageSummary {
  taskCount?: number
  activeTaskCount?: number
  deletedTaskCount?: number
  assetCount?: number
  totalBytes?: number
  totals: {
    tasks: number
    assets: number
    bytes: number
  }
  byStatus: Array<{ status: string, count: number, bytes?: number }>
  byUser: Array<{ userId: string | null, email: string | null, tasks?: number, count?: number, bytes?: number }>
  byKind: Array<{ kind: string, count: number, bytes: number }>
  byGroup?: Array<{ groupId?: string | null, name?: string, count: number, bytes?: number }>
  recent?: ManagedStoredTask[]
}

export interface ManagedAnnouncement {
  id: string
  title: string
  body: string
  level: 'info' | 'success' | 'warning' | 'error' | string
  enabled: boolean
  startsAt: string | null
  endsAt: string | null
  createdBy?: string | null
  createdAt?: string
  updatedAt?: string
  readAt?: string | null
  dismissedAt?: string | null
  read?: boolean
  dismissed?: boolean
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
  appendSizeToPrompt: boolean
  enabled: boolean
  notes: string
  createdAt: string
  updatedAt: string
  groupIds: string[]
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

export type ManagedStatsRange = '1h' | '6h' | '24h' | '7d' | '30d' | 'all'

export interface ManagedStatsDimensionRow {
  providerId?: string | null
  keyId?: string | null
  userId?: string | null
  name?: string
  email?: string
  requests: number
  successes: number
  failures?: number
  units: number
  averageLatencyMs?: number
  p95LatencyMs?: number
}

export interface ManagedStatsStatusRow {
  status?: string
  httpStatus?: number | null
  http_status?: number | null
  count: number
  successes?: number
  failures?: number
}

export interface ManagedStatsErrorRow {
  error: string
  count: number
  latestAt?: string
  providerName?: string
  keyName?: string
}

export interface ManagedStatsUsageRow {
  id: string
  userEmail?: string
  providerName?: string
  keyName?: string
  model?: string
  path?: string
  httpStatus?: number | null
  http_status?: number | null
  success: boolean | 0 | 1
  units: number
  latencyMs?: number
  latency_ms?: number
  error?: string | null
  createdAt?: string
  created_at?: string
}

export interface ManagedStatsJobRow {
  id: string
  userEmail?: string
  providerName?: string
  keyName?: string
  path?: string
  status: string
  attempts?: number
  maxAttempts?: number
  max_attempts?: number
  httpStatus?: number | null
  http_status?: number | null
  units?: number
  latencyMs?: number | null
  latency_ms?: number | null
  error?: string | null
  queuedAt?: string
  queued_at?: string
  startedAt?: string | null
  started_at?: string | null
  finishedAt?: string | null
  finished_at?: string | null
}

export interface ManagedStatsJobTotals {
  totalJobs?: number
  queued?: number
  running?: number
  succeeded?: number
  failed?: number
  cancelled?: number
  expired?: number
  totalUnits?: number
  successRate?: number
  failureRate?: number
  averageLatencyMs?: number
  p95LatencyMs?: number
}

export interface ManagedStats {
  window?: {
    range?: ManagedStatsRange | string
    since?: string | null
  }
  range?: {
    key?: ManagedStatsRange | string
    label?: string
    from?: string | null
    to?: string | null
  }
  totals: {
    totalRequests: number
    successCount: number
    failureCount?: number
    totalUnits: number
    averageLatencyMs: number
    p95LatencyMs?: number
    successRate?: number
  }
  jobs?: ManagedStatsJobTotals
  gatewayJobs?: ManagedStatsJobTotals
  upstreamAttempts?: ManagedStats['totals']
  byProvider: ManagedStatsDimensionRow[]
  byKey: ManagedStatsDimensionRow[]
  byUser: ManagedStatsDimensionRow[]
  byStatus?: ManagedStatsStatusRow[]
  statusBreakdown?: ManagedStatsStatusRow[]
  byError?: ManagedStatsErrorRow[]
  topErrors?: ManagedStatsErrorRow[]
  errorBreakdown?: ManagedStatsErrorRow[]
  jobStatusBreakdown?: Array<{ status: string, count: number }>
  jobErrorBreakdown?: ManagedStatsErrorRow[]
  recent: ManagedStatsUsageRow[]
  recentUsage?: ManagedStatsUsageRow[]
  recentJobs?: ManagedStatsJobRow[]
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

export interface ManagedStoredTask {
  id: string
  userId?: string | null
  userEmail?: string | null
  status: string
  rawPrompt?: string | null
  submittedPrompt?: string | null
  providerName?: string | null
  groupId?: string | null
  groupName?: string | null
  templateId?: string | null
  templateName?: string | null
  assetCount?: number
  storageBytes?: number
  deleted?: boolean
  createdAt?: string
  updatedAt?: string
  finishedAt?: string | null
}

export interface AuthMeResponse {
  bootstrapRequired: boolean
  user: ManagedUser | null
  oidc: ManagedOidcConfig
  gatewayProfile?: ManagedGatewayProfileHint
  gatewayGroups?: ManagedProviderGroup[]
  gatewayProfilesByGroup?: Record<string, ManagedGatewayProfileHint>
  defaultGatewayGroupId?: string | null
  promptTemplates?: ManagedPromptTemplate[]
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

export type ManagedTaskUpsertPayload = Partial<Omit<ManagedGenerationTask, 'assets' | 'createdAt' | 'updatedAt'>> & {
  assets?: Array<Partial<ManagedGenerationAsset> & {
    dataUrl?: string
    b64Json?: string
    base64?: string
    mime?: string
    rawUrl?: string
  }>
}

export interface AdminTaskFilters {
  userId?: string
  status?: string
  groupId?: string
  templateId?: string
  from?: string
  to?: string
  limit?: number
}

function queryString(params: Record<string, string | number | null | undefined>) {
  const searchParams = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== null && value !== undefined && value !== '') searchParams.set(key, String(value))
  }
  const text = searchParams.toString()
  return text ? `?${text}` : ''
}

export type AdminApiRequestError = Error & { status?: number }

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
    const error = new Error(message) as AdminApiRequestError
    error.status = response.status
    throw error
  }

  return payload as T
}

function isMissingEndpointError(err: unknown) {
  return Boolean(err && typeof err === 'object' && 'status' in err && (err as AdminApiRequestError).status === 404)
}

async function optionalApiRequest<T>(path: string, options: RequestInit & { json?: unknown } = {}): Promise<T | null> {
  try {
    return await apiRequest<T>(path, options)
  } catch (err) {
    if (isMissingEndpointError(err)) return null
    throw err
  }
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

function managedTasks(): Promise<{ tasks: ManagedGenerationTask[] } | null>
function managedTasks(filters: AdminTaskFilters): Promise<{ tasks: ManagedGenerationTask[] }>
function managedTasks(filters?: AdminTaskFilters) {
  if (filters && Object.keys(filters).length > 0) {
    return apiRequest<{ tasks: ManagedGenerationTask[] }>(`/api/admin/tasks${queryString({
      userId: filters.userId,
      status: filters.status,
      groupId: filters.groupId,
      templateId: filters.templateId,
      from: filters.from,
      to: filters.to,
      limit: filters.limit,
    })}`)
  }
  return optionalApiRequest<{ tasks: ManagedGenerationTask[] }>('/api/tasks')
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
  createKeysBatch: (providerId: string, json: { secrets: string, enabled?: boolean, maxConcurrentRequests?: number }) =>
    apiRequest<{ keys: ManagedProviderKey[] }>(`/api/admin/providers/${encodeURIComponent(providerId)}/keys/batch`, { method: 'POST', json }),
  updateKey: (id: string, json: { name?: string, secret?: string, enabled?: boolean, maxConcurrentRequests?: number }) =>
    apiRequest<{ key: ManagedProviderKey }>(`/api/admin/keys/${encodeURIComponent(id)}`, { method: 'PUT', json }),
  deleteKey: (id: string) =>
    apiRequest<{ ok: true }>(`/api/admin/keys/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  users: () => apiRequest<{ users: ManagedUser[] }>('/api/admin/users'),
  updateUser: (id: string, json: { status?: ManagedUser['status'], quotaLimit?: number | null }) =>
    apiRequest<{ user: ManagedUser }>(`/api/admin/users/${encodeURIComponent(id)}`, { method: 'PUT', json }),
  updateUserGroups: (id: string, json: { groupIds: string[], defaultGroupId?: string | null }) =>
    apiRequest<{ user: ManagedUser }>(`/api/admin/users/${encodeURIComponent(id)}/groups`, { method: 'PUT', json }),
  groups: () => apiRequest<{ groups: ManagedProviderGroup[] }>('/api/admin/groups'),
  createGroup: (json: { name: string, description?: string, enabled?: boolean }) =>
    apiRequest<{ group: ManagedProviderGroup }>('/api/admin/groups', { method: 'POST', json }),
  updateGroup: (id: string, json: Partial<ManagedProviderGroup>) =>
    apiRequest<{ group: ManagedProviderGroup }>(`/api/admin/groups/${encodeURIComponent(id)}`, { method: 'PUT', json }),
  deleteGroup: (id: string) =>
    apiRequest<{ ok: true }>(`/api/admin/groups/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  defaultGroups: () => apiRequest<{ groupIds: string[] }>('/api/admin/default-groups'),
  updateDefaultGroups: (json: { groupIds: string[] }) =>
    apiRequest<{ groupIds: string[] }>('/api/admin/default-groups', { method: 'PUT', json }),
  templates: () => apiRequest<{ templates: ManagedPromptTemplate[] }>('/api/admin/templates'),
  createSharedTemplate: (json: { name: string, body: string, enabled?: boolean }) =>
    apiRequest<{ template: ManagedPromptTemplate }>('/api/admin/templates', { method: 'POST', json }),
  updateSharedTemplate: (id: string, json: { name?: string, body?: string, enabled?: boolean }) =>
    apiRequest<{ template: ManagedPromptTemplate }>(`/api/admin/templates/${encodeURIComponent(id)}`, { method: 'PUT', json }),
  deleteSharedTemplate: (id: string) =>
    apiRequest<{ ok: true }>(`/api/admin/templates/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  userTemplates: () => apiRequest<{ templates: ManagedPromptTemplate[] }>('/api/templates'),
  createUserTemplate: (json: { name: string, body: string, enabled?: boolean }) =>
    apiRequest<{ template: ManagedPromptTemplate }>('/api/templates', { method: 'POST', json }),
  updateUserTemplate: (id: string, json: { name?: string, body?: string, enabled?: boolean }) =>
    apiRequest<{ template: ManagedPromptTemplate }>(`/api/templates/${encodeURIComponent(id)}`, { method: 'PUT', json }),
  deleteUserTemplate: (id: string) =>
    apiRequest<{ ok: true }>(`/api/templates/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  userTasks: () => optionalApiRequest<{ tasks: ManagedGenerationTask[] }>('/api/tasks'),
  createUserTask: (json: ManagedTaskUpsertPayload | Record<string, unknown>) =>
    optionalApiRequest<{ task: ManagedGenerationTask }>('/api/tasks', { method: 'POST', json }),
  updateUserTask: (id: string, json: ManagedTaskUpsertPayload | Record<string, unknown>) =>
    optionalApiRequest<{ task: ManagedGenerationTask }>(`/api/tasks/${encodeURIComponent(id)}`, { method: 'PUT', json }),
  deleteUserTask: (id: string) =>
    optionalApiRequest<{ ok: true }>(`/api/tasks/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  userAnnouncements: () => optionalApiRequest<{ announcements: ManagedAnnouncement[] }>('/api/announcements'),
  dismissAnnouncement: (id: string) =>
    optionalApiRequest<{ announcement: ManagedAnnouncement }>(`/api/announcements/${encodeURIComponent(id)}/dismiss`, { method: 'POST' }),
  invites: () => apiRequest<{ invites: ManagedInvite[] }>('/api/admin/invites'),
  createInvite: (json: { note?: string, maxUses?: number | null, quotaLimit?: number | null, expiresAt?: string | null }) =>
    apiRequest<{ invite: ManagedInvite }>('/api/admin/invites', { method: 'POST', json }),
  updateInvite: (id: string, json: { disabled: boolean }) =>
    apiRequest<{ ok: true }>(`/api/admin/invites/${encodeURIComponent(id)}`, { method: 'PUT', json }),
  oidc: () => apiRequest<{ oidc: ManagedOidcConfig }>('/api/admin/oidc'),
  updateOidc: (json: ManagedOidcConfig & { clientSecret?: string }) =>
    apiRequest<{ oidc: ManagedOidcConfig }>('/api/admin/oidc', { method: 'PUT', json }),
  stats: (range?: ManagedStatsRange) =>
    apiRequest<{ stats: ManagedStats }>(`/api/admin/stats${range ? `?range=${encodeURIComponent(range)}` : ''}`),
  queue: () => apiRequest<{ queue: ManagedQueueSnapshot }>('/api/admin/queue'),
  updateQueue: (json: { concurrency?: number, maxAttempts?: number }) =>
    apiRequest<{ queue: ManagedQueueSnapshot }>('/api/admin/queue', { method: 'PUT', json }),
  tasks: managedTasks,
  createTask: (json: ManagedTaskUpsertPayload | Record<string, unknown>) =>
    optionalApiRequest<{ task: ManagedGenerationTask }>('/api/tasks', { method: 'POST', json }),
  updateTask: (id: string, json: ManagedTaskUpsertPayload | Record<string, unknown>) =>
    optionalApiRequest<{ task: ManagedGenerationTask }>(`/api/tasks/${encodeURIComponent(id)}`, { method: 'PUT', json }),
  deleteTask: (id: string) =>
    optionalApiRequest<{ ok: true }>(`/api/tasks/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  deleteAdminTask: (id: string) =>
    apiRequest<{ ok: true }>(`/api/admin/tasks/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  storage: () => apiRequest<{ storage: ManagedStorageSummary }>('/api/admin/storage'),
  announcements: async () => {
    try {
      return await apiRequest<{ announcements: ManagedAnnouncement[] }>('/api/admin/announcements')
    } catch (err) {
      if (err && typeof err === 'object' && 'status' in err && (err as AdminApiRequestError).status === 403) {
        return await optionalApiRequest<{ announcements: ManagedAnnouncement[] }>('/api/announcements') ?? { announcements: [] }
      }
      if (isMissingEndpointError(err)) return { announcements: [] }
      throw err
    }
  },
  adminAnnouncements: () => apiRequest<{ announcements: ManagedAnnouncement[] }>('/api/admin/announcements'),
  createAnnouncement: (json: { title: string, body: string, level: ManagedAnnouncement['level'], enabled?: boolean, startsAt?: string | null, endsAt?: string | null }) =>
    apiRequest<{ announcement: ManagedAnnouncement }>('/api/admin/announcements', { method: 'POST', json }),
  updateAnnouncement: (id: string, json: Partial<Pick<ManagedAnnouncement, 'title' | 'body' | 'level' | 'enabled' | 'startsAt' | 'endsAt'>>) =>
    apiRequest<{ announcement: ManagedAnnouncement }>(`/api/admin/announcements/${encodeURIComponent(id)}`, { method: 'PUT', json }),
  deleteAnnouncement: (id: string) =>
    apiRequest<{ ok: true }>(`/api/admin/announcements/${encodeURIComponent(id)}`, { method: 'DELETE' }),
}
