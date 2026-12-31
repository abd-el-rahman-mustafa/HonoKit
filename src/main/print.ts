import { BrowserWindow, session } from 'electron'
import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { PrintOptions, PrinterInfo } from '@shared/ipc'
import { sheetLandscape } from '@shared/printlayout'
import { writeNew, writeStaged } from '../worker/staging'
import { printHtml } from './printhtml'

/**
 * Printing (docs/decisions.md §60). The chosen pages are rendered at print resolution by the
 * worker, laid out one per sheet in a hidden window that cannot reach the network, and sent to the
 * printer the person picked in HonoPDF's own dialog — Chromium cannot print a PDF from a hidden
 * window, but it prints pictures faithfully. "Microsoft Print to PDF" saves the pages as a PDF.
 */

export async function printers(): Promise<PrinterInfo[]> {
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true } })
  try {
    const list = await win.webContents.getPrintersAsync()
    return list.map((p) => ({ name: p.name, displayName: p.displayName || p.name, isDefault: !!(p as { isDefault?: boolean }).isDefault }))
  } finally {
    win.destroy()
  }
}

/**
 * Prints `render(folder)`'s pictures (one file per page, in order). `sizes` are the pages' sizes
 * in points as displayed (rotation applied).
 */
export async function printPages(options: PrintOptions, sizes: Array<[number, number]>, render: (folder: string, dpi: number) => Promise<string[]>, toFile?: string): Promise<void> {
  const folder = await mkdtemp(join(tmpdir(), 'hono-print-'))
  try {
    // 300 dpi is what office printers print text at; a long document, or small pages, need less.
    const dpi = options.pages.length > 40 || options.perSheet > 2 ? 200 : 300
    const files = await render(folder, dpi)
    const landscape = sheetLandscape(sizes, options.orientation, options.perSheet)
    const html = printHtml(options, sizes, files.map((f) => pathToFileURL(f).href))
    const page = join(folder, 'print.html')
    // In a fresh folder of our own; created exclusively all the same (§82).
    await writeNew(page, html)

    const offline = session.fromPartition('hono-print-offline')
    offline.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !/^(file|data|blob|about|devtools):/i.test(details.url) }))
    const win = new BrowserWindow({ show: false, webPreferences: { session: offline, sandbox: true, javascript: false } })
    try {
      await win.loadFile(page)
      // A check run (smoke mode) lays the job out the same way but writes it to a file: nothing is printed.
      if (toFile) {
        await writeStaged(toFile, await win.webContents.printToPDF({ landscape, printBackground: true, margins: { top: 0, bottom: 0, left: 0, right: 0 }, ...(options.paper !== 'default' ? { pageSize: options.paper } : {}) }))
        return
      }
      await new Promise<void>((resolve, reject) => {
        win.webContents.print(
          {
            // Windows' own dialog when asked (the printer chosen here is preselected), otherwise straight to the printer.
            silent: !options.system,
            deviceName: options.printer,
            ...(options.paper !== 'default' ? { pageSize: options.paper } : {}),
            copies: options.copies,
            collate: true,
            color: !options.grayscale,
            landscape,
            printBackground: true,
            margins: { marginType: 'none' },
            duplexMode: options.duplex
          },
          (ok, reason) => (ok ? resolve() : reject(new Error(/cancel/i.test(reason) ? 'cancelled' : reason || 'The printer did not accept the job.')))
        )
      })
    } finally {
      win.destroy()
    }
  } finally {
    await rm(folder, { recursive: true, force: true }).catch(() => undefined)
  }
}

/**
 * The printer's own preferences window, as the Properties button of a Windows print dialog opens
 * (paper source, quality, finishing — whatever its driver offers). Chosen there, they become that
 * printer's defaults, which HonoPDF's jobs then use.
 */
export function printerPreferences(name: string): Promise<void> {
  return new Promise((resolve) => {
    execFile('rundll32.exe', ['printui.dll,PrintUIEntry', '/e', '/n', name], { windowsHide: false }, () => resolve())
  })
}
