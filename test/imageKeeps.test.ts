import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ColorSpace, ImageMagick, MagickFormat, MagickReadSettings } from '@imagemagick/magick-wasm'
import { PDFDocument } from 'pdf-lib'
import sharp, { type Sharp } from 'sharp'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { withoutDetails } from '@engine/img/details'
import { magickDecode, startMagick } from '@engine/img/magick'
import { encode, openBytes } from '@engine/img/picture'
import { readMetadata, runImageJob } from '@engine/img/tools'
import { type FormatId } from '@shared/imageFormats'
import { type ImageFileInfo, type ImageJob } from '@shared/imageOps'
import { imageRun } from '../src/worker/images'

// The options' module opens the window's store, which asks the window what it is opening.
vi.hoisted(() => Object.assign(globalThis, { window: { api: { opening: null } } }))
// Loaded by a path held in a variable: this project's type check does not cover the window's code.
type Options = Record<string, unknown>
type ImageToolId = string
const OPTIONS = '../src/renderer/src/tools/ImageOptions.tsx'
const { cardNotes, defaultOptions, jobFor } = (await import(/* @vite-ignore */ OPTIONS)) as {
  cardNotes(tool: ImageToolId, o: Options, card: unknown, t: unknown): Array<{ text: string; warn: boolean }>
  defaultOptions(tool: ImageToolId): Options
  jobFor(tool: ImageToolId, o: Options, card: unknown): ImageJob
}

/** What the everyday image tools must not lose in silence: print size, pages, privacy, colours. */
const folder = mkdtempSync(join(tmpdir(), 'honokit-keeps-'))
afterAll(() => rmSync(folder, { recursive: true, force: true }))

const W = 320
const H = 240
/** Noise compresses like a photo. */
function scene(): Sharp {
  const noise = Buffer.alloc(W * H * 3)
  for (let i = 0; i < noise.length; i++) noise[i] = (i * 2654435761) >>> 24
  return sharp(noise, { raw: { width: W, height: H, channels: 3 } })
}
const SECRET = { IFD0: { Make: 'TestCam', Artist: 'Somebody' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '10/1 30/1 0/1', GPSLongitudeRef: 'E', GPSLongitude: '20/1 15/1 0/1' } }
const pixels = (b: Buffer): Promise<Buffer> => sharp(b, { autoOrient: true, animated: true }).raw().toBuffer()
const densityOf = async (b: Buffer): Promise<number | null> => (await openBytes(b, 'x')).density

let n = 0
function save(name: string, data: Uint8Array): string {
  const path = join(folder, `${++n}-${name}`)
  writeFileSync(path, data)
  return path
}
const base = (): string => join(folder, `${++n}-result`)

/** The parts of a JPG a camera or an editor adds: a comment, credits, a second picture after the end. */
function withExtras(jpg: Buffer): Buffer {
  const segment = (marker: number, body: string): Buffer => {
    const data = Buffer.from(body, 'latin1')
    return Buffer.concat([Buffer.from([0xff, marker, (data.length + 2) >> 8, (data.length + 2) & 255]), data])
  }
  return Buffer.concat([jpg.subarray(0, 2), segment(0xfe, 'Secret comment'), segment(0xed, 'Photoshop 3.0\0Secret credit'), jpg.subarray(2), Buffer.from('Secret trailer')])
}

