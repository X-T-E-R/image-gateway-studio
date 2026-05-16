import { describe, expect, it } from 'vitest'
import { isManagedHealthPayload, isManagedPublicModeExpected, type ManagedPublicModeEnv } from './managedPublicMode'

describe('managed public mode detection', () => {
  it.each([
    ['VITE_MANAGED_PUBLIC_MODE', 'true'],
    ['VITE_MANAGED_PUBLIC_MODE', '1'],
    ['VITE_PUBLIC_MANAGED', 'yes'],
    ['VITE_GPT_IMAGE_PLAYGROUND_PUBLIC_MANAGED', 'on'],
  ] as const)('treats %s=%s as public managed mode', (key, value) => {
    expect(isManagedPublicModeExpected({ [key]: value } as ManagedPublicModeEnv)).toBe(true)
  })

  it('keeps static/dev fallback unless an explicit public-managed flag is set', () => {
    expect(isManagedPublicModeExpected({})).toBe(false)
    expect(isManagedPublicModeExpected({ VITE_MANAGED_PUBLIC_MODE: 'false' })).toBe(false)
    expect(isManagedPublicModeExpected({ VITE_MANAGED_PUBLIC_MODE: '0', VITE_PUBLIC_MANAGED: '' })).toBe(false)
  })

  it('recognizes managed health payloads without treating arbitrary API responses as managed', () => {
    expect(isManagedHealthPayload({ ok: true, managed: true })).toBe(true)
    expect(isManagedHealthPayload({ ok: true })).toBe(false)
    expect(isManagedHealthPayload({ managed: 'true' })).toBe(false)
    expect(isManagedHealthPayload(null)).toBe(false)
  })
})
