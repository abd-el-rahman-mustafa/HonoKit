import { join } from 'node:path'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { embedFace } from '@engine/fonts'
import { free, mupdf, openPdf } from '@engine/mupdf'
import { extractLines, extractText } from '@engine/text'
import { applyOperation } from '@ops/index'
import { typingInField } from '@shared/pagekeys'
import { beforeWindowCloses, PendingTyping, TextBoxTyping, unsavedIds, type BoxOutcome } from '@shared/typing'
import { translate } from '../src/renderer/src/i18n'
import { makeLatinPdf } from './fixtures'

/** Words typed in a text box, or already on the page, are never lost by Edit text and Format all text. */

const UNMAPPED = String.fromCharCode(0xfffd)

describe('a text box holds its typing until the document takes it', () => {
  function box(answer: () => Promise<unknown>) {
    const typing = new PendingTyping()
    const session = new TextBoxTyping(typing, 'doc')
    const seen = { applied: 0, accepted: 0, refused: 0 }
    const outcome: BoxOutcome = { accepted: () => void seen.accepted++, refused: () => void seen.refused++ }
    const commit = (): Promise<boolean> =>
      session.commit(
        () => {
          seen.applied++
          return answer()
        },
        commit,
        outcome
      )
    return { typing, session, seen, commit }
  }

  it('counts as unsaved work, and Save commits it first', async () => {
    const { typing, session, seen, commit } = box(async () => ({ doc: {} }))
    session.track(commit)
    expect(unsavedIds(['doc'], () => false, typing)).toEqual(['doc'])
    expect(await typing.commit('doc')).toBe(true)
    expect(seen).toEqual({ applied: 1, accepted: 1, refused: 0 })
    expect(typing.has('doc')).toBe(false)
  })

  it('stays open, still unsaved, when the edit is refused; the next try can succeed', async () => {
    let refuse = true
    const { typing, session, seen, commit } = box(async () => (refuse ? undefined : {}))
    session.track(commit)
    expect(await typing.commit('doc')).toBe(false)
    expect(seen).toEqual({ applied: 1, accepted: 0, refused: 1 })
    expect(session.done).toBe(false)
    expect(typing.has('doc')).toBe(true)
    // Closing the window: it stays open.
    expect(await beforeWindowCloses(['doc'], typing, () => false)).toBeNull()
    refuse = false
    expect(await commit()).toBe(true)
    expect(seen.accepted).toBe(1)
    expect(typing.has('doc')).toBe(false)
  })

  it('keeps the words when applying fails outright', async () => {
    const { typing, seen, commit } = box(() => Promise.reject(new Error('no answer')))
    expect(await commit()).toBe(false)
    expect(seen.refused).toBe(1)
    expect(typing.has('doc')).toBe(true)
  })

  it('is applied once, and Save waits for a change already on its way', async () => {
    let finish: (value: unknown) => void = () => {}
    const { typing, seen, commit } = box(() => new Promise((resolve) => (finish = resolve)))
    const clicked = commit()
    const saved = typing.commit('doc')
    let waited = true
    void saved.then(() => (waited = false))
    await new Promise((r) => setTimeout(r, 5))
    expect(waited).toBe(true)
    finish({})
    expect(await Promise.all([clicked, saved, commit()])).toEqual([true, true, true])
    expect(seen).toEqual({ applied: 1, accepted: 1, refused: 0 })
  })

  it('does not wait for itself: applying a change commits the typing of the document first', async () => {
    const typing = new PendingTyping()
    const session = new TextBoxTyping(typing, 'doc')
    // As apply() does: whatever is being typed goes in before the change.
    const work = async (): Promise<unknown> => ((await typing.commit('doc')) ? {} : undefined)
    const commit = (): Promise<boolean> => session.commit(work, commit, { accepted: () => {}, refused: () => {} })
    session.track(commit)
    expect(await Promise.race([typing.commit('doc'), new Promise((r) => setTimeout(() => r('stuck'), 200))])).toBe(true)
  })

  it('lets go of nothing-new and given-up boxes without applying anything', async () => {
    const plain = box(async () => ({}))
    let closed = false
    expect(await plain.session.commit(null, plain.commit, { accepted: () => (closed = true), refused: () => {} })).toBe(true)
    expect(closed).toBe(true)
    const given = box(async () => ({}))
    given.session.track(given.commit)
    given.session.drop()
    expect(given.typing.has('doc')).toBe(false)
    await given.commit()
    expect(given.seen.applied).toBe(0)
  })

  it('has the keys while it is typed in, though it is no input field', () => {
    const editor = { tagName: 'DIV', isContentEditable: true } as unknown as Element
    expect(typingInField({ activeElement: editor, querySelector: () => null })).toBe(true)
  })
})

