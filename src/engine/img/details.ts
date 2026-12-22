import { crc32 } from 'node:zlib'
import exifr from 'exifr'
import type { FormatId } from '@shared/imageFormats'

/**
 * What a picture file says about itself, handled in the file's own bytes: its print resolution read
 * and written, and its details (EXIF with the location, XMP, IPTC, comments) taken out without
 * encoding the picture again. What the picture needs to look the same stays: colour profile,
 * orientation, resolution, transparency and animation.
 */

export interface Carried {
  /** EXIF orientation, 1 = as stored. */
  orientation: number
  /** Dots per inch, null when the file declares none. */
  density: number | null
}

/** 25 dpi or less is not a print size but an aspect ratio or a leftover (libvips and sharp draw the same line). */
const dpi = (value: number): number | null => (Number.isFinite(value) && value > 25.4 ? Math.round(value) : null)

/** Orientation and resolution from an EXIF block (with or without its "Exif" heading). */
export function readExif(data: Uint8Array): Carried {
  const all = Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  const b = all.toString('latin1', 0, 4) === 'Exif' ? all.subarray(6) : all
  const out: Carried = { orientation: 1, density: null }
  const order = b.toString('latin1', 0, 2)
  if (order !== 'II' && order !== 'MM') return out
  const u16 = (o: number): number => (o + 2 > b.length ? 0 : order === 'II' ? b.readUInt16LE(o) : b.readUInt16BE(o))
  const u32 = (o: number): number => (o + 4 > b.length ? 0 : order === 'II' ? b.readUInt32LE(o) : b.readUInt32BE(o))
  const ifd = u32(4)
  let resolution = NaN
  let unit = 2
  for (let i = 0; i < u16(ifd); i++) {
    const entry = ifd + 2 + i * 12
    if (entry + 12 > b.length) break
    const tag = u16(entry)
    if (tag === 0x0112 && u16(entry + 8) >= 1 && u16(entry + 8) <= 8) out.orientation = u16(entry + 8)
    else if (tag === 0x011a) resolution = u32(u32(entry + 8)) / u32(u32(entry + 8) + 4)
    else if (tag === 0x0128) unit = u16(entry + 8)
  }
  out.density = unit === 2 ? dpi(resolution) : unit === 3 ? dpi(resolution * 2.54) : null
  return out
}

/** An EXIF block holding only the orientation and the resolution. */
function smallExif({ orientation, density }: Carried): Buffer {
  const count = 1 + (density ? 3 : 0)
  const values = 8 + 2 + count * 12 + 4
  const b = Buffer.alloc(values + (density ? 16 : 0))
  b.write('II*\0', 0, 'latin1')
  b.writeUInt32LE(8, 4)
  b.writeUInt16LE(count, 8)
  const entry = (i: number, tag: number, type: number, value: number): void => {
    const o = 10 + i * 12
    b.writeUInt16LE(tag, o)
    b.writeUInt16LE(type, o + 2)
    b.writeUInt32LE(1, o + 4)
    if (type === 3) b.writeUInt16LE(value, o + 8)
    else b.writeUInt32LE(value, o + 8)
  }
  entry(0, 0x0112, 3, orientation)
  if (density) {
    entry(1, 0x011a, 5, values)
    entry(2, 0x011b, 5, values + 8)
    entry(3, 0x0128, 3, 2)
    for (const o of [values, values + 8]) {
      b.writeUInt32LE(density, o)
      b.writeUInt32LE(1, o + 4)
    }
  }
  return b
}

const text = (b: Buffer, at: number, length: number): string => b.toString('latin1', at, at + length)

// --- JPG ---------------------------------------------------------------------------------

interface Segment {
  marker: number
  /** The whole segment, its marker included; a scan also holds its picture data. */
  data: Buffer
}

