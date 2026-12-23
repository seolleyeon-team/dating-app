import 'dart:async';

/// A comparable summary of everything on the viewer's side that decides which
/// recommendation cards may be shown: the viewer-document fields the feed
/// reads, and the same-department exclusions of this viewer.
///
/// MATCH-C1: the Kakao-friend exclusion is NOT part of it. The server applies
/// that one to the feed documents before the client can read them, and the
/// client reads no friend exclusion at all.
///
/// The feed loader and the live watcher both produce it, from the same
/// inputs, so "did anything relevant change since this feed was built" is a
/// string comparison.
abstract final class RecommendationPrivacyFingerprint {
  static String combine(String viewerInputs, Iterable<String> excludedUids) {
    final sorted = excludedUids.toSet().toList()..sort();
    return '$viewerInputs#${sorted.join(',')}';
  }

  /// Order-independent text form of a Firestore value.
  static String canonical(Object? value) {
    if (value is Map) {
      final keys = value.keys.map((key) => key.toString()).toList()..sort();
      final entries = {
        for (final entry in value.entries) entry.key.toString(): entry.value,
      };
      return '{${keys.map((key) => '$key:${canonical(entries[key])}').join(',')}}';
    }
    if (value is Iterable) {
      return '[${value.map(canonical).join(',')}]';
    }
    return value.toString();
  }
}

/// Turns the two viewer-side sources into a stream of fingerprints.
///
/// Nothing is emitted until every source has delivered once, and a snapshot
/// that leaves the fingerprint unchanged is dropped. The viewer document is
/// rewritten constantly by fields the feed never reads (heart balance, last
/// active time, push token); each of those snapshots used to clear the cards
/// and reload the whole feed.
Stream<String> watchRecommendationPrivacyFingerprints({
  required Stream<String> viewerInputs,
  required Stream<Set<String>> departmentExclusions,
}) {
  late final StreamController<String> controller;
  final subscriptions = <StreamSubscription<Object?>>[];
  String? viewer;
  Set<String>? departments;
  String? lastEmitted;

  void publish() {
    final currentViewer = viewer;
    final currentDepartments = departments;
    if (currentViewer == null || currentDepartments == null) return;
    final fingerprint = RecommendationPrivacyFingerprint.combine(
      currentViewer,
      currentDepartments,
    );
    if (fingerprint == lastEmitted) return;
    lastEmitted = fingerprint;
    controller.add(fingerprint);
  }

  controller = StreamController<String>(
    onListen: () {
      subscriptions
        ..add(
          viewerInputs.listen((value) {
            viewer = value;
            publish();
          }, onError: controller.addError),
        )
        ..add(
          departmentExclusions.listen((value) {
            departments = value;
            publish();
          }, onError: controller.addError),
        );
    },
    onCancel: () async {
      for (final subscription in subscriptions) {
        await subscription.cancel();
      }
    },
  );
  return controller.stream;
}

/// Decides whether a fingerprint from the watcher makes the displayed feed
/// stale.
///
/// The feed loader reports the fingerprint it built the feed on. A watcher
/// value equal to it changes nothing. This also covers the watcher's first
/// value, which describes the state the feed was just loaded from and used to
/// trigger a second full load on every start.
class RecommendationReloadGate {
  String? _feedFingerprint;
  String? _latest;
  String? _latestAtLoadStart;
  bool _loading = false;

  void loadStarted() {
    _loading = true;
    _latestAtLoadStart = _latest;
  }

  /// Call when a load ends. [feedFingerprint] is null when the load failed or
  /// ended before it read the exclusions. Returns whether the watcher moved
  /// during the load to a state that load did not see, so it must run again.
  bool loadFinished(String? feedFingerprint) {
    _loading = false;
    final latest = _latest;
    final movedDuringLoad = latest != _latestAtLoadStart;
    if (feedFingerprint == null) {
      _feedFingerprint = latest;
      // The first watcher value arriving mid-load is not a change.
      return movedDuringLoad && _latestAtLoadStart != null;
    }
    _feedFingerprint = feedFingerprint;
    return movedDuringLoad && latest != null && latest != feedFingerprint;
  }

  /// Call for every watcher value. Returns whether the feed must be reloaded
  /// now. While a load is running the answer is deferred to [loadFinished].
  bool onFingerprint(String fingerprint) {
    _latest = fingerprint;
    if (_loading) return false;
    final feedFingerprint = _feedFingerprint;
    if (feedFingerprint == null) {
      _feedFingerprint = fingerprint;
      return false;
    }
    return fingerprint != feedFingerprint;
  }
}

/// The candidate uids of a served recommendation document, in order
/// (`items[].uid` of `modelRecs/{uid}/daily/{date}/sources/{algo}`).
///
/// MATCH-C1: the server removes a candidate from that document when the pair
/// becomes excluded. The screen compares the list it rendered from with the
/// list the document holds now and re-reads the feed from the server when
/// they differ; a removed uid is never kept or merged back.
List<String> servedCandidateUidsOf(Map<String, dynamic>? sourceDocument) {
  final items = sourceDocument?['items'];
  if (items is! List) return const <String>[];
  return [
    for (final item in items)
      if (item is Map && (item['uid']?.toString().trim() ?? '').isNotEmpty)
        item['uid'].toString().trim(),
  ];
}

/// Whether the served document no longer holds what the feed was built from.
bool servedCandidatesChanged(List<String> loaded, List<String> served) {
  if (loaded.length != served.length) return true;
  for (var i = 0; i < loaded.length; i++) {
    if (loaded[i] != served[i]) return true;
  }
  return false;
}

/// Opens the live view of one served source document: its candidate uids
/// on every server-confirmed snapshot
/// (`AiRecommendationService.watchServedCandidateUids`).
typedef ServedCandidateUidsWatcher =
    Stream<List<String>> Function({
      required String uid,
      required String dateKey,
      required String source,
    });

/// Follows the served document the displayed feed was built from (MATCH-C1).
///
/// One document at a time: [follow] ends the previous subscription. When
/// the document no longer holds the candidates the feed was loaded with —
/// the server removed one — [onCandidatesChanged] runs (the screen clears
/// its cards and reads the feed again from the server). Nothing of the
/// loaded list is kept here beyond the comparison. A listener error runs
/// [onError] (the screen empties the surface).
class ServedFeedFollower {
  ServedFeedFollower({
    required this.watch,
    required this.onCandidatesChanged,
    required this.onError,
  });

  final ServedCandidateUidsWatcher watch;
  final void Function() onCandidatesChanged;
  final void Function() onError;

  StreamSubscription<List<String>>? _subscription;

  bool get isFollowing => _subscription != null;

  /// [loaded] is null when the feed was not built from a served document
  /// (signed out, the review feed, nothing generated): nothing is followed.
  void follow({
    required String uid,
    required String? dateKey,
    required String? source,
    required List<String>? loaded,
  }) {
    _subscription?.cancel();
    _subscription = null;
    if (dateKey == null || source == null || loaded == null) return;
    _subscription = watch(uid: uid, dateKey: dateKey, source: source).listen((
      served,
    ) {
      if (!servedCandidatesChanged(loaded, served)) return;
      onCandidatesChanged();
    }, onError: (Object _) => onError());
  }

  void dispose() {
    _subscription?.cancel();
    _subscription = null;
  }
}
