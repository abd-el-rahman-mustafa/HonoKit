import { beforeAll, describe, expect, it } from 'vitest'
import { PDFDocument } from 'pdf-lib'
import { free, isSigned, openPdf } from '@engine/mupdf'
import { partOf, splitByRanges } from '@engine/pages'
import { createDigitalId, mayBeSigned, signWithCertificate } from '@engine/sign'
import { extractText } from '@engine/text'

/** Pages taken from a signed file do not bring the rest of it along (docs/decisions.md §159). */

let signed: Uint8Array
beforeAll(async () => {
  const pdf = await PDFDocument.create()
  const font = await pdf.embedFont('Helvetica')
  for (const word of ['FIRST', 'SECRET', 'THIRD']) pdf.addPage([600, 800]).drawText(word, { x: 50, y: 700, size: 30, font })
  const p12 = createDigitalId('Test', '', '', 'secret12')
  signed = await signWithCertificate(new Uint8Array(await pdf.save()), { p12, password: 'secret12', page: 0, box: [100, 300, 300, 360], labels: { signedBy: 'Digitally signed', date: 'now' } })
}, 60_000)

/** Every object's stream and text in the file, and whether anything of an older version is left in it. */
function everything(bytes: Uint8Array): string {
  const doc = openPdf(bytes)
  let all = Buffer.from(bytes).toString('latin1')
  for (let i = 1; i < doc.countObjects(); i++) if (doc.newIndirect(i).isStream()) all += Buffer.from(doc.newIndirect(i).readStream().asUint8Array()).toString('latin1')
  free(doc)
  return all
}
const hex = (s: string): string => Buffer.from(s, 'latin1').toString('hex').toUpperCase()

describe('a part of a signed file', () => {
  it('holds its own pages and nothing of the others', () => {
    expect(everything(signed).toUpperCase()).toContain(hex('SECRET'))
    for (const part of [partOf(signed, [0]), splitByRanges(signed, [[0, 0], [1, 1]])[0]!]) {
      const all = everything(part)
      expect(all.toUpperCase()).not.toContain(hex('SECRET'))
      expect(all).not.toContain('SECRET')
      expect(all.split('%%EOF').length).toBe(2)
      expect(mayBeSigned(part)).toBe(false)
      const doc = openPdf(part)
      expect([isSigned(doc), doc.countPages()]).toEqual([false, 1])
      // The look of the signature stays on its page.
      expect(extractText(doc, 0)).toContain('FIRST')
      expect(doc.findPage(0).get('Annots').get(0).get('AP').get('N').isStream()).toBe(true)
      free(doc)
    }
  })
})
