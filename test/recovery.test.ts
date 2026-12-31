import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { readingPage, withoutReading, withReading } from '@shared/reading'
import { Recovery } from '../src/worker/recovery'
import { Sessions } from '../src/worker/sessions'
import { makeLatinPdf } from './fixtures'

/** Unsaved work outlives the app (docs/decisions.md §163), and nothing else is kept. */

let dir: string
let folder: string
let path: string
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'powerpdf-recovery-'))
  folder = join(dir, 'recovery')
  path = join(dir, 'a.pdf')
  writeFileSync(path, await makeLatinPdf(3))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const start = (on = true): Sessions => new Sessions(new Recovery(folder, on, 0))
const kept = (): string[] => (existsSync(folder) ? readdirSync(folder) : [])
/** What the worker does after every request, and the moment that passes until it is written. */
async function settle(s: Sessions): Promise<void> {
  s.keepUnsaved()
  await s.recovery.flush()
}

it('gives back the changes a crash left behind, still unsaved, at their own file', async () => {
  const one = start()
  const { id } = await one.openFile(path)
  await settle(one)
  expect(kept()).toEqual([])
  await one.apply(id, { op: 'delete', pages: [0] } as never)
  await settle(one)
  // The process ends here: nothing is closed.
  const two = start()
  const [found] = await two.recoverable()
  expect(found).toMatchObject({ id, name: 'a.pdf', path })
  const back = await two.recover(id)
  expect(back).toMatchObject({ id, name: 'a.pdf', path, dirty: true })
  expect(back.pages).toHaveLength(2)
  await settle(two)
  expect(await two.recoverable()).toEqual([])
  // Kept until it is saved.
  expect(kept()).toHaveLength(2)
  await two.save(id, join(dir, 'saved.pdf'))
  await settle(two)
  expect(kept()).toEqual([])
})

it('keeps nothing that was saved, undone or closed', async () => {
  const s = start()
  const { id } = await s.openFile(path)
  const change = (): Promise<unknown> => s.apply(id, { op: 'rotate', pages: [0], angle: 90 } as never)
  await change()
  await settle(s)
  expect(kept()).toHaveLength(2)
  s.undo(id)
  await settle(s)
  expect(kept()).toEqual([])
  await change()
  await settle(s)
  s.close(id)
  await settle(s)
  expect(kept()).toEqual([])
  // Closed while it was still to be written.
  const other = s.openBytes('new.pdf', readFileSync(path)).id
  s.keepUnsaved()
  s.close(other)
  await settle(s)
  expect(kept()).toEqual([])
})

it('keeps nothing in incognito, and removes what is there when it is turned on', async () => {
  const s = start()
  s.openBytes('new.pdf', readFileSync(path))
  await settle(s)
  expect(kept()).toHaveLength(2)
  s.recovery.setOn(false)
  await settle(s)
  expect(kept()).toEqual([])
  s.recovery.setOn(true)
  await settle(s)
  expect(kept()).toHaveLength(2)
})

it('opens it as a new document when its file is open already or gone', async () => {
  const one = start()
  const { id } = await one.openFile(path)
  await one.apply(id, { op: 'delete', pages: [0] } as never)
  await settle(one)
  const two = start()
  await two.openFile(path)
  expect((await two.recover(id)).path).toBeNull()
  const three = start()
  rmSync(path)
  expect(await three.recover(id)).toMatchObject({ name: 'a.pdf', path: null })
})

it('asks for the password of a protected one, and never writes it down', async () => {
  const one = start()
  const { id } = await one.openFile(path)
  await one.apply(id, { op: 'protect', userPassword: 'letmein-77' } as never)
  await settle(one)
  for (const file of kept()) expect(readFileSync(join(folder, file)).includes('letmein-77')).toBe(false)
  const two = start()
  await expect(two.recover(id)).rejects.toMatchObject({ code: 'password-required' })
  expect(await two.recoverable()).toHaveLength(1)
  expect((await two.recover(id, 'letmein-77')).pages).toHaveLength(3)
})

it('discards what is not wanted, passes over half a pair, and follows an engine that was replaced', async () => {
  const one = start()
  const { id } = await one.openFile(path)
  await one.apply(id, { op: 'delete', pages: [0] } as never)
  await settle(one)
  const next = start()
  next.restore(structuredClone(one.rescue()))
  await next.save(id, join(dir, 'b.pdf'))
  await settle(next)
  expect(kept()).toEqual([])

  await one.apply(id, { op: 'delete', pages: [0] } as never)
  await settle(one)
  const two = start()
  await two.recovery.discard(['../../a', id])
  expect(kept()).toEqual([])
  expect(existsSync(path)).toBe(true)
  writeFileSync(join(folder, '00000000-0000-4000-8000-000000000000.json'), '{"name":"half')
  expect(await two.recoverable()).toEqual([])
})

it('remembers the page a file was left at', () => {
  const list = withReading(withReading([], 'C:\\a.pdf', 4), 'C:\\b.pdf', 2)
  expect(readingPage(list, 'c:\\A.pdf', 10)).toBe(4)
  expect(readingPage(list, 'C:\\a.pdf', 3)).toBe(0)
  expect(readingPage(list, 'C:\\other.pdf', 9)).toBe(0)
  expect(withReading(list, 'C:\\a.pdf', 0).map((r) => r.path)).toEqual(['C:\\b.pdf'])
  expect(withoutReading(list, 'C:\\B.PDF')).toHaveLength(1)
  expect(withoutReading(list)).toEqual([])
})
