import type { mupdf, PdfDoc } from './mupdf'

/** Keeps a handle so the caller can release it (see ligatures.ts); the identity when it does not. */
type Take = <T extends mupdf.PDFObject | null | undefined>(o: T) => T

/**
 * The resource dictionaries a page draws with: its own, then those of its form XObjects, and of the
 * forms inside those, at any depth. A page placed whole on another keeps its text in a form, and
 * placing the result again puts that form inside a form, so its fonts are named only down there.
 *
 * Each form is read once: `seen` holds the object numbers read, so forms that name each other end,
 * and a walk over a whole document that shares one `seen` reads a form used on every page once.
 */
export function pageResources(doc: PdfDoc, pageIndex: number, take: Take = (o) => o, seen = new Set<number>()): mupdf.PDFObject[] {
  const deref = (o: mupdf.PDFObject | null): mupdf.PDFObject | null => (o && o.isIndirect() ? take(o.resolve()) : o)
  const own = deref(take(take(doc.findPage(pageIndex)).getInheritable('Resources')))
  if (!own || !own.isDictionary()) return []
  const out = [own]
  // `out` grows while it is walked: the page's own first, then level by level.
  for (let i = 0; i < out.length; i++) {
    const xobjects = deref(take(out[i]!.get('XObject')))
    if (!xobjects || !xobjects.isDictionary()) continue
    xobjects.forEach((value) => {
      take(value)
      // A form is a stream, so it is always a reference.
      if (!value || !value.isIndirect()) return
      const num = value.asIndirect()
      if (seen.has(num)) return
      seen.add(num)
      const form = deref(value)
      const resources = form && form.isDictionary() ? deref(take(form.get('Resources'))) : null
      if (resources && resources.isDictionary()) out.push(resources)
    })
  }
  return out
}
