import { describe, expect, it } from 'vitest'
import { fillForm } from '@engine/forms'
import { free, openPdf } from '@engine/mupdf'
import { rotatePages } from '@engine/pages'
import { asSaved, everything, rawPdf } from './rawpdf'

/** Adobe's usage rights do not outlive the file they were made for (docs/decisions.md §159). */

const signature = (method: string): string => `<</Type/Sig/Filter/Adobe.PPKLite/SubFilter/adbe.pkcs7.detached/ByteRange[0 10 20 30]/Contents<00>/Reference[<</Type/SigRef/TransformMethod/${method}>>]>>`

const form = (perms: string, flags = ''): Uint8Array =>
  rawPdf([
    `<</Type/Catalog/Pages 2 0 R/Perms<<${perms}>>/AcroForm<</Fields[5 0 R]/DA(/F1 12 Tf 0 g)${flags}>>>>`,
    '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    '<</Type/Page/Parent 2 0 R/MediaBox[0 0 400 400]/Annots[5 0 R]>>',
    '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>',
    '<</Type/Annot/Subtype/Widget/FT/Tx/T(a)/Rect[50 300 250 320]/P 3 0 R/F 4>>',
    signature('UR3'),
    signature('DocMDP')
  ])

const perms = (bytes: Uint8Array): string[] => {
  const doc = openPdf(bytes)
  try {
    const p = doc.getTrailer().get('Root').get('Perms')
    const keys: string[] = []
    if (p.isDictionary()) p.forEach((_v, k) => void keys.push(String(k)))
    return keys
  } finally {
    free(doc)
  }
}

describe('usage rights', () => {
  it.each(['UR3', 'UR'])('go when the file is written again: /%s', async (key) => {
    const pdf = form(`/${key} 6 0 R`)
    for (const out of [rotatePages(pdf, [0], 90), await fillForm(pdf, [{ page: 0, index: 0, value: 'x' }]), asSaved(pdf)]) expect(perms(out)).toEqual([])
    expect(everything(asSaved(pdf))).not.toContain('/UR3')
  })

  it('a certification beside them stays', () => {
    expect(perms(asSaved(form('/UR3 6 0 R/DocMDP 7 0 R')))).toEqual(['DocMDP'])
  })

  it('a signed file, which is only added to, keeps what it has', () => {
    const pdf = form('/UR3 6 0 R', '/SigFlags 3')
    const out = rotatePages(pdf, [0], 90)
    expect(Buffer.from(out.subarray(0, pdf.length)).equals(Buffer.from(pdf))).toBe(true)
    expect(perms(out)).toEqual(['UR3'])
  })
})
