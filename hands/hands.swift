// hands: the Mac half of a handoff (src/handoffAgent.ts). Where things are on screen, and a click or
// keystrokes put there, for a tap Jared made on a screenshot from his phone or watch.
//
//   hands windows                → one line of JSON per window on screen, front to back:
//                                  {"id","app","title","x","y","w","h"} (points, any display)
//   hands window <app> [title]   → {"app","x","y","w","h"}: the screen area covering every on-screen
//                                  window of that app (exact owner name, as `windows` lists it), only
//                                  those whose title contains `title` when one is given
//   hands focused                → {"app","role","secure","label","x","y","w","h"}: where typing goes now
//   hands dialog                 → {"app","x","y","w","h"} of a system authentication dialog on screen, or nothing
//   hands screen <x> <y>         → {"x","y","w","h"}: the whole display that point is on
//   hands click <x> <y> [left|right] [count] [mods]
//                                → a click at that global point: left by default, `count` 2 for a double
//                                  click, `mods` held during it ('cmd', 'cmd+shift')
//   hands move <x> <y>           → the pointer to that point (hover)
//   hands scroll <x> <y> <dx> <dy> → the wheel at that point, by dx, dy points (positive: right, down —
//                                  the way the view travels, so dy < 0 shows what is above)
//   hands drag <x> <y> <x2> <y2> → press at the first point, move to the second, let go
//   hands type                   → types stdin as it is (any characters; nothing is echoed)
//   hands key <combo>            → a key with any modifiers: 'enter', 'down', 'pagedown', 'cmd+a',
//                                  'cmd+shift+z' (handoff.normalizeKey's form: modifiers, then the key)
//   hands activate <pid>         → brings that process's app to the front, switching Space (one of two Chromes)
//   hands chrome-tab <pid> <id>… → in the Chrome running as <pid>, makes the first of those tab ids
//                                  still open (the extension's tab ids, in order of preference) the
//                                  active tab of its window and that window the front one; "missing" on
//                                  stdout when none is open. By pid, because
//                                  AppleScript's "Google Chrome" means whichever copy it finds first
//
// Posting events needs Accessibility, which is held by the process that launched this (hands-launch),
// so this is run only as that launcher's descendant. Every failure exits non-zero with a reason.
import AppKit
import ScriptingBridge
import CoreGraphics
import Foundation

func fail(_ msg: String) -> Never {
    FileHandle.standardError.write((msg + "\n").data(using: .utf8)!)
    exit(1)
}

func json(_ obj: [String: Any]) {
    let d = try! JSONSerialization.data(withJSONObject: obj)
    print(String(data: d, encoding: .utf8)!)
}

// Without the grant macOS drops a posted event without a word, so a click would report success while
// nothing happened on screen. Checked before every post, so the handoff says why instead.
//
// The WindowServer checks the grant on each event AFTER it is posted, by looking up the process that
// sent it. A sender that has already exited fails that lookup ("Sender is prohibited from synthesizing
// events") and the event is dropped. Exiting straight after a click drops the mouse-up: the app under
// the pointer is left holding a button that never comes up, and while it waits for the release it
// answers no Apple Event, so every script sent to it times out until a real click or keypress at the Mac.
// So every event is followed by a pause, and the process stays alive after its last one (`settle`).
var posted = false
func settle() { if posted { usleep(400_000) } }

func post(_ e: CGEvent?) {
    guard CGPreflightPostEventAccess() else {
        fail("the Mac has not allowed clicks and keystrokes: turn on hands-launch under System Settings > Privacy & Security > Accessibility")
    }
    guard let e else { fail("could not make an event") }
    e.post(tap: .cghidEventTap)
    posted = true
    usleep(20_000)
}

/// The modifier flags named in 'cmd+shift' form; nil when one is not a modifier.
func modifierFlags(_ names: [String]) -> CGEventFlags? {
    var f = CGEventFlags()
    for n in names {
        switch n {
        case "cmd": f.insert(.maskCommand)
        case "ctrl": f.insert(.maskControl)
        case "option": f.insert(.maskAlternate)
        case "shift": f.insert(.maskShift)
        default: return nil
        }
    }
    return f
}

