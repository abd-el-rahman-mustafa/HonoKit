import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { UpdateState } from '@shared/ipc'

const app = vi.hoisted(() => ({ isPackaged: true }))
const fake = vi.hoisted(() => ({ updater: null as unknown }))
vi.mock('electron', () => ({ app }))
vi.mock('electron-updater', () => {
  class CancellationToken {
    cancelled = false
    stop: (() => void) | null = null
    cancel(): void {
      this.cancelled = true
      this.stop?.()
    }
  }
  return {
    default: {
      get autoUpdater() {
        return fake.updater
      },
      CancellationToken
    }
  }
})

type Token = { cancelled: boolean; stop: (() => void) | null }
class FakeUpdater extends EventEmitter {
  checkForUpdates = vi.fn()
  quitAndInstall = vi.fn()
  finish: (error?: Error) => void = () => undefined
  downloadUpdate = vi.fn(
    (token: Token) =>
      new Promise<string[]>((resolve, reject) => {
        this.finish = (error) => (error ? reject(error) : resolve([]))
        token.stop = () => reject(new Error('cancelled'))
      })
  )
}

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
const HOUR = 60 * 60 * 1000
const NEW = { isUpdateAvailable: true, updateInfo: { version: '0.26.0', files: [{ url: 'x', sha512: '', size: 174_000_000 }], releaseNotes: [{ version: '0.26.0', note: '<h2>What&#39;s new</h2><p>Faster.</p>' }] } }

/** The update's steps (decisions §150). */
describe('updater', () => {
  let auto: FakeUpdater
  let seen: UpdateState[]
  let kept: string[]
  const make = async () => {
    vi.resetModules()
    const { Updater } = await import('../src/main/updater')
    return new Updater(
      (s) => seen.push(s),
      (u) => kept.push(u.version)
    )
  }
  beforeEach(() => {
    vi.useFakeTimers()
    // As an installed copy on Windows, wherever the tests run.
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
    vi.stubEnv('PORTABLE_EXECUTABLE_DIR', '')
    app.isPackaged = true
    fake.updater = auto = new FakeUpdater()
    seen = []
    kept = []
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
    Object.defineProperty(process, 'platform', platform)
  })

  it('finds a version with its notes and size, downloads it on request, and is ready', async () => {
    auto.checkForUpdates.mockResolvedValue(NEW)
    const u = await make()
    await u.check()
    expect(seen.map((s) => s.state)).toEqual(['checking', 'available'])
    expect(u.current()).toMatchObject({ version: '0.26.0', canInstall: true, size: 174_000_000, notes: [{ version: '0.26.0', blocks: [{ kind: 'text', parts: [{ text: 'Faster.' }] }] }] })
    expect(auto.downloadUpdate).not.toHaveBeenCalled()
    const running = u.download()
    // Said at once, before the first bytes; a second click starts nothing.
    expect(u.current()).toMatchObject({ state: 'downloading', percent: 0, total: 174_000_000 })
    void u.download()
    expect(auto.downloadUpdate).toHaveBeenCalledTimes(1)
    auto.emit('download-progress', { percent: 41.6, transferred: 72_000_000, total: 174_000_000 })
    expect(u.current()).toMatchObject({ state: 'downloading', percent: 42, transferred: 72_000_000 })
    auto.emit('update-downloaded', { version: '0.26.0' })
    auto.finish()
    await running
    expect(u.current()).toMatchObject({ state: 'ready', version: '0.26.0', notes: [{ version: '0.26.0' }] })
    expect(kept).toEqual(['0.26.0'])
    u.install()
    expect(auto.quitAndInstall).toHaveBeenCalledOnce()
  })

  it('leaves a running or finished download alone when the next check is due', async () => {
    auto.checkForUpdates.mockResolvedValue(NEW)
    const u = await make()
    u.schedule(true)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(u.current().state).toBe('available')
    const running = u.download()
    await vi.advanceTimersByTimeAsync(6 * HOUR)
    expect(u.current().state).toBe('downloading')
    auto.emit('update-downloaded', { version: '0.26.0' })
    auto.finish()
    await running
    await vi.advanceTimersByTimeAsync(12 * HOUR)
    await u.check()
    // Switching the automatic checks off and on does not lose it either.
    u.schedule(false)
    u.schedule(true)
    expect(u.current().state).toBe('ready')
    expect(auto.checkForUpdates).toHaveBeenCalledTimes(1)
    u.schedule(false)
  })

  it('says nothing when an automatic check fails, and explains when the person asked', async () => {
    auto.checkForUpdates.mockResolvedValueOnce(NEW).mockRejectedValue(new Error('net::ERR_INTERNET_DISCONNECTED\n at x'))
    const u = await make()
    await u.check(true)
    await u.check(true)
    expect(seen.map((s) => s.state)).not.toContain('error')
    expect(u.current().state).toBe('available')
    await u.check()
    expect(u.current()).toEqual({ state: 'error', during: 'check', offline: true, message: 'net::ERR_INTERNET_DISCONNECTED' })
  })

  it('goes back to the offer when a download is stopped, and can try again after a failure', async () => {
    auto.checkForUpdates.mockResolvedValue(NEW)
    const u = await make()
    await u.check()
    let running = u.download()
    u.cancelDownload()
    await running
    expect(u.current()).toMatchObject({ state: 'available', version: '0.26.0' })
    // Late news from the stopped download changes nothing.
    auto.emit('download-progress', { percent: 50, transferred: 1, total: 2 })
    expect(u.current().state).toBe('available')
    running = u.download()
    auto.finish(new Error('sha512 checksum mismatch'))
    await running
    expect(u.current()).toMatchObject({ state: 'error', during: 'download', offline: false, version: '0.26.0' })
    void u.download()
    expect(u.current().state).toBe('downloading')
  })

  it('says when everything is up to date, and that checks are off', async () => {
    auto.checkForUpdates.mockResolvedValue({ isUpdateAvailable: false, updateInfo: { version: '0.25.0' } })
    const u = await make()
    u.schedule(false)
    expect(u.current()).toEqual({ state: 'disabled' })
    await u.check()
    expect(u.current()).toEqual({ state: 'none', checkedAt: Date.now() })
  })
})
