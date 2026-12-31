import type { mupdf, PdfDoc } from './mupdf'
import { clone } from './sharing'

/**
 * What still leads to a page after it was taken out (Delete, Extract, Split). MuPDF drops the page
 * from the page tree and the plain links to it, but one reference left anywhere — a form's
 * calculation order, an article bead, a comment's /P or the comment it answers, a second action in
 * a chain — keeps the whole page in the saved file, where any program can read it back. Here the
 * known ones are settled as they should be, and then everything the file reaches is walked and
 * whatever still points at a removed page is cut (docs/decisions.md §159).
 */

const numOf = (o: mupdf.PDFObject): number => (o.isIndirect() ? o.asIndirect() : -1)
const nameOf = (o: mupdf.PDFObject): string => (o.isName() ? o.asName() : '')
const MAX_DEPTH = 64

function items(list: mupdf.PDFObject): mupdf.PDFObject[] {
  return list.isArray() ? Array.from({ length: list.length }, (_, i) => list.get(i)) : []
}

function pagesOf(doc: PdfDoc): mupdf.PDFObject[] {
  return Array.from({ length: doc.countPages() }, (_, i) => doc.findPage(i))
}

/** A node of the form's field tree and everything above it, nearest first; a looping chain ends. */
function withAncestors(node: mupdf.PDFObject): mupdf.PDFObject[] {
  const out: mupdf.PDFObject[] = []
  for (let o = node, k = 0; o.isDictionary() && k < MAX_DEPTH; o = o.get('Parent'), k++) out.push(o)
  return out
}

/** Every field and widget under the form's /Fields, by object number. */
function fieldNumbers(doc: PdfDoc): Set<number> {
  const seen = new Set<number>()
  const walk = (node: mupdf.PDFObject, depth: number): void => {
    const num = numOf(node)
    if (depth > MAX_DEPTH || !node.isDictionary() || (num >= 0 && seen.has(num))) return
    if (num >= 0) seen.add(num)
    for (const kid of items(node.get('Kids'))) walk(kid, depth + 1)
  }
  const form = doc.getTrailer().get('Root').get('AcroForm')
  if (form.isDictionary()) for (const field of items(form.get('Fields'))) walk(field, 0)
  return seen
}

/** What a document held outside its pages before they were rearranged, by object number. */
export interface Before {
  pages: number[]
  /** Comments, links and widgets that are on removed pages only. */
  annots: Map<number, mupdf.PDFObject>
  fields: Set<number>
}

/**
 * Read before rearranging to `order`. Every annotation is also made to name the page that holds it
 * (/P): MuPDF goes by /P to tell which fields leave, so one that was missing or wrong lost a field
 * that stays, or kept one that goes.
 */
export function beforeRemoving(doc: PdfDoc, order: number[]): Before {
  const pages = pagesOf(doc)
  const kept = new Set(order.map((i) => numOf(pages[i]!)))
  const stays = new Set<number>()
  const annots = new Map<number, mupdf.PDFObject>()
  // The pages that stay first: an annotation listed on both kinds of page belongs to them.
  for (const staying of [true, false]) {
    for (const page of pages) {
      if (kept.has(numOf(page)) !== staying) continue
      for (const a of items(page.get('Annots'))) {
        const num = numOf(a)
        if (num < 0 || !a.isDictionary() || stays.has(num)) continue
        if (staying) stays.add(num)
        else annots.set(num, a)
        const p = a.get('P')
        if (p.isNull() ? nameOf(a.get('Subtype')) === 'Widget' : numOf(p) !== numOf(page)) a.put('P', page)
      }
    }
  }
  return { pages: pages.map(numOf), annots, fields: fieldNumbers(doc) }
}

/**
 * Lets go of the removed pages. Called once the page tree, the form and the catalogue are in place;
 * `elements` are the structure elements that went with the pages.
 */
export function letGo(doc: PdfDoc, before: Before, elements: Iterable<number>): void {
  const pages = pagesOf(doc)
  const now = new Set(pages.map(numOf))
  const gone = new Set(before.pages.filter((n) => !now.has(n)))
  if (gone.size === 0) return
  for (const n of before.annots.keys()) gone.add(n)
  for (const n of elements) gone.add(n)

  // Fields: those with a widget on a page that is left stay, with the fields above them.
  const fields = new Set<number>()
  for (const page of pages) {
    for (const a of items(page.get('Annots'))) if (nameOf(a.get('Subtype')) === 'Widget') for (const f of withAncestors(a)) fields.add(numOf(f))
  }
  for (const n of before.fields) if (!fields.has(n)) gone.add(n)
  for (const a of before.annots.values()) {
    if (nameOf(a.get('Subtype')) !== 'Widget') continue
    for (const f of withAncestors(a)) if (numOf(f) >= 0 && !fields.has(numOf(f))) gone.add(numOf(f))
  }

  for (const page of pages) {
    // The article threads went with the first removed page (their beads run from page to page).
    page.delete('B')
    const list = page.get('Annots')
    const drop = new Set<number>()
    for (const a of items(list)) {
      if (gone.has(numOf(a.get('IRT')))) {
        // A reply without its comment stays, as a comment of its own; a review state says nothing.
        if (a.get('State').isNull()) {
          a.delete('IRT')
          a.delete('RT')
        } else {
          drop.add(numOf(a))
          drop.add(numOf(a.get('Popup')))
        }
      }
      if (nameOf(a.get('Subtype')) === 'Popup' && gone.has(numOf(a.get('Parent')))) drop.add(numOf(a))
    }
    drop.delete(-1)
    if (drop.size === 0) continue
    for (let i = list.length - 1; i >= 0; i--) if (drop.has(numOf(list.get(i)))) list.delete(i)
  }

  // An object that turns out to be a destination on a removed page is cut in its turn; a chain of
  // them longer than this is not a real file's.
  for (let pass = 0; pass < MAX_DEPTH; pass++) {
    const holders = holdersOf(doc, gone)
    let changed = false
    for (const holder of holders) {
      if (isTarget(holder, gone) && holder.isIndirect()) {
        gone.add(numOf(holder))
        changed = true
      } else changed = cut(doc, holder, gone, 0) || changed
    }
    if (!changed) return
  }
}