describe('print resolution', () => {
  const jobs: Array<[string, ImageJob]> = [
    ['compress', { output: { format: 'same', quality: 60, neverLarger: true } }],
    ['compress to a size', { output: { format: 'same', targetBytes: 30_000, neverLarger: true } }],
    ['resize', { resize: { by: 'percent', percent: 50 }, output: { format: 'same', quality: 90 } }],
    ['resize to a file size', { output: { format: 'same', quality: 92, targetBytes: 12_000, shrinkToTarget: true, neverLarger: true } }],
    ['crop', { crop: { by: 'ratio', ratio: 1, position: 'centre' }, output: { format: 'same', quality: 92 } }],
    ['rotate', { rotate: { angle: 90, flipH: false, flipV: false }, output: { format: 'same', quality: 92 } }],
    ['remove the metadata', { output: { format: 'same', quality: 95, keepMetadata: false, detailsOnly: true } }],
    ['convert, keeping details', { output: { format: 'jpg', quality: 85, keepMetadata: true } }]
  ]
  const sources: Array<[string, () => Promise<Buffer>]> = [
    ['jpg', () => scene().withDensity(300).jpeg({ quality: 95 }).toBuffer()],
    ['png', () => scene().withDensity(300).png().toBuffer()],
    ['webp', () => scene().withDensity(300).webp({ quality: 95 }).toBuffer()],
    ['tif', () => scene().tiff({ xres: 300 / 25.4, yres: 300 / 25.4 }).toBuffer()]
  ]
  for (const [ext, make] of sources)
    it(`stays 300 dpi through every tool (${ext})`, async () => {
      const path = save(`photo.${ext}`, await make())
      expect(await densityOf(readFileSync(path))).toBe(300)
      for (const [name, job] of jobs) {
        const r = await imageRun(path, job, base())
        expect(await densityOf(readFileSync(r.path)), name).toBe(300)
      }
    })

  it('is written in every format that can store it, details kept or not', async () => {
    const path = save('photo.jpg', await scene().withExif(SECRET).withDensity(300).jpeg().toBuffer())
    for (const format of ['jpg', 'png', 'webp', 'avif', 'tiff', 'apng', 'bmp', 'psd', 'pcx'] as FormatId[])
      for (const keepMetadata of [false, true]) {
        const out = await runImageJob(path, { output: { format, keepMetadata } })
        expect((await openBytes(out.data, `x.${out.ext}`)).density, `${format} ${keepMetadata}`).toBe(300)
        if (!keepMetadata) expect(out.data.includes('TestCam'), format).toBe(false)
      }
    const pdf = await PDFDocument.load((await runImageJob(path, { output: { format: 'pdf' } })).data)
    expect(pdf.getPage(0).getWidth()).toBeCloseTo((W * 72) / 300, 1)
  })

  it('is read from formats decoded elsewhere, in dots per centimetre too', async () => {
    const jpg = await scene().withDensity(300).jpeg().toBuffer()
    for (const format of ['bmp', 'psd'] as FormatId[]) {
      const made = await encode(sharp(jpg), { format, density: 300 })
      const out = await runImageJob(save(`x.${format}`, made.data), { output: { format: 'jpg' } })
      expect(await densityOf(out.data), format).toBe(300)
    }
  })

  it('a JPG needs no EXIF block for it, and a picture without one gets none', async () => {
    const out = await runImageJob(save('a.jpg', await scene().withDensity(300).jpeg().toBuffer()), { resize: { by: 'percent', percent: 50 }, output: { format: 'same' } })
    expect((await sharp(out.data).metadata()).exif).toBeUndefined()
    const none = save('none.jpg', await scene().jpeg().toBuffer())
    for (const format of ['jpg', 'webp', 'tiff', 'bmp'] as FormatId[]) {
      const plain = await runImageJob(none, { resize: { by: 'percent', percent: 50 }, output: { format } })
      expect((await openBytes(plain.data, `x.${plain.ext}`)).density, format).toBeNull()
      expect(plain.data.includes('JFIF')).toBe(false)
    }
  })
})

