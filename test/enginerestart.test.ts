import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PDFDocument } from 'pdf-lib'
import { afterAll, expect, it } from 'vitest'
import { engineBroken } from '@engine/health'
import { Sessions } from '../src/worker/sessions'
import { makeLatinPdf } from './fixtures'

/**
 * A file that breaks MuPDF must not take the other documents with it (decisions §157). This file
 * runs in a process of its own, as every test file does: the last test leaves its engine broken.
 */

const dir = mkdtempSync(join(tmpdir(), 'powerpdf-test-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

/** Forms drawing forms, deeper than MuPDF's stack holds. */
async function nested(depth: number): Promise<Uint8Array> {
  const pdf = await PDFDocument.create()
  const c = pdf.context
  let inner = c.register(c.stream('0 0 9 9 re f', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 600, 800] }))
  for (let i = 0; i < depth; i++) inner = c.register(c.stream('/X Do', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 600, 800], Resources: { XObject: { X: inner } } }))
  const page = pdf.addPage([600, 800])
  page.node.set(c.obj('Contents') as never, c.register(c.stream('/X Do')))
  page.node.set(c.obj('Resources') as never, c.obj({ XObject: { X: inner } }))
  return new Uint8Array(await pdf.save({ useObjectStreams: false }))
}

async function twoOpen(): Promise<{ sessions: Sessions; a: string; b: string }> {
  const sessions = new Sessions()
  const path = join(dir, 'a.pdf')
  writeFileSync(path, await makeLatinPdf(3))
  const a = (await sessions.openFile(path)).id
  const b = sessions.openBytes('b.pdf', await makeLatinPdf(2)).id
  await sessions.apply(a, { op: 'rotate', pages: [0], angle: 90 } as never)
  await sessions.apply(a, { op: 'delete', pages: [2] } as never)
  sessions.undo(a)
  return { sessions, a, b }
}

it('hands the open documents to a new engine with their changes, undo steps and places', async () => {
  const { sessions, a, b } = await twoOpen()
  const was = sessions.info(a)
  // As it crosses from one process to the other.
  const next = new Sessions()
  const { docs, closed } = next.restore(structuredClone(sessions.rescue(b)))
  expect(closed).toEqual([])
  expect(docs.map((d) => d.id)).toEqual([a, b])
  expect(docs[0]).toEqual({ ...was, revision: was.revision + 1 })
  expect(docs[1]).toMatchObject({ dirty: true, path: null })
  expect(next.redo(a).pages).toHaveLength(2)
  next.undo(a)
  expect(next.undo(a)).toMatchObject({ dirty: false, canUndo: false })
  // A later change is not taken for one the old engine made.
  await next.apply(a, { op: 'rotate', pages: [1], angle: 90 } as never)
  expect(next.info(a).dirty).toBe(true)
  sessions.closeAll()
  next.closeAll()
})

it('leaves a document closed that broke the engine twice', async () => {
  const { sessions, a, b } = await twoOpen()
  const second = new Sessions()
  second.restore(sessions.rescue(b))
  const third = new Sessions()
  const now = third.restore(second.rescue(b))
  expect(now.closed).toEqual(['b.pdf'])
  expect(now.docs.map((d) => d.id)).toEqual([a])
  for (const s of [sessions, second, third]) s.closeAll()
})

it('knows a broken engine from a file that merely fails', async () => {
  const { sessions, a } = await twoOpen()
  expect(() => sessions.openBytes('bad.pdf', new Uint8Array([1, 2, 3]))).toThrow()
  expect(engineBroken()).toBe(false)
  // Some fifteen deep is ordinary work, and leaves it well.
  const some = sessions.openBytes('some.pdf', await nested(15))
  sessions.pageText(some.id, 0)
  expect(engineBroken()).toBe(false)
  const deep = sessions.openBytes('deep.pdf', await nested(80))
  expect(() => sessions.pageText(deep.id, 0)).toThrow()
  expect(engineBroken()).toBe(true)
  // The documents can still be handed over: nothing of them is in the engine.
  expect(sessions.rescue(deep.id).docs.map((d) => d.id)).toContain(a)
})
