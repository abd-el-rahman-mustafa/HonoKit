import { tokens } from './contentfix'

/**
 * Text blocks (BT … ET) that save and restore the graphics state inside themselves (docs/decisions.md
 * §157). MuPDF's redaction ends the block before the Q when it writes such a page back, so
 * the rest of the block's text fell outside any block and was gone, marked or not, without a word
 * (measured on 1.28.1). Here each `q` in a block goes, and its `Q` becomes the operators that set back
 * what changed in between. The page draws as before. A block that changes something that cannot be
 * set back this way (an ExtGState, a clip) is left as it is.
 */

/** What each operator sets, and how many operands it takes; `null` marks one that cannot be set back. */
const SETS: Record<string, [string, number] | null> = {
  Tf: ['font', 2],
  Tc: ['Tc', 1],
  Tw: ['Tw', 1],
  Tz: ['Tz', 1],
  TL: ['TL', 1],
  Ts: ['Ts', 1],
  Tr: ['Tr', 1],
  w: ['w', 1],
  J: ['J', 1],
  j: ['j', 1],
  M: ['M', 1],
  i: ['i', 1],
  gs: null,
  cm: null,
  W: null,
  'W*': null,
  d: null,
  ri: null,
}
/** Colour operators: which side they set, and whether they choose the colour space too. */
const COLOURS: Record<string, ['fill' | 'stroke', boolean]> = {
  g: ['fill', true],
  rg: ['fill', true],
  k: ['fill', true],
  cs: ['fill', true],
  sc: ['fill', false],
  scn: ['fill', false],
  G: ['stroke', true],
  RG: ['stroke', true],
  K: ['stroke', true],
  CS: ['stroke', true],
  SC: ['stroke', false],
  SCN: ['stroke', false],
}

type State = Record<string, string>

const START: State = { Tc: '0 Tc', Tw: '0 Tw', Tz: '100 Tz', TL: '0 TL', Ts: '0 Ts', Tr: '0 Tr', w: '1 w', J: '0 J', j: '0 j', M: '10 M', i: '0 i', fill: '0 g', stroke: '0 G' }

/** Where a page's (or form's) streams have got to; carried from one to the next. */
export interface BlockState {
  now: State
  stack: State[]
}

/** The state a page starts in; a form starts in one its page chose, which cannot be known here. */
export const blockState = (form = false): BlockState => ({ now: form ? {} : { ...START }, stack: [] })

export function flatBlocks(source: string, state: BlockState): { text: string; count: number } {
  const ts = tokens(source)
  const edits: Array<{ start: number; end: number; text: string }> = []
  let inText = false
  /** For each q open in this block: its place in the source, what was set then, and what changed since. */
  let open: Array<{ start: number; end: number; was: State; changed: Set<string>; fixed: boolean }> = []
  let operands = 0
  ts.forEach((t, k) => {
    if (t.kind !== 'op') return
    const from = operands
    operands = k + 1
    const written = (): string => source.slice(ts[from]!.start, t.end)
    const change = (key: string, text: string): void => {
      state.now[key] = text
      for (const o of open) o.changed.add(key)
    }
    if (t.value === 'BT') {
      inText = true
      open = []
    } else if (t.value === 'ET') {
      inText = false
      // Not closed inside the block: the state it saved is still open after it.
      for (const o of open) state.stack.push(o.was)
      open = []
    } else if (t.value === 'q') {
      if (inText) open.push({ start: t.start, end: t.end, was: { ...state.now }, changed: new Set(), fixed: true })
      else state.stack.push({ ...state.now })
    } else if (t.value === 'Q') {
      const o = inText ? open.pop() : undefined
      if (!o) {
        state.now = state.stack.pop() ?? state.now
        return
      }
      const back = [...o.changed]
      if (o.fixed && back.every((key) => o.was[key] !== undefined)) {
        edits.push({ start: o.start, end: o.end, text: '' }, { start: t.start, end: t.end, text: back.map((key) => o.was[key]).join(' ') })
      } else for (const outer of open) outer.fixed = false
      state.now = { ...o.was }
    } else if (t.value in COLOURS) {
      const [side, whole] = COLOURS[t.value]!
      // A colour in a space chosen before it needs that space written too, whichever operator chose it.
      const space = /^\s*(?:\/\S+\s+(?:cs|CS)|[^/]*?\s(?:g|rg|k|G|RG|K))(?=\s|$)/.exec(state.now[side] ?? '')?.[0] ?? ''
      change(side, whole ? written() : `${space} ${written()}`)
    } else if (t.value === 'Do' || t.value === 'sh') {
      // Draws, and sets nothing.
    } else if (t.value in SETS) {
      const set = SETS[t.value]
      if (!set) for (const o of open) o.fixed = false
      else if (k - from >= set[1]) change(set[0], source.slice(ts[k - set[1]]!.start, t.end))
    } else if (t.value === 'TD' && ts[k - 1]?.kind === 'number') change('TL', `${-Number(ts[k - 1]!.value)} TL`)
    else if (t.value === '"' && k - from >= 3) {
      change('Tw', `${ts[k - 3]!.value} Tw`)
      change('Tc', `${ts[k - 2]!.value} Tc`)
    }
  })
  let text = source
  for (const e of edits.sort((a, b) => b.start - a.start)) text = `${text.slice(0, e.start)} ${e.text} ${text.slice(e.end)}`
  return { text, count: edits.length }
}
