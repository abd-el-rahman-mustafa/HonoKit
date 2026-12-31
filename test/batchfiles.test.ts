import { expect, it } from 'vitest'
import type { BatchResult, Result } from '@shared/ipc'
import { batchFiles } from '../src/main/batchfiles'

/** A batch goes on past a file that stops the document engine (docs/decisions.md §163). */

const done = (input: string): Result<BatchResult[]> => ({ ok: true, value: [{ input, output: `${input}.out` }] })
const stoppedEngine: Result<BatchResult[]> = { ok: false, error: { code: 'internal', message: 'gone', key: 'error.engineRestarted' } }

it('reports the file that stopped the engine and does the rest', async () => {
  const places: Array<{ at: number; of: number }> = []
  const results = await batchFiles(['a', 'bad', 'c'], () => false, async (file, part) => {
    places.push(part)
    return file === 'bad' ? stoppedEngine : done(file)
  })
  expect(results.map((r) => r.output ?? r.error?.key)).toEqual(['a.out', 'error.fileStoppedEngine', 'c.out'])
  expect(places).toEqual([0, 1, 2].map((at) => ({ at, of: 3 })))
})

it('ends at Stop, inside a file or between two', async () => {
  expect(await batchFiles(['a', 'b', 'c'], () => false, async (file) => (file === 'b' ? { ok: true, value: [] } : done(file)))).toHaveLength(1)
  let asked = 0
  expect(await batchFiles(['a', 'b'], () => asked > 0, async (file) => (asked++, done(file)))).toHaveLength(1)
})
