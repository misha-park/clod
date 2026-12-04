/**
 * ⌘ keys while the overlay is in front.
 *
 * Clod's window is a non-activating panel: it can take the keyboard while
 * another app stays the active one. Plain typing reaches Clod that way, but
 * macOS still lets the active app's menu catch ⌘ keys, so ⌘V pasted into
 * the window behind Clod (or into both), and ⌘W could close it.
 *
 * Claiming the keys as system hotkeys didn't hold up: depending on the app
 * behind, a key then arrived twice or still leaked through. So when Clod's
 * window takes the keyboard, Clod becomes the active app, and ⌘ keys go
 * where the typing goes.
 */
import { app, BrowserWindow, ipcMain, Menu } from 'electron'
import { IPC } from '../shared/types'

/**
 * Make Clod the active app whenever its window takes the keyboard or is
 * clicked. Clicking back into Clod after using another app doesn't count as
 * the window gaining focus (it never lost the keyboard as far as Electron
 * knows), so the click itself has to do it.
 */
export function activateWhileFocused(win: BrowserWindow): void {
  if (process.platform !== 'darwin') return
  const activate = (): void => { if (!win.isDestroyed() && win.isVisible()) app.focus({ steal: true }) }
  win.on('focus', activate)
  ipcMain.on(IPC.ACTIVATE_APP, (e) => { if (e.sender === win.webContents) activate() })
}

/**
 * Clod's menus. Edit is what ⌘C, ⌘V and the rest go through. There's no
 * File menu, so ⌘W is left to Clod's close-tab shortcut instead of closing
 * the window.
 */
export function setAppMenu(): void {
  if (process.platform !== 'darwin') return
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { role: 'appMenu' },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
  ]))
}
