import type { ApiError } from '@shared/ipc'
import { PdfError } from '@engine/errors'

/** An error as it crosses to the window: its code, and a sentence of the interface's own when the engine named one (src/ops withKey). */
export function apiError(error: unknown): ApiError {
  const code = error instanceof PdfError ? error.code : 'internal'
  const message = error instanceof Error ? error.message : String(error)
  const { key, values } = (error ?? {}) as { key?: unknown; values?: unknown }
  if (typeof key !== 'string') return { code, message }
  return { code, message, key, ...(values && typeof values === 'object' ? { values: values as Record<string, string | number> } : {}) }
}
