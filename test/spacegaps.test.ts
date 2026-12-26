import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import fontkit from '@pdf-lib/fontkit'
import { describe, expect, it } from 'vitest'
import { replaceText } from '@engine/edit'
import { free, mupdf, newPdf, openPdf } from '@engine/mupdf'
import { nativeFont, nativeTJ } from '@engine/nativefont'
import { styledLines } from '@engine/paragraphs'

/**
 * Fonts without a space of their own: the page parts its words by moving along the line, and typed
 * text does the same instead of writing a code that draws nothing, or a box (docs/decisions.md §153).
 */

const FILE = readFileSync(join(__dirname, '../src/renderer/src/assets/IBMPlexSansArabic-Regular.ttf'))

/** The font file with the space taken out of its Unicode letter maps (format 4, from U+0020). */
function withoutSpace(): Buffer {
  const data = Buffer.from(FILE)
  for (let i = 0; i < data.readUInt16BE(4); i++) {
    const at = 12 + i * 16
    if (data.toString('latin1', at, at + 4) !== 'cmap') continue
    const cmap = data.readUInt32BE(at + 8)
    for (let j = 0; j < data.readUInt16BE(cmap + 2); j++) {
      const table = cmap + data.readUInt32BE(cmap + 4 + j * 8 + 4)
      if (data.readUInt16BE(table) !== 4) continue
      const segments = data.readUInt16BE(table + 6) / 2
      for (let s = 0; s < segments; s++) {
        const start = table + 16 + segments * 2 + s * 2
        if (data.readUInt16BE(start) === 0x20) data.writeUInt16BE(0x21, start)
      }
    }
  }
  return data
}

/** "The board approved the plan" in a simple font without a letter map, its words set apart by moves or by spaces. */
function page(firstChar: number, file: Buffer, spaces = false): Uint8Array {
  const kit = fontkit.create(FILE) as unknown as { unitsPerEm: number; glyphForCodePoint(cp: number): { advanceWidth: number } }
  const doc = newPdf()
  try {
    const list = (values: number[]): mupdf.PDFObject => {
      const a = doc.newArray()
      for (const v of values) a.push(v)
      return a
    }
    const dict = (entries: Record<string, mupdf.PDFObject | number>): mupdf.PDFObject => {
      const d = doc.newDictionary()
      for (const [k, v] of Object.entries(entries)) d.put(k, v)
      return d
    }
    const name = (n: string): mupdf.PDFObject => doc.newName(n)
    const descriptor = dict({
      Type: name('FontDescriptor'), FontName: name('ABCDEF+Gapped'), Flags: 32, FontFile2: doc.addStream(file, doc.newDictionary()),
      Ascent: 1000, Descent: -300, CapHeight: 700, StemV: 80, ItalicAngle: 0, FontBBox: list([0, -300, 1000, 1000])
    })
    const widths = Array.from({ length: 127 - firstChar }, (_, i) => (kit.glyphForCodePoint(firstChar + i).advanceWidth / kit.unitsPerEm) * 1000)
    const font = dict({
      Type: name('Font'), Subtype: name('TrueType'), BaseFont: name('ABCDEF+Gapped'), Encoding: name('WinAnsiEncoding'),
      FirstChar: firstChar, LastChar: 126, Widths: list(widths), FontDescriptor: doc.addObject(descriptor)
    })
    const words = 'The board approved the plan'.split(' ')
    const shown = spaces ? `(${words.join(' ')}) Tj` : `[${words.map((w) => `(${w})`).join(' -260 ')}] TJ`
    doc.insertPage(-1, doc.addPage([0, 0, 400, 300], 0, dict({ Font: dict({ F1: doc.addObject(font) }) }), `BT /F1 20 Tf 40 200 Td ${shown} ET`))
    return new Uint8Array(doc.saveToBuffer('').asUint8Array())
  } finally {
    free(doc)
  }
}

/** Where each letter drawn on the first page starts and ends (spaces left out). */
function letters(bytes: Uint8Array): Array<{ c: string; from: number; to: number }> {
  const doc = openPdf(bytes)
  const sheet = doc.loadPage(0)
  const text = sheet.toStructuredText('preserve-whitespace')
  const out: Array<{ c: string; from: number; to: number }> = []
  try {
    text.walk({ onChar: (c, _origin, _font, _size, quad) => void (c.trim() && out.push({ c, from: quad[0], to: quad[2] })) })
    return out
  } finally {
    free(text, sheet, doc)
  }
}

const native = (bytes: Uint8Array): ReturnType<typeof nativeFont> => {
  const doc = openPdf(bytes)
  try {
    return nativeFont(doc, 0, 'Gapped', new Set([...'The board approved the plan'].map((c) => c.codePointAt(0)!)))
  } finally {
    free(doc)
  }
}

describe('typed text in a font without a space', () => {
  it('keeps its words apart when the font gives the space no width', async () => {
    const src = page(33, FILE)
    const doc = openPdf(src)
    const box = styledLines(doc, 0)[0]!.box
    free(doc)
    const r = await replaceText(src, 0, box, 'The plan approved the board', undefined, {})
    expect(r.font?.kept).toBe('embedded')
    const drawn = letters(r.bytes)
    expect(drawn.map((l) => l.c).join('')).toBe('Theplanapprovedtheboard')
    // "The" ends with the third letter; the next word starts about a quarter of the size further on.
    expect(drawn[3]!.from - drawn[2]!.to).toBeGreaterThan(3)
  })

  it('moves along the line when the file has no glyph for the space', () => {
    const font = native(page(32, withoutSpace()))!
    expect(font.glyphs.has(0x20)).toBe(false)
    expect(nativeTJ(font, 'a b')).toEqual(['61', -font.space, '62'])
    expect(font.space).toBeGreaterThan(200)
  })

  it('still writes the space of a font that has one', () => {
    expect(nativeTJ(native(page(32, FILE, true))!, 'a b')).toEqual(['612062'])
  })
})
