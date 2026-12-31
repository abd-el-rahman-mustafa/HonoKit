import { PdfError } from './errors'
import { mupdf, type PdfDoc } from './mupdf'
import { rewriteContents, tokens } from './contentfix'

/**
 * Redaction gives a rewritten page its own pruned /Resources, but the dictionary the page drew
 * through before can still name the picture or form that was removed: one inherited from a
 * /Pages node, or one resource dictionary shared by several pages. A full rewrite keeps whatever
 * is still referenced, so the removed picture's samples would stay in the saved file.
 *
 * `drawnResources` is called on the redacted pages before the redaction, `unlinkRemoved` after it:
 * every page-tree XObject or Font dictionary that still names an object a redacted page no longer
 * draws loses that entry, unless a page drawing through that dictionary still uses the name (the
 * same picture on another page). When a page's use of a name cannot be told, it fails closed.
 *
 * A font matters as much as a picture. A font's own drawing keeps the shape of the characters it
 * drew: a Type 3 font's glyph programs are content streams, and each may draw a picture of its
 * own, so a scanned or bitmap-font page whose text was redacted left the ink of every redacted
 * character in the saved file; an embedded subset's glyph outlines say which characters the text
 * had. A font the redacted pages no longer name goes with them. So does a pattern that painted a
 * picture or words, and what a soft mask is made of (§157).
 */

/** The resource kinds a redaction can leave behind. */
const KINDS = ['XObject', 'Font', 'Pattern', 'ExtGState'] as const
type Kind = (typeof KINDS)[number]

/** Object numbers of the pictures and fonts each page draws through, as resolved before the redaction. */
export function drawnResources(doc: PdfDoc, pages: number[]): Map<Kind, Map<number, Set<number>>> {
  const out = new Map<Kind, Map<number, Set<number>>>()
  for (const kind of KINDS) {
    const perPage = new Map<number, Set<number>>()
    for (const p of pages) perPage.set(p, refsIn(doc.findPage(p).getInheritable('Resources'), kind))
    out.set(kind, perPage)
  }
  return out
}

/** The object a named resource keeps in the file; for a graphics state that is its soft mask's drawing. */
function refOf(kind: Kind | 'Properties', val: mupdf.PDFObject): number | null {
  let held = val
  if (kind === 'ExtGState') {
    const mask = val.isDictionary() ? val.get('SMask') : val
    if (!mask.isDictionary()) return null
    held = mask.get('G')
  }
  return held.isIndirect() ? held.asIndirect() : null
}

function refsIn(resources: mupdf.PDFObject, kind: Kind): Set<number> {
  const refs = new Set<number>()
  if (!resources.isDictionary()) return refs
  const named = resources.get(kind)
  if (!named.isDictionary()) return refs
  named.forEach((val) => {
    const ref = refOf(kind, val)
    if (ref !== null) refs.add(ref)
  })
  return refs
}

interface Group {
  xobj: mupdf.PDFObject
  pages: mupdf.PDFObject[]
}

/**
 * Takes the stored thumbnail (/Thumb) off every page: it pictures the page as it was before the
 * redaction, and another page may name the same picture. Viewers draw their own. Returns the
 * pictures' object numbers, for `unlinkRemoved`: resources may list one too.
 */
export function dropThumbnails(doc: PdfDoc): Set<number> {
  const out = new Set<number>()
  for (let p = 0; p < doc.countPages(); p++) {
    const page = doc.findPage(p)
    const thumb = page.get('Thumb')
    if (thumb.isIndirect()) out.add(thumb.asIndirect())
    page.delete('Thumb')
  }
  return out
}

/** Removes what the redaction took off the redacted pages, and the `thumbnails` it dropped, from the dictionaries that still name them. */
export function unlinkRemoved(doc: PdfDoc, before: Map<Kind, Map<number, Set<number>>>, thumbnails: Set<number>): number {
  let unlinked = 0
  for (const kind of KINDS) unlinked += unlinkKind(doc, kind, before.get(kind) ?? new Map(), kind === 'XObject' ? thumbnails : new Set())
  return unlinked
}

function unlinkKind(doc: PdfDoc, kind: Kind, before: Map<number, Set<number>>, also: Set<number>): number {
  const kept = new Set<number>()
  for (const p of before.keys()) for (const n of refsIn(doc.findPage(p).getInheritable('Resources'), kind)) kept.add(n)
  const removed = new Set<number>()
  for (const refs of [...before.values(), also]) for (const n of refs) if (!kept.has(n)) removed.add(n)
  if (removed.size === 0) return 0
  let unlinked = 0
  for (const group of groups(doc, kind).values()) {
    const names: string[] = []
    group.xobj.forEach((val, key) => {
      const ref = refOf(kind, val)
      if (ref !== null && removed.has(ref)) names.push(String(key))
    })
    for (const name of names) {
      if (group.pages.some((page) => drawsName(page, group.xobj, name))) continue
      group.xobj.delete(name)
      unlinked++
    }
  }
  return unlinked
}

