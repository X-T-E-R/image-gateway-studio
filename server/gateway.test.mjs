import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createProvider,
  createProviderKey,
  createGatewayJob,
  createUser,
  getGatewayQueueSnapshot,
  listProviders,
  openDatabase,
  updateGatewayQueueSettings,
  updateProvider,
  updateProviderKey,
} from './db.mjs'
import { proxyGatewayRequest } from './gateway.mjs'

function request() {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
  }
}

function body(payload = { prompt: 'test', n: 1 }) {
  return Buffer.from(JSON.stringify(payload))
}

async function waitFor(predicate, timeoutMs = 500) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('Timed out waiting for condition')
}

function createGatewayFixture() {
  const db = openDatabase(':memory:')
  const user = createUser(db, {
    email: `user-${crypto.randomUUID()}@example.com`,
    name: 'User',
    role: 'user',
    quotaLimit: 20,
  })
  return { db, user }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('managed gateway queue and concurrency', () => {
  it('serializes provider and key concurrency fields', () => {
    const { db } = createGatewayFixture()
    const provider = createProvider(db, {
      name: 'Provider',
      baseUrl: 'https://upstream.test/v1',
      maxConcurrentRequests: 2,
    })
    const key = createProviderKey(db, provider.id, {
      name: 'Key',
      secret: 'sk-test',
      maxConcurrentRequests: 3,
    })

    expect(provider.maxConcurrentRequests).toBe(2)
    expect(key.maxConcurrentRequests).toBe(3)

    const updatedProvider = updateProvider(db, provider.id, { maxConcurrentRequests: 0 })
    const updatedKey = updateProviderKey(db, key.id, { maxConcurrentRequests: 0 })
    expect(updatedProvider.maxConcurrentRequests).toBe(1)
    expect(updatedKey.maxConcurrentRequests).toBe(1)

    const listed = listProviders(db)
    expect(listed[0]).toMatchObject({ maxConcurrentRequests: 1 })
    expect(listed[0].keys[0]).toMatchObject({ maxConcurrentRequests: 1 })
  })

  it('uses another eligible key when one key is saturated', async () => {
    const { db, user } = createGatewayFixture()
    const provider = createProvider(db, {
      name: 'Provider',
      baseUrl: 'https://upstream.test/v1',
      maxConcurrentRequests: null,
    })
    createProviderKey(db, provider.id, { name: 'One', secret: 'sk-one', maxConcurrentRequests: 1 })
    createProviderKey(db, provider.id, { name: 'Two', secret: 'sk-two', maxConcurrentRequests: 1 })

    const calls = []
    let releaseFetch
    const fetchGate = new Promise((resolve) => { releaseFetch = resolve })
    vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
      calls.push(init.headers.authorization)
      await fetchGate
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }))

    const first = proxyGatewayRequest(db, request(), body(), user, 'images/generations')
    await waitFor(() => calls.length === 1)
    const second = proxyGatewayRequest(db, request(), body(), user, 'images/generations')
    await waitFor(() => calls.length === 2)

    releaseFetch()
    await expect(first).resolves.toMatchObject({ status: 200 })
    await expect(second).resolves.toMatchObject({ status: 200 })
    expect(new Set(calls).size).toBe(2)
    expect(db.prepare('SELECT COUNT(*) AS count FROM route_locks').get().count).toBe(0)
  })

  it('honors global queue concurrency and releases route leases', async () => {
    const { db, user } = createGatewayFixture()
    updateGatewayQueueSettings(db, { concurrency: 1, maxAttempts: 3 })
    const provider = createProvider(db, {
      name: 'Provider',
      baseUrl: 'https://upstream.test/v1',
    })
    createProviderKey(db, provider.id, { name: 'One', secret: 'sk-one', maxConcurrentRequests: 1 })
    createProviderKey(db, provider.id, { name: 'Two', secret: 'sk-two', maxConcurrentRequests: 1 })

    const calls = []
    let releaseFirst
    const firstGate = new Promise((resolve) => { releaseFirst = resolve })
    vi.stubGlobal('fetch', vi.fn(async () => {
      calls.push(Date.now())
      if (calls.length === 1) await firstGate
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }))

    const first = proxyGatewayRequest(db, request(), body(), user, 'images/generations')
    await waitFor(() => calls.length === 1)
    const second = proxyGatewayRequest(db, request(), body(), user, 'images/generations')
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(calls.length).toBe(1)
    expect(getGatewayQueueSnapshot(db).capacity.active).toBe(1)

    releaseFirst()
    await expect(first).resolves.toMatchObject({ status: 200 })
    await expect(second).resolves.toMatchObject({ status: 200 })
    expect(calls.length).toBe(2)
    const snapshot = getGatewayQueueSnapshot(db)
    expect(snapshot.capacity.active).toBe(0)
    expect(snapshot.summary.succeeded).toBe(2)
  })

  it('treats abort-style timeout failures as retryable and releases leases', async () => {
    const { db, user } = createGatewayFixture()
    const firstProvider = createProvider(db, {
      name: 'First',
      baseUrl: 'https://first-upstream.test/v1',
      priority: 1,
      timeout: 1,
    })
    createProviderKey(db, firstProvider.id, { name: 'First key', secret: 'sk-first' })
    const secondProvider = createProvider(db, {
      name: 'Second',
      baseUrl: 'https://second-upstream.test/v1',
      priority: 2,
    })
    createProviderKey(db, secondProvider.id, { name: 'Second key', secret: 'sk-second' })

    const calls = []
    vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
      calls.push(init)
      expect(init.signal).toBeInstanceOf(AbortSignal)
      if (calls.length === 1) {
        throw new DOMException('Timed out', 'AbortError')
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }))

    const result = await proxyGatewayRequest(db, request(), body(), user, 'images/generations')
    expect(result.status).toBe(200)
    expect(calls.length).toBe(2)
    expect(db.prepare('SELECT COUNT(*) AS count FROM route_locks').get().count).toBe(0)
    expect(getGatewayQueueSnapshot(db).summary.succeeded).toBe(1)
  })

  it('expires stale queued jobs so they do not block FIFO forever', async () => {
    const { db, user } = createGatewayFixture()
    const stale = createGatewayJob(db, {
      userId: user.id,
      path: 'images/generations',
      requestMode: 'images',
      units: 1,
    })
    db.prepare(`
      UPDATE gateway_jobs
      SET queued_at = '2000-01-01T00:00:00.000Z',
          updated_at = '2000-01-01T00:00:00.000Z'
      WHERE id = ?
    `).run(stale.id)
    const provider = createProvider(db, {
      name: 'Provider',
      baseUrl: 'https://upstream.test/v1',
    })
    createProviderKey(db, provider.id, { name: 'One', secret: 'sk-one', maxConcurrentRequests: 1 })

    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })))

    const result = await proxyGatewayRequest(db, request(), body(), user, 'images/generations', { staleSeconds: 1 })
    expect(result.status).toBe(200)
    expect(db.prepare('SELECT status FROM gateway_jobs WHERE id = ?').get(stale.id).status).toBe('expired')
    expect(getGatewayQueueSnapshot(db).summary.succeeded).toBe(1)
  })

  it('cancels a queued request when its caller aborts', async () => {
    const { db, user } = createGatewayFixture()
    updateGatewayQueueSettings(db, { concurrency: 1, maxAttempts: 3 })
    const provider = createProvider(db, {
      name: 'Provider',
      baseUrl: 'https://upstream.test/v1',
    })
    createProviderKey(db, provider.id, { name: 'One', secret: 'sk-one', maxConcurrentRequests: 1 })

    let releaseFirst
    const firstGate = new Promise((resolve) => { releaseFirst = resolve })
    const calls = []
    vi.stubGlobal('fetch', vi.fn(async () => {
      calls.push(Date.now())
      if (calls.length === 1) await firstGate
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }))

    const first = proxyGatewayRequest(db, request(), body(), user, 'images/generations')
    await waitFor(() => calls.length === 1)
    const controller = new AbortController()
    const second = proxyGatewayRequest(db, request(), body(), user, 'images/generations', { signal: controller.signal })
    await waitFor(() => getGatewayQueueSnapshot(db).summary.queued === 1)
    controller.abort()

    await expect(second).rejects.toMatchObject({ status: 499, jobStatus: 'cancelled' })
    expect(getGatewayQueueSnapshot(db).summary.cancelled).toBe(1)
    releaseFirst()
    await expect(first).resolves.toMatchObject({ status: 200 })
    expect(db.prepare('SELECT COUNT(*) AS count FROM route_locks').get().count).toBe(0)
  })
})
