import { afterEach, describe, expect, it, vi } from 'vitest'
import { adminApi } from './adminApi'

function jsonResponse(data: unknown, init: ResponseInit = {}) {
  const headers = new Headers(init.headers)
  headers.set('content-type', 'application/json')
  return new Response(JSON.stringify(data), {
    status: init.status ?? 200,
    headers,
  })
}

function fetchMock() {
  return vi.spyOn(globalThis, 'fetch')
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('managed admin API client methods', () => {
  it('uses server task APIs with no-store credentials and typed payloads', async () => {
    const mock = fetchMock().mockResolvedValue(jsonResponse({
      task: {
        id: 'server-task-1',
        userId: 'user-1',
        status: 'running',
        rawPrompt: 'raw prompt',
        submittedPrompt: 'rendered prompt',
        prompt: 'rendered prompt',
        params: {},
        createdAt: '2026-05-15T00:00:00.000Z',
        updatedAt: '2026-05-15T00:00:00.000Z',
      },
    }))

    const response = await adminApi.createUserTask({
      rawPrompt: 'raw prompt',
      submittedPrompt: 'rendered prompt',
      gatewayGroupId: 'group-1',
      promptTemplateId: 'template-1',
    })

    expect(response?.task).toMatchObject({
      id: 'server-task-1',
      rawPrompt: 'raw prompt',
      submittedPrompt: 'rendered prompt',
    })
    expect(mock).toHaveBeenCalledWith('/api/tasks', expect.objectContaining({
      method: 'POST',
      credentials: 'include',
      cache: 'no-store',
      body: JSON.stringify({
        rawPrompt: 'raw prompt',
        submittedPrompt: 'rendered prompt',
        gatewayGroupId: 'group-1',
        promptTemplateId: 'template-1',
      }),
    }))
  })

  it('builds admin task filter URLs for storage/task smoke coverage', async () => {
    const mock = fetchMock().mockResolvedValue(jsonResponse({ tasks: [] }))

    await adminApi.tasks({
      userId: 'user 1',
      status: 'done',
      groupId: 'group-1',
      templateId: 'template-1',
      from: '2026-05-15T00:00:00.000Z',
      limit: 25,
    })

    const [url] = mock.mock.calls[0]
    expect(String(url)).toBe('/api/admin/tasks?userId=user+1&status=done&groupId=group-1&templateId=template-1&from=2026-05-15T00%3A00%3A00.000Z&limit=25')
  })

  it('exposes admin storage and announcement endpoints', async () => {
    const mock = fetchMock()
      .mockResolvedValueOnce(jsonResponse({ storage: { totals: { tasks: 1, assets: 2, bytes: 3 }, byStatus: [], byUser: [], byKind: [] } }))
      .mockResolvedValueOnce(jsonResponse({ announcements: [] }))
      .mockResolvedValueOnce(jsonResponse({ announcement: { id: 'announcement-1', title: 'Notice', body: 'Body', level: 'info', enabled: true, startsAt: null, endsAt: null } }, { status: 201 }))
      .mockResolvedValueOnce(jsonResponse({ announcement: { id: 'announcement-1', title: 'Notice', body: 'Body', level: 'warning', enabled: true, startsAt: null, endsAt: null } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))

    await adminApi.storage()
    await adminApi.adminAnnouncements()
    await adminApi.createAnnouncement({ title: 'Notice', body: 'Body', level: 'info', enabled: true })
    await adminApi.updateAnnouncement('announcement-1', { level: 'warning' })
    await adminApi.deleteAnnouncement('announcement-1')

    expect(mock.mock.calls.map(([url, init]) => [url, (init as RequestInit | undefined)?.method || 'GET'])).toEqual([
      ['/api/admin/storage', 'GET'],
      ['/api/admin/announcements', 'GET'],
      ['/api/admin/announcements', 'POST'],
      ['/api/admin/announcements/announcement-1', 'PUT'],
      ['/api/admin/announcements/announcement-1', 'DELETE'],
    ])
  })

  it('falls back to user announcements when the admin announcements endpoint is forbidden', async () => {
    const mock = fetchMock()
      .mockResolvedValueOnce(jsonResponse({ error: 'Forbidden' }, { status: 403 }))
      .mockResolvedValueOnce(jsonResponse({
        announcements: [{
          id: 'announcement-1',
          title: 'Notice',
          body: 'Body',
          level: 'info',
          enabled: true,
          startsAt: null,
          endsAt: null,
          dismissed: false,
        }],
      }))
      .mockResolvedValueOnce(jsonResponse({
        announcement: {
          id: 'announcement-1',
          title: 'Notice',
          body: 'Body',
          level: 'info',
          enabled: true,
          startsAt: null,
          endsAt: null,
          dismissed: true,
        },
      }))

    await expect(adminApi.announcements()).resolves.toMatchObject({
      announcements: [expect.objectContaining({ id: 'announcement-1' })],
    })
    await expect(adminApi.dismissAnnouncement('announcement-1')).resolves.toMatchObject({
      announcement: expect.objectContaining({ dismissed: true }),
    })
    expect(mock.mock.calls.map(([url]) => url)).toEqual([
      '/api/admin/announcements',
      '/api/announcements',
      '/api/announcements/announcement-1/dismiss',
    ])
  })
})
