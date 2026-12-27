import AppKit

/// What "About EgressView Agent" says under the version: what the app does,
/// where it comes from and how it is licensed. The copyright line is the
/// bundle's own, so Finder shows the same one.
@MainActor
public enum AgentAboutText {
    static let homepage = "https://www.egressview.com/"
    static let source = "https://github.com/yo1t/egressview"

    public static func credits(thirdPartyNotices: String?) -> NSAttributedString {
        let japanese = AgentStrings.isJapanese
        let text = NSMutableAttributedString()
        // The panel does not choose a colour for text that has none, and
        // black cannot be read on it in Dark Mode.
        func add(_ string: String, link: String? = nil, small: Bool = false) {
            let centred = NSMutableParagraphStyle()
            centred.alignment = small ? .natural : .center
            centred.paragraphSpacing = 3
            var attributes: [NSAttributedString.Key: Any] = [
                .font: NSFont.systemFont(ofSize: small ? NSFont.smallSystemFontSize - 1 : NSFont.smallSystemFontSize),
                .foregroundColor: small ? NSColor.secondaryLabelColor : NSColor.labelColor,
                .paragraphStyle: centred,
            ]
            if let link, let url = URL(string: link) { attributes[.link] = url }
            text.append(NSAttributedString(string: string, attributes: attributes))
        }
        add(L("Records and shows what this Mac sends out to the network") + "\n\n")
        add(L("Website") + "  ")
        add("www.egressview.com", link: homepage + (japanese ? "index.ja.html" : ""))
        add("\n" + L("Source code") + "  ")
        add("github.com/yo1t/egressview", link: source)
        add("\n" + L("License") + "  ")
        add("GNU AGPL v3.0", link: source + (japanese ? "/blob/main/README.ja.md#%E3%83%A9%E3%82%A4%E3%82%BB%E3%83%B3%E3%82%B9" : "#license"))
        add("\n" + L("A commercial license is available separately"))
        if let thirdPartyNotices {
            add("\n\n" + L("Licenses of the included components") + "\n")
            add(thirdPartyNotices, small: true)
        }
        return text
    }
}
