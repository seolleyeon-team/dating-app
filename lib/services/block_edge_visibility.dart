/// The one field a client may filter `blocks/{uid}/targets/*` on.
///
/// G11 / AUD-05: a block edge is a server-internal fact. The owner can read
/// only the edges the owner chose: `ownerVisible: true`, written by the
/// `reportAndBlockUser` callable on the reporter's side and by nothing else.
/// Every other edge is unreadable, whatever its `source`:
///
///  * a device-contact match would say that a phone number is registered and
///    which account it belongs to;
///  * the reverse edge of a report would name the reporter;
///  * an edge carried over to a re-registered account would say that the
///    blocked person came back, and name the new account.
///
/// The server applies every edge itself (matching, chat, invitations, the
/// daily recommendation batch) and removes the pair from the recommendation
/// documents that already exist, so the client never needs the hidden ones.
///
/// Firestore Rules allow a list of block edges only for a query that carries
/// exactly `where(ownerVisibleBlockField, isEqualTo: true)`; keep the two in
/// step.
const String ownerVisibleBlockField = 'ownerVisible';
