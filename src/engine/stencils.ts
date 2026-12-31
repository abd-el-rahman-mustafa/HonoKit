import { mupdf, type PdfDoc } from './mupdf'
import { rewriteContents, tokens } from './contentfix'

/**
 * One-colour scans written straight into a page's content (BI /IM true … EI). MuPDF's redaction
 * blanks the part of a picture under a mark, but left a stencil written this way whole unless the
 * mark covered all of it, so the scan could be read under the black box (measured on 1.28.1). As a
 * picture object of its own the same stencil is blanked properly; it draws the same.
 */

const KEYS: Record<string, string> = { W: 'Width', H: 'Height', BPC: 'BitsPerComponent', IM: 'ImageMask', D: 'Decode', F: 'Filter', DP: 'DecodeParms', I: 'Interpolate', CS: 'ColorSpace' }
const FILTERS: Record<string, string> = { AHx: 'ASCIIHexDecode', A85: 'ASCII85Decode', LZW: 'LZWDecode', Fl: 'FlateDecode', RL: 'RunLengthDecode', CCF: 'CCITTFaxDecode', DCT: 'DCTDecode' }

/** One stream with its inline stencils drawn as named objects; `keep` stores one and gives its name. */
export function namedStencils(source: string, keep: (dict: string, data: Buffer) => string): { text: string; count: number } {
  const edits: Array<{ start: number; end: number; text: string }> = []
  const ts = tokens(source)
  for (let k = 0; k < ts.length; k++) {
    if (ts[k]!.kind !== 'op' || ts[k]!.value !== 'BI') continue
    let id = k + 1
    while (id < ts.length && !(ts[id]!.kind === 'op' && ts[id]!.value === 'ID')) id++
    const end = ts[id + 1]
    if (!end || end.value !== 'EI') continue
    const parts = ts.slice(k + 1, id)
    const entries = new Map<string, string>()
    for (let i = 0; i < parts.length; ) {
      const key = parts[i]!.value.slice(1)
      // A value is one token, or everything to the bracket that closes it.
      let depth = 0
      let j = i + 1
      for (; j < parts.length; j++) {
        const v = parts[j]!.value
        if (v === '[' || v === '<<') depth++
        else if (v === ']' || v === '>>') depth--
        if (depth <= 0) break
      }
      if (j >= parts.length) break
      entries.set(KEYS[key] ?? key, source.slice(parts[i + 1]!.start, parts[j]!.end))
      i = j + 1
    }
    if (entries.get('ImageMask') !== 'true') continue
    const filter = entries.get('Filter')
    if (filter) entries.set('Filter', filter.replace(/\/(\w+)/g, (_m, f: string) => `/${FILTERS[f] ?? f}`))
    entries.delete('ColorSpace')
    let data = Buffer.from(source.slice(ts[id]!.end + 1, end.start), 'latin1')
    if (!filter) data = data.subarray(0, Math.ceil(Number(entries.get('Width')) / 8) * Number(entries.get('Height')))
    const dict = `<</Type/XObject/Subtype/Image${[...entries].map(([key, v]) => `/${key} ${v}`).join('')}>>`
    edits.push({ start: ts[k]!.start, end: end.end, text: `/${keep(dict, data)} Do` })
  }
  let text = source
  for (const e of edits.reverse()) text = `${text.slice(0, e.start)} ${e.text} ${text.slice(e.end)}`
  return { text, count: edits.length }
}

/** Gives a page's inline stencils objects of their own, in its content and in the forms it draws. Runs before the redaction. */
export function liftStencils(doc: PdfDoc, pageIndex: number): number {
  let made = 0
  /** Resources that belong to `holder` alone, with room for the pictures. */
  const own = (holder: mupdf.PDFObject, resources: mupdf.PDFObject): mupdf.PDFObject => {
    const copy = doc.newDictionary()
    if (resources.isDictionary()) resources.forEach((v, key) => void copy.put(String(key), v))
    const named = doc.newDictionary()
    const was = copy.get('XObject')
    if (was.isDictionary()) was.forEach((v, key) => void named.put(String(key), v))
    copy.put('XObject', named)
    holder.put('Resources', copy)
    return holder.get('Resources').get('XObject')
  }
  const lift = (holder: mupdf.PDFObject, resources: mupdf.PDFObject): ((source: string) => { text: string; count: number }) => {
    let named: mupdf.PDFObject | null = null
    return (source) =>
      /\bBI\b/.test(source)
        ? namedStencils(source, (dict, data) => {
            named ??= own(holder, resources)
            let name = ''
            do name = `HonoStencil${++made}`
            while (!named.get(name).isNull())
            named.put(name, doc.addRawStream(data, parsed(doc, dict)))
            return name
          })
        : { text: source, count: 0 }
  }
  const seen = new Set<number>()
  const forms = (resources: mupdf.PDFObject): void => {
    const named = resources.isDictionary() ? resources.get('XObject') : null
    if (!named?.isDictionary()) return
    named.forEach((form) => {
      if (!form.isStream() || !form.isIndirect() || seen.has(form.asIndirect()) || form.get('Subtype').toString() !== '/Form') return
      seen.add(form.asIndirect())
      const inner = form.get('Resources')
      forms(inner)
      const { text, count } = lift(form, inner.isDictionary() ? inner : resources)(Buffer.from(form.readStream().asUint8Array()).toString('latin1'))
      if (count) form.writeStream(Buffer.from(text, 'latin1'))
    })
  }
  const page = doc.findPage(pageIndex)
  const resources = page.getInheritable('Resources')
  forms(resources)
  return rewriteContents(doc, pageIndex, lift(page, resources))
}

/** A dictionary of plain values (numbers, names, true and false, arrays and dictionaries of them) written as text. */
function parsed(doc: PdfDoc, source: string): mupdf.PDFObject {
  const ts = tokens(source)
  let k = 0
  const value = (): mupdf.PDFObject => {
    const t = ts[k++]!
    if (t.value === '<<') {
      const dict = doc.newDictionary()
      while (k < ts.length && ts[k]!.value !== '>>') dict.put(ts[k++]!.value.slice(1), value())
      k++
      return dict
    }
    if (t.value === '[') {
      const array = doc.newArray()
      while (k < ts.length && ts[k]!.value !== ']') array.push(value())
      k++
      return array
    }
    if (t.kind === 'number') return Number.isInteger(Number(t.value)) ? doc.newInteger(Number(t.value)) : doc.newReal(Number(t.value))
    if (t.value === 'true' || t.value === 'false') return doc.newBoolean(t.value === 'true')
    return t.value.startsWith('/') ? doc.newName(t.value.slice(1)) : doc.newNull()
  }
  return value()
}
