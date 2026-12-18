// clod-keys: keeps ⌘V, ⌘C and the other edit keys away from the app behind
// Clod while Clod's window has the keyboard.
//
// Clod's window never makes Clod the active app (so the app behind keeps its
// focus and title bar), but macOS then lets that app's menu take ⌘ keys. This
// helper watches key presses with an event tap. While Clod has the keyboard,
// it swallows the edit keys and prints which one was pressed, and Clod
// carries it out. If Clod quits, stdin closes and this exits, so keys can
// never stay captured.
//
// Clod says (on stdin) "on" when its window takes the keyboard, "off" when it
// loses it or hides, and "hover 1"/"hover 0" as the pointer moves on and off
// its visible UI. It also answers "onscreen <window number>" with whether
// that window is showing on the desktop (Space) in front. Electron doesn't always notice the keyboard moving between
// Clod and the app behind, so clicks decide too: a click on Clod's UI means
// Clod has the keyboard, and a click anywhere else means it doesn't.
import AppKit
import Foundation

setvbuf(stdout, nil, _IOLBF, 0)
var enabled = false
var hover = false

func command(for event: CGEvent) -> String? {
  let flags = event.flags
  guard flags.contains(.maskCommand), !flags.contains(.maskControl), !flags.contains(.maskAlternate) else { return nil }
  guard let key = NSEvent(cgEvent: event)?.charactersIgnoringModifiers?.lowercased() else { return nil }
  let shift = flags.contains(.maskShift)
  switch key {
  case "v": return shift ? "pasteAndMatchStyle" : "paste"
  case "c": return shift ? nil : "copy"
  case "x": return shift ? nil : "cut"
  case "a": return shift ? nil : "selectAll"
  case "z": return shift ? "redo" : "undo"
  default: return nil
  }
}

var tap: CFMachPort?
let callback: CGEventTapCallBack = { _, type, event, _ in
  if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
    if let tap { CGEvent.tapEnable(tap: tap, enable: true) }
    return Unmanaged.passUnretained(event)
  }
  if type == .leftMouseDown || type == .rightMouseDown {
    enabled = hover
    return Unmanaged.passUnretained(event)
  }
  guard enabled, type == .keyDown, let cmd = command(for: event) else { return Unmanaged.passUnretained(event) }
  print(cmd)
  return nil // swallowed: the app behind never sees it
}

tap = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap, options: .defaultTap,
                        eventsOfInterest: CGEventMask(1 << CGEventType.keyDown.rawValue)
                          | CGEventMask(1 << CGEventType.leftMouseDown.rawValue)
                          | CGEventMask(1 << CGEventType.rightMouseDown.rawValue),
                        callback: callback, userInfo: nil)
guard let tap else {
  print("unavailable") // no Accessibility permission
  exit(2)
}
let source = CFMachPortCreateRunLoopSource(nil, tap, 0)
CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
CGEvent.tapEnable(tap: tap, enable: true)
print("ready")

Thread {
  while let line = readLine() {
    let msg = line.trimmingCharacters(in: .whitespaces)
    DispatchQueue.main.async {
      switch msg {
      case "on": enabled = true
      case "off": enabled = false; hover = false
      case "hover 1": hover = true
      case "hover 0": hover = false
      default:
        // "onscreen <window number>": is that window showing on the current desktop?
        if msg.hasPrefix("onscreen "), let id = Int(msg.dropFirst(9)) {
          let shown = (CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? [])
            .contains { ($0[kCGWindowNumber as String] as? Int) == id }
          print("onscreen \(id) \(shown ? 1 : 0)")
        }
      }
    }
  }
  exit(0) // Clod has gone
}.start()

CFRunLoopRun()
