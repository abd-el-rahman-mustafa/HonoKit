import { PDFDocument, rgb } from 'pdf-lib'
import { expect, it } from 'vitest'
import { onlyPaper } from '@engine/blankpages'
import { Sessions } from '../src/worker/sessions'

/** Which pages count as blank (docs/decisions.md §163): in doubt, none. */

it('finds pages with nothing on them, and no others', async () => {
  const pdf = await PDFDocument.create()
  const page = (draw?: (p: ReturnType<typeof pdf.addPage>) => void): void => {
    const p = pdf.addPage([595, 842])
    draw?.(p)
  }
  page()
  page((p) => p.drawText('words', { x: 50, y: 700 }))
  // Only a page number, small and grey.
  page((p) => p.drawText('7', { x: 297, y: 30, size: 7, color: rgb(0.5, 0.5, 0.5) }))
  page((p) => p.drawLine({ start: { x: 100, y: 400 }, end: { x: 400, y: 400 }, thickness: 0.5 }))
  // Yellowish paper; a dark divider; words in white, which nobody sees but which are there.
  page((p) => p.drawRectangle({ x: 0, y: 0, width: 595, height: 842, color: rgb(0.96, 0.94, 0.86) }))
  page((p) => p.drawRectangle({ x: 0, y: 0, width: 595, height: 842, color: rgb(0.1, 0.2, 0.5) }))
  page((p) => p.drawText('hidden', { x: 50, y: 700, color: rgb(1, 1, 1) }))
  page((p) => pdf.getForm().createTextField('name').addToPage(p, { x: 50, y: 500, width: 100, height: 20, borderWidth: 0 }))
  page()
  const sessions = new Sessions()
  const { id } = sessions.openBytes('a.pdf', new Uint8Array(await pdf.save()))
  expect(await sessions.blankPages(id)).toEqual([0, 4, 8])
  sessions.closeAll()
})

it('takes dust and a scanner\'s shadow for paper, a full stop for a mark', () => {
  const width = 800
  const height = 1100
  const scan = (dark: Array<[number, number, number]>): Uint8Array => {
    const px = new Uint8Array(width * height * 3)
    for (let i = 0; i < px.length; i++) px[i] = 236 + ((i * 7919) % 9)
    for (const [x, y, size] of dark) for (let dy = 0; dy < size; dy++) for (let dx = 0; dx < size; dx++) px.fill(40, ((y + dy) * width + x + dx) * 3, ((y + dy) * width + x + dx) * 3 + 3)
    return px
  }
  const blank = (dark: Array<[number, number, number]>): boolean => onlyPaper(scan(dark), width, height, width * 3)
  expect(blank([])).toBe(true)
  expect(blank([[200, 300, 2], [500, 800, 1], [2, 500, 12]])).toBe(true)
  expect(blank([[400, 500, 3]])).toBe(false)
})
