import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

const showOpenDialog = vi.hoisted(() => vi.fn())
const showSaveDialog = vi.hoisted(() => vi.fn())
const kept = vi.hoisted(() => ({ openFolder: undefined as string | undefined, incognito: false }))
vi.mock('electron', () => ({ dialog: { showOpenDialog, showSaveDialog } }))
vi.mock('../src/main/settings', () => ({ getSettings: () => kept, updateSettings: (patch: object) => Object.assign(kept, patch) }))

import { forgetUnwrittenFolder, pickOpen, pickSave } from '../src/main/opendialog'

/** The Open window starts in the folder last used (decisions §142). */
describe('Open window', () => {
  const folder = mkdtempSync(join(tmpdir(), 'honokit-open-'))
  const win = {} as Parameters<typeof pickOpen>[0]
  const options = { properties: ['openFile' as const] }
  const answer = (...filePaths: string[]): void => void showOpenDialog.mockResolvedValueOnce({ canceled: filePaths.length === 0, filePaths })
  beforeEach(() => {
    showOpenDialog.mockReset()
    kept.openFolder = undefined
    kept.incognito = false
    forgetUnwrittenFolder()
  })
  afterAll(() => rmSync(folder, { recursive: true, force: true }))

  it('starts next time in the folder of the file chosen', async () => {
    answer(join(folder, 'a.pdf'))
    await pickOpen(win, options)
    expect(showOpenDialog.mock.calls[0]![1]).toEqual(options)
    expect(kept.openFolder).toBe(folder)
    answer()
    await pickOpen(win, options)
    expect(showOpenDialog.mock.calls[1]![1]).toEqual({ ...options, defaultPath: folder })
  })

  it('keeps a chosen folder itself, and keeps it when the window is cancelled', async () => {
    answer(folder)
    await pickOpen(win, { properties: ['openDirectory'] })
    expect(kept.openFolder).toBe(folder)
    answer()
    await pickOpen(win, options)
    expect(kept.openFolder).toBe(folder)
  })

  it('in incognito keeps the folder only until the app closes or incognito ends, and asks Windows not to list the file (§150)', async () => {
    const before = join(folder, 'before')
    mkdirSync(before, { recursive: true })
    kept.openFolder = before
    kept.incognito = true
    const quiet = { properties: ['openFile', 'dontAddToRecent'] }
    answer(join(folder, 'secret.pdf'))
    await pickOpen(win, options)
    expect(showOpenDialog.mock.calls[0]![1]).toEqual({ ...quiet, defaultPath: before })
    expect(kept.openFolder).toBe(before)
    answer()
    await pickOpen(win, options)
    expect(showOpenDialog.mock.calls[1]![1]).toEqual({ ...quiet, defaultPath: folder })
    // Switched off: the folder used in incognito is not offered any more.
    kept.incognito = false
    forgetUnwrittenFolder()
    answer()
    await pickOpen(win, options)
    expect(showOpenDialog.mock.calls[2]![1]).toEqual({ ...options, defaultPath: before })
  })

  it('asks Windows not to list a saved file in incognito, and only then', async () => {
    showSaveDialog.mockResolvedValue({ canceled: true, filePath: '' })
    await pickSave(win, { defaultPath: 'a.pdf' })
    expect(showSaveDialog.mock.calls[0]![1]).toEqual({ defaultPath: 'a.pdf' })
    kept.incognito = true
    await pickSave(win, { defaultPath: 'a.pdf' })
    expect(showSaveDialog.mock.calls[1]![1]).toEqual({ defaultPath: 'a.pdf', properties: ['dontAddToRecent'] })
  })

  it('does not ask for a folder that is gone', async () => {
    kept.openFolder = join(folder, 'gone')
    answer()
    await pickOpen(win, options)
    expect(showOpenDialog.mock.calls[0]![1]).toEqual(options)
  })
})
