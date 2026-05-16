import { describe, expect, it } from 'vitest'
import { deriveAspectRatio, renderPromptTemplate } from './promptTemplates'
import { DEFAULT_PARAMS } from '../types'

const params = { ...DEFAULT_PARAMS, size: '1536x1024', quality: 'high' as const, output_format: 'webp' as const, n: 2 }

describe('prompt template rendering', () => {
  it('renders supported placeholders and derives ratio', () => {
    expect(renderPromptTemplate('{{ prompt }} | {{size}} | {{ratio}} | {{quality}} | {{output_format}} | {{n}}', {
      prompt: 'a city',
      params,
    })).toBe('a city | 1536x1024 | 3:2 | high | webp | 2')
  })

  it('appends the prompt when the template omits prompt placeholder', () => {
    expect(renderPromptTemplate('Style: cinematic', { prompt: 'a forest', params }))
      .toBe('Style: cinematic\n\na forest')
  })

  it('preserves unknown placeholders', () => {
    expect(renderPromptTemplate('{{prompt}} {{unsupported}}', { prompt: 'x', params }))
      .toBe('x {{unsupported}}')
  })

  it('uses auto ratio for invalid sizes', () => {
    expect(deriveAspectRatio('auto')).toBe('auto')
    expect(deriveAspectRatio('bad')).toBe('auto')
  })
})
