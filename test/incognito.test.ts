import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

const electron = vi.hoisted(() => ({ folder: '', addRecentDocument: vi.fn(), clearRecentDocuments: vi.fn() }))
vi.mock('electron', () => ({
  app: { getPath: () => electron.folder, getPreferredSystemLanguages: () => ['en-US'], addRecentDocument: electron.addRecentDocument, clearRecentDocuments: electron.clearRecentDocuments }
}))

/** Incognito (decisions §150): files used while it is on are written down nowhere. */
describe('incognito', () => {
  const root = mkdtempSync(join(tmpdir(), 'honokit-incognito-'))
  let n = 0
  const onDisk = (): string => readFileSync(join(electron.folder, 'settings.json'), 'utf8')
  /** A fresh start of the app on the same or a new settings file. */
  const start = async (): Promise<typeof import('../src/main/settings')> => {
    vi.resetModules()
    return import('../src/main/settings')
  }
  beforeEach(() => {
    electron.folder = mkdtempSync(join(root, `${n++}-`))
    electron.addRecentDocument.mockReset()
  })
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  it('is off at first, and off for settings written before it existed', async () => {
    expect((await start()).getSettings().incognito).toBe(false)
    writeFileSync(join(electron.folder, 'settings.json'), JSON.stringify({ language: 'ar', recent: ['C:\\a.pdf'] }))
    const s = (await start()).getSettings()
    expect(s).toMatchObject({ language: 'ar', incognito: false, recent: ['C:\\a.pdf'] })
  })

  it('adds nothing to Recent, to Windows or to the settings file, and leaves what was there', async () => {
    const s = await start()
    s.addRecent('C:\\files\\before.pdf')
    expect(electron.addRecentDocument).toHaveBeenCalledTimes(1)
    s.updateSettings({ incognito: true })
    s.addRecent('C:\\files\\older.pdf')
    // Not even moved to the top when it is in the list already.
    s.addRecent('C:\\private\\secret.pdf')
    s.addRecent('C:\\private\\secret.png')
    expect(s.getSettings().recent).toEqual(['C:\\files\\before.pdf'])
    expect(electron.addRecentDocument).toHaveBeenCalledTimes(1)
    s.updateSettings({ recentTab: 'image' })
    expect(onDisk()).not.toContain('secret')
  })

  it('stays on after a restart, and Recent works again once it is off', async () => {
    ;(await start()).updateSettings({ incognito: true })
    const again = await start()
    expect(again.getSettings().incognito).toBe(true)
    again.addRecent('C:\\secret.pdf')
    again.updateSettings({ incognito: false })
    again.addRecent('C:\\open.pdf')
    expect(again.getSettings().recent).toEqual(['C:\\open.pdf'])
  })
})
