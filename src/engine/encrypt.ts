import { createCipheriv, createHash, randomBytes } from 'node:crypto'
import { deflateSync } from 'node:zlib'
import { free, mupdf } from './mupdf'
import { tokens } from './contentfix'

/**
 * AES-256 encryption of a whole file (PDF 2.0, revision 6; docs/decisions.md §158).
 *
 * MuPDF can write encrypted files, but it takes the file's key from a generator started with the
 * clock: files made in the same second came out with the same "random" values (measured on 1.28.1
 * and 1.28.6), so a key could be worked out from when the file was made, whatever the password. The
 * keys, salts and vectors here come from the system's own source of random numbers.
 */

const sha = (bits: 256 | 384 | 512, ...parts: Uint8Array[]): Buffer => {
  const h = createHash(`sha${bits}`)
  for (const p of parts) h.update(p)
  return h.digest()
}

/** AES-CBC without padding, for data that is whole blocks. */
function cbc(key: Uint8Array, iv: Uint8Array, data: Uint8Array): Buffer {
  const c = createCipheriv(key.length === 16 ? 'aes-128-cbc' : 'aes-256-cbc', key, iv).setAutoPadding(false)
  return Buffer.concat([c.update(data), c.final()])
}

/** The password hash of revision 6 (ISO 32000-2, algorithm 2.B). `user` is /U when the owner's is made. */
function hash(password: Uint8Array, salt: Uint8Array, user: Uint8Array): Buffer {
  let k = sha(256, password, salt, user)
  for (let i = 0; ; i++) {
    const once = Buffer.concat([password, k, user])
    const e = cbc(k.subarray(0, 16), k.subarray(16, 32), Buffer.concat(Array<Buffer>(64).fill(once)))
    const rest = e.subarray(0, 16).reduce((n, b) => n + b, 0) % 3
    k = sha(([256, 384, 512] as const)[rest]!, e)
    if (i >= 63 && e[e.length - 1]! <= i - 31) return k.subarray(0, 32)
  }
}

export interface Keys {
  file: Buffer
  /** The /Encrypt dictionary. */
  dictionary: string
}

const hex = (b: Uint8Array): string => `<${Buffer.from(b).toString('hex')}>`

/** A new file key, and the dictionary that gives it to whoever has one of the passwords. */
export function makeKeys(userPassword: string, ownerPassword: string, permissions: number): Keys {
  const [user, owner] = [userPassword, ownerPassword].map((p) => Buffer.from(p, 'utf8').subarray(0, 127)) as [Buffer, Buffer]
  const file = randomBytes(32)
  const none = Buffer.alloc(0)
  const zero = Buffer.alloc(16)
  const [uv, uk, ov, ok] = [randomBytes(8), randomBytes(8), randomBytes(8), randomBytes(8)] as const
  const U = Buffer.concat([hash(user, uv, none), uv, uk])
  const UE = cbc(hash(user, uk, none), zero, file)
  const O = Buffer.concat([hash(owner, ov, U), ov, ok])
  const OE = cbc(hash(owner, ok, U), zero, file)
  const perms = Buffer.alloc(16, 0xff)
  perms.writeInt32LE(permissions, 0)
  perms.write('Tadb', 8, 'latin1')
  randomBytes(4).copy(perms, 12)
  const ecb = createCipheriv('aes-256-ecb', file, null).setAutoPadding(false)
  const Perms = Buffer.concat([ecb.update(perms), ecb.final()])
  const dictionary =
    `<</Filter/Standard/V 5/R 6/Length 256/P ${permissions}/U${hex(U)}/UE${hex(UE)}/O${hex(O)}/OE${hex(OE)}/Perms${hex(Perms)}` +
    `/CF<</StdCF<</AuthEvent/DocOpen/CFM/AESV3/Length 32>>>>/StmF/StdCF/StrF/StdCF/EncryptMetadata true>>`
  return { file, dictionary }
}

const seal = (key: Buffer, data: Uint8Array): Buffer => {
  const iv = randomBytes(16)
  const c = createCipheriv('aes-256-cbc', key, iv)
  return Buffer.concat([iv, c.update(data), c.final()])
}

/** The bytes of a string written in a PDF, `(…)` or `<…>`. */
export function stringBytes(source: string): Buffer {
  if (source.startsWith('<')) {
    const digits = source.replace(/[^0-9a-fA-F]/g, '')
    return Buffer.from(digits.length % 2 ? `${digits}0` : digits, 'hex')
  }
  const s = source.slice(1, -1)
  const out: number[] = []
  const named: Record<string, number> = { n: 10, r: 13, t: 9, b: 8, f: 12 }
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== '\\') {
      out.push(s.charCodeAt(i) & 255)
      continue
    }
    const octal = /^[0-7]{1,3}/.exec(s.slice(i + 1, i + 4))
    if (octal) {
      out.push(parseInt(octal[0], 8) & 255)
      i += octal[0].length
      continue
    }
    const c = s[++i] ?? ''
    if (c === '\r' && s[i + 1] === '\n') i++
    if (c !== '\r' && c !== '\n') out.push(named[c] ?? c.charCodeAt(0) & 255)
  }
  return Buffer.from(out)
}

/** A stream's dictionary with every string in it encrypted. */
function sealStrings(source: string, key: Buffer): string {
  let text = source
  for (const t of tokens(source).reverse()) {
    const c = source[t.start]
    if (c !== '(' && !(c === '<' && source[t.start + 1] !== '<')) continue
    text = `${text.slice(0, t.start)}${hex(seal(key, stringBytes(source.slice(t.start, t.end))))}${text.slice(t.end)}`
  }
  return text
}

