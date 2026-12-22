import { dialog, type BrowserWindow, type OpenDialogOptions, type OpenDialogReturnValue } from 'electron'
import { stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { getSettings, updateSettings } from './settings'

/**
 * The Open window, starting in the folder last used. Windows used to remember it; since Electron 43
 * an Open window given no folder always starts in Downloads (decisions §142).
 */
export async function pickOpen(window: BrowserWindow, options: OpenDialogOptions): Promise<OpenDialogReturnValue> {
  const last = getSettings().openFolder
  const there = !!last && (await stat(last).then((s) => s.isDirectory(), () => false))
  const r = await dialog.showOpenDialog(window, there ? { ...options, defaultPath: last } : options)
  const first = r.canceled ? undefined : r.filePaths[0]
  if (first) {
    const folder = options.properties?.includes('openDirectory') ? first : dirname(first)
    if (folder !== last) updateSettings({ openFolder: folder })
  }
  return r
}
