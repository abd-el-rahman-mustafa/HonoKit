import { app } from 'electron'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { MAX_READING, readingPage, withoutReading, withReading, type ReadingPlace } from '@shared/reading'
import { writeStagedSync } from '../worker/staging'
import { getSettings } from './settings'

/** The pages PDFs were left at: a file of its own, beside the settings (decisions §163). */
const file = (): string => join(app.getPath('userData'), 'reading.json')
const Schema = z.array(z.object({ path: z.string().max(4000), page: z.number().int().min(0) })).max(MAX_READING)

let places: ReadingPlace[] | null = null

function all(): ReadingPlace[] {
  if (places) return places
  try {
    places = Schema.parse(JSON.parse(readFileSync(file(), 'utf8')))
  } catch {
    places = []
  }
  return places
}

function put(next: ReadingPlace[]): void {
  if (JSON.stringify(next) === JSON.stringify(all())) return
  places = next
  try {
    writeStagedSync(file(), JSON.stringify(next))
  } catch (error) {
    console.error('reading places: not written', error)
  }
}

/** Incognito, or the setting off: nothing is noted. */
export function noteReading(path: string, page: number): void {
  if (!getSettings().incognito && getSettings().resumePage) put(withReading(all(), path, page))
}

export function startPage(path: string, pages: number): number {
  return getSettings().resumePage ? readingPage(all(), path, pages) : 0
}

/** Clearing Recent, or taking one file off it, forgets where it was read too. */
export function forgetReading(path?: string): void {
  put(withoutReading(all(), path))
}
