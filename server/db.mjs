import { randomBytes, createCipheriv, createDecipheriv, createHash, randomUUID } from 'node:crypto'
import { dirname, resolve } from 'node:path'
import { mkdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { clampInt, maskSecret, normalizeNullableInt, nowIso } from './core.mjs'

const DEFAULT_DB_PATH = 'data/gpt-image-playground.sqlite'
const SECRET_PREFIX = 'enc:v1:'
const PLAIN_PREFIX = 'plain:v1:'
const DEFAULT_GATEWAY_QUEUE_STALE_SECONDS = 15 * 60

export function getDatabasePath() {
  return process.env.GPT_IMAGE_PLAYGROUND_DB || process.env.DATABASE_PATH || DEFAULT_DB_PATH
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
  addColumnIfMissing(db, 'provider_keys', 'max_concurrent_requests', 'INTEGER NOT NULL DEFAULT 1')
}

function secretKey(appSecret) {
  return createHash('sha256').update(String(appSecret || '')).digest()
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

export function hasAdmin(db) {
  const row = db.prepare("SELECT COUNT(*) AS count FROM users WHERE role = 'admin'").get()
  return Number(row?.count || 0) > 0
}

export function listUsers(db) {
  return db.prepare('SELECT * FROM users ORDER BY created_at DESC').all().map(publicUser)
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
  return publicUser(getUserById(db, id))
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
    keys: grouped.get(provider.id) || [],
  }))
}

export function getRoutingProviders(db, appSecret = process.env.APP_SECRET || '') {
  return listProviders(db, appSecret, { includeSecrets: true })
}

export function createProvider(db, input) {
  const timestamp = nowIso()
  const id = randomUUID()
  db.prepare(`
    INSERT INTO providers (
      id, name, type, base_url, model, api_mode, priority, timeout, max_concurrent_requests,
      force_responses_stream, responses_stream_partial_images, enabled, notes, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
    input.enabled === false ? 0 : 1,
    String(input.notes || '').trim(),
    timestamp,
    timestamp,
  )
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
        enabled = ?, notes = ?, updated_at = ?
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
    input.enabled == null ? current.enabled : input.enabled === false ? 0 : 1,
    input.notes == null ? current.notes : String(input.notes).trim(),
    timestamp,
    id,
  )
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
  `).run(String(error || '').slice(0, 1000), nowIso(), jobId)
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
    String(input.error || '').slice(0, 1000),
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
