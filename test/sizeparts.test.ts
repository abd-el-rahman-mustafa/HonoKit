import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PDFDocument } from 'pdf-lib'
import { afterAll, expect, it } from 'vitest'
import { free, openPdf } from '@engine/mupdf'
import { extractText } from '@engine/text'
import { Sessions } from '../src/worker/sessions'
import { makeNoiseJpeg } from './fixtures'

/** Split by size: every part within the limit, every page once and in order (docs/decisions.md §163). */

const dir = mkdtempSync(join(tmpdir(), 'powerpdf-size-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

/** Pages with a picture of their own (of the given sizes) and one shared by all. */
async function pictures(sides: number[], shared = 0): Promise<Uint8Array> {
  const pdf = await PDFDocument.create()
  const all = shared ? await pdf.embedJpg(makeNoiseJpeg(shared, shared)) : null
  for (const [i, side] of sides.entries()) {
    const page = pdf.addPage([400, 500])
    page.drawText(`page ${i + 1}`, { x: 20, y: 20, size: 12 })
    if (side) page.drawImage(await pdf.embedJpg(makeNoiseJpeg(side, side)), { x: 20, y: 50, width: 300, height: 300 })
    if (all) page.drawImage(all, { x: 330, y: 400, width: 50, height: 50 })
  }
  return new Uint8Array(await pdf.save())
}

function pagesIn(file: string): string[] {
  const doc = openPdf(new Uint8Array(readFileSync(file)))
  try {
    return Array.from({ length: doc.countPages() }, (_, p) => extractText(doc, p).trim())
  } finally {
    free(doc)
  }
}

async function split(bytes: Uint8Array, limit: number, folder: string): Promise<{ files: string[]; over: number }> {
  const sessions = new Sessions()
  try {
    return await sessions.splitBySize(sessions.openBytes('report.pdf', bytes).id, limit, folder)
  } finally {
    sessions.closeAll()
  }
}

it('fills each part without passing the limit', async () => {
  const bytes = await pictures(Array.from({ length: 14 }, (_, i) => 90 + (i % 5) * 30), 160)
  const limit = Math.round(bytes.length / 3)
  const { files, over } = await split(bytes, limit, join(dir, 'fill'))
  expect(over).toBe(0)
  expect(files.flatMap(pagesIn)).toEqual(Array.from({ length: 14 }, (_, i) => `page ${i + 1}`))
  const sizes = files.map((f) => statSync(f).size)
  expect(Math.max(...sizes)).toBeLessThanOrEqual(limit)
  // Not many more files than are needed.
  expect(files.length).toBeLessThanOrEqual(5)
})

it('gives a page heavier than the limit a file of its own, and says so', async () => {
  const bytes = await pictures([60, 420, 60, 60])
  const { files, over } = await split(bytes, 60_000, join(dir, 'heavy'))
  expect(over).toBe(1)
  expect(files.map(pagesIn)).toEqual([['page 1'], ['page 2'], ['page 3', 'page 4']])
})

it('replaces no file, and leaves nothing behind when it is stopped', async () => {
  const bytes = await pictures([200, 200, 200, 200])
  const folder = join(dir, 'stop')
  const limit = 60_000
  await split(bytes, limit, folder)
  const first = readdirSync(folder)
  writeFileSync(join(folder, 'mine.txt'), 'x')
  const controller = new AbortController()
  const sessions = new Sessions()
  const { id } = sessions.openBytes('report.pdf', bytes)
  await expect(sessions.splitBySize(id, limit, folder, { signal: controller.signal, progress: (f) => f > 0.2 && controller.abort() })).rejects.toMatchObject({ code: 'cancelled' })
  sessions.closeAll()
  expect(readdirSync(folder).sort()).toEqual([...first, 'mine.txt'].sort())
  expect(existsSync(join(folder, 'mine.txt'))).toBe(true)
})
