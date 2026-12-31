import { free, mupdf, type PdfDoc } from './mupdf'
import { countLetters, extractLines } from './text'

/** Fine enough for a full stop to be more than a speck, coarse enough for a long scan to go quickly. */
const DPI = 100
/** How much darker or lighter than the paper something must be to count. */
const MARK = 40
/** A mark of fewer pixels is dust from the scanner's glass. */
const SPECK = 8
/** The edges of a scan carry its shadow. */
const EDGE = 0.03

/**
 * Whether a page has nothing on it: no words, form fields or comments, and nothing drawn but paper
 * (docs/decisions.md §163). A scanned sheet may be yellowish and have a few specks of dust. In doubt it is not blank: the answer
 * is used to choose pages to delete. A page of one dark or strong colour is a divider, not paper.
 */
export function isBlankPage(doc: PdfDoc, index: number): boolean {
  if (countLetters(extractLines(doc, index)) > 0) return false
  const page = doc.loadPage(index) as mupdf.PDFPage
  try {
    if (page.getWidgets().length > 0 || page.getAnnotations().length > 0) return false
    const b = page.getBounds()
    const scale = Math.min(DPI / 72, 1600 / Math.max(b[2] - b[0], b[3] - b[1]))
    const pixmap = page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false, true)
    try {
      return onlyPaper(pixmap.getPixels(), pixmap.getWidth(), pixmap.getHeight(), pixmap.getStride())
    } finally {
      free(pixmap)
    }
  } finally {
    free(page)
  }
}

/** Whether RGB pixels show paper and nothing on it. */
export function onlyPaper(px: Uint8Array | Uint8ClampedArray, width: number, height: number, stride: number): boolean {
  const paper = [0, 1, 2].map((c) => middle(px, width, height, stride, c))
  // Paper is light and hardly coloured.
  if (Math.min(...paper) < 170 || Math.max(...paper) - Math.min(...paper) > 60) return false
  const x0 = Math.round(width * EDGE)
  const y0 = Math.round(height * EDGE)
  const marked = new Uint8Array(width * height)
  for (let y = y0; y < height - y0; y++)
    for (let x = x0; x < width - x0; x++) {
      const at = y * stride + x * 3
      if (Math.abs(px[at]! - paper[0]!) > MARK || Math.abs(px[at + 1]! - paper[1]!) > MARK || Math.abs(px[at + 2]! - paper[2]!) > MARK) marked[y * width + x] = 1
    }
  const todo: number[] = []
  for (let start = 0; start < marked.length; start++) {
    if (!marked[start]) continue
    marked[start] = 0
    todo.push(start)
    let size = 0
    while (todo.length) {
      const at = todo.pop()!
      if (++size >= SPECK) return false
      const x = at % width
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const next = at + dy * width + dx
          if (x + dx < 0 || x + dx >= width || !marked[next]) continue
          marked[next] = 0
          todo.push(next)
        }
    }
  }
  return true
}

/** The middle value of one colour over the page: the paper's, as long as less than half is printed. */
function middle(px: Uint8Array | Uint8ClampedArray, width: number, height: number, stride: number, channel: number): number {
  const seen = new Uint32Array(256)
  for (let y = 0; y < height; y += 2) for (let x = 0; x < width; x += 2) seen[px[y * stride + x * 3 + channel]!]!++
  const half = (Math.ceil(height / 2) * Math.ceil(width / 2)) / 2
  let total = 0
  for (let v = 0; v < 256; v++) if ((total += seen[v]!) >= half) return v
  return 255
}
