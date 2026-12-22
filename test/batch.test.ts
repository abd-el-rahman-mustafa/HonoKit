import { describe, expect, it } from 'vitest'
import { mkdtempSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runBatch } from '../src/worker/batch'
import { free, openPdf } from '@engine/mupdf'
import { extractText } from '@engine/text'
import { makeLatinPdf, makeRestrictedPdf } from './fixtures'

describe('batch workflows', () => {
  it('runs the steps over every file, writes new files, and keeps going past a bad one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hono-batch-'))
    const a = join(dir, 'a.pdf')
    const b = join(dir, 'b.pdf')
    const bad = join(dir, 'bad.pdf')
    writeFileSync(a, await makeLatinPdf(2))
    writeFileSync(b, await makeLatinPdf(3))
    writeFileSync(bad, 'not a pdf')
    const seen: number[] = []
    const results = await runBatch([a, b, bad], [{ kind: 'pageNumbers', template: 'Page {n} of {N}' }, { kind: 'watermark', text: 'DRAFT' }, { kind: 'compress', level: 'low' }], { folder: null, suffix: '-done' }, (f) => seen.push(f))
    expect(results.map((r) => !!r.output)).toEqual([true, true, false])
    expect(results[2]!.error).toBeTruthy()
    expect(results[0]!.output).toBe(join(dir, 'a-done.pdf'))
    const doc = openPdf(new Uint8Array(readFileSync(results[1]!.output!)))
    try {
      expect(extractText(doc, 2)).toContain('Page 3 of 3')
      expect(extractText(doc, 0)).toContain('DRAFT')
    } finally {
      free(doc)
    }
    // Originals untouched; a second run does not overwrite the first result.
    const again = await runBatch([a], [{ kind: 'compress', level: 'low' }], { folder: null, suffix: '-done' }, () => undefined)
    expect(again[0]!.output).toBe(join(dir, 'a-done (2).pdf'))
    expect(seen[seen.length - 1]).toBe(1)
    const word = await runBatch([b], [{ kind: 'convert', format: 'docx' }], { folder: join(dir, 'out'), suffix: '' }, () => undefined)
    expect(existsSync(join(dir, 'out', 'b.docx'))).toBe(true)
    expect(word[0]!.output).toBe(join(dir, 'out', 'b.docx'))
  }, 60_000)

  it('does not convert a file whose author does not allow copying its content', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hono-batch-'))
    const f = join(dir, 'nocopy.pdf')
    writeFileSync(f, await makeRestrictedPdf(1, { copy: false }))
    const [r] = await runBatch([f], [{ kind: 'convert', format: 'txt' }], { folder: join(dir, 'out'), suffix: '' }, () => undefined)
    expect(r!.output).toBeUndefined()
    expect(r!.error!.key).toBe('error.noCopy')
    expect(existsSync(join(dir, 'out', 'nocopy.txt'))).toBe(false)
  })

  it('names the step a file failed at, and none when the file could not be opened', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hono-batch-'))
    const nocopy = join(dir, 'nocopy.pdf')
    const bad = join(dir, 'bad.pdf')
    const good = join(dir, 'good.pdf')
    writeFileSync(nocopy, await makeRestrictedPdf(1, { copy: false }))
    writeFileSync(bad, 'not a pdf')
    writeFileSync(good, await makeLatinPdf(1))
    const results = await runBatch([nocopy, bad, good], [{ kind: 'compress', level: 'low' }, { kind: 'convert', format: 'txt' }], { folder: join(dir, 'out'), suffix: '' }, () => undefined)
    expect(results[0]!.step).toBe('convert')
    expect(results[1]!.error).toBeTruthy()
    expect(results[1]!.step).toBeUndefined()
    expect(results[2]!.output).toBeTruthy()
    expect(results[2]!.step).toBeUndefined()
  })
})
