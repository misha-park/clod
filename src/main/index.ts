import { app, BrowserWindow, ipcMain, dialog, screen, globalShortcut, Tray, Menu, nativeImage, nativeTheme, shell, systemPreferences, session, clipboard } from 'electron'
import { basename, extname, join } from 'path'
import { existsSync, readdirSync, readFileSync, statSync, createReadStream, mkdirSync, unlinkSync } from 'fs'
import { createInterface } from 'readline'
import { homedir } from 'os'
import { ControlPlane } from './claude/control-plane'
import { ensureSkills, type SkillStatus } from './skills/installer'
import { fetchCatalog, listInstalled, installPlugin, uninstallPlugin } from './marketplace/catalog'
import { log as _log, flushLogs, readLogTail } from './logger'
import { getCliEnv, getClaudeEnv } from './cli-env'
import { isSetUp, refreshPermissionState, startSetupServer, stopSetupServer } from './setup'
import { downloadUpdate, startUpdateChecks, type AvailableUpdate } from './updates'
import { DEFAULT_EXPLAIN_SHORTCUT, registerExplainShortcut } from './explain-selection'
import { configureReports, noteProblem, problemDetected, reportProblem } from './report'
import { describeSetup } from './setup'
import { IPC } from '../shared/types'
import { APP_SHORTCUTS, matchesAccelerator, resolveShortcuts, type AppShortcutId } from '../shared/shortcuts'
import { forkWithoutExchange } from './claude/transcript-edit'
import type { Attachment, RunOptions, NormalizedEvent, EnrichedError, SessionLoadMessage, MenuItemSpec } from '../shared/types'
import { looksLikePath, resolvePath } from '../shared/file-paths'
import { claimKeysWhileFocused, isOnCurrentSpace, setAppMenu, setKeysHover } from './focused-keys'
import { registerOptionDoubleTap, restartOptionDoubleTap, stopOptionDoubleTap } from './option-double-tap'
import { getSettings, saveSettings, watchSettings, publishState, settingsFileExisted } from './settings-file'
import { BASE_WINDOW_WIDTH, BASE_WINDOW_HEIGHT, overlaySize, validPresetWidth, windowSizeFor } from '../shared/layout'
import { readSessionMeta, updateSessionMeta, searchSessions, transcriptPath, transcriptToMarkdown } from './sessions'

const DEBUG_MODE = process.env.CLOD_DEBUG === '1'
const SPACES_DEBUG = DEBUG_MODE || process.env.CLOD_SPACES_DEBUG === '1'

function getContentSecurityPolicy(): string {
  const isDev = !!process.env.ELECTRON_RENDERER_URL
  const connectSrc = isDev
    ? "connect-src 'self' ws://localhost:* http://localhost:*;"
    : "connect-src 'self';"
  const scriptSrc = isDev
    ? "script-src 'self' 'unsafe-inline' 'unsafe-eval';"
    : "script-src 'self';"

  return [
    "default-src 'none'",
    scriptSrc,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' data: blob:",
    "font-src 'self'",
    connectSrc,
    "object-src 'none'",
    "base-uri 'none'",
    "frame-src 'none'",
  ].join('; ')
}

function installContentSecurityPolicy(): void {
  const csp = getContentSecurityPolicy()
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [csp],
      },
    })
  })
}

function log(msg: string): void {
  _log('main', msg)
}

let mainWindow: BrowserWindow | null = null
let tray: Tray | null = null
let screenshotCounter = 0
let toggleSequence = 0
let lastWindowBounds: Electron.Rectangle | null = null

const controlPlane = new ControlPlane()

// Keep native width fixed to avoid renderer animation vs setBounds race.
// The UI itself still launches in compact mode; extra width is transparent/click-through.
// Native window size: sized around the card (see shared/layout.ts) so a
// user-resized overlay fits. Updated by the renderer via SET_WINDOW_SIZE.
let windowWidth = BASE_WINDOW_WIDTH
let windowHeight = BASE_WINDOW_HEIGHT
// Where the window's bottom edge is meant to be. Kept apart from its actual
// bounds so that being clamped to the screen at a large size doesn't shift the
// overlay once it shrinks again.
let anchorBottom: number | null = null
// Gap between the work-area bottom and the window bottom. The input sits ~10px
// above the window bottom, so the visible gap ≈ 16px, matching the right inset.
const PILL_BOTTOM_MARGIN = 6

// Horizontal placement of the overlay. 'center' = bottom-center (default),
// 'right' = window pinned to the screen's right edge (renderer right-aligns content).
type WindowPosition = 'center' | 'right'
// Read from the settings file so the window is created in the right place,
// rather than starting centred and being moved once the renderer loads.
let windowPosition: WindowPosition = getSettings().windowPosition === 'right' ? 'right' : 'center'

// Overlay toggle hotkey. 'double-option' = double-tap Option (default, via uiohook).
// 'accelerator' = a custom Electron global shortcut. Cmd+Shift+K is always a fallback.
type HotkeyMode = 'double-option' | 'accelerator'
let hotkeyMode: HotkeyMode = 'double-option'
let registeredAccelerator: string | null = null

/** X coordinate for the window given the current position preference. */
function computeWindowX(dx: number, sw: number): number {
  if (windowPosition === 'right') return dx + sw - windowWidth
  return dx + Math.round((sw - windowWidth) / 2)
}

// ─── Broadcast to renderer ───

function broadcast(channel: string, ...args: unknown[]): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, ...args)
  }
}

function snapshotWindowState(reason: string): void {
  if (!SPACES_DEBUG) return
  if (!mainWindow || mainWindow.isDestroyed()) {
    log(`[spaces] ${reason} window=none`)
    return
  }

  const b = mainWindow.getBounds()
  const cursor = screen.getCursorScreenPoint()
  const display = screen.getDisplayNearestPoint(cursor)
  const visibleOnAll = mainWindow.isVisibleOnAllWorkspaces()
  const wcFocused = mainWindow.webContents.isFocused()

  log(
    `[spaces] ${reason} ` +
    `vis=${mainWindow.isVisible()} focused=${mainWindow.isFocused()} wcFocused=${wcFocused} ` +
    `alwaysOnTop=${mainWindow.isAlwaysOnTop()} allWs=${visibleOnAll} ` +
    `bounds=(${b.x},${b.y},${b.width}x${b.height}) ` +
    `cursor=(${cursor.x},${cursor.y}) display=${display.id} ` +
    `workArea=(${display.workArea.x},${display.workArea.y},${display.workArea.width}x${display.workArea.height})`
  )
}

function scheduleToggleSnapshots(toggleId: number, phase: 'show' | 'hide'): void {
  if (!SPACES_DEBUG) return
  const probes = [0, 100, 400, 1200]
  for (const delay of probes) {
    setTimeout(() => {
      snapshotWindowState(`toggle#${toggleId} ${phase} +${delay}ms`)
    }, delay)
  }
}


// ─── Problem reports ───

configureReports({
  describeSetup,
  readLog: () => readLogTail(40 * 1024),
  // Ask in the overlay: a note in the conversation with a "Report problem" button.
  onPrompt: (summary) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(IPC.PROBLEM_DETECTED, summary)
  },
})
process.on('uncaughtException', (err) => problemDetected(`Clod error: ${err.message}`))
process.on('unhandledRejection', (reason) => noteProblem(`Unhandled: ${reason instanceof Error ? reason.message : String(reason)}`))
ipcMain.on(IPC.REPORT_PROBLEM, (_e, summary?: string) => { reportProblem(typeof summary === 'string' ? summary : undefined).catch(() => {}) })
ipcMain.on(IPC.RENDERER_PROBLEM, (_e, summary: string, prompt: boolean) => {
  const text = String(summary).slice(0, 300)
  if (prompt) problemDetected(text)
  else noteProblem(text)
})

// ─── Wire ControlPlane events → renderer ───

controlPlane.on('event', (tabId: string, event: NormalizedEvent) => {
  broadcast('clod:normalized-event', tabId, event)
})

controlPlane.on('tab-status-change', (tabId: string, newStatus: string, oldStatus: string) => {
  broadcast('clod:tab-status-change', tabId, newStatus, oldStatus)
})

