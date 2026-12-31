import { free, mupdf, type PdfDoc } from './mupdf'
import { escapeXml, prefixesFor } from './pdfx'

/**
 * The document properties the app shows and edits: title, author, subject and keywords. A PDF keeps
 * them twice, in the Info dictionary and in the catalogue's XMP packet, and readers show either one.
 * An author taken out of the first stayed in the second, in the file sent on, so both are kept in
 * step (docs/decisions.md §160). A file without a packet does not gain one.
 */

export interface DocumentInfo {
  title: string
  author: string
  subject: string
  keywords: string
}

type Field = keyof DocumentInfo

const DC = 'http://purl.org/dc/elements/1.1/'
const PDF = 'http://ns.adobe.com/pdf/1.3/'
const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#'

const INFO: Record<Field, 'info:Title' | 'info:Author' | 'info:Subject' | 'info:Keywords'> = { title: 'info:Title', author: 'info:Author', subject: 'info:Subject', keywords: 'info:Keywords' }

/** Where XMP keeps each: the first is the one read; some programs write the others too. */
const XMP: Record<Field, Array<[uri: string, usual: string, local: string]>> = {
  title: [[DC, 'dc', 'title'], [PDF, 'pdf', 'Title']],
  author: [[DC, 'dc', 'creator'], [PDF, 'pdf', 'Author']],
  subject: [[DC, 'dc', 'description'], [PDF, 'pdf', 'Subject']],
  keywords: [[PDF, 'pdf', 'Keywords'], [DC, 'dc', 'subject']]
}

const FIELDS = Object.keys(INFO) as Field[]

function packetOf(doc: PdfDoc): mupdf.PDFObject | null {
  const root = doc.getTrailer().get('Root')
  const meta = root.isDictionary() ? root.get('Metadata') : null
  return meta && meta.isStream() ? meta : null
}

/** The packet's text: UTF-8, or UTF-16 as its first bytes tell. */
function readPacket(meta: mupdf.PDFObject): string {
  const buffer = meta.readStream()
  try {
    const bytes = buffer.asUint8Array()
    const wide = (bytes[0] === 0xfe && bytes[1] === 0xff) || bytes[0] === 0 ? 'utf-16be' : (bytes[0] === 0xff && bytes[1] === 0xfe) || bytes[1] === 0 ? 'utf-16le' : 'utf-8'
    return new TextDecoder(wide).decode(bytes)
  } finally {
    free(buffer)
  }
}

const plain = (s: string): string =>
  s
    .replace(/<[^>]*>/g, ' ')
    .replace(/&#(x[0-9a-f]+|\d+);/gi, (m, n: string) => {
      const code = /^x/i.test(n) ? parseInt(n.slice(1), 16) : Number(n)
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m
    })
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim()

const element = (name: string): RegExp => new RegExp(`<${name}(?:\\s[^>]*)?(?:/>|>([\\s\\S]*?)</${name}\\s*>)`, 'g')
const attribute = (name: string): RegExp => new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'g')

function names(xmp: string, field: Field): string[] {
  return XMP[field].flatMap(([uri, usual, local]) => prefixesFor(xmp, uri, usual).map((p) => `${p}:${local}`))
}

/** A property as text: the default language of a title or description, all the names of a list. */
function valueIn(xmp: string, field: Field): string {
  for (const name of names(xmp, field)) {
    const inside = element(name).exec(xmp)?.[1]
    if (inside !== undefined) {
      const items = [...inside.matchAll(/<[\w-]+:li(\s[^>]*)?>([\s\S]*?)<\/[\w-]+:li\s*>/g)]
      const wanted = field === 'title' || field === 'subject' ? [items.find((m) => /x-default/.test(m[1] ?? '')) ?? items[0]].filter((m) => m !== undefined) : items
      const value = items.length ? wanted.map((m) => plain(m[2]!)).filter(Boolean).join(', ') : plain(inside)
      if (value) return value
    }
    const attr = attribute(name).exec(xmp)
    const value = plain(attr?.[1] ?? attr?.[2] ?? '')
    if (value) return value
  }
  return ''
}

