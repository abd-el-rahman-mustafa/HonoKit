import { app } from 'electron'
import { readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

/**
 * The folder of unsaved work (decisions §163; the worker writes it, worker/recovery.ts). Leaving the app
 * in the ordinary way means that everything was saved or given up, so the copies go, except those of an
 * earlier run the person has not decided about. After a crash, or when Windows ends the app, nobody
 * comes here and they stay.
 */
export const recoveryFolder = (): string => join(app.getPath('userData'), 'recovery')

/** Left by an earlier run and not decided about; null until the window has asked, so a second copy of the app that ends at once removes nothing. */
let undecided: Set<string> | null = null

export function offered(ids: string[]): void {
  undecided = new Set(ids)
}

export function decided(ids: string[]): void {
  for (const id of ids) undecided?.delete(id)
}

export function clearRecovery(): void {
  if (!undecided) return
  let names: string[]
  try {
    names = readdirSync(recoveryFolder())
  } catch {
    return
  }
  // The descriptions first: without one, a copy is never offered.
  for (const name of names.sort((a, b) => Number(b.endsWith('.json')) - Number(a.endsWith('.json')))) {
    if (undecided.has(name.replace(/\.(json|pdf)$/, ''))) continue
    try {
      rmSync(join(recoveryFolder(), name), { force: true, maxRetries: 3, retryDelay: 50 })
    } catch {
      /* still being written: without its description it is not offered */
    }
  }
}
