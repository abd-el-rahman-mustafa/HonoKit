import type { RgbaImage } from './engine'

/** A stretch of a line, in pixels of the line picture (or points, once converted). */
export interface Span {
  left: number
  right: number
}

/** Whether each column of a line picture holds ink (dark against light: Otsu's threshold over the grey levels). */
export function inkColumns(line: RgbaImage): boolean[] {
  const { data, width, height } = line
  const grey = new Uint8Array(width * height)
  const histogram = new Array<number>(256).fill(0)
  for (let i = 0; i < width * height; i++) {
    const g = (data[i * 4]! * 299 + data[i * 4 + 1]! * 587 + data[i * 4 + 2]! * 114) / 1000
    grey[i] = g
    histogram[grey[i]!]!++
  }
  const total = width * height
  let sum = 0
  for (let g = 0; g < 256; g++) sum += g * histogram[g]!
  let below = 0
  let belowSum = 0
  let best = 0
  let threshold = 128
  for (let g = 0; g < 256; g++) {
    below += histogram[g]!
    if (below === 0) continue
    const above = total - below
    if (above === 0) break
    belowSum += g * histogram[g]!
    const between = below * above * (belowSum / below - (sum - belowSum) / above) ** 2
    if (between > best) {
      best = between
      threshold = g
    }
  }
  // A column has ink when a few of its pixels are dark (a speck of dust is not a letter).
  const least = Math.max(1, Math.round(height * 0.04))
  const inked: boolean[] = []
  for (let x = 0; x < width; x++) {
    let dark = 0
    for (let y = 0; y < height; y++) if (grey[y * width + x]! <= threshold) dark++
    inked.push(dark >= least)
  }
  return inked
}

/** The stretches of ink along a line, left to right, parted by gaps of at least `gap` pixels. */
export function inkSpans(line: RgbaImage, gap: number): Span[] {
  const spans: Span[] = []
  for (const [x, inked] of inkColumns(line).entries()) {
    if (!inked) continue
    const last = spans[spans.length - 1]
    if (last && x - last.right < gap) last.right = x + 1
    else spans.push({ left: x, right: x + 1 })
  }
  return spans
}
