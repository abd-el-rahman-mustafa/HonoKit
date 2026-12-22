import { existsSync } from 'node:fs'
import { join } from 'node:path'

/** A path in `folder` that does not exist yet: "report.pdf", then "report (2).pdf"… (`ext` with its dot). */
export function freeName(folder: string, stem: string, ext: string): string {
  let path = join(folder, `${stem}${ext}`)
  for (let n = 2; existsSync(path); n++) path = join(folder, `${stem} (${n})${ext}`)
  return path
}
