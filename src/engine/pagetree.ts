import { PdfError } from './errors'
import { free, isSigned, openPdf, type mupdf, type PdfDoc } from './mupdf'

/**
 * The page tree against its own count. A file whose /Count says fewer pages than the tree holds
 * opens with the first ones only, and rearranging those rebuilt the tree without the others: pages
 * were lost that nobody had seen (docs/decisions.md §159). A count that says too many does no harm:
 * MuPDF goes by the pages it finds.
 */

const MAX_DEPTH = 64
/** More pages than any real file has; a tree that repeats a branch over and over ends here. */
const MAX_PAGES = 1_000_000

/** A node that holds pages rather than a page, told apart as MuPDF does. */
function isBranch(node: mupdf.PDFObject): boolean {
  const type = node.get('Type')
  return type.isName() ? type.asName() === 'Pages' : node.get('Kids').isArray() && node.get('MediaBox').isNull()
}

/** The pages under each branch, or null when the tree loops or has no end. */
function countBranches(root: mupdf.PDFObject): Array<[mupdf.PDFObject, number]> | null {
  const counts: Array<[mupdf.PDFObject, number]> = []
  let total = 0
  const walk = (node: mupdf.PDFObject, above: number[]): number => {
    const num = node.isIndirect() ? node.asIndirect() : -1
    if (above.length > MAX_DEPTH || (num >= 0 && above.includes(num))) return NaN
    const kids = node.get('Kids')
    let pages = 0
    for (let i = 0; kids.isArray() && i < kids.length; i++) {
      const kid = kids.get(i)
      if (!kid.isDictionary()) continue
      if (isBranch(kid)) pages += walk(kid, [...above, num])
      else {
        pages++
        total++
      }
      if (total > MAX_PAGES || Number.isNaN(pages)) return NaN
    }
    counts.push([node, pages])
    return pages
  }
  return Number.isNaN(walk(root, [])) ? null : counts
}

/**
 * Corrects the counts of a tree that holds more pages than it says (or has a branch that does), so
 * that every page is there to be seen and kept. Returns whether it had to. Throws when the tree
 * cannot be counted.
 */
export function settlePageTree(doc: PdfDoc): boolean {
  const root = doc.getTrailer().get('Root').get('Pages')
  const counts = countBranches(root)
  if (!counts) throw unsafePages()
  const says = (node: mupdf.PDFObject): number => (node.get('Count').isNumber() ? node.get('Count').asNumber() : 0)
  if (counts.every(([node, pages]) => says(node) >= pages)) return false
  for (const [node, pages] of counts) if (says(node) !== pages) node.put('Count', pages)
  return true
}

/**
 * A document whose pages are about to be taken out, moved or repeated, with every page it holds in
 * place. A signed file is shown and kept as it was signed, so one with a wrong count is refused:
 * the pages the person sees would not be all there are.
 */
export function openForPages(bytes: Uint8Array, password?: string): PdfDoc {
  const doc = openPdf(bytes, password)
  try {
    if (settlePageTree(doc) && isSigned(doc)) throw unsafePages()
    return doc
  } catch (error) {
    free(doc)
    throw error
  }
}

function unsafePages(): PdfError {
  return Object.assign(new PdfError('corrupt', 'Nothing was changed: this file lists fewer pages than it holds, and changing its pages could lose some of them.'), { key: 'error.pageTree' })
}
