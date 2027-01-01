import { describe, expect, it } from 'vitest'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import { findToRedact, redactionMarks } from '@engine/redact'
import { embedFace } from '@engine/fonts'
import { free, openPdf } from '@engine/mupdf'
import { extractText } from '@engine/text'
import { applyOperation } from '@ops/index'

async function sample(): Promise<Uint8Array> {
  const pdf = await PDFDocument.create()
  const font = await pdf.embedFont(StandardFonts.Helvetica)
  const page = pdf.addPage([500, 400])
  const lines = [
    'Contact: ahmed.ali@example.ae or +971 50 123 4567',
    'Emirates ID 784-1990-1234567-1 and IBAN AE07 0331 2345 6789 0123 456',
    'Card 4111 1111 1111 1111 but not 1234 5678 9012 3456',
    'Signed on 30/09/2026 by the Secret Committee'
  ]
  lines.forEach((l, i) => page.drawText(l, { x: 30, y: 350 - i * 30, size: 12, font }))
  pdf.setTitle('Secret title')
  pdf.setAuthor('Someone')
  return new Uint8Array(await pdf.save())
}

function text(bytes: Uint8Array): string {
  const doc = openPdf(bytes)
  try {
    return extractText(doc, 0)
  } finally {
    free(doc)
  }
}

