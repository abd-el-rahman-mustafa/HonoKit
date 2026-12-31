import * as mupdf from 'mupdf'
import { PdfError } from './errors'
import { repairLigatures } from './ligatures'
import { authenticate } from './password'
import { clearPasswordValues, hasPasswordValues } from './passwordfields'

/**
 * The only file that imports MuPDF's document types into the rest of the engine.
 *
 * MuPDF is AGPL. Keeping its use behind this small surface is what keeps the
 * licence decision reversible (docs/decisions.md §4): no MuPDF type should appear
 * in a signature outside `src/engine/` and `src/ops/`.
 */
export { mupdf }
export type PdfDoc = mupdf.PDFDocument

/**
 * MuPDF.js 1.28.1 takes two references on every PDF object it hands out (the wrapping helper
 * keeps it, then the PDFObject constructor keeps it again) but releases one, so every object we
 * ever touched stayed in WASM memory after its document was closed — whole font dictionaries on
 * each opening of a newspaper, until "malloc failed" (decisions §58). The helpers are corrected
 * here, only while the constructor still takes its own reference.
 */
function fixObjectReferences(): void {
  type Proto = { _fromPDFObjectKeep(ptr: number): unknown; _fromPDFObjectNew(ptr: number): unknown }
  const proto = mupdf.PDFDocument.prototype as unknown as Proto
  const Obj = mupdf.PDFObject as unknown as { new (doc: unknown, ptr: number): unknown; Null: unknown; _drop(ptr: number): void }
  const constructorKeeps = /constructor\s*\(\s*doc\s*,\s*pointer\s*\)\s*\{\s*super\(\s*libmupdf\._wasm_pdf_keep_obj\(pointer\)\s*\)/.test(String(mupdf.PDFObject))
  if (!constructorKeeps || typeof proto._fromPDFObjectKeep !== 'function' || typeof Obj._drop !== 'function') return
  if (/keep_obj/.test(String(proto._fromPDFObjectKeep))) {
    // A borrowed pointer: the constructor's reference is the one we own.
    proto._fromPDFObjectKeep = function (this: unknown, ptr: number) {
      return ptr === 0 ? Obj.Null : new Obj(this, ptr)
    }
  }
  if (typeof proto._fromPDFObjectNew === 'function' && !/drop/.test(String(proto._fromPDFObjectNew))) {
    // A new object already owned by us: the constructor's extra reference is given back.
    proto._fromPDFObjectNew = function (this: unknown, ptr: number) {
      if (ptr === 0) return Obj.Null
      const obj = new Obj(this, ptr)
      Obj._drop(ptr)
      return obj
    }
  }
}
fixObjectReferences()

/**
 * How many bytes stand before the header (a mail or web header, a blank line). Readers look for it
 * in the first 1024 and count every place in the file from there.
 */
function headerAt(bytes: Uint8Array): number {
  const head = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.length, 1024 + 5))
  return Math.max(0, head.indexOf('%PDF-', 0, 'latin1'))
}

/** What stood before a document's header: MuPDF is given the file without it. */
const leadOf = new WeakMap<PdfDoc, Uint8Array>()

/**
 * Opens PDF bytes. Throws a `PdfError` a person can act on.
 *
 * `password` is either password. A file that opens without one may still carry a
 * permissions password that lifts its restrictions; when one is given it is checked
 * even though opening does not need it, so a wrong one is reported, not ignored.
 */
export function openPdf(bytes: Uint8Array, password?: string): PdfDoc {
  let doc: mupdf.Document
  // What MuPDF appends counts places from the first byte it was given, so it is given the header first.
  const start = headerAt(bytes)
  try {
    doc = mupdf.Document.openDocument(start > 0 ? bytes.subarray(start) : bytes, 'application/pdf')
  } catch (error) {
    throw new PdfError('corrupt', `This file could not be opened as a PDF: ${(error as Error).message}`)
  }
  const pdf = doc.asPDF()
  if (!pdf) throw new PdfError('not-pdf', 'This is not a PDF document.')
  if (start > 0) leadOf.set(pdf, bytes.slice(0, start))
  const given = password !== undefined && password !== ''
  // Asked once, before authenticating: MuPDF answers needsPassword() by trying the empty
  // password, which silently drops rights already granted by a permissions password.
  const needs = pdf.needsPassword()
  openPasswordNeeded.set(pdf, needs)
  if (needs) {
    if (!given) throw new PdfError('password-required', 'This PDF is protected by a password.')
    if (!authenticate(pdf, password)) throw new PdfError('wrong-password', 'That password is not correct.')
  } else if (given && isEncrypted(pdf) && !authenticate(pdf, password)) {
    throw new PdfError('wrong-password', 'That password is not correct.')
  }
  // MuPDF "repairs" almost anything, including a text file, into an empty document.
  if (pdf.countPages() === 0) throw new PdfError('corrupt', 'This file has no readable pages.')
  // Ligatures whose text map gives only part of them ("giftshop" read as "gitshop"), §57.
  // A signed file is left untouched: any change would show as a change after signing.
  if (!isSigned(pdf)) {
    try {
      repairLigatures(pdf)
    } catch {
      // a damaged font only keeps its old reading
    }
  }
  return pdf
}

