import { beforeEach, describe, expect, it, vi } from 'vitest'

/** Extract with "delete pages after": the pages leave the document only once they are kept elsewhere. */

const page = { width: 1, height: 1 }
const info = { id: 'd1', name: 'a.pdf', path: 'C:/a.pdf', dirty: false, revision: 1, pages: [page, page, page], rights: {} }
const made = { ...info, id: 'd2', name: 'b.pdf', path: null, pages: [page] }
const failed = { ok: false, error: { code: 'unknown', message: 'The disk is full.' } }
const api = { apply: vi.fn(), split: vi.fn(), extract: vi.fn(), pickFolder: vi.fn() }
vi.stubGlobal('window', { api: new Proxy(api, { get: (o, k) => (o as Record<string | symbol, unknown>)[k] ?? (async () => undefined) }) })

interface Store {
  extractPagesAs(id: string, pages: number[], each: boolean, remove: boolean): Promise<boolean>
  useStore: { setState(state: object): void }
}
// By a variable: the interface's code belongs to the web project, not to the tests' (tsconfig.node.json).
const STORE = '../src/renderer/src/store'
const { extractPagesAs, useStore } = (await import(STORE)) as Store

beforeEach(() => {
  vi.clearAllMocks()
  useStore.setState({ docs: { d1: { info, page: 0, selected: [0], search: null } }, order: ['d1'], active: 'd1', toasts: [], jobs: {}, dialog: null, settings: { language: 'en', saveMode: 'replace' } })
  api.pickFolder.mockResolvedValue('C:/out')
  api.apply.mockResolvedValue({ ok: true, value: { doc: { ...info, revision: 2, pages: [page, page] } } })
})

describe('extract, then delete the pages', () => {
  it('keeps the pages when their files could not be written', async () => {
    api.split.mockResolvedValue(failed)
    expect(await extractPagesAs('d1', [0], true, true)).toBe(false)
    expect(api.apply).not.toHaveBeenCalled()
  })

  it('keeps the pages when the new document could not be made', async () => {
    api.extract.mockResolvedValue(failed)
    expect(await extractPagesAs('d1', [0], false, true)).toBe(false)
    expect(api.apply).not.toHaveBeenCalled()
  })

  it.each([true, false])('deletes them once they are kept (a file per page: %s)', async (each) => {
    api.split.mockResolvedValue({ ok: true, value: ['C:/out/a - 1.pdf'] })
    api.extract.mockResolvedValue({ ok: true, value: made })
    expect(await extractPagesAs('d1', [0], each, true)).toBe(true)
    expect(api.apply).toHaveBeenCalledWith('d1', { op: 'delete', pages: [0] })
  })
})