controlPlane.on('error', (tabId: string, error: EnrichedError) => {
  broadcast('clod:enriched-error', tabId, error)
})

// ─── Window Creation ───

function createWindow(): void {
  const cursor = screen.getCursorScreenPoint()
  const display = screen.getDisplayNearestPoint(cursor)
  const { width: screenWidth, height: screenHeight } = display.workAreaSize
  const { x: dx, y: dy } = display.workArea

  // Start at the size the saved overlay needs, so it doesn't resize after load.
  const s = getSettings()
  const initial = windowSizeFor(
    overlaySize(s.expandedUI !== false, s.overlayWidth as number | null, s.overlayHeight as number | null, {
      narrowWidth: validPresetWidth(s.narrowWidth),
      wideWidth: validPresetWidth(s.wideWidth),
    }),
    screenWidth, screenHeight,
  )
  windowWidth = initial.width
  windowHeight = initial.height

  const x = computeWindowX(dx, screenWidth)
  const y = dy + screenHeight - windowHeight - PILL_BOTTOM_MARGIN

  mainWindow = new BrowserWindow({
    width: windowWidth,
    height: windowHeight,
    x,
    y,
    ...(process.platform === 'darwin' ? { type: 'panel' as const } : {}),  // NSPanel — non-activating, joins all spaces
    frame: false,
    transparent: true,
    resizable: false,
    movable: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: false,
    roundedCorners: true,
    backgroundColor: '#00000000',
    show: false,
    icon: join(__dirname, '../../resources/icon.icns'),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  })
  lastWindowBounds = mainWindow.getBounds()
  anchorBottom = y + windowHeight

  // Belt-and-suspenders: panel already joins all spaces and floats,
  // but explicit flags ensure correct behavior on older Electron builds.
  mainWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  // 'floating', not 'screen-saver': macOS does not deliver drag-and-drop to
  // windows at screen-saver level, which broke dropping folders onto Clod.
  // The panel's all-spaces/full-screen behaviour keeps it above full-screen apps.
  mainWindow.setAlwaysOnTop(true, 'floating')
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  // Clod's own shortcuts (⌘T, ⌘W, ⌘⇧T, ⌘K, ⌘, by default; changeable in
  // Settings). Catch them here, before the standard menu can treat ⌘W as
  // "Close Window", and let the overlay decide what they do.
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || !(input.meta || input.control || input.alt)) return
    const shortcuts = resolveShortcuts(getSettings().shortcuts)
    const hit = APP_SHORTCUTS.find((s) => matchesAccelerator(shortcuts[s.id], input))
    if (!hit) return
    event.preventDefault()
    runAppShortcut(hit.id)
  })
  // ⌘ keys never reach that listener when the app behind Clod has a menu
  // item for them (⌘V, ⌘C, ⌘W...), so claim them while Clod has the keyboard.
  setAppMenu()
  claimKeysWhileFocused(mainWindow, () => {
    const shortcuts = resolveShortcuts(getSettings().shortcuts)
    return APP_SHORTCUTS.map((s): [string, () => void] => [shortcuts[s.id], () => runAppShortcut(s.id)])
  })

  // If the overlay's process crashes, bring it back and offer to report it.
  mainWindow.webContents.on('render-process-gone', (_e, details) => {
    if (details.reason === 'clean-exit') return
    noteProblem(`Overlay crashed (${details.reason})`)
    setTimeout(() => {
      if (!mainWindow || mainWindow.isDestroyed()) return
      mainWindow.webContents.reload()
      mainWindow.webContents.once('did-finish-load', () => setTimeout(() => problemDetected(`The Clod window crashed (${details.reason})`), 1500))
    }, 500)
  })

  mainWindow.webContents.on('will-navigate', (event) => {
    event.preventDefault()
  })

  mainWindow.once('ready-to-show', () => {
    // Film mode starts hidden: the double-tap that brings Clod in starts the demo.
    if (!process.env.CLOD_FILM) mainWindow?.show()
    // Enable OS-level click-through for transparent regions.
    // { forward: true } ensures mousemove events still reach the renderer
    // so it can toggle click-through off when cursor enters interactive UI.
    mainWindow?.setIgnoreMouseEvents(true, { forward: true })
    if (process.env.ELECTRON_RENDERER_URL) {
      mainWindow?.webContents.openDevTools({ mode: 'detach' })
    }
  })

  let forceQuit = false
  let quitConfirmed = false
  app.on('before-quit', (e) => {
    // Quitting while Claude is working stops it part-way through, which can
    // leave files half-changed, so check first.
    const busy = controlPlane.busyTabCount()
    if (busy > 0 && !quitConfirmed) {
      app.focus({ steal: true }) // Clod has no Dock icon; bring the question to the front
      const choice = dialog.showMessageBoxSync({
        type: 'warning',
        message: 'Claude is still working. Quit anyway?',
        detail: `Quitting now stops ${busy === 1 ? 'the reply' : `${busy} replies`} part-way through, which can leave files half-changed.`,
        buttons: ['Keep working', 'Quit'],
        defaultId: 0,
        cancelId: 0,
      })
      if (choice === 0) { e.preventDefault(); return }
      quitConfirmed = true
    }
    forceQuit = true
  })
  mainWindow.on('close', (e) => {
    if (!forceQuit) {
      e.preventDefault()
      mainWindow?.hide()
    }
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    // CLOD_FILM=1: play the scripted demo for screen recordings (src/renderer/film.ts).
    const query: Record<string, string> = process.env.CLOD_FILM ? { film: '1', dir: process.env.CLOD_FILM_DIR || '' } : {}
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'), { query })
  }

  startCursorTracking()
  if (process.env.CLOD_SNAPSHOT_DIR) scheduleSnapshots(process.env.CLOD_SNAPSHOT_DIR)
  watchSettings((settings) => {
    log('Settings changed externally — applying')
    applyExplainShortcut()
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(IPC.SETTINGS_CHANGED, settings)
  })
  let accessibilityWasGranted: boolean | null = null
  // Keep the Accessibility status shown in the settings app current
  // (publishState only writes when the value actually changes).
  setInterval(() => {
    if (process.platform !== 'darwin') return
    const granted = systemPreferences.isTrustedAccessibilityClient(false)
    // Just allowed in System Settings: restart the key hook so double-tap
    // Option works straight away, without restarting Clod.
    if (granted && accessibilityWasGranted === false) restartOptionDoubleTap()
    accessibilityWasGranted = granted
    publishState({ accessibilityGranted: granted })
    refreshPermissionState()
  }, 3000)
}

// Dev/QA: with CLOD_SNAPSHOT_DIR set, write PNGs of the overlay closed and open,
// then quit — a way to check the UI without Screen Recording permission.
function scheduleSnapshots(dir: string): void {
  const { writeFileSync } = require('fs')
  const shot = async (name: string) => {
    if (!mainWindow || mainWindow.isDestroyed()) return
    const image = await mainWindow.webContents.capturePage()
    writeFileSync(join(dir, name), image.toPNG())
    log(`Snapshot written: ${join(dir, name)}`)
  }
  // CLOD_DEMO=1: capture the made-up demo scenes (src/renderer/demo.ts) for
  // the README and download page instead of whatever is open.
  if (process.env.CLOD_DEMO) {
    const scene = (name: string) => mainWindow?.webContents.executeJavaScript(`window.dispatchEvent(new CustomEvent('clod-demo', { detail: '${name}' }))`)
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
    mainWindow?.webContents.once('did-finish-load', async () => {
      await wait(4000)
      for (const name of ['reply', 'permission', 'closed']) {
        await scene(name)
        await wait(1800)
        await shot(`demo-${name}.png`)
      }
      app.quit()
    })
    return
  }
  mainWindow?.webContents.once('did-finish-load', () => {
    setTimeout(async () => {
      await shot('closed.png')
      await mainWindow?.webContents.executeJavaScript("window.dispatchEvent(new Event('clod-debug-expand'))")
      setTimeout(async () => { await shot('open.png'); app.quit() }, 1500)
    }, 4000)
  })
}

