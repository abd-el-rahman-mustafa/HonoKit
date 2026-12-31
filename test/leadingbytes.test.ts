import { beforeAll, describe, expect, it } from 'vitest'
import { checkSaved, free, mupdf, openPdf } from '@engine/mupdf'
import { rotatePages } from '@engine/pages'
import { createDigitalId, signWithCertificate, verifySignatures } from '@engine/sign'
import { asSaved, rawPdf, type RawObject } from './rawpdf'

/** Files with something before their header, as saved from a mail or a web reply, keep their signatures (docs/decisions.md §159). */

const LEAD = 'Content-Type: application/pdf\r\n\r\n'
const OBJECTS: RawObject[] = ['<</Type/Catalog/Pages 2 0 R>>', '<</Type/Pages/Kids[3 0 R]/Count 1>>', '<</Type/Page/Parent 2 0 R/MediaBox[0 0 600 800]/Contents 4 0 R>>', ['', '0 0 100 100 re f']]
const joined = (lead: string, bytes: Uint8Array): Uint8Array => new Uint8Array(Buffer.concat([Buffer.from(lead, 'latin1'), bytes]))
const startsWith = (bytes: Uint8Array, start: Uint8Array): boolean => Buffer.from(bytes.subarray(0, start.length)).equals(Buffer.from(start))
/** Opens as MuPDF reads it itself, without a repair, and shows the page turned by `angle`. */
function clean(bytes: Uint8Array, angle: number): boolean {
  const doc = mupdf.Document.openDocument(bytes, 'application/pdf').asPDF()!
  try {
    return !doc.wasRepaired() && doc.findPage(0).getInheritable('Rotate').asNumber() === angle
  } finally {
    free(doc)
  }
}

let p12: Uint8Array
beforeAll(() => {
  p12 = createDigitalId('Test', '', '', 'secret12')
})
const sign = (bytes: Uint8Array, top = 100): Promise<Uint8Array> => signWithCertificate(bytes, { p12, password: 'secret12', page: 0, box: [100, top, 300, top + 60], labels: { signedBy: 'Digitally signed', date: 'now' } })

describe('signing a file with bytes before its header', () => {
  it('leaves them out, so the signature holds through later edits', async () => {
    const signed = await sign(rawPdf(OBJECTS, LEAD))
    expect(Buffer.from(signed.subarray(0, 5)).toString()).toBe('%PDF-')
    expect(await verifySignatures(signed)).toMatchObject([{ valid: true, modifiedAfter: false }])
    const twice = rotatePages(rotatePages(signed, [0], 90), [0], 90)
    expect(startsWith(twice, signed)).toBe(true)
    expect(clean(twice, 180)).toBe(true)
    expect(await verifySignatures(twice)).toMatchObject([{ valid: true, modifiedAfter: true }])
  }, 60_000)
})

describe('a file signed with bytes before its header', () => {
  /** Signed by a program that signs the bytes in front too: the same signature, over all of the file. */
  async function signedWithLead(): Promise<Uint8Array> {
    const doc = openPdf(rawPdf(OBJECTS, LEAD))
    try {
      // A form that says it is signed already: signing then keeps every byte the file came with.
      const form = doc.newDictionary()
      form.put('Fields', doc.newArray())
      form.put('SigFlags', 3)
      doc.getTrailer().get('Root').put('AcroForm', form)
      return await sign(joined(LEAD, new Uint8Array(doc.saveToBuffer('compress').asUint8Array())))
    } finally {
      free(doc)
    }
  }

  it('keeps them and its signature through edits, Save and a second signature', async () => {
    const signed = await signedWithLead()
    expect(startsWith(signed, new Uint8Array(Buffer.from(LEAD)))).toBe(true)
    expect(await verifySignatures(signed)).toMatchObject([{ valid: true, modifiedAfter: false }])
    const edited = rotatePages(rotatePages(signed, [0], 90), [0], 90)
    expect(startsWith(edited, signed)).toBe(true)
    expect(clean(edited, 180)).toBe(true)
    const saved = asSaved(edited)
    checkSaved(saved, undefined, 1)
    expect(await verifySignatures(saved)).toMatchObject([{ valid: true, modifiedAfter: true }])
    const twice = await sign(saved, 300)
    expect(clean(twice, 180)).toBe(true)
    expect(await verifySignatures(twice)).toMatchObject([{ valid: true, modifiedAfter: true }, { valid: true, modifiedAfter: false }])
  }, 60_000)

  it('is refused when its places do not fit, rather than losing the signature without a word', async () => {
    const signed = await signedWithLead()
    // The table of the file's objects is not where the file says.
    const text = Buffer.from(signed).toString('latin1')
    const broken = new Uint8Array(Buffer.from(text.replace(/startxref\s+\d+(\s+%%EOF\s*)$/, 'startxref\n7$1'), 'latin1'))
    expect(() => rotatePages(broken, [0], 90)).toThrow(expect.objectContaining({ key: 'error.signedRepaired' }))
    await expect(sign(broken, 300)).rejects.toMatchObject({ key: 'error.signedRepaired' })
  }, 60_000)
})

it('an unsigned file loses them when it is saved, and nothing else', () => {
  const out = rotatePages(rawPdf(OBJECTS, LEAD), [0], 90)
  expect(Buffer.from(out.subarray(0, 5)).toString()).toBe('%PDF-')
  expect(clean(out, 90)).toBe(true)
})
