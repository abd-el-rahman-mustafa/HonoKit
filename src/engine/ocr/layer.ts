import type { mupdf } from '../mupdf'

/**
 * The invisible text this app writes over a scan (docs/decisions.md §52): knowing it again.
 *
 * Our text layer is tagged so a second run replaces it instead of stacking a copy (Find and copy
 * would see every word twice): the form XObject holding the invisible text and the small content
 * stream that draws it both carry /HonoOcr true. Text the page had of its own is never touched.
 */
export const OCR_TAG = 'HonoOcr'

/**
 * The layer written before the tag existed: an overlay (/HonoOverlay) whose form begins with
 * "q 3 Tr" — invisible text, which none of the other overlay tools (watermark, header and footer,
 * Bates, stamps) draw.
 */
function isLegacyOcrForm(form: mupdf.PDFObject): boolean {
  try {
    if (!form.isStream()) return false
    const head = new TextDecoder('latin1').decode(form.readStream().asUint8Array().slice(0, 64))
    return /^\s*q\s+3\s+Tr\b/.test(head)
  } catch {
    return false
  }
}

/** The name drawn by an overlay stream ("q … cm /HonoStamp Do Q"). */
export function drawnName(stream: mupdf.PDFObject): string | null {
  try {
    const content = new TextDecoder('latin1').decode(stream.readStream().asUint8Array())
    return /\/([^\s/<>[\]()]+)\s+Do\b/.exec(content)?.[1] ?? null
  } catch {
    return null
  }
}

/** Whether a content stream of `page` draws our layer, and the name of the form it draws. */
export function ocrLayer(page: mupdf.PDFObject, stream: mupdf.PDFObject): { ours: boolean; name: string | null } {
  if (!stream.get('HonoOverlay').isBoolean()) return { ours: false, name: null }
  const name = drawnName(stream)
  const xobjects = page.get('Resources').get('XObject')
  const form = name && xobjects.isDictionary() ? xobjects.get(name) : null
  return { ours: stream.get(OCR_TAG).isBoolean() || (form !== null && (form.get(OCR_TAG).isBoolean() || isLegacyOcrForm(form))), name }
}