/**
 * Every XObject dictionary in the page tree, with the pages that draw through it. A dictionary
 * held directly in a node's /Resources is told apart by that node; one that is an object of its
 * own (or inside a /Resources that is) by its object number, so a dictionary shared by several
 * nodes is one group.
 */
function groups(doc: PdfDoc, kind: Kind | 'Properties'): Map<string, Group> {
  const out = new Map<string, Group>()
  const seen = new Set<number>()
  const groupOf = (node: mupdf.PDFObject): string | null => {
    const res = node.get('Resources')
    if (!res.isDictionary()) return null
    const xobj = res.get(kind)
    if (!xobj.isDictionary()) return null
    const key = xobj.isIndirect() ? `x${xobj.asIndirect()}` : res.isIndirect() ? `r${res.asIndirect()}` : `n${node.asIndirect()}`
    if (!out.has(key)) out.set(key, { xobj, pages: [] })
    return key
  }
  const visit = (node: mupdf.PDFObject, inherited: string | null, depth: number): void => {
    if (!node.isIndirect() || depth > 64) throw new PdfError('corrupt', 'The page tree could not be followed.')
    const num = node.asIndirect()
    if (seen.has(num)) throw new PdfError('corrupt', 'The page tree could not be followed.')
    seen.add(num)
    // A /Resources key that is not a dictionary does not stop inheritance in readers either.
    const own = groupOf(node) ?? (node.get('Resources').isDictionary() ? null : inherited)
    const kids = node.get('Kids')
    if (node.get('Type').toString() === '/Pages' || kids.isArray()) {
      for (let i = 0; i < kids.length; i++) visit(kids.get(i), own, depth + 1)
      return
    }
    if (own) out.get(own)!.pages.push(node)
  }
  visit(doc.getTrailer().get('Root').get('Pages'), null, 0)
  return out
}

/**
 * Removes marked-content property lists named `names` (their /ActualText or /Alt described text a
 * redaction removed) from every page-tree /Properties dictionary that no page drawing through it
 * still names them in. Returns how many entries went.
 */
export function unlinkProperties(doc: PdfDoc, names: Set<string>): number {
  if (names.size === 0) return 0
  let unlinked = 0
  for (const group of groups(doc, 'Properties').values()) {
    for (const name of names) {
      if (group.xobj.get(name).isNull()) continue
      if (group.pages.some((page) => drawsName(page, group.xobj, name))) continue
      group.xobj.delete(name)
      unlinked++
    }
  }
  return unlinked
}

/**
 * Whether `page` still uses `name` from `xobj`: as a name in its content, or in a form of that
 * dictionary that draws through it. A form draws through it when it has no /Resources of its own,
 * when its /Resources is the very dictionary the page uses, or when its /Resources names this
 * same dictionary of names — all three are ordinary ways to write a shared one, and reading only
 * the first took a name a form still drew with, so a picture vanished from a page that had
 * nothing redacted on it (§102). A content stream that cannot be read fails the redaction rather
 * than guessing.
 */
