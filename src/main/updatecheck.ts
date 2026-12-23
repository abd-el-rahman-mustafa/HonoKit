import { app, type BrowserWindow } from 'electron'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { IPC, type AvailableUpdate, type UpdateState } from '@shared/ipc'
import { notesOf } from '@shared/releaseNotes'
import { updateSettings } from './settings'

/**
 * The scripted check of incognito and the update screens (decisions §150; `updates-…` in
 * scripts/smoke.mjs). Files are opened with incognito on and off, and the settings file on disk is
 * read to see what was kept. The update's steps are shown as the updater would send them: nothing is
 * downloaded. Steps ending in "false" fail the run.
 */

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

const NOTES = `<h2>HonoKit 9.9.9 for Windows</h2><h2>What&#39;s new</h2>
<p><strong>Please update if you use Redact with Arabic numbers.</strong> Earlier versions did not find numbers written in Arabic digits (٠٥٠١٢٣٤٥٦٧).</p>
<ul><li><strong>Redact and Find:</strong> Arabic numbers are found, typed in either kind of digits.</li>
<li><strong>Edit text, Format all text, Replace all:</strong> words you typed are no longer lost when you click elsewhere or save. Slanted watermarks stay whole.</li>
<li><strong>Batch:</strong> Protect works, long runs can be stopped, and messages appear in your language.</li></ul><h2>Download</h2><p>Setup</p>`

