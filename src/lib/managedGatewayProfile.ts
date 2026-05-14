import type { ApiProfile, AppSettings } from '../types'
import { createDefaultOpenAIProfile, DEFAULT_IMAGES_MODEL, normalizeSettings } from './apiProfiles'
import { adminApiUrl, MANAGED_GATEWAY_BASE_URL } from './adminApi'

export const MANAGED_GATEWAY_PROFILE_ID = 'managed-gateway'
export const MANAGED_GATEWAY_PROFILE_NAME = '托管网关'
export const MANAGED_GATEWAY_PLACEHOLDER_KEY = 'managed-gateway'

export type ManagedGatewayProfileHint = {
  model?: string
  timeout?: number
  apiMode?: 'images' | 'responses' | 'both'
}

const LEGACY_RELATIVE_GATEWAY_BASE_URL = adminApiUrl('/api/gateway/v1')

export function isManagedGatewayProfile(profile: ApiProfile | null | undefined) {
  if (!profile) return false
  return profile.id === MANAGED_GATEWAY_PROFILE_ID ||
    profile.baseUrl === MANAGED_GATEWAY_BASE_URL ||
    profile.baseUrl === LEGACY_RELATIVE_GATEWAY_BASE_URL
}

export function isManagedGatewayProfileActive(settings: AppSettings) {
  const normalized = normalizeSettings(settings)
  const active = normalized.profiles.find((profile) => profile.id === normalized.activeProfileId)
  return isManagedGatewayProfile(active)
}

export function buildManagedGatewaySettings(
  settings: AppSettings,
  hint: ManagedGatewayProfileHint = {},
): { settings: AppSettings, changed: boolean } {
  const normalized = normalizeSettings(settings)
  const existing = normalized.profiles.find((profile) => profile.id === MANAGED_GATEWAY_PROFILE_ID)
  const apiMode = hint.apiMode === 'responses'
    ? 'responses'
    : hint.apiMode === 'images'
      ? 'images'
      : existing?.apiMode === 'responses'
        ? 'responses'
        : 'images'
  const nextProfile = createDefaultOpenAIProfile({
    id: MANAGED_GATEWAY_PROFILE_ID,
    name: MANAGED_GATEWAY_PROFILE_NAME,
    provider: 'openai',
    baseUrl: MANAGED_GATEWAY_BASE_URL,
    apiKey: MANAGED_GATEWAY_PLACEHOLDER_KEY,
    model: hint.model || existing?.model || DEFAULT_IMAGES_MODEL,
    timeout: hint.timeout || existing?.timeout || 600,
    apiMode,
    apiProxy: false,
  })

  const profiles = existing
    ? normalized.profiles.map((profile) => profile.id === MANAGED_GATEWAY_PROFILE_ID ? { ...profile, ...nextProfile } : profile)
    : [...normalized.profiles, nextProfile]
  const nextSettings = normalizeSettings({ ...normalized, profiles, activeProfileId: MANAGED_GATEWAY_PROFILE_ID })
  const changed = normalized.activeProfileId !== MANAGED_GATEWAY_PROFILE_ID ||
    !existing ||
    existing.baseUrl !== nextProfile.baseUrl ||
    existing.apiKey !== nextProfile.apiKey ||
    existing.model !== nextProfile.model ||
    existing.timeout !== nextProfile.timeout ||
    existing.apiMode !== nextProfile.apiMode ||
    existing.apiProxy !== nextProfile.apiProxy

  return { settings: nextSettings, changed }
}