function drawsName(page: mupdf.PDFObject, xobj: mupdf.PDFObject, name: string): boolean {
  const streams: mupdf.PDFObject[] = []
  const contents = page.get('Contents')
  if (contents.isArray()) for (let i = 0; i < contents.length; i++) streams.push(contents.get(i))
  else if (contents.isStream()) streams.push(contents)
  const numOf = (o: mupdf.PDFObject): number => (o.isIndirect() ? o.asIndirect() : -1)
  const pageRes = numOf(page.getInheritable('Resources'))
  const dict = numOf(xobj)
  /** Whether a form's /Resources leads back to this very dictionary of names. */
  const through = (res: mupdf.PDFObject): boolean => {
    if (!res.isDictionary()) return true
    if (pageRes > 0 && numOf(res) === pageRes) return true
    return dict > 0 && [...KINDS, 'Properties'].some((k) => numOf(res.get(k)) === dict)
  }
  // The forms and patterns the page draws are read whatever kind of name is asked about: one
  // without /Resources of its own finds a font or a pattern in the page's.
  const all = page.getInheritable('Resources')
  for (const kind of ['XObject', 'Pattern'] as const) {
    const named = all.isDictionary() ? all.get(kind) : null
    if (named?.isDictionary() && !(numOf(named) > 0 && numOf(named) === dict))
      named.forEach((val, key) => {
        const draws = kind === 'Pattern' || val.get('Subtype').toString() === '/Form'
        if (val.isStream() && draws && String(key) !== name && through(val.get('Resources'))) streams.push(val)
      })
  }
  xobj.forEach((val, key) => {
    if (val.isStream() && val.get('Subtype').toString() === '/Form' && through(val.get('Resources'))) streams.push(val)
    // A Type 3 glyph program may itself draw with a name from the page's resources (PDF 32000
    // §9.6.5), so the glyph programs of the other fonts here are read too. The font being tested
    // skips its own: a font whose glyphs name it would never be let go.
    if (String(key) !== name && val.get('Subtype').toString() === '/Type3') {
      const procs = val.get('CharProcs')
      if (procs.isDictionary())
        procs.forEach((proc) => {
          if (proc.isStream()) streams.push(proc)
        })
    }
  })
  for (const s of streams) {
    let text: string
    try {
      text = latin1(s.readStream().asUint8Array())
    } catch {
      throw new PdfError('corrupt', 'A page could not be read, so the redaction could not be checked.')
    }
    if (namesIn(text).has(name)) return true
  }
  return false
}

const PAINTS = new Set(['Tj', 'TJ', "'", '"', 'Do', 'EI', 'sh', 'f', 'F', 'f*', 'S', 's', 'B', 'B*', 'b', 'b*'])

const FILL_COLOUR = new Set(['g', 'rg', 'k', 'cs', 'sc', 'scn'])
const LINE_COLOUR = new Set(['G', 'RG', 'K', 'CS', 'SC', 'SCN'])

/**
 * Takes out every soft mask nothing is drawn through any more, and every pattern chosen that nothing
 * is painted with (MuPDF 1.28.6 leaves the choice where it takes the drawing); `masks` are the
 * graphics states that set a mask.
 */
function withoutIdle(source: string, masks: Set<string>, last: boolean): { text: string; count: number } {
  const cuts: Array<[number, number]> = []
  const levels: Array<Array<[number, number, Set<string>?]>> = [[]]
  const ts = tokens(source)
  let operands = 0
  ts.forEach((t, k) => {
    if (t.kind !== 'op') return
    const from = operands
    operands = k + 1
    const name = ts[k - 1]
    const side = FILL_COLOUR.has(t.value) ? FILL_COLOUR : LINE_COLOUR.has(t.value) ? LINE_COLOUR : null
    if (side) {
      // Another colour in its place, with nothing painted since.
      const level = levels.at(-1)!
      cuts.push(...level.filter((e) => e[2] === side).map(([a, b]): [number, number] => [a, b]))
      levels[levels.length - 1] = level.filter((e) => e[2] !== side)
      if (/^scn$/i.test(t.value) && k > from && name!.value.startsWith('/')) levels.at(-1)!.push([ts[from]!.start, t.end, side])
      return
    }
    if (t.value === 'q') levels.push([])
    else if (t.value === 'Q') {
      if (levels.length > 1) cuts.push(...levels.pop()!.map(([a, b]): [number, number] => [a, b]))
    } else if (t.value === 'gs' && name && masks.has(name.value.slice(1))) levels.at(-1)!.push([name.start, t.end])
    else if (PAINTS.has(t.value)) levels.forEach((l) => (l.length = 0))
  })
  if (last) cuts.push(...levels.flat().map(([a, b]): [number, number] => [a, b]))
  let text = source
  for (const [a, b] of cuts.sort((x, y) => y[0] - x[0])) text = `${text.slice(0, a)} ${text.slice(b)}`
  return { text, count: cuts.length }
}

/**
 * MuPDF takes a drawing painted with a pattern off the page, or one shown through a soft mask, but
 * leaves the pattern and the mask in the page's resources: the picture or the words in them stayed
 * in the file (measured on 1.28.1; some programs paint every picture as a pattern). Names nothing on
 * the page uses any more go, on the page and in the forms it draws — its own copies since the
 * redaction. `unlinkRemoved` then takes them out of the dictionaries shared with other pages.
 */