describe('removing details without encoding again', () => {
  it('a JPG keeps its picture data, colour profile, orientation and resolution, and loses the rest', async () => {
    const source = withExtras(await scene().withIccProfile('p3').withExif({ ...SECRET, IFD0: { ...SECRET.IFD0, Orientation: '6' } }).withMetadata({ orientation: 6, density: 240, icc: 'p3', exif: SECRET }).jpeg({ progressive: true }).toBuffer())
    const path = save('photo.jpg', source)
    expect((await readMetadata(path)).location).not.toBeNull()
    const out = await runImageJob(path, jobFor('imgInfo', defaultOptions('imgInfo'), { info: {} } as never))
    expect(out.data.length).toBeLessThan(source.length)
    for (const secret of ['TestCam', 'Somebody', 'Secret']) expect(out.data.includes(secret), secret).toBe(false)
    const [before, after] = [await sharp(source).metadata(), await sharp(out.data).metadata()]
    expect(after.icc!.equals(before.icc!)).toBe(true)
    expect([after.orientation, after.density, after.isProgressive]).toEqual([6, 240, true])
    expect((await pixels(out.data)).equals(await pixels(source))).toBe(true)
    expect([out.width, out.height]).toEqual([H, W])
    const clean = save('clean.jpg', out.data)
    const meta = await readMetadata(clean)
    expect(meta.location).toBeNull()
    expect(meta.groups.map((g) => g.name).filter((g) => !['IFD0', 'ICC', 'JFIF'].includes(g))).toEqual([])
    // Done twice, nothing more to remove.
    expect(withoutDetails('jpg', out.data)!.equals(out.data)).toBe(true)
  })

  it('a JFIF heading loses its thumbnail, keeps its resolution, and is not added to a JPG without one', async () => {
    const jpg = await scene().jpeg().toBuffer()
    const thumbnail = Buffer.concat([Buffer.from([0xff, 0xe0, 0, 19, 0x4a, 0x46, 0x49, 0x46, 0, 1, 2, 2, 0, 118, 0, 118, 1, 1]), Buffer.from([9, 9, 9])])
    const source = Buffer.concat([jpg.subarray(0, 2), thumbnail, jpg.subarray(2)])
    const out = withoutDetails('jpg', source)!
    expect(out.length).toBe(source.length - 3)
    expect(await densityOf(out)).toBe(300)
    expect((await pixels(out)).equals(await pixels(jpg))).toBe(true)
    const bare = await scene().withExif(SECRET).withDensity(300).jpeg().toBuffer()
    const cleaned = withoutDetails('jpg', bare)!
    expect(cleaned.includes('JFIF')).toBe(false)
    expect(await densityOf(cleaned)).toBe(300)
  })

  it('a JPG that is cut short still opens; a broken one is left to the encoder', async () => {
    const jpg = await scene().withExif(SECRET).jpeg().toBuffer()
    const cut = withoutDetails('jpg', jpg.subarray(0, jpg.length - 500))!
    expect(cut.includes('TestCam')).toBe(false)
    expect((await sharp(cut, { failOn: 'none' }).metadata()).width).toBe(W)
    expect(withoutDetails('jpg', jpg.subarray(0, 60))).toBeNull()
  })

  it('PNG, WebP and GIF keep every pixel and frame', async () => {
    const png = await scene().withMetadata({ orientation: 6, density: 300, exif: SECRET }).png().toBuffer()
    const still = await scene().withMetadata({ orientation: 6, density: 300, exif: SECRET }).webp({ quality: 80 }).toBuffer()
    const frames = await Promise.all(['#e11d48', '#16a34a', '#1473e6'].map((c) => sharp({ create: { width: 60, height: 40, channels: 4, background: c } }).png().toBuffer()))
    const moving = await sharp(frames, { join: { animated: true } }).withExif(SECRET).webp({ delay: [300, 300, 300] }).toBuffer()
    for (const [id, b] of [['png', png], ['webp', still], ['webp', moving]] as Array<[FormatId, Buffer]>) {
      const out = withoutDetails(id, b)!
      expect(b.includes('TestCam')).toBe(true)
      expect(out.includes('TestCam')).toBe(false)
      expect((await pixels(out)).equals(await pixels(b))).toBe(true)
      const [x, y] = [await sharp(b).metadata(), await sharp(out).metadata()]
      expect([y.orientation ?? 1, y.pages, y.delay]).toEqual([x.orientation ?? 1, x.pages, x.delay])
      expect(await densityOf(out)).toBe(await densityOf(b))
    }
    const gif = await sharp(frames, { join: { animated: true } }).gif({ delay: [300, 300, 300], loop: 0 }).toBuffer()
    const comment = Buffer.concat([Buffer.from([0x21, 0xfe, 6]), Buffer.from('Secret'), Buffer.from([0])])
    const out = withoutDetails('gif', Buffer.concat([gif.subarray(0, -1), comment, gif.subarray(-1)]))!
    expect(out.equals(gif)).toBe(true)
  })
})