const REFERENCE = /(\d+) \d+ R\b/g

/**
 * Every object the file reaches that names one of `gone` itself. Read from each object's written
 * form, which costs one call per object where asking for its entries costs one for each number of
 * every font's width list. Words in a string that look like a reference only add a needless look.
 */
function holdersOf(doc: PdfDoc, gone: Set<number>): mupdf.PDFObject[] {
  const out: mupdf.PDFObject[] = []
  const trailer = doc.getTrailer()
  const seen = new Set<number>()
  const waiting: number[] = []
  const read = (o: mupdf.PDFObject, text: string): void => {
    let held = false
    for (const m of text.matchAll(REFERENCE)) {
      const n = Number(m[1])
      if (gone.has(n)) held = true
      else if (n > 0 && !seen.has(n)) {
        seen.add(n)
        waiting.push(n)
      }
    }
    if (held) out.push(o)
  }
  read(trailer, trailer.toString(true, true))
  for (let n = waiting.pop(); n !== undefined; n = waiting.pop()) {
    const o = doc.newIndirect(n)
    read(o, o.resolve().toString(true, true))
  }
  return out
}

/** A place on something removed: [page /Fit …], a GoTo action or a named destination with one. */
function isTarget(v: mupdf.PDFObject, gone: Set<number>, depth = 0): boolean {
  if (v.isArray()) return v.length > 1 && gone.has(numOf(v.get(0))) && v.get(1).isName()
  if (!v.isDictionary() || depth > 4) return false
  const kind = v.get('S')
  if (kind.isNull() ? !v.get('D').isArray() : nameOf(kind) !== 'GoTo') return false
  return [v.get('D'), v.get('SD')].some((d) => gone.has(numOf(d)) || isTarget(d, gone, depth + 1))
}

/** The action that takes the place of a removed GoTo: the next one of its chain that leads somewhere. */
function nextAction(action: mupdf.PDFObject, gone: Set<number>, depth = 0): mupdf.PDFObject | null {
  if (depth > MAX_DEPTH || !action.isDictionary() || nameOf(action.get('S')) !== 'GoTo') return null
  const next = action.get('Next')
  for (const one of next.isArray() ? items(next) : [next]) {
    if (!one.isDictionary()) continue
    if (!gone.has(numOf(one)) && !isTarget(one, gone)) return one
    const further = nextAction(one, gone, depth + 1)
    if (further) return further
  }
  return null
}

/** Takes what leads to `gone` out of one object, its own arrays and dictionaries included. */
function cut(doc: PdfDoc, holder: mupdf.PDFObject, gone: Set<number>, depth: number): boolean {
  if (depth > MAX_DEPTH) return false
  let changed = false
  const leads = (v: mupdf.PDFObject): boolean => gone.has(numOf(v)) || isTarget(v, gone)
  if (holder.isArray()) {
    for (let i = holder.length - 1; i >= 0; i--) {
      const v = holder.get(i)
      if (!leads(v)) {
        if (!v.isIndirect()) changed = cut(doc, v, gone, depth + 1) || changed
        continue
      }
      changed = true
      const next = nextAction(v, gone)
      if (next) holder.put(i, clone(doc, next))
      else {
        holder.delete(i)
        // The value of a name or number tree goes with its key.
        const key = i % 2 === 1 ? holder.get(i - 1) : null
        if (key && (key.isString() || key.isNumber())) holder.delete(--i)
      }
    }
    return changed
  }
  if (!holder.isDictionary()) return false
  const entries: Array<[string, mupdf.PDFObject]> = []
  holder.forEach((v, k) => void entries.push([String(k), v]))
  for (const [key, v] of entries) {
    if (!leads(v)) {
      if (!v.isIndirect()) changed = cut(doc, v, gone, depth + 1) || changed
      continue
    }
    changed = true
    const next = nextAction(v, gone)
    if (next) holder.put(key, clone(doc, next))
    else holder.delete(key)
  }
  return changed
}
