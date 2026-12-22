import type { Key } from '../i18n'

/** What the Protect panel says before the button is pressed; kept apart so it can be checked against the engine. */

export type ProtectMode = 'viewing' | 'editing'
export interface Allowed {
  allowPrint: boolean
  allowCopy: boolean
  allowModify: boolean
  allowAnnotate: boolean
}

/**
 * What the person gives up for good: with an open password and no permissions password, one is
 * made up and never shown (decisions §21), so whatever is not allowed stays so for them too —
 * and with it Remove security. Null when nothing is given up.
 */
export function lockedOut(mode: ProtectMode, ownerPassword: string, allow: Allowed): 'changes' | 'limits' | null {
  if (mode === 'editing' || ownerPassword) return null
  if (!allow.allowModify) return 'changes'
  return allow.allowPrint && allow.allowCopy && allow.allowAnnotate ? null : 'limits'
}

/** Whether the saved file asks for the password: only in Viewing. */
export function protectHintKey(mode: ProtectMode): Key {
  return mode === 'viewing' ? 'protectHint' : 'protectHintEditing'
}
