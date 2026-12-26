import Foundation

/// Whether to say that a newer version is ready to install.
///
/// It used to be a dialog, shown once per version. This app is rarely in
/// front, so the dialog could sit behind other windows, and it was opened from
/// a task on the main queue: until someone answered it nothing else queued
/// there ran, sending to the Hub included. A notification and a line across
/// the window hold nothing up.
public enum AgentUpdateNotice {
    /// The version to show across the window, or nil.
    ///
    /// Not one that is already running or older, and not one the notice was
    /// closed for, until a newer one comes.
    public static func versionToAnnounce(available: String?, running: String, dismissed: String?) -> String? {
        guard let available, available != dismissed,
              AgentStoredUpdate.isStillAnUpgrade(storedVersion: available, runningVersion: running) else { return nil }
        return available
    }

    /// The version to send a notification about, or nil: once per version, so
    /// a restart or the next daily check does not repeat it.
    public static func versionToNotify(
        available: String?, running: String, dismissed: String?, notified: String?
    ) -> String? {
        let version = versionToAnnounce(available: available, running: running, dismissed: dismissed)
        return version == notified ? nil : version
    }
}