const openPasswordNeeded = new WeakMap<PdfDoc, boolean>()

/**
 * Whether the file needs a password to open at all. Use this, never
 * `doc.needsPassword()` after `openPdf`: that call re-authenticates with an empty
 * password and silently drops the rights a permissions password granted.
 */
export function needsOpenPassword(doc: PdfDoc): boolean {
  return openPasswordNeeded.get(doc) ?? false
}

export function isEncrypted(doc: PdfDoc): boolean {
  return doc.getTrailer().get('Encrypt').isDictionary()
}

/**
 * What the file's author allows, for whoever opened it. MuPDF answers "yes" to
 * everything once the permissions (owner) password has been given.
 */
export interface Rights {
  encrypted: boolean
  /** Opened with the permissions password, or nothing is restricted. */
  full: boolean
  edit: boolean
  assemble: boolean
  annotate: boolean
  forms: boolean
  copy: boolean
  print: boolean
  /** Printing at full quality; without it, pages print only as low-resolution pictures. */
  printHq: boolean
}

/** The resolution a file limited to low-resolution printing prints at, as Acrobat does. */
export const LOW_RES_PRINT_DPI = 150

export function rightsOf(doc: PdfDoc): Rights {
  const has = (p: mupdf.DocumentPermission): boolean => doc.hasPermission(p)
  const r = { edit: has('edit'), assemble: has('assemble'), annotate: has('annotate'), forms: has('form'), copy: has('copy'), print: has('print') }
  return { encrypted: isEncrypted(doc), full: Object.values(r).every(Boolean), ...r, printHq: r.print && has('print-hq') }
}

/** Cheap snapshot, used between edits so undo is fast. */
export const SAVE_SNAPSHOT = 'compress'
/** What "Save" writes: smaller, and safe to open anywhere. */
export const SAVE_FINAL = 'garbage=deduplicate,compress,objstms'

/** The file carries a digital signature (AcroForm SigFlags: SignaturesExist). */
export function isSigned(doc: PdfDoc): boolean {
  try {
    const acro = doc.getTrailer().get('Root').get('AcroForm')
    if (!acro.isDictionary()) return false
    const flags = acro.get('SigFlags')
    return flags.isNumber() && (flags.asNumber() & 1) === 1
  } catch {
    return false
  }
}

/**
 * Usage rights (/Perms /UR3, earlier /UR) are Adobe's own signature over the file, letting Adobe
 * Reader fill in and save the form. It holds for the bytes it was made for only: over a file written
 * again, Reader says the document has been changed and refuses the features, where without it the
 * form simply opens. A certification (/DocMDP) is the author's and stays (docs/decisions.md §159).
 */
export function dropUsageRights(doc: PdfDoc): void {
  const root = doc.getTrailer().get('Root')
  const perms = root.isDictionary() ? root.get('Perms') : null
  if (!perms?.isDictionary()) return
  perms.delete('UR3')
  perms.delete('UR')
  let left = 0
  perms.forEach(() => void left++)
  if (left === 0) root.delete('Perms')
}

export function saveBytes(doc: PdfDoc, options: string = SAVE_SNAPSHOT): Uint8Array {
  // No file ever carries what someone typed into a password field (§99): every save goes through
  // here, so this is where the values go. The document in memory is the one being written.
  if (hasPasswordValues(doc)) clearPasswordValues(doc)
  // A signed file is only ever appended to (decisions §53): rewriting it — compressing, renumbering,
  // object streams — changes the signed bytes and every signature in it becomes invalid.
  const incremental = isSigned(doc) && doc.canBeSavedIncrementally()
  if (incremental) return appended(doc)
  if (isSigned(doc) && leadOf.has(doc)) throw cannotAppend()
  dropUsageRights(doc)
  const buffer = doc.saveToBuffer(options)
  // asUint8Array is a view into WASM memory; copy it, then free the buffer now. Left to the
  // garbage collector, a whole file's worth of WASM memory stays taken per save, and a long
  // session of edits on a newspaper runs MuPDF out of memory ("malloc failed").
  try {
    return new Uint8Array(buffer.asUint8Array())
  } finally {
    free(buffer)
  }
}

