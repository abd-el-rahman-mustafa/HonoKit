import { describe, expect, it } from 'vitest'
import { pageMarkups } from '@engine/markup'
import { free, mupdf, openPdf, saveBytes } from '@engine/mupdf'
import { applyOperation } from '@ops/index'
import { makeLatinPdf } from './fixtures'

/** A comment its author locked (flag bit 8) is not deleted, moved or changed (docs/decisions.md §160). */

const PRINT = 4
const LOCKED = 128

interface Note {
  text: string
  flags?: number
  /** The text of the comment it answers. */
  answers?: string
}

/** Notes along the first page, in the order given. */
async function withNotes(...notes: Note[]): Promise<Uint8Array> {
  const doc = openPdf(await makeLatinPdf(1))
  const page = doc.loadPage(0) as mupdf.PDFPage
  try {
    const made = new Map<string, mupdf.PDFAnnotation>()
    notes.forEach(({ text, flags = PRINT, answers }, i) => {
      const a = page.createAnnotation(i === 0 ? 'Square' : 'Text')
      a.setRect([60 + i * 40, 200, 90 + i * 40, 230])
      a.setContents(text)
      a.setFlags(flags)
      if (answers) a.getObject().put('IRT', made.get(answers)!.getObject())
      a.update()
      made.set(text, a)
    })
    return saveBytes(doc)
  } finally {
    free(page, doc)
  }
}

const marks = (bytes: Uint8Array): ReturnType<typeof pageMarkups> => {
  const doc = openPdf(bytes)
  try {
    return pageMarkups(doc, 0)
  } finally {
    free(doc)
  }
}

const change = async (bytes: Uint8Array, text: string, what: object): Promise<string[]> => {
  const m = marks(bytes).find((x) => x.text === text)!
  const out = await applyOperation(bytes, { op: 'changeMarkup', page: 0, index: m.index, box: m.box, change: what as never })
  return marks(out.bytes).map((x) => x.text)
}

describe('a locked comment', () => {
  it('is not deleted, moved or changed', async () => {
    const src = await withNotes({ text: 'Locked', flags: PRINT | LOCKED })
    for (const what of [{ kind: 'delete' }, { kind: 'move', dx: 5, dy: 5 }, { kind: 'revise', text: 'New' }, { kind: 'revise', colour: '#ff0000' }])
      await expect(change(src, 'Locked', what)).rejects.toMatchObject({ key: 'error.markupLocked' })
    expect(marks(src)[0]!.movable).toBe(false)
  })

  it('keeps the comment it answers, at any depth', async () => {
    const src = await withNotes({ text: 'Question' }, { text: 'Answer', answers: 'Question' }, { text: 'Locked', answers: 'Answer', flags: PRINT | LOCKED }, { text: 'Other' })
    for (const text of ['Question', 'Answer']) await expect(change(src, text, { kind: 'delete' })).rejects.toMatchObject({ key: 'error.replyLocked' })
    expect(await change(src, 'Other', { kind: 'delete' })).toEqual(['Question', 'Answer', 'Locked'])
    // What it answers can still be changed; only deleting it would take the locked one along.
    expect(await change(src, 'Question', { kind: 'revise', text: 'Asked' })).toContain('Asked')
  })

  it('others are changed and deleted as before, a locked one elsewhere on the page or not', async () => {
    const src = await withNotes({ text: 'Free' }, { text: 'Reply', answers: 'Free' }, { text: 'Locked', flags: PRINT | LOCKED })
    expect(marks(src)[0]!.movable).toBe(true)
    expect(await change(src, 'Free', { kind: 'delete' })).toEqual(['Locked'])
    expect(await change(src, 'Free', { kind: 'move', dx: 5, dy: 5 })).toEqual(['Free', 'Reply', 'Locked'])
  })

  it('goes with redaction when it lies under a mark', async () => {
    const src = await withNotes({ text: 'Locked', flags: PRINT | LOCKED }, { text: 'Locked reply', answers: 'Locked', flags: PRINT | LOCKED })
    const box = marks(src)[0]!.box
    const marked = await applyOperation(src, { op: 'redactMark', marks: [{ page: 0, box }] })
    const done = await applyOperation(marked.bytes, { op: 'redactApply' })
    expect(marks(done.bytes)).toEqual([])
  })
})
