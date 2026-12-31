import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { PDFDocument, PDFHexString, PDFName } from 'pdf-lib'
import { afterAll, expect, it } from 'vitest'
import { safeFileName } from '@engine/attachments'
import { Sessions } from '../src/worker/sessions'
import { makeLatinPdf } from './fixtures'

/** Files attached to a PDF: listed, and saved without a way out of the chosen folder (docs/decisions.md §163). */

const dir = mkdtempSync(join(tmpdir(), 'powerpdf-attached-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

async function withFiles(): Promise<Uint8Array> {
  const pdf = await PDFDocument.load(await makeLatinPdf(2))
  await pdf.attach(new TextEncoder().encode('one'), 'سجل.txt', {})
  await pdf.attach(new TextEncoder().encode('two'), '..\\..\\two.txt', {})
  const c = pdf.context
  const stream = c.register(c.stream('pinned', { Type: 'EmbeddedFile', Params: { Size: 6 } }))
  const annot = c.register(c.obj({ Type: 'Annot', Subtype: 'FileAttachment', Rect: [10, 10, 30, 30], FS: { Type: 'Filespec', UF: PDFHexString.fromText('two.txt'), EF: { F: stream } } }))
  pdf.getPage(1).node.set(PDFName.of('Annots'), c.obj([annot]))
  return new Uint8Array(await pdf.save())
}

it('lists those of the document and of a page, and saves them all', async () => {
  const path = join(dir, 'a.pdf')
  writeFileSync(path, await withFiles())
  const sessions = new Sessions()
  const { id } = await sessions.openFile(path)
  const list = sessions.attachments(id)
  expect(list.map((f) => [f.name, f.page])).toEqual(expect.arrayContaining([['سجل.txt', null], ['two.txt', null], ['two.txt', 1]]))
  expect(list.find((f) => f.page === 1)!.size).toBe(6)

  const folder = join(dir, 'out')
  const files = await sessions.saveAttachments(id, folder)
  expect(files.map((f) => basename(f)).sort()).toEqual(['two (2).txt', 'two.txt', 'سجل.txt'])
  expect(files.map((f) => readFileSync(f, 'utf8')).sort()).toEqual(['one', 'pinned', 'two'])
  expect(readdirSync(dir).sort()).toEqual(['a.pdf', 'out'])
  await sessions.saveAttachment(id, list.find((f) => f.page === 1)!.index, join(dir, 'one.txt'))
  expect(readFileSync(join(dir, 'one.txt'), 'utf8')).toBe('pinned')
  sessions.closeAll()
})

it.runIf(process.platform === 'win32')('passes on Windows\' mark of a downloaded file', async () => {
  const path = join(dir, 'web.pdf')
  writeFileSync(path, await withFiles())
  writeFileSync(`${path}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\n')
  const sessions = new Sessions()
  const { id } = await sessions.openFile(path)
  const [file] = await sessions.saveAttachments(id, join(dir, 'web'))
  expect(readFileSync(`${file}:Zone.Identifier`, 'utf8')).toContain('ZoneId=3')
  sessions.closeAll()
})

it('has none in an ordinary document', async () => {
  const sessions = new Sessions()
  const { id } = sessions.openBytes('b.pdf', await makeLatinPdf(1))
  expect(sessions.attachments(id)).toEqual([])
  expect(await sessions.saveAttachments(id, join(dir, 'none'))).toEqual([])
  expect(existsSync(join(dir, 'a.pdf'))).toBe(true)
  sessions.closeAll()
})

it('makes any name safe to save under', () => {
  const rlo = String.fromCharCode(0x202e)
  for (const [given, safe] of [
    ['C:\\Windows\\x.dll', 'x.dll'],
    ['../../etc/passwd', 'passwd'],
    [`photo${rlo}gpj.exe`, 'photogpj.exe'],
    ['a:b?.txt', 'a_b_.txt'],
    ['CON.txt', '_CON.txt'],
    ['name. . ', 'name'],
    ['..', ''],
    [`${'long'.repeat(60)}.xlsx`, `${'long'.repeat(30)}.xlsx`]
  ] as const)
    expect(safeFileName(given)).toBe(safe)
})
