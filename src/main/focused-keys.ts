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
 * So while Clod's window has the keyboard, the edit keys go through the
 * clod-keys helper (native/keys), which takes them before any app sees them,
 * and Clod's own shortcuts are claimed as system hotkeys. Both are given back
 * the moment Clod loses focus. If the helper can't run, the edit keys are
 * claimed as hotkeys too, which mostly works but can let a paste through to
 * the app behind as well. A key can also arrive through Clod's Edit menu, so
 * every path goes through runEdit, which runs a command once.
 */
import { app, BaseWindow, BrowserWindow, globalShortcut, Menu, WebContents } from 'electron'
import { ChildProcess, spawn } from 'child_process'
import { existsSync } from 'fs'
import { join } from 'path'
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

const COMMANDS = new Set<string>(EDIT_KEYS.map(([, command]) => command))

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

let keysHelper: ChildProcess | null = null
let helperReady = false
let helperTarget: WebContents | null = null
let quitting = false

function keysHelperPath(): string {
  return app.isPackaged
    ? join(process.resourcesPath, '..', 'Helpers', 'clod-keys')
    : join(app.getAppPath(), 'dist-native', 'clod-keys')
}

/** Start clod-keys; it says "ready", or "unavailable" without Accessibility. */
function startKeysHelper(onReady: () => void): void {
  const path = keysHelperPath()
  if (!existsSync(path)) { log('clod-keys is missing; using hotkeys for edit keys'); return }
  const child = spawn(path, [], { stdio: ['pipe', 'pipe', 'ignore'] })
  keysHelper = child
  let buffered = ''
  child.stdout!.on('data', (chunk: Buffer) => {
    buffered += chunk.toString()
    let nl: number
    while ((nl = buffered.indexOf('\n')) >= 0) {
      const line = buffered.slice(0, nl).trim()
      buffered = buffered.slice(nl + 1)
      if (line === 'ready') { helperReady = true; log('clod-keys ready'); onReady() }
      else if (line.startsWith('onscreen ')) {
        const [, id, shown] = line.split(' ')
        const waiter = onscreenWaiters.get(id)
        if (waiter) { onscreenWaiters.delete(id); waiter(shown === '1') }
      }
      else if (line === 'unavailable') log('clod-keys has no Accessibility permission; using hotkeys for edit keys')
      else if (COMMANDS.has(line) && helperTarget && !helperTarget.isDestroyed()) runEdit(helperTarget, line as EditCommand)
    }
  })
  child.on('exit', (code) => {
    const wasReady = helperReady
    helperReady = false
    keysHelper = null
    lastHover = null
    if (quitting) return
    // It stopped unexpectedly: try again shortly (it exits when it can't run at all).
    if (wasReady) { log(`clod-keys stopped (${code}); restarting`); setTimeout(() => startKeysHelper(onReady), 2000) }
  })
  child.on('error', (err) => log(`clod-keys failed to start: ${err.message}`))
  child.stdin!.on('error', () => {})
}

function sendHelper(msg: string): void {
  if (helperReady && keysHelper?.stdin?.writable) keysHelper.stdin.write(msg + '\n')
}

function tellHelper(on: boolean): void {
  sendHelper(on ? 'on' : 'off')
}

const onscreenWaiters = new Map<string, (shown: boolean) => void>()

/**
 * Whether a window is showing on the desktop (Space) in front, or null if
 * that can't be told (helper not running, or no answer in time).
 */
export function isOnCurrentSpace(win: BrowserWindow): Promise<boolean | null> {
  const id = /^window:(\d+):/.exec(win.getMediaSourceId())?.[1]
  if (!id || !helperReady) return Promise.resolve(null)
  return new Promise((resolve) => {
    const timer = setTimeout(() => { onscreenWaiters.delete(id); resolve(null) }, 300)
    onscreenWaiters.set(id, (shown) => { clearTimeout(timer); resolve(shown) })
    sendHelper(`onscreen ${id}`)
  })
}

let lastHover: boolean | null = null
/** Whether the pointer is over Clod's visible UI (clicks there give Clod the keyboard). */
export function setKeysHover(over: boolean): void {
  if (over === lastHover) return
  lastHover = over
  sendHelper(over ? 'hover 1' : 'hover 0')
}

/**
 * @param appKeys Clod's own shortcuts as [accelerator, action], read each
 *   time the window gains focus so changes made in Settings apply.
 */
export function claimKeysWhileFocused(win: BrowserWindow, appKeys: () => Array<[string, () => void]>): void {
  if (process.platform !== 'darwin') return // elsewhere the focused window gets its keys
  let held: string[] = []

  const release = (): void => {
    tellHelper(false)
    lastHover = null
    for (const accel of held) { try { globalShortcut.unregister(accel) } catch {} }
    held = []
  }

  const claim = (): void => {
    release()
    const wc = win.webContents
    helperTarget = wc
    tellHelper(true)
    const keys: Array<[string, () => void]> = [
      ...(helperReady ? [] : EDIT_KEYS.map(([accel, command]): [string, () => void] => [accel, () => runEdit(wc, command)])),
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

  // Once the helper is up, switch over to it if Clod already has the keyboard.
  startKeysHelper(() => { if (win.isFocused()) claim() })
  app.on('will-quit', () => { quitting = true; tellHelper(false); keysHelper?.kill() })

  win.on('focus', claim)
  win.on('blur', release)
  win.on('hide', release)
  win.on('closed', release)
}