/** What the document says of itself: from Info, and what only its XMP packet says. */
export function readInfo(doc: PdfDoc): DocumentInfo {
  const out = { title: '', author: '', subject: '', keywords: '' }
  let xmp: string | null = null
  for (const field of FIELDS) {
    out[field] = doc.getMetaData(INFO[field]) ?? ''
    if (out[field]) continue
    try {
      if (xmp === null) {
        const meta = packetOf(doc)
        xmp = meta ? readPacket(meta) : ''
      }
      out[field] = valueIn(xmp, field).slice(0, 1000)
    } catch {
      xmp = ''
    }
  }
  return out
}

/** The packet with these fields set anew, those empty taken out; null when it is not one that can be read. */
function rewritten(xmp: string, info: Partial<DocumentInfo>): string | null {
  const rdf = prefixesFor(xmp, RDF, 'rdf').find((p) => xmp.includes(`</${p}:RDF`))
  if (!rdf) return null
  let next = xmp
  const props: string[] = []
  const list = (name: string, kind: 'Alt' | 'Seq' | 'Bag', items: string[]): string =>
    `<${name}><${rdf}:${kind}>${items.map((s) => `<${rdf}:li${kind === 'Alt' ? ' xml:lang="x-default"' : ''}>${escapeXml(s)}</${rdf}:li>`).join('')}</${rdf}:${kind}></${name}>`
  for (const field of FIELDS) {
    const value = info[field]
    if (value === undefined) continue
    for (const name of names(xmp, field)) next = next.replace(element(name), '').replace(attribute(name), '')
    if (!value) continue
    if (field === 'title') props.push(list('dc:title', 'Alt', [value]))
    else if (field === 'author') props.push(list('dc:creator', 'Seq', [value]))
    else if (field === 'subject') props.push(list('dc:description', 'Alt', [value]))
    else {
      props.push(`<pdf:Keywords>${escapeXml(value)}</pdf:Keywords>`)
      const words = value.split(/[,;،؛]/).map((w) => w.trim()).filter(Boolean)
      if (words.length) props.push(list('dc:subject', 'Bag', words))
    }
  }
  if (!props.length) return next
  const end = next.lastIndexOf(`</${rdf}:RDF`)
  return `${next.slice(0, end)}<${rdf}:Description ${rdf}:about="" xmlns:dc="${DC}" xmlns:pdf="${PDF}">${props.join('')}</${rdf}:Description>\n${next.slice(end)}`
}

/** Sets the fields given, in Info and in the XMP packet; an empty one is taken out of both. */
export function writeInfo(doc: PdfDoc, info: Partial<DocumentInfo>): void {
  const dictionary = (): mupdf.PDFObject => doc.getTrailer().get('Info')
  for (const field of FIELDS) {
    const value = info[field]
    if (value === undefined) continue
    if (value) doc.setMetaData(INFO[field], value)
    else if (dictionary().isDictionary()) dictionary().delete(INFO[field].slice(5))
  }
  const meta = packetOf(doc)
  if (!meta) return
  const xmp = readPacket(meta)
  const next = rewritten(xmp, info)
  if (next === null) {
    // Not XMP as anyone reads it: it cannot be kept in step, and must not keep what was taken out.
    // Emptied too, as the object itself may stay in the file until it is saved for good.
    meta.writeStream('')
    doc.getTrailer().get('Root').delete('Metadata')
    return
  }
  // The declared encoding goes with a packet that was UTF-16: it is written as UTF-8.
  if (next !== xmp) meta.writeStream(next.replace(/^(<\?xml[^>]*?)\s+encoding\s*=\s*["'][^"']*["']/, '$1'))
}
