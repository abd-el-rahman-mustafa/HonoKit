import { describe, expect, it } from 'vitest'
import { readInfo } from '@engine/docinfo'
import { free, openPdf, saveBytes } from '@engine/mupdf'
import { applyOperation } from '@ops/index'
import type { OpInput } from '@shared/ops'
import { makeLatinPdf } from './fixtures'

/** Title, author, subject and keywords stay in step in Info and in the XMP packet (docs/decisions.md §160). */

const packet = (body: string, head = ''): string =>
  `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:pdf="http://ns.adobe.com/pdf/1.3/" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id/" ${head}>${body}<xmp:CreatorTool>Writer</xmp:CreatorTool><pdfaid:part>2</pdfaid:part></rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>`

const FULL = packet(
  '<dc:title><rdf:Alt><rdf:li xml:lang="ar">OLDARABIC</rdf:li><rdf:li xml:lang="x-default">OLDTITLE</rdf:li></rdf:Alt></dc:title><dc:creator><rdf:Seq><rdf:li>OLDAUTHOR</rdf:li><rdf:li>SECOND &amp; CO</rdf:li></rdf:Seq></dc:creator>' +
    '<dc:description><rdf:Alt><rdf:li xml:lang="x-default">OLDSUBJECT</rdf:li></rdf:Alt></dc:description><dc:subject><rdf:Bag><rdf:li>OLDWORD</rdf:li></rdf:Bag></dc:subject>',
  'pdf:Keywords="OLDWORD"'
)

async function withPacket(xmp: string | Uint8Array, info: Record<string, string> = {}): Promise<Uint8Array> {
  const doc = openPdf(await makeLatinPdf(1))
  try {
    for (const [k, v] of Object.entries(info)) doc.setMetaData(`info:${k}`, v)
    const stream = doc.addStream(xmp as string, {})
    stream.put('Type', doc.newName('Metadata'))
    stream.put('Subtype', doc.newName('XML'))
    doc.getTrailer().get('Root').put('Metadata', stream)
    return saveBytes(doc)
  } finally {
    free(doc)
  }
}

/** Every string and stream in the file, read as text. */
function everything(bytes: Uint8Array): string {
  const doc = openPdf(bytes)
  try {
    let out = doc.getTrailer().toString()
    for (let i = 1; i < doc.countObjects(); i++) {
      const o = doc.newIndirect(i)
      if (o.resolve().isNull()) continue
      out += o.resolve().toString()
      if (o.isStream()) out += Buffer.from(o.readStream().asUint8Array()).toString('utf8')
    }
    return out
  } finally {
    free(doc)
  }
}

const edit = async (bytes: Uint8Array, op: Omit<Extract<OpInput, { op: 'metadata' }>, 'op'>): Promise<Uint8Array> => (await applyOperation(bytes, { op: 'metadata', ...op })).bytes
const read = (bytes: Uint8Array): ReturnType<typeof readInfo> => {
  const doc = openPdf(bytes)
  try {
    return readInfo(doc)
  } finally {
    free(doc)
  }
}
/** The same with Info gone: what the packet alone says. */
const packetOnly = (bytes: Uint8Array): ReturnType<typeof readInfo> => {
  const doc = openPdf(bytes)
  try {
    doc.getTrailer().delete('Info')
    return readInfo(doc)
  } finally {
    free(doc)
  }
}

describe('document properties', () => {
  it('cleared are gone from the whole file, the rest of the packet stays', async () => {
    const src = await withPacket(FULL, { Title: 'OLDTITLE', Author: 'OLDAUTHOR', Subject: 'OLDSUBJECT', Keywords: 'OLDWORD' })
    const out = await edit(src, { title: '', author: '', subject: '', keywords: '' })
    const all = everything(out)
    for (const old of ['OLDTITLE', 'OLDARABIC', 'OLDAUTHOR', 'SECOND', 'OLDSUBJECT', 'OLDWORD', '/Author', '/Title']) expect(all).not.toContain(old)
    for (const kept of ['Writer', '<pdfaid:part>2</pdfaid:part>']) expect(all).toContain(kept)
    expect(read(out)).toEqual({ title: '', author: '', subject: '', keywords: '' })
  })

  it('changed say the same in both places, any character included', async () => {
    const info = { title: 'تقرير <٢٠٢٦> & ملحق', author: 'A. "B" Author', subject: 'New $& $1', keywords: 'one, اثنان؛ three' }
    const out = await edit(await withPacket(FULL, { Author: 'OLDAUTHOR' }), info)
    expect(read(out)).toEqual(info)
    expect(packetOnly(out)).toEqual(info)
    expect(everything(out)).not.toContain('OLD')
  })

  it('not named in the change are left alone', async () => {
    const out = await edit(await withPacket(FULL, { Author: 'OLDAUTHOR' }), { title: 'New' })
    expect(packetOnly(out)).toEqual({ title: 'New', author: 'OLDAUTHOR, SECOND & CO', subject: 'OLDSUBJECT', keywords: 'OLDWORD' })
  })

  it('that only the packet has are shown, so they can be taken out', async () => {
    expect(packetOnly(await withPacket(FULL))).toEqual({ title: 'OLDTITLE', author: 'OLDAUTHOR, SECOND & CO', subject: 'OLDSUBJECT', keywords: 'OLDWORD' })
    expect(read(await withPacket(FULL, { Author: 'From Info' })).author).toBe('From Info')
  })

  it('are found under another prefix and in a UTF-16 packet', async () => {
    const other = FULL.replaceAll('dc:', 'd1:').replace('xmlns:dc=', 'xmlns:d1=')
    const wide = new Uint8Array(Buffer.from(`\uFEFF${FULL}`, 'utf16le'))
    for (const xmp of [other, wide]) {
      const src = await withPacket(xmp)
      expect(read(src).author).toBe('OLDAUTHOR, SECOND & CO')
      const out = await edit(src, { author: '', title: 'New' })
      expect(everything(out)).not.toContain('OLDAUTHOR')
      expect(packetOnly(out)).toMatchObject({ author: '', title: 'New', subject: 'OLDSUBJECT' })
    }
  })

  it('a packet nobody can read does not keep them, and a file without one gains none', async () => {
    expect(everything(await edit(await withPacket('OLDAUTHOR rubbish'), { author: '' }))).not.toContain('OLDAUTHOR')
    const out = await edit(await makeLatinPdf(1), { author: 'A' })
    expect(read(out).author).toBe('A')
    expect(everything(out)).not.toContain('/Metadata')
  })
})
