import { randomBytes, createCipheriv, createDecipheriv, createHash, randomUUID } from 'node:crypto'
import { dirname, extname, join, resolve } from 'node:path'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { clampInt, maskSecret, normalizeNullableInt, nowIso, providerSupportsMode, safeJsonParse, sanitizePersistedError } from './core.mjs'

const DEFAULT_DB_PATH = 'data/image-gateway-studio.sqlite'
const LEGACY_DEFAULT_DB_PATH = 'data/gpt-image-playground.sqlite'
const DEFAULT_ASSET_DIR = 'data/assets'
const SECRET_PREFIX = 'enc:v1:'
const PLAIN_PREFIX = 'plain:v1:'
const DEFAULT_GATEWAY_QUEUE_STALE_SECONDS = 15 * 60
const MANAGED_PUBLIC_ENV_KEYS = [
  'IMAGE_GATEWAY_STUDIO_PUBLIC_MANAGED',
  'IMAGE_GATEWAY_STUDIO_MANAGED_PUBLIC',
  'GPT_IMAGE_PLAYGROUND_PUBLIC_MANAGED',
  'GPT_IMAGE_PLAYGROUND_MANAGED_PUBLIC',
  'MANAGED_PUBLIC_MODE',
]

export function getDatabasePath() {
  if (process.env.IMAGE_GATEWAY_STUDIO_DB || process.env.GPT_IMAGE_PLAYGROUND_DB || process.env.DATABASE_PATH) {
    return process.env.IMAGE_GATEWAY_STUDIO_DB || process.env.GPT_IMAGE_PLAYGROUND_DB || process.env.DATABASE_PATH
  }
  return existsSync(LEGACY_DEFAULT_DB_PATH) ? LEGACY_DEFAULT_DB_PATH : DEFAULT_DB_PATH
}

export function openDatabase(dbPath = getDatabasePath()) {
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(resolve(dbPath)), { recursive: true })
  }

  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA foreign_keys = ON;')
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;')
  }
  initSchema(db)
  return db
}

