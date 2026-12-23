// Typing text on the Mac, shared by `hands type` and the live screen (screenshare).
//
// EACH CHARACTER IS THE KEY THAT TYPES IT, pressed as a keyboard would: its own key code, with the Shift key
// itself held for a capital or a symbol. An event can also carry any text on key code 0, and ordinary Mac
// apps read that text; NoMachine reads only the key code (0 is "a") and Shift only from its own key, so there
// every character of a password arrives as "a" and still looks right as dots. The key's event carries no text
// at all: with text set on it, NoMachine gets "a" even when the key code is right.
//
// A character no key types (an emoji, an accent), and all of a text too long to press key by key, goes as text.
import Carbon
import CoreGraphics
import Foundation

/// `keyed`: `code` is the key that types `text`; false carries the text instead.
struct KeyPress: Equatable { let code: CGKeyCode; let shift: Bool; let text: String; let keyed: Bool }

/// What each key types on the current keyboard layout, plain and with Shift. First read on the main thread:
/// the input source calls are refused anywhere else.
let typingKeys: [Character: (CGKeyCode, Bool)] = {
    var out: [Character: (CGKeyCode, Bool)] = [:]
    guard let src = TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue(),
          let raw = TISGetInputSourceProperty(src, kTISPropertyUnicodeKeyLayoutData) else { return out }
    let data = Unmanaged<CFData>.fromOpaque(raw).takeUnretainedValue() as Data
    data.withUnsafeBytes { (p: UnsafeRawBufferPointer) in
        let layout = p.baseAddress!.assumingMemoryBound(to: UCKeyboardLayout.self)
        for shift in [false, true] {
            for code in 0..<51 {      // the main block; above it is the keypad, which types the same digits
                var dead: UInt32 = 0, n = 0
                var buf = [UniChar](repeating: 0, count: 4)
                let ok = UCKeyTranslate(layout, UInt16(code), UInt16(kUCKeyActionDown), shift ? UInt32(shiftKey >> 8) & 0xFF : 0,
                                        UInt32(LMGetKbdType()), OptionBits(kUCKeyTranslateNoDeadKeysMask), &dead, 4, &n, &buf)
                guard ok == noErr, n == 1, buf[0] >= 0x20, buf[0] != 0x7F else { continue }
                let c = Character(String(utf16CodeUnits: buf, count: 1))
                if out[c] == nil { out[c] = (CGKeyCode(code), shift) }
            }
        }
    }
    return out
}()

/// The longest text pressed key by key. Past it (a long message into an ordinary app) the text goes in
/// pieces of 20 UTF-16 units, the most one event carries.
let KEYED_MAX = 200

func typingPlan(_ text: String) -> [KeyPress] {
    if text.count <= KEYED_MAX {
        return text.map { c in
            if let (code, shift) = typingKeys[c] { return KeyPress(code: code, shift: shift, text: String(c), keyed: true) }
            return KeyPress(code: 0, shift: false, text: String(c), keyed: false)
        }
    }
    let units = Array(text.utf16)
    return stride(from: 0, to: units.count, by: 20).map {
        KeyPress(code: 0, shift: false, text: String(decoding: units[$0..<min($0 + 20, units.count)], as: UTF16.self), keyed: false)
    }
}

/// Presses the plan through `send`, which posts an event with exactly the modifiers it is given.
func typeText(_ text: String, _ send: (CGEvent?, CGEventFlags) -> Void) {
    let SHIFT: CGKeyCode = 56
    for k in typingPlan(text) {
        let f: CGEventFlags = k.shift ? .maskShift : []
        if k.shift { send(CGEvent(keyboardEventSource: nil, virtualKey: SHIFT, keyDown: true), f) }
        var units = Array(k.text.utf16)
        for down in [true, false] {
            let e = CGEvent(keyboardEventSource: nil, virtualKey: k.code, keyDown: down)
            if !k.keyed { e?.keyboardSetUnicodeString(stringLength: units.count, unicodeString: &units) }
            send(e, f)
        }
        if k.shift { send(CGEvent(keyboardEventSource: nil, virtualKey: SHIFT, keyDown: false), []) }
    }
}