describe('redaction', () => {
  it('takes an email address whole when its name has an apostrophe, and leaves quotes around it', async () => {
    const pdf = await PDFDocument.create()
    const font = await pdf.embedFont(StandardFonts.Helvetica)
    const page = pdf.addPage([500, 300])
    const lines = ["Write to o'brien@example.com today", "or to 'john'@example.org now", "or 'sara@example.net' please", 'or d’souza@example.ae too']
    lines.forEach((l, i) => page.drawText(l, { x: 30, y: 250 - i * 30, size: 12, font }))
    const doc = openPdf(new Uint8Array(await pdf.save()))
    try {
      const found = findToRedact(doc, { words: [], patterns: ['email'], wholeWords: true }).hits.map((h) => h.text)
      expect(found).toEqual(["o'brien@example.com", "john'@example.org", 'sara@example.net', 'd’souza@example.ae'])
    } finally {
      free(doc)
    }
  })

  it('finds words and every pattern, and skips numbers that are not card numbers', async () => {
    const doc = openPdf(await sample())
    try {
      const found = (patterns: Parameters<typeof findToRedact>[1]['patterns'], words: string[] = []) => findToRedact(doc, { words, patterns, wholeWords: true }).hits.map((h) => h.text)
      expect(found(['email'])).toEqual(['ahmed.ali@example.ae'])
      expect(found(['phone'])).toEqual(['+971 50 123 4567'])
      expect(found(['emiratesId'])).toEqual(['784-1990-1234567-1'])
      expect(found(['iban'])[0]).toMatch(/^AE07 0331/)
      expect(found(['card'])).toEqual(['4111 1111 1111 1111'])
      expect(found(['date'])).toEqual(['30/09/2026'])
      expect(found([], ['secret'])).toEqual(['Secret'])
      // Whole words only: "Secret" is not found inside "Secretary"-like text unless asked.
      expect(findToRedact(doc, { words: ['ecre'], patterns: [], wholeWords: true }).hits).toHaveLength(0)
      expect(findToRedact(doc, { words: ['ecre'], patterns: [], wholeWords: false }).hits).toHaveLength(1)
    } finally {
      free(doc)
    }
  })

  it('finds IP addresses of both kinds whole, and nothing that only looks like one', async () => {
    const pdf = await PDFDocument.create()
    const font = await pdf.embedFont(StandardFonts.Helvetica)
    const yes: Array<[string, string[]]> = [
      ['Host 192.168.0.1, backup 8.8.8.8.', ['192.168.0.1', '8.8.8.8']],
      ['http://10.0.0.5:8080/x and 10.1.0.0/16', ['10.0.0.5', '10.1.0.0']],
      ['camera 192.168.001.010 log_10.0.0.7_old', ['192.168.001.010', '10.0.0.7']],
      ['from 2001:db8::1: failed, then ::1.', ['2001:db8::1', '::1']],
      ['full 2001:0DB8:85A3:0000:0000:8A2E:0370:7334', ['2001:0DB8:85A3:0000:0000:8A2E:0370:7334']],
      ['IPv6:fe80::1ff:fe23:4567:890a or [fd00::5]:443', ['fe80::1ff:fe23:4567:890a', 'fd00::5']],
      ['mapped ::ffff:192.0.2.1 and 1:2:3:4:5:6:192.0.2.1', ['::ffff:192.0.2.1', '1:2:3:4:5:6:192.0.2.1']]
    ]
    const no = ['256.0.0.1 or 192.168.0 or 192.168.0.1.5', 'v1.2.3.4 on 01.10.2026 at 10:20:30', 'MAC 00:1a:2b:3c:4d:5e', 'std::vector and ::', '12345::1 2001:db8::g1 2001:db8::1::2', '2001:db8:12g4:5678::9 1:2:3:4:5:6:7:8:9']
    for (const lines of [yes.map(([l]) => l), no]) {
      const page = pdf.addPage([500, 400])
      lines.forEach((l, i) => page.drawText(l, { x: 30, y: 350 - i * 30, size: 12, font }))
    }
    const doc = openPdf(new Uint8Array(await pdf.save()))
    try {
      const { hits } = findToRedact(doc, { words: [], patterns: ['ip'], wholeWords: true })
      expect(hits.filter((h) => h.page === 0).map((h) => h.text)).toEqual(yes.flatMap(([, found]) => found))
      expect(hits.filter((h) => h.page === 1).map((h) => h.text)).toEqual([])
    } finally {
      free(doc)
    }
  })

  it('finds an IP address in an Arabic line, in either digits, and removes it', async () => {
    const { bytes } = await applyOperation(await sample(), { op: 'addText', page: 0, x: 400, y: 100, text: 'عنوان الخادم 192.168.10.25 للطوارئ\nعنوان الجهاز ١٧٢.١٦.٠.٩', size: 12 })
    const doc = openPdf(bytes)
    let marks: Array<{ page: number; box: [number, number, number, number]; fit: boolean }>
    try {
      const { hits } = findToRedact(doc, { words: [], patterns: ['ip'], wholeWords: true })
      expect(hits.map((h) => h.text)).toContain('192.168.10.25')
      expect(hits.map((h) => h.text)).toContain('١٧٢.١٦.٠.٩')
      marks = hits.flatMap((h) => h.boxes.map((box) => ({ page: h.page, box, fit: true })))
    } finally {
      free(doc)
    }
    const marked = await applyOperation(bytes, { op: 'redactMark', marks })
    const applied = await applyOperation(marked.bytes, { op: 'redactApply', fill: '#000000', sanitize: false })
    expect(text(applied.bytes)).not.toContain('192.168')
    expect(text(applied.bytes)).toContain('ahmed.ali@example.ae')
  })

  it('the tail of a longer number is not a phone number', async () => {
    // The last groups of a social security number, a card or a reference used to match as a
    // phone number, and the start of the identifier stayed readable. A phone number is a whole
    // run of digit groups: one reached through separators from a digit before it is not one,
    // nor is the head of a run that goes on past a phone number's length.
    const lines = ['NIR 1 85 05 78 006 084 36 end', 'Ref 1234 0012 3456 7890 1234', 'Card 4532 0012 3456 7890', 'tel +33 1 23 45 67 89 ext 12', 'mobile 050 123 4567 8901 2345', 'Order 2026 0501234567']
    const { bytes } = await applyOperation(await sample(), { op: 'addText', page: 0, x: 40, y: 100, text: lines.join('\n'), size: 10 })
    const doc = openPdf(bytes)
    try {
      const found = findToRedact(doc, { words: [], patterns: ['phone'], wholeWords: true }).hits.map((h) => h.text)
      expect(found).toEqual(['+971 50 123 4567', '+33 1 23 45 67 89'])
    } finally {
      free(doc)
    }
  })

  it('finds a card number followed by an expiry, a year or a CVV', async () => {
    // A trailing number made the run fail the Luhn check, and the card stayed unmarked.
    const lines = ['Visa 4111 1111 1111 1111 12/26', 'Visa 4111 1111 1111 1111 2026', 'Visa 4111 1111 1111 1111 123', 'Visa 4111 1111 1111 1111 12 26', 'Amex 3782-822463-10005 123', 'Bad 4111 1111 1111 1112 12/26', 'Long 4111 1111 1111 1111 0000 0000']
    const { bytes } = await applyOperation(await sample(), { op: 'addText', page: 0, x: 40, y: 100, text: lines.join('\n'), size: 10 })
    const doc = openPdf(bytes)
    try {
      const found = findToRedact(doc, { words: [], patterns: ['card'], wholeWords: true }).hits.map((h) => h.text)
      expect(found).toEqual(['4111 1111 1111 1111', '4111 1111 1111 1111', '4111 1111 1111 1111', '4111 1111 1111 1111', '4111 1111 1111 1111', '3782-822463-10005'])
    } finally {
      free(doc)
    }
  })

  it('reads Arabic-Indic digits in patterns', async () => {
    // Drawn digit by digit, so the page shows the number as it is read.
    const pdf = await PDFDocument.create()
    const font = await embedFace(pdf, 'arabic')
    const page = pdf.addPage([400, 200])
    let x = 100
    for (const c of '٠٥٠١٢٣٤٥٦٧') {
      page.drawText(c, { x, y: 100, size: 14, font })
      x += font.widthOfTextAtSize(c, 14)
    }
    page.drawText('الهاتف', { x: 200, y: 100, size: 14, font })
    const bytes = new Uint8Array(await pdf.save())
    const doc = openPdf(bytes)
    try {
      expect(findToRedact(doc, { words: [], patterns: ['phone'], wholeWords: true }).hits.some((h) => /[٠-٩]/.test(h.text))).toBe(true)
    } finally {
      free(doc)
    }
  })

  it('marks, then removes the text for good, draws the label, and checks nothing is left', async () => {
    const src = await sample()
    const doc = openPdf(src)
    const hits = findToRedact(doc, { words: ['Secret'], patterns: ['email', 'emiratesId'], wholeWords: true }).hits
    free(doc)
    const marked = await applyOperation(src, { op: 'redactMark', marks: hits.flatMap((h) => h.boxes.map((box) => ({ page: h.page, box }))) })
    const check = openPdf(marked.bytes)
    expect(redactionMarks(check)).toHaveLength(3)
    free(check)
    // Marks alone remove nothing.
    expect(text(marked.bytes)).toContain('ahmed.ali@example.ae')
    const applied = await applyOperation(marked.bytes, { op: 'redactApply', label: 'REDACTED' })
    const after = text(applied.bytes)
    expect(after).not.toContain('ahmed.ali')
    expect(after).not.toContain('784-1990')
    expect(after).not.toContain('Secret')
    expect(after).toContain('Committee')
    expect(after).toContain('REDACTED')
    expect(applied.note?.key).toBe('note.redacted')
    expect(applied.note?.values?.leftover).toBe(0)
    const final = openPdf(applied.bytes)
    try {
      expect(redactionMarks(final)).toHaveLength(0)
      // Hidden information went too.
      expect(final.getMetaData('info:Title') ?? '').toBe('')
    } finally {
      free(final)
    }
  })

  it('refuses to apply with nothing marked, and clears marks', async () => {
    const src = await sample()
    await expect(applyOperation(src, { op: 'redactApply' })).rejects.toThrow()
    const marked = await applyOperation(src, { op: 'redactMark', marks: [{ page: 0, box: [20, 20, 200, 60] }] })
    const cleared = await applyOperation(marked.bytes, { op: 'redactClear' })
    const doc = openPdf(cleared.bytes)
    try {
      expect(redactionMarks(doc)).toHaveLength(0)
    } finally {
      free(doc)
    }
  })
})
