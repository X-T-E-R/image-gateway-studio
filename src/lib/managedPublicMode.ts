import { readRuntimeEnv } from './runtimeEnv'

export interface ManagedPublicModeEnv {
  readonly VITE_MANAGED_PUBLIC_MODE?: string
  readonly VITE_PUBLIC_MANAGED?: string
  readonly VITE_GPT_IMAGE_PLAYGROUND_PUBLIC_MANAGED?: string
}

const MANAGED_PUBLIC_MODE_KEYS: Array<keyof ManagedPublicModeEnv> = [
  'VITE_MANAGED_PUBLIC_MODE',
  'VITE_PUBLIC_MANAGED',
  'VITE_GPT_IMAGE_PLAYGROUND_PUBLIC_MANAGED',
]

function isTruthyEnv(value: string | undefined): boolean {
  const normalized = readRuntimeEnv(value).toLowerCase()
  return normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on'
}

export function isManagedPublicModeExpected(env: ManagedPublicModeEnv = import.meta.env): boolean {
  return MANAGED_PUBLIC_MODE_KEYS.some((key) => isTruthyEnv(env[key]))
}

export function isManagedHealthPayload(value: unknown): boolean {
  return Boolean(value && typeof value === 'object' && (value as { managed?: unknown }).managed === true)
}
