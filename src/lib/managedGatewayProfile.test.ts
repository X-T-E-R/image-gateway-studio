import { describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS } from './apiProfiles'
import { buildManagedGatewaySettings, MANAGED_GATEWAY_PROFILE_ID } from './managedGatewayProfile'

function managedProfile(settings: ReturnType<typeof buildManagedGatewaySettings>['settings']) {
  const profile = settings.profiles.find((item) => item.id === MANAGED_GATEWAY_PROFILE_ID)
  if (!profile) throw new Error('Managed gateway profile was not created')
  return profile
}

describe('buildManagedGatewaySettings', () => {
  it('uses backend gateway profile hints for managed Responses providers', () => {
    const result = buildManagedGatewaySettings(DEFAULT_SETTINGS, {
      model: 'responses-model',
      timeout: 3600,
      apiMode: 'responses',
    })

    expect(managedProfile(result.settings)).toMatchObject({
      model: 'responses-model',
      timeout: 3600,
      apiMode: 'responses',
    })
  })

  it('preserves an existing managed Responses profile when no backend hint is provided', () => {
    const initial = buildManagedGatewaySettings(DEFAULT_SETTINGS, {
      model: 'responses-model',
      timeout: 3600,
      apiMode: 'responses',
    }).settings

    const result = buildManagedGatewaySettings(initial)

    expect(result.changed).toBe(false)
    expect(managedProfile(result.settings)).toMatchObject({
      model: 'responses-model',
      timeout: 3600,
      apiMode: 'responses',
    })
  })
})