/** A JPG's segments up to its end marker (what cameras add after it is left out); null when broken. */
function jpegSegments(b: Buffer): Segment[] | null {
  if (b[0] !== 0xff || b[1] !== 0xd8) return null
  const out: Segment[] = []
  let i = 2
  while (i + 1 < b.length) {
    if (b[i] !== 0xff) return null
    const marker = b[i + 1]!
    // Any number of 0xFF fill bytes may come before a marker.
    if (marker === 0xff) {
      i++
      continue
    }
    if (marker === 0xd9) {
      out.push({ marker, data: b.subarray(i, i + 2) })
      return out
    }
    if (i + 4 > b.length) return null
    const length = b.readUInt16BE(i + 2)
    let end = i + 2 + length
    if (length < 2 || end > b.length) return null
    if (marker === 0xda) {
      // The picture data runs to the next marker that is neither a stuffed 0xFF nor a restart.
      for (;;) {
        end = b.indexOf(0xff, end)
        const next = end < 0 ? undefined : b[end + 1]
        if (next === undefined) {
          end = b.length
          break
        }
        if (next === 0 || (next >= 0xd0 && next <= 0xd7)) end += 2
        else if (next === 0xff) end++
        else break
      }
    }
    out.push({ marker, data: b.subarray(i, end) })
    i = end
  }
  // Cut short (a broken download): what is there still opens.
  return out.some((s) => s.marker === 0xda) ? out : null
}

const isJfif = (s: Segment): boolean => s.marker === 0xe0 && s.data.length >= 16 && text(s.data, 4, 5) === 'JFIF\0'
const isExif = (s: Segment): boolean => s.marker === 0xe1 && text(s.data, 4, 6) === 'Exif\0\0'

function jfifDensity(s: Segment | undefined): number | null {
  if (!s) return null
  const x = s.data.readUInt16BE(12)
  return s.data[11] === 1 ? dpi(x) : s.data[11] === 2 ? dpi(x * 2.54) : null
}

/** A JFIF heading; without a density, the units and numbers of the one it replaces, and no thumbnail. */
function jfif(density: number | null, old?: Segment): Buffer {
  const b = Buffer.from([0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0])
  if (old) old.data.copy(b, 9, 9, 16)
  if (density && density !== jfifDensity(old)) {
    b[11] = 1
    b.writeUInt16BE(Math.min(65535, density), 12)
    b.writeUInt16BE(Math.min(65535, density), 14)
  }
  return b
}

/** What a JPG declares: its EXIF resolution first, as libvips reads it, then its JFIF one. */
function jpegCarried(segments: Segment[]): Carried {
  const exif = segments.find(isExif)
  const own = exif ? readExif(exif.data.subarray(4)) : { orientation: 1, density: null }
  return { orientation: own.orientation, density: own.density ?? jfifDensity(segments.find(isJfif)) }
}

function cleanJpeg(b: Buffer): Buffer | null {
  const segments = jpegSegments(b)
  if (!segments) return null
  const carried = jpegCarried(segments)
  const old = segments.find(isJfif)
  const head: Buffer[] = [b.subarray(0, 2)]
  // A JFIF heading is only kept, never added: with it, a JPG stored as plain RGB is read in wrong colours.
  if (old) head.push(jfif(carried.density, old))
  if (carried.orientation !== 1 || (carried.density && !old)) {
    const exif = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), smallExif(carried)])
    head.push(Buffer.from([0xff, 0xe1, (exif.length + 2) >> 8, (exif.length + 2) & 255]), exif)
  }
  const kept = segments.filter(({ marker, data }) => {
    if (marker === 0xe2) return text(data, 4, 12) === 'ICC_PROFILE\0'
    // Adobe's segment says how the colours are stored.
    if (marker === 0xee) return text(data, 4, 5) === 'Adobe'
    return !((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe)
  })
  return Buffer.concat([...head, ...kept.map((s) => s.data)])
}

/** A JPG just encoded here (YCbCr or grey), with its resolution written in unless it declares one. */
export function jpegWithDensity(b: Buffer, density: number): Buffer {
  const segments = jpegSegments(b)
  if (!segments || segments.some(isJfif) || jpegCarried(segments).density) return b
  return Buffer.concat([b.subarray(0, 2), jfif(density), b.subarray(2)])
}

// --- PNG ---------------------------------------------------------------------------------

interface Chunk {
  type: string
  /** The whole chunk, with its length, type and checksum. */
  data: Buffer
}

/** A PNG's chunks up to its end; null when broken. */
function pngChunks(b: Buffer): Chunk[] | null {
  const out: Chunk[] = []
  let i = 8
  while (i + 12 <= b.length) {
    const end = i + 12 + b.readUInt32BE(i)
    if (end > b.length) return null
    const type = text(b, i + 4, 4)
    out.push({ type, data: b.subarray(i, end) })
    if (type === 'IEND') return out[0]!.type === 'IHDR' ? out : null
    i = end
  }
  return null
}

function pngChunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const b = Buffer.alloc(body.length + 8)
  b.writeUInt32BE(data.length, 0)
  body.copy(b, 4)
  b.writeUInt32BE(crc32(body), body.length + 4)
  return b
}

/** Dots per metre, 1 = the unit is the metre. */
function physChunk(density: number): Buffer {
  const b = Buffer.alloc(9)
  b.writeUInt32BE(Math.round(density / 0.0254), 0)
  b.writeUInt32BE(Math.round(density / 0.0254), 4)
  b[8] = 1
  return pngChunk('pHYs', b)
}

/** Optional PNG chunks that change how the picture looks; every other optional one is a detail. */
const PNG_LOOKS = new Set(['gAMA', 'cHRM', 'sRGB', 'iCCP', 'cICP', 'mDCV', 'cLLI', 'sBIT', 'bKGD', 'hIST', 'tRNS', 'pHYs', 'sPLT', 'acTL', 'fcTL', 'fdAT'])

function pngCarried(chunks: Chunk[]): Carried {
  const exif = chunks.find((c) => c.type === 'eXIf')
  const own = exif ? readExif(exif.data.subarray(8, -4)) : { orientation: 1, density: null }
  const phys = chunks.find((c) => c.type === 'pHYs')?.data
  return { orientation: own.orientation, density: phys ? (phys[16] === 1 ? dpi(phys.readUInt32BE(8) * 0.0254) : null) : own.density }
}

export function pngDensity(b: Buffer): number | null {
  const chunks = pngChunks(b)
  return chunks && pngCarried(chunks).density
}

function cleanPng(b: Buffer): Buffer | null {
  const chunks = pngChunks(b)
  if (!chunks) return null
  const carried = pngCarried(chunks)
  const kept = chunks.filter(({ type }) => type[0] === type[0]!.toUpperCase() || PNG_LOOKS.has(type))
  const added: Buffer[] = []
  if (carried.orientation !== 1) added.push(pngChunk('eXIf', smallExif({ ...carried, density: null })))
  if (carried.density && !chunks.some((c) => c.type === 'pHYs')) added.push(physChunk(carried.density))
  return Buffer.concat([b.subarray(0, 8), kept[0]!.data, ...added, ...kept.slice(1).map((c) => c.data)])
}

/** A PNG or APNG with its resolution written in, unless it has one (libvips writes 25 dpi for none). */
export function pngWithDensity(b: Buffer, density: number): Buffer {
  const chunks = pngChunks(b)
  if (!chunks || pngCarried(chunks).density) return b
  const [header, ...rest] = chunks.filter((c) => c.type !== 'pHYs').map((c) => c.data)
  return Buffer.concat([b.subarray(0, 8), header!, physChunk(density), ...rest])
}

// --- WebP --------------------------------------------------------------------------------

const WEBP_PICTURE = new Set(['VP8 ', 'VP8L', 'VP8X', 'ALPH', 'ANIM', 'ANMF', 'ICCP'])

function cleanWebp(b: Buffer): Buffer | null {
  if (text(b, 0, 4) !== 'RIFF' || text(b, 8, 4) !== 'WEBP') return null
  const end = Math.min(b.length, 8 + b.readUInt32LE(4))
  const kept: Buffer[] = []
  let carried: Carried = { orientation: 1, density: null }
  for (let i = 12; i + 8 <= end; ) {
    const type = text(b, i, 4)
    const length = b.readUInt32LE(i + 4)
    if (i + 8 + length > b.length) return null
    // Copied: the header's flags are changed below. A chunk of odd length is padded.
    if (WEBP_PICTURE.has(type)) kept.push(Buffer.from(b.subarray(i, i + 8 + length)), Buffer.alloc(length % 2))
    else if (type === 'EXIF') carried = readExif(b.subarray(i + 8, i + 8 + length))
    i += 8 + length + (length % 2)
  }
  const header = kept.find((c) => text(c, 0, 4) === 'VP8X')
  if (header) {
    // The flags that say an EXIF (8) and an XMP (4) chunk follow.
    header[8]! &= ~0x0c
    if (carried.orientation !== 1 || carried.density) {
      header[8]! |= 0x08
      const exif = smallExif(carried)
      const head = Buffer.from('EXIF\0\0\0\0', 'latin1')
      head.writeUInt32LE(exif.length, 4)
      kept.push(head, exif)
    }
  }
  const body = Buffer.concat(kept)
  if (!body.length) return null
  const riff = Buffer.from('RIFF\0\0\0\0WEBP', 'latin1')
  riff.writeUInt32LE(body.length + 4, 4)
  return Buffer.concat([riff, body])
}

