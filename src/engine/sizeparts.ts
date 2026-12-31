import { PdfError } from './errors'
import { free, mupdf, openPdf, type PdfDoc } from './mupdf'
import { partOf, withoutSignatures } from './pages'
import { stopPoint } from './stop'

/**
 * Split into parts of at most a given size (docs/decisions.md §163), for an e-mail or an upload limit.
 * What a part weighs is known only once it is made: pages share fonts and pictures, and saving packs
 * them. So each page's own data is added up first, which says about where to cut; the part is then
 * made and weighed, and cut again shorter (or once longer) until it fits. A single page heavier than
 * the limit is a part of its own, and the caller says so.
 */

/** A page's place in the file and what belongs to it, beside its data. */
const PAGE_OVERHEAD = 700

/** The streams each page uses (its text, pictures and fonts), by object number, with their sizes in the file. */
function pageData(doc: PdfDoc): Array<Map<number, number>> {
  return Array.from({ length: doc.countPages() }, (_, i) => {
    const page = doc.findPage(i)
    const sizes = new Map<number, number>()
    const seen = new Set<number>()
    const todo: mupdf.PDFObject[] = []
    const add = (value: mupdf.PDFObject): void => void ((value.isIndirect() || value.isDictionary() || value.isArray()) && todo.push(value))
    // Resources and the like may stand on a parent of the page.
    add(page.getInheritable('Resources'))
    page.forEach((value, key) => key !== 'Parent' && add(value))
    while (todo.length) {
      const at = todo.pop()!
      if (at.isIndirect()) {
        const n = at.asIndirect()
        if (seen.has(n)) continue
        seen.add(n)
        if (at.isStream()) {
          const length = at.get('Length')
          sizes.set(n, length.isNumber() ? length.asNumber() : 0)
        }
      }
      // Links, comments and tags lead to other pages: those are weighed on their own.
      if (at.isDictionary() && ['Page', 'Pages'].includes(at.get('Type').isName() ? at.get('Type').asName() : '')) continue
      if (at.isDictionary() || at.isArray()) at.forEach((value, key) => !['Parent', 'P', 'Dest', 'A', 'StructParent'].includes(String(key)) && add(value))
    }
    return sizes
  })
}

export interface SizedPart {
  from: number
  to: number
  bytes: Uint8Array
  /** One page that alone is heavier than the limit. */
  over: boolean
}

/** Makes the parts one after another; each is handed over before the next is made, so only one is in memory. */
export async function partsBySize(
  source: Uint8Array,
  limit: number,
  password: string | undefined,
  take: (part: SizedPart) => Promise<void>,
  run: { progress?: (fraction: number) => void; signal?: AbortSignal } = {}
): Promise<void> {
  if (!(limit >= 10_000)) throw new PdfError('bad-arguments', 'The size of a part is too small.')
  const bytes = withoutSignatures(source, password)
  const doc = openPdf(bytes, password)
  let data: Array<Map<number, number>>
  try {
    data = pageData(doc)
  } finally {
    free(doc)
  }
  const count = data.length
  /** The real weight of a part against its estimate, learned from the parts made so far. */
  let ratio = 1
  /** The last page of a part from `from` whose estimate stays within `most`. */
  const reach = (from: number, most: number): number => {
    const seen = new Set<number>()
    let total = 0
    for (let p = from; p < count; p++) {
      total += PAGE_OVERHEAD
      for (const [n, size] of data[p]!) if (!seen.has(n)) total += (seen.add(n), size)
      if (total > most) return Math.max(from, p - 1)
    }
    return count - 1
  }
  const estimate = (from: number, to: number): number => {
    const all = new Map<number, number>()
    for (let p = from; p <= to; p++) for (const [n, size] of data[p]!) all.set(n, size)
    return [...all.values()].reduce((a, b) => a + b, (to - from + 1) * PAGE_OVERHEAD)
  }
  const make = (from: number, to: number): Uint8Array => partOf(bytes, Array.from({ length: to - from + 1 }, (_, i) => from + i), password)

  for (let from = 0; from < count; ) {
    await stopPoint(run.signal)
    let to = reach(from, limit / ratio)
    let part = make(from, to)
    let shortened = false
    while (part.length > limit && to > from) {
      await stopPoint(run.signal)
      shortened = true
      to = Math.min(to - 1, reach(from, (limit * 0.98 * estimate(from, to)) / part.length))
      part = make(from, to)
    }
    if (!shortened && to < count - 1 && part.length < limit * 0.85) {
      await stopPoint(run.signal)
      const further = reach(from, (limit * 0.95 * estimate(from, to)) / part.length)
      const longer = further > to ? make(from, further) : part
      if (longer.length <= limit && further > to) {
        to = further
        part = longer
      }
    }
    ratio = Math.max(0.05, part.length / estimate(from, to))
    await take({ from, to, bytes: part, over: part.length > limit })
    from = to + 1
    run.progress?.(from / count)
  }
}