/// Virtual key codes (ANSI layout) for every key `hands key` presses.
let keyCodes: [String: CGKeyCode] = [
    "enter": 36, "tab": 48, "space": 49, "backspace": 51, "escape": 53, "delete": 117,
    "home": 115, "end": 119, "pageup": 116, "pagedown": 121, "left": 123, "right": 124, "down": 125, "up": 126,
    "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111,
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12, "w": 13, "e": 14, "r": 15,
    "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29,
    "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44,
    "n": 45, "m": 46, ".": 47, "`": 50,
]
/// Keys a real keyboard sends with the function flag (and the arrows with the keypad flag too); some apps
/// read those flags to tell an arrow from a letter.
let fnKeys: Set<String> = ["home", "end", "pageup", "pagedown", "delete", "left", "right", "up", "down",
                           "f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8", "f9", "f10", "f11", "f12"]

func point(_ v: [String], _ at: Int, _ usage: String) -> CGPoint {
    guard v.count > at + 1, let x = Double(v[at]), let y = Double(v[at + 1]) else { fail("usage: \(usage)") }
    return CGPoint(x: x, y: y)
}

func mouse(_ type: CGEventType, _ p: CGPoint, _ button: CGMouseButton = .left, clicks: Int64 = 1, flags: CGEventFlags = []) {
    let e = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: p, mouseButton: button)
    e?.setIntegerValueField(.mouseEventClickState, value: clicks)
    if !flags.isEmpty { e?.flags = flags }
    post(e)
}

let args = CommandLine.arguments.dropFirst()
guard let cmd = args.first else { fail("usage: hands windows|window app [title]|click x y|move x y|scroll x y dx dy|drag x y x2 y2|type|key combo") }

