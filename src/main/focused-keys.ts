/**
 * ⌘ keys while the overlay is in front.
 *
 * Clod's window is a non-activating panel: it takes the keyboard without
 * making Clod the active app, so the app behind keeps its focus, its title
 * bar and its menu bar. The catch is that macOS gives that app's menu first
 * claim on ⌘ keys: ⌘V pasted into the window behind Clod, and ⌘W could
 * close it. Plain typing was unaffected.
 *
 * (Making Clod the active app fixes that properly, but greys out the app
 * behind and leaves it needing a click before you can type in it again, so
 * that was tried and dropped.)
 *
 * So while Clod's window has the keyboard, the edit keys and Clod's own
 * shortcuts are claimed as system hotkeys, and given back the moment Clod
 * loses focus. With some apps behind Clod (Word) a key then also arrives
 * through Clod's Edit menu, so both paths go through runEdit, which runs a
 * command once however many ways it arrives.
 */
import { BaseWindow, BrowserWindow, globalShortcut, Menu, WebContents } from 'electron'
import { log as _log } from './logger'

function log(msg: string): void {
  _log('Keys', msg)
}

type EditCommand = 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'pasteAndMatchStyle' | 'selectAll'

const EDIT_KEYS: Array<[string, EditCommand, string]> = [
  ['Command+Z', 'undo', 'Undo'],
  ['Command+Shift+Z', 'redo', 'Redo'],
  ['Command+X', 'cut', 'Cut'],
  ['Command+C', 'copy', 'Copy'],
  ['Command+V', 'paste', 'Paste'],
  ['Command+Shift+V', 'pasteAndMatchStyle', 'Paste and Match Style'],
  ['Command+A', 'selectAll', 'Select All'],
]

const lastRun = new Map<EditCommand, number>()
function runEdit(wc: WebContents, command: EditCommand): void {
  const now = Date.now()
  if (now - (lastRun.get(command) ?? 0) < 300) return
  lastRun.set(command, now)
  wc[command]()
}

/**
 * Clod's menus, with Edit going through runEdit. There's no File menu, so
 * ⌘W is left to Clod's close-tab shortcut instead of closing the window.
 */
export function setAppMenu(): void {
  if (process.platform !== 'darwin') return
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { role: 'appMenu' },
    {
      label: 'Edit',
      submenu: EDIT_KEYS.map(([accelerator, command, label]) => ({
        label,
        accelerator,
        click: (_item: unknown, win: BaseWindow | undefined) => {
          const wc = win instanceof BrowserWindow ? win.webContents : BrowserWindow.getFocusedWindow()?.webContents
          if (wc) runEdit(wc, command)
        },
      })),
    },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
  ]))
}

/**
 * @param appKeys Clod's own shortcuts as [accelerator, action], read each
 *   time the window gains focus so changes made in Settings apply.
 */
export function claimKeysWhileFocused(win: BrowserWindow, appKeys: () => Array<[string, () => void]>): void {
  if (process.platform !== 'darwin') return // elsewhere the focused window gets its keys
  let held: string[] = []

  const release = (): void => {
    for (const accel of held) { try { globalShortcut.unregister(accel) } catch {} }
    held = []
  }

  const claim = (): void => {
    release()
    const wc = win.webContents
    const keys: Array<[string, () => void]> = [
      ...EDIT_KEYS.map(([accel, command]): [string, () => void] => [accel, () => runEdit(wc, command)]),
      ...appKeys(),
    ]
    const failed: string[] = []
    for (const [accel, run] of keys) {
      if (!accel || held.includes(accel)) continue
      // Already taken, e.g. by Clod's own show/hide shortcut: leave it be.
      if (globalShortcut.isRegistered(accel)) continue
      try {
        if (globalShortcut.register(accel, run)) held.push(accel)
        else failed.push(accel)
      } catch { failed.push(accel) }
    }
    if (failed.length) log(`Couldn't claim ${failed.join(', ')}`)
  }

  win.on('focus', claim)
  win.on('blur', release)
  win.on('hide', release)
  win.on('closed', release)
}
