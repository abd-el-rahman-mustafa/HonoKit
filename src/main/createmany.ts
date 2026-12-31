import type { ApiError, DocInfo, Result } from '@shared/ipc'
import { basename, extname } from 'node:path'
import type { Method } from './create'

export interface Created {
  docs: DocInfo[]
  methods: Method[]
  /** What our own converters could not draw faithfully, said once. */
  notes: string[]
  /** The files that could not be turned into a PDF, and why; the others are made all the same. */
  failed: Array<{ name: string; reason: string }>
}

/** How a file is converted, and how the documents made are opened, joined and closed (main/index.ts). */
export interface Steps {
  convert(path: string): Promise<{ bytes: Uint8Array; method: Method; notes?: string[] }>
  open(name: string, bytes: Uint8Array): Promise<Result<DocInfo>>
  merge(docs: DocInfo[]): Promise<Result<DocInfo>>
  close(doc: DocInfo): Promise<unknown>
}

/**
 * Create PDF from several files, one after another. A file that fails is named and the rest go on:
 * its error used to end the work, and the PDFs already made stayed open unseen (docs/decisions.md
 * §160). Only when none could be made is it an error.
 */
export async function createMany(files: string[], combine: boolean, steps: Steps): Promise<Result<Created>> {
  const docs: DocInfo[] = []
  const methods: Method[] = []
  const notes = new Set<string>()
  const failed: Created['failed'] = []
  let last: ApiError | null = null
  for (const file of files) {
    const fail = (error: ApiError): void => {
      failed.push({ name: basename(file), reason: error.message })
      last = error
    }
    try {
      const made = await steps.convert(file)
      const doc = await steps.open(`${basename(file, extname(file))}.pdf`, made.bytes)
      if (!doc.ok) {
        fail(doc.error)
        continue
      }
      docs.push(doc.value)
      methods.push(made.method)
      for (const n of made.notes ?? []) notes.add(n)
    } catch (error) {
      fail({ code: 'unsupported', message: (error as Error).message })
    }
  }
  if (docs.length === 0) return { ok: false, error: { ...(last ?? { code: 'unsupported' as const }), message: failed.map((f) => `${f.name}: ${f.reason}`).join('\n') } }
  const value = { docs, methods, notes: [...notes], failed }
  if (combine && docs.length > 1) {
    const merged = await steps.merge(docs)
    // Joined, or left apart as they were made.
    if (merged.ok) {
      for (const d of docs) await steps.close(d)
      return { ok: true, value: { ...value, docs: [merged.value] } }
    }
  }
  return { ok: true, value }
}
