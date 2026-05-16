import { describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS } from './apiProfiles'
import {
  buildManagedGatewaySettings,
  MANAGED_GATEWAY_PROFILE_ID,
  resolveManagedGatewayProfileHint,
} from './managedGatewayProfile'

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

  it('can switch an existing managed profile back to Images when a selected group hint requires it', () => {
    const initial = buildManagedGatewaySettings(DEFAULT_SETTINGS, {
      model: 'responses-model',
      timeout: 3600,
      apiMode: 'responses',
    }).settings

    const result = buildManagedGatewaySettings(initial, {
      model: 'images-model',
      timeout: 600,
      apiMode: 'images',
    })

    expect(result.changed).toBe(true)
    expect(managedProfile(result.settings)).toMatchObject({
      model: 'images-model',
      timeout: 600,
      apiMode: 'images',
    })
  })

  it('prefers explicit per-group hints when a managed group is selected', () => {
    expect(resolveManagedGatewayProfileHint({
      gatewayProfile: { model: 'fallback-model', timeout: 600, apiMode: 'images' },
      gatewayProfilesByGroup: {
        'group-1': { model: 'responses-model', timeout: 3600, apiMode: 'responses' },
      },
    }, 'group-1')).toMatchObject({
      model: 'responses-model',
      timeout: 3600,
      apiMode: 'responses',
    })
  })

  it('does not fall back to the global hint when the selected group hint is temporarily absent', () => {
    expect(resolveManagedGatewayProfileHint({
      gatewayProfile: { model: 'fallback-model', timeout: 600, apiMode: 'images' },
      gatewayProfilesByGroup: {},
      gatewayGroups: [{ id: 'group-1' }],
    }, 'group-1')).toBeUndefined()
  })
})