export function dropUnused(doc: PdfDoc, pageIndex: number): void {
  const page = doc.findPage(pageIndex)
  const contents = page.get('Contents')
  const count = contents.isArray() ? contents.length : 1
  const seen = new Set<number>()
  const masksOf = (res: mupdf.PDFObject): Set<string> => {
    const out = new Set<string>()
    const states = res.isDictionary() ? res.get('ExtGState') : null
    if (states?.isDictionary()) states.forEach((v, k) => v.isDictionary() && v.get('SMask').isDictionary() && out.add(String(k)))
    return out
  }
  const tidy = (holder: mupdf.PDFObject, resources: mupdf.PDFObject, text: () => string, depth: number): void => {
    if (!resources.isDictionary() || depth > 20) return
    // What the content names, and what forms without resources of their own name in these.
    const used = namesIn(text())
    const forms = resources.get('XObject')
    if (forms.isDictionary())
      forms.forEach((form, key) => {
        if (!used.has(String(key)) || !form.isStream() || form.get('Subtype').toString() !== '/Form') return
        const own = form.get('Resources')
        const read = (): string => latin1(form.readStream().asUint8Array())
        if (!own.isDictionary()) for (const n of namesIn(read())) used.add(n)
        else if (form.isIndirect() && !seen.has(form.asIndirect())) {
          seen.add(form.asIndirect())
          const masks = masksOf(own)
          if (masks.size || own.get('Pattern').isDictionary()) {
            const { text: tidied, count: n } = withoutIdle(read(), masks, true)
            if (n) form.writeStream(Buffer.from(tidied, 'latin1'))
          }
          tidy(form, own, read, depth + 1)
        }
      })
    // A pattern still in use, or a glyph, may name others here.
    for (const [kind, inside] of [['Pattern', (v: mupdf.PDFObject) => [v]], ['Font', (v: mupdf.PDFObject) => procsOf(v)]] as const) {
      const named = resources.get(kind)
      if (named.isDictionary()) named.forEach((v, key) => used.has(String(key)) && inside(v).forEach((s) => s.isStream() && namesIn(latin1(s.readStream().asUint8Array())).forEach((n) => used.add(n))))
    }
    let changed = false
    const next = doc.newDictionary()
    resources.forEach((val, key) => {
      if ((String(key) !== 'Pattern' && String(key) !== 'ExtGState') || !val.isDictionary()) return void next.put(String(key), val)
      if (!copyable(val)) return void next.put(String(key), val)
      const kept = doc.newDictionary()
      val.forEach((v, name) => {
        if (used.has(String(name))) kept.put(String(name), v)
        else changed = true
      })
      next.put(String(key), kept)
    })
    if (changed) holder.put('Resources', next)
  }
  const own = page.getInheritable('Resources')
  const masks = masksOf(own)
  let at = 0
  if (masks.size || (own.isDictionary() && own.get('Pattern').isDictionary())) rewriteContents(doc, pageIndex, (source) => withoutIdle(source, masks, ++at === count && count === 1))
  tidy(page, own, () => latin1(contentText(page)), 0)
}

function procsOf(font: mupdf.PDFObject): mupdf.PDFObject[] {
  const out: mupdf.PDFObject[] = []
  const procs = font.get('CharProcs')
  if (procs.isDictionary()) procs.forEach((p) => out.push(p))
  return out
}

/** A page's content streams as one. */
function contentText(page: mupdf.PDFObject): Uint8Array {
  const contents = page.get('Contents')
  const parts: Uint8Array[] = []
  if (contents.isArray()) for (let i = 0; i < contents.length; i++) parts.push(contents.get(i).readStream().asUint8Array(), new Uint8Array([10]))
  else if (contents.isStream()) parts.push(contents.readStream().asUint8Array())
  return new Uint8Array(Buffer.concat(parts))
}

function latin1(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return s
}

/** Whether every name in it survives being read and written: one that is not UTF-8 comes out of MuPDF changed, and would be lost. */
export function copyable(dict: mupdf.PDFObject): boolean {
  let fine = true
  dict.forEach((_v, key) => void (fine &&= !String(key).includes('\ufffd')))
  return fine
}

/**
 * The names in a content stream (read as Latin-1), #xx escapes decoded. One with other letters is
 * given as MuPDF gives a dictionary's keys too, its bytes read as UTF-8: compared otherwise, a
 * resource the page draws with looked unused.
 */
export function namesIn(text: string): Set<string> {
  const names = new Set<string>()
  for (const m of text.matchAll(/\/([^\s/[\]()<>{}%]*)/g)) {
    const name = (m[1] ?? '').replace(/#([0-9a-fA-F]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)))
    names.add(name)
    if (/[\x80-\xff]/.test(name)) names.add(Buffer.from(name, 'latin1').toString('utf8'))
  }
  return names
}
