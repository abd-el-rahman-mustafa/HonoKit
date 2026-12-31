import { expect, it } from 'vitest'
import type { MarkupInfo } from '@shared/ipc'
import { marksAt, marksWith } from '@shared/marks'

/** Every mark on the same text is offered, not only the topmost (docs/decisions.md §165). */

const mark = (index: number, kind: MarkupInfo['kind'], ...lines: Array<[number, number, number, number]>): MarkupInfo =>
  ({ index, kind, box: lines[0] ?? [0, 0, 500, 500], colour: '#fdba74', movable: false, text: '', author: '', modified: 0, id: index, ...(kind === 'rect' ? {} : { lines }) })

const highlight = mark(0, 'highlight', [50, 100, 300, 115], [50, 118, 200, 133])
const shape = mark(1, 'rect')
const underline = mark(2, 'underline', [50, 100, 150, 115])
const nextLine = mark(3, 'strikeout', [50, 114, 300, 129])
const all = [highlight, shape, underline, nextLine]

it('finds the marks at a point, the topmost first, and no shapes', () => {
  expect(marksAt(all, [100, 107])).toEqual([underline, highlight])
  expect(marksAt(all, [250, 107])).toEqual([highlight])
  expect(marksAt(all, [400, 107])).toEqual([])
})

it('finds the marks that share some text with one, not those of a line that only touches', () => {
  expect(marksWith(all, underline)).toEqual([underline, highlight])
  expect(marksWith([highlight, mark(4, 'underline', [300, 100, 400, 115])], highlight)).toEqual([highlight])
})