switch cmd {
case "windows", "window":
    let want = args.dropFirst().first
    let titled = args.dropFirst(2).first
    // Everything the app has on screen, as one rectangle: the bounding box of all its matching windows.
    // An app is often several windows (full-screen Chrome is its tab strip, toolbar and page as separate
    // windows, plus bubbles; a dialog can sit beside its main window), and the screen area that shows
    // all of them is what a screenshot of "that app" has to cover.
    var box: CGRect? = nil
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    for w in list where (w[kCGWindowLayer as String] as? Int) == 0 {
        guard let id = w[kCGWindowNumber as String] as? Int,
              let app = w[kCGWindowOwnerName as String] as? String,
              let r = w[kCGWindowBounds as String] as? [String: CGFloat],
              let wd = r["Width"], let ht = r["Height"], wd > 40, ht > 40 else { continue }
        let title = w[kCGWindowName as String] as? String ?? ""
        let row: [String: Any] = ["id": id, "app": app, "title": title, "x": r["X"] ?? 0, "y": r["Y"] ?? 0, "w": wd, "h": ht]
        if cmd == "windows" { json(row); continue }
        if app == want && (titled == nil || title.localizedCaseInsensitiveContains(titled!)) {
            let r = CGRect(x: r["X"] ?? 0, y: r["Y"] ?? 0, width: wd, height: ht)
            box = box.map { $0.union(r) } ?? r
        }
    }
    if cmd == "window" {
        guard let b = box else { fail("no window of \(want ?? "?")\(titled.map { " titled \($0)" } ?? "") on screen") }
        json(["app": want!, "x": b.minX, "y": b.minY, "w": b.width, "h": b.height])
    }

case "dialog":
    // A system dialog on screen (SecurityAgent's "wants to make changes", the Touch ID sheet, and
    // UserNotificationCenter's privacy prompts such as "node wants access to control Music"):
    // {"app","x","y","w","h"}, or nothing. It floats above every app (layer > 0), so it is always
    // what he sees, and raising any app beneath it only takes the keyboard focus away from it.
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
    for w in list {
        guard let app = w[kCGWindowOwnerName as String] as? String, ["SecurityAgent", "coreautha", "UserNotificationCenter"].contains(app),
              let r = w[kCGWindowBounds as String] as? [String: CGFloat], (r["Width"] ?? 0) > 40 else { continue }
        json(["app": app, "x": r["X"] ?? 0, "y": r["Y"] ?? 0, "w": r["Width"] ?? 0, "h": r["Height"] ?? 0])
        break
    }

case "focused":
    // Where typing goes now: the frontmost app's focused element, as {"app","role","secure","label","x","y",
    // "w","h"} (points), or nothing. `secure` is a password field; `label` is its placeholder, title or
    // description ("Password").
    guard let front = NSWorkspace.shared.frontmostApplication else { break }
    let ax = AXUIElementCreateApplication(front.processIdentifier)
    var el: CFTypeRef?
    guard AXUIElementCopyAttributeValue(ax, kAXFocusedUIElementAttribute as CFString, &el) == .success, let e = el else { break }
    let f = e as! AXUIElement
    func str(_ a: String) -> String? { var v: CFTypeRef?; AXUIElementCopyAttributeValue(f, a as CFString, &v); return (v as? String).flatMap { $0.isEmpty ? nil : $0 } }
    var pv: CFTypeRef?, sv: CFTypeRef?
    AXUIElementCopyAttributeValue(f, kAXPositionAttribute as CFString, &pv)
    AXUIElementCopyAttributeValue(f, kAXSizeAttribute as CFString, &sv)
    var p = CGPoint.zero, z = CGSize.zero
    if let pv { AXValueGetValue(pv as! AXValue, .cgPoint, &p) }
    if let sv { AXValueGetValue(sv as! AXValue, .cgSize, &z) }
    json(["app": front.localizedName ?? "", "role": str(kAXRoleAttribute) ?? "", "secure": str(kAXSubroleAttribute) == "AXSecureTextField",
          "label": str(kAXPlaceholderValueAttribute) ?? str(kAXTitleAttribute) ?? str(kAXDescriptionAttribute) ?? "",
          "x": p.x, "y": p.y, "w": z.width, "h": z.height])

case "screen":
    // The display a point is on, in global points (top-left origin, like the window list).
    let v = Array(args.dropFirst())
    guard v.count == 2, let x = Double(v[0]), let y = Double(v[1]) else { fail("usage: hands screen x y") }
    var ids = [CGDirectDisplayID](repeating: 0, count: 8)
    var n: UInt32 = 0
    CGGetDisplaysWithPoint(CGPoint(x: x, y: y), 8, &ids, &n)
    let d = n > 0 ? ids[0] : CGMainDisplayID()
    let b = CGDisplayBounds(d)
    json(["x": b.minX, "y": b.minY, "w": b.width, "h": b.height])

case "activate":
    guard let v = args.dropFirst().first, let pid = Int32(v), let app = NSRunningApplication(processIdentifier: pid) else {
        fail("usage: hands activate pid (a running app)")
    }
    // Through Accessibility (the grant hands-launch holds), as System Events' `frontmost` does: unlike
    // NSRunningApplication.activate, it switches to the Space the app's windows are on, so an app behind a
    // full-screen window comes onto the screen to be captured.
    let ax = AXUIElementCreateApplication(pid)
    if AXUIElementSetAttributeValue(ax, kAXFrontmostAttribute as CFString, kCFBooleanTrue) != .success {
        guard app.activate(options: [.activateAllWindows]) else { fail("could not activate pid \(pid)") }
    }

case "chrome-tab":
    let v = Array(args.dropFirst())
    guard v.count >= 2, let pid = Int32(v[0]), v.dropFirst().allSatisfy({ Int($0) != nil }),
          let chrome = SBApplication(processIdentifier: pid) else { fail("usage: hands chrome-tab pid tabid...") }
    // Every open tab's window and index, keyed by id. Chrome's scripting bridge answers the id as a string
    // or a number depending on the call, so it is keyed by its text.
    var open: [String: (NSObject, Int)] = [:]
    for case let w as NSObject in (chrome.value(forKey: "windows") as? SBElementArray) ?? [] {
        for (i, t) in ((w.value(forKey: "tabs") as? SBElementArray) ?? []).enumerated() {
            if let tab = t as? NSObject, let id = tab.value(forKey: "id") { open["\(id)"] = (w, i + 1) }
        }
    }
    if let (w, i) = v.dropFirst().compactMap({ open[String(Int($0)!)] }).first {
        w.setValue(i, forKey: "activeTabIndex")
        w.setValue(1, forKey: "index")
        print("ok")
    } else { print("missing") }

case "click":
    let usage = "hands click x y [left|right] [count] [mods]"
    let v = Array(args.dropFirst())
    let p = point(v, 0, usage)
    let right = v.count > 2 && v[2] == "right"
    guard v.count <= 2 || ["left", "right"].contains(v[2]) else { fail("usage: \(usage)") }
    let count = v.count > 3 ? Int64(v[3]) ?? 0 : 1
    guard (1...3).contains(count) else { fail("usage: \(usage) (count 1-3)") }
    guard let flags = modifierFlags(v.count > 4 ? v[4].split(separator: "+").map(String.init) : []) else { fail("usage: \(usage) (mods: cmd, ctrl, option, shift)") }
    let (down, up, button): (CGEventType, CGEventType, CGMouseButton) = right ? (.rightMouseDown, .rightMouseUp, .right) : (.leftMouseDown, .leftMouseUp, .left)
    mouse(.mouseMoved, p)
    // A double click is a second click whose click state is 2, as the system numbers a real one.
    for n in 1...count {
        mouse(down, p, button, clicks: n, flags: flags)
        mouse(up, p, button, clicks: n, flags: flags)
    }

case "move":
    mouse(.mouseMoved, point(Array(args.dropFirst()), 0, "hands move x y"))

case "scroll":
    let usage = "hands scroll x y dx dy"
    let v = Array(args.dropFirst())
    let p = point(v, 0, usage)
    guard v.count == 4, let dx = Double(v[2]), let dy = Double(v[3]) else { fail("usage: \(usage)") }
    // The wheel scrolls whatever is under the pointer, so the pointer goes there first. A wheel event's
    // positive value moves the view up/left, the opposite of dx/dy here. Sent in steps, as a trackpad
    // does: a single huge delta is clamped or ignored by some scroll views.
    mouse(.mouseMoved, p)
    let step = 100.0
    let n = max(1, Int((max(abs(dx), abs(dy)) / step).rounded(.up)))
    for _ in 0..<n {
        let e = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2,
                        wheel1: Int32((-dy / Double(n)).rounded()), wheel2: Int32((-dx / Double(n)).rounded()), wheel3: 0)
        post(e)
        usleep(15_000)
    }

