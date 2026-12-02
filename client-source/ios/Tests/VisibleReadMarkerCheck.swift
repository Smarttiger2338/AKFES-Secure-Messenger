import Foundation

private extension MessageViewport {
    mutating func observe(_ message: DecryptedMessage, bounds: CGRect, viewport: CGRect, newestID: String?) {
        if Self.isVisible(bounds: bounds, viewport: viewport) { observeVisible(message, newestID: newestID) }
    }
}

@main
enum VisibleReadMarkerCheck {
    static func main() {
        let viewport = CGRect(x: 0, y: 0, width: 300, height: 300)
        func row(_ id: String, incoming: Bool = true, error: String? = nil) -> DecryptedMessage {
            DecryptedMessage(id: "envelope-\(id)", logicalMessageID: id, text: "",
                outgoing: !incoming, createdAt: "2026-11-24T18:00:00.000123+00:00", securityError: error)
        }
        let first = row("a"), second = row("b"), protected = row("c", error: "unverified")
        let outgoing = row("d", incoming: false)
        func bounds(_ top: Int, _ height: Int = 60) -> CGRect {
            CGRect(x: 0, y: top, width: 300, height: height)
        }
        var view = MessageViewport()
        view.observe(second, bounds: bounds(290), viewport: viewport, newestID: second.id)
        view.observe(second, bounds: bounds(-55), viewport: viewport, newestID: second.id)
        view.observe(second, bounds: bounds(0, 500), viewport: viewport, newestID: second.id)
        precondition(view.latestVisibleIncoming == nil && !view.atLatest)
        view.observe(outgoing, bounds: bounds(200), viewport: viewport, newestID: second.id)
        view.observe(protected, bounds: bounds(120), viewport: viewport, newestID: second.id)
        precondition(view.latestVisibleIncoming == nil)
        view.observe(first, bounds: bounds(50), viewport: viewport, newestID: second.id)
        precondition(view.readMarker(timelineVisible: false, supportsReadMarker: true, newestIncomingID: second.id) == nil)
        precondition(view.readMarker(timelineVisible: true, supportsReadMarker: false, newestIncomingID: second.id) == nil)
        precondition(view.readMarker(timelineVisible: true, supportsReadMarker: true, newestIncomingID: second.id)?.messageID == first.id)
        view.observe(second, bounds: bounds(-300, 430), viewport: viewport, newestID: second.id)
        view.observe(first, bounds: bounds(10), viewport: viewport, newestID: second.id)
        precondition(view.atLatest && view.latestVisibleIncoming?.messageID == second.id)
        precondition(view.readMarker(timelineVisible: true, supportsReadMarker: false, newestIncomingID: second.id)?.messageID == second.id)
        precondition(view.readMarker(timelineVisible: true, supportsReadMarker: false, newestIncomingID: protected.id) == nil)

        let read = PeerReadReceipt("2026-11-24T18:00:00.000123Z", logicalID: "c")!
        precondition(!read.includes(outgoing))
        precondition(!read.includes(first))
        precondition(PeerReadReceipt("2026-11-24T18:00:00.000123", logicalID: nil)!.includes(outgoing))
        precondition(PeerReadReceipt("2026-11-24T18:00:00.000124Z", logicalID: "a")!.includes(outgoing))
        precondition(!PeerReadReceipt("2026-11-24T18:00:00.000122Z", logicalID: nil)!.includes(outgoing))
        print("iOS read markers: viewport, long rows, hidden timeline, legacy fallback and microsecond ties passed")
    }
}
