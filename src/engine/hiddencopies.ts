import { mupdf, type PdfDoc } from './mupdf'

/**
 * Copies of a page that a file can carry beside the page itself, which must not outlive a redaction
 * whether or not "remove hidden information" is on (docs/decisions.md §157): an editing program's own
 * version of the page (/PieceInfo: a drawing program can keep the whole page there), notes about it
 * (/Metadata), on the page and on the forms it draws, and the small picture of the document that its
 * metadata may hold.
 */
export function dropHiddenCopies(doc: PdfDoc, pages: number[]): void {
  const seen = new Set<number>()
  const clean = (resources: mupdf.PDFObject, depth: number): void => {
    const named = resources.isDictionary() && depth < 20 ? resources.get('XObject') : null
    if (!named?.isDictionary()) return
    named.forEach((x) => {
      if (!x.isStream() || !x.isIndirect() || seen.has(x.asIndirect())) return
      seen.add(x.asIndirect())
      x.delete('PieceInfo')
      x.delete('Metadata')
      clean(x.get('Resources'), depth + 1)
    })
  }
  for (const p of pages) {
    const page = doc.findPage(p)
    page.delete('PieceInfo')
    page.delete('Metadata')
    clean(page.getInheritable('Resources'), 0)
  }
  const root = doc.getTrailer().get('Root')
  const metadata = root.get('Metadata')
  if (!metadata.isStream()) return
  const buffer = metadata.readStream()
  const source = Buffer.from(buffer.asUint8Array())
  buffer.destroy()
  // In two bytes a letter the names are spread out: such metadata goes whole when it holds a picture.
  const spread = source.includes(0)
  const text = source.toString('latin1')
  if (!/:(?:Thumbnails|image)\b/.test(spread ? text.replaceAll('\0', '') : text)) return
  const without = text.replace(/<([\w.-]+:Thumbnails)\b(?:[^>]*\/>|[\s\S]*?<\/\1\s*>)/g, '')
  if (spread || /:(?:Thumbnails|image)\b/.test(without)) root.delete('Metadata')
  else metadata.writeStream(Buffer.from(without, 'latin1'))
}
