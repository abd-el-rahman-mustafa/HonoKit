import type { AttachmentInfo } from '@shared/ipc'
import { PdfError } from './errors'
import { free, mupdf, type PdfDoc } from './mupdf'

/**
 * The files attached to a PDF (docs/decisions.md §163): those of the document itself (its name tree) and those
 * pinned to a page (a paper clip). They are listed and saved, never opened or run from here.
 */

interface Found {
  name: string
  page: number | null
  stream: mupdf.PDFObject
}

const DEEPEST = 32
const MOST = 5000

/** The text a file name in a PDF stands for, without anything that is not to be seen in one. */
function shownName(spec: mupdf.PDFObject): string {
  for (const key of ['UF', 'F', 'Unix', 'DOS', 'Mac']) {
    const value = spec.get(key)
    const name = value.isString() ? safeFileName(value.asString()) : ''
    if (name) return name
  }
  return ''
}

/**
 * A file name to save an attachment under, as the PDF gives it but no way out of the chosen folder: the last
 * part of a path, without characters Windows refuses, without marks that turn text round (they make
 * "gpj.exe" look like a picture), and never a device name.
 */
export function safeFileName(given: string): string {
  const last = given.split(/[\\/]/).pop() ?? ''
  const plain = last
    .replace(/[\u0000-\u001f\u007f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, '')
    .replace(/[<>:"|?*]/g, '_')
    .trim()
    .replace(/[. ]+$/, '')
  const short = plain.length > 150 ? plain.slice(0, 120) + (/\.[^.]{1,20}$/.exec(plain)?.[0] ?? '') : plain
  return /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(short) ? `_${short}` : short
}

function streamOf(spec: mupdf.PDFObject): mupdf.PDFObject | null {
  const files = spec.isDictionary() ? spec.get('EF') : null
  if (!files?.isDictionary()) return null
  for (const key of ['UF', 'F', 'Unix', 'DOS', 'Mac']) if (files.get(key).isStream()) return files.get(key)
  return null
}

function find(doc: PdfDoc): Found[] {
  const found: Found[] = []
  const seen = new Set<number>()
  const add = (spec: mupdf.PDFObject, page: number | null, fallback = ''): void => {
    const stream = streamOf(spec)
    // The same file listed twice, or listed and pinned to a page, is one attachment.
    if (!stream || found.length >= MOST || (stream.isIndirect() && seen.has(stream.asIndirect()))) return
    if (stream.isIndirect()) seen.add(stream.asIndirect())
    found.push({ name: shownName(spec) || safeFileName(fallback) || 'attachment', page, stream })
  }
  const nodes = new Set<number>()
  const walk = (node: mupdf.PDFObject, depth: number): void => {
    if (!node.isDictionary() || depth > DEEPEST) return
    if (node.isIndirect()) {
      if (nodes.has(node.asIndirect())) return
      nodes.add(node.asIndirect())
    }
    const names = node.get('Names')
    if (names.isArray()) for (let i = 0; i + 1 < names.length; i += 2) add(names.get(i + 1), null, names.get(i).isString() ? names.get(i).asString() : '')
    const kids = node.get('Kids')
    if (kids.isArray()) for (let i = 0; i < kids.length; i++) walk(kids.get(i), depth + 1)
  }
  const names = doc.getTrailer().get('Root').get('Names')
  if (names.isDictionary()) walk(names.get('EmbeddedFiles'), 0)
  for (let p = 0; p < doc.countPages(); p++) {
    const annots = doc.findPage(p).get('Annots')
    if (!annots.isArray()) continue
    for (let i = 0; i < annots.length; i++) {
      const annot = annots.get(i)
      if (annot.isDictionary() && annot.get('Subtype').isName() && annot.get('Subtype').asName() === 'FileAttachment') add(annot.get('FS'), p)
    }
  }
  return found
}

/** The attachments, in the document's order; `index` names one to `attachmentBytes`. */
export function attachments(doc: PdfDoc): AttachmentInfo[] {
  return find(doc).map(({ name, page, stream }, index) => {
    const size = stream.get('Params').isDictionary() ? stream.get('Params').get('Size') : null
    return { index, name, page, size: size?.isNumber() && size.asNumber() >= 0 ? size.asNumber() : null }
  })
}

export function attachmentBytes(doc: PdfDoc, index: number): { name: string; bytes: Uint8Array } {
  const one = find(doc)[index]
  if (!one) throw new PdfError('bad-arguments', 'That attachment is no longer in the document.')
  const buffer = one.stream.readStream()
  try {
    return { name: one.name, bytes: buffer.asUint8Array().slice() }
  } finally {
    free(buffer)
  }
}
