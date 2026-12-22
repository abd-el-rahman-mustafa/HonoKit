import { describe, expect, it } from 'vitest'
import { free, openPdf, rightsOf } from '@engine/mupdf'
import { protectPdf } from '@engine/security'
import { applyOperation } from '@ops/index'
import { translate } from '../src/renderer/src/i18n'
import { lockedOut, protectHintKey, type ProtectMode } from '../src/renderer/src/tools/protectNotes'
import { makeLatinPdf } from './fixtures'

// What the Protect panel says is checked against files the engine really makes with those choices.

const flags = [true, false]
const every = flags.flatMap((allowPrint) => flags.flatMap((allowCopy) => flags.flatMap((allowModify) => flags.map((allowAnnotate) => ({ allowPrint, allowCopy, allowModify, allowAnnotate })))))

/** The file as the person has it later: opened with the passwords they know. */
async function later(mode: ProtectMode, owner: string, allow: (typeof every)[number]): Promise<{ edit: boolean; unlock: boolean; asks: boolean }> {
  const bytes = protectPdf(await makeLatinPdf(1), mode === 'viewing' ? { userPassword: 'open', ownerPassword: owner || undefined, ...allow } : { userPassword: '', ownerPassword: 'change', ...allow })
  const known = mode === 'editing' ? 'change' : owner || 'open'
  const doc = openPdf(bytes, known)
  const edit = rightsOf(doc).edit
  free(doc)
  const unlock = await applyOperation(bytes, { op: 'unlock' }, { password: known }).then(() => true, () => false)
  let asks = false
  try {
    free(openPdf(bytes))
  } catch {
    asks = true
  }
  return { edit, unlock, asks }
}

describe('what the Protect panel says before protecting', () => {
  it('warns exactly when the person could not undo it later, for every choice', async () => {
    for (const mode of ['viewing', 'editing'] as const)
      for (const owner of mode === 'viewing' ? ['', 'secret'] : ['', 'left from the other mode'])
        for (const allow of every) {
          const real = await later(mode, owner, allow)
          const said = lockedOut(mode, owner, allow)
          expect(said === null, JSON.stringify({ mode, owner, allow })).toBe(real.unlock)
          expect(said === 'changes', JSON.stringify({ mode, owner, allow })).toBe(!real.edit)
        }
  })

  it('warns for the panel as it opens, and one click on Allow changes settles it', () => {
    const start = { allowPrint: true, allowCopy: true, allowModify: false, allowAnnotate: true }
    expect(lockedOut('viewing', '', start)).toBe('changes')
    expect(lockedOut('viewing', '', { ...start, allowModify: true })).toBeNull()
  })

  it('says the saved file asks for the password only when it does', async () => {
    const allow = every[0]!
    expect((await later('viewing', '', allow)).asks).toBe(true)
    expect((await later('editing', '', allow)).asks).toBe(false)
    expect(translate('en', protectHintKey('viewing'))).toContain('will ask for this password')
    expect(translate('en', protectHintKey('editing'))).toContain('opens without a password')
    expect(translate('ar', protectHintKey('editing'))).not.toBe(translate('en', protectHintKey('editing')))
    expect(translate('ar', protectHintKey('editing'))).not.toBe(translate('ar', protectHintKey('viewing')))
  })
})
