import { afterEach, describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createProvider,
  createProviderKey,
  getDatabasePath,
  openDatabase,
} from './db.mjs'
import { updateOidcConfig } from './oidc.mjs'

const originalEnv = { ...process.env }

function restoreEnv() {
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key]
  }
  Object.assign(process.env, originalEnv)
}

async function requestJson(url, options = {}) {
  const parsed = new URL(url)
  const bodyText = options.json ? JSON.stringify(options.json) : options.body
  const headers = {
    ...(options.json ? { 'content-type': 'application/json' } : {}),
    ...(options.headers || {}),
  }
  if (bodyText != null && headers['content-length'] == null) {
    headers['content-length'] = Buffer.byteLength(bodyText)
  }
  return await new Promise((resolve, reject) => {
    const req = httpRequest({
      hostname: parsed.hostname,
      port: parsed.port,
      path: `${parsed.pathname}${parsed.search}`,
      method: options.method || 'GET',
      headers,
    }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve({
          status: res.statusCode,
          headers: res.headers,
          data: text ? JSON.parse(text) : null,
        })
      })
    })
    req.on('error', reject)
    if (bodyText != null) req.write(bodyText)
    req.end()
  })
}

async function waitForServer(baseUrl, timeoutMs = 5000) {
  const startedAt = Date.now()
  let lastError
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const result = await requestJson(`${baseUrl}/api/health`)
      if (result.status === 200) return
    } catch (error) {
      lastError = error
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw lastError || new Error('Timed out waiting for test server')
}