export function initSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL DEFAULT 'user',
      status TEXT NOT NULL DEFAULT 'active',
      password_hash TEXT,
      oidc_issuer TEXT,
      oidc_subject TEXT,
      quota_limit INTEGER,
      quota_used INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK (role IN ('admin', 'user')),
      CHECK (status IN ('active', 'disabled'))
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_oidc_subject
      ON users(oidc_issuer, oidc_subject)
      WHERE oidc_issuer IS NOT NULL AND oidc_subject IS NOT NULL;

    CREATE TRIGGER IF NOT EXISTS users_single_admin_insert
      BEFORE INSERT ON users
      WHEN NEW.role = 'admin' AND EXISTS (SELECT 1 FROM users WHERE role = 'admin')
      BEGIN
        SELECT RAISE(ABORT, 'only one owner/admin is allowed');
      END;

    CREATE TRIGGER IF NOT EXISTS users_single_admin_update
      BEFORE UPDATE OF role ON users
      WHEN NEW.role = 'admin'
        AND EXISTS (SELECT 1 FROM users WHERE role = 'admin' AND id <> NEW.id)
      BEGIN
        SELECT RAISE(ABORT, 'only one owner/admin is allowed');
      END;

    CREATE TRIGGER IF NOT EXISTS users_single_admin_demote
      BEFORE UPDATE OF role ON users
      WHEN OLD.role = 'admin' AND NEW.role <> 'admin'
      BEGIN
        SELECT RAISE(ABORT, 'owner/admin cannot be demoted');
      END;

    CREATE TRIGGER IF NOT EXISTS users_single_admin_delete
      BEFORE DELETE ON users
      WHEN OLD.role = 'admin'
      BEGIN
        SELECT RAISE(ABORT, 'owner/admin cannot be deleted');
      END;

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);

    CREATE TABLE IF NOT EXISTS invites (
      id TEXT PRIMARY KEY,
      code_hash TEXT NOT NULL UNIQUE,
      code_preview TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      max_uses INTEGER,
      used_count INTEGER NOT NULL DEFAULT 0,
      quota_limit INTEGER,
      expires_at TEXT,
      disabled INTEGER NOT NULL DEFAULT 0,
      created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS oidc_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      enabled INTEGER NOT NULL DEFAULT 0,
      issuer TEXT NOT NULL DEFAULT '',
      client_id TEXT NOT NULL DEFAULT '',
      client_secret_enc TEXT,
      redirect_uri TEXT NOT NULL DEFAULT '',
      scopes TEXT NOT NULL DEFAULT 'openid email profile',
      allow_auto_register INTEGER NOT NULL DEFAULT 0,
      default_quota INTEGER,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS oidc_states (
      state TEXT PRIMARY KEY,
      code_verifier TEXT NOT NULL,
      nonce TEXT,
      invite_code_hash TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_oidc_states_expires_at ON oidc_states(expires_at);

    CREATE TABLE IF NOT EXISTS providers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'openai-compatible',
      base_url TEXT NOT NULL,
      model TEXT NOT NULL DEFAULT 'gpt-image-2',
      api_mode TEXT NOT NULL DEFAULT 'both',
      priority INTEGER NOT NULL DEFAULT 100,
      timeout INTEGER NOT NULL DEFAULT 600,
      max_concurrent_requests INTEGER,
      force_responses_stream INTEGER NOT NULL DEFAULT 0,
      responses_stream_partial_images INTEGER NOT NULL DEFAULT 0,
      append_size_to_prompt INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK (api_mode IN ('images', 'responses', 'both'))
    );

    CREATE TABLE IF NOT EXISTS provider_keys (
      id TEXT PRIMARY KEY,
      provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
      name TEXT NOT NULL DEFAULT 'default',
      secret_enc TEXT NOT NULL,
      secret_preview TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      max_concurrent_requests INTEGER NOT NULL DEFAULT 1,
      request_count INTEGER NOT NULL DEFAULT 0,
      failure_count INTEGER NOT NULL DEFAULT 0,
      last_used_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_provider_keys_provider_id ON provider_keys(provider_id);

    CREATE TABLE IF NOT EXISTS provider_groups (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS provider_group_members (
      provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
      group_id TEXT NOT NULL REFERENCES provider_groups(id) ON DELETE CASCADE,
      PRIMARY KEY (provider_id, group_id)
    );

    CREATE INDEX IF NOT EXISTS idx_provider_group_members_group_id ON provider_group_members(group_id);

    CREATE TABLE IF NOT EXISTS user_group_members (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      group_id TEXT NOT NULL REFERENCES provider_groups(id) ON DELETE CASCADE,
      is_default INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, group_id)
    );

    CREATE INDEX IF NOT EXISTS idx_user_group_members_group_id ON user_group_members(group_id);

    CREATE TABLE IF NOT EXISTS managed_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS prompt_templates (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL,
      owner_user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      body TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK (scope IN ('shared', 'user'))
    );

    CREATE INDEX IF NOT EXISTS idx_prompt_templates_owner_user_id ON prompt_templates(owner_user_id);

    CREATE TABLE IF NOT EXISTS generation_tasks (
      id TEXT PRIMARY KEY,
      user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      status TEXT NOT NULL DEFAULT 'running',
      raw_prompt TEXT NOT NULL DEFAULT '',
      submitted_prompt TEXT NOT NULL DEFAULT '',
      params_json TEXT NOT NULL DEFAULT '{}',
      provider_id TEXT,
      provider_name TEXT NOT NULL DEFAULT '',
      profile_id TEXT,
      profile_name TEXT NOT NULL DEFAULT '',
      group_id TEXT,
      group_name TEXT NOT NULL DEFAULT '',
      template_id TEXT,
      template_name TEXT NOT NULL DEFAULT '',
      gateway_job_id TEXT REFERENCES gateway_jobs(id) ON DELETE SET NULL,
      error TEXT NOT NULL DEFAULT '',
      metadata_json TEXT NOT NULL DEFAULT '{}',
      favorite INTEGER NOT NULL DEFAULT 0,
      deleted INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      finished_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_generation_tasks_user_updated ON generation_tasks(user_id, updated_at);
    CREATE INDEX IF NOT EXISTS idx_generation_tasks_status ON generation_tasks(status);
    CREATE INDEX IF NOT EXISTS idx_generation_tasks_group_id ON generation_tasks(group_id);
    CREATE INDEX IF NOT EXISTS idx_generation_tasks_template_id ON generation_tasks(template_id);
    CREATE INDEX IF NOT EXISTS idx_generation_tasks_gateway_job_id ON generation_tasks(gateway_job_id);

    CREATE TABLE IF NOT EXISTS generation_assets (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES generation_tasks(id) ON DELETE CASCADE,
      kind TEXT NOT NULL DEFAULT 'output',
      storage_kind TEXT NOT NULL DEFAULT 'url',
      path TEXT,
      url TEXT,
      mime_type TEXT NOT NULL DEFAULT '',
      bytes INTEGER NOT NULL DEFAULT 0,
      width INTEGER,
      height INTEGER,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK (kind IN ('input', 'mask', 'output'))
    );

    CREATE INDEX IF NOT EXISTS idx_generation_assets_task_id ON generation_assets(task_id);
    CREATE INDEX IF NOT EXISTS idx_generation_assets_kind ON generation_assets(kind);

    CREATE TABLE IF NOT EXISTS announcements (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      level TEXT NOT NULL DEFAULT 'info',
      enabled INTEGER NOT NULL DEFAULT 1,
      starts_at TEXT,
      ends_at TEXT,
      created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_announcements_enabled_window ON announcements(enabled, starts_at, ends_at);

    CREATE TABLE IF NOT EXISTS announcement_reads (
      announcement_id TEXT NOT NULL REFERENCES announcements(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      read_at TEXT,
      dismissed_at TEXT,
      PRIMARY KEY (announcement_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS route_state (
      provider_id TEXT PRIMARY KEY REFERENCES providers(id) ON DELETE CASCADE,
      last_key_id TEXT REFERENCES provider_keys(id) ON DELETE SET NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS gateway_queue_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      concurrency INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 3,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS gateway_jobs (
      id TEXT PRIMARY KEY,
      user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      path TEXT NOT NULL DEFAULT '',
      request_mode TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'queued',
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 3,
      provider_id TEXT REFERENCES providers(id) ON DELETE SET NULL,
      key_id TEXT REFERENCES provider_keys(id) ON DELETE SET NULL,
      http_status INTEGER,
      units INTEGER NOT NULL DEFAULT 0,
      error TEXT NOT NULL DEFAULT '',
      queued_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT,
      updated_at TEXT NOT NULL,
      CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'cancelled', 'expired'))
    );

    CREATE INDEX IF NOT EXISTS idx_gateway_jobs_status_queued_at ON gateway_jobs(status, queued_at);
    CREATE INDEX IF NOT EXISTS idx_gateway_jobs_user_id ON gateway_jobs(user_id);
    CREATE INDEX IF NOT EXISTS idx_gateway_jobs_provider_id ON gateway_jobs(provider_id);

    CREATE TABLE IF NOT EXISTS route_locks (
      id TEXT PRIMARY KEY,
      provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
      key_id TEXT NOT NULL REFERENCES provider_keys(id) ON DELETE CASCADE,
      job_id TEXT REFERENCES gateway_jobs(id) ON DELETE SET NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_route_locks_provider_key ON route_locks(provider_id, key_id);
    CREATE INDEX IF NOT EXISTS idx_route_locks_expires_at ON route_locks(expires_at);

    CREATE TABLE IF NOT EXISTS usage_events (
      id TEXT PRIMARY KEY,
      user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      provider_id TEXT REFERENCES providers(id) ON DELETE SET NULL,
      key_id TEXT REFERENCES provider_keys(id) ON DELETE SET NULL,
      model TEXT NOT NULL DEFAULT '',
      path TEXT NOT NULL DEFAULT '',
      http_status INTEGER,
      success INTEGER NOT NULL DEFAULT 0,
      units INTEGER NOT NULL DEFAULT 0,
      latency_ms INTEGER NOT NULL DEFAULT 0,
      error TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_usage_created_at ON usage_events(created_at);
    CREATE INDEX IF NOT EXISTS idx_usage_user_id ON usage_events(user_id);
    CREATE INDEX IF NOT EXISTS idx_usage_provider_id ON usage_events(provider_id);

    CREATE TABLE IF NOT EXISTS audit_logs (
      id TEXT PRIMARY KEY,
      actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      action TEXT NOT NULL,
      target TEXT NOT NULL DEFAULT '',
      details_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );
  `)

  db.prepare(`
    INSERT OR IGNORE INTO oidc_config (id, updated_at)
    VALUES (1, ?)
  `).run(nowIso())

  runManagedGatewayMigrations(db)

  db.prepare(`
    INSERT OR IGNORE INTO gateway_queue_settings (id, updated_at)
    VALUES (1, ?)
  `).run(nowIso())
}

function tableColumns(db, tableName) {
  return new Set(db.prepare(`PRAGMA table_info(${tableName})`).all().map((column) => column.name))
}

function addColumnIfMissing(db, tableName, columnName, definition) {
  const columns = tableColumns(db, tableName)
  if (!columns.has(columnName)) {
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${definition};`)
  }
}

function runManagedGatewayMigrations(db) {
  addColumnIfMissing(db, 'providers', 'max_concurrent_requests', 'INTEGER')
  addColumnIfMissing(db, 'providers', 'force_responses_stream', 'INTEGER NOT NULL DEFAULT 0')
  addColumnIfMissing(db, 'providers', 'responses_stream_partial_images', 'INTEGER NOT NULL DEFAULT 0')
  addColumnIfMissing(db, 'providers', 'append_size_to_prompt', 'INTEGER NOT NULL DEFAULT 0')
  addColumnIfMissing(db, 'provider_keys', 'max_concurrent_requests', 'INTEGER NOT NULL DEFAULT 1')
  addColumnIfMissing(db, 'oidc_states', 'nonce', 'TEXT')
}

function secretKey(appSecret) {
  return createHash('sha256').update(String(appSecret || '')).digest()
}

export function isManagedPublicMode(env = process.env) {
  const isTruthy = (value) => ['1', 'true', 'yes', 'on'].includes(String(value || '').toLowerCase())
  return env.NODE_ENV === 'production'
    || MANAGED_PUBLIC_ENV_KEYS.some((key) => isTruthy(env[key]))
}

export function assertCanWriteSecret(appSecret = process.env.APP_SECRET || '', label = 'secret') {
  if (isManagedPublicMode() && !appSecret) {
    const err = new Error(`APP_SECRET is required before saving ${label} in production managed mode`)
    err.status = 400
    throw err
  }
}

export function encryptSecret(plainText, appSecret = process.env.APP_SECRET || '') {
  const value = String(plainText || '')
  if (!appSecret) return `${PLAIN_PREFIX}${Buffer.from(value, 'utf8').toString('base64url')}`

  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', secretKey(appSecret), iv)
  const cipherText = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `${SECRET_PREFIX}${iv.toString('base64url')}.${tag.toString('base64url')}.${cipherText.toString('base64url')}`
}

export function decryptSecret(stored, appSecret = process.env.APP_SECRET || '') {
  const value = String(stored || '')
  if (value.startsWith(PLAIN_PREFIX)) {
    return Buffer.from(value.slice(PLAIN_PREFIX.length), 'base64url').toString('utf8')
  }
  if (!value.startsWith(SECRET_PREFIX)) return value
  if (!appSecret) throw new Error('APP_SECRET is required to decrypt stored provider secrets')

  const [ivText, tagText, cipherText] = value.slice(SECRET_PREFIX.length).split('.')
  const decipher = createDecipheriv('aes-256-gcm', secretKey(appSecret), Buffer.from(ivText, 'base64url'))
  decipher.setAuthTag(Buffer.from(tagText, 'base64url'))
  return Buffer.concat([
    decipher.update(Buffer.from(cipherText, 'base64url')),
    decipher.final(),
  ]).toString('utf8')
}

export function hashToken(token) {
  return createHash('sha256').update(String(token)).digest('hex')
}

function rowToProvider(row) {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    baseUrl: row.base_url,
    model: row.model,
    apiMode: row.api_mode,
    priority: row.priority,
    timeout: row.timeout,
    maxConcurrentRequests: row.max_concurrent_requests == null ? null : Math.max(1, Number(row.max_concurrent_requests)),
    forceResponsesStream: Boolean(row.force_responses_stream),
    responsesStreamPartialImages: clampInt(row.responses_stream_partial_images, 0, 0, 3),
    appendSizeToPrompt: Boolean(row.append_size_to_prompt),
    enabled: Boolean(row.enabled),
    notes: row.notes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function rowToProviderKey(row, appSecret, includeSecret = false) {
  const secret = includeSecret ? decryptSecret(row.secret_enc, appSecret) : undefined
  return {
    id: row.id,
    providerId: row.provider_id,
    name: row.name,
    enabled: Boolean(row.enabled),
    maxConcurrentRequests: Math.max(1, Number(row.max_concurrent_requests || 1)),
    secretPreview: row.secret_preview,
    requestCount: row.request_count,
    failureCount: row.failure_count,
    lastUsedAt: row.last_used_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(includeSecret ? { secret } : {}),
  }
}

export function publicUser(row) {
  if (!row) return null
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
    status: row.status,
    quotaLimit: row.quota_limit,
    quotaUsed: row.quota_used,
    hasPassword: Boolean(row.password_hash),
    hasOidc: Boolean(row.oidc_issuer && row.oidc_subject),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function rowToGroup(row) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    enabled: Boolean(row.enabled),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function rowToTemplate(row) {
  return {
    id: row.id,
    scope: row.scope,
    ownerUserId: row.owner_user_id,
    name: row.name,
    body: row.body,
    enabled: Boolean(row.enabled),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function parseJsonColumn(value, fallback) {
  return safeJsonParse(String(value || ''), fallback)
}

function rowToGenerationAsset(row) {
  return {
    id: row.id,
    taskId: row.task_id,
    kind: row.kind,
    storageKind: row.storage_kind,
    url: row.url,
    mimeType: row.mime_type,
    bytes: Number(row.bytes || 0),
    width: row.width == null ? null : Number(row.width),
    height: row.height == null ? null : Number(row.height),
    metadata: parseJsonColumn(row.metadata_json, {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function safeAssetMetadata(metadata) {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return {}
  const safe = { ...metadata }
  delete safe.path
  delete safe.filePath
  delete safe.filesystemPath
  delete safe.absolutePath
  return safe
}

function rowToGenerationTask(row, assets = []) {
  const metadata = parseJsonColumn(row.metadata_json, {})
  return {
    id: row.id,
    userId: row.user_id,
    status: row.status,
    rawPrompt: row.raw_prompt,
    submittedPrompt: row.submitted_prompt,
    prompt: row.submitted_prompt || row.raw_prompt,
    params: parseJsonColumn(row.params_json, {}),
    providerId: row.provider_id,
    providerName: row.provider_name,
    profileId: row.profile_id,
    apiProfileId: row.profile_id,
    profileName: row.profile_name,
    apiProfileName: row.profile_name,
    groupId: row.group_id,
    gatewayGroupId: row.group_id,
    groupName: row.group_name,
    gatewayGroupName: row.group_name,
    templateId: row.template_id,
    promptTemplateId: row.template_id,
    templateName: row.template_name,
    promptTemplateName: row.template_name,
    gatewayJobId: row.gateway_job_id,
    error: row.error || null,
    metadata,
    clientTaskId: metadata.clientTaskId ?? null,
    apiProvider: metadata.apiProvider ?? null,
    apiModel: metadata.apiModel ?? null,
    inputImageIds: Array.isArray(metadata.inputImageIds) ? metadata.inputImageIds : [],
    maskTargetImageId: metadata.maskTargetImageId ?? null,
    maskImageId: metadata.maskImageId ?? null,
    outputImages: Array.isArray(metadata.outputImages) ? metadata.outputImages : [],
    rawImageUrls: Array.isArray(metadata.rawImageUrls) ? metadata.rawImageUrls : [],
    elapsed: typeof metadata.elapsed === 'number' ? metadata.elapsed : null,
    favorite: Boolean(row.favorite),
    deleted: Boolean(row.deleted),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at,
    assets,
  }
}

function rowToAnnouncement(row, readRow = null) {
  return {
    id: row.id,
    title: row.title,
    body: row.body,
    level: row.level,
    enabled: Boolean(row.enabled),
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    readAt: readRow?.read_at || row.read_at || null,
    dismissedAt: readRow?.dismissed_at || row.dismissed_at || null,
    dismissed: Boolean(readRow?.dismissed_at || row.dismissed_at),
    read: Boolean(readRow?.read_at || row.read_at),
  }
}

function normalizeTaskStatus(value, fallback = 'running') {
  const status = String(value || '').trim()
  if (['pending', 'queued', 'running', 'succeeded', 'failed', 'cancelled', 'expired', 'done', 'error'].includes(status)) {
    return status
  }
  return fallback
}

function cleanString(value, fallback = '', maxLength = 4000) {
  if (value == null) return fallback
  return String(value).slice(0, maxLength)
}

function cleanNullableString(value, maxLength = 4000) {
  const text = cleanString(value, '', maxLength).trim()
  return text || null
}

function jsonText(value, fallback = {}) {
  if (value == null) return JSON.stringify(fallback)
  try {
    return JSON.stringify(value)
  } catch {
    return JSON.stringify(fallback)
  }
}

function generationTaskMetadata(input = {}, currentJson = '{}') {
  const current = parseJsonColumn(currentJson, {})
  const metadata = {
    ...current,
    ...(input.metadata && typeof input.metadata === 'object' ? input.metadata : {}),
  }
  for (const key of [
    'clientTaskId',
    'apiProvider',
    'apiModel',
    'inputImageIds',
    'maskTargetImageId',
    'maskImageId',
    'outputImages',
    'rawImageUrls',
    'elapsed',
  ]) {
    if (input[key] !== undefined) metadata[key] = input[key]
  }
  return jsonText(metadata)
}

function normalizeAssetKind(value) {
  return value === 'input' || value === 'mask' || value === 'output' ? value : 'output'
}

function normalizeAnnouncementLevel(value) {
  const level = String(value || '').trim()
  return ['info', 'success', 'warning', 'error'].includes(level) ? level : 'info'
}

function extensionForMime(mimeType) {
  const normalized = String(mimeType || '').toLowerCase().split(';')[0].trim()
  if (normalized === 'image/jpeg') return '.jpg'
  if (normalized === 'image/png') return '.png'
  if (normalized === 'image/webp') return '.webp'
  if (normalized === 'image/gif') return '.gif'
  return extname(normalized) || '.bin'
}

function writeInlineAssetFile(taskId, asset) {
  const dataUrl = typeof asset.dataUrl === 'string' ? asset.dataUrl : ''
  const base64 = typeof asset.b64Json === 'string' ? asset.b64Json : typeof asset.base64 === 'string' ? asset.base64 : ''
  let mimeType = cleanString(asset.mimeType || asset.mime || '', '', 255)
  let payload = ''
  if (dataUrl) {
    const match = dataUrl.match(/^data:([^;,]+)?;base64,(.*)$/s)
    if (!match) return null
    mimeType = mimeType || match[1] || 'application/octet-stream'
    payload = match[2]
  } else if (base64) {
    mimeType = mimeType || 'application/octet-stream'
    payload = base64
  } else {
    return null
  }
  const buffer = Buffer.from(payload, 'base64')
  const assetDir = resolve(process.env.IMAGE_GATEWAY_STUDIO_ASSETS_DIR || process.env.GPT_IMAGE_PLAYGROUND_ASSETS_DIR || process.env.ASSETS_DIR || DEFAULT_ASSET_DIR, taskId)
  mkdirSync(assetDir, { recursive: true })
  const filename = `${randomUUID()}${extensionForMime(mimeType)}`
  const filePath = join(assetDir, filename)
  writeFileSync(filePath, buffer)
  return { path: filePath, mimeType, bytes: buffer.length }
}

function providerGroupIds(db, providerId) {
  return db.prepare(`
    SELECT group_id
    FROM provider_group_members
    WHERE provider_id = ?
    ORDER BY group_id ASC
  `).all(providerId).map((row) => row.group_id)
}

export function userGroupIds(db, userId) {
  return db.prepare(`
    SELECT group_id
    FROM user_group_members
    WHERE user_id = ?
    ORDER BY group_id ASC
  `).all(userId).map((row) => row.group_id)
}

export function getDefaultUserGroupId(db, userId) {
  const row = db.prepare(`
    SELECT group_id
    FROM user_group_members
    WHERE user_id = ? AND is_default = 1
    ORDER BY group_id ASC
    LIMIT 1
  `).get(userId)
  return row?.group_id || null
}

function publicUserWithGroups(db, row) {
  const user = publicUser(row)
  if (!user) return null
  return {
    ...user,
    groupIds: userGroupIds(db, row.id),
    defaultGroupId: getDefaultUserGroupId(db, row.id),
  }
}

function normalizeIdList(value) {
  return Array.isArray(value)
    ? [...new Set(value.map((item) => String(item || '').trim()).filter(Boolean))]
    : []
}

function validGroupIds(db, ids, { enabledOnly = false } = {}) {
  const normalized = normalizeIdList(ids)
  if (!normalized.length) return []
  const placeholders = normalized.map(() => '?').join(',')
  const rows = db.prepare(`
    SELECT id
    FROM provider_groups
    WHERE id IN (${placeholders})
    ${enabledOnly ? 'AND enabled = 1' : ''}
  `).all(...normalized)
  const valid = new Set(rows.map((row) => row.id))
  return normalized.filter((id) => valid.has(id))
}

function replaceProviderGroups(db, providerId, groupIds) {
  db.prepare('DELETE FROM provider_group_members WHERE provider_id = ?').run(providerId)
  const validIds = validGroupIds(db, groupIds)
  const insert = db.prepare('INSERT OR IGNORE INTO provider_group_members (provider_id, group_id) VALUES (?, ?)')
  for (const groupId of validIds) insert.run(providerId, groupId)
}

export function setUserGroups(db, userId, groupIds, defaultGroupId = null) {
  const user = getUserById(db, userId)
  if (!user) {
    const err = new Error('User not found')
    err.status = 404
    throw err
  }
  if (user.role === 'admin') {
    const err = new Error('Owner/admin group assignment is implicit')
    err.status = 400
    throw err
  }
  const validIds = validGroupIds(db, groupIds)
  const defaultId = defaultGroupId && validIds.includes(defaultGroupId) ? defaultGroupId : (validIds[0] || null)
  db.prepare('DELETE FROM user_group_members WHERE user_id = ?').run(userId)
  const insert = db.prepare('INSERT OR IGNORE INTO user_group_members (user_id, group_id, is_default) VALUES (?, ?, ?)')
  for (const groupId of validIds) insert.run(userId, groupId, groupId === defaultId ? 1 : 0)
  return publicUserWithGroups(db, getUserById(db, userId))
}

export function assignDefaultGroupsToUser(db, userId) {
  const ids = getDefaultRegistrationGroupIds(db).filter((id) => isGroupEnabled(db, id))
  if (!ids.length) return publicUserWithGroups(db, getUserById(db, userId))
  return setUserGroups(db, userId, ids, ids[0])
}

export function hasAdmin(db) {
  const row = db.prepare("SELECT COUNT(*) AS count FROM users WHERE role = 'admin'").get()
  return Number(row?.count || 0) > 0
}

export function listUsers(db) {
  return db.prepare('SELECT * FROM users ORDER BY created_at DESC').all().map((row) => publicUserWithGroups(db, row))
}

export function getUserById(db, id) {
  return db.prepare('SELECT * FROM users WHERE id = ?').get(id)
}

export function getUserByEmail(db, email) {
  return db.prepare('SELECT * FROM users WHERE lower(email) = lower(?)').get(String(email || '').trim())
}

export function getUserByOidcSubject(db, issuer, subject) {
  return db.prepare('SELECT * FROM users WHERE oidc_issuer = ? AND oidc_subject = ?').get(issuer, subject)
}

export function createUser(db, input) {
  const role = input.role === 'admin' ? 'admin' : 'user'
  if (role === 'admin' && hasAdmin(db)) {
    const err = new Error('Owner/admin already exists')
    err.status = 409
    throw err
  }

  const timestamp = nowIso()
  const id = randomUUID()
  db.prepare(`
    INSERT INTO users (
      id, email, name, role, status, password_hash, oidc_issuer, oidc_subject,
      quota_limit, quota_used, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
  `).run(
    id,
    String(input.email || '').trim().toLowerCase(),
    String(input.name || '').trim(),
    role,
    input.status === 'disabled' ? 'disabled' : 'active',
    input.passwordHash || null,
    input.oidcIssuer || null,
    input.oidcSubject || null,
    normalizeNullableInt(input.quotaLimit),
    timestamp,
    timestamp,
  )
  if (role === 'user') assignDefaultGroupsToUser(db, id)
  return getUserById(db, id)
}

export function updateOrdinaryUser(db, id, input) {
  const current = getUserById(db, id)
  if (!current) {
    const err = new Error('User not found')
    err.status = 404
    throw err
  }
  if (Object.prototype.hasOwnProperty.call(input, 'role')) {
    const err = new Error('User roles cannot be changed in single-owner managed mode')
    err.status = 400
    throw err
  }
  if (current.role === 'admin') {
    const err = new Error('Owner/admin account cannot be edited from user management')
    err.status = 400
    throw err
  }
  if (input.status != null && input.status !== 'active' && input.status !== 'disabled') {
    const err = new Error('Invalid user status')
    err.status = 400
    throw err
  }

  db.prepare(`
    UPDATE users
    SET status = ?, quota_limit = ?, updated_at = ?
    WHERE id = ?
  `).run(
    input.status == null ? current.status : input.status,
    input.quotaLimit === undefined ? current.quota_limit : normalizeNullableInt(input.quotaLimit),
    nowIso(),
    id,
  )
  return publicUserWithGroups(db, getUserById(db, id))
}

export function listProviders(db, appSecret = process.env.APP_SECRET || '', options = {}) {
  const providers = db.prepare('SELECT * FROM providers ORDER BY priority ASC, name ASC').all().map(rowToProvider)
  const keys = db.prepare('SELECT * FROM provider_keys ORDER BY provider_id ASC, created_at ASC').all()
  const grouped = new Map()
  for (const key of keys) {
    const list = grouped.get(key.provider_id) || []
    list.push(rowToProviderKey(key, appSecret, Boolean(options.includeSecrets)))
    grouped.set(key.provider_id, list)
  }
  return providers.map((provider) => ({
    ...provider,
    groupIds: providerGroupIds(db, provider.id),
    keys: grouped.get(provider.id) || [],
  }))
}

function providerHasUsableKey(provider) {
  return (provider.keys || []).some((key) => key.enabled !== false)
}

export function getGatewayProfileHint(db, { groupId = null, allowMissing = false } = {}) {
  const provider = listProviders(db)
    .filter((item) => item.enabled !== false && providerHasUsableKey(item))
    .filter((item) => !groupId || item.groupIds?.includes(groupId))
    .sort((a, b) => {
      const priority = Number(a.priority ?? 100) - Number(b.priority ?? 100)
      if (priority !== 0) return priority
      return String(a.id).localeCompare(String(b.id))
    })
    .find((item) => providerSupportsMode(item, 'images') || providerSupportsMode(item, 'responses'))

  if (!provider) {
    if (allowMissing) return null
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

export function getRoutingProviders(db, appSecret = process.env.APP_SECRET || '', options = {}) {
  const providers = listProviders(db, appSecret, { includeSecrets: true })
  if (!options.groupId) return providers
  return providers.filter((provider) => provider.groupIds?.includes(options.groupId))
}

export function createProvider(db, input) {
  const timestamp = nowIso()
  const id = randomUUID()
  db.prepare(`
    INSERT INTO providers (
      id, name, type, base_url, model, api_mode, priority, timeout, max_concurrent_requests,
      force_responses_stream, responses_stream_partial_images, append_size_to_prompt, enabled, notes, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    String(input.name || 'OpenAI Compatible').trim(),
    normalizeProviderType(input.type),
    String(input.baseUrl || '').trim().replace(/\/+$/, ''),
    String(input.model || 'gpt-image-2').trim(),
    normalizeApiMode(input.apiMode),
    clampInt(input.priority, 100, -10000, 10000),
    clampInt(input.timeout, 600, 1, 3600),
    normalizeNullablePositiveInt(input.maxConcurrentRequests),
    input.forceResponsesStream === true ? 1 : 0,
    clampInt(input.responsesStreamPartialImages, 0, 0, 3),
    input.appendSizeToPrompt === true ? 1 : 0,
    input.enabled === false ? 0 : 1,
    String(input.notes || '').trim(),
    timestamp,
    timestamp,
  )
  if (Array.isArray(input.groupIds)) replaceProviderGroups(db, id, input.groupIds)
  return listProviders(db).find((provider) => provider.id === id)
}

export function updateProvider(db, id, input) {
  const current = db.prepare('SELECT * FROM providers WHERE id = ?').get(id)
  if (!current) return null
  const timestamp = nowIso()
  db.prepare(`
    UPDATE providers
    SET name = ?, type = ?, base_url = ?, model = ?, api_mode = ?, priority = ?, timeout = ?,
        max_concurrent_requests = ?, force_responses_stream = ?, responses_stream_partial_images = ?,
        append_size_to_prompt = ?, enabled = ?, notes = ?, updated_at = ?
    WHERE id = ?
  `).run(
    input.name == null ? current.name : String(input.name).trim(),
    input.type == null ? current.type : normalizeProviderType(input.type),
    input.baseUrl == null ? current.base_url : String(input.baseUrl).trim().replace(/\/+$/, ''),
    input.model == null ? current.model : String(input.model).trim(),
    input.apiMode == null ? current.api_mode : normalizeApiMode(input.apiMode),
    input.priority == null ? current.priority : clampInt(input.priority, current.priority, -10000, 10000),
    input.timeout == null ? current.timeout : clampInt(input.timeout, current.timeout, 1, 3600),
    input.maxConcurrentRequests === undefined ? current.max_concurrent_requests : normalizeNullablePositiveInt(input.maxConcurrentRequests),
    input.forceResponsesStream == null ? current.force_responses_stream : input.forceResponsesStream === true ? 1 : 0,
    input.responsesStreamPartialImages == null ? current.responses_stream_partial_images : clampInt(input.responsesStreamPartialImages, current.responses_stream_partial_images || 0, 0, 3),
    input.appendSizeToPrompt == null ? current.append_size_to_prompt : input.appendSizeToPrompt === true ? 1 : 0,
    input.enabled == null ? current.enabled : input.enabled === false ? 0 : 1,
    input.notes == null ? current.notes : String(input.notes).trim(),
    timestamp,
    id,
  )
  if (Array.isArray(input.groupIds)) replaceProviderGroups(db, id, input.groupIds)
  return listProviders(db).find((provider) => provider.id === id)
}

export function deleteProvider(db, id) {
  return db.prepare('DELETE FROM providers WHERE id = ?').run(id).changes > 0
}

export function createProviderKey(db, providerId, input, appSecret = process.env.APP_SECRET || '') {
  const provider = db.prepare('SELECT id FROM providers WHERE id = ?').get(providerId)
  if (!provider) return null
  const secret = String(input.secret || input.apiKey || '').trim()
  if (!secret) throw new Error('API key is required')
  assertCanWriteSecret(appSecret, 'provider keys')

  const timestamp = nowIso()
  const id = randomUUID()
  db.prepare(`
    INSERT INTO provider_keys (
      id, provider_id, name, secret_enc, secret_preview, enabled, max_concurrent_requests, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    providerId,
    String(input.name || 'default').trim(),
    encryptSecret(secret, appSecret),
    maskSecret(secret),
    input.enabled === false ? 0 : 1,
    normalizePositiveInt(input.maxConcurrentRequests, 1),
    timestamp,
    timestamp,
  )
  return listProviders(db, appSecret).find((item) => item.id === providerId)?.keys.find((key) => key.id === id)
}

export function updateProviderKey(db, keyId, input, appSecret = process.env.APP_SECRET || '') {
  const current = db.prepare('SELECT * FROM provider_keys WHERE id = ?').get(keyId)
  if (!current) return null
  const secret = typeof input.secret === 'string' || typeof input.apiKey === 'string'
    ? String(input.secret || input.apiKey).trim()
    : null
  if (secret) assertCanWriteSecret(appSecret, 'provider keys')
  const timestamp = nowIso()
  db.prepare(`
    UPDATE provider_keys
    SET name = ?, secret_enc = ?, secret_preview = ?, enabled = ?, max_concurrent_requests = ?, updated_at = ?
    WHERE id = ?
  `).run(
    input.name == null ? current.name : String(input.name).trim(),
    secret ? encryptSecret(secret, appSecret) : current.secret_enc,
    secret ? maskSecret(secret) : current.secret_preview,
    input.enabled == null ? current.enabled : input.enabled === false ? 0 : 1,
    input.maxConcurrentRequests == null ? current.max_concurrent_requests : normalizePositiveInt(input.maxConcurrentRequests, current.max_concurrent_requests || 1),
    timestamp,
    keyId,
  )
  return rowToProviderKey(db.prepare('SELECT * FROM provider_keys WHERE id = ?').get(keyId), appSecret)
}

export function deleteProviderKey(db, keyId) {
  return db.prepare('DELETE FROM provider_keys WHERE id = ?').run(keyId).changes > 0
}

export function createProviderKeysBatch(db, providerId, input, appSecret = process.env.APP_SECRET || '') {
  const secrets = String(input.secrets || input.keys || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  if (!secrets.length) {
    const err = new Error('At least one API key is required')
    err.status = 400
    throw err
  }
  return secrets.map((secret, index) => createProviderKey(db, providerId, {
    name: `Key ${index + 1}`,
    secret,
    enabled: input.enabled !== false,
    maxConcurrentRequests: input.maxConcurrentRequests,
  }, appSecret)).filter(Boolean)
}

export function listGroups(db, { enabledOnly = false } = {}) {
  return db.prepare(`
    SELECT *
    FROM provider_groups
    ${enabledOnly ? 'WHERE enabled = 1' : ''}
    ORDER BY name ASC, created_at ASC
  `).all().map(rowToGroup)
}

export function getGroup(db, groupId) {
  const row = db.prepare('SELECT * FROM provider_groups WHERE id = ?').get(groupId)
  return row ? rowToGroup(row) : null
}

export function isGroupEnabled(db, groupId) {
  const row = db.prepare('SELECT enabled FROM provider_groups WHERE id = ?').get(groupId)
  return Boolean(row?.enabled)
}

export function createGroup(db, input) {
  const timestamp = nowIso()
  const id = randomUUID()
  db.prepare(`
    INSERT INTO provider_groups (id, name, description, enabled, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    id,
    String(input.name || 'New group').trim(),
    String(input.description || '').trim(),
    input.enabled === false ? 0 : 1,
    timestamp,
    timestamp,
  )
  return getGroup(db, id)
}

export function updateGroup(db, groupId, input) {
  const current = db.prepare('SELECT * FROM provider_groups WHERE id = ?').get(groupId)
  if (!current) return null
  db.prepare(`
    UPDATE provider_groups
    SET name = ?, description = ?, enabled = ?, updated_at = ?
    WHERE id = ?
  `).run(
    input.name == null ? current.name : String(input.name).trim(),
    input.description == null ? current.description : String(input.description).trim(),
    input.enabled == null ? current.enabled : input.enabled === false ? 0 : 1,
    nowIso(),
    groupId,
  )
  return getGroup(db, groupId)
}

export function deleteGroup(db, groupId) {
  return db.prepare('DELETE FROM provider_groups WHERE id = ?').run(groupId).changes > 0
}

export function getDefaultRegistrationGroupIds(db) {
  const row = db.prepare("SELECT value FROM managed_settings WHERE key = 'default_user_group_ids_json'").get()
  if (!row?.value) return []
  try {
    return normalizeIdList(JSON.parse(row.value))
  } catch {
    return []
  }
}

export function setDefaultRegistrationGroupIds(db, groupIds) {
  const validIds = validGroupIds(db, groupIds)
  db.prepare(`
    INSERT INTO managed_settings (key, value, updated_at)
    VALUES ('default_user_group_ids_json', ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(JSON.stringify(validIds), nowIso())
  return validIds
}

export function listAllowedGroupsForUser(db, user) {
  if (!user) return []
  const withGatewayProfile = (group) => {
    const gatewayProfile = getGatewayProfileHint(db, { groupId: group.id, allowMissing: true })
    return gatewayProfile
      ? { ...group, gatewayProfile }
      : group
  }
  if (user.role === 'admin') return listGroups(db, { enabledOnly: true }).map(withGatewayProfile)
  const rows = db.prepare(`
    SELECT provider_groups.*
    FROM user_group_members
    JOIN provider_groups ON provider_groups.id = user_group_members.group_id
    WHERE user_group_members.user_id = ? AND provider_groups.enabled = 1
    ORDER BY provider_groups.name ASC, provider_groups.created_at ASC
  `).all(user.id)
  return rows.map(rowToGroup).map(withGatewayProfile)
}

export function resolveGatewayGroupForUser(db, user, requestedGroupId) {
  const groupsExist = db.prepare('SELECT COUNT(*) AS count FROM provider_groups WHERE enabled = 1').get()
  if (Number(groupsExist?.count || 0) <= 0) return null

  const requested = String(requestedGroupId || '').trim()
  if (user.role === 'admin') {
    if (requested) {
      if (!isGroupEnabled(db, requested)) {
        const err = new Error('Gateway group is not available')
        err.status = 403
        throw err
      }
      return requested
    }
    return null
  }

  const allowedIds = userGroupIds(db, user.id).filter((id) => isGroupEnabled(db, id))
  if (!allowedIds.length) {
    const err = new Error('No gateway group is assigned to this user')
    err.status = 403
    throw err
  }
  if (requested) {
    if (!allowedIds.includes(requested)) {
      const err = new Error('Gateway group is not assigned to this user')
      err.status = 403
      throw err
    }
    return requested
  }
  const defaultId = getDefaultUserGroupId(db, user.id)
  if (defaultId && allowedIds.includes(defaultId)) return defaultId
  return allowedIds[0] || null
}

export function listTemplates(db, user = null, { includeDisabled = false, scope = null } = {}) {
  const clauses = []
  const params = []
  if (!includeDisabled) clauses.push('enabled = 1')
  if (scope === 'shared') clauses.push("scope = 'shared'")
  else if (scope === 'user') {
    clauses.push("scope = 'user'")
    clauses.push('owner_user_id = ?')
    params.push(user?.id || '')
  } else if (user?.id) {
    clauses.push("(scope = 'shared' OR (scope = 'user' AND owner_user_id = ?))")
    params.push(user.id)
  } else {
    clauses.push("scope = 'shared'")
  }
  return db.prepare(`
    SELECT *
    FROM prompt_templates
    ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}
    ORDER BY scope ASC, name ASC, created_at ASC
  `).all(...params).map(rowToTemplate)
}

export function createTemplate(db, input, user = null, forcedScope = null) {
  const scope = forcedScope || (input.scope === 'shared' ? 'shared' : 'user')
  const ownerUserId = scope === 'user' ? user?.id : null
  if (scope === 'user' && !ownerUserId) {
    const err = new Error('Template owner is required')
    err.status = 400
    throw err
  }
  const timestamp = nowIso()
  const id = randomUUID()
  db.prepare(`
    INSERT INTO prompt_templates (id, scope, owner_user_id, name, body, enabled, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    scope,
    ownerUserId,
    String(input.name || 'New template').trim(),
    String(input.body || '').trim(),
    input.enabled === false ? 0 : 1,
    timestamp,
    timestamp,
  )
  return rowToTemplate(db.prepare('SELECT * FROM prompt_templates WHERE id = ?').get(id))
}

export function updateTemplate(db, templateId, input, user = null, { admin = false, scope = null } = {}) {
  const current = db.prepare('SELECT * FROM prompt_templates WHERE id = ?').get(templateId)
  if (!current) return null
  if (scope && current.scope !== scope) return null
  if (!admin && (current.scope !== 'user' || current.owner_user_id !== user?.id)) {
    const err = new Error('Template not found')
    err.status = 404
    throw err
  }
  db.prepare(`
    UPDATE prompt_templates
    SET name = ?, body = ?, enabled = ?, updated_at = ?
    WHERE id = ?
  `).run(
    input.name == null ? current.name : String(input.name).trim(),
    input.body == null ? current.body : String(input.body).trim(),
    input.enabled == null ? current.enabled : input.enabled === false ? 0 : 1,
    nowIso(),
    templateId,
  )
  return rowToTemplate(db.prepare('SELECT * FROM prompt_templates WHERE id = ?').get(templateId))
}

export function deleteTemplate(db, templateId, user = null, { admin = false, scope = null } = {}) {
  const current = db.prepare('SELECT * FROM prompt_templates WHERE id = ?').get(templateId)
  if (!current) return false
  if (scope && current.scope !== scope) return false
  if (!admin && (current.scope !== 'user' || current.owner_user_id !== user?.id)) return false
  return db.prepare('DELETE FROM prompt_templates WHERE id = ?').run(templateId).changes > 0
}

function replaceGenerationAssets(db, taskId, assets = []) {
  if (!Array.isArray(assets)) return
  db.prepare('DELETE FROM generation_assets WHERE task_id = ?').run(taskId)
  const timestamp = nowIso()
  const insert = db.prepare(`
    INSERT INTO generation_assets (
      id, task_id, kind, storage_kind, path, url, mime_type, bytes, width, height,
      metadata_json, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  for (const asset of assets) {
    if (!asset || typeof asset !== 'object') continue
    const storedFile = writeInlineAssetFile(taskId, asset)
    const url = cleanNullableString(asset.url || asset.rawUrl || (!storedFile ? asset.dataUrl : null), 500_000)
    const requestedStorageKind = cleanString(asset.storageKind || (url ? 'url' : 'metadata'), 'metadata', 64)
    const storageKind = storedFile ? 'file' : (requestedStorageKind === 'file' ? 'metadata' : requestedStorageKind)
    insert.run(
      cleanString(asset.id || randomUUID(), randomUUID(), 128),
      taskId,
      normalizeAssetKind(asset.kind),
      storageKind,
      storedFile?.path || null,
      url,
      storedFile?.mimeType || cleanString(asset.mimeType || asset.mime || '', '', 255),
      storedFile?.bytes || Math.max(0, Number(asset.bytes || 0)),
      normalizeNullableInt(asset.width),
      normalizeNullableInt(asset.height),
      jsonText(safeAssetMetadata(asset.metadata)),
      timestamp,
      timestamp,
    )
  }
}

export function listGenerationAssets(db, taskId) {
  return db.prepare(`
    SELECT *
    FROM generation_assets
    WHERE task_id = ?
    ORDER BY created_at ASC, id ASC
  `).all(taskId).map(rowToGenerationAsset)
}

export function getGenerationTask(db, taskId, { userId = null, includeDeleted = false } = {}) {
  const clauses = ['id = ?']
  const params = [taskId]
  if (userId) {
    clauses.push('user_id = ?')
    params.push(userId)
  }
  if (!includeDeleted) clauses.push('deleted = 0')
  const row = db.prepare(`
    SELECT *
    FROM generation_tasks
    WHERE ${clauses.join(' AND ')}
  `).get(...params)
  return row ? rowToGenerationTask(row, listGenerationAssets(db, row.id)) : null
}

export function listGenerationTasks(db, filters = {}) {
  const clauses = []
  const params = []
  if (!filters.includeDeleted) clauses.push('generation_tasks.deleted = 0')
  if (filters.userId) {
    clauses.push('generation_tasks.user_id = ?')
    params.push(filters.userId)
  }
  if (filters.status) {
    clauses.push('generation_tasks.status = ?')
    params.push(normalizeTaskStatus(filters.status, filters.status))
  }
  if (filters.groupId) {
    clauses.push('generation_tasks.group_id = ?')
    params.push(filters.groupId)
  }
  if (filters.templateId) {
    clauses.push('generation_tasks.template_id = ?')
    params.push(filters.templateId)
  }
  if (filters.createdFrom) {
    clauses.push('generation_tasks.created_at >= ?')
    params.push(filters.createdFrom)
  }
  if (filters.createdTo) {
    clauses.push('generation_tasks.created_at <= ?')
    params.push(filters.createdTo)
  }
  const limit = clampInt(filters.limit, 100, 1, 500)
  const rows = db.prepare(`
    SELECT generation_tasks.*, users.email AS user_email
    FROM generation_tasks
    LEFT JOIN users ON users.id = generation_tasks.user_id
    ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}
    ORDER BY generation_tasks.updated_at DESC, generation_tasks.created_at DESC
    LIMIT ?
  `).all(...params, limit)
  return rows.map((row) => ({
    ...rowToGenerationTask(row, listGenerationAssets(db, row.id)),
    userEmail: row.user_email || null,
  }))
}

export function createGenerationTask(db, user, input = {}) {
  if (!user?.id) {
    const err = new Error('Task owner is required')
    err.status = 400
    throw err
  }
  const timestamp = nowIso()
  const id = randomUUID()
  const status = normalizeTaskStatus(input.status, 'running')
  const rawPrompt = cleanString(input.rawPrompt ?? input.raw_prompt ?? input.prompt, '', 100_000)
  const submittedPrompt = cleanString(input.submittedPrompt ?? input.submitted_prompt ?? input.prompt ?? rawPrompt, rawPrompt, 100_000)
  db.prepare(`
    INSERT INTO generation_tasks (
      id, user_id, status, raw_prompt, submitted_prompt, params_json,
      provider_id, provider_name, profile_id, profile_name, group_id, group_name,
      template_id, template_name, gateway_job_id, error, metadata_json, favorite, deleted,
      created_at, updated_at, finished_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
  `).run(
    id,
    user.id,
    status,
    rawPrompt,
    submittedPrompt,
    jsonText(input.params || {}),
    cleanNullableString(input.providerId ?? input.provider_id, 255),
    cleanString(input.providerName ?? input.provider_name, '', 255),
    cleanNullableString(input.profileId ?? input.profile_id ?? input.apiProfileId, 255),
    cleanString(input.profileName ?? input.profile_name ?? input.apiProfileName, '', 255),
    cleanNullableString(input.groupId ?? input.group_id ?? input.gatewayGroupId, 255),
    cleanString(input.groupName ?? input.group_name ?? input.gatewayGroupName, '', 255),
    cleanNullableString(input.templateId ?? input.template_id ?? input.promptTemplateId, 255),
    cleanString(input.templateName ?? input.template_name ?? input.promptTemplateName, '', 255),
    cleanNullableString(input.gatewayJobId ?? input.gateway_job_id, 255),
    cleanString(input.error, '', 4000),
    generationTaskMetadata(input),
    input.favorite || input.isFavorite ? 1 : 0,
    timestamp,
    timestamp,
    input.finishedAt ?? input.finished_at ?? (['succeeded', 'failed', 'cancelled', 'expired', 'done', 'error'].includes(status) ? timestamp : null),
  )
  replaceGenerationAssets(db, id, input.assets)
  return getGenerationTask(db, id, { userId: user.id })
}

export function updateGenerationTask(db, taskId, user, input = {}, { admin = false } = {}) {
  const current = db.prepare('SELECT * FROM generation_tasks WHERE id = ?').get(taskId)
  if (!current || current.deleted) return null
  if (!admin && current.user_id !== user?.id) {
    const err = new Error('Task not found')
    err.status = 404
    throw err
  }
  const status = input.status == null ? current.status : normalizeTaskStatus(input.status, current.status)
  const timestamp = nowIso()
  const finishedAt = input.finishedAt !== undefined || input.finished_at !== undefined
    ? input.finishedAt ?? input.finished_at
    : current.finished_at || (['succeeded', 'failed', 'cancelled', 'expired', 'done', 'error'].includes(status) ? timestamp : null)
  db.prepare(`
    UPDATE generation_tasks
    SET status = ?,
        raw_prompt = ?,
        submitted_prompt = ?,
        params_json = ?,
        provider_id = ?,
        provider_name = ?,
        profile_id = ?,
        profile_name = ?,
        group_id = ?,
        group_name = ?,
        template_id = ?,
        template_name = ?,
        gateway_job_id = ?,
        error = ?,
        metadata_json = ?,
        favorite = ?,
        updated_at = ?,
        finished_at = ?
    WHERE id = ?
  `).run(
    status,
    input.rawPrompt == null && input.raw_prompt == null ? current.raw_prompt : cleanString(input.rawPrompt ?? input.raw_prompt, current.raw_prompt, 100_000),
    input.submittedPrompt == null && input.submitted_prompt == null && input.prompt == null ? current.submitted_prompt : cleanString(input.submittedPrompt ?? input.submitted_prompt ?? input.prompt, current.submitted_prompt, 100_000),
    input.params == null ? current.params_json : jsonText(input.params || {}),
    input.providerId === undefined && input.provider_id === undefined ? current.provider_id : cleanNullableString(input.providerId ?? input.provider_id, 255),
    input.providerName === undefined && input.provider_name === undefined ? current.provider_name : cleanString(input.providerName ?? input.provider_name, '', 255),
    input.profileId === undefined && input.profile_id === undefined && input.apiProfileId === undefined ? current.profile_id : cleanNullableString(input.profileId ?? input.profile_id ?? input.apiProfileId, 255),
    input.profileName === undefined && input.profile_name === undefined && input.apiProfileName === undefined ? current.profile_name : cleanString(input.profileName ?? input.profile_name ?? input.apiProfileName, '', 255),
    input.groupId === undefined && input.group_id === undefined && input.gatewayGroupId === undefined ? current.group_id : cleanNullableString(input.groupId ?? input.group_id ?? input.gatewayGroupId, 255),
    input.groupName === undefined && input.group_name === undefined && input.gatewayGroupName === undefined ? current.group_name : cleanString(input.groupName ?? input.group_name ?? input.gatewayGroupName, '', 255),
    input.templateId === undefined && input.template_id === undefined && input.promptTemplateId === undefined ? current.template_id : cleanNullableString(input.templateId ?? input.template_id ?? input.promptTemplateId, 255),
    input.templateName === undefined && input.template_name === undefined && input.promptTemplateName === undefined ? current.template_name : cleanString(input.templateName ?? input.template_name ?? input.promptTemplateName, '', 255),
    input.gatewayJobId === undefined && input.gateway_job_id === undefined ? current.gateway_job_id : cleanNullableString(input.gatewayJobId ?? input.gateway_job_id, 255),
    input.error == null ? current.error : cleanString(input.error, '', 4000),
    generationTaskMetadata(input, current.metadata_json),
    input.favorite == null && input.isFavorite == null ? current.favorite : input.favorite || input.isFavorite ? 1 : 0,
    timestamp,
    finishedAt,
    taskId,
  )
  if (Array.isArray(input.assets)) replaceGenerationAssets(db, taskId, input.assets)
  return getGenerationTask(db, taskId, { userId: admin ? null : user?.id, includeDeleted: admin })
}

export function softDeleteGenerationTask(db, taskId, user = null, { admin = false } = {}) {
  const current = db.prepare('SELECT * FROM generation_tasks WHERE id = ? AND deleted = 0').get(taskId)
  if (!current) return false
  if (!admin && current.user_id !== user?.id) return false
  return db.prepare(`
    UPDATE generation_tasks
    SET deleted = 1, updated_at = ?
    WHERE id = ?
  `).run(nowIso(), taskId).changes > 0
}

export function getManagedStorageSummary(db) {
  const taskStatusRows = db.prepare(`
    SELECT status, COUNT(*) AS count
    FROM generation_tasks
    WHERE deleted = 0
    GROUP BY status
    ORDER BY count DESC, status ASC
  `).all().map((row) => ({ status: row.status, count: Number(row.count || 0) }))
  const userRows = db.prepare(`
    SELECT generation_tasks.user_id AS userId, users.email AS email, COUNT(*) AS tasks
    FROM generation_tasks
    LEFT JOIN users ON users.id = generation_tasks.user_id
    WHERE generation_tasks.deleted = 0
    GROUP BY generation_tasks.user_id
    ORDER BY tasks DESC
    LIMIT 50
  `).all().map((row) => ({ userId: row.userId, email: row.email || null, tasks: Number(row.tasks || 0) }))
  const assetKindRows = db.prepare(`
    SELECT kind, COUNT(*) AS count, COALESCE(SUM(bytes), 0) AS bytes
    FROM generation_assets
    JOIN generation_tasks ON generation_tasks.id = generation_assets.task_id
    WHERE generation_tasks.deleted = 0
    GROUP BY kind
    ORDER BY bytes DESC, count DESC
  `).all().map((row) => ({ kind: row.kind, count: Number(row.count || 0), bytes: Number(row.bytes || 0) }))
  const totals = db.prepare(`
    SELECT
      COUNT(DISTINCT generation_tasks.id) AS tasks,
      COUNT(generation_assets.id) AS assets,
      COALESCE(SUM(generation_assets.bytes), 0) AS bytes
    FROM generation_tasks
    LEFT JOIN generation_assets ON generation_assets.task_id = generation_tasks.id
    WHERE generation_tasks.deleted = 0
  `).get()
  return {
    totals: {
      tasks: Number(totals?.tasks || 0),
      assets: Number(totals?.assets || 0),
      bytes: Number(totals?.bytes || 0),
    },
    byStatus: taskStatusRows,
    byUser: userRows,
    byKind: assetKindRows,
  }
}

export function listAnnouncements(db, { admin = false, userId = null } = {}) {
  const now = nowIso()
  const rows = admin
    ? db.prepare(`
      SELECT announcements.*, announcement_reads.read_at, announcement_reads.dismissed_at
      FROM announcements
      LEFT JOIN announcement_reads
        ON announcement_reads.announcement_id = announcements.id
        AND announcement_reads.user_id = ?
      ORDER BY announcements.created_at DESC
    `).all(userId || '')
    : db.prepare(`
      SELECT announcements.*, announcement_reads.read_at, announcement_reads.dismissed_at
      FROM announcements
      LEFT JOIN announcement_reads
        ON announcement_reads.announcement_id = announcements.id
        AND announcement_reads.user_id = ?
      WHERE announcements.enabled = 1
        AND (announcements.starts_at IS NULL OR announcements.starts_at <= ?)
        AND (announcements.ends_at IS NULL OR announcements.ends_at > ?)
        AND announcement_reads.dismissed_at IS NULL
      ORDER BY announcements.created_at DESC
    `).all(userId || '', now, now)
  return rows.map((row) => rowToAnnouncement(row))
}

export function createAnnouncement(db, input = {}, actorUserId = null) {
  const title = cleanString(input.title, '', 500).trim()
  if (!title) {
    const err = new Error('Announcement title is required')
    err.status = 400
    throw err
  }
  const timestamp = nowIso()
  const id = randomUUID()
  db.prepare(`
    INSERT INTO announcements (
      id, title, body, level, enabled, starts_at, ends_at, created_by, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    title,
    cleanString(input.body, '', 20_000),
    normalizeAnnouncementLevel(input.level),
    input.enabled === false ? 0 : 1,
    cleanNullableString(input.startsAt ?? input.starts_at, 64),
    cleanNullableString(input.endsAt ?? input.ends_at, 64),
    actorUserId || null,
    timestamp,
    timestamp,
  )
  return rowToAnnouncement(db.prepare('SELECT * FROM announcements WHERE id = ?').get(id))
}

export function updateAnnouncement(db, announcementId, input = {}) {
  const current = db.prepare('SELECT * FROM announcements WHERE id = ?').get(announcementId)
  if (!current) return null
  db.prepare(`
    UPDATE announcements
    SET title = ?,
        body = ?,
        level = ?,
        enabled = ?,
        starts_at = ?,
        ends_at = ?,
        updated_at = ?
    WHERE id = ?
  `).run(
    input.title == null ? current.title : cleanString(input.title, current.title, 500).trim(),
    input.body == null ? current.body : cleanString(input.body, current.body, 20_000),
    input.level == null ? current.level : normalizeAnnouncementLevel(input.level),
    input.enabled == null ? current.enabled : input.enabled === false ? 0 : 1,
    input.startsAt === undefined && input.starts_at === undefined ? current.starts_at : cleanNullableString(input.startsAt ?? input.starts_at, 64),
    input.endsAt === undefined && input.ends_at === undefined ? current.ends_at : cleanNullableString(input.endsAt ?? input.ends_at, 64),
    nowIso(),
    announcementId,
  )
  return rowToAnnouncement(db.prepare('SELECT * FROM announcements WHERE id = ?').get(announcementId))
}

export function deleteAnnouncement(db, announcementId) {
  return db.prepare('DELETE FROM announcements WHERE id = ?').run(announcementId).changes > 0
}

export function dismissAnnouncement(db, announcementId, userId) {
  const announcement = db.prepare('SELECT id FROM announcements WHERE id = ?').get(announcementId)
  if (!announcement) return null
  const timestamp = nowIso()
  db.prepare(`
    INSERT INTO announcement_reads (announcement_id, user_id, read_at, dismissed_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(announcement_id, user_id) DO UPDATE SET
      read_at = COALESCE(announcement_reads.read_at, excluded.read_at),
      dismissed_at = excluded.dismissed_at
  `).run(announcementId, userId, timestamp, timestamp)
  const row = db.prepare(`
    SELECT announcements.*, announcement_reads.read_at, announcement_reads.dismissed_at
    FROM announcements
    LEFT JOIN announcement_reads
      ON announcement_reads.announcement_id = announcements.id
      AND announcement_reads.user_id = ?
    WHERE announcements.id = ?
  `).get(userId, announcementId)
  return row ? rowToAnnouncement(row) : null
}

export function getGatewayQueueSettings(db) {
  const row = db.prepare('SELECT * FROM gateway_queue_settings WHERE id = 1').get()
  return {
    concurrency: Math.max(0, Number(row?.concurrency || 0)),
    maxAttempts: normalizePositiveInt(row?.max_attempts ?? 3, 3, 20),
    updatedAt: row?.updated_at || null,
  }
}

export function updateGatewayQueueSettings(db, input) {
  const current = getGatewayQueueSettings(db)
  const concurrency = input.concurrency == null
    ? current.concurrency
    : clampInt(input.concurrency, current.concurrency, 0, 1000)
  const maxAttempts = input.maxAttempts == null
    ? current.maxAttempts
    : normalizePositiveInt(input.maxAttempts, current.maxAttempts, 20)
  const timestamp = nowIso()
  db.prepare(`
    INSERT INTO gateway_queue_settings (id, concurrency, max_attempts, updated_at)
    VALUES (1, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      concurrency = excluded.concurrency,
      max_attempts = excluded.max_attempts,
      updated_at = excluded.updated_at
  `).run(concurrency, maxAttempts, timestamp)
  return getGatewayQueueSettings(db)
}

export function cleanExpiredRouteLocks(db) {
  return db.prepare('DELETE FROM route_locks WHERE expires_at <= ?').run(nowIso()).changes
}

export function expireStaleGatewayJobs(db, staleSeconds = DEFAULT_GATEWAY_QUEUE_STALE_SECONDS) {
  cleanExpiredRouteLocks(db)
  const seconds = normalizePositiveInt(staleSeconds, DEFAULT_GATEWAY_QUEUE_STALE_SECONDS, 24 * 60 * 60)
  const timestamp = nowIso()
  const cutoff = new Date(Date.now() - seconds * 1000).toISOString()
  return db.prepare(`
    UPDATE gateway_jobs
    SET status = 'expired',
        error = CASE WHEN error = '' THEN 'Gateway request expired before completion' ELSE error END,
        finished_at = COALESCE(finished_at, ?),
        updated_at = ?
    WHERE (
      status = 'queued'
      AND updated_at <= ?
    ) OR (
      status = 'running'
      AND updated_at <= ?
      AND NOT EXISTS (
        SELECT 1
        FROM route_locks
        WHERE route_locks.job_id = gateway_jobs.id
          AND route_locks.expires_at > ?
      )
    )
  `).run(timestamp, timestamp, cutoff, cutoff, timestamp).changes
}

export function createGatewayJob(db, input) {
  const settings = getGatewayQueueSettings(db)
  const timestamp = nowIso()
  const id = randomUUID()
  db.prepare(`
    INSERT INTO gateway_jobs (
      id, user_id, path, request_mode, status, attempts, max_attempts, units,
      queued_at, updated_at
    )
    VALUES (?, ?, ?, ?, 'queued', 0, ?, ?, ?, ?)
  `).run(
    id,
    input.userId || null,
    String(input.path || ''),
    String(input.requestMode || ''),
    input.maxAttempts == null ? settings.maxAttempts : normalizePositiveInt(input.maxAttempts, settings.maxAttempts, 20),
    Math.max(0, Number(input.units || 0)),
    timestamp,
    timestamp,
  )
  return db.prepare('SELECT * FROM gateway_jobs WHERE id = ?').get(id)
}

export function markGatewayJobRunning(db, jobId, route) {
  db.prepare(`
    UPDATE gateway_jobs
    SET status = 'running',
        attempts = attempts + 1,
        provider_id = ?,
        key_id = ?,
        started_at = COALESCE(started_at, ?),
        updated_at = ?
    WHERE id = ?
  `).run(route.provider.id, route.key.id, nowIso(), nowIso(), jobId)
  return db.prepare('SELECT * FROM gateway_jobs WHERE id = ?').get(jobId)
}

export function touchGatewayJob(db, jobId) {
  return db.prepare(`
    UPDATE gateway_jobs
    SET updated_at = ?
    WHERE id = ? AND status IN ('queued', 'running')
  `).run(nowIso(), jobId).changes > 0
}

export function markGatewayJobQueued(db, jobId, error = '') {
  db.prepare(`
    UPDATE gateway_jobs
    SET status = 'queued',
        error = ?,
        updated_at = ?
    WHERE id = ?
  `).run(sanitizePersistedError(error).slice(0, 1000), nowIso(), jobId)
}

export function finishGatewayJob(db, jobId, input) {
  const status = input.status === 'succeeded'
    ? 'succeeded'
    : input.status === 'cancelled'
      ? 'cancelled'
      : input.status === 'expired'
        ? 'expired'
        : 'failed'
  db.prepare(`
    UPDATE gateway_jobs
    SET status = ?,
        http_status = ?,
        error = ?,
        finished_at = ?,
        updated_at = ?
    WHERE id = ?
  `).run(
    status,
    input.httpStatus ?? null,
    sanitizePersistedError(input.error, { httpStatus: input.httpStatus }).slice(0, 1000),
    nowIso(),
    nowIso(),
    jobId,
  )
}

function providerKeyCapacitySum(keys) {
  return keys.reduce((total, key) => total + normalizePositiveInt(key.max_concurrent_requests, 1), 0)
}

function effectiveProviderCapacity(provider, keys) {
  const keyCapacity = providerKeyCapacitySum(keys)
  if (keyCapacity <= 0) return 0
  if (provider.max_concurrent_requests == null) return keyCapacity
  return Math.min(normalizePositiveInt(provider.max_concurrent_requests, 1), keyCapacity)
}

export function getRouteCapacitySnapshot(db) {
  cleanExpiredRouteLocks(db)
  const providers = db.prepare(`
    SELECT * FROM providers
    ORDER BY priority ASC, id ASC
  `).all()
  const keys = db.prepare(`
    SELECT * FROM provider_keys
    ORDER BY provider_id ASC, id ASC
  `).all()
  const activeRows = db.prepare(`
    SELECT provider_id, key_id, COUNT(*) AS active
    FROM route_locks
    WHERE expires_at > ?
    GROUP BY provider_id, key_id
  `).all(nowIso())

  const activeByKey = new Map(activeRows.map((row) => [`${row.provider_id}:${row.key_id}`, Number(row.active || 0)]))
  const keysByProvider = new Map()
  for (const key of keys) {
    if (!key.enabled) continue
    const list = keysByProvider.get(key.provider_id) || []
    list.push(key)
    keysByProvider.set(key.provider_id, list)
  }

  let autoCapacity = 0
  let active = 0
  const routes = providers.map((provider) => {
    const providerKeys = keysByProvider.get(provider.id) || []
    const providerActive = providerKeys.reduce((total, key) => total + (activeByKey.get(`${provider.id}:${key.id}`) || 0), 0)
    const capacity = provider.enabled ? effectiveProviderCapacity(provider, providerKeys) : 0
    autoCapacity += capacity
    active += providerActive
    return {
      providerId: provider.id,
      providerName: provider.name,
      enabled: Boolean(provider.enabled),
      maxConcurrentRequests: provider.max_concurrent_requests == null ? null : Math.max(1, Number(provider.max_concurrent_requests)),
      capacity,
      active: providerActive,
      available: Math.max(0, capacity - providerActive),
      keys: providerKeys.map((key) => {
        const keyActive = activeByKey.get(`${provider.id}:${key.id}`) || 0
        const keyCapacity = normalizePositiveInt(key.max_concurrent_requests, 1)
        return {
          keyId: key.id,
          keyName: key.name,
          enabled: Boolean(key.enabled),
          maxConcurrentRequests: keyCapacity,
          capacity: keyCapacity,
          active: keyActive,
          available: Math.max(0, keyCapacity - keyActive),
        }
      }),
    }
  })

  return { autoCapacity, active, routes }
}

export function getQueueSummary(db) {
  const rows = db.prepare(`
    SELECT status, COUNT(*) AS count
    FROM gateway_jobs
    GROUP BY status
  `).all()
  const byStatus = Object.fromEntries(rows.map((row) => [row.status, Number(row.count || 0)]))
  const recent = db.prepare(`
    SELECT
      gateway_jobs.*,
      users.email AS userEmail,
      providers.name AS providerName,
      provider_keys.name AS keyName
    FROM gateway_jobs
    LEFT JOIN users ON users.id = gateway_jobs.user_id
    LEFT JOIN providers ON providers.id = gateway_jobs.provider_id
    LEFT JOIN provider_keys ON provider_keys.id = gateway_jobs.key_id
    ORDER BY gateway_jobs.queued_at DESC
    LIMIT 30
  `).all()
  return {
    queued: byStatus.queued || 0,
    running: byStatus.running || 0,
    succeeded: byStatus.succeeded || 0,
    failed: byStatus.failed || 0,
    cancelled: byStatus.cancelled || 0,
    expired: byStatus.expired || 0,
    recent,
  }
}

export function getGatewayQueueSnapshot(db) {
  expireStaleGatewayJobs(db)
  const settings = getGatewayQueueSettings(db)
  const routeCapacity = getRouteCapacitySnapshot(db)
  return {
    settings,
    summary: getQueueSummary(db),
    capacity: {
      configuredConcurrency: settings.concurrency,
      effectiveConcurrency: settings.concurrency > 0
        ? Math.min(settings.concurrency, routeCapacity.autoCapacity)
        : routeCapacity.autoCapacity,
      autoCapacity: routeCapacity.autoCapacity,
      active: routeCapacity.active,
      available: Math.max(0, (settings.concurrency > 0 ? Math.min(settings.concurrency, routeCapacity.autoCapacity) : routeCapacity.autoCapacity) - routeCapacity.active),
      routes: routeCapacity.routes,
    },
  }
}

export function normalizeApiMode(value) {
  return value === 'images' || value === 'responses' || value === 'both' ? value : 'both'
}

export function normalizeProviderType(value) {
  const type = String(value || 'openai-compatible').trim()
  if (type === 'openai-images' || type === 'responses-image' || type === 'custom-http') return type
  return 'openai-compatible'
}

export function normalizePositiveInt(value, fallback = 1, max = 1000) {
  return clampInt(value, fallback, 1, max)
}

export function normalizeNullablePositiveInt(value, max = 1000) {
  if (value === null || value === undefined || value === '') return null
  return normalizePositiveInt(value, 1, max)
}

export function writeAuditLog(db, actorUserId, action, target = '', details = {}) {
  db.prepare(`
    INSERT INTO audit_logs (id, actor_user_id, action, target, details_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(randomUUID(), actorUserId || null, action, target, JSON.stringify(details), nowIso())
}
