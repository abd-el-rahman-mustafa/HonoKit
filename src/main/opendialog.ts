import { dialog, type BrowserWindow, type OpenDialogOptions, type OpenDialogReturnValue, type SaveDialogOptions, type SaveDialogReturnValue } from 'electron'
import { stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { getSettings, updateSettings } from './settings'

/** Incognito's last folder: remembered while the app runs, never written down (§150). */
let unwritten: string | undefined

/** Incognito was switched on or off: the folder used until then is forgotten. */
export function forgetUnwrittenFolder(): void {
  unwritten = undefined
}

/**
 * The Open window, starting in the folder last used. Windows used to remember it; since Electron 43
 * an Open window given no folder always starts in Downloads (decisions §142). In incognito the folder
 * is not kept, and Windows is asked not to list the file among its recent ones (§150).
 */
export async function pickOpen(window: BrowserWindow, options: OpenDialogOptions): Promise<OpenDialogReturnValue> {
  const { incognito, openFolder } = getSettings()
  const last = (incognito && unwritten) || openFolder
  const there = !!last && (await stat(last).then((s) => s.isDirectory(), () => false))
  const asked: OpenDialogOptions = incognito ? { ...options, properties: [...(options.properties ?? []), 'dontAddToRecent'] } : options
  const r = await dialog.showOpenDialog(window, there ? { ...asked, defaultPath: last } : asked)
  const first = r.canceled ? undefined : r.filePaths[0]
  if (first) {
    const folder = options.properties?.includes('openDirectory') ? first : dirname(first)
    if (incognito) unwritten = folder
    else if (folder !== last) updateSettings({ openFolder: folder })
  }
  return r
}

/** The Save window; in incognito Windows is asked not to list the file among its recent ones. */
export function pickSave(window: BrowserWindow, options: SaveDialogOptions): Promise<SaveDialogReturnValue> {
  return dialog.showSaveDialog(window, getSettings().incognito ? { ...options, properties: [...(options.properties ?? []), 'dontAddToRecent'] } : options)
}