// Click-through is normally toggled from forwarded mousemove events, but macOS
// sends none while the user drags something (e.g. a folder from Finder), so the
// overlay would stay click-through and never receive the drop. Report the cursor
// position whenever it is over the window so the renderer can run the same
// hit-test it uses for mousemove. Only sends when the cursor actually moves.
let cursorTimer: ReturnType<typeof setInterval> | null = null
function startCursorTracking(): void {
  if (cursorTimer) return
  let last: string | null = null
  cursorTimer = setInterval(() => {
    if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible()) return
    const p = screen.getCursorScreenPoint()
    const b = mainWindow.getBounds()
    const inside = p.x >= b.x && p.x < b.x + b.width && p.y >= b.y && p.y < b.y + b.height
    const key = inside ? `${p.x - b.x},${p.y - b.y}` : 'out'
    if (key === last) return
    last = key
    mainWindow.webContents.send(IPC.CURSOR_POINT, inside ? { x: p.x - b.x, y: p.y - b.y } : null)
  }, 50)
}

function runAppShortcut(id: AppShortcutId): void {
  if (id === 'openSettings') openSettingsApp()
  else mainWindow?.webContents.send(IPC.TAB_SHORTCUT, id)
}

function showWindow(source = 'unknown'): void {
  if (!mainWindow) return
  const toggleId = ++toggleSequence

  if (lastWindowBounds) {
    mainWindow.setBounds(lastWindowBounds)
  }

  // Always re-assert space membership — the flag can be lost after hide/show cycles
  // and must be set before show() so the window joins the active Space, not its
  // last-known Space.
  mainWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })

  if (SPACES_DEBUG) {
    const b = mainWindow.getBounds()
    log(`[spaces] showWindow#${toggleId} source=${source} preserve-bounds=(${b.x},${b.y},${b.width}x${b.height})`)
    snapshotWindowState(`showWindow#${toggleId} pre-show`)
  }
  // As an accessory app (app.dock.hide), show() + focus gives keyboard
  // without deactivating the active app — hover preserved everywhere.
  mainWindow.show()
  if (lastWindowBounds) {
    mainWindow.setBounds(lastWindowBounds)
  }
  if (!mainWindow.isVisibleOnAllWorkspaces()) {
    log(`showWindow(${source}): not on all desktops after show; setting it again`)
    mainWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  }
  mainWindow.webContents.focus()
  broadcast(IPC.WINDOW_SHOWN)
  if (SPACES_DEBUG) scheduleToggleSnapshots(toggleId, 'show')
}

function resetWindowPosition(): void {
  if (!mainWindow) return

  const cursor = screen.getCursorScreenPoint()
  const display = screen.getDisplayNearestPoint(cursor)
  const { width: sw, height: sh } = display.workAreaSize
  const { x: dx, y: dy } = display.workArea

  mainWindow.setBounds({
    x: computeWindowX(dx, sw),
    y: dy + sh - windowHeight - PILL_BOTTOM_MARGIN,
    width: windowWidth,
    height: windowHeight,
  })
  lastWindowBounds = mainWindow.getBounds()
  anchorBottom = lastWindowBounds.y + lastWindowBounds.height
}

function toggleWindow(source = 'unknown'): void {
  if (!mainWindow) return
  const toggleId = ++toggleSequence
  if (SPACES_DEBUG) {
    log(`[spaces] toggle#${toggleId} source=${source} start`)
    snapshotWindowState(`toggle#${toggleId} pre`)
  }

  // Lets the overlay retire its first-run "double-tap to show or hide" tip.
  if (source.startsWith('double-tap') || source.startsWith('shortcut')) broadcast(IPC.HOTKEY_USED)

  if (!mainWindow.isVisible()) { showWindow(source); return }
  // Open, but maybe on another desktop: macOS sometimes leaves Clod on one
  // desktop instead of all of them. Then the toggle should bring it here, not
  // hide it where you can't see it.
  const win = mainWindow
  isOnCurrentSpace(win).then((here) => {
    if (win.isDestroyed() || !win.isVisible()) return
    if (here === false) {
      log(`Toggle: Clod was open on another desktop (allWs=${win.isVisibleOnAllWorkspaces()}); bringing it here`)
      win.hide()
      showWindow(source)
      return
    }
    win.hide()
    if (SPACES_DEBUG) scheduleToggleSnapshots(toggleId, 'hide')
  })
}

ipcMain.on(IPC.HIDE_WINDOW, () => {
  mainWindow?.hide()
})

ipcMain.handle(IPC.IS_VISIBLE, () => {
  return mainWindow?.isVisible() ?? false
})

// ─── Settings ───
// The renderer loads settings synchronously at startup (its stores initialise
// at module load), then saves partial updates. `existed` tells it whether to
// migrate values it previously kept in localStorage.
ipcMain.on(IPC.SETTINGS_GET_SYNC, (event) => {
  event.returnValue = { settings: getSettings(), existed: settingsFileExisted }
})
ipcMain.on(IPC.SETTINGS_SAVE, (_e, partial: Record<string, unknown>) => {
  if (partial && typeof partial === 'object') saveSettings(partial)
})
ipcMain.on(IPC.PUBLISH_STATE, (_e, partial: Record<string, unknown>) => {
  if (partial && typeof partial === 'object') publishState(partial)
})
ipcMain.on(IPC.OPEN_SETTINGS, () => openSettingsApp())
ipcMain.on(IPC.OPEN_SETUP, (_e, target: 'setup' | 'account') => {
  if (target === 'setup') saveSettings({ showSetup: true })
  openSettingsApp()
})

/** Path of the bundled native settings app (or the local build in dev). */
function settingsAppPath(): string {
  return app.isPackaged
    ? join(process.resourcesPath, '..', 'Helpers', 'Clod Settings.app')
    : join(app.getAppPath(), 'dist-native', 'Clod Settings.app')
}

function openSettingsApp(): void {
  // Refresh what only Clod knows before the settings app reads it.
  publishState({
    accessibilityGranted: process.platform === 'darwin'
      ? systemPreferences.isTrustedAccessibilityClient(false) : true,
    defaultDir: join(homedir(), 'Documents', 'clod-scratch'),
  })
  const path = settingsAppPath()
  if (!existsSync(path)) {
    log(`Settings app not found at ${path}`)
    dialog.showErrorBox('Clod Settings not found',
      `The settings app is missing:\n${path}\n\nReinstall Clod with install-app.command.`)
    return
  }
  // macOS only lets an app come to the front when the app asking is the
  // active one. Clod's overlay deliberately doesn't activate Clod, so without
  // this the first click on the cog opened settings behind everything else.
  app.focus({ steal: true })
  // `open` reuses a running instance, bringing its window to the front.
  const { spawn } = require('child_process')
  spawn('/usr/bin/open', [path], { stdio: 'ignore', detached: true }).unref()
  log(`Opened settings app: ${path}`)
}

// OS-level click-through toggle — renderer calls this on mousemove
// to enable clicks on interactive UI while passing through transparent areas
ipcMain.on(IPC.SET_IGNORE_MOUSE_EVENTS, (event, ignore: boolean, options?: { forward?: boolean }) => {
  const win = BrowserWindow.fromWebContents(event.sender)
  if (win && !win.isDestroyed()) {
    win.setIgnoreMouseEvents(ignore, options || {})
    if (win === mainWindow) setKeysHover(!ignore)
  }
})

// Resize the native window to fit a resized overlay card. Keeps the bottom
// edge fixed, and the right edge (right mode) or centre (centre mode), so the
// card stays put while it grows.
ipcMain.on(IPC.SET_WINDOW_SIZE, (event, size: { width: number; height: number }) => {
  const win = BrowserWindow.fromWebContents(event.sender)
  if (!win || win.isDestroyed()) return
  const w = Math.round(Number(size?.width))
  const h = Math.round(Number(size?.height))
  if (!Number.isFinite(w) || !Number.isFinite(h) || w < 200 || h < 200 || w > 10000 || h > 10000) return
  const b = win.getBounds()
  if (b.width === w && b.height === h) return
  windowWidth = w
  windowHeight = h
  const workArea = screen.getDisplayMatching(b).workArea
  const bottom = anchorBottom ?? b.y + b.height
  const x = windowPosition === 'right' ? b.x + b.width - w : Math.round(b.x + b.width / 2 - w / 2)
  const y = Math.max(workArea.y, bottom - h) // too tall: pin to the top instead
  win.setBounds({ x, y, width: w, height: h })
  lastWindowBounds = win.getBounds()
})

