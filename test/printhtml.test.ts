import { describe, expect, it } from 'vitest'
import { printHtml } from '../src/main/printhtml'

/** The printed sheet runs the way the dialog's preview does (docs/decisions.md §160). */

const options = { fit: 'fit', scale: 100, perSheet: 4, orientation: 'auto', grayscale: false, rtl: false } as const
const sizes: Array<[number, number]> = Array.from({ length: 6 }, () => [595, 842])
const hrefs = sizes.map((_, i) => `file:///p${i + 1}.jpg`)
const sheetTags = (html: string): string[] => html.match(/<div class="sheet"[^>]*>/g) ?? []

describe('the printed sheets', () => {
  it('run from right to left when the preview does, and from left to right otherwise', () => {
    expect(sheetTags(printHtml({ ...options, rtl: true }, sizes, hrefs))).toEqual(['<div class="sheet" dir="rtl">', '<div class="sheet" dir="rtl">'])
    expect(sheetTags(printHtml(options, sizes, hrefs))).toEqual(['<div class="sheet">', '<div class="sheet">'])
  })

  it('hold the pages in the order to print, each in its place', () => {
    for (const rtl of [true, false]) {
      const html = printHtml({ ...options, rtl }, sizes, hrefs)
      expect(html.split('<div class="sheet"').slice(1).map((s) => s.match(/p\d/g))).toEqual([['p1', 'p2', 'p3', 'p4'], ['p5', 'p6']])
      expect(html).toContain('grid-template-columns: repeat(2, 1fr); grid-template-rows: repeat(2, 1fr)')
    }
    expect(printHtml({ ...options, perSheet: 1, fit: 'custom', scale: 50 }, sizes.slice(0, 1), hrefs)).toContain('class="real" style="width:104.95mm;height:148.52mm;"')
  })
})
