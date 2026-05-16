import type { TaskParams } from '../types'

export interface PromptTemplateInput {
  prompt: string
  params: TaskParams
}

export function deriveAspectRatio(size: string): string {
  const match = String(size || '').trim().match(/^(\d+)\s*x\s*(\d+)$/i)
  if (!match) return 'auto'
  let width = Number(match[1])
  let height = Number(match[2])
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return 'auto'
  const gcd = (a: number, b: number): number => b === 0 ? a : gcd(b, a % b)
  const divisor = gcd(Math.trunc(width), Math.trunc(height)) || 1
  width = width / divisor
  height = height / divisor
  return `${width}:${height}`
}

export function renderPromptTemplate(templateBody: string, input: PromptTemplateInput): string {
  const body = String(templateBody || '')
  if (!body.trim()) return input.prompt
  const values: Record<string, string> = {
    prompt: input.prompt,
    size: input.params.size,
    ratio: deriveAspectRatio(input.params.size),
    quality: input.params.quality,
    output_format: input.params.output_format,
    n: String(input.params.n),
  }
  const hasPrompt = /\{\{\s*prompt\s*\}\}/.test(body)
  const rendered = body.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (match, name: string) => (
    Object.prototype.hasOwnProperty.call(values, name) ? values[name] : match
  ))
  return hasPrompt ? rendered : `${rendered.trim()}\n\n${input.prompt}`.trim()
}
