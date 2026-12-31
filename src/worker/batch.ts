import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import type { BatchResult, BatchStep } from '@shared/ipc'
import type { OpInput } from '@shared/ops'
import { PdfError } from '@engine/errors'
import { free, needsOpenPassword, openPdf, rightsOf, saveBytes, SAVE_FINAL } from '@engine/mupdf'
import { exportOffice } from '@engine/office'
import { madeUpPassword } from '@engine/security'
import { applyOperation, assertCanCopy, withKey } from '@ops/index'
import { apiError } from './apiError'

/**
 * Batch workflows (docs/decisions.md §54), as Acrobat's Action Wizard and iLovePDF's batch: the
 * same chain of steps over many files. Every file is read, changed step by step in memory and
 * written under a new name — beside the original or in a chosen folder — so no original is
 * ever overwritten. One file failing does not stop the others. Stopped (`signal`), the file in
 * hand is dropped, or finished when it is already past its steps, and the results so far are returned.
 * The main process asks for the files one by one (`part`: this one's place among them all), so that a
 * file that breaks the engine costs only itself: a new engine goes on with the next (§163).
 */

/** What went wrong with one file, named so the interface has its own words for it. */
function reasonOf(error: unknown, step: BatchStep['kind'] | undefined): ReturnType<typeof apiError> {
  // Reading or writing a file: the system's answer (ENOENT, EBUSY…) is English and carries the whole path.
  if (error instanceof Error && 'syscall' in error) return { code: 'io', message: error.message }
  if (step === 'convert' && error instanceof PdfError && error.code === 'unsupported' && !('key' in error)) return apiError(withKey(error, 'error.nothingToConvert'))
  return apiError(error)
}

function opFor(step: BatchStep, pages: number, ownerPassword: string | undefined): OpInput | null {
  switch (step.kind) {
    case 'compress':
      return { op: 'compress', level: step.level }
    case 'ocr':
      return { op: 'ocr', language: step.language }
    case 'watermark':
      return { op: 'watermark', text: step.text, opacity: 0.2, rotation: 45, size: 60 }
    case 'pageNumbers':
      return { op: 'pageNumbers', template: step.template }
    case 'rotate':
      return { op: 'rotate', pages: Array.from({ length: pages }, (_, i) => i), angle: step.angle }
    case 'protect':
      return { op: 'protect', userPassword: step.password, ownerPassword }
    case 'convert':
      return null
  }
}

/** A name that does not exist yet: "report-done.pdf", then "report-done (2).pdf"… */
function freeName(folder: string, stem: string, ext: string): string {
  let path = join(folder, `${stem}${ext}`)
  for (let n = 2; existsSync(path); n++) path = join(folder, `${stem} (${n})${ext}`)
  return path
}

export async function runBatch(files: string[], steps: BatchStep[], output: { folder: string | null; suffix: string }, progress: (fraction: number, message?: string) => void, signal?: AbortSignal, part = { at: 0, of: files.length }): Promise<BatchResult[]> {
  const results: BatchResult[] = []
  /** Lets Stop's message in (most steps hold the thread), and ends here once it came. */
  const stopPoint = async (): Promise<void> => {
    await new Promise<void>((resolve) => setImmediate(resolve))
    if (signal?.aborted) throw new PdfError('cancelled', 'Cancelled.')
  }
  const convert = steps.find((s): s is Extract<BatchStep, { kind: 'convert' }> => s.kind === 'convert')
  const changes = steps.filter((s) => s.kind !== 'convert')
  for (const [i, file] of files.entries()) {
    progress((part.at + i) / part.of, `${part.at + i + 1}/${part.of} · ${basename(file)}`)
    let current: BatchStep['kind'] | undefined
    try {
      await stopPoint()
      let bytes: Uint8Array = new Uint8Array(await readFile(file))
      // What opens `bytes` with every right: after Protect, the permissions password made up for it.
      let password: string | undefined
      const doc = openPdf(bytes)
      const locked = needsOpenPassword(doc)
      const pages = doc.countPages()
      const rights = locked ? null : rightsOf(doc)
      free(doc)
      if (locked) throw new PdfError('password-required', 'It needs a password to open.')
      if (convert && rights) {
        current = 'convert'
        assertCanCopy(rights)
        current = undefined
      }
      for (const step of changes) {
        await stopPoint()
        const next = step.kind === 'protect' ? madeUpPassword() : password
        const op = opFor(step, pages, next)
        current = step.kind
        if (op) bytes = (await applyOperation(bytes, op, { password, signal })).bytes
        password = next
        current = undefined
      }
      const folder = output.folder ?? dirname(file)
      await mkdir(folder, { recursive: true })
      const stem = `${basename(file, extname(file))}${output.suffix}`
      if (convert) {
        await stopPoint()
        const target = freeName(folder, stem, `.${convert.format}`)
        current = 'convert'
        const r = await exportOffice(bytes, { format: convert.format, layout: convert.layout ?? 'exact', removeTatweel: true, digits: 'keep', pageBreaks: false, pictureFolder: `${basename(target, extname(target))}_pictures` }, password, { signal })
        await writeFile(target, r.bytes)
        if (r.extra.length) {
          const pictures = join(folder, `${basename(target, extname(target))}_pictures`)
          await mkdir(pictures, { recursive: true })
          for (const x of r.extra) await writeFile(join(pictures, x.name), x.bytes)
        }
        current = undefined
        results.push({ input: file, output: target })
      } else {
        const final = openPdf(bytes, password)
        let out: Uint8Array
        try {
          out = saveBytes(final, SAVE_FINAL)
        } finally {
          free(final)
        }
        const target = freeName(folder, stem, '.pdf')
        await writeFile(target, out)
        results.push({ input: file, output: target })
      }
    } catch (error) {
      if (signal?.aborted && error instanceof PdfError && error.code === 'cancelled') break
      results.push({ input: file, error: reasonOf(error, current), ...(current ? { step: current } : {}) })
    }
  }
  progress((part.at + files.length) / part.of)
  return results
}
