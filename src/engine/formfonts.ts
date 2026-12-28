import type { mupdf, PdfDoc } from './mupdf'

/**
 * Fields taken into another document's form (Combine, Insert from file) name their font by its key
 * in their own form's resources (/DA "/F1 12 Tf"), and take the look and alignment they do not say
 * themselves from that form. Here both are kept: a key that means another font in this form gets
 * a new one, and what differs from this form is written on the field (docs/decisions.md §155).
 */

/** The font a default appearance sets: "/F1 12 Tf", the key's letters perhaps written as #xx. */
const FONT_KEY = /\/([^\s/()<>[\]{}%]+)(?=\s+[-+\d.]+\s+Tf)/g

const readKey = (raw: string): string => raw.replace(/#([0-9a-fA-F]{2})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)))
const writeKey = (key: string): string => key.replace(/[^!-~]|[#/()<>[\]{}%]/g, (c) => `#${(c.charCodeAt(0) & 0xff).toString(16).padStart(2, '0').toUpperCase()}`)

/** The same default appearance with its font keys changed. */
export function renameFontKeys(da: string, renamed: (key: string) => string): string {
  return da.replace(FONT_KEY, (whole, raw: string) => {
    const key = readKey(raw)
    const now = renamed(key)
    return now === key ? whole : `/${writeKey(now)}`
  })
}

/** Objects compared before two fonts are taken for different ones: a font has a few dozen. */
const COMPARE_BUDGET = 4000

function sameObject(a: mupdf.PDFObject, b: mupdf.PDFObject, left: { n: number }, depth = 0): boolean {
  if (--left.n < 0 || depth > 16) return false
  // A stream answers isStream() as the indirect reference, not once resolved.
  if (a.isStream() || b.isStream()) {
    if (!a.isStream() || !b.isStream()) return false
    const [x, y] = [a.readRawStream(), b.readRawStream()]
    try {
      if (x.getLength() !== y.getLength()) return false
      const [p, q] = [x.asUint8Array(), y.asUint8Array()]
      for (let i = 0; i < p.length; i++) if (p[i] !== q[i]) return false
    } finally {
      x.destroy()
      y.destroy()
    }
  }
  if (a.isDictionary()) {
    if (!b.isDictionary()) return false
    const keys: string[] = []
    let more = 0
    a.forEach((_v, k) => void keys.push(String(k)))
    b.forEach(() => void more++)
    return keys.length === more && keys.every((k) => sameObject(a.get(k), b.get(k), left, depth + 1))
  }
  if (a.isArray()) {
    if (!b.isArray() || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (!sameObject(a.get(i), b.get(i), left, depth + 1)) return false
    return true
  }
  if (a.isNumber()) return b.isNumber() && a.asNumber() === b.asNumber()
  return a.resolve().toString() === b.resolve().toString()
}

/** An encoding for the usual Western letters: none, a named one, or Acrobat's own list for forms (from code 24). */
function western(encoding: mupdf.PDFObject): boolean {
  if (!encoding.isDictionary()) return true
  const differences = encoding.get('Differences')
  return !differences.isArray() || differences.length === 0 || (differences.get(0).isNumber() && differences.get(0).asNumber() === 24)
}

/** Whether two font resources draw the same: equal throughout, or the same plain font not carried in the file. */
function sameFont(a: mupdf.PDFObject, b: mupdf.PDFObject): boolean {
  if (!a.isDictionary() || !b.isDictionary()) return false
  const plain = (f: mupdf.PDFObject): string | null =>
    f.get('Subtype').isName() && f.get('Subtype').asName() !== 'Type0' && f.get('BaseFont').isName() && f.get('FontDescriptor').isNull() && western(f.get('Encoding')) ? f.get('BaseFont').asName() : null
  const name = plain(a)
  if (name !== null && name === plain(b)) return true
  return sameObject(a, b, { n: COMPARE_BUDGET })
}

/**
 * Prepares fields copied from `theirs` (their form) for `form` (this one): `top` are the copies,
 * not yet in its /Fields. Called before the other form's resources are added to this one's.
 */
export function keepFieldDefaults(doc: PdfDoc, form: mupdf.PDFObject, theirs: mupdf.PDFObject, top: mupdf.PDFObject[], graft: (o: mupdf.PDFObject) => mupdf.PDFObject): void {
  const text = (o: mupdf.PDFObject): string | null => (o.isString() ? o.asString() : null)
  const alignment = (f: mupdf.PDFObject): number => (f.get('Q').isNumber() ? f.get('Q').asNumber() : 0)
  const fontsOf = (f: mupdf.PDFObject): mupdf.PDFObject | null => {
    const dr = f.get('DR')
    const fonts = dr.isDictionary() ? dr.get('Font') : null
    return fonts?.isDictionary() ? fonts : null
  }
  const from = fontsOf(theirs)
  const into = fontsOf(form)

  const keys = new Map<string, string>()
  const keyFor = (key: string): string => {
    const known = keys.get(key)
    if (known !== undefined) return known
    let now = key
    const font = from?.get(key)
    if (into && font?.isDictionary()) {
      for (let n = 2; !into.get(now).isNull() && !sameFont(font, into.get(now)); n++) now = `${key}_${n}`
      if (into.get(now).isNull()) into.put(now, graft(font))
    }
    keys.set(key, now)
    return now
  }

  const da = text(theirs.get('DA'))
  for (const field of top) {
    // What the field took from its form is written on it where this form says otherwise.
    if (da !== null && field.get('DA').isNull() && (renameFontKeys(da, keyFor) !== da || text(form.get('DA')) !== da)) field.put('DA', doc.newString(da))
    if (field.get('Q').isNull() && alignment(theirs) !== alignment(form)) field.put('Q', alignment(theirs))
    const visit = (node: mupdf.PDFObject, depth: number): void => {
      const own = text(node.get('DA'))
      if (own !== null) {
        const now = renameFontKeys(own, keyFor)
        if (now !== own) node.put('DA', doc.newString(now))
      }
      const kids = node.get('Kids')
      if (kids.isArray() && depth < 32) for (let i = 0; i < kids.length; i++) if (kids.get(i).isDictionary()) visit(kids.get(i), depth + 1)
    }
    visit(field, 0)
  }
}
