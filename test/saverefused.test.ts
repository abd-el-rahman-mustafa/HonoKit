import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Sessions } from '../src/worker/sessions'
import { makeLatinPdf } from './fixtures'

// A save the file system refuses keeps the file and the unsaved change, and says how to keep the
// work: a refused save over the open file points to Save as; a save to a new place asks for another one.

let dir: string
let sessions: Sessions

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'powerpdf-refused-'))
  sessions = new Sessions()
})
afterEach(() => {
  sessions.closeAll()
  for (const name of readdirSync(dir)) {
    try {
      chmodSync(join(dir, name), 0o666)
    } catch {
      /* gone */
    }
  }
  rmSync(dir, { recursive: true, force: true })
})

describe('a refused save', () => {
  it('over the open file keeps it and the change, and points to Save as', async () => {
    const path = join(dir, 'a.pdf')
    writeFileSync(path, await makeLatinPdf(2))
    const before = readFileSync(path)
    const doc = await sessions.openFile(path)
    await sessions.apply(doc.id, { op: 'rotate', pages: [0], angle: 90 })
    chmodSync(path, 0o444) // read-only: the new file cannot take its place
    const error = await sessions.save(doc.id).then(
      () => null,
      (e: unknown) => e as { code?: string; key?: string; values?: Record<string, unknown> },
    )
    // Windows never replaces a read-only file; elsewhere the folder's rights decide, so nothing to explain.
    if (error === null && process.platform !== 'win32') return
    expect(error).toMatchObject({ code: 'io', key: 'error.saveInPlaceRefused', values: { name: 'a.pdf' } })
    expect(readFileSync(path).equals(before)).toBe(true)
    expect(readdirSync(dir)).toEqual(['a.pdf'])
    expect(sessions.info(doc.id).dirty).toBe(true)
  })

  it('to a new place keeps the change and asks for another place', async () => {
    const path = join(dir, 'a.pdf')
    writeFileSync(path, await makeLatinPdf(1))
    const doc = await sessions.openFile(path)
    await sessions.apply(doc.id, { op: 'rotate', pages: [0], angle: 90 })
    const folder = join(dir, 'taken.pdf')
    mkdirSync(folder) // a folder already has the name
    await expect(sessions.save(doc.id, folder)).rejects.toMatchObject({ code: 'io', key: 'error.saveRefused', values: { name: 'taken.pdf' } })
    expect(sessions.info(doc.id).dirty).toBe(true)
    expect(sessions.info(doc.id).path).toBe(path)
  })

  it('still reports what is not a file-system refusal as it was', async () => {
    const doc = await sessions.openBytes('new.pdf', await makeLatinPdf(1))
    await expect(sessions.save(doc.id)).rejects.toMatchObject({ code: 'bad-arguments' })
  })
})
