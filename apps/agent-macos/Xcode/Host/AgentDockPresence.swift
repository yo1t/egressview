import AppKit
import EgressViewAgentUI

/// Puts the app in the Dock and in Command-Tab while one of its windows is
/// open, and back to the menu bar alone after the last one closes (P3-220).
///
/// The app used to live in the menu bar only, so a window behind another
/// app's could not be reached from the keyboard, and the app's own menus never
/// showed. Monitoring does not depend on any of this: only the presence
/// changes.
///
/// A minimized window counts as open, because the Dock is where it went. The
/// About panel, save panels and alerts are not counted.
@MainActor
final class AgentDockPresence {
    private let notifications: NotificationCenter
    private let setPolicy: @MainActor (NSApplication.ActivationPolicy) -> Void
    /// The user closed the last window. Not called for a window that the app
    /// closed itself.
    var onLastWindowClosedByUser: () -> Void = {}
    private var open: [ObjectIdentifier: (window: NSWindow, observer: NSObjectProtocol)] = [:]

    init(
        notifications: NotificationCenter = .default,
        setPolicy: @escaping @MainActor (NSApplication.ActivationPolicy) -> Void = {
            NSApplication.shared.setActivationPolicy($0)
        }
    ) {
        self.notifications = notifications
        self.setPolicy = setPolicy
    }

    var hasOpenWindow: Bool { !open.isEmpty }

    /// Call before the window is ordered in: the app has to be a regular one
    /// by the time it is activated, or macOS leaves the previous app's menus
    /// in the menu bar.
    func windowWillOpen(_ window: NSWindow) {
        let id = ObjectIdentifier(window)
        guard open[id] == nil else { return }
        let observer = notifications.addObserver(
            forName: NSWindow.willCloseNotification, object: window, queue: nil
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.windowDidClose(id, byUser: true) }
        }
        open[id] = (window, observer)
        if open.count == 1 { setPolicy(.regular) }
    }

    /// For a window that the app takes away by ordering it out, which sends no
    /// close notification.
    func windowWasRemoved(_ window: NSWindow) {
        windowDidClose(ObjectIdentifier(window), byUser: false)
    }

    private func windowDidClose(_ id: ObjectIdentifier, byUser: Bool) {
        guard let entry = open.removeValue(forKey: id) else { return }
        notifications.removeObserver(entry.observer)
        guard open.isEmpty else { return }
        // A turn later: AppKit is still closing the window here, and another
        // one may open in the same turn.
        DispatchQueue.main.async { [weak self] in
            guard let self, self.open.isEmpty else { return }
            self.setPolicy(.accessory)
            if byUser { self.onLastWindowClosedByUser() }
        }
    }

    /// What Command-Q does. A window that is showing a sheet (a save panel, a
    /// question) stays, and comes to the front: closing it would throw away
    /// what the user was in the middle of answering.
    ///
    /// - Returns: false when nothing was closed because of a sheet.
    @discardableResult
    func closeAllWindows() -> Bool {
        let windows = open.values.map(\.window)
        if let waiting = windows.first(where: { $0.attachedSheet != nil }) {
            waiting.deminiaturize(nil)
            waiting.makeKeyAndOrderFront(nil)
            NSSound.beep()
            return false
        }
        windows.forEach { $0.close() }
        return true
    }
}

/// Says once, under the menu bar icon, that closing the windows did not stop
/// the app. Without it, someone who pressed Command-Q could take the empty
/// Dock for an app that had quit.
@MainActor
final class AgentStillRunningHint {
    private static let shownKey = "explainedWindowsClosed"
    private let defaults: UserDefaults
    private var popover: NSPopover?

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
    }

    func showOnce(from button: NSStatusBarButton?, isRecording: Bool) {
        guard !defaults.bool(forKey: Self.shownKey), let button, button.window != nil else { return }
        defaults.set(true, forKey: Self.shownKey)

        let title = NSTextField(labelWithString: L("The windows are closed"))
        title.font = .boldSystemFont(ofSize: NSFont.systemFontSize)
        let body = NSTextField(wrappingLabelWithString: isRecording
            ? L("Recording continues. To quit, choose Quit EgressView Agent from this icon's menu.")
            : L("EgressView Agent is still running. To quit, choose Quit EgressView Agent from this icon's menu."))
        body.preferredMaxLayoutWidth = 260
        body.widthAnchor.constraint(equalToConstant: 260).isActive = true
        let ok = NSButton(title: L("OK"), target: self, action: #selector(dismiss))
        let stack = NSStackView(views: [title, body, ok])
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 8
        stack.edgeInsets = NSEdgeInsets(top: 14, left: 14, bottom: 14, right: 14)

        let controller = NSViewController()
        controller.view = stack
        // Text, and the 14-point margin on both sides of it.
        stack.widthAnchor.constraint(equalToConstant: 288).isActive = true
        controller.preferredContentSize = stack.fittingSize
        let popover = NSPopover()
        popover.contentViewController = controller
        popover.behavior = .transient
        popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
        self.popover = popover
    }

    @objc private func dismiss() {
        popover?.close()
        popover = nil
    }
}
