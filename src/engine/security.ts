import { randomBytes } from 'node:crypto'
import { PdfError } from './errors'
import { encryptPdf } from './encrypt'
import { checkSaved, free, isSigned, openPdf, saveBytes, SAVE_FINAL, type PdfDoc } from './mupdf'
import { passwordBytes, preparedPassword } from './password'

/** PDF permission bits (ISO 32000-1 table 22). Bits 7-8 and 13-32 are reserved and must be set. */
const P = { print: 1 << 2, modify: 1 << 3, copy: 1 << 4, annotate: 1 << 5, fillForms: 1 << 8, accessibility: 1 << 9, assemble: 1 << 10, printHq: 1 << 11 }

export interface ProtectOptions {
  userPassword: string
  ownerPassword?: string
  allowPrint: boolean
  allowCopy: boolean
  allowModify: boolean
  allowAnnotate: boolean
}

export function permissionsValue(o: Pick<ProtectOptions, 'allowPrint' | 'allowCopy' | 'allowModify' | 'allowAnnotate'>): number {
  let value = 0xfffff0c0 | P.accessibility
  if (o.allowPrint) value |= P.print | P.printHq
  if (o.allowCopy) value |= P.copy
  if (o.allowModify) value |= P.modify | P.assemble
  if (o.allowAnnotate) value |= P.annotate | P.fillForms
  return value | 0 // signed 32-bit, as the file stores it
}

/**
 * MuPDF takes write options as one comma-separated string with no escaping, so a
 * comma inside a password would split it (MuPDF then fails with "Unused pdf
 * arguments found"). Refuse it up front with a reason a person can act on.
 */
function assertUsablePassword(password: string, which: string): void {
  // The interface's own sentence travels with the refusal (ApiError.key).
  const refuse = (key: string, message: string): never => {
    throw Object.assign(new PdfError('bad-arguments', message), { key })
  }
  if (preparedPassword(password).includes(',')) refuse('passwordComma', `The ${which} password cannot contain a comma.`)
  // Readers key the file on the first 127 bytes (UTF-8) only: a longer open password could equal
  // the permissions password where it counts, and opening with it would lift every restriction.
  if (passwordBytes(password) > 127) refuse('error.passwordTooLong', `The ${which} password is too long.`)
  if (!preparedPassword(password)) refuse('error.passwordUnusable', `The ${which} password has no characters a reader would use.`)
}

/**
 * Encrypts with AES-256, with keys of our own making (encrypt.ts says why).
 *
 * Without an owner password a random one is generated. Using the user password
 * for both would make the permission switches meaningless: whoever can open the
 * file would also be its owner, and readers grant the owner everything.
 */
/**
 * Encryption is a property of the whole file, so it cannot be appended: saveBytes keeps a signed
 * file incremental (§53) and the encrypt options were dropped — Protect reported success and the
 * file opened without a password (found 2026-10-08). Refused, as Acrobat does.
 */
function refuseSigned(doc: PdfDoc): void {
  if (isSigned(doc)) throw new PdfError('signed', 'This file is digitally signed; changing its password would break the signatures.')
}

/** Written whole, without encryption or object streams: what `encryptPdf` reads. */
const SAVE_PLAIN = 'garbage=deduplicate,compress,encrypt=none'

/** A permissions password nobody chose. Work that goes on with the protected file must keep it: the open password alone does not lift the restrictions. */
export function madeUpPassword(): string {
  return randomBytes(24).toString('base64url')
}

export function protectPdf(bytes: Uint8Array, o: ProtectOptions, password?: string): Uint8Array {
  // An open password, or only a permissions password (the file opens for anyone, and only
  // that password lifts the restrictions) — Acrobat's Viewing and Editing modes.
  if (!o.userPassword && !o.ownerPassword) throw new PdfError('bad-arguments', 'A password is required.')
  if (o.userPassword) assertUsablePassword(o.userPassword, 'open')
  if (o.ownerPassword) assertUsablePassword(o.ownerPassword, 'permissions')
  // The same password for both would make whoever opens the file its owner (with every right).
  if (o.userPassword && o.ownerPassword && preparedPassword(o.userPassword) === preparedPassword(o.ownerPassword))
    throw new PdfError('bad-arguments', 'The permissions password must be different from the open password.')
  // Written as Acrobat keys it (SASLprep), so Acrobat opens it with the same text; we try both.
  const user = preparedPassword(o.userPassword)
  const owner = o.ownerPassword ? preparedPassword(o.ownerPassword) : madeUpPassword()
  const doc = openPdf(bytes, password)
  try {
    refuseSigned(doc)
    const pages = doc.countPages()
    const out = encryptPdf(saveBytes(doc, SAVE_PLAIN), user, owner, permissionsValue(o))
    checkSaved(out, user || owner, pages)
    return out
  } finally {
    free(doc)
  }
}

/** Opens with `password` and writes an unencrypted copy. */
export function unlockPdf(bytes: Uint8Array, password?: string): Uint8Array {
  const doc = openPdf(bytes, password)
  try {
    refuseSigned(doc)
    return saveBytes(doc, `${SAVE_FINAL},encrypt=none`)
  } finally {
    free(doc)
  }
}

export function isEncrypted(bytes: Uint8Array): boolean {
  try {
    const doc = openPdf(bytes)
    free(doc)
    return false
  } catch (error) {
    return error instanceof PdfError && error.code === 'password-required'
  }
}
