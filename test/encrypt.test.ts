import { describe, expect, it, vi } from 'vitest'
import { createDecipheriv } from 'node:crypto'
import { PDFDocument, PDFHexString, PDFName, PDFString } from 'pdf-lib'
import { makeKeys, stringBytes } from '@engine/encrypt'
import { protectPdf, unlockPdf } from '@engine/security'
import { free, openPdf, rightsOf } from '@engine/mupdf'
import { extractText } from '@engine/text'

/**
 * A protected file's key must not depend on when it was made (decisions §158), and every string and
 * stream must come back exactly.
 */

const O = { allowPrint: true, allowCopy: false, allowModify: false, allowAnnotate: true }
const USER = 'افتح 1'
const OWNER = 'the owner'

async function sample(): Promise<Uint8Array> {
  const pdf = await PDFDocument.create()
  const font = await pdf.embedFont('Helvetica')
  for (let i = 0; i < 130; i++) pdf.addPage([300, 200]).drawText(`Page ${i + 1} words`, { x: 20, y: 100, size: 14, font })
  pdf.setTitle('عنوان الملف (one) \\ two')
  const c = pdf.context
  const own = c.register(c.stream('stream data', { Odd: PDFString.of('a\\(b\\\\c\\101\\n'), Raw: PDFHexString.of('00ff280a5c'), Deep: [{ S: PDFString.of('in (nested) here') }], Empty: PDFString.of('') }))
  const left = c.register(c.stream('left readable', { Filter: ['Crypt'], DecodeParms: [{ Name: 'Identity' }] }))
  pdf.catalog.set(PDFName.of('PieceInfo'), c.obj({ Own: own, Left: left, Text: PDFHexString.of('fffe00') }))
  return new Uint8Array(await pdf.save({ useObjectStreams: false }))
}

const latin1 = (b: Uint8Array): string => Buffer.from(b).toString('latin1')

/** Everything a file says: each page's text, and the odd strings of `sample`. */
function read(bytes: Uint8Array, password?: string) {
  const doc = openPdf(bytes, password)
  try {
    const piece = doc.getTrailer().get('Root').get('PieceInfo')
    const own = piece.get('Own')
    return {
      pages: Array.from({ length: doc.countPages() }, (_v, i) => extractText(doc, i)),
      title: doc.getMetaData('info:Title'),
      strings: [own.get('Odd').asByteString(), own.get('Raw').asByteString(), own.get('Deep').get(0).get('S').asByteString(), own.get('Empty').asByteString(), piece.get('Text').asByteString()].map((s) => Buffer.from(s).toString('hex')),
      data: latin1(own.readStream().asUint8Array()),
      left: latin1(piece.get('Left').readStream().asUint8Array()),
    }
  } finally {
    free(doc)
  }
}

describe('a protected file', () => {
  it('has the same content for either password, and none of it readable', async () => {
    const bytes = await sample()
    const out = protectPdf(bytes, { userPassword: USER, ownerPassword: OWNER, ...O })
    const was = read(bytes)
    expect(was.pages).toHaveLength(130)
    expect(was.strings[1]).toBe('00ff280a5c')
    expect(read(out, USER)).toEqual(was)
    expect(read(out, OWNER)).toEqual(was)
    expect(read(unlockPdf(out, OWNER))).toEqual(was)
    for (const s of ['stream data', 'left readable', 'nested', 'Helvetica', '/MediaBox', '/Crypt']) expect(latin1(out).includes(s), s).toBe(false)
  })

  it('opens only with a password, and keeps the rights that were chosen', async () => {
    const out = protectPdf(await sample(), { userPassword: USER, ownerPassword: OWNER, ...O })
    expect(() => openPdf(out)).toThrow(/protected by a password/)
    expect(() => openPdf(out, 'wrong')).toThrow()
    const user = openPdf(out, USER)
    const owner = openPdf(out, OWNER)
    expect(rightsOf(user)).toMatchObject({ encrypted: true, full: false, edit: false, copy: false, print: true, printHq: true, annotate: true })
    expect(rightsOf(owner)).toMatchObject({ encrypted: true, full: true })
    free(user, owner)
  })

  it('opens for anyone when only the permissions password is set', async () => {
    const out = protectPdf(await sample(), { userPassword: '', ownerPassword: OWNER, ...O })
    const doc = openPdf(out)
    expect(rightsOf(doc)).toMatchObject({ encrypted: true, full: false, edit: false })
    free(doc)
  })

  it('can be protected again with another password', async () => {
    const bytes = await sample()
    const first = protectPdf(bytes, { userPassword: USER, ownerPassword: OWNER, ...O })
    const again = protectPdf(first, { userPassword: 'new', ownerPassword: 'newer', ...O }, OWNER)
    expect(() => openPdf(again, USER)).toThrow()
    expect(read(again, 'new')).toEqual(read(bytes))
  })

  it('has a new key every time, also in the same second', async () => {
    const bytes = await sample()
    vi.useFakeTimers({ now: 1_800_000_000_000, toFake: ['Date'] })
    try {
      const seen = new Set<string>()
      for (let i = 0; i < 6; i++) {
        const doc = openPdf(protectPdf(bytes, { userPassword: 'a', ownerPassword: 'b', ...O }), 'a')
        const e = doc.getTrailer().get('Encrypt')
        // The salts, and what holds the key: 32 bytes of hash, then 16 of salt.
        for (const v of [e.get('U').asByteString().slice(32), e.get('O').asByteString().slice(32), e.get('UE').asByteString(), doc.getTrailer().get('ID').get(0).asByteString()]) seen.add(Buffer.from(v).toString('hex'))
        free(doc)
      }
      expect(seen.size).toBe(24)
    } finally {
      vi.useRealTimers()
    }
  })

  it('says what is allowed twice, the second time under the key', () => {
    const { file, dictionary } = makeKeys('a', 'b', -1340)
    const perms = Buffer.from(/\/Perms<([0-9a-f]+)>/.exec(dictionary)![1]!, 'hex')
    const d = createDecipheriv('aes-256-ecb', file, null).setAutoPadding(false)
    const plain = Buffer.concat([d.update(perms), d.final()])
    expect(plain.readInt32LE(0)).toBe(-1340)
    expect(plain.subarray(4, 12).toString('latin1')).toBe('\xff\xff\xff\xffTadb')
  })

  it('reads every way a string is written', () => {
    const cases: Array<[string, string]> = [
      ['(a\\(b\\)c)', 'a(b)c'],
      ['(a(b)c)', 'a(b)c'],
      ['(\\101\\7x\\0011)', 'A\x07x\x011'],
      ['(\\n\\r\\t\\b\\f\\\\\\q)', '\n\r\t\b\f\\q'],
      ['(one\\\ntwo\\\r\nthree)', 'onetwothree'],
      ['<48 65 6c6C 6>', 'Hell`'],
      ['()', ''],
    ]
    for (const [source, text] of cases) expect(stringBytes(source).toString('latin1'), source).toBe(text)
  })
})
