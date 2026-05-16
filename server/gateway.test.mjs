import { afterEach, describe, expect, it, vi } from 'vitest'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createProvider,
  createProviderKey,
  createProviderKeysBatch,
  createGroup,
  createGatewayJob,
  createUser,
  getDefaultRegistrationGroupIds,
  getGatewayProfileHint,
  getGatewayQueueSnapshot,
  listAllowedGroupsForUser,
  listProviders,
  openDatabase,
  setDefaultRegistrationGroupIds,
  setUserGroups,
  updateGatewayQueueSettings,
  updateProvider,
  updateProviderKey,
} from './db.mjs'
import { deriveAspectRatio, proxyGatewayRequest } from './gateway.mjs'
import { gatewayDebugLog } from './gatewayDiagnostics.mjs'

const originalGatewayDebug = process.env.GATEWAY_DEBUG

function request(headers = {}) {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
  }
}

function body(payload = { prompt: 'test', n: 1 }) {
  return Buffer.from(JSON.stringify(payload))
}

function multipartBody(boundary, fields) {
  const chunks = []
  for (const [name, value] of fields) {
    chunks.push(`--${boundary}\r\n`)
    chunks.push(`Content-Disposition: form-data; name="${name}"\r\n\r\n`)
    chunks.push(`${value}\r\n`)
  }
  chunks.push(`--${boundary}--\r\n`)
  return Buffer.from(chunks.join(''), 'utf8')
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
  it('reserves quota units from multipart edit n field', async () => {
    const { db, user } = createGatewayFixture()
    const provider = createProvider(db, {
      name: 'Multipart Provider',
      baseUrl: 'https://upstream.test/v1',
      apiMode: 'images',
    })
    createProviderKey(db, provider.id, { name: 'Key', secret: 'sk-multipart' })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })))

    const boundary = `test-boundary-${crypto.randomUUID()}`
    const result = await proxyGatewayRequest(
      db,
      request({ 'content-type': `multipart/form-data; boundary=${boundary}` }),
      multipartBody(boundary, [['prompt', 'edit this'], ['n', '3']]),
      user,
      'images/edits',
    )

    expect(result.status).toBe(200)
    expect(db.prepare('SELECT quota_used FROM users WHERE id = ?').get(user.id).quota_used).toBe(3)
    expect(db.prepare('SELECT units FROM gateway_jobs ORDER BY queued_at DESC LIMIT 1').get().units).toBe(3)
  })

  it('persists classified upstream HTTP errors instead of raw provider bodies', async () => {
    const { db, user } = createGatewayFixture()
    const provider = createProvider(db, {
      name: 'Failing Provider',
      baseUrl: 'https://upstream.test/v1',
      apiMode: 'images',
    })
    createProviderKey(db, provider.id, { name: 'Key', secret: 'sk-real-secret-value' })
    const rawBody = JSON.stringify({
      error: 'bad request',
      prompt: 'private prompt should not persist',
      api_key: 'sk-leaked-provider-key-123456',
      image: `data:image/png;base64,${'a'.repeat(160)}`,
    })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(rawBody, {
      status: 400,
      headers: { 'content-type': 'application/json' },
    })))

    const result = await proxyGatewayRequest(db, request(), body({ prompt: 'private prompt', n: 2 }), user, 'images/generations')

    expect(result.status).toBe(400)
    const usage = db.prepare('SELECT error FROM usage_events ORDER BY created_at DESC LIMIT 1').get()
    const job = db.prepare('SELECT error FROM gateway_jobs ORDER BY queued_at DESC LIMIT 1').get()
    expect(usage.error).toBe('upstream_http_400')
    expect(job.error).toBe('upstream_http_400')
    expect(JSON.stringify([usage, job])).not.toContain('private prompt')
    expect(JSON.stringify([usage, job])).not.toContain('sk-leaked-provider-key')
    expect(JSON.stringify([usage, job])).not.toContain('data:image')
  })

  it('serializes provider and key concurrency fields', () => {
    const { db } = createGatewayFixture()
    const provider = createProvider(db, {
      name: 'Provider',
      baseUrl: 'https://upstream.test/v1',
      maxConcurrentRequests: 2,
      forceResponsesStream: true,
      responsesStreamPartialImages: 5,
      appendSizeToPrompt: true,
    })
    const key = createProviderKey(db, provider.id, {
      name: 'Key',
      secret: 'sk-test',
      maxConcurrentRequests: 3,
    })

    expect(provider.maxConcurrentRequests).toBe(2)
    expect(provider.forceResponsesStream).toBe(true)
    expect(provider.responsesStreamPartialImages).toBe(3)
    expect(provider.appendSizeToPrompt).toBe(true)
    expect(key.maxConcurrentRequests).toBe(3)

    const updatedProvider = updateProvider(db, provider.id, {
      maxConcurrentRequests: 0,
      forceResponsesStream: false,
      responsesStreamPartialImages: -1,
      appendSizeToPrompt: false,
    })
    const updatedKey = updateProviderKey(db, key.id, { maxConcurrentRequests: 0 })
    expect(updatedProvider.maxConcurrentRequests).toBe(1)
    expect(updatedProvider.forceResponsesStream).toBe(false)
    expect(updatedProvider.responsesStreamPartialImages).toBe(0)
    expect(updatedProvider.appendSizeToPrompt).toBe(false)
    expect(updatedKey.maxConcurrentRequests).toBe(1)

    const listed = listProviders(db)
    expect(listed[0]).toMatchObject({
      maxConcurrentRequests: 1,
      forceResponsesStream: false,
      responsesStreamPartialImages: 0,
      appendSizeToPrompt: false,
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
    expect(calls[0].headers['chatgpt-account-id']).toBe('')
    expect(calls[0].headers.version).toBe('0.122.0')
    expect(calls[0].headers.originator).toBe('codex_cli_rs')
    expect(calls[0].headers.session_id).toMatch(/^gpt-playground-/)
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

  it('routes ordinary users only through the selected assigned group', async () => {
    const { db, user } = createGatewayFixture()
    const groupA = createGroup(db, { name: 'A' })
    const groupB = createGroup(db, { name: 'B' })
    const providerA = createProvider(db, {
      name: 'Provider A',
      baseUrl: 'https://a-upstream.test/v1',
      groupIds: [groupA.id],
    })
    const providerB = createProvider(db, {
      name: 'Provider B',
      baseUrl: 'https://b-upstream.test/v1',
      groupIds: [groupB.id],
    })
    createProviderKey(db, providerA.id, { name: 'Key A', secret: 'sk-a' })
    createProviderKey(db, providerB.id, { name: 'Key B', secret: 'sk-b' })
    setUserGroups(db, user.id, [groupB.id], groupB.id)

    const urls = []
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      urls.push(url)
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }))

    const result = await proxyGatewayRequest(db, request({ 'x-provider-group-id': groupB.id }), body({ prompt: 'test' }), user, 'images/generations')
    expect(result.status).toBe(200)
    expect(urls[0]).toBe('https://b-upstream.test/v1/images/generations')

    await expect(proxyGatewayRequest(db, request({ 'x-provider-group-id': groupA.id }), body({ prompt: 'test' }), user, 'images/generations'))
      .rejects.toMatchObject({ status: 403 })
  })

  it('exposes safe group-specific gateway profile hints for selected group routing', () => {
    const { db, user } = createGatewayFixture()
    const imagesGroup = createGroup(db, { name: 'Images' })
    const responsesGroup = createGroup(db, { name: 'Responses' })
    const emptyGroup = createGroup(db, { name: 'Empty' })
    const imagesProvider = createProvider(db, {
      name: 'Images Provider',
      baseUrl: 'https://images-upstream.test/v1',
      apiMode: 'images',
      model: 'image-model',
      groupIds: [imagesGroup.id],
      priority: 1,
    })
    const responsesProvider = createProvider(db, {
      name: 'Responses Provider',
      baseUrl: 'https://responses-upstream.test/v1',
      apiMode: 'responses',
      model: 'responses-model',
      groupIds: [responsesGroup.id],
      priority: 100,
    })
    createProviderKey(db, imagesProvider.id, { name: 'Images Key', secret: 'sk-images' })
    createProviderKey(db, responsesProvider.id, { name: 'Responses Key', secret: 'sk-responses' })
    setUserGroups(db, user.id, [responsesGroup.id, emptyGroup.id], responsesGroup.id)

    expect(getGatewayProfileHint(db)).toMatchObject({ apiMode: 'images', model: 'image-model' })
    expect(getGatewayProfileHint(db, { groupId: responsesGroup.id })).toMatchObject({ apiMode: 'responses', model: 'responses-model' })
    expect(getGatewayProfileHint(db, { groupId: emptyGroup.id, allowMissing: true })).toBeNull()
    expect(listAllowedGroupsForUser(db, user)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: responsesGroup.id,
        gatewayProfile: expect.objectContaining({ apiMode: 'responses', model: 'responses-model' }),
      }),
      expect.objectContaining({
        id: emptyGroup.id,
      }),
    ]))
    expect(listAllowedGroupsForUser(db, user)).not.toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: emptyGroup.id,
        gatewayProfile: expect.anything(),
      }),
    ]))
  })

  it('applies default registration groups and batch key creation', () => {
    const db = openDatabase(':memory:')
    const group = createGroup(db, { name: 'Default' })
    expect(setDefaultRegistrationGroupIds(db, [group.id])).toEqual([group.id])
    const user = createUser(db, {
      email: `new-${crypto.randomUUID()}@example.com`,
      name: 'New User',
      role: 'user',
      quotaLimit: null,
    })
    const memberships = db.prepare('SELECT group_id, is_default FROM user_group_members WHERE user_id = ?').all(user.id)
    expect(memberships).toEqual([{ group_id: group.id, is_default: 1 }])
    expect(getDefaultRegistrationGroupIds(db)).toEqual([group.id])

    const provider = createProvider(db, { name: 'Provider', baseUrl: 'https://upstream.test/v1' })
    const keys = createProviderKeysBatch(db, provider.id, { secrets: 'sk-one\n\nsk-two', maxConcurrentRequests: 2 })
    expect(keys).toHaveLength(2)
    expect(keys.map((key) => key.secretPreview)).toEqual(['••••', '••••'])
    expect(listProviders(db)[0].keys.map((key) => key.name)).toEqual(['Key 1', 'Key 2'])
  })

  it('appends provider size and ratio instructions to Images and Responses prompts', async () => {
    expect(deriveAspectRatio('1536x1024')).toBe('3:2')
    const { db, user } = createGatewayFixture()
    const provider = createProvider(db, {
      name: 'Prompt Provider',
      baseUrl: 'https://upstream.test/v1',
      apiMode: 'both',
      appendSizeToPrompt: true,
    })
    createProviderKey(db, provider.id, { name: 'Key', secret: 'sk-prompt' })

    const bodies = []
    vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
      bodies.push(Buffer.from(init.body).toString('utf8'))
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }))

    await proxyGatewayRequest(db, request(), body({ prompt: 'draw', size: '1536x1024' }), user, 'images/generations')
    expect(JSON.parse(bodies[0]).prompt).toContain('Output size instruction: use size 1536x1024 and aspect ratio 3:2.')

    await proxyGatewayRequest(db, request(), body({
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'draw' }] }],
      tools: [{ type: 'image_generation', size: '1024x1024' }],
    }), user, 'responses')
    const responseBody = JSON.parse(bodies[1])
    expect(responseBody.input[0].content[0].text).toContain('Output size instruction: use size 1024x1024 and aspect ratio 1:1.')
  })

  it('does not forward browser-ish or custom inbound headers upstream', async () => {
    const { db, user } = createGatewayFixture()
    const provider = createProvider(db, {
      name: 'Header Provider',
      baseUrl: 'https://upstream.test/v1',
    })
    createProviderKey(db, provider.id, { name: 'Key', secret: 'sk-header-filter' })

    const calls = []
    vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
      calls.push(init)
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }))

    const result = await proxyGatewayRequest(db, request({
      accept: 'application/json, text/plain, */*',
      'accept-language': 'zh-CN,zh;q=0.9',
      cookie: 'sid=secret-session',
      origin: 'https://playground.example',
      referer: 'https://playground.example/app',
      'sec-fetch-mode': 'cors',
      'sec-fetch-site': 'same-origin',
      'x-custom-debug': 'should-not-leak',
    }), body({ prompt: 'test' }), user, 'images/generations')

    expect(result.status).toBe(200)
    expect(calls).toHaveLength(1)
    expect(calls[0].headers).toEqual({
      authorization: 'Bearer sk-header-filter',
      'content-type': 'application/json',
    })
  })

  it('preserves multipart content-type boundaries without forwarding unrelated headers', async () => {
    const { db, user } = createGatewayFixture()
    const provider = createProvider(db, {
      name: 'Multipart Provider',
      baseUrl: 'https://upstream.test/v1',
    })
    createProviderKey(db, provider.id, { name: 'Key', secret: 'sk-multipart' })

    const calls = []
    vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
      calls.push(init)
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }))

    const result = await proxyGatewayRequest(db, request({
      'content-type': 'multipart/form-data; boundary=----test-boundary',
      'accept-language': 'zh-CN',
      'x-custom-debug': 'should-not-leak',
    }), Buffer.from('------test-boundary--'), user, 'images/edits')

    expect(result.status).toBe(200)
    expect(calls).toHaveLength(1)
    expect(calls[0].headers).toEqual({
      authorization: 'Bearer sk-multipart',
      'content-type': 'multipart/form-data; boundary=----test-boundary',
    })
  })

  it('appends provider size and ratio instructions to multipart image prompts without forwarding unrelated headers', async () => {
    const { db, user } = createGatewayFixture()
    const provider = createProvider(db, {
      name: 'Multipart Prompt Provider',
      baseUrl: 'https://upstream.test/v1',
      appendSizeToPrompt: true,
    })
    createProviderKey(db, provider.id, { name: 'Key', secret: 'sk-multipart-prompt' })

    const boundary = '----test-boundary'
    const multipartBody = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="prompt"',
      '',
      'draw',
      `--${boundary}`,
      'Content-Disposition: form-data; name="size"',
      '',
      '1536x1024',
      `--${boundary}`,
      'Content-Disposition: form-data; name="image"; filename="image.bin"',
      'Content-Type: application/octet-stream',
      '',
      'binary-draw-content',
      `--${boundary}--`,
      '',
    ].join('\r\n')
    const calls = []
    vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
      calls.push(init)
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }))

    const result = await proxyGatewayRequest(db, request({
      'content-type': `multipart/form-data; boundary=${boundary}`,
      'x-custom-debug': 'should-not-leak',
    }), Buffer.from(multipartBody, 'latin1'), user, 'images/edits')

    expect(result.status).toBe(200)
    expect(calls).toHaveLength(1)
    expect(calls[0].headers).toEqual({
      authorization: 'Bearer sk-multipart-prompt',
      'content-type': `multipart/form-data; boundary=${boundary}`,
    })
    const upstreamBody = Buffer.from(calls[0].body).toString('latin1')
    expect(upstreamBody).toContain('draw\n\nOutput size instruction: use size 1536x1024 and aspect ratio 3:2.')
    expect(upstreamBody).toContain('binary-draw-content')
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

  it('logs safe nested fetch cause diagnostics without leaking request secrets', async () => {
    process.env.GATEWAY_DEBUG = '1'
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { db, user } = createGatewayFixture()
    const provider = createProvider(db, {
      name: 'Provider',
      baseUrl: 'https://upstream.test/v1',
    })
    createProviderKey(db, provider.id, { name: 'Key', secret: 'sk-sensitive-nested-secret' })

    const cause = new Error('socket closed before headers')
    cause.code = 'UND_ERR_SOCKET'
    const error = new TypeError('fetch failed', { cause })
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw error
    }))

    await expect(proxyGatewayRequest(db, request(), body(), user, 'images/generations')).resolves.toMatchObject({
      status: 502,
    })

    const rawLogs = consoleError.mock.calls.map(([line]) => line).join('\n')
    expect(rawLogs).not.toContain('sk-sensitive-nested-secret')
    const logs = parseGatewayLogs(consoleError)
    expect(logs).toEqual(expect.arrayContaining([
      expect.objectContaining({
        event: 'gateway.upstream.error',
        abortSource: 'upstream_fetch_error',
        headerReceived: false,
        errorName: 'TypeError',
        errorMessage: 'fetch failed',
        cause: expect.objectContaining({
          errorName: 'Error',
          errorMessage: 'socket closed before headers',
          errorCode: 'UND_ERR_SOCKET',
        }),
      }),
    ]))
  })

  it('returns a request id and safe hint for suspected 60s upstream idle disconnects', async () => {
    process.env.GATEWAY_DEBUG = '1'
    vi.useFakeTimers()
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { db, user } = createGatewayFixture()
    const provider = createProvider(db, {
      name: 'Idle Provider',
      baseUrl: 'https://idle-upstream.test/v1',
      timeout: 600,
    })
    createProviderKey(db, provider.id, { name: 'Key', secret: 'sk-sensitive-idle-secret' })

    vi.stubGlobal('fetch', vi.fn(async (_url, init) => new Promise((_resolve, reject) => {
      const timer = setTimeout(() => reject(new TypeError('fetch failed')), 64_000)
      init.signal.addEventListener('abort', () => {
        clearTimeout(timer)
        reject(init.signal.reason)
      }, { once: true })
    })))

    const result = proxyGatewayRequest(db, request(), body(), user, 'images/generations', { requestId: 'gw_idle_test' })
    await Promise.resolve()
    await Promise.resolve()
    expect(fetch).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(64_000)
    const response = await result
    expect(response.status).toBe(502)
    const json = JSON.parse(response.body.toString('utf8'))
    expect(json).toMatchObject({
      error: 'Upstream request failed',
      code: 'upstream_idle_disconnect_suspected',
      requestId: 'gw_idle_test',
    })
    expect(json.hint).toContain('约 60 秒')
    expect(json.hint).not.toContain('sk-sensitive-idle-secret')

    const rawLogs = consoleError.mock.calls.map(([line]) => line).join('\n')
    expect(rawLogs).not.toContain('sk-sensitive-idle-secret')
    const logs = parseGatewayLogs(consoleError)
    expect(logs).toEqual(expect.arrayContaining([
      expect.objectContaining({
        event: 'gateway.upstream.error',
        abortSource: 'upstream_fetch_error',
        headerReceived: false,
        disconnectHintCode: 'upstream_idle_disconnect_suspected',
      }),
      expect.objectContaining({
        event: 'gateway.job.failure',
        resultClass: 'upstream_fetch_error',
      }),
    ]))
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

      const responsesGroup = await requestJson(`${baseUrl}/api/admin/groups`, {
        method: 'POST',
        headers: { cookie },
        json: { name: 'Responses Group' },
      })
      expect(responsesGroup.status).toBe(201)

      const emptyGroup = await requestJson(`${baseUrl}/api/admin/groups`, {
        method: 'POST',
        headers: { cookie },
        json: { name: 'Empty Group' },
      })
      expect(emptyGroup.status).toBe(201)

      const created = await requestJson(`${baseUrl}/api/admin/providers`, {
        method: 'POST',
        headers: { cookie },
        json: {
          name: 'HTTP Provider',
          baseUrl: 'https://upstream.test/v1',
          apiMode: 'both',
          forceResponsesStream: true,
          responsesStreamPartialImages: 5,
          groupIds: [responsesGroup.data.group.id],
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
      expect(meWithStreamingProvider.data.gatewayProfilesByGroup).toMatchObject({
        [responsesGroup.data.group.id]: expect.objectContaining({
          apiMode: 'responses',
          model: 'gpt-image-2',
        }),
      })
      expect(meWithStreamingProvider.data.gatewayProfilesByGroup).not.toHaveProperty(emptyGroup.data.group.id)

      const updated = await requestJson(`${baseUrl}/api/admin/providers/${created.data.provider.id}`, {
        method: 'PUT',
        headers: { cookie },
        json: {
          forceResponsesStream: false,
          responsesStreamPartialImages: 1,
          groupIds: [responsesGroup.data.group.id],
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
      expect(meAfterDisablingStreaming.data.gatewayProfilesByGroup).toMatchObject({
        [responsesGroup.data.group.id]: expect.objectContaining({
          apiMode: 'images',
        }),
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