/** How many objects one object stream holds. */
const GROUP = 100

/**
 * The file encrypted. `bytes` is one MuPDF has just written whole, with neither encryption nor
 * object streams, so every object is there once, numbered without gaps in generation 0.
 */
export function encryptPdf(bytes: Uint8Array, userPassword: string, ownerPassword: string, permissions: number): Uint8Array {
  const { file, dictionary } = makeKeys(userPassword, ownerPassword, permissions)
  const doc = new mupdf.PDFDocument(bytes)
  const parts: Uint8Array[] = []
  let at = 0
  const put = (b: string | Uint8Array): void => {
    const part = typeof b === 'string' ? Buffer.from(b, 'latin1') : b
    parts.push(part)
    at += part.length
  }
  try {
    const count = doc.countObjects()
    // Where each object is: [1, offset, 0] on its own, [2, object stream, index] inside one, [0, 0, 0] for none.
    // Acrobat calls the file damaged when the catalog is inside an object stream: it stands alone.
    const root = doc.getTrailer().get('Root').asIndirect()
    const places: Array<[number, number, number]> = [[0, 0, 65535]]
    const plain: Array<{ num: number; text: string }> = []
    const head = Buffer.from(bytes.subarray(0, 16)).toString('latin1')
    put(`${/^%PDF-\d\.\d/.exec(head)?.[0] ?? '%PDF-1.7'}\n%\xc2\xb5\xc2\xb6\n\n`)
    const object = (num: number, dict: string, data: Uint8Array): void => {
      places[num] = [1, at, 0]
      put(`${num} 0 obj\n${dict}\nstream\n`)
      put(data)
      put('\nendstream\nendobj\n\n')
    }
    for (let num = 1; num < count; num++) {
      const obj = doc.newIndirect(num)
      places[num] = [0, 0, 65535]
      if (obj.isStream()) {
        const buffer = obj.readRawStream()
        const data = seal(file, buffer.asUint8Array())
        free(buffer)
        obj.put('Length', data.length)
        dropCryptFilter(doc, obj)
        object(num, sealStrings(obj.resolve().toString(true, true), file), data)
      } else {
        const value = obj.resolve()
        if (value.isNull()) continue
        const text = value.toString(true, true)
        if (num === root) {
          places[num] = [1, at, 0]
          put(`${num} 0 obj\n${sealStrings(text, file)}\nendobj\n\n`)
        } else plain.push({ num, text })
      }
    }
    let next = count
    for (let i = 0; i < plain.length; i += GROUP) {
      const group = plain.slice(i, i + GROUP)
      const num = next++
      let index = ''
      let body = ''
      group.forEach((o, k) => {
        places[o.num] = [2, num, k]
        index += `${o.num} ${body.length} `
        body += `${o.text}\n`
      })
      const data = seal(file, deflateSync(Buffer.from(index + body, 'latin1')))
      object(num, `<</Type/ObjStm/N ${group.length}/First ${index.length}/Filter/FlateDecode/Length ${data.length}>>`, data)
    }
    // The dictionary with the keys, and the table of where things are, are the parts left readable.
    const encrypt = next++
    places[encrypt] = [1, at, 0]
    put(`${encrypt} 0 obj\n${dictionary}\nendobj\n\n`)
    const xref = next++
    places[xref] = [1, at, 0]
    const table = Buffer.alloc(places.length * 7)
    places.forEach(([kind, a, b], i) => {
      table.writeUInt8(kind, i * 7)
      table.writeUInt32BE(a, i * 7 + 1)
      table.writeUInt16BE(b, i * 7 + 5)
    })
    const packed = deflateSync(table)
    const trailer = doc.getTrailer()
    const info = trailer.get('Info')
    const id = hex(randomBytes(16))
    const start = at
    put(
      `${xref} 0 obj\n<</Type/XRef/Size ${places.length}/W[1 4 2]/Root ${root} 0 R${info.isIndirect() ? `/Info ${info.asIndirect()} 0 R` : ''}` +
        `/Encrypt ${encrypt} 0 R/ID[${id}${id}]/Filter/FlateDecode/Length ${packed.length}>>\nstream\n`
    )
    put(packed)
    put(`\nendstream\nendobj\n\nstartxref\n${start}\n%%EOF\n`)
    return new Uint8Array(Buffer.concat(parts, at))
  } finally {
    free(doc)
  }
}

/** A stream marked to stay readable in an encrypted file (/Crypt) is encrypted like the rest. */
function dropCryptFilter(doc: mupdf.PDFDocument, stream: mupdf.PDFObject): void {
  const filters = stream.get('Filter')
  if (filters.isName()) {
    if (filters.asName() !== 'Crypt') return
    stream.delete('Filter')
    stream.delete('DecodeParms')
    return
  }
  if (!filters.isArray()) return
  const names = Array.from({ length: filters.length }, (_v, i) => filters.get(i))
  if (!names.some((f) => f.isName() && f.asName() === 'Crypt')) return
  const parms = stream.get('DecodeParms')
  const [kept, keptParms] = [doc.newArray(), doc.newArray()]
  names.forEach((f, i) => {
    if (f.isName() && f.asName() === 'Crypt') return
    kept.push(f)
    keptParms.push(parms.isArray() ? parms.get(i) : doc.newNull())
  })
  stream.put('Filter', kept)
  if (parms.isArray()) stream.put('DecodeParms', keptParms)
  else stream.delete('DecodeParms')
}
