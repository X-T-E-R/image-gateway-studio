import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import Header from './Header'
import type { ManagedUser } from '../lib/adminApi'
import appSource from '../App.tsx?raw'

vi.mock('../hooks/useVersionCheck', () => ({
  useVersionCheck: () => ({
    hasUpdate: false,
    latestRelease: null,
    dismiss: vi.fn(),
  }),
}))

function managedUser(role: ManagedUser['role']): ManagedUser {
  return {
    id: `${role}-user`,
    email: `${role}@example.com`,
    name: role,
    role,
    status: 'active',
    quotaLimit: 10,
    quotaUsed: 2,
    hasPassword: true,
    hasOidc: false,
    createdAt: '2026-05-15T00:00:00.000Z',
    updatedAt: '2026-05-15T00:00:00.000Z',
  }
}

beforeEach(() => {
  vi.stubGlobal('window', {
    navigator: {
      standalone: false,
      userAgent: 'Vitest',
      platform: 'Win32',
      maxTouchPoints: 0,
    },
    matchMedia: vi.fn(() => ({ matches: true })),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    clearTimeout: vi.fn(),
    setTimeout: vi.fn(),
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('managed header smoke coverage', () => {
  it('renders the admin-only entry next to normal header actions', () => {
    const html = renderToStaticMarkup(<Header managedUser={managedUser('admin')} />)

    expect(html).toContain('href="/admin"')
    expect(html).toContain('管理员面板')
    expect(html).toContain('admin@example.com')
    expect(html).not.toContain('托管网关已启用')
  })

  it('does not render the admin entry for ordinary managed users', () => {
    const html = renderToStaticMarkup(<Header managedUser={managedUser('user')} />)

    expect(html).toContain('user@example.com')
    expect(html).not.toContain('管理员面板')
    expect(html).not.toContain('href="/admin"')
  })

  it('keeps the removed root managed banner text out of the app shell source', () => {
    expect(appSource).not.toContain('托管网关已启用')
  })
})
