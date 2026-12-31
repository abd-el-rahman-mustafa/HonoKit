import type { PrintOptions } from '@shared/ipc'
import { grid, mm, sheetLandscape, sheets } from '@shared/printlayout'

/**
 * The pages' pictures (`hrefs`, in the order to print) laid out on sheets, as the dialog's preview
 * shows them: from right to left in the Arabic interface (docs/decisions.md §160).
 */
export function printHtml(options: Pick<PrintOptions, 'fit' | 'scale' | 'perSheet' | 'orientation' | 'grayscale' | 'rtl'>, sizes: Array<[number, number]>, hrefs: string[]): string {
  const landscape = sheetLandscape(sizes, options.orientation, options.perSheet)
  const [cols, rows] = grid(options.perSheet, landscape)
  // Fit fills the page's place; the others keep the page's real size (scaled), never larger than its place.
  const factor = options.fit === 'custom' ? options.scale / 100 : 1
  const img = (file: string, [w, h]: [number, number]): string => {
    const size = options.fit === 'fit' ? '' : `width:${(mm(w) * factor).toFixed(2)}mm;height:${(mm(h) * factor).toFixed(2)}mm;`
    const cls = options.fit === 'actual' || options.fit === 'custom' ? 'real' : options.fit
    return `<img class="${cls}" style="${size}" src="${file}">`
  }
  const body = sheets(hrefs.length, options.perSheet)
    .map((list) => `<div class="sheet"${options.rtl ? ' dir="rtl"' : ''}>${list.map((i) => `<div class="cell">${img(hrefs[i]!, sizes[i] ?? [612, 792])}</div>`).join('')}</div>`)
    .join('\n')
  return `<!doctype html><html><head><meta charset="utf-8"><style>
@page { margin: 0 }
html, body { margin: 0; padding: 0; background: #fff }
.sheet { width: 100vw; height: 100vh; display: grid; grid-template-columns: repeat(${cols}, 1fr); grid-template-rows: repeat(${rows}, 1fr); gap: ${options.perSheet > 1 ? '4mm' : '0'}; padding: ${options.perSheet > 1 ? '6mm' : '0'}; box-sizing: border-box; overflow: hidden; break-after: page }
.sheet:last-child { break-after: auto }
.cell { display: flex; align-items: center; justify-content: center; overflow: hidden; min-width: 0; min-height: 0 }
img.fit { width: 100%; height: 100%; object-fit: contain }
img.shrink { max-width: 100%; max-height: 100%; object-fit: contain }
${options.grayscale ? 'img { filter: grayscale(1) }' : ''}
</style></head><body>${body}</body></html>`
}