// --- GIF ---------------------------------------------------------------------------------

/** Extensions of a GIF that are part of how it plays and looks; others hold XMP and the like. */
const GIF_PLAYS = new Set(['NETSCAPE2.0', 'ANIMEXTS1.0', 'ICCRGBG1012'])

function cleanGif(b: Buffer): Buffer | null {
  if (text(b, 0, 3) !== 'GIF' || b.length < 14) return null
  const table = (flags: number): number => (flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0)
  /** The place after a run of sub-blocks, which ends with an empty one. */
  const after = (at: number): number => {
    while (at < b.length && b[at] !== 0) at += b[at]! + 1
    return at + 1
  }
  let i = 13 + table(b[10]!)
  const kept: Buffer[] = [b.subarray(0, i)]
  while (i < b.length) {
    if (b[i] === 0x3b) return Buffer.concat([...kept, b.subarray(i, i + 1)])
    let end: number
    let keep = true
    if (b[i] === 0x2c) end = after(i + 11 + table(b[i + 9] ?? 0))
    else if (b[i] === 0x21) {
      end = after(i + 2)
      keep = b[i + 1] === 0xf9 || b[i + 1] === 0x01 || (b[i + 1] === 0xff && GIF_PLAYS.has(text(b, i + 3, 11)))
    } else return null
    if (end > b.length) return null
    if (keep) kept.push(b.subarray(i, end))
    i = end
  }
  return null
}

// --- any format --------------------------------------------------------------------------

/** The resolution a file declares, for the formats sharp opens; `found` is what sharp made of it. */
export function declaredDensity(id: FormatId, bytes: Buffer, found: { density?: number; exif?: Buffer }): number | null {
  // sharp reports 72 for every JPG that declares nothing and every drawing, and nothing for WebP and AVIF.
  if (id === 'svg') return null
  if (id === 'webp' || id === 'avif') return found.exif ? readExif(found.exif).density : null
  if (id === 'jpg') {
    const segments = jpegSegments(bytes)
    if (segments) return jpegCarried(segments).density
  }
  return found.density ?? null
}

/** The file without its details, its picture data untouched; null for a format this cannot be done in. */
export function withoutDetails(id: FormatId, bytes: Buffer): Buffer | null {
  if (id === 'jpg') return cleanJpeg(bytes)
  if (id === 'png' || id === 'apng') return cleanPng(bytes)
  if (id === 'webp') return cleanWebp(bytes)
  if (id === 'gif') return cleanGif(bytes)
  return null
}

/** EXIF entries every encoder writes, which say nothing about the photo. */
const TECHNICAL = new Set(['ExifVersion', 'ComponentsConfiguration', 'FlashpixVersion', 'ColorSpace', 'ExifImageWidth', 'ExifImageHeight'])
const PERSONAL = ['Make', 'Model', 'Software', 'Artist', 'Copyright', 'ImageDescription', 'ModifyDate', 'HostComputer']
const holds = (bytes: Buffer, marks: string[]): boolean => marks.some((m) => bytes.includes(m, 0, 'latin1'))

/** Whether a file of another format (TIFF, AVIF, PSD …) holds details about the photo or its author. */
export async function hasDetails(bytes: Buffer): Promise<boolean> {
  if (holds(bytes, ['<x:xmpmeta', 'brobExif', 'brobxml '])) return true
  try {
    const found = (await exifr.parse(bytes, { tiff: true, ifd0: {}, exif: true, gps: true, interop: false, ifd1: false, iptc: true, xmp: true, icc: false, mergeOutput: false } as never)) as Record<string, Record<string, unknown>> | undefined
    if (!found) return false
    if (found.gps || found.iptc || found.xmp || PERSONAL.some((k) => found.ifd0?.[k] !== undefined)) return true
    return Object.keys(found.exif ?? {}).some((k) => !TECHNICAL.has(k))
  } catch {
    // A format exifr does not know: the mark such a block begins with.
    return holds(bytes, ['Exif\0\0'])
  }
}
