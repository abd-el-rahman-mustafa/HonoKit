/**
 * Where each PDF was being read (docs/decisions.md §163), so it opens there again. Newest first; a file at
 * its first page needs no entry.
 */
export interface ReadingPlace {
  path: string
  page: number
}

export const MAX_READING = 200

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

export function withReading(list: readonly ReadingPlace[], path: string, page: number): ReadingPlace[] {
  const rest = list.filter((r) => !same(r.path, path))
  return page > 0 ? [{ path, page }, ...rest].slice(0, MAX_READING) : rest
}

/** The page to open `path` at; the first when nothing is known or the file has fewer pages now. */
export function readingPage(list: readonly ReadingPlace[], path: string, pages: number): number {
  const page = list.find((r) => same(r.path, path))?.page ?? 0
  return page < pages ? page : 0
}

export function withoutReading(list: readonly ReadingPlace[], path?: string): ReadingPlace[] {
  return path ? list.filter((r) => !same(r.path, path)) : []
}
