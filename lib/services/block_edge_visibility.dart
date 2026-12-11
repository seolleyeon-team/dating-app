/// `source` values of the `blocks/{uid}/targets/*` edges a client may read.
///
/// AUD-05: an edge created from a device-contact match (`source: contacts`)
/// is server-only. Reading it would tell the owner which account a phone
/// number belongs to, and tell the other side who holds their number. The
/// server enforces those edges everywhere (matching, chat, invitations, the
/// daily recommendation batch) and removes the pair from the recommendation
/// documents that already exist, so the client never needs them.
///
/// Firestore Rules allow a list of block edges only for a query that carries
/// exactly this filter; keep the two in step.
const List<String> clientVisibleBlockSources = <String>[
  'report',
  'report_mutual',
  'block',
];
