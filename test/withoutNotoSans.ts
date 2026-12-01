import { PdfError } from '@engine/errors'
import type * as SystemFonts from '@engine/systemFonts'

/**
 * The installed fonts with Noto Sans left out (decisions §131): tests that embed Noto Sans as a
 * stand-in for "a font this PC does not have" passed until Windows installed Noto Sans, then four
 * failed on every run. Used as a vi.mock factory, so those tests see the PC they were written for:
 *
 *   vi.mock('@engine/systemFonts', async (real) => (await import('./withoutNotoSans')).withoutNotoSans(await real()))
 */
export function withoutNotoSans(real: typeof SystemFonts): typeof SystemFonts {
  const hidden = (family: string): boolean => /^noto sans$/i.test(family.trim())
  return {
    ...real,
    systemFonts: () => new Map([...real.systemFonts()].filter(([family]) => !hidden(family))),
    systemFontFamilies: () => real.systemFontFamilies().filter((family) => !hidden(family)),
    systemFontBytes: (family, bold, italic) => {
      if (hidden(family)) throw new PdfError('unsupported', `The font “${family}” is not installed on this computer.`)
      return real.systemFontBytes(family, bold, italic)
    }
  }
}
