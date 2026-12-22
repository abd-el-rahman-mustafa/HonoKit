import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/** The warnings around redaction in the interface's store: marks not applied, and text left behind. */

const info = { id: 'd1', name: 'a.pdf', path: 'C:/a.pdf', dirty: true, revision: 1, pages: [{ width: 1, height: 1 }], rights: {} }
const api = {
  redactMarks: vi.fn(),
  save: vi.fn(),
  pickSavePath: vi.fn(),
  copyPath: vi.fn(),
  apply: vi.fn(),
  getSettings: vi.fn(),
  setUnsaved: vi.fn()
}
vi.stubGlobal('window', { api: new Proxy(api, { get: (o, k) => (o as Record<string | symbol, unknown>)[k] ?? (async () => undefined) }) })

type Shown = { kind: 'confirm'; back?: string; action: string; message: string; resolve: (ok: boolean) => void } | { kind: 'notice'; title: string; message: string; close: () => void } | { kind: 'shortcuts' } | null
interface Store {
  apply(id: string, op: { op: string }, label: string): Promise<unknown>
  marksChecked(id: string, action: 'save' | 'share'): Promise<boolean>
  save(id: string, as?: boolean): Promise<boolean>
  setDialog(dialog: Shown): void
  useStore: { getState(): { dialog: Shown; toasts: unknown[] }; setState(state: object): void }
}
// By a variable: the interface's code belongs to the web project, not to the tests' (tsconfig.node.json).
const STORE = '../src/renderer/src/store'
const { apply, marksChecked, save, setDialog, useStore } = (await import(STORE)) as Store

const dialog = (): Shown => useStore.getState().dialog
const mark = { page: 0, box: [0, 0, 10, 10] }

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  useStore.setState({ docs: { d1: { info, page: 0, selected: [], search: null } }, order: ['d1'], active: 'd1', toasts: [], jobs: {}, dialog: null, settings: { language: 'en', saveMode: 'replace' } })
  api.save.mockResolvedValue({ ok: true, value: info })
  api.pickSavePath.mockResolvedValue('C:/b.pdf')
})
afterEach(() => vi.useRealTimers())

async function warned(): Promise<Extract<Shown, { kind: 'confirm' }>> {
  await vi.waitFor(() => expect(dialog()?.kind).toBe('confirm'))
  return dialog() as Extract<Shown, { kind: 'confirm' }>
}

describe('redaction marks not applied', () => {
  it.each([
    ['Save', false],
    ['Save as', true]
  ])('%s warns; Go back writes nothing', async (_name, as) => {
    api.redactMarks.mockResolvedValue({ ok: true, value: [mark] })
    const saving = save('d1', as)
    const d = await warned()
    expect([d.back, d.action]).toEqual(['Go back', 'Save anyway'])
    expect(d.message).toContain('still in the file')
    d.resolve(false)
    expect(await saving).toBe(false)
    expect(api.save).not.toHaveBeenCalled()
    expect(api.pickSavePath).not.toHaveBeenCalled()
  })

  it('Save anyway saves', async () => {
    api.redactMarks.mockResolvedValue({ ok: true, value: [mark] })
    const saving = save('d1')
    ;(await warned()).resolve(true)
    expect(await saving).toBe(true)
    expect(api.save).toHaveBeenCalledOnce()
  })

  it('Share warns before anything is readied', async () => {
    api.redactMarks.mockResolvedValue({ ok: true, value: [mark] })
    const sharing = marksChecked('d1', 'share')
    const d = await warned()
    expect(d.action).toBe('Share anyway')
    d.resolve(false)
    expect(await sharing).toBe(false)
  })

  it('without marks, saves without asking', async () => {
    api.redactMarks.mockResolvedValue({ ok: true, value: [] })
    expect(await save('d1')).toBe(true)
    expect(dialog()).toBeNull()
  })
})

describe('text left under the marks after applying', () => {
  const result = (key: string) => ({ ok: true, value: { doc: info, note: { key, values: { areas: 1, pages: 1, leftover: 7 } } } })

  it('is a dialog that stays until it is closed, not a toast', async () => {
    api.apply.mockResolvedValue(result('note.redactLeftover'))
    await apply('d1', { op: 'redactApply' }, 'Redact')
    vi.advanceTimersByTime(60_000)
    const d = dialog()
    if (d?.kind !== 'notice') throw new Error('no notice')
    expect(d.title).toContain('do not share')
    expect(d.message).toContain('7')
    expect(useStore.getState().toasts).toHaveLength(0)
    d.close()
    expect(dialog()).toBeNull()
  })

  it('gives back the dialog it came over', async () => {
    api.apply.mockResolvedValue(result('note.redactLeftover'))
    setDialog({ kind: 'shortcuts' })
    await apply('d1', { op: 'redactApply' }, 'Redact')
    const d = dialog()
    if (d?.kind !== 'notice') throw new Error('no notice')
    d.close()
    expect(dialog()?.kind).toBe('shortcuts')
  })

  it('letters only partly under a mark are told about in a dialog too', async () => {
    const r = result('note.redacted')
    api.apply.mockResolvedValue({ ...r, value: { ...r.value, note: { key: 'note.redacted', values: { areas: 1, pages: 1, leftover: 0, partly: 3 } } } })
    await apply('d1', { op: 'redactApply' }, 'Redact')
    const d = dialog()
    if (d?.kind !== 'notice') throw new Error('no notice')
    expect(d.message).toContain('3 letters only partly under the marks')
    expect(d.message).toContain('Checked')
  })

  it('a clean result stays a toast', async () => {
    api.apply.mockResolvedValue(result('note.redacted'))
    await apply('d1', { op: 'redactApply' }, 'Redact')
    expect(dialog()).toBeNull()
    expect(useStore.getState().toasts).toHaveLength(1)
  })
})
