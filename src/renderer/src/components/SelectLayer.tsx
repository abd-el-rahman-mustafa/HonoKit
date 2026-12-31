import { Copy, Eraser, Highlighter, SquarePen, Strikethrough, Underline } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { MarkupInfo, PageLink } from '@shared/ipc'
import { marksAt, overlap } from '@shared/marks'
import { apply, copyDocumentText, goToDestination, openTool, openWebLink, updateView, useT, type DocView } from '../store'
import { openMenu } from './ContextMenu'
import { pageKeysBusy, px, type Box } from './editGeometry'
import { MARK_ROW, MarkBar } from './MarkBar'
import { ColourDots, HIGHLIGHT_COLOURS } from './MarkupLayer'
import { pageEntries } from './menus'
import { MiniButton } from './PictureEdit'

/**
 * The select tool on a page, as in Acrobat: drag over text to select it (double click: a
 * word, triple click: the line); a small toolbar appears by the selection to copy it,
 * highlight, underline or strike it through, or edit it. The selection comes from the
 * engine, so Arabic is selected and copied in reading order (docs/decisions.md §33).
 * The highlight's colours are on that toolbar; over marked text there is a button that takes the
 * marks off (§161), and a click on marked text offers the colours and Delete of every mark there (§165).
 *
 * Links work here too, as with Acrobat's hand and select tools: over a link to a page of this
 * document the pointer is a hand and a click (not a drag) goes there. A link to a web address
 * shows the address as a tooltip and is not opened (opening outside addresses is the owner's call;
 * docs/roadmap.md).
 */
