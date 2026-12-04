import AppKit
import LoomCompiler
import LoomCore
import LoomUI

// Settings come from the environment:
// SOMA_JOBS_URL    the WebSocket, ws://127.0.0.1:8797/socket by default (a dev soma; prod's 8790 is behind tailscale serve)
// SOMA_JOBS_LOGIN  the Tailscale-User-Login a serve-mode dev soma requires, sent by this client itself; unset, none is sent
// SOMA_JOBS_SHOT   a PNG path: on SIGUSR1 the app writes its window there, for a process without Screen Recording access
let environment = ProcessInfo.processInfo.environment
let socketURL = environment["SOMA_JOBS_URL"].flatMap(URL.init(string:)) ?? URL(string: "ws://127.0.0.1:8797/socket")!
let login = environment["SOMA_JOBS_LOGIN"].flatMap { $0.isEmpty ? nil : $0 }
let shotPath = environment["SOMA_JOBS_SHOT"].flatMap { $0.isEmpty ? nil : $0 }
/// The trust the document runs at, and the one `loomc check` and `loomc test` are run at: it needs no library.
let trust = LoomTrust.user

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data("jobs-window: \(message)\n".utf8))
    exit(1)
}

func record(_ job: Job) -> Value {
    var fields: [String: Value] = ["card": .string(job.card), "state": .string(job.state)]
    if let fingerprint = job.fingerprint { fields["fingerprint"] = .string(fingerprint) }
    return .record(fields)
}

func context(dark: Bool) -> LoomUIContext {
    LoomUIContext(theme: dark ? .dark : .light, localize: { $0 })
}

func isDark(_ appearance: NSAppearance) -> Bool {
    appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
}

/// The window as the window server draws it, frame included. CGWindowListCreateImage is not in the macOS 15 SDK, so it
/// is looked up as loombench does (Loom's Sources/loombench/main.swift); a process may capture its own windows.
func capture(_ window: NSWindow) -> CGImage? {
    typealias CaptureFunction = @convention(c) (CGRect, UInt32, UInt32, UInt32) -> Unmanaged<CGImage>?
    guard let handle = dlopen("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics", RTLD_NOW),
          let symbol = dlsym(handle, "CGWindowListCreateImage")
    else { return nil }
    // kCGWindowListOptionIncludingWindow, kCGWindowImageBoundsIgnoreFraming
    return unsafeBitCast(symbol, to: CaptureFunction.self)(.null, 1 << 3, UInt32(window.windowNumber), 1)?.takeRetainedValue()
}

final class AppDelegate: NSObject, NSApplicationDelegate {
    private var window: NSWindow!
    private var loomView: LoomView!
    private var socket: JobsSocket!
    private var appearanceObservation: NSKeyValueObservation?
    private var shotSignal: DispatchSourceSignal?

    private func writeShot(to path: String) {
        guard let image = capture(window),
              let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:])
        else { return NSLog("jobs-window: could not capture the window") }
        do {
            try png.write(to: URL(fileURLWithPath: path))
        } catch {
            NSLog("jobs-window: %@", error.localizedDescription)
        }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        guard let url = Bundle.module.url(forResource: "jobs", withExtension: "loom"),
              let source = try? String(contentsOf: url, encoding: .utf8)
        else { fail("jobs.loom is missing from the bundle") }
        let document: Document
        do {
            document = try LoomCompiler.compile(source, trust: trust, sourceID: "jobs.loom")
        } catch {
            fail("jobs.loom does not compile: \(error)")
        }

        let frame = NSRect(x: 0, y: 0, width: 420, height: 480)
        loomView = LoomView(document: document, context: context(dark: isDark(NSApp.effectiveAppearance)),
                            initialState: ["server": .string(socketURL.absoluteString)], frame: frame, trust: trust)
        window = NSWindow(contentRect: frame, styleMask: [.titled, .closable, .resizable, .miniaturizable], backing: .buffered, defer: false)
        window.title = "soma jobs"
        window.contentMinSize = NSSize(width: 320, height: 240)
        window.contentView = loomView
        window.center()
        window.makeKeyAndOrderFront(nil)
        appearanceObservation = NSApp.observe(\.effectiveAppearance) { [weak self] app, _ in
            self?.loomView.update(context: context(dark: isDark(app.effectiveAppearance)))
        }

        socket = JobsSocket(
            url: socketURL,
            login: login,
            onJobs: { [weak self] jobs in self?.loomView.publish("jobs", .list(jobs.map(record))) },
            onConnection: { [weak self] connection in self?.loomView.publish("connection", .string(connection.rawValue)) }
        )
        socket.start()

        if let shotPath {
            signal(SIGUSR1, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: SIGUSR1, queue: .main)
            source.setEventHandler { [weak self] in self?.writeShot(to: shotPath) }
            source.resume()
            shotSignal = source
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.activate(ignoringOtherApps: true)
app.run()
