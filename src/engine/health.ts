import { free, mupdf } from './mupdf'

/** Forms inside forms: about half of what MuPDF's stack holds. */
const NESTED = 15

/** A small PDF that takes work to read, its cross-reference table right, so that MuPDF opens it without a repair. */
function probe(): Uint8Array {
  const stream = (dictionary: string, data: string): string => `<<${dictionary}/Length ${data.length}>>stream\n${data}\nendstream`
  const form = (i: number): string => stream(`/Type/XObject/Subtype/Form/BBox[0 0 99 99]/Resources<</Font<</F 5 0 R>>/XObject<</X ${7 + i} 0 R>>>>`, i < NESTED - 1 ? '/X Do' : 'BT /F 9 Tf 9 9 Td (ok) Tj ET')
  const objects = [
    '<</Type/Catalog/Pages 2 0 R>>',
    '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    '<</Type/Page/Parent 2 0 R/MediaBox[0 0 99 99]/Contents 4 0 R/Resources<</XObject<</X 6 0 R>>>>>>',
    stream('', '/X Do'),
    '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>',
    ...Array.from({ length: NESTED }, (_, i) => form(i)),
    'null'
  ]
  let text = '%PDF-1.4\n'
  const at = objects.map((object, i) => {
    const start = text.length
    text += `${i + 1} 0 obj\n${object}\nendobj\n`
    return start
  })
  const size = objects.length + 1
  const table = text.length
  text += `xref\n0 ${size}\n0000000000 65535 f \n${at.map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}trailer<</Size ${size}/Root 1 0 R>>\nstartxref\n${table}\n%%EOF`
  return new TextEncoder().encode(text)
}
const PROBE = probe()

/**
 * Whether MuPDF still works in this process. A damaged or hostile file (forms nested some thirty
 * deep) can run it out of its own stack; WebAssembly never gives that stack back, so from then on
 * most other documents fail too, and only a new process helps (decisions §157). A page is really
 * read for this: opening a file still works then. Takes about a millisecond.
 */
export function engineBroken(): boolean {
  let doc: mupdf.Document | undefined
  let page: mupdf.Page | undefined
  let text: mupdf.StructuredText | undefined
  try {
    doc = mupdf.Document.openDocument(PROBE, 'application/pdf')
    page = doc.loadPage(0)
    text = page.toStructuredText('')
    return text.asText().trim() !== 'ok'
  } catch {
    return true
  } finally {
    try {
      free(text, page, doc)
    } catch {
      // nothing more can be freed there
    }
  }
}
