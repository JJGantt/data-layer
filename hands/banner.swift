// banner "<text>": a strip along the bottom of the Mac's screen saying a session is driving it, for as long as this
// process runs. The handoff agent starts it when a session's drive of the Mac opens and kills it when the drive ends.
// It never takes focus or a click (nonactivating, ignores the mouse), and it shows over full-screen apps and on every
// space. It exits by itself when the agent that started it exits, so a crashed agent never leaves it up.
import AppKit

let text = CommandLine.arguments.dropFirst().joined(separator: " ")
let app = NSApplication.shared
app.setActivationPolicy(.accessory)

let screen = NSScreen.main ?? NSScreen.screens[0]
let width: CGFloat = min(900, screen.frame.width - 40), height: CGFloat = 46
let frame = NSRect(x: screen.frame.midX - width / 2, y: screen.frame.minY + 24, width: width, height: height)
let panel = NSPanel(contentRect: frame, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
panel.level = .screenSaver
panel.collectionBehavior = [.canJoinAllSpaces, .stationary, .fullScreenAuxiliary, .ignoresCycle]
panel.ignoresMouseEvents = true
panel.isOpaque = false
panel.backgroundColor = .clear
panel.hasShadow = true

let box = NSView(frame: NSRect(origin: .zero, size: frame.size))
box.wantsLayer = true
box.layer?.backgroundColor = NSColor(calibratedRed: 0.75, green: 0.1, blue: 0.1, alpha: 0.94).cgColor
box.layer?.cornerRadius = 10
let label = NSTextField(labelWithString: text)
label.font = .boldSystemFont(ofSize: 19)
label.textColor = .white
label.alignment = .center
label.lineBreakMode = .byTruncatingTail
label.frame = NSRect(x: 12, y: (height - 26) / 2, width: width - 24, height: 26)
box.addSubview(label)
panel.contentView = box
panel.orderFrontRegardless()

// Gone with the agent: an exit event on the parent, not a timer.
let parent = getppid()
let watch = DispatchSource.makeProcessSource(identifier: parent, eventMask: .exit, queue: .main)
watch.setEventHandler { exit(0) }
watch.resume()
if getppid() != parent || parent == 1 { exit(0) }
signal(SIGTERM) { _ in exit(0) }
app.run()