describe('Compress: a picture that cannot get smaller', () => {
  const again = (keepMetadata: boolean): ImageJob => ({ output: { format: 'same', quality: 95, keepMetadata, neverLarger: true, keepAnimation: true } })

  it('is kept without its details, or whole when they are wanted', async () => {
    for (const [ext, make] of [
      ['jpg', () => scene().withExif(SECRET).withDensity(300).jpeg({ quality: 30, mozjpeg: true }).toBuffer()],
      ['webp', () => scene().withExif(SECRET).withDensity(300).webp({ quality: 20 }).toBuffer()]
    ] as Array<[string, () => Promise<Buffer>]>) {
      const source = await make()
      const path = save(`small.${ext}`, source)
      const clean = await imageRun(path, again(false), base())
      expect([clean.unchanged, clean.cleaned]).toEqual([true, true])
      const data = readFileSync(clean.path)
      expect(data.includes('TestCam')).toBe(false)
      expect((await readMetadata(clean.path)).location).toBeNull()
      expect(clean.size).toBe(data.length)
      expect((await pixels(data)).equals(await pixels(source))).toBe(true)
      const whole = await imageRun(path, again(true), base())
      expect([whole.unchanged, whole.cleaned]).toEqual([true, false])
      expect(readFileSync(whole.path).equals(source)).toBe(true)
    }
  })

  it('is kept byte for byte when it holds no details', async () => {
    const source = await scene().jpeg({ quality: 30, mozjpeg: true }).toBuffer()
    const r = await imageRun(save('plain.jpg', source), again(false), base())
    expect([r.unchanged, r.cleaned]).toEqual([true, false])
    expect(readFileSync(r.path).equals(source)).toBe(true)
  })

  it('is encoded again when its format gives no other way to remove them', async () => {
    const xmp = '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/" dc:creator="Somebody"/></rdf:RDF></x:xmpmeta>'
    const source = await scene().withXmp(xmp).avif({ quality: 20 }).toBuffer()
    expect(source.includes('Somebody')).toBe(true)
    const r = await imageRun(save('small.avif', source), again(false), base())
    expect(r.unchanged).toBeUndefined()
    expect(readFileSync(r.path).includes('Somebody')).toBe(false)
  })

  it('a file of another format under a .jpg name is not copied as a JPG', async () => {
    const r = await imageRun(save('really.jpg', await scene().webp({ quality: 10 }).toBuffer()), { output: { format: 'jpg', quality: 95, neverLarger: true } }, base())
    expect((await openBytes(readFileSync(r.path), 'x.jpg')).format).toBe('jpg')
  })
})

describe('notes on the cards', () => {
  const t = ((key: string) => key) as never
  const info = (format: FormatId, frames: number): ImageFileInfo => ({ path: 'x', name: 'x', format, size: 1e6, width: 400, height: 300, frames, hasAlpha: false, density: null, preview: '' })
  const notes = (tool: ImageToolId, i: ImageFileInfo): string[] => cardNotes(tool, defaultOptions(tool), { key: '1', path: 'x', name: 'x', rotate: 0, status: 'idle', info: i } as never, t).map((x) => x.text)
  const first = (tool: ImageToolId, i: ImageFileInfo): string | undefined => notes(tool, i).find((x) => x.includes('first'))
  const TOOLS: ImageToolId[] = ['imgCompress', 'imgResize', 'imgCrop', 'imgRotate', 'imgConvert', 'imgToJpg', 'imgUpscale', 'imgRemoveBg', 'imgBlur', 'imgWatermark', 'imgInfo']

  it('say that only the first page of a TIFF or a PDF is used, in every tool', () => {
    for (const tool of TOOLS)
      for (const format of ['tiff', 'pdf'] as FormatId[]) {
        expect(first(tool, info(format, 3)), `${tool} ${format}`).toBe('img.note.firstPage')
        expect(first(tool, info(format, 1)), `${tool} ${format}`).toBeUndefined()
      }
  })

  it('say when an animation becomes a still, and only then', () => {
    const still: ImageToolId[] = ['imgConvert', 'imgToJpg', 'imgUpscale', 'imgRemoveBg', 'imgBlur', 'imgIcon']
    for (const tool of still) expect(first(tool, info('gif', 3)), tool).toBe('img.note.firstFrame')
    for (const tool of [...TOOLS.filter((x) => !still.includes(x)), 'imgGif', 'imgFrames'] as ImageToolId[]) expect(first(tool, info('gif', 3)), tool).toBeUndefined()
  })

  it('match what the engine does', async () => {
    const frames = await Promise.all(['#e11d48', '#16a34a'].map((c) => sharp({ create: { width: 60, height: 40, channels: 3, background: c } }).png().toBuffer()))
    const tiff = save('scan.tif', await sharp(frames, { join: { animated: true } }).tiff().toBuffer())
    const gif = save('moving.gif', await sharp(frames, { join: { animated: true } }).gif({ delay: [200, 200] }).toBuffer())
    for (const [path, format] of [[tiff, 'tiff'], [gif, 'gif']] as Array<[string, FormatId]>)
      for (const tool of ['imgCompress', 'imgCrop', 'imgRotate', 'imgConvert', 'imgInfo'] as ImageToolId[]) {
        const i = { ...info(format, 2), width: 60, height: 40 }
        const out = await runImageJob(path, jobFor(tool, defaultOptions(tool), { rotate: 90, info: i } as never))
        expect(out.frames === 1, `${tool} ${format}`).toBe(first(tool, i) !== undefined)
      }
  })
})

