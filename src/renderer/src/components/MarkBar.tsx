import { Highlighter, Strikethrough, Trash2, Underline } from 'lucide-react'
import type { MarkupInfo } from '@shared/ipc'
import { useT } from '../store'
import { ColourDots, HIGHLIGHT_COLOURS, MARK_COLOURS } from './MarkupLayer'
import { MiniButton } from './PictureEdit'

/** What each row after the first adds to the bar's height, in pixels. */
export const MARK_ROW = 30

/**
 * The marks on one piece of text, a row for each, the topmost first: what it is, its colours, and a bin.
 * An underline over a highlight must not stand between the person and the highlight (docs/decisions.md §165).
 * Del takes the first one off.
 */
export function MarkBar({ marks, onColour, onRemove }: { marks: MarkupInfo[]; onColour: (m: MarkupInfo, colour: string) => void; onRemove: (m: MarkupInfo) => void }) {
  const t = useT()
  return (
    <div className="flex flex-col gap-0.5">
      {marks.map((m, i) => {
        const kind = m.kind as 'highlight' | 'underline' | 'strikeout'
        const name = t(`markup.${kind}`)
        const Icon = kind === 'highlight' ? Highlighter : kind === 'underline' ? Underline : Strikethrough
        return (
          <div key={m.index} className="flex h-7 items-center gap-0.5" role="group" aria-label={name} data-mark-row={kind}>
            <span className="flex h-7 w-7 shrink-0 items-center justify-center text-muted" title={name}>
              <Icon size={15} />
            </span>
            <ColourDots colours={kind === 'highlight' ? HIGHLIGHT_COLOURS : MARK_COLOURS} value={m.colour} label={`${name}: ${t('changeColour')}`} onPick={(c) => onColour(m, c)} />
            <span className="mx-0.5 h-5 w-px bg-line" />
            <MiniButton label={`${t('removeMark')}: ${name}${i === 0 ? ' (Del)' : ''}`} onClick={() => onRemove(m)}>
              <Trash2 size={15} />
            </MiniButton>
          </div>
        )
      })}
    </div>
  )
}