/**
 * A document with its changes added at the end, every byte it came with untouched: those a signature
 * covers include the ones before the header, which a file not signed yet is better without.
 */
export function appended(doc: PdfDoc, signed = true): Uint8Array {
  const buffer = doc.saveToBuffer('incremental')
  try {
    const lead = signed ? leadOf.get(doc) : undefined
    const body = buffer.asUint8Array()
    if (!lead) return new Uint8Array(body)
    const out = new Uint8Array(lead.length + body.length)
    out.set(lead)
    out.set(body, lead.length)
    return out
  } finally {
    free(buffer)
  }
}

/** A signed file whose places do not fit the bytes before its header had to be repaired to open: adding to it is not possible. */
export function cannotAppend(): PdfError {
  return Object.assign(new PdfError('signed', 'This signed file cannot be changed or saved again: because of how it is written, its signatures would become invalid.'), { key: 'error.signedRepaired' })
}

/**
 * Checks that bytes about to replace a file open again with all `pages` (§93). A rewrite keeps
 * only the objects the catalog reaches; a page the reader found some other way would be lost, and
 * the person's file must never be replaced by one that opens with fewer pages, or not at all.
 */
export function checkSaved(bytes: Uint8Array, password: string | undefined, pages: number): void {
  let found = -1
  let doc: mupdf.Document | undefined
  try {
    doc = mupdf.Document.openDocument(bytes, 'application/pdf')
    if (password) doc.authenticatePassword(password)
    found = doc.countPages()
  } catch {
    found = -1
  } finally {
    free(doc)
  }
  if (found !== pages) {
    throw Object.assign(new PdfError('corrupt', `The saved copy would open with ${Math.max(found, 0)} of ${pages} pages, so the file was not replaced.`), {
      key: 'error.saveCheck',
      values: { found: Math.max(found, 0), pages },
    })
  }
}

/** A blank PDF with no pages, ready for grafting into. */
export function newPdf(): PdfDoc {
  return new mupdf.PDFDocument()
}

/**
 * A device's `fillShade` gets the page's shade from MuPDF.js (1.28) without a reference taken for
 * it, yet the wrapper drops one when the garbage collector takes it: the shade was freed under the
 * page, and MuPDF's heap broke a few files later ("memory access out of bounds" in fz_drop_text,
 * FT_Done_Face …; decisions §135). Every `fillShade` callback passes its shade through this first,
 * and never frees it. (Fonts, images, texts, paths and colour spaces are given with a reference.)
 */
export function borrowed<T extends object>(thing: T): T {
  try {
    ;(thing.constructor as { _finalizer?: FinalizationRegistry<number> })._finalizer?.unregister(thing)
  } catch {
    /* nothing registered */
  }
  return thing
}

/** Releases WASM memory. Safe to call on anything MuPDF handed out. */
/**
 * A colour in any colour space as the page shows it in RGB (MuPDF's own conversion, ICC included):
 * one pixel painted in it. A separation's tint of 1 is full ink, black for a "Black" plate, where a
 * grey 1 is white (a newspaper's body text in Separation Black came out white; decisions §137).
 */
const rgbCache = new Map<string, [number, number, number]>()
export function rgbOf(cs: mupdf.ColorSpace, colour: number[]): [number, number, number] {
  if (cs.isRGB() && colour.length >= 3) return [colour[0]!, colour[1]!, colour[2]!]
  if (cs.isGray() && colour.length >= 1) return [colour[0]!, colour[0]!, colour[0]!]
  const key = `${cs.getName()}|${colour.join(',')}`
  const known = rgbCache.get(key)
  if (known) return known
  let out: [number, number, number] = [0, 0, 0]
  const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 1, 1], false)
  const device = new mupdf.DrawDevice(mupdf.Matrix.identity, pixmap)
  const path = new mupdf.Path()
  try {
    pixmap.clear(255)
    path.rect(0, 0, 1, 1)
    device.fillPath(path, false, mupdf.Matrix.identity, cs, colour as mupdf.Color, 1)
    device.close()
    const px = pixmap.getPixels()
    out = [px[0]! / 255, px[1]! / 255, px[2]! / 255]
  } catch {
    /* an unusual colour space: black */
  } finally {
    free(path, device, pixmap)
  }
  rgbCache.set(key, out)
  return out
}

export function free(...things: Array<{ destroy?: () => void } | null | undefined>): void {
  for (const thing of things) {
    try {
      thing?.destroy?.()
    } catch {
      /* already freed */
    }
  }
}
