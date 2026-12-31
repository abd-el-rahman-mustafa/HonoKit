import type { mupdf, PdfDoc } from './mupdf'
import { copyable, namesIn } from './redactresources'

/**
 * Forms (reused drawings), soft masks and Type 3 fonts that have no /Resources of their own find
 * their fonts, colours and patterns in the page's: an old way to write them that newspaper systems
 * still use. MuPDF's redaction gives its copy of such a form an empty dictionary, and takes names off
 * the page that only a mask or a glyph uses, so whatever they drew was gone from the page, however far
 * from the mark (docs/decisions.md §157; measured on 1.28.1). Every call of that redaction is
 * therefore preceded by this: the page gets copies of them with resources of their own. Each names only
 * what it uses, so that nothing the redaction takes off the page stays in the file through it. The
 * originals, which other pages may draw through other resources, are not touched.
 */
export function ownFormResources(doc: PdfDoc, pageIndex: number): number {
  const page = doc.findPage(pageIndex)
  const resources = page.getInheritable('Resources')
  if (!resources.isDictionary()) return 0
  const copies = new Map<number, mupdf.PDFObject>()
  const kinds = new Map<string, mupdf.PDFObject>()
  resources.forEach((v, key) => {
    if (v.isDictionary()) kinds.set(String(key), v)
  })

  const borrows = (o: mupdf.PDFObject): boolean => !o.get('Resources').isDictionary()
  const isForm = (o: mupdf.PDFObject): boolean => o.isStream() && o.get('Subtype').toString() === '/Form'
  const read = (stream: mupdf.PDFObject): string => {
    const buffer = stream.readStream()
    try {
      return Buffer.from(buffer.asUint8Array()).toString('latin1')
    } finally {
      buffer.destroy()
    }
  }
  /** The page's resources that `texts` name, each borrower among them as its copy. */
  const named = (texts: string[]): mupdf.PDFObject => {
    const names = new Set(texts.flatMap((t) => [...namesIn(t)]))
    const out = doc.newDictionary()
    for (const [kind, dict] of kinds) {
      if (!copyable(dict)) {
        out.put(kind, dict)
        continue
      }
      const some = doc.newDictionary()
      let any = false
      dict.forEach((v, key) => {
        if (!names.has(String(key))) return
        some.put(String(key), lent(kind, v) ?? v)
        any = true
      })
      if (any) out.put(kind, some)
    }
    return out
  }
  const copyOf = (dict: mupdf.PDFObject): mupdf.PDFObject => {
    const out = doc.newDictionary()
    dict.forEach((v, key) => {
      if (String(key) !== 'Length') out.put(String(key), v)
    })
    return out
  }
  /** A stored copy of a form with its own resources; made once, also when forms draw each other. */
  const form = (o: mupdf.PDFObject): mupdf.PDFObject => {
    const made = copies.get(o.asIndirect())
    if (made) return made
    const data = o.readRawStream()
    const copy = doc.addRawStream(data, copyOf(o))
    data.destroy()
    copies.set(o.asIndirect(), copy)
    copy.put('Resources', named([read(o)]))
    return copy
  }
  /** What to name instead of a resource that borrows from the page, or null for any other. */
  const lent = (kind: string, v: mupdf.PDFObject): mupdf.PDFObject | null => {
    if (kind === 'XObject' && isForm(v) && v.isIndirect() && borrows(v)) return form(v)
    if (kind === 'ExtGState' && v.isDictionary()) {
      const mask = v.get('SMask')
      const group = mask.isDictionary() ? mask.get('G') : mask
      if (!isForm(group) || !group.isIndirect() || !borrows(group)) return null
      const state = copyOf(v)
      const own = copyOf(mask)
      own.put('G', form(group))
      state.put('SMask', own)
      return state
    }
    if (kind === 'Font' && v.isDictionary() && v.isIndirect() && v.get('Subtype').toString() === '/Type3' && borrows(v)) {
      const made = copies.get(v.asIndirect())
      if (made) return made
      const texts: string[] = []
      const glyphs = v.get('CharProcs')
      if (glyphs.isDictionary()) glyphs.forEach((g) => void (g.isStream() && texts.push(read(g))))
      // Most such glyphs are plain shapes or pictures written in place, and borrow nothing.
      if (!texts.some((t) => [...namesIn(t)].some((n) => [...kinds.values()].some((d) => !d.get(n).isNull())))) return null
      const font = doc.addObject(copyOf(v))
      copies.set(v.asIndirect(), font)
      font.put('Resources', named(texts))
      return font
    }
    return null
  }

  let count = 0
  const own = copyOf(resources)
  for (const [kind, dict] of kinds) {
    if (kind !== 'XObject' && kind !== 'ExtGState' && kind !== 'Font') continue
    if (!copyable(dict)) continue
    const next = doc.newDictionary()
    let any = false
    dict.forEach((v, key) => {
      const copy = lent(kind, v)
      if (copy) count++
      any ||= !!copy
      next.put(String(key), copy ?? v)
    })
    if (any) own.put(kind, next)
  }
  if (count) page.put('Resources', own)
  return count
}
