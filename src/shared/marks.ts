import type { MarkupInfo } from './ipc'

/** The highlights, underlines and strike-throughs that lie on the same text (docs/decisions.md §165). */

type Box = [number, number, number, number]

/** Whether two stretches of text are on one line and share some of it (not two lines that touch). */
export function overlap(a: Box, b: Box): boolean {
  const w = Math.min(a[2], b[2]) - Math.max(a[0], b[0])
  const h = Math.min(a[3], b[3]) - Math.max(a[1], b[1])
  return w > 1 && h > Math.min(a[3] - a[1], b[3] - b[1]) * 0.5
}

/** The marks on the text at a point, the topmost first. */
export const marksAt = (marks: MarkupInfo[], [x, y]: [number, number]): MarkupInfo[] =>
  marks.filter((m) => m.lines?.some((l) => x >= l[0] && x <= l[2] && y >= l[1] && y <= l[3])).reverse()

/** A mark with those that share some of its text, the topmost first. */
export const marksWith = (marks: MarkupInfo[], mark: MarkupInfo): MarkupInfo[] =>
  marks.filter((m) => m.index === mark.index || m.lines?.some((l) => mark.lines?.some((k) => overlap(l, k)))).reverse()