export function SelectLayer({ view, page, scale }: { view: DocView; page: number; scale: number }) {
  const t = useT()
  const layer = useRef<HTMLDivElement>(null)
  const [dragging, setDragging] = useState(false)
  const { info } = view
  const selection = view.selection?.page === page ? view.selection : null
  const links = usePageLinks(layer, info.id, info.revision, page)
  const [hover, setHover] = useState<PageLink | null>(null)
  // The highlights, underlines and strike-throughs of this page, read when they may be needed.
  const [marks, setMarks] = useState<MarkupInfo[]>([])
  /** Where marked text was clicked, and the marks there as they were at a revision: only those may be changed. */
  const [spot, setSpot] = useState<[number, number] | null>(null)
  const [here, setHere] = useState<{ revision: number; marks: MarkupInfo[] } | null>(null)
  const readMarks = async (): Promise<MarkupInfo[]> => {
    const r = await window.api.pageMarkups(info.id, page)
    return r.ok ? r.value.filter((m) => m.lines?.length) : []
  }
  const selecting = !!selection && !dragging
  useEffect(() => {
    if (!selecting) return
    setSpot(null)
    let gone = false
    void readMarks().then((m) => !gone && setMarks(m))
    return () => {
      gone = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selecting, info.id, info.revision, page])
  // Read again after every change, so the bar stays with the marks that are left.
  useEffect(() => {
    if (!spot) return setHere(null)
    let gone = false
    void readMarks().then((all) => {
      if (gone) return
      const found = marksAt(all, spot)
      if (found.length) setHere({ revision: info.revision, marks: found })
      else setSpot(null)
    })
    return () => {
      gone = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [spot, info.id, info.revision, page])
  const marked = selection ? marks.some((m) => m.lines!.some((l) => selection.boxes.some((b) => overlap(l, b)))) : false
  const linkAt = (p: [number, number]): PageLink | null => links.find((l) => p[0] >= l.box[0] && p[0] <= l.box[2] && p[1] >= l.box[1] && p[1] <= l.box[3]) ?? null

  const at = (e: { clientX: number; clientY: number }): [number, number] => {
    const r = layer.current!.getBoundingClientRect()
    return [(e.clientX - r.left) / scale, (e.clientY - r.top) / scale]
  }

  const onDown = (e: React.MouseEvent): void => {
    if (e.button !== 0) return
    e.preventDefault()
    const start = at(e)
    // Two clicks a word, three the line, four the whole page (as Acrobat).
    const unit = e.detail >= 4 ? 'page' : e.detail === 3 ? 'line' : e.detail === 2 ? 'word' : 'char'
    let pending = false
    let latest: [number, number] = start
    const ask = (to: [number, number]): void => {
      latest = to
      if (pending) return
      pending = true
      // One request at a time; the newest pointer position wins.
      void window.api.selectText(info.id, page, start, latest, unit).then((r) => {
        pending = false
        updateView(info.id, { selection: r.ok && r.value ? { ...r.value, page } : null })
        if (latest !== to) ask(latest)
      })
    }
    setSpot(null)
    if (unit === 'char') updateView(info.id, { selection: null })
    else ask(start)
    setDragging(true)
    const move = (m: MouseEvent): void => {
      if (unit === 'char' && Math.hypot(m.clientX - e.clientX, m.clientY - e.clientY) < 3) return
      ask(at(m))
    }
    const up = (m: MouseEvent): void => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      setDragging(false)
      // A click (no drag) on a link follows it: a page of this document at once, a web or email
      // address after asking (§81).
      if (unit !== 'char' || Math.hypot(m.clientX - e.clientX, m.clientY - e.clientY) >= 3) return
      const link = linkAt(start)
      if (link?.page !== undefined) {
        updateView(info.id, { selection: null })
        goToDestination(info.id, link.page, link.point)
      } else if (link?.uri) {
        updateView(info.id, { selection: null })
        void openWebLink(link.uri)
      } else setSpot(start)
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  useEffect(() => {
    if (!selection) return
    const key = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !pageKeysBusy()) updateView(info.id, { selection: null })
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [selection, info.id])

  const change = (m: MarkupInfo, to: { kind: 'delete' } | { kind: 'revise'; colour: string }): void => {
    if (here?.revision !== info.revision) return
    void apply(info.id, { op: 'changeMarkup', page, index: m.index, box: m.box, change: to }, t(to.kind === 'delete' ? 'deleteMarkup' : 'changeColour'))
  }
  useEffect(() => {
    if (!here) return
    const key = (e: KeyboardEvent): void => {
      if (pageKeysBusy()) return
      if (e.key === 'Escape') setSpot(null)
      else if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault()
        change(here.marks[0]!, { kind: 'delete' })
      }
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  })

  const erase = (): void => {
    if (!selection) return
    updateView(info.id, { selection: null })
    void apply(info.id, { op: 'markup', page, markup: { kind: 'highlight', from: selection.from, to: selection.to, colour: view.markStyle.highlight, mode: 'remove' } }, t('removeMark'))
  }
  /** Marks the selection; a highlight in the `picked` colour, which is kept for the next one. The tool's own button again takes the mark off. */
  const addMark = (kind: 'highlight' | 'underline' | 'strikeout', picked?: string): void => {
    if (!selection) return
    if (picked && picked !== view.markStyle.highlight) updateView(info.id, { markStyle: { ...view.markStyle, highlight: picked } })
    const colour = kind === 'highlight' ? (picked ?? view.markStyle.highlight) : view.markStyle.colour
    updateView(info.id, { selection: null })
    void apply(info.id, { op: 'markup', page, markup: { kind, from: selection.from, to: selection.to, colour, mode: picked ? 'add' : 'toggle' } }, t('addMarkup'))
  }

  const first = selection?.boxes[0]
  /** Above what it belongs to, or below it at the top of the page; its right end kept on the page. */
  const barPlace = (b: Box, bottom = b[3], rows = 1): React.CSSProperties => {
    const more = (rows - 1) * MARK_ROW
    return {
      left: `max(0px, min(${b[0] * scale}px, 100% - 340px))`,
      top: b[1] * scale > 48 + more ? b[1] * scale - 42 - more : bottom * scale + 8
    }
  }
  const around = here && !selection ? here.marks.map((m) => m.box).reduce<Box>((a, b) => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])], here.marks[0]!.box) : null
  return (
    <div
      ref={layer}
      className={hover && (hover.page !== undefined || hover.uri) && !dragging ? 'absolute inset-0 cursor-pointer' : 'absolute inset-0 cursor-text'}
      title={hover && !dragging ? (hover.page !== undefined ? t('link.goTo', { n: hover.page + 1 }) : t('link.external', { address: hover.uri ?? '' })) : undefined}
      onMouseDown={onDown}
      onMouseMove={(e) => {
        if (!links.length) return
        const link = linkAt(at(e))
        if (link !== hover) setHover(link)
      }}
      onMouseLeave={() => hover && setHover(null)}
      onContextMenu={(e) =>
        openMenu(e, [
          ...(selection
            ? [
                { label: t('copy'), icon: <Copy size={14} />, shortcut: 'Ctrl+C', onClick: () => copyDocumentText(view, selection.text) },
                { label: t('markup.highlight'), icon: <Highlighter size={14} />, onClick: () => addMark('highlight') },
                { label: t('markup.underline'), icon: <Underline size={14} />, onClick: () => addMark('underline') },
                { label: t('markup.strikeout'), icon: <Strikethrough size={14} />, onClick: () => addMark('strikeout') },
                ...(marked ? [{ label: t('removeMark'), icon: <Eraser size={14} />, onClick: erase }] : []),
                'separator' as const
              ]
            : []),
          { label: t('editText'), icon: <SquarePen size={14} />, onClick: () => openTool('edit') },
          'separator',
          ...pageEntries(view, [page])
        ])
      }
      data-select-layer=""
    >
      {selection?.boxes.map((b, i) => <div key={i} className="pointer-events-none absolute rounded-[1px] bg-[rgb(20_115_230/0.28)]" style={px(b, scale)} />)}
      {selection && first && !dragging && (
        <div
          className="absolute z-20 flex items-center gap-0.5 rounded-lg border border-line bg-surface p-1 text-ink shadow-lg"
          style={barPlace(first, selection.boxes[selection.boxes.length - 1]![3])}
          dir="ltr"
          onMouseDown={(e) => e.stopPropagation()}
          data-selection-toolbar=""
        >
          <MiniButton label={t('markup.highlight')} onClick={() => addMark('highlight')}>
            <Highlighter size={15} />
          </MiniButton>
          <ColourDots colours={HIGHLIGHT_COLOURS} value={view.markStyle.highlight} label={t('markup.highlight')} onPick={(c) => addMark('highlight', c)} />
          <span className="mx-0.5 h-5 w-px bg-line" />
          <MiniButton label={t('markup.underline')} onClick={() => addMark('underline')}>
            <Underline size={15} />
          </MiniButton>
          <MiniButton label={t('markup.strikeout')} onClick={() => addMark('strikeout')}>
            <Strikethrough size={15} />
          </MiniButton>
          {marked && (
            <MiniButton label={t('removeMark')} onClick={erase}>
              <Eraser size={15} />
            </MiniButton>
          )}
          <MiniButton
            label={`${t('copy')} (Ctrl+C)`}
            onClick={() => copyDocumentText(view, selection.text)}
          >
            <Copy size={15} />
          </MiniButton>
          <span className="mx-0.5 h-5 w-px bg-line" />
          <MiniButton
            label={t('editText')}
            onClick={() => {
              updateView(info.id, { selection: null })
              openTool('edit')
            }}
          >
            <SquarePen size={15} />
          </MiniButton>
        </div>
      )}
      {here && around && (
        <>
          <div className="pointer-events-none absolute rounded-[2px] outline-2 outline-[var(--focus)] outline-dashed" style={px(around, scale)} />
          <div
            className="absolute z-20 rounded-lg border border-line bg-surface p-1 text-ink shadow-lg"
            style={barPlace(around, around[3], here.marks.length)}
            dir="ltr"
            onMouseDown={(e) => e.stopPropagation()}
            data-mark-toolbar=""
          >
            <MarkBar marks={here.marks} onColour={(m, colour) => change(m, { kind: 'revise', colour })} onRemove={(m) => change(m, { kind: 'delete' })} />
          </div>
        </>
      )}
    </div>
  )
}

/** The links of a page, read once it comes near the view, and again after each change. */
function usePageLinks(layer: React.RefObject<HTMLDivElement | null>, id: string, revision: number, page: number): PageLink[] {
  const [links, setLinks] = useState<PageLink[]>([])
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    const el = layer.current
    if (!el) return
    const observer = new IntersectionObserver(([e]) => setVisible(!!e?.isIntersecting), { rootMargin: '300px' })
    observer.observe(el)
    return () => observer.disconnect()
  }, [layer])
  useEffect(() => {
    if (!visible) return
    let gone = false
    void window.api.pageLinks(id, page).then((r) => {
      if (!gone) setLinks(r.ok ? r.value : [])
    })
    return () => {
      gone = true
    }
  }, [visible, id, revision, page])
  return links
}