describe('the document waits for typing it refused', () => {
  const api = { opening: false, setUnsaved: vi.fn(), save: vi.fn(), apply: vi.fn(), undo: vi.fn(), close: vi.fn() }
  // By path: the store belongs to the window's own type check, not this one's.
  const load = async (): Promise<Record<string, (...a: unknown[]) => Promise<unknown>> & { typing: PendingTyping; useStore: { setState(s: unknown): void; getState(): { docs: Record<string, unknown> } } }> =>
    import(/* @vite-ignore */ join(import.meta.dirname, '..', 'src', 'renderer', 'src', 'store.ts'))
  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    vi.stubGlobal('window', { api })
  })

  it('does not save, change, undo or close it', async () => {
    const store = await load()
    store.useStore.setState({ docs: { doc: { info: { id: 'doc', name: 'a.pdf', path: 'a.pdf', dirty: false, pages: [{}] } } }, order: ['doc'], active: 'doc' })
    // Refused every time, and registered again, as a text box does.
    const refuse = async (): Promise<boolean> => {
      store.typing.set('doc', 'text-box', refuse)
      return false
    }
    store.typing.set('doc', 'text-box', refuse)
    expect(await store.save!('doc')).toBe(false)
    expect(await store.apply!('doc', { op: 'rotate', pages: [0], angle: 90 }, 'Rotate')).toBeUndefined()
    await store.undo!('doc')
    await store.closeDoc!('doc')
    for (const call of [api.save, api.apply, api.undo, api.close]) expect(call).not.toHaveBeenCalled()
    expect(store.useStore.getState().docs['doc']).toBeDefined()
    // "Close without saving" still closes.
    await store.closeDoc!('doc', true)
    expect(api.close).toHaveBeenCalledOnce()
  })
})

// --- Format all text ---------------------------------------------------------------------------

/** Readable lines around one in a font without a character map: every letter of it reads as U+FFFD. */
async function withUnreadable(options: { only?: boolean; gap?: number; word?: boolean } = {}): Promise<Uint8Array> {
  const pdf = await PDFDocument.create()
  const latin = await pdf.embedFont(StandardFonts.Helvetica)
  const arabic = await embedFace(pdf, 'arabic')
  const page = pdf.addPage([500, 400])
  const line = 'يومية سياسية مستقلة أسسها سنة'
  const y = 240
  const gap = options.gap ?? 60
  if (!options.only) page.drawText('Readable heading', { x: 40, y: y + gap, size: 20, font: latin })
  if (options.word) {
    // Most of the line is readable; its last word is not.
    page.drawText('Diesel price this month 2.85', { x: 40, y, size: 12, font: latin })
    page.drawText('ديزل', { x: 40 + latin.widthOfTextAtSize('Diesel price this month 2.85 ', 12), y, size: 12, font: arabic })
  } else page.drawText(line, { x: 40, y, size: 18, font: arabic })
  if (!options.only) page.drawText('The body text stays text.', { x: 40, y: y - gap, size: 12, font: latin })
  const doc = mupdf.Document.openDocument(new Uint8Array(await pdf.save()), 'application/pdf').asPDF()!
  try {
    doc.findPage(0).getInheritable('Resources').get('Font').forEach((value) => {
      const dict = value.resolve()
      if (dict.get('Subtype').toString() === '/Type0') dict.delete('ToUnicode')
    })
    return new Uint8Array(doc.saveToBuffer('').asUint8Array())
  } finally {
    doc.destroy()
  }
}

/** The page drawn, only the band between two heights (points from the top). */
function pixels(bytes: Uint8Array, top: number, bottom: number): string {
  const doc = openPdf(bytes)
  try {
    const pix = doc.loadPage(0).toPixmap(mupdf.Matrix.scale(2, 2), mupdf.ColorSpace.DeviceGray, false, true)
    const data = pix.getPixels()
    const row = pix.getStride()
    return Buffer.from(data.slice(top * 2 * row, bottom * 2 * row)).toString('base64')
  } finally {
    free(doc)
  }
}
const unreadableLines = (bytes: Uint8Array): Array<{ text: string; box: number[] }> => {
  const doc = openPdf(bytes)
  try {
    return extractLines(doc, 0)
      .filter((l) => l.text.includes(UNMAPPED))
      .map((l) => ({ text: l.text, box: l.box.map((v) => Math.round(v * 10) / 10) }))
  } finally {
    free(doc)
  }
}