async function withServer(env, fn) {
  const port = 25000 + Math.floor(Math.random() * 10000)
  const baseUrl = `http://127.0.0.1:${port}`
  const tempDir = mkdtempSync(join(tmpdir(), 'gpt-image-playground-hardening-'))
  const dbPath = join(tempDir, 'test.sqlite')
  const child = spawn(process.execPath, ['--no-warnings', 'server/app.mjs'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      APP_SECRET: 'test-hardening-secret',
      COOKIE_SECURE: 'false',
      GPT_IMAGE_PLAYGROUND_DB: dbPath,
      HOST: '127.0.0.1',
      PORT: String(port),
      ...env,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  child.stderr.resume()

  try {
    await waitForServer(baseUrl)
    await fn({ baseUrl, dbPath })
  } finally {
    if (child.exitCode == null) {
      child.kill()
      await new Promise((resolve) => child.once('exit', resolve))
    }
    rmSync(tempDir, { recursive: true, force: true })
  }
}

afterEach(() => {
  restoreEnv()
})

describe('managed public hardening', () => {
  it('prefers Image Gateway Studio environment aliases while preserving legacy database aliases', () => {
    process.env.IMAGE_GATEWAY_STUDIO_DB = 'new-brand.sqlite'
    process.env.GPT_IMAGE_PLAYGROUND_DB = 'legacy.sqlite'
    process.env.DATABASE_PATH = 'database-path.sqlite'
    expect(getDatabasePath()).toBe('new-brand.sqlite')

    delete process.env.IMAGE_GATEWAY_STUDIO_DB
    expect(getDatabasePath()).toBe('legacy.sqlite')

    delete process.env.GPT_IMAGE_PLAYGROUND_DB
    expect(getDatabasePath()).toBe('database-path.sqlite')
  })

  it('blocks plaintext-wrapped provider and OIDC secret writes in managed public mode', () => {
    process.env.GPT_IMAGE_PLAYGROUND_PUBLIC_MANAGED = 'true'
    delete process.env.APP_SECRET

    const db = openDatabase(':memory:')
    const provider = createProvider(db, {
      name: 'Provider',
      baseUrl: 'https://upstream.test/v1',
    })

    expect(() => createProviderKey(db, provider.id, { secret: 'sk-live' }))
      .toThrow(/APP_SECRET is required/)
    expect(() => updateOidcConfig(db, { enabled: true, clientSecret: 'oidc-secret' }))
      .toThrow(/APP_SECRET is required/)
  })

  it('encrypts provider and OIDC secrets when APP_SECRET is configured', () => {
    process.env.GPT_IMAGE_PLAYGROUND_PUBLIC_MANAGED = 'true'
    process.env.APP_SECRET = 'configured-secret'

    const db = openDatabase(':memory:')
    const provider = createProvider(db, {
      name: 'Provider',
      baseUrl: 'https://upstream.test/v1',
    })
    createProviderKey(db, provider.id, { secret: 'sk-live' })
    updateOidcConfig(db, { enabled: true, clientSecret: 'oidc-secret' })

    const keyRow = db.prepare('SELECT secret_enc FROM provider_keys LIMIT 1').get()
    const oidcRow = db.prepare('SELECT client_secret_enc FROM oidc_config WHERE id = 1').get()
    expect(keyRow.secret_enc).not.toMatch(/^plain:v1:/)
    expect(oidcRow.client_secret_enc).not.toMatch(/^plain:v1:/)
  })

  it('rate-limits repeated unauthenticated bootstrap attempts and sends API security headers', async () => {
    await withServer({
      BOOTSTRAP_RATE_LIMIT_MAX: '1',
      AUTH_RATE_LIMIT_WINDOW_MS: '60000',
    }, async ({ baseUrl }) => {
      const health = await requestJson(`${baseUrl}/api/health`)
      expect(health.status).toBe(200)
      expect(health.headers['cache-control']).toBe('no-store')
      expect(health.headers['x-content-type-options']).toBe('nosniff')
      expect(health.headers['x-frame-options']).toBe('SAMEORIGIN')
      expect(health.headers['content-security-policy']).toContain("frame-ancestors 'self'")

      const first = await requestJson(`${baseUrl}/api/auth/bootstrap`, {
        method: 'POST',
        json: { email: 'bad', password: 'short' },
      })
      expect(first.status).toBe(400)

      const second = await requestJson(`${baseUrl}/api/auth/bootstrap`, {
        method: 'POST',
        json: { email: 'bad', password: 'short' },
      })
      expect(second.status).toBe(429)
      expect(second.headers['retry-after']).toBeTruthy()
    })
  })
})

describe('admin stats API', () => {
  it('returns windowed upstream attempt and gateway job operational fields', async () => {
    await withServer({}, async ({ baseUrl, dbPath }) => {
      const bootstrap = await requestJson(`${baseUrl}/api/auth/bootstrap`, {
        method: 'POST',
        json: {
          email: 'owner@example.com',
          name: 'Owner',
          password: 'correct horse battery staple',
        },
      })
      expect(bootstrap.status).toBe(200)
      const cookie = bootstrap.headers['set-cookie']?.[0]

      const db = openDatabase(dbPath)
      const recent = new Date(Date.now() - 5 * 60 * 1000).toISOString()
      const old = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString()
      db.prepare(`
        INSERT INTO usage_events (
          id, user_id, provider_id, key_id, model, path, http_status, success, units, latency_ms, error, created_at
        )
        VALUES (?, NULL, NULL, NULL, 'gpt-image-2', 'images/generations', 200, 1, 1, 120, '', ?),
               (?, NULL, NULL, NULL, 'gpt-image-2', 'images/generations', 502, 0, 0, 800, 'upstream_bad_gateway', ?),
               (?, NULL, NULL, NULL, 'gpt-image-2', 'images/generations', 200, 1, 1, 20, '', ?)
      `).run(randomUUID(), recent, randomUUID(), recent, randomUUID(), old)
      db.prepare(`
        INSERT INTO gateway_jobs (
          id, user_id, path, request_mode, status, attempts, max_attempts, http_status, units, error,
          queued_at, started_at, finished_at, updated_at
        )
        VALUES (?, NULL, 'images/generations', 'images', 'succeeded', 1, 3, 200, 1, '', ?, ?, ?, ?),
               (?, NULL, 'images/generations', 'images', 'failed', 1, 3, 502, 0, 'upstream_bad_gateway', ?, ?, ?, ?)
      `).run(
        randomUUID(), recent, recent, new Date(Date.now() - 4 * 60 * 1000).toISOString(), recent,
        randomUUID(), recent, recent, new Date(Date.now() - 3 * 60 * 1000).toISOString(), recent,
      )
      db.close()

      const stats = await requestJson(`${baseUrl}/api/admin/stats?range=24h`, {
        headers: { cookie },
      })
      expect(stats.status).toBe(200)
      expect(stats.data.stats.window).toMatchObject({ range: '24h' })
      expect(stats.data.stats.totals).toMatchObject({
        totalRequests: 2,
        successCount: 1,
        failureCount: 1,
        totalUnits: 1,
        p95LatencyMs: 800,
      })
      expect(stats.data.stats.upstreamAttempts).toEqual(stats.data.stats.totals)
      expect(stats.data.stats.gatewayJobs).toMatchObject({
        totalJobs: 2,
        succeeded: 1,
        failed: 1,
      })
      expect(stats.data.stats.statusBreakdown).toEqual(expect.arrayContaining([
        expect.objectContaining({ status: '200', count: 1 }),
        expect.objectContaining({ status: '502', count: 1 }),
      ]))
      expect(stats.data.stats.errorBreakdown).toEqual(expect.arrayContaining([
        expect.objectContaining({ error: 'upstream_bad_gateway', count: 1 }),
      ]))
      expect(stats.data.stats.recentUsage).toHaveLength(2)
      expect(stats.data.stats.recentJobs).toHaveLength(2)
    })
  })

  it('sanitizes legacy raw upstream error bodies in admin stats responses', async () => {
    await withServer({}, async ({ baseUrl, dbPath }) => {
      const bootstrap = await requestJson(`${baseUrl}/api/auth/bootstrap`, {
        method: 'POST',
        json: {
          email: 'owner@example.com',
          name: 'Owner',
          password: 'correct horse battery staple',
        },
      })
      expect(bootstrap.status).toBe(200)
      const cookie = bootstrap.headers['set-cookie']?.[0]

      const db = openDatabase(dbPath)
      const now = new Date().toISOString()
      const rawError = JSON.stringify({
        prompt: 'private prompt should not appear',
        api_key: 'sk-leaked-provider-key-abcdef',
        image: `data:image/png;base64,${'a'.repeat(180)}`,
      })
      db.prepare(`
        INSERT INTO usage_events (
          id, user_id, provider_id, key_id, model, path, http_status, success, units, latency_ms, error, created_at
        )
        VALUES (?, NULL, NULL, NULL, 'gpt-image-2', 'images/generations', 400, 0, 0, 50, ?, ?)
      `).run(randomUUID(), rawError, now)
      db.prepare(`
        INSERT INTO gateway_jobs (
          id, user_id, path, request_mode, status, attempts, max_attempts, http_status, units, error,
          queued_at, started_at, finished_at, updated_at
        )
        VALUES (?, NULL, 'images/generations', 'images', 'failed', 1, 3, 400, 0, ?, ?, ?, ?, ?)
      `).run(randomUUID(), rawError, now, now, now, now)
      db.close()

      const stats = await requestJson(`${baseUrl}/api/admin/stats?range=24h`, {
        headers: { cookie },
      })
      expect(stats.status).toBe(200)
      const serialized = JSON.stringify(stats.data.stats)
      expect(serialized).toContain('upstream_http_400')
      expect(serialized).not.toContain('private prompt')
      expect(serialized).not.toContain('sk-leaked-provider-key')
      expect(serialized).not.toContain('data:image')
    })
  })
})
