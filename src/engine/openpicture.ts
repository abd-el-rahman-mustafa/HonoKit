import { mupdf } from './mupdf'

/**
 * The bytes a PNG's header says its pixels take, or 0 when the file is no PNG.
 * (Signature 8 bytes, the IHDR chunk's length and name 8, then width, height, bit depth, colour type.)
 */
export function pngDeclaredBytes(file: Uint8Array): number {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  if (file.length < 26 || signature.some((b, i) => file[i] !== b)) return 0
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength)
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[file[25]!] ?? 4
  return (view.getUint32(16) * view.getUint32(20) * channels * file[24]!) / 8
}

/**
 * A PNG whose header declares far more pixels than its bytes can hold. Memory is taken for what the
 * header says before anything is read, so a file of 100 bytes could take gigabytes. Deflate packs at
 * most about 1032 to 1, so a real picture, even a blank poster, never comes near the limit.
 */
export function claimsTooMuch(file: Uint8Array): boolean {
  return pngDeclaredBytes(file) > file.length * 1200 + 1024 * 1024
}

/** A picture from the person's file, as MuPDF reads it. Throws when it cannot be read. */
export function openPicture(file: Uint8Array): mupdf.Image {
  if (claimsTooMuch(file)) throw new Error('the picture is damaged: it declares more than it holds')
  return new mupdf.Image(file)
}