export async function runUpdateCheck(window: BrowserWindow, out: string, files: string[], steps: string[], openFiles: (paths: string[]) => void): Promise<void> {
  const js = <T>(code: string): Promise<T> => window.webContents.executeJavaScript(code, true) as Promise<T>
  const click = (selector: string): Promise<boolean> => js<boolean>(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); el?.click(); return !!el })()`)
  const has = (selector: string): Promise<boolean> => js<boolean>(`!!document.querySelector(${JSON.stringify(selector)})`)
  const shot = async (name: string): Promise<void> => {
    await wait(500)
    writeFileSync(join(out, `${name}.png`), (await window.webContents.capturePage()).toPNG())
    steps.push(name)
  }
  const check = (what: string, ok: boolean): void => void steps.push(`${what}: ${ok}`)
  const onDisk = (): string => readFileSync(join(app.getPath('userData'), 'settings.json'), 'utf8')
  const kept = (path: string): boolean => (JSON.parse(onDisk()) as { recent: string[] }).recent.includes(path)
  const home = async (): Promise<void> => {
    await click('[data-home-button]')
    await wait(300)
    await click('[data-nav=recent]')
    await wait(300)
  }
  /** Opens a file and waits for its tab. */
  const open = async (path: string): Promise<void> => {
    const before = await js<number>("document.querySelectorAll('[data-tab]').length")
    openFiles([path])
    for (let i = 0; i < 60 && (await js<number>("document.querySelectorAll('[data-tab]').length")) <= before; i++) await wait(250)
    await wait(500)
    check(`opened ${path.split(/[\\/]/).pop()}`, (await js<number>("document.querySelectorAll('[data-tab]').length")) > before)
  }

  // --- incognito
  const [first, secret, picture, last] = files as [string, string, string, string]
  await open(first)
  check('incognito off: the file is in Recent', kept(first))
  await click('[data-incognito=off]')
  await wait(500)
  check('incognito shows as on', await has('[data-incognito=on]'))
  await open(secret)
  await open(picture)
  check('incognito on: the PDF is not kept', !onDisk().includes(JSON.stringify(secret).slice(1, -1)))
  check('incognito on: the picture is not kept', !onDisk().includes(JSON.stringify(picture).slice(1, -1)))
  check('the file from before stays', kept(first))
  await shot('01-incognito-document')
  await home()
  await js("document.querySelector('[data-recent]')?.scrollIntoView({ block: 'start' })")
  check('Home says incognito is on', await has('[data-incognito-note]'))
  await shot('02-incognito-home')
  await js("window.dispatchEvent(new KeyboardEvent('keydown', { key: 'N', ctrlKey: true, shiftKey: true, bubbles: true }))")
  await wait(500)
  check('Ctrl+Shift+N turns it off', await has('[data-incognito=off]'))
  await open(last)
  check('incognito off again: the file is in Recent', kept(last))
  check('nothing from incognito came back', !kept(secret) && !kept(picture))
  await home()
  await js("document.querySelector('[data-home]')?.scrollTo(0, 0)")
  await wait(5500)

  // --- updates
  const update: AvailableUpdate = { version: '9.9.9', canInstall: true, size: 174_341_607, notes: notesOf('9.9.9', NOTES) }
  const show = async (s: UpdateState): Promise<void> => {
    window.webContents.send(IPC.update, s)
    await wait(300)
  }
  const downloading: UpdateState = { state: 'downloading', ...update, percent: 42, transferred: 73_223_475, total: 174_341_607 }
  const states: Array<[string, UpdateState]> = [
    ['available', { state: 'available', ...update }],
    ['downloading', downloading],
    ['failed', { state: 'error', during: 'download', offline: true, message: 'net::ERR_INTERNET_DISCONNECTED', version: '9.9.9' }],
    ['ready', { state: 'ready', ...update }]
  ]
  for (const [name, s] of states) {
    await show(s)
    check(`banner ${name}`, await has(`[data-update-banner=${name}]`))
    // The buttons keep clear of the bar's edges (owner, 2026-12-22: the old one filled the bar).
    const room = await js<number>("(() => { const b = document.querySelector('[data-update-banner]'); const r = b.getBoundingClientRect(); return Math.min(...[...b.querySelectorAll('button')].flatMap((x) => { const q = x.getBoundingClientRect(); return [q.top - r.top, r.bottom - q.bottom, q.left - r.left, r.right - q.right] })) })()")
    check(`banner ${name}: room around the buttons ${Math.round(room)} px`, room >= 8)
    await shot(`10-banner-${name}`)
  }
  await show(states[0]![1])
  await click('[data-update-news]')
  await wait(300)
  check("What's new opens with the notes", await js<boolean>("document.querySelector('[role=dialog] [data-update-notes]')?.innerText.includes('Redact and Find') ?? false"))
  await shot('20-whats-new')
  await js("window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))")
  await wait(300)
  await click('[data-update-later]')
  await wait(300)
  check('Later hides the banner', !(await has('[data-update-banner]')))
  await show(downloading)
  check('the next step shows it again', await has('[data-update-banner=downloading]'))
  // Settings › Updates, reached as a person does.
  await js("[...document.querySelectorAll('[data-title-bar] > button')].at(-1)?.click()")
  await wait(400)
  await js("[...document.querySelectorAll('[data-settings] nav button')].at(-2)?.click()")
  await wait(300)
  for (const [name, s] of [...states, ['none', { state: 'none', checkedAt: Date.now() }], ['error', { state: 'error', during: 'check', offline: false, message: 'HTTP 503' }]] as Array<[string, UpdateState]>) {
    await show(s)
    check(`settings ${name}`, await has(`[data-settings] [data-update-panel=${s.state}]`))
    await shot(`30-settings-${name}`)
  }
  await js("document.querySelector('[data-settings] nav button')?.click()")
  await wait(300)
  check('settings: no card is cut', await js<boolean>("[...document.querySelectorAll('[data-settings] .rounded-xl')].every((c) => c.scrollHeight <= c.clientHeight + 1)"))
  await shot('31-settings-general')
  await js("window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))")
  await show({ state: 'idle' })
  // The first start after an update; the switch only makes the window read its settings again.
  updateSettings({ updated: { version: app.getVersion(), notes: update.notes } })
  await click('[data-incognito]')
  await wait(400)
  check('after an update: the banner says so', await has('[data-update-banner=updated]'))
  await shot('40-updated')
  await click('[data-update-later]')
  await wait(400)
  check('after an update: closed for good', !(await has('[data-update-banner]')) && !onDisk().includes('"updated"'))
}
