import { describe, expect, it } from 'vitest'
import * as mupdf from 'mupdf'
import { free, openPdf } from '@engine/mupdf'
import { applyOperation } from '@ops/index'

// A page's stored thumbnail (/Thumb) is a picture of the page before the redaction.

const SAMPLES = 'THUMBSECRET-'.repeat(16)
const THUMB = `<< /Width 8 /Height 8 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${SAMPLES.length} >>\nstream\n${SAMPLES}\nendstream`
const IMAGE = THUMB.replace('<<', '<< /Type /XObject /Subtype /Image')
const stream = (s: string): string => `<< /Length ${s.length} >>\nstream\n${s}\nendstream`
const TEXT = stream('BT /F1 20 Tf 100 300 Td (Secret name) Tj ET')
const FONT = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'

function build(objects: string[]): Uint8Array {
  let out = '%PDF-1.7\n'
  const offsets = objects.map((body, i) => {
    const at = out.length
    out += `${i + 1} 0 obj\n${body}\nendobj\n`
    return at
  })
  const xref = out.length
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return new TextEncoder().encode(out)
}

/** Two pages; each entry is what the page has besides its size. The first is redacted. */
const twoPages = (first: string, second: string, picture = THUMB, content = 'BT ET'): Uint8Array =>
  build(['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /MediaBox [0 0 400 400] >>', `<< /Type /Page /Parent 2 0 R /Contents 5 0 R ${first} >>`, `<< /Type /Page /Parent 2 0 R /Contents 6 0 R ${second} >>`, TEXT, stream(content), FONT, picture])

/** Whether any stream in the file still holds the thumbnail's samples. */
function survives(bytes: Uint8Array): boolean {
  const doc = openPdf(bytes) as mupdf.PDFDocument
  try {
    for (let n = 1; n < doc.countObjects(); n++) {
      const obj = doc.newIndirect(n)
      if (obj.isStream() && obj.readStream().asString().includes('THUMBSECRET-')) return true
    }
    return false
  } finally {
    free(doc)
  }
}

async function redacted(src: Uint8Array, sanitize = false): Promise<Uint8Array> {
  expect(survives(src)).toBe(true)
  const marked = await applyOperation(src, { op: 'redactMark', marks: [{ page: 0, box: [90, 70, 250, 110] }] })
  return (await applyOperation(marked.bytes, { op: 'redactApply', sanitize })).bytes
}

const OWN = '/Resources << /Font << /F1 7 0 R >> >>'

describe('redaction removes stored page thumbnails', () => {
  it('without removing hidden information too', async () => {
    expect(survives(await redacted(twoPages(`${OWN} /Thumb 8 0 R`, '')))).toBe(false)
  })

  it('also when another page names the same picture', async () => {
    expect(survives(await redacted(twoPages(`${OWN} /Thumb 8 0 R`, '/Thumb 8 0 R')))).toBe(false)
  })

  it('also when shared resources list the picture and no page draws it', async () => {
    const shared = '/Resources << /Font << /F1 7 0 R >> /XObject << /Im0 8 0 R >> >>'
    for (const sanitize of [false, true]) expect(survives(await redacted(twoPages(`${OWN} /Thumb 8 0 R`, shared, IMAGE), sanitize))).toBe(false)
  })

  it('but a picture another page draws stays on that page', async () => {
    const shared = '/Resources << /XObject << /Im0 8 0 R >> >>'
    expect(survives(await redacted(twoPages(`${OWN} /Thumb 8 0 R`, shared, IMAGE, 'q 90 0 0 90 9 9 cm /Im0 Do Q')))).toBe(true)
  })
})
