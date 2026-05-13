import { describe, expect, it } from 'vitest'
import {
  estimateUnits,
  isRetryableStatus,
  pickRoundRobinKey,
  requestModeForGatewayPath,
  sortProvidersForRouting,
  withJsonModelOverride,
} from './core.mjs'

describe('managed gateway core', () => {
  it('estimates units from JSON n and falls back for multipart', () => {
    expect(estimateUnits('application/json', Buffer.from(JSON.stringify({ n: 3 })))).toBe(3)
    expect(estimateUnits('application/json', Buffer.from(JSON.stringify({ tools: [{ n: 2 }] })))).toBe(2)
    expect(estimateUnits('multipart/form-data', Buffer.from('ignored'))).toBe(1)
  })

  it('orders providers by priority and request mode', () => {
    const providers = [
      { id: 'b', priority: 20, apiMode: 'images', enabled: true },
      { id: 'a', priority: 10, apiMode: 'both', enabled: true },
      { id: 'c', priority: 5, apiMode: 'responses', enabled: true },
      { id: 'd', priority: 1, apiMode: 'images', enabled: false },
    ]
    expect(sortProvidersForRouting(providers, 'images').map((p) => p.id)).toEqual(['a', 'b'])
    expect(sortProvidersForRouting(providers, 'responses').map((p) => p.id)).toEqual(['c', 'a'])
  })

  it('picks keys in round-robin order and skips excluded keys', () => {
    const keys = [
      { id: 'k1', enabled: true },
      { id: 'k2', enabled: true },
      { id: 'k3', enabled: false },
    ]
    expect(pickRoundRobinKey(keys, null)?.id).toBe('k1')
    expect(pickRoundRobinKey(keys, 'k1')?.id).toBe('k2')
    expect(pickRoundRobinKey(keys, 'k2')?.id).toBe('k1')
    expect(pickRoundRobinKey(keys, 'k1', new Set(['k2']))?.id).toBe('k1')
  })

  it('recognizes gateway paths and retryable status codes', () => {
    expect(requestModeForGatewayPath('images/generations')).toBe('images')
    expect(requestModeForGatewayPath('responses')).toBe('responses')
    expect(requestModeForGatewayPath('audio/speech')).toBeNull()
    expect(isRetryableStatus(429)).toBe(true)
    expect(isRetryableStatus(500)).toBe(true)
    expect(isRetryableStatus(400)).toBe(false)
  })

  it('overrides model in JSON gateway bodies only', () => {
    const overridden = withJsonModelOverride('application/json', Buffer.from('{"model":"old","n":1}'), 'new-model')
    expect(JSON.parse(overridden.body.toString()).model).toBe('new-model')

    const untouched = withJsonModelOverride('multipart/form-data', Buffer.from('model=old'), 'new-model')
    expect(untouched.body.toString()).toBe('model=old')
  })
})