// Manual window drag — works reliably with frameless + setIgnoreMouseEvents
ipcMain.on(IPC.START_WINDOW_DRAG, (event, deltaX: number, deltaY: number) => {
  const win = BrowserWindow.fromWebContents(event.sender)
  if (win && !win.isDestroyed()) {
    const [x, y] = win.getPosition()
    // Vertical is handled in two phases in the renderer: window first (until macOS clamps),
    // then CSS translateY within the window — so deltaY here is always within allowed range
    win.setPosition(Math.round(x + deltaX), Math.round(y + deltaY))
    lastWindowBounds = win.getBounds()
    anchorBottom = lastWindowBounds.y + lastWindowBounds.height
  }
})

ipcMain.on(IPC.RESET_WINDOW_POSITION, () => {
  resetWindowPosition()
})

ipcMain.on(IPC.SET_WINDOW_POSITION, (_event, pos: string) => {
  if (pos !== 'center' && pos !== 'right') {
    log(`IPC SET_WINDOW_POSITION: invalid pos "${pos}" — ignoring`)
    return
  }
  log(`IPC SET_WINDOW_POSITION: ${pos}`)
  windowPosition = pos
  resetWindowPosition() // re-place the window with the new horizontal anchor
})

// Configure the overlay toggle hotkey. Double-tap Option is handled by the always-on
// uiohook callback (gated on hotkeyMode); a custom accelerator uses globalShortcut.
function configureHotkey(mode: HotkeyMode, accelerator: string): void {
  hotkeyMode = mode
  if (registeredAccelerator) {
    try { globalShortcut.unregister(registeredAccelerator) } catch {}
    registeredAccelerator = null
  }
  if (mode === 'accelerator' && accelerator && accelerator !== 'CommandOrControl+Shift+K') {
    try {
      const ok = globalShortcut.register(accelerator, () => toggleWindow(`shortcut ${accelerator}`))
      if (ok) {
        registeredAccelerator = accelerator
        log(`Hotkey: registered custom accelerator "${accelerator}"`)
      } else {
        log(`Hotkey: failed to register "${accelerator}" (already in use?)`)
      }
    } catch (err: any) {
      log(`Hotkey: invalid accelerator "${accelerator}" — ${err.message}`)
    }
  }
}

ipcMain.on(IPC.SET_HOTKEY, (_event, mode: string, accelerator: string) => {
  const m: HotkeyMode = mode === 'accelerator' ? 'accelerator' : 'double-option'
  log(`IPC SET_HOTKEY: mode=${m} accel=${accelerator || '(none)'}`)
  configureHotkey(m, typeof accelerator === 'string' ? accelerator : '')
})

ipcMain.on(IPC.COPY_TO_CLIPBOARD, (_event, text: string) => {
  if (typeof text === 'string') clipboard.writeText(text)
})

ipcMain.on(IPC.SET_OPEN_AT_LOGIN, (_event, enabled: boolean) => {
  try {
    app.setLoginItemSettings({ openAtLogin: !!enabled })
    log(`Open at login: ${enabled ? 'enabled' : 'disabled'}`)
  } catch (err: any) {
    log(`Open at login: failed — ${err.message}`)
  }
})

// ─── IPC Handlers (typed, strict) ───

ipcMain.handle(IPC.START, async () => {
  log('IPC START — fetching static CLI info')
  // Run the CLI queries asynchronously and in parallel: synchronous calls here
  // froze the main process (and so the overlay) at every launch.
  const { execFile } = require('child_process')
  const runCli = (args: string[]): Promise<string> => new Promise((resolve) => {
    execFile('claude', args, { encoding: 'utf-8', timeout: 5000, env: getClaudeEnv() },
      (err: Error | null, stdout: string) => resolve(err ? '' : String(stdout).trim()))
  })
  const [versionOut, authOut] = await Promise.all([runCli(['-v']), runCli(['auth', 'status'])])

  const version = versionOut || 'unknown'
  let auth: { email?: string; subscriptionType?: string; authMethod?: string } = {}
  try { auth = JSON.parse(authOut) } catch {}

  // Default working directory for new chats: a dedicated scratch folder so
  // quick questions never touch a real project. Created on demand (self-healing).
  const home = require('os').homedir()
  let defaultDir = join(home, 'Documents', 'clod-scratch')
  try {
    mkdirSync(defaultDir, { recursive: true })
  } catch (err: any) {
    log(`Scratch dir creation failed — falling back to home: ${err.message}`)
    defaultDir = home
  }

  return { version, auth, projectPath: process.cwd(), homePath: home, defaultDir }
})

ipcMain.handle(IPC.CREATE_TAB, () => {
  const tabId = controlPlane.createTab()
  log(`IPC CREATE_TAB → ${tabId}`)
  return { tabId }
})

ipcMain.on(IPC.RESET_TAB_SESSION, (_event, tabId: string) => {
  log(`IPC RESET_TAB_SESSION: ${tabId}`)
  controlPlane.resetTabSession(tabId)
})

ipcMain.handle(IPC.PROMPT, async (_event, { tabId, requestId, options }: { tabId: string; requestId: string; options: RunOptions }) => {
  if (DEBUG_MODE) {
    log(`IPC PROMPT: tab=${tabId} req=${requestId} prompt="${options.prompt.substring(0, 100)}"`)
  } else {
    log(`IPC PROMPT: tab=${tabId} req=${requestId}`)
  }

  if (!tabId) {
    throw new Error('No tabId provided — prompt rejected')
  }
  if (!requestId) {
    throw new Error('No requestId provided — prompt rejected')
  }

  try {
    await controlPlane.submitPrompt(tabId, requestId, options)
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    log(`PROMPT error: ${msg}`)
    throw err
  }
})

ipcMain.handle(IPC.STOP_TAB, (_event, tabId: string) => {
  log(`IPC STOP_TAB: ${tabId}`)
  return controlPlane.cancelTab(tabId)
})

ipcMain.handle(IPC.TAB_HEALTH, () => {
  return controlPlane.getHealth()
})

ipcMain.handle(IPC.CLOSE_TAB, (_event, tabId: string) => {
  log(`IPC CLOSE_TAB: ${tabId}`)
  controlPlane.closeTab(tabId)
})

ipcMain.on(IPC.SET_PERMISSION_MODE, (_event, mode: string) => {
  if (mode !== 'ask' && mode !== 'auto') {
    log(`IPC SET_PERMISSION_MODE: invalid mode "${mode}" — ignoring`)
    return
  }
  log(`IPC SET_PERMISSION_MODE: ${mode}`)
  controlPlane.setPermissionMode(mode)
})

ipcMain.handle(IPC.POPUP_MENU, (_event, items: MenuItemSpec[]) => new Promise((resolve) => {
  let chosen: string | null = null
  const build = (list: MenuItemSpec[]): Electron.MenuItemConstructorOptions[] => list.map((i) => (
    i.type === 'separator' ? { type: 'separator' as const } : {
      label: i.label,
      type: i.type,
      enabled: i.enabled !== false,
      checked: i.checked,
      ...(i.submenu ? { submenu: build(i.submenu) } : { click: () => { chosen = i.id ?? null } }),
    }
  ))
  Menu.buildFromTemplate(build(items)).popup({
    window: mainWindow ?? undefined,
    // The click handler runs around the time the menu closes; wait a tick for it.
    callback: () => setTimeout(() => resolve(chosen), 0),
  })
}))

ipcMain.handle(IPC.SUGGEST_TITLE, async (_event, { prompt, reply }: { prompt: string; reply: string }) => {
  if (typeof prompt !== 'string' || typeof reply !== 'string') return null
  const title = await controlPlane.suggestTitle(prompt, reply)
  log(`Tab title: ${title ?? '(none)'}`)
  return title
})

ipcMain.handle(IPC.DELETE_EXCHANGE, (_event, { sessionId, after }: { sessionId: string; after: string | null }) => {
  log(`IPC DELETE_EXCHANGE: session=${sessionId} after=${after}`)
  return forkWithoutExchange(sessionId, after)
})

