import { describe, expect, it } from 'vitest'
import { free, openPdf, saveBytes } from '@engine/mupdf'
import { insertPdfPages, mergePdfs } from '@engine/pages'
import { makeLatinPdf } from './fixtures'

/** Adds file attachments (document-level, /Names /EmbeddedFiles) to a PDF. */
function withAttachments(bytes: Uint8Array, files: Record<string, string>): Uint8Array {
  const doc = openPdf(bytes)
  try {
    const when = new Date(Date.UTC(2026, 0, 1))
    for (const [name, text] of Object.entries(files)) {
      doc.insertEmbeddedFile(name, doc.addEmbeddedFile(name, 'text/plain', new TextEncoder().encode(text), when, when))
    }
    return saveBytes(doc)
  } finally {
    free(doc)
  }
}

/** The attachments of a PDF: name → contents. */
function attachments(bytes: Uint8Array): Record<string, string> {
  const doc = openPdf(bytes)
  try {
    const out: Record<string, string> = {}
    for (const [name, spec] of Object.entries(doc.getEmbeddedFiles())) {
      out[name] = doc.getEmbeddedFileContents(spec)?.asString() ?? ''
    }
    return out
  } finally {
    free(doc)
  }
}

describe('file attachments come along with inserted and combined pages', () => {
  it('Insert from file keeps the other file\'s attachments and the document\'s own', async () => {
    const target = withAttachments(await makeLatinPdf(2), { 'notes.txt': 'mine', 'data.csv': 'a,b' })
    const donor = withAttachments(await makeLatinPdf(1), { 'notes.txt': 'theirs', 'سجل.txt': 'عربي' })
    const out = insertPdfPages(target, 1, donor)
    expect(attachments(out)).toEqual({ 'notes.txt': 'mine', 'data.csv': 'a,b', 'notes (2).txt': 'theirs', 'سجل.txt': 'عربي' })
  })

  it('Combine keeps every file\'s attachments', async () => {
    const a = withAttachments(await makeLatinPdf(1), { 'a.txt': 'A' })
    const b = withAttachments(await makeLatinPdf(1), { 'b.txt': 'B', 'a.txt': 'A2' })
    const out = mergePdfs([{ bytes: a }, { bytes: b }])
    expect(attachments(out)).toEqual({ 'a.txt': 'A', 'b.txt': 'B', 'a (2).txt': 'A2' })
  })

  it('writes no attachment tree when no file has one', async () => {
    const out = insertPdfPages(await makeLatinPdf(1), 0, await makeLatinPdf(1))
    expect(attachments(out)).toEqual({})
    const doc = openPdf(out)
    try {
      expect(doc.getTrailer().get('Root').get('Names').isDictionary()).toBe(false)
    } finally {
      free(doc)
    }
  })
})
