/**
 * An Arabic recogniser's text, from the order it saw into the order it is read.
 *
 * A recogniser reads a line left to right, as pixels, so an Arabic word comes
 * out reversed: «عقد (3/12000)» is seen as `(3/12000)دقع`. Digits and Latin
 * letters inside the line are the other way round — they run left to right in
 * the picture too, so they come out right already.
 *
 * This is PaddleOCR's own `pred_reverse`, with one difference: it knows only
 * Western digits, so «٢٠٤٧» came out as «٧٤٠٢». A number in Arabic-Indic or
 * Persian digits runs left to right too, across the marks inside it («٢٢/١٢/٢٠٢٦»,
 * «١٨٬٤٠٠»), and is kept whole; its groups parted by spaces or hyphens stand from
 * right to left, as the bidi algorithm sets them, and are reversed with the line.
 * A comma between two Western digits belongs to the number as well: «2,370,259.82»
 * was turned into «259.82 ,370, 2».
 * Otherwise it is kept character for character so our output matches what the
 * model's authors measured: runs of Latin letters, digits and a few punctuation
 * marks stay together in their order; every other character stands alone; then
 * the whole sequence is reversed.
 *
 * Brackets are *not* in that set, so they flip position without turning round:
 * the example above becomes `عقد)3/12000(`. Callers that look for a bracketed
 * value accept either orientation rather than "repair" it.
 */
const PARTS = /[٠-٩۰-۹]+(?:[.,:/٫٬،][٠-٩۰-۹]+)*|(?:[a-zA-Z0-9 :*./%+-]|(?<=[0-9])[,،٬٫](?=[0-9]))+|[^]/gu

export function visualToLogical(visual: string): string {
  return (visual.match(PARTS) ?? []).reverse().join('')
}