case "drag":
    let usage = "hands drag x y x2 y2"
    let v = Array(args.dropFirst())
    let a = point(v, 0, usage), b = point(v, 2, usage)
    mouse(.mouseMoved, a)
    mouse(.leftMouseDown, a)
    // Moved in steps with the button down, so the app sees a drag rather than a jump.
    let steps = 15
    for i in 1...steps {
        let t = CGFloat(i) / CGFloat(steps)
        mouse(.leftMouseDragged, CGPoint(x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t))
        usleep(15_000)
    }
    mouse(.leftMouseUp, b)

case "type":
    let text = String(data: FileHandle.standardInput.readDataToEndOfFile(), encoding: .utf8) ?? ""
    let units = Array(text.utf16)
    var i = 0
    while i < units.count {            // CGEvent carries at most 20 UTF-16 units per event
        var chunk = Array(units[i..<min(i + 20, units.count)])
        for down in [true, false] {
            let e = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: down)
            e?.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: &chunk)
            post(e)
        }
        i += 20
    }

case "key":
    let usage = "hands key [cmd+][ctrl+][option+][shift+]<key>"
    guard let combo = args.dropFirst().first else { fail("usage: \(usage)") }
    var parts = combo.split(separator: "+", omittingEmptySubsequences: false).map(String.init)
    let name = parts.removeLast()
    guard let code = keyCodes[name] else { fail("unknown key \(name): \(usage)") }
    guard var flags = modifierFlags(parts) else { fail("unknown modifier in \(combo): \(usage)") }
    if fnKeys.contains(name) { flags.insert(.maskSecondaryFn) }
    if ["left", "right", "up", "down"].contains(name) { flags.insert(.maskNumericPad) }
    for down in [true, false] {
        let e = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down)
        e?.flags = flags
        post(e)
    }

default:
    fail("unknown command \(cmd)")
}
settle()
