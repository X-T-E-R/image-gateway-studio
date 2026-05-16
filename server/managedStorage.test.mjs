import { afterEach, describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from './db.mjs'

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

async function withServer(fn) {
  const port = 26000 + Math.floor(Math.random() * 10000)
  const baseUrl = `http://127.0.0.1:${port}`
  const tempDir = mkdtempSync(join(tmpdir(), 'gpt-image-playground-managed-storage-'))
  const dbPath = join(tempDir, 'test.sqlite')
  const assetsDir = join(tempDir, 'assets')
  const child = spawn(process.execPath, ['--no-warnings', 'server/app.mjs'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      APP_SECRET: 'test-managed-storage-secret',
      COOKIE_SECURE: 'false',
      GPT_IMAGE_PLAYGROUND_DB: dbPath,
      GPT_IMAGE_PLAYGROUND_ASSETS_DIR: assetsDir,
      HOST: '127.0.0.1',
      PORT: String(port),
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  child.stderr.resume()

  try {
    await waitForServer(baseUrl)
    await fn({ baseUrl, dbPath, assetsDir })
  } finally {
    if (child.exitCode == null) {
      child.kill()
      await new Promise((resolve) => child.once('exit', resolve))
    }
    rmSync(tempDir, { recursive: true, force: true })
  }
}

async function bootstrap(baseUrl) {
  const response = await requestJson(`${baseUrl}/api/auth/bootstrap`, {
    method: 'POST',
    json: {
      email: 'owner@example.com',
      name: 'Owner',
      password: 'correct horse battery staple',
    },
  })
  expect(response.status).toBe(200)
  return {
    user: response.data.user,
    cookie: response.headers['set-cookie']?.[0],
  }
}

async function registerUser(baseUrl, adminCookie, email) {
  const invite = await requestJson(`${baseUrl}/api/admin/invites`, {
    method: 'POST',
    headers: { cookie: adminCookie },
    json: { note: email },
  })
  expect(invite.status).toBe(201)
  const response = await requestJson(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    json: {
      email,
      name: email.split('@')[0],
      password: 'correct horse battery staple',
      inviteCode: invite.data.invite.code,
    },
  })
  expect(response.status).toBe(200)
  return {
    user: response.data.user,
    cookie: response.headers['set-cookie']?.[0],
  }
}

afterEach(() => {
  restoreEnv()
})

function expectNoAssetPath(value) {
  expect(JSON.stringify(value)).not.toContain('"path"')
  expect(JSON.stringify(value)).not.toContain('C:\\')
}

describe('managed task storage APIs', () => {
  it('persists user tasks/assets and enforces user/admin boundaries', async () => {
    await withServer(async ({ baseUrl, dbPath }) => {
      const admin = await bootstrap(baseUrl)
      const userA = await registerUser(baseUrl, admin.cookie, 'user-a@example.com')
      const userB = await registerUser(baseUrl, admin.cookie, 'user-b@example.com')

      const created = await requestJson(`${baseUrl}/api/tasks`, {
        method: 'POST',
        headers: { cookie: userA.cookie },
        json: {
          clientTaskId: 'client-task-1',
          status: 'running',
          rawPrompt: 'raw prompt',
          submittedPrompt: 'rendered prompt',
          params: { size: '1024x1024' },
          gatewayGroupId: 'group-fast',
          gatewayGroupName: 'Fast',
          promptTemplateId: 'template-1',
          promptTemplateName: 'Template',
          inputImageIds: ['input-1'],
        },
      })
      expect(created.status).toBe(201)
      expect(created.data.task).toMatchObject({
        userId: userA.user.id,
        rawPrompt: 'raw prompt',
        submittedPrompt: 'rendered prompt',
        gatewayGroupId: 'group-fast',
        promptTemplateId: 'template-1',
        clientTaskId: 'client-task-1',
        inputImageIds: ['input-1'],
      })

      const updated = await requestJson(`${baseUrl}/api/tasks/${created.data.task.id}`, {
        method: 'PUT',
        headers: { cookie: userA.cookie },
        json: {
          status: 'done',
          rawImageUrls: ['https://cdn.example/output.png'],
          outputImages: ['output-1'],
          assets: [{
            id: 'asset-output-1',
            kind: 'output',
            path: 'C:\\private\\should-not-persist.png',
            url: 'https://cdn.example/output.png',
            mimeType: 'image/png',
            bytes: 1234,
            width: 1024,
            height: 1024,
            metadata: {
              path: 'C:\\private\\metadata-path.png',
              safe: true,
            },
          }],
        },
      })
      expect(updated.status).toBe(200)
      expect(updated.data.task).toMatchObject({
        status: 'done',
        outputImages: ['output-1'],
        rawImageUrls: ['https://cdn.example/output.png'],
      })
      expect(updated.data.task.assets).toEqual([
        expect.objectContaining({ id: 'asset-output-1', kind: 'output', bytes: 1234, metadata: { safe: true } }),
      ])
      expectNoAssetPath(updated.data.task.assets)

      const db = openDatabase(dbPath)
      const storedAsset = db.prepare('SELECT path, metadata_json FROM generation_assets WHERE id = ?').get('asset-output-1')
      db.close()
      expect(storedAsset.path).toBeNull()
      expect(JSON.parse(storedAsset.metadata_json)).toEqual({ safe: true })

      const otherUserRead = await requestJson(`${baseUrl}/api/tasks/${created.data.task.id}`, {
        headers: { cookie: userB.cookie },
      })
      expect(otherUserRead.status).toBe(404)

      const userList = await requestJson(`${baseUrl}/api/tasks`, {
        headers: { cookie: userA.cookie },
      })
      expect(userList.status).toBe(200)
      expect(userList.data.tasks.map((task) => task.id)).toContain(created.data.task.id)

      const adminList = await requestJson(`${baseUrl}/api/admin/tasks?userId=${encodeURIComponent(userA.user.id)}&status=done`, {
        headers: { cookie: admin.cookie },
      })
      expect(adminList.status).toBe(200)
      expect(adminList.data.tasks).toEqual([
        expect.objectContaining({
          id: created.data.task.id,
          userEmail: 'user-a@example.com',
          status: 'done',
        }),
      ])
      expectNoAssetPath(adminList.data.tasks)

      const storage = await requestJson(`${baseUrl}/api/admin/storage`, {
        headers: { cookie: admin.cookie },
      })
      expect(storage.status).toBe(200)
      expect(storage.data.storage.totals).toMatchObject({ tasks: 1, assets: 1, bytes: 1234 })
      expect(storage.data.storage.byKind).toEqual([
        expect.objectContaining({ kind: 'output', count: 1, bytes: 1234 }),
      ])

      const ordinaryAdminList = await requestJson(`${baseUrl}/api/admin/tasks`, {
        headers: { cookie: userA.cookie },
      })
      expect(ordinaryAdminList.status).toBe(403)

      const deleted = await requestJson(`${baseUrl}/api/tasks/${created.data.task.id}`, {
        method: 'DELETE',
        headers: { cookie: userA.cookie },
      })
      expect(deleted.status).toBe(200)
      const afterDelete = await requestJson(`${baseUrl}/api/tasks`, {
        headers: { cookie: userA.cookie },
      })
      expect(afterDelete.data.tasks.map((task) => task.id)).not.toContain(created.data.task.id)
    })
  })
})

describe('managed announcements APIs', () => {
  it('lets admins publish announcements and users dismiss active announcements', async () => {
    await withServer(async ({ baseUrl }) => {
      const admin = await bootstrap(baseUrl)
      const user = await registerUser(baseUrl, admin.cookie, 'reader@example.com')

      const forbidden = await requestJson(`${baseUrl}/api/admin/announcements`, {
        headers: { cookie: user.cookie },
      })
      expect(forbidden.status).toBe(403)

      const created = await requestJson(`${baseUrl}/api/admin/announcements`, {
        method: 'POST',
        headers: { cookie: admin.cookie },
        json: {
          title: 'Maintenance',
          body: 'The gateway will restart tonight.',
          level: 'not-a-real-level',
          enabled: true,
        },
      })
      expect(created.status).toBe(201)
      expect(created.data.announcement).toMatchObject({
        title: 'Maintenance',
        level: 'info',
        enabled: true,
      })

      const listed = await requestJson(`${baseUrl}/api/announcements`, {
        headers: { cookie: user.cookie },
      })
      expect(listed.status).toBe(200)
      expect(listed.data.announcements).toEqual([
        expect.objectContaining({ id: created.data.announcement.id, dismissed: false }),
      ])

      const dismissed = await requestJson(`${baseUrl}/api/announcements/${created.data.announcement.id}/dismiss`, {
        method: 'POST',
        headers: { cookie: user.cookie },
      })
      expect(dismissed.status).toBe(200)
      expect(dismissed.data.announcement).toMatchObject({ dismissed: true })

      const afterDismiss = await requestJson(`${baseUrl}/api/announcements`, {
        headers: { cookie: user.cookie },
      })
      expect(afterDismiss.status).toBe(200)
      expect(afterDismiss.data.announcements).toEqual([])

      const adminAfterDismiss = await requestJson(`${baseUrl}/api/admin/announcements`, {
        headers: { cookie: admin.cookie },
      })
      expect(adminAfterDismiss.status).toBe(200)
      expect(adminAfterDismiss.data.announcements).toEqual([
        expect.objectContaining({ id: created.data.announcement.id, dismissed: false }),
      ])

      const updated = await requestJson(`${baseUrl}/api/admin/announcements/${created.data.announcement.id}`, {
        method: 'PUT',
        headers: { cookie: admin.cookie },
        json: { enabled: false },
      })
      expect(updated.status).toBe(200)
      expect(updated.data.announcement.enabled).toBe(false)

      const hidden = await requestJson(`${baseUrl}/api/announcements`, {
        headers: { cookie: user.cookie },
      })
      expect(hidden.status).toBe(200)
      expect(hidden.data.announcements).toEqual([])

      const deleted = await requestJson(`${baseUrl}/api/admin/announcements/${created.data.announcement.id}`, {
        method: 'DELETE',
        headers: { cookie: admin.cookie },
      })
      expect(deleted.status).toBe(200)
    })
  })
})
