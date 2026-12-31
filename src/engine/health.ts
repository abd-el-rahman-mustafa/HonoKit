import { free, mupdf } from './mupdf'

const TINY = new TextEncoder().encode('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 9 9]>>endobj\ntrailer<</Root 1 0 R>>')

/**
 * Whether MuPDF still works in this process. A damaged or hostile file (forms nested some thirty
 * deep) can run it out of its own stack; WebAssembly never gives that stack back, so from then on
 * every other document fails too, and only a new process helps (decisions §157). Takes well under
 * a millisecond.
 */
export function engineBroken(): boolean {
  let doc: mupdf.Document | undefined
  try {
    doc = mupdf.Document.openDocument(TINY, 'application/pdf')
    return doc.countPages() !== 1
  } catch {
    return true
  } finally {
    try {
      free(doc)
    } catch {
      // nothing more can be freed there
    }
  }
}