describe('Format all text leaves text it cannot read', () => {
  it('exactly as it was, changes the rest, and says how many', async () => {
    const src = await withUnreadable()
    const before = unreadableLines(src)
    expect(before.length).toBeGreaterThan(0)
    const { bytes, note } = await applyOperation(src, { op: 'formatText', scale: 1.25, colour: '#cc0000' })
    expect(unreadableLines(bytes)).toEqual(before)
    // Its band of the page, to the pixel (baseline 160 from the top, 18 pt).
    expect(pixels(bytes, 140, 172)).toBe(pixels(src, 140, 172))
    expect(note).toEqual({ key: 'note.formattedSome', values: { count: 2, skipped: 1, dropped: 0 } })
    const doc = openPdf(bytes)
    try {
      expect(extractText(doc, 0)).toContain('Readable heading')
      const body = extractLines(doc, 0).find((l) => l.text.includes('body text'))!
      expect(body.box[3] - body.box[1]).toBeGreaterThan(16)
    } finally {
      free(doc)
    }
  })

  it('also when only one word of the paragraph cannot be read', async () => {
    const src = await withUnreadable({ word: true })
    const { bytes, note } = await applyOperation(src, { op: 'formatText', colour: '#cc0000' })
    expect(pixels(bytes, 140, 172)).toBe(pixels(src, 140, 172))
    expect(note?.values).toMatchObject({ count: 2, skipped: 1 })
  })

  it('also when other lines are set tight against it', async () => {
    const src = await withUnreadable({ gap: 9 })
    const before = unreadableLines(src)
    const { bytes } = await applyOperation(src, { op: 'formatText', colour: '#cc0000' }).catch(() => ({ bytes: src }))
    expect(unreadableLines(bytes)).toEqual(before)
  })

  it('changes nothing, and says why, when none of it can be read', async () => {
    const src = await withUnreadable({ only: true })
    await expect(applyOperation(src, { op: 'formatText', scale: 1.5 })).rejects.toMatchObject({ code: 'unsupported', key: 'error.formatUnreadable' })
  })

  it('has its messages in English and Arabic', () => {
    for (const key of ['note.formattedSome', 'note.formattedSomeDropped', 'error.formatUnreadable'] as const) {
      const [en, ar] = (['en', 'ar'] as const).map((l) => translate(l, key, { count: 2, skipped: 7, dropped: 3 }))
      expect(ar).not.toBe(en)
      if (key !== 'error.formatUnreadable') for (const s of [en, ar]) expect(s).toContain('7')
    }
  })
})

describe('Replace all can be stopped', () => {
  it('while it runs, on many pages or within one', async () => {
    for (const pages of [30, 1]) {
      const stop = new AbortController()
      const work = applyOperation(await makeLatinPdf(pages), { op: 'replaceAll', find: 'a', replace: 'o' }, { signal: stop.signal })
      setTimeout(() => stop.abort(), 0)
      await expect(work, `${pages} pages`).rejects.toMatchObject({ code: 'cancelled' })
    }
  })
})

describe('Format all text can be watched and stopped', () => {
  it('reports progress from page to page', async () => {
    const seen: number[] = []
    await applyOperation(await makeLatinPdf(4), { op: 'formatText', scale: 1.2 }, { progress: (f) => void seen.push(f) })
    expect(seen).toEqual([...seen].sort((a, b) => a - b))
    expect(seen.filter((f) => f > 0 && f < 1).length).toBeGreaterThanOrEqual(3)
    expect(seen.at(-1)).toBe(1)
  })

  it('stops when asked while it runs', async () => {
    const stop = new AbortController()
    let last = 0
    const work = applyOperation(await makeLatinPdf(30), { op: 'formatText', scale: 1.2 }, { progress: (f) => void (last = f), signal: stop.signal })
    // As in the worker: Stop is another message, read only when the work lets go for a moment.
    setTimeout(() => stop.abort(), 0)
    await expect(work).rejects.toMatchObject({ code: 'cancelled' })
    expect(last).toBeLessThan(1)
  })
})
