import { beforeEach, describe, expect, it, vi } from 'vitest'

/** Print… puts what is still being typed into the document before its preview is drawn (docs/decisions.md §155). */

vi.stubGlobal('window', { api: new Proxy({}, { get: () => async () => undefined }) })

interface Store {
  openPrint(id: string, pages?: number[]): Promise<void>
  typing: { set(id: string, field: string, commit: (() => Promise<unknown>) | null): void }
  useStore: { setState(state: object): void; getState(): { dialog: unknown } }
}
// By a variable: the interface's code belongs to the web project, not to the tests' (tsconfig.node.json).
const STORE = '../src/renderer/src/store'
const { openPrint, typing, useStore } = (await import(STORE)) as Store

beforeEach(() => {
  const page = { width: 1, height: 1 }
  useStore.setState({ docs: { d1: { info: { id: 'd1', name: 'a.pdf', dirty: false, revision: 1, pages: [page], rights: {} }, page: 0, selected: [] } }, order: ['d1'], active: 'd1', dialog: null })
})

describe('opening Print while typing', () => {
  it('commits the typing first, then opens', async () => {
    const commit = vi.fn(async () => {
      expect(useStore.getState().dialog).toBeNull()
      return true
    })
    typing.set('d1', 'text-box', commit)
    await openPrint('d1', [0])
    expect(commit).toHaveBeenCalledTimes(1)
    expect(useStore.getState().dialog).toEqual({ kind: 'print', docId: 'd1', pages: [0] })
  })

  it('does not open when the document refuses the text', async () => {
    typing.set('d1', 'text-box', async () => false)
    await openPrint('d1')
    expect(useStore.getState().dialog).toBeNull()
  })
})
