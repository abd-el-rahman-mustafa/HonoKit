import { deflateSync, crc32 } from 'node:zlib'
import sharp from 'sharp'
import { describe, expect, it } from 'vitest'
import { imagesToPdf } from '@engine/images'
import { claimsTooMuch } from '@engine/openpicture'
import { loadUpright } from '@engine/scan'

/** A tiny PNG that declares a huge picture is refused before memory is taken for it. */

function chunk(name: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(name), data])
  const out = Buffer.alloc(body.length + 8)
  out.writeUInt32BE(data.length, 0)
  body.copy(out, 4)
  out.writeUInt32BE(crc32(body), body.length + 4)
  return out
}

function png(width: number, height: number): Uint8Array {
  const head = Buffer.alloc(13)
  head.writeUInt32BE(width, 0)
  head.writeUInt32BE(height, 4)
  head[8] = 8
  head[9] = 6
  return new Uint8Array(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', head), chunk('IDAT', deflateSync(Buffer.alloc(100))), chunk('IEND', Buffer.alloc(0))]))
}

const options = { paper: 'fit', margin: 0, autoOrientation: false } as const

describe('a PNG that declares more than it holds', () => {
  it('is refused, whatever size it claims', () => {
    for (const [w, h] of [[4000, 4000], [20000, 20000], [2 ** 30, 2 ** 30]] as const) {
      expect(() => imagesToPdf([png(w, h)], options), `${w} x ${h}`).toThrow(/could not be read/)
      expect(() => loadUpright(png(w, h))).toThrow(/could not be read/)
    }
  })

  it('does not stop real pictures, even a large blank one', async () => {
    const blank = new Uint8Array(await sharp({ create: { width: 6000, height: 6000, channels: 4, background: '#fff' } }).png({ compressionLevel: 9 }).toBuffer())
    expect(claimsTooMuch(blank)).toBe(false)
    const small = new Uint8Array(await sharp({ create: { width: 40, height: 30, channels: 3, background: '#c00' } }).png().toBuffer())
    expect(imagesToPdf([small], options).length).toBeGreaterThan(100)
  })
})
