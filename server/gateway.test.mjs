import { afterEach, describe, expect, it, vi } from 'vitest'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
import { gatewayDebugLog } from './gatewayDiagnostics.mjs'

const originalGatewayDebug = process.env.GATEWAY_DEBUG

function request() {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
  }
}

function body(payload = { prompt: 'test', n: 1 }) {
  return Buffer.from(JSON.stringify(payload))
}

function sseResponse(events) {
  return new Response(events.join(''), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

function stalledSseResponse(signal) {
  let sentFirstChunk = false
  return new Response(new ReadableStream({
    pull(controller) {
      if (!sentFirstChunk) {
        sentFirstChunk = true
        controller.enqueue(new TextEncoder().encode(': heartbeat\n\n'))
        return undefined
      }
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          controller.error(signal.reason)
          reject(signal.reason)
        }, { once: true })
      })
    },
  }), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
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

function parseGatewayLogs(spy) {
  return spy.mock.calls.map(([line]) => JSON.parse(line))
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

afterEach(() => {
  if (originalGatewayDebug == null) delete process.env.GATEWAY_DEBUG
  else process.env.GATEWAY_DEBUG = originalGatewayDebug
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('managed gateway queue and concurrency', () => {
  it('serializes provider and key concurrency fields', () => {
    const { db } = createGatewayFixture()
    const provider = createProvider(db, {
      name: 'Provider',
      baseUrl: 'https://upstream.test/v1',
      maxConcurrentRequests: 2,
      forceResponsesStream: true,
      responsesStreamPartialImages: 5,
    })
    const key = createProviderKey(db, provider.id, {
      name: 'Key',
      secret: 'sk-test',
      maxConcurrentRequests: 3,
    })

    expect(provider.maxConcurrentRequests).toBe(2)
    expect(provider.forceResponsesStream).toBe(true)
    expect(provider.responsesStreamPartialImages).toBe(3)
    expect(key.maxConcurrentRequests).toBe(3)

    const updatedProvider = updateProvider(db, provider.id, {
      maxConcurrentRequests: 0,
      forceResponsesStream: false,
      responsesStreamPartialImages: -1,
    })
    const updatedKey = updateProviderKey(db, key.id, { maxConcurrentRequests: 0 })
    expect(updatedProvider.maxConcurrentRequests).toBe(1)
    expect(updatedProvider.forceResponsesStream).toBe(false)
    expect(updatedProvider.responsesStreamPartialImages).toBe(0)
    expect(updatedKey.maxConcurrentRequests).toBe(1)

    const listed = listProviders(db)
    expect(listed[0]).toMatchObject({
      maxConcurrentRequests: 1,
      forceResponsesStream: false,
      responsesStreamPartialImages: 0,
    })
    expect(listed[0].keys[0]).toMatchObject({ maxConcurrentRequests: 1 })
  })

  it('forces Responses SSE upstream requests and aggregates final image output', async () => {
    const { db, user } = createGatewayFixture()
    const provider = createProvider(db, {
      name: 'Responses Provider',
      baseUrl: 'https://upstream.test/v1',
      model: 'gpt-image-provider',
      apiMode: 'responses',
      forceResponsesStream: true,
      responsesStreamPartialImages: 2,
    })
    createProviderKey(db, provider.id, { name: 'Key', secret: 'sk-responses' })

    const calls = []
    vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
      calls.push(init)
      return sseResponse([
        'event: response.output_item.done\n',
        'data: {"type":"response.output_item.done","item":{"id":"ig_1","type":"image_generation_call","result":"final-b64","size":"1024x1024"}}\n\n',
        'data: [DONE]\n\n',
      ])
    }))

    const result = await proxyGatewayRequest(db, request(), body({
      model: 'client-model',
      input: 'test',
      tools: [{ type: 'image_generation', size: '1024x1024' }],
    }), user, 'responses')

    expect(result.status).toBe(200)
    expect(result.headers['content-type']).toBe('application/json')
    expect(calls).toHaveLength(1)
    expect(calls[0].headers.accept).toBe('text/event-stream')
    const upstreamBody = JSON.parse(Buffer.from(calls[0].body).toString('utf8'))
    expect(upstreamBody).toMatchObject({
      model: 'gpt-image-provider',
      stream: true,
      tools: [{ type: 'image_generation', partial_images: 2 }],
    })
    const payload = JSON.parse(result.body.toString('utf8'))
    expect(payload.output).toEqual([
      expect.objectContaining({
        type: 'image_generation_call',
        result: 'final-b64',
      }),
    ])
  })

  it('synthesizes a compatible Responses payload when early empty response SSE events precede a partial image', async () => {
    const { db, user } = createGatewayFixture()
    const provider = createProvider(db, {
      name: 'Partial Provider',
      baseUrl: 'https://upstream.test/v1',
      apiMode: 'responses',
      forceResponsesStream: true,
      responsesStreamPartialImages: 1,
    })
    createProviderKey(db, provider.id, { name: 'Key', secret: 'sk-partial' })

    vi.stubGlobal('fetch', vi.fn(async () => sseResponse([
      'event: response.created\n',
      'data: {"type":"response.created","response":{"id":"resp_empty","object":"response","output":[]}}\n\n',
      'data: {"type":"response.image_generation_call.partial_image","partial_image_b64":"partial-b64"}\n\n',
      'data: [DONE]\n\n',
    ])))

    const result = await proxyGatewayRequest(db, request(), body({
      input: 'test',
      tools: [{ type: 'image_generation' }],
    }), user, 'responses')

    expect(result.status).toBe(200)
    const payload = JSON.parse(result.body.toString('utf8'))
    expect(payload.output).toEqual([
      expect.objectContaining({
        type: 'image_generation_call',
        result: 'partial-b64',
      }),
    ])
  })

  it('returns normal JSON when forced Responses streaming receives a JSON response', async () => {
    const { db, user } = createGatewayFixture()
    const provider = createProvider(db, {
      name: 'JSON Fallback Provider',
      baseUrl: 'https://upstream.test/v1',
      apiMode: 'responses',
      forceResponsesStream: true,
      responsesStreamPartialImages: 2,
    })
    createProviderKey(db, provider.id, { name: 'Key', secret: 'sk-json-fallback' })

    const upstreamPayload = {
      id: 'resp_json',
      object: 'response',
      output: [{ id: 'ig_json', type: 'image_generation_call', result: 'json-b64' }],
    }
    const calls = []
    vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
      calls.push(init)
      return new Response(JSON.stringify(upstreamPayload), {
        status: 200,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      })
    }))

    const result = await proxyGatewayRequest(db, request(), body({
      input: 'test',
      tools: [{ type: 'image_generation' }],
    }), user, 'responses')

    expect(result.status).toBe(200)
    expect(result.headers['content-type']).toBe('application/json; charset=utf-8')
    expect(calls[0].headers.accept).toBe('text/event-stream')
    const upstreamBody = JSON.parse(Buffer.from(calls[0].body).toString('utf8'))
    expect(upstreamBody.stream).toBe(true)
    expect(JSON.parse(result.body.toString('utf8'))).toEqual(upstreamPayload)
  })

  it('times out while reading a stalled forced Responses SSE body', async () => {
    process.env.GATEWAY_DEBUG = '1'
    vi.useFakeTimers()
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { db, user } = createGatewayFixture()
    const provider = createProvider(db, {
      name: 'Stalled SSE Provider',
      baseUrl: 'https://stalled-upstream.test/v1',
      apiMode: 'responses',
      timeout: 1,
      forceResponsesStream: true,
      responsesStreamPartialImages: 1,
    })
    createProviderKey(db, provider.id, { name: 'Key', secret: 'sk-stalled-sse-secret' })

    vi.stubGlobal('fetch', vi.fn(async (_url, init) => stalledSseResponse(init.signal)))

    const result = proxyGatewayRequest(db, request(), body({
      input: 'test',
      tools: [{ type: 'image_generation' }],
    }), user, 'responses')
    await Promise.resolve()
    await Promise.resolve()
    expect(fetch).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1000)

    await expect(result).resolves.toMatchObject({ status: 504 })
    expect(db.prepare('SELECT COUNT(*) AS count FROM route_locks').get().count).toBe(0)
    const rawLogs = consoleError.mock.calls.map(([line]) => line).join('\n')
    expect(rawLogs).not.toContain('sk-stalled-sse-secret')
    const logs = parseGatewayLogs(consoleError)
    expect(logs).toEqual(expect.arrayContaining([
      expect.objectContaining({
        event: 'gateway.upstream.error',
        abortSource: 'provider_timeout',
      }),
      expect.objectContaining({
        event: 'gateway.job.failure',
        resultClass: 'provider_timeout',
      }),
    ]))
  })

  it('keeps non-Responses gateway requests non-streaming by default even when provider compatibility is enabled', async () => {
    const { db, user } = createGatewayFixture()
    const provider = createProvider(db, {
      name: 'Images Provider',
      baseUrl: 'https://upstream.test/v1',
      forceResponsesStream: true,
      responsesStreamPartialImages: 3,
    })
    createProviderKey(db, provider.id, { name: 'Key', secret: 'sk-images' })

    const calls = []
    vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
      calls.push(init)
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }))

    const result = await proxyGatewayRequest(db, request(), body({ prompt: 'test' }), user, 'images/generations')

    expect(result.status).toBe(200)
    expect(calls[0].headers.accept).toBeUndefined()
    expect(JSON.parse(Buffer.from(calls[0].body).toString('utf8')).stream).toBeUndefined()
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

  it('keeps gateway diagnostics disabled by default', async () => {
    delete process.env.GATEWAY_DEBUG
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { db, user } = createGatewayFixture()
    const provider = createProvider(db, {
      name: 'Provider',
      baseUrl: 'https://upstream.test/v1',
    })
    createProviderKey(db, provider.id, { name: 'Key', secret: 'sk-disabled-secret' })

    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })))

    await expect(proxyGatewayRequest(db, request(), body(), user, 'images/generations')).resolves.toMatchObject({
      status: 200,
    })
    expect(consoleError).not.toHaveBeenCalled()
  })

  it('redacts sensitive fields at the gateway diagnostics boundary', () => {
    process.env.GATEWAY_DEBUG = '1'
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

    gatewayDebugLog('gateway.test.redaction', {
      requestId: 'gw_test',
      authorization: 'Bearer sk-sensitive-auth',
      cookie: 'sid=session-secret',
      nested: {
        apiKey: 'sk-sensitive-api-key',
        body: 'raw-body',
        imageData: 'iVBOR-sensitive-image',
        safeField: 'visible',
      },
    })

    const rawLogs = consoleError.mock.calls.map(([line]) => line).join('\n')
    expect(rawLogs).not.toContain('sk-sensitive-auth')
    expect(rawLogs).not.toContain('session-secret')
    expect(rawLogs).not.toContain('sk-sensitive-api-key')
    expect(rawLogs).not.toContain('raw-body')
    expect(rawLogs).not.toContain('iVBOR-sensitive-image')

    const [log] = parseGatewayLogs(consoleError)
    expect(log).toMatchObject({
      event: 'gateway.test.redaction',
      requestId: 'gw_test',
      authorization: '[redacted]',
      cookie: '[redacted]',
      nested: {
        apiKey: '[redacted]',
        body: '[redacted]',
        imageData: '[redacted]',
        safeField: 'visible',
      },
    })
  })

  it('logs provider timeout diagnostics without leaking key secrets', async () => {
    process.env.GATEWAY_DEBUG = '1'
    vi.useFakeTimers()
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { db, user } = createGatewayFixture()
    const provider = createProvider(db, {
      name: 'Timeout Provider',
      baseUrl: 'https://timeout-upstream.test/v1',
      timeout: 600,
    })
    createProviderKey(db, provider.id, { name: 'Sensitive Key', secret: 'sk-sensitive-timeout-secret' })

    vi.stubGlobal('fetch', vi.fn(async (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
    })))

    const result = proxyGatewayRequest(db, request(), body(), user, 'images/generations')
    await Promise.resolve()
    await Promise.resolve()
    expect(fetch).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(600_000)
    await expect(result).resolves.toMatchObject({ status: 504 })

    const rawLogs = consoleError.mock.calls.map(([line]) => line).join('\n')
    expect(rawLogs).not.toContain('sk-sensitive-timeout-secret')
    const logs = parseGatewayLogs(consoleError)
    expect(logs).toEqual(expect.arrayContaining([
      expect.objectContaining({
        event: 'gateway.upstream.error',
        abortSource: 'provider_timeout',
      }),
      expect.objectContaining({
        event: 'gateway.job.failure',
        resultClass: 'provider_timeout',
      }),
    ]))
  })

  it('logs caller abort diagnostics without leaking key secrets', async () => {
    process.env.GATEWAY_DEBUG = '1'
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { db, user } = createGatewayFixture()
    updateGatewayQueueSettings(db, { concurrency: 1, maxAttempts: 3 })
    const provider = createProvider(db, {
      name: 'Provider',
      baseUrl: 'https://upstream.test/v1',
    })
    createProviderKey(db, provider.id, { name: 'Key', secret: 'sk-sensitive-caller-secret' })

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
    controller.abort({ abortSource: 'caller_aborted' })

    await expect(second).rejects.toMatchObject({ status: 499, jobStatus: 'cancelled' })
    releaseFirst()
    await expect(first).resolves.toMatchObject({ status: 200 })

    const rawLogs = consoleError.mock.calls.map(([line]) => line).join('\n')
    expect(rawLogs).not.toContain('sk-sensitive-caller-secret')
    const logs = parseGatewayLogs(consoleError)
    expect(logs).toEqual(expect.arrayContaining([
      expect.objectContaining({
        event: 'gateway.route.cancelled',
        abortSource: 'caller_aborted',
      }),
      expect.objectContaining({
        event: 'gateway.job.finish',
        resultClass: 'caller_aborted',
      }),
    ]))
  })

  it('round-trips Responses streaming provider fields through the admin HTTP API', async () => {
    const port = 24000 + Math.floor(Math.random() * 10000)
    const baseUrl = `http://127.0.0.1:${port}`
    const tempDir = mkdtempSync(join(tmpdir(), 'gpt-image-playground-'))
    const child = spawn(process.execPath, ['--no-warnings', 'server/app.mjs'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        APP_SECRET: 'test-admin-api-secret',
        COOKIE_SECURE: 'false',
        GPT_IMAGE_PLAYGROUND_DB: join(tempDir, 'test.sqlite'),
        HOST: '127.0.0.1',
        PORT: String(port),
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    child.stderr.resume()

    try {
      await waitForServer(baseUrl)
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
      expect(cookie).toContain('gip_session=')

      const created = await requestJson(`${baseUrl}/api/admin/providers`, {
        method: 'POST',
        headers: { cookie },
        json: {
          name: 'HTTP Provider',
          baseUrl: 'https://upstream.test/v1',
          apiMode: 'both',
          forceResponsesStream: true,
          responsesStreamPartialImages: 5,
        },
      })
      expect(created.status).toBe(201)
      expect(created.data.provider).toMatchObject({
        name: 'HTTP Provider',
        forceResponsesStream: true,
        responsesStreamPartialImages: 3,
      })

      const createdKey = await requestJson(`${baseUrl}/api/admin/providers/${created.data.provider.id}/keys`, {
        method: 'POST',
        headers: { cookie },
        json: {
          name: 'HTTP Key',
          secret: 'sk-http-provider',
        },
      })
      expect(createdKey.status).toBe(201)

      const meWithStreamingProvider = await requestJson(`${baseUrl}/api/auth/me`, {
        headers: { cookie },
      })
      expect(meWithStreamingProvider.status).toBe(200)
      expect(meWithStreamingProvider.data.gatewayProfile).toMatchObject({
        apiMode: 'responses',
        model: 'gpt-image-2',
      })

      const updated = await requestJson(`${baseUrl}/api/admin/providers/${created.data.provider.id}`, {
        method: 'PUT',
        headers: { cookie },
        json: {
          forceResponsesStream: false,
          responsesStreamPartialImages: 1,
        },
      })
      expect(updated.status).toBe(200)
      expect(updated.data.provider).toMatchObject({
        forceResponsesStream: false,
        responsesStreamPartialImages: 1,
      })

      const meAfterDisablingStreaming = await requestJson(`${baseUrl}/api/auth/me`, {
        headers: { cookie },
      })
      expect(meAfterDisablingStreaming.status).toBe(200)
      expect(meAfterDisablingStreaming.data.gatewayProfile).toMatchObject({
        apiMode: 'images',
      })

      const listed = await requestJson(`${baseUrl}/api/admin/providers`, {
        headers: { cookie },
      })
      expect(listed.status).toBe(200)
      expect(listed.data.providers).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: created.data.provider.id,
          forceResponsesStream: false,
          responsesStreamPartialImages: 1,
        }),
      ]))
    } finally {
      if (child.exitCode == null) {
        child.kill()
        await new Promise((resolve) => child.once('exit', resolve))
      }
      rmSync(tempDir, { recursive: true, force: true })
    }
  })
})
