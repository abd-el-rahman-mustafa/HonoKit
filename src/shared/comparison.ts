import type { CompareResult } from './ipc'

/**
 * What a comparison may say above its list (docs/decisions.md §160). "No differences" only when every
 * page could be read: `text` says the words that could be compared are the same but some pages are
 * pictures, `none` that nothing could be compared at all.
 */
export function comparisonVerdict({ a, b, changes }: Pick<CompareResult, 'a' | 'b' | 'changes'>): 'same' | 'changes' | 'text' | 'none' {
  if (changes.length > 0) return 'changes'
  if (!a.pictures?.length && !b.pictures?.length) return 'same'
  return a.words.length > 0 && b.words.length > 0 ? 'text' : 'none'
}
