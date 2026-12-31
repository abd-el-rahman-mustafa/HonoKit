import { free, openPdf, SAVE_FINAL, saveBytes, type mupdf, type PdfDoc } from './mupdf'

/**
 * A dictionary or array written inside one object and then put into a second one is held by both.
 * Saving that document with its unused objects collected numbers what the shared one names twice
 * over, and the file loses fonts, pictures or forms (measured on MuPDF 1.28.1 and 1.28.6). So
 * entries copied between objects are cloned, and a document changed in memory is written plainly
 * and opened again before it is compacted: MuPDF shares some itself, such as the resources pages
 * take from the page tree when they are rearranged.
 */

/** A copy of a direct value (arrays and dictionaries are not shared); indirect objects stay shared. */
export function clone(doc: PdfDoc, value: mupdf.PDFObject, depth = 0): mupdf.PDFObject {
  if (value.isIndirect() || depth > 32) return value
  if (value.isArray()) {
    const out = doc.newArray()
    for (let i = 0; i < value.length; i++) out.push(clone(doc, value.get(i), depth + 1))
    return out
  }
  if (value.isDictionary()) {
    const out = doc.newDictionary()
    value.forEach((v, k) => out.put(String(k), clone(doc, v, depth + 1)))
    return out
  }
  return value
}

/** Quick-saved bytes written again without what nothing leads to. A signed file is only appended to, as ever. */
export function compacted(bytes: Uint8Array, password?: string, options: string = SAVE_FINAL): Uint8Array {
  const doc = openPdf(bytes, password)
  try {
    return saveBytes(doc, options)
  } finally {
    free(doc)
  }
}
