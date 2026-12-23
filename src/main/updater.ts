import { app } from 'electron'
import electronUpdater, { type UpdateInfo } from 'electron-updater'
import type { AvailableUpdate, UpdateState } from '@shared/ipc'
import { notesOf } from '@shared/releaseNotes'

/**
 * Updates from the repository's GitHub Releases (docs/release-and-updates.md).
 *
 * Nothing is downloaded without a click, and a downloaded update installs on the
 * next quit or when the person chooses "Restart now". Only Windows (NSIS) and the
 * Linux AppImage can install themselves; a Mac needs a signing certificate for that,
 * so there, and for a .deb or a portable .exe, the person is told and offered the
 * Releases page.
 *
 * What was found is never lost to a later check (decisions §150): the automatic check
 * leaves a running or finished download alone, and one that fails (no internet) says nothing.
 */

const { autoUpdater, CancellationToken } = electronUpdater
const EVERY = 6 * 60 * 60 * 1000
const FIRST = 15_000

function canInstall(): boolean {
  if (!app.isPackaged) return false
  if (process.platform === 'win32') return !process.env.PORTABLE_EXECUTABLE_DIR
  if (process.platform === 'linux') return !!process.env.APPIMAGE
  return false
}

/** The computer, not GitHub or HonoKit, is why the update server was not reached. */
export function isOffline(message: string): boolean {
  return /ERR_(INTERNET_DISCONNECTED|NETWORK|NAME_NOT_RESOLVED|ADDRESS_UNREACHABLE|CONNECTION|PROXY|TIMED_OUT)|ENOTFOUND|EAI_AGAIN|ECONN|ETIMEDOUT|ENETUNREACH/.test(message)
}

export class Updater {
  private state: UpdateState = { state: 'idle' }
  private timer: NodeJS.Timeout | null = null
  private first: NodeJS.Timeout | null = null
  /** The newer version last found; kept through a download that stops, so it can be tried again. */
  private found: AvailableUpdate | null = null
  private cancel: InstanceType<typeof CancellationToken> | null = null
  private checking = false

  constructor(
    private readonly publish: (s: UpdateState) => void,
    /** A download is complete: kept, so the new version can say what is new when it first starts. */
    private readonly downloaded: (update: AvailableUpdate) => void = () => undefined
  ) {
    autoUpdater.autoDownload = false
    autoUpdater.autoInstallOnAppQuit = true
    autoUpdater.allowPrerelease = false
    // The notes of every version since this one, not only the newest.
    autoUpdater.fullChangelog = true
    autoUpdater.logger = null
    autoUpdater.on('download-progress', (p) => {
      if (this.state.state === 'downloading') this.set({ ...this.state, percent: Math.min(100, Math.round(p.percent)), transferred: p.transferred, total: p.total })
    })
    autoUpdater.on('update-downloaded', (info) => {
      const update = this.found?.version === info.version ? this.found : this.describe(info)
      this.downloaded(update)
      this.set({ state: 'ready', ...update })
    })
    // check() and download() report what went wrong; without a listener the event itself would throw.
    autoUpdater.on('error', () => undefined)
  }

  current(): UpdateState {
    return this.state
  }

  private set(s: UpdateState): void {
    this.state = s
    this.publish(s)
  }

  private describe(info: UpdateInfo): AvailableUpdate {
    const size = info.files?.find((f) => typeof f.size === 'number')?.size
    return { version: info.version, canInstall: canInstall(), notes: notesOf(info.version, info.releaseNotes), ...(size ? { size } : {}) }
  }

  /** Downloading, or downloaded and waiting for a restart: nothing may replace this state. */
  private get busy(): boolean {
    return this.state.state === 'downloading' || this.state.state === 'ready'
  }

  /** Starts or stops the automatic checks. */
  schedule(enabled: boolean): void {
    if (this.timer) clearInterval(this.timer)
    if (this.first) clearTimeout(this.first)
    this.timer = this.first = null
    const on = enabled && app.isPackaged
    if (!this.busy && !this.found) this.set(on || !app.isPackaged ? { state: 'idle' } : { state: 'disabled' })
    if (!on) return
    this.first = setTimeout(() => void this.check(true), FIRST)
    this.timer = setInterval(() => void this.check(true), EVERY)
  }

  /** `automatic`: a check nobody asked for, which shows only news. */
  async check(automatic = false): Promise<void> {
    if (this.busy || this.checking) return
    if (!app.isPackaged) {
      this.set({ state: 'error', during: 'check', offline: false, message: 'Updates are checked only in an installed copy.' })
      return
    }
    const before = this.state
    this.checking = true
    if (!automatic) this.set({ state: 'checking' })
    try {
      const result = await autoUpdater.checkForUpdates()
      if (this.busy) return
      if (result?.isUpdateAvailable) {
        this.found = this.describe(result.updateInfo)
        this.set({ state: 'available', ...this.found })
      } else {
        this.found = null
        this.set({ state: 'none', checkedAt: Date.now() })
      }
    } catch (error) {
      if (this.busy) return
      if (automatic) this.set(before)
      else this.fail('check', error)
    } finally {
      this.checking = false
    }
  }

  private fail(during: 'check' | 'download', error: unknown): void {
    const message = error instanceof Error ? error.message : String(error)
    // GitHub's answers can carry whole pages and headers: the first line is what a person can use.
    this.set({ state: 'error', during, offline: isOffline(message), message: message.split('\n')[0]!.slice(0, 300), ...(during === 'download' && this.found ? { version: this.found.version } : {}) })
  }

  async download(): Promise<void> {
    if (!canInstall() || !this.found || this.busy) return
    const token = new CancellationToken()
    this.cancel = token
    this.set({ state: 'downloading', ...this.found, percent: 0, transferred: 0, total: this.found.size ?? 0 })
    try {
      await autoUpdater.downloadUpdate(token)
    } catch (error) {
      // Stopped by the person: back to the offer, not an error.
      if (token.cancelled) this.set({ state: 'available', ...this.found })
      else this.fail('download', error)
    } finally {
      if (this.cancel === token) this.cancel = null
    }
  }

  cancelDownload(): void {
    this.cancel?.cancel()
  }

  install(): void {
    if (this.state.state === 'ready') autoUpdater.quitAndInstall(false, true)
  }
}