ipcMain.handle(IPC.RESPOND_GROUP_TOOL, (_event, { questionId, answer }: { questionId: string; answer: { text: string; isError?: boolean } }) => {
  if (!answer || typeof answer.text !== 'string') return false
  return controlPlane.respondToGroupTool(String(questionId), answer)
})

ipcMain.handle(IPC.RESPOND_FOLDER, (_event, { questionId, path }: { questionId: string; path: string | null }) => {
  log(`IPC RESPOND_FOLDER: question=${questionId} ${path ? 'allowed' : 'declined'}`)
  return controlPlane.respondToFolder(String(questionId), typeof path === 'string' ? path : null)
})

ipcMain.handle(IPC.RESPOND_PERMISSION, (_event, { tabId, questionId, optionId }: { tabId: string; questionId: string; optionId: string }) => {
  log(`IPC RESPOND_PERMISSION: tab=${tabId} question=${questionId} option=${optionId}`)
  return controlPlane.respondToPermission(tabId, questionId, optionId)
})

ipcMain.handle(IPC.LIST_SESSIONS, async (_e, projectPath?: string) => {
  log(`IPC LIST_SESSIONS ${projectPath ? `(path=${projectPath})` : ''}`)
  try {
    const cwd = projectPath || process.cwd()
    // Validate projectPath — reject null bytes, newlines, non-absolute paths
    if (/[\0\r\n]/.test(cwd) || !cwd.startsWith('/')) {
      log(`LIST_SESSIONS: rejected invalid projectPath: ${cwd}`)
      return []
    }
    // Claude stores project sessions at ~/.claude/projects/<encoded-path>/
    // Path encoding: replace all '/' with '-' (leading '/' becomes leading '-')
    const encodedPath = cwd.replace(/\//g, '-')
    const sessionsDir = join(homedir(), '.claude', 'projects', encodedPath)
    if (!existsSync(sessionsDir)) {
      log(`LIST_SESSIONS: directory not found: ${sessionsDir}`)
      return []
    }
    const files = readdirSync(sessionsDir).filter((f: string) => f.endsWith('.jsonl'))
    const userMeta = readSessionMeta()

    const sessions: Array<{ sessionId: string; slug: string | null; firstMessage: string | null; lastTimestamp: string; size: number }> = []

    // UUID v4 regex — only consider files named as valid UUIDs
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

    for (const file of files) {
      // The filename (without .jsonl) IS the canonical resume ID for `claude --resume`
      const fileSessionId = file.replace(/\.jsonl$/, '')
      if (!UUID_RE.test(fileSessionId)) continue // skip non-UUID files

      const filePath = join(sessionsDir, file)
      const stat = statSync(filePath)
      if (stat.size < 100) continue // skip trivially small files

      // Retention: delete sessions older than 2 weeks, except pinned ones. Note
      // these transcripts belong to the claude CLI, so this also removes them
      // from other clients.
      const TWO_WEEKS_MS = 14 * 24 * 60 * 60 * 1000
      if (stat.mtimeMs < Date.now() - TWO_WEEKS_MS && !userMeta[fileSessionId]?.pinned) {
        try { unlinkSync(filePath) } catch {}
        continue
      }

      // Read lines to extract metadata and validate transcript schema
      const meta: { validated: boolean; slug: string | null; firstMessage: string | null; lastTimestamp: string | null } = {
        validated: false, slug: null, firstMessage: null, lastTimestamp: null,
      }

      await new Promise<void>((resolve) => {
        const rl = createInterface({ input: createReadStream(filePath) })
        rl.on('line', (line: string) => {
          try {
            const obj = JSON.parse(line)
            // Validate: must have expected Claude transcript fields
            if (!meta.validated && obj.type && obj.uuid && obj.timestamp) {
              meta.validated = true
            }
            if (obj.slug && !meta.slug) meta.slug = obj.slug
            if (obj.timestamp) meta.lastTimestamp = obj.timestamp
            if (obj.type === 'user' && !meta.firstMessage) {
              const content = obj.message?.content
              if (typeof content === 'string') {
                meta.firstMessage = content.substring(0, 100)
              } else if (Array.isArray(content)) {
                const textPart = content.find((p: any) => p.type === 'text')
                meta.firstMessage = textPart?.text?.substring(0, 100) || null
              }
            }
          } catch {}
          // Read all lines to get the last timestamp
        })
        rl.on('close', () => resolve())
      })

      if (meta.validated) {
        sessions.push({
          sessionId: fileSessionId,
          slug: meta.slug,
          firstMessage: meta.firstMessage,
          lastTimestamp: meta.lastTimestamp || stat.mtime.toISOString(),
          size: stat.size,
        })
      }
    }

    // Pinned first, then most recent; always include every pinned session.
    const withMeta = sessions.map((s) => ({
      ...s, title: userMeta[s.sessionId]?.title ?? null, pinned: !!userMeta[s.sessionId]?.pinned, projectPath: cwd,
    }))
    withMeta.sort((a, b) => Number(b.pinned) - Number(a.pinned)
      || new Date(b.lastTimestamp).getTime() - new Date(a.lastTimestamp).getTime())
    const pinnedCount = withMeta.filter((s) => s.pinned).length
    return withMeta.slice(0, Math.max(20, pinnedCount + 10))
  } catch (err) {
    log(`LIST_SESSIONS error: ${err}`)
    return []
  }
})

// Delete a session's JSONL file from disk
ipcMain.handle(IPC.DELETE_SESSION, (_e, arg: { sessionId: string; projectPath?: string }) => {
  const sessionId = arg?.sessionId
  const projectPath = arg?.projectPath
  log(`IPC DELETE_SESSION ${sessionId}${projectPath ? ` (path=${projectPath})` : ''}`)

  // Validate sessionId — must be a strict UUID to prevent path traversal.
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  if (!sessionId || !UUID_RE.test(sessionId)) {
    log(`DELETE_SESSION: rejected invalid sessionId: ${sessionId}`)
    return false
  }

  try {
    const cwd = projectPath || process.cwd()
    if (/[\0\r\n]/.test(cwd) || !cwd.startsWith('/')) {
      log(`DELETE_SESSION: rejected invalid projectPath: ${cwd}`)
      return false
    }
    const encodedPath = cwd.replace(/\//g, '-')
    const filePath = join(homedir(), '.claude', 'projects', encodedPath, `${sessionId}.jsonl`)
    if (!existsSync(filePath)) return false
    unlinkSync(filePath)
    return true
  } catch (err) {
    log(`DELETE_SESSION error: ${err}`)
    return false
  }
})

// Load conversation history from a session's JSONL file
// Run a `!` command typed in the input bar, in the tab's folder. Only ever
// invoked from the user's own input. Non-interactive login shell: the user's
// PATH applies, but interactive rc output (e.g. neofetch) does not.
ipcMain.handle(IPC.RUN_SHELL, async (_e, arg: { command: string; cwd: string }) => {
  const command = typeof arg?.command === 'string' ? arg.command : ''
  const cwd = typeof arg?.cwd === 'string' ? arg.cwd.replace(/^~(?=$|\/)/, homedir()) : ''
  if (!command.trim()) return { output: '', exitCode: 1, truncated: false, timedOut: false }
  if (/\0/.test(cwd) || !cwd.startsWith('/') || !existsSync(cwd)) {
    return { output: `Folder not found: ${cwd}`, exitCode: 1, truncated: false, timedOut: false }
  }
  log(`IPC RUN_SHELL in ${cwd} (${command.length} chars)`)
  const MAX = 64 * 1024
  const { spawn } = require('child_process')
  return await new Promise((resolve) => {
    let output = ''
    let truncated = false
    let timedOut = false
    const child = spawn('/bin/zsh', ['-lc', command], { cwd, env: getCliEnv() })
    const take = (chunk: Buffer) => {
      if (output.length >= MAX) { truncated = true; return }
      output += chunk.toString('utf-8')
      if (output.length > MAX) { output = output.slice(0, MAX); truncated = true }
    }
    child.stdout.on('data', take)
    child.stderr.on('data', take)
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM') }, 60_000)
    child.on('error', (err: Error) => {
      clearTimeout(timer)
      resolve({ output: err.message, exitCode: 1, truncated, timedOut })
    })
    child.on('close', (code: number | null) => {
      clearTimeout(timer)
      resolve({ output, exitCode: code ?? 1, truncated, timedOut })
    })
  })
})

// Search transcripts (this folder, or every folder when projectPath is null).
ipcMain.handle(IPC.SEARCH_SESSIONS, async (_e, arg: { query: string; projectPath: string | null }) => {
  const query = typeof arg?.query === 'string' ? arg.query.slice(0, 200) : ''
  const projectPath = typeof arg?.projectPath === 'string' ? arg.projectPath : null
  log(`IPC SEARCH_SESSIONS ${projectPath ? `(path=${projectPath})` : '(all folders)'} q=${query.length} chars`)
  try {
    const meta = readSessionMeta()
    const q = query.trim().toLowerCase()
    const results = (await searchSessions(query, projectPath)).map((r) => ({
      ...r, title: meta[r.sessionId]?.title ?? null, pinned: !!meta[r.sessionId]?.pinned,
    }))
    // A name match ranks with content matches; pinned sessions first.
    return results
      .filter((r) => !q || r.snippet || r.title?.toLowerCase().includes(q))
      .sort((a, b) => Number(b.pinned) - Number(a.pinned))
  } catch (err) {
    log(`SEARCH_SESSIONS error: ${err}`)
    return []
  }
})

ipcMain.handle(IPC.SET_SESSION_META, (_e, arg: { sessionId: string; title?: string | null; pinned?: boolean }) => {
  if (!arg || typeof arg.sessionId !== 'string') return false
  const patch: { title?: string; pinned?: boolean } = {}
  if ('title' in arg) patch.title = typeof arg.title === 'string' ? arg.title.trim().slice(0, 120) : ''
  if ('pinned' in arg) patch.pinned = !!arg.pinned
  return updateSessionMeta(arg.sessionId, patch)
})

// Export a transcript to Markdown via a Save dialog. Returns the saved path.
ipcMain.handle(IPC.EXPORT_SESSION, async (_e, arg: { sessionId: string; projectPath: string; title: string }) => {
  const filePath = arg && transcriptPath(arg.sessionId, arg.projectPath)
  if (!filePath || !existsSync(filePath)) return null
  const title = (typeof arg.title === 'string' && arg.title.trim()) || 'Clod session'
  const safeName = title.replace(/[\/:*?"<>|\n\r]+/g, ' ').trim().slice(0, 80) || 'Clod session'
  if (process.platform === 'darwin') app.focus()
  const { canceled, filePath: target } = await dialog.showSaveDialog({
    defaultPath: join(homedir(), 'Downloads', `${safeName}.md`),
    filters: [{ name: 'Markdown', extensions: ['md'] }],
  })
  if (canceled || !target) return null
  const { writeFileSync } = require('fs')
  writeFileSync(target, await transcriptToMarkdown(filePath, title, arg.projectPath))
  log(`Exported session ${arg.sessionId} → ${target}`)
  shell.showItemInFolder(target)
  return target
})

ipcMain.handle(IPC.LOAD_SESSION, async (_e, arg: { sessionId: string; projectPath?: string } | string) => {
  const sessionId = typeof arg === 'string' ? arg : arg.sessionId
  const projectPath = typeof arg === 'string' ? undefined : arg.projectPath
  log(`IPC LOAD_SESSION ${sessionId}${projectPath ? ` (path=${projectPath})` : ''}`)

  // Validate sessionId — must be strict UUID to prevent path traversal via crafted filenames
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  if (!UUID_RE.test(sessionId)) {
    log(`LOAD_SESSION: rejected invalid sessionId: ${sessionId}`)
    return []
  }

  try {
    const cwd = projectPath || process.cwd()
    // Validate projectPath — reject null bytes, newlines, non-absolute paths
    if (/[\0\r\n]/.test(cwd) || !cwd.startsWith('/')) {
      log(`LOAD_SESSION: rejected invalid projectPath: ${cwd}`)
      return []
    }
    const encodedPath = cwd.replace(/\//g, '-')
    const filePath = join(homedir(), '.claude', 'projects', encodedPath, `${sessionId}.jsonl`)
    if (!existsSync(filePath)) return []

    const messages: SessionLoadMessage[] = []
    // The last main-thread assistant message so far: where an edit of the next prompt resumes from.
    let lastAssistant: string | null = null
    await new Promise<void>((resolve) => {
      const rl = createInterface({ input: createReadStream(filePath) })
      rl.on('line', (line: string) => {
        try {
          const obj = JSON.parse(line)
          if (obj.type === 'user') {
            const content = obj.message?.content
            let text = ''
            if (typeof content === 'string') {
              text = content
            } else if (Array.isArray(content)) {
              text = content
                .filter((b: any) => b.type === 'text')
                .map((b: any) => b.text)
                .join('\n')
            }
            if (text) {
              messages.push({ role: 'user', content: text, timestamp: new Date(obj.timestamp).getTime(), rewindAt: lastAssistant })
            }
          } else if (obj.type === 'assistant') {
            if (obj.uuid && !obj.isSidechain) lastAssistant = obj.uuid
            const content = obj.message?.content
            if (Array.isArray(content)) {
              for (const block of content) {
                if (block.type === 'text' && block.text) {
                  messages.push({ role: 'assistant', content: block.text, timestamp: new Date(obj.timestamp).getTime(), uuid: obj.uuid })
                } else if (block.type === 'tool_use' && block.name) {
                  messages.push({
                    role: 'tool',
                    content: '',
                    toolName: block.name,
                    timestamp: new Date(obj.timestamp).getTime(),
                  })
                }
              }
            }
          }
        } catch {}
      })
      rl.on('close', () => resolve())
    })
    return messages
  } catch (err) {
    log(`LOAD_SESSION error: ${err}`)
    return []
  }
})

ipcMain.handle(IPC.SELECT_DIRECTORY, async () => {
  if (!mainWindow) return null
  // macOS: activate app so unparented dialog appears on top (not behind other apps).
  // Unparented avoids modal dimming on the transparent overlay.
  // Activation is fine here — user is actively interacting with CLOD.
  if (process.platform === 'darwin') app.focus()
  const options: Electron.OpenDialogOptions = { properties: ['openDirectory'] }
  const result = process.platform === 'darwin'
    ? await dialog.showOpenDialog(options)
    : await dialog.showOpenDialog(mainWindow, options)
  return result.canceled ? null : result.filePaths[0]
})

// File paths in replies: whether one exists, and showing it in Finder.
function replyPath(path: unknown, cwd: unknown): string | null {
  if (typeof path !== 'string' || !looksLikePath(path)) return null
  const full = resolvePath(path, typeof cwd === 'string' ? cwd : '~', homedir())
  return existsSync(full) ? full : null
}
ipcMain.handle(IPC.PATH_EXISTS, (_e, path: unknown, cwd: unknown) => replyPath(path, cwd) !== null)
ipcMain.handle(IPC.REVEAL_PATH, async (_e, path: unknown, cwd: unknown) => {
  const full = replyPath(path, cwd)
  if (!full) return false
  if (statSync(full).isDirectory()) await shell.openPath(full)
  else shell.showItemInFolder(full)
  return true
})

ipcMain.handle(IPC.OPEN_EXTERNAL, async (_event, url: string) => {
  try {
    // Parse with URL constructor to reject malformed/ambiguous payloads
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    if (!parsed.hostname) return false
    await shell.openExternal(parsed.href)
    return true
  } catch {
    return false
  }
})

ipcMain.handle(IPC.ATTACH_FILES, async () => {
  if (!mainWindow) return null
  // macOS: activate app so unparented dialog appears on top
  if (process.platform === 'darwin') app.focus()
  const options: Electron.OpenDialogOptions = {
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: 'All Files', extensions: ['*'] },
      { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'] },
      { name: 'Code', extensions: ['ts', 'tsx', 'js', 'jsx', 'py', 'rs', 'go', 'md', 'json', 'yaml', 'toml'] },
    ],
  }
  const result = process.platform === 'darwin'
    ? await dialog.showOpenDialog(options)
    : await dialog.showOpenDialog(mainWindow, options)
  if (result.canceled || result.filePaths.length === 0) return null

  return attachmentsFor(result.filePaths)
})

// Files dragged onto Clod: attach them like the paperclip does (folders aren't files).
ipcMain.handle(IPC.ATTACH_PATHS, (_event, paths: unknown) => {
  if (!Array.isArray(paths)) return []
  const files = paths.filter((p): p is string => {
    if (typeof p !== 'string' || !p.startsWith('/')) return false
    try { return statSync(p).isFile() } catch { return false }
  })
  return attachmentsFor(files.slice(0, 20))
})

/** Attachments for files on disk, with a preview for small images. */
function attachmentsFor(filePaths: string[]): Attachment[] {
  const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg'])
  const mimeMap: Record<string, string> = {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
    '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/markdown',
    '.json': 'application/json', '.yaml': 'text/yaml', '.toml': 'text/toml',
  }

  return filePaths.map((fp: string) => {
    const ext = extname(fp).toLowerCase()
    const mime = mimeMap[ext] || 'application/octet-stream'
    const stat = statSync(fp)
    let dataUrl: string | undefined

    // Generate preview data URL for images (max 2MB to keep IPC fast)
    if (IMAGE_EXTS.has(ext) && stat.size < 2 * 1024 * 1024) {
      try {
        const buf = readFileSync(fp)
        dataUrl = `data:${mime};base64,${buf.toString('base64')}`
      } catch {}
    }

    return {
      id: crypto.randomUUID(),
      type: (IMAGE_EXTS.has(ext) ? 'image' : 'file') as Attachment['type'],
      name: basename(fp),
      path: fp,
      mimeType: mime,
      dataUrl,
      size: stat.size,
    }
  })
}

ipcMain.handle(IPC.TAKE_SCREENSHOT, async () => {
  if (!mainWindow) return null

  if (SPACES_DEBUG) snapshotWindowState('screenshot pre-hide')
  mainWindow.hide()
  await new Promise((r) => setTimeout(r, 250))

  try {
    const { spawn } = require('child_process')
    const { join } = require('path')
    const { tmpdir } = require('os')
    const { readFileSync, existsSync } = require('fs')

    const timestamp = Date.now()
    const screenshotPath = join(tmpdir(), `clod-screenshot-${timestamp}.png`)

    // Run screencapture ASYNCHRONOUSLY (not execSync). execSync blocks Electron's
    // main run loop for the whole interactive selection, and a stalled run loop can
    // make macOS drop the crosshair's first mousedown — so only the second drag
    // registered. Spawning keeps the run loop alive during selection.
    await new Promise<void>((resolve) => {
      const proc = spawn('/usr/sbin/screencapture', ['-i', screenshotPath], { stdio: 'ignore' })
      const timer = setTimeout(() => { try { proc.kill() } catch {} resolve() }, 60000)
      proc.on('close', () => { clearTimeout(timer); resolve() })
      proc.on('error', () => { clearTimeout(timer); resolve() })
    })

    if (!existsSync(screenshotPath)) {
      log('screenshot: no file written (cancelled or capture failed)')
      return null
    }

    // Downscale large captures (macOS-native `sips`, no deps) so full-screen
    // Retina grabs fit comfortably under the inline image size cap. `-Z` only
    // shrinks (never upscales) and preserves aspect ratio. Runs async so it
    // doesn't stall the main run loop; best-effort — on failure keep the original.
    await new Promise<void>((resolve) => {
      const sips = spawn('/usr/bin/sips', ['-Z', '1568', screenshotPath], { stdio: 'ignore' })
      const timer = setTimeout(() => { try { sips.kill() } catch {} resolve() }, 5000)
      sips.on('close', () => { clearTimeout(timer); resolve() })
      sips.on('error', () => { clearTimeout(timer); resolve() })
    })

    // Return structured attachment with data URL preview
    const buf = readFileSync(screenshotPath)
    log(`screenshot: captured ${buf.length} bytes at ${screenshotPath}`)
    return {
      id: crypto.randomUUID(),
      type: 'image',
      name: `screenshot ${++screenshotCounter}.png`,
      path: screenshotPath,
      mimeType: 'image/png',
      dataUrl: `data:image/png;base64,${buf.toString('base64')}`,
      size: buf.length,
    }
  } catch {
    return null
  } finally {
    if (mainWindow) {
      mainWindow.show()
      mainWindow.webContents.focus()
    }
    broadcast(IPC.WINDOW_SHOWN)
    if (SPACES_DEBUG) {
      log('[spaces] screenshot restore show+focus')
      snapshotWindowState('screenshot restore immediate')
      setTimeout(() => snapshotWindowState('screenshot restore +200ms'), 200)
    }
  }
})

let pasteCounter = 0
ipcMain.handle(IPC.PASTE_IMAGE, async (_event, dataUrl: string) => {
  try {
    const { writeFileSync } = require('fs')
    const { join } = require('path')
    const { tmpdir } = require('os')

    // Parse data URL: "data:image/png;base64,..."
    const match = dataUrl.match(/^data:(image\/(\w+));base64,(.+)$/)
    if (!match) return null

    const [, mimeType, ext, base64Data] = match
    const buf = Buffer.from(base64Data, 'base64')
    const timestamp = Date.now()
    const filePath = join(tmpdir(), `clod-paste-${timestamp}.${ext}`)
    writeFileSync(filePath, buf)

    return {
      id: crypto.randomUUID(),
      type: 'image',
      name: `pasted image ${++pasteCounter}.${ext}`,
      path: filePath,
      mimeType,
      dataUrl,
      size: buf.length,
    }
  } catch {
    return null
  }
})

ipcMain.handle(IPC.OPEN_IN_TERMINAL, (_event, arg: string | null | { sessionId?: string | null; projectPath?: string }) => {
  const { execFile } = require('child_process')
  const claudeBin = 'claude'

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

  // Support both old (string) and new ({ sessionId, projectPath }) calling convention
  let sessionId: string | null = null
  let projectPath: string = process.cwd()
  if (typeof arg === 'string') {
    sessionId = arg
  } else if (arg && typeof arg === 'object') {
    sessionId = arg.sessionId ?? null
    projectPath = arg.projectPath && arg.projectPath !== '~' ? arg.projectPath : process.cwd()
  }

  // Validate sessionId — must be a strict UUID to prevent injection into the shell command
  if (sessionId && !UUID_RE.test(sessionId)) {
    log(`OPEN_IN_TERMINAL: rejected invalid sessionId: ${sessionId}`)
    return false
  }

  // Sanitize projectPath — reject null bytes, newlines, and non-absolute paths
  if (/[\0\r\n]/.test(projectPath) || !projectPath.startsWith('/')) {
    log(`OPEN_IN_TERMINAL: rejected invalid projectPath: ${projectPath}`)
    return false
  }

  // Shell-safe single-quote escaping: replace ' with '\'' (end quote, escaped literal quote, reopen quote)
  // Single quotes block all shell expansion ($, `, \, etc.) — unlike double quotes which allow $() and backticks
  const shellSingleQuote = (s: string): string => "'" + s.replace(/'/g, "'\\''") + "'"
  // AppleScript string escaping: backslashes doubled, double quotes escaped
  const escapeAppleScript = (s: string): string => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')

  const safeDir = escapeAppleScript(shellSingleQuote(projectPath))

  let cmd: string
  if (sessionId) {
    // sessionId is UUID-validated above, safe to embed directly
    cmd = `cd ${safeDir} && ${claudeBin} --resume ${sessionId}`
  } else {
    cmd = `cd ${safeDir} && ${claudeBin}`
  }

  const script = `tell application "Terminal"
  activate
  do script "${cmd}"
end tell`

  try {
    execFile('/usr/bin/osascript', ['-e', script], (err: Error | null) => {
      if (err) log(`Failed to open terminal: ${err.message}`)
      else log(`Opened terminal with: ${cmd}`)
    })
    return true
  } catch (err: unknown) {
    log(`Failed to open terminal: ${err}`)
    return false
  }
})

// ─── Marketplace IPC ───

ipcMain.handle(IPC.MARKETPLACE_FETCH, async (_event, { forceRefresh } = {}) => {
  log('IPC MARKETPLACE_FETCH')
  return fetchCatalog(forceRefresh)
})

ipcMain.handle(IPC.MARKETPLACE_INSTALLED, async () => {
  log('IPC MARKETPLACE_INSTALLED')
  return listInstalled()
})

ipcMain.handle(IPC.MARKETPLACE_INSTALL, async (_event, { repo, pluginName, marketplace, sourcePath, isSkillMd }: { repo: string; pluginName: string; marketplace: string; sourcePath?: string; isSkillMd?: boolean }) => {
  log(`IPC MARKETPLACE_INSTALL: ${pluginName} from ${repo} (isSkillMd=${isSkillMd})`)
  return installPlugin(repo, pluginName, marketplace, sourcePath, isSkillMd)
})

ipcMain.handle(IPC.MARKETPLACE_UNINSTALL, async (_event, { pluginName }: { pluginName: string }) => {
  log(`IPC MARKETPLACE_UNINSTALL: ${pluginName}`)
  return uninstallPlugin(pluginName)
})

// ─── Theme Detection ───

ipcMain.handle(IPC.GET_THEME, () => {
  return { isDark: nativeTheme.shouldUseDarkColors }
})

nativeTheme.on('updated', () => {
  broadcast(IPC.THEME_CHANGED, nativeTheme.shouldUseDarkColors)
})

// ─── Permission Preflight ───
// Request all required macOS permissions upfront on first launch so the user
// is never interrupted mid-session by a permission prompt.

async function requestPermissions(): Promise<void> {
  if (process.platform !== 'darwin') return

  // ── Accessibility (required by the uiohook key hook for double-tap Option) ──
  // Cmd+Shift+K is always the fallback if this is denied.
  try {
    if (process.platform === 'darwin' && !systemPreferences.isTrustedAccessibilityClient(false)) {
      systemPreferences.isTrustedAccessibilityClient(true) // shows the system prompt
      log('Permission preflight: Accessibility not yet granted — prompted user')
    }
  } catch (err: any) {
    log(`Permission preflight: Accessibility check failed — ${err.message}`)
  }
  // Screen Recording: not requested upfront — macOS 15 Sequoia shows an alarming
  // "bypass private window picker" dialog. Let the OS prompt naturally if/when
  // the screenshot feature is actually used.
}

// ─── Explain selection ───

/** Register the "explain selection" shortcut from settings ('' = off). */
function applyExplainShortcut(): void {
  const saved = getSettings().explainShortcut
  const accelerator = typeof saved === 'string' ? saved : DEFAULT_EXPLAIN_SHORTCUT
  registerExplainShortcut(accelerator, (text) => {
    showWindow('explain selection')
    const reason = text ? null : process.platform === 'darwin' && !systemPreferences.isTrustedAccessibilityClient(false) ? 'accessibility' : 'empty'
    mainWindow?.webContents.send(IPC.EXPLAIN_SELECTION, text, reason)
  })
}

// ─── App Lifecycle ───

app.whenReady().then(async () => {
  // macOS: become an accessory app. Accessory apps can have key windows (keyboard works)
  // without deactivating the currently active app (hover preserved in browsers).
  // This is how Spotlight, Alfred, Raycast work.
  if (process.platform === 'darwin' && app.dock) {
    app.dock.hide()
  }

  // First launch: until Claude Code is installed and signed in, open the
  // guided setup (in the settings app) instead of prompting for permissions.
  // Users who already have it all are marked as set up without seeing it.
  await startSetupServer(() => controlPlane.restartIdleProcesses())
  if (getSettings().setupCompleted !== true && !process.env.CLOD_DEMO && !process.env.CLOD_FILM) {
    if (isSetUp()) saveSettings({ setupCompleted: true })
    else {
      saveSettings({ showSetup: true })
      openSettingsApp()
    }
  }
  // Request permissions upfront so the user is never interrupted mid-session.
  if (getSettings().setupCompleted === true) await requestPermissions()

  installContentSecurityPolicy()

  // Skill provisioning — non-blocking, streams status to renderer
  ensureSkills((status: SkillStatus) => {
    log(`Skill ${status.name}: ${status.state}${status.error ? ` — ${status.error}` : ''}`)
    broadcast(IPC.SKILL_STATUS, status)
  }).catch((err: Error) => log(`Skill provisioning error: ${err.message}`))

  createWindow()
  snapshotWindowState('after createWindow')

  if (SPACES_DEBUG) {
    mainWindow?.on('show', () => snapshotWindowState('event window show'))
    mainWindow?.on('hide', () => snapshotWindowState('event window hide'))
    mainWindow?.on('focus', () => snapshotWindowState('event window focus'))
    mainWindow?.on('blur', () => snapshotWindowState('event window blur'))
    mainWindow?.webContents.on('focus', () => snapshotWindowState('event webContents focus'))
    mainWindow?.webContents.on('blur', () => snapshotWindowState('event webContents blur'))

    app.on('browser-window-focus', () => snapshotWindowState('event app browser-window-focus'))
    app.on('browser-window-blur', () => snapshotWindowState('event app browser-window-blur'))

    screen.on('display-added', (_e, display) => {
      log(`[spaces] event display-added id=${display.id}`)
      snapshotWindowState('event display-added')
    })
    screen.on('display-removed', (_e, display) => {
      log(`[spaces] event display-removed id=${display.id}`)
      snapshotWindowState('event display-removed')
    })
    screen.on('display-metrics-changed', (_e, display, changedMetrics) => {
      log(`[spaces] event display-metrics-changed id=${display.id} changed=${changedMetrics.join(',')}`)
      snapshotWindowState('event display-metrics-changed')
    })
  }


  // Primary: double-tap Option (via global key hook — needs Accessibility permission).
  // The hook always runs but only toggles when hotkeyMode is 'double-option', so
  // switching modes at runtime needs no start/stop of the native hook.
  // Fallback: Cmd+Shift+K always works even if Accessibility is denied.
  registerOptionDoubleTap(() => { if (hotkeyMode === 'double-option') toggleWindow('double-tap Option') })
  globalShortcut.register('CommandOrControl+Shift+K', () => toggleWindow('shortcut Cmd/Ctrl+Shift+K'))
  applyExplainShortcut()

  const trayIconPath = join(__dirname, '../../resources/trayTemplate.png')
  const trayIcon = nativeImage.createFromPath(trayIconPath)
  trayIcon.setTemplateImage(true)
  tray = new Tray(trayIcon)
  tray.setToolTip('Clod — Claude Code UI')
  tray.on('click', () => toggleWindow('tray click'))
  const buildTrayMenu = (update: AvailableUpdate | null) => {
    tray?.setContextMenu(
      Menu.buildFromTemplate([
        ...(update ? [
          { label: `Download Clod ${update.version}…`, click: () => { downloadUpdate().catch(() => shell.openExternal(update.url)) } },
          { type: 'separator' as const },
        ] : []),
        { label: 'Show Clod', click: () => showWindow('tray menu') },
        { label: 'Settings…', accelerator: 'Command+,', click: () => openSettingsApp() },
        { type: 'separator' },
        { label: 'Quit', click: () => { app.quit() } },
      ])
    )
  }
  buildTrayMenu(null)
  startUpdateChecks((update) => buildTrayMenu(update))

  // app 'activate' fires when macOS brings the app to the foreground (e.g. after
  // webContents.focus() triggers applicationDidBecomeActive on some macOS versions).
  // Using showWindow here instead of toggleWindow prevents the re-entry race where
  // a summon immediately hides itself because activate fires mid-show.
  app.on('activate', () => showWindow('app activate'))
})

app.on('will-quit', () => {
  stopOptionDoubleTap()
  globalShortcut.unregisterAll()
  controlPlane.shutdown()
  stopSetupServer()
  // Close the settings window too, so after an update it can't keep running
  // the old version.
  try { require('child_process').spawnSync('/usr/bin/pkill', ['-x', 'Clod Settings']) } catch {}
  flushLogs()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})