describe('Icon maker', () => {
  it('writes a cursor at 32 px', async () => {
    const job = jobFor('imgIcon', { ...defaultOptions('imgIcon'), iconFormat: 'cur' }, { info: {} } as never)
    const r = await imageRun(save('logo.png', await scene().png().toBuffer()), job, base())
    const file = readFileSync(r.path)
    expect(existsSync(r.path) && r.path.endsWith('.cur')).toBe(true)
    // One picture in the file, 32 × 32.
    expect([file.readUInt16LE(2), file.readUInt16LE(4), file[6], file[7]]).toEqual([2, 1, 32, 32])
  })
})

describe('colours of files ImageMagick reads', () => {
  const near = (a: Uint8Array, b: ArrayLike<number>, within = 3): void => {
    for (let i = 0; i < 3; i++) expect(Math.abs(a[i]! - b[i]!), `${[...a.slice(0, 3)]} / ${Array.from(b).slice(0, 3)}`).toBeLessThanOrEqual(within)
  }
  /** One colour stored as it is, tagged with a profile. */
  async function tagged(format: MagickFormat, profile: 'p3' | 'cmyk'): Promise<Uint8Array> {
    await startMagick()
    const icc = (await sharp(await scene().withIccProfile(profile).jpeg().toBuffer()).metadata()).icc!
    const flat = await sharp({ create: { width: 16, height: 16, channels: 4, background: '#c83c3c' } }).raw().toBuffer()
    return ImageMagick.read(flat, new MagickReadSettings({ format: MagickFormat.Rgba, width: 16, height: 16, depth: 8 }), (image) => {
      if (profile === 'cmyk') image.colorSpace = ColorSpace.CMYK
      image.setProfile('icc', new Uint8Array(icc))
      return image.write(format, (data) => data.slice())
    })
  }

  for (const profile of ['p3', 'cmyk'] as const)
    it(`a Photoshop file in ${profile} is converted by its own profile, as a TIFF is`, async () => {
      const truth = await sharp(await tagged(MagickFormat.Tiff, profile)).toColourspace('srgb').raw().toBuffer()
      const picture = await openBytes(await tagged(MagickFormat.Psd, profile), 'print.psd')
      // Two libraries with their own colour engines: out of print colours they agree to within a shade.
      near(await picture.pipeline().raw().toBuffer(), truth, profile === 'cmyk' ? 7 : 3)
      // Not the numbers as they are stored.
      expect(Math.abs(truth[0]! - 200) + Math.abs(truth[1]! - 60)).toBeGreaterThan(15)
    })

  it('a wide-gamut picture in the HEIF family comes out in its true colours', async () => {
    // No HEIC can be written here; AVIF is read by the same ImageMagick reader.
    const avif = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#c83c3c' } }).withIccProfile('p3').avif({ lossless: true }).toBuffer()
    near((await magickDecode(avif, 'AVIF', false)).frames[0]!.data, [200, 60, 60])
    // Camera RAW is developed to sRGB already: its profile is left alone.
    expect((await magickDecode(avif, 'AVIF', false, false)).frames[0]!.data[0]).toBeLessThan(192)
  })
})
