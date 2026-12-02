import 'dart:async';

/// Stands in for a Firestore `snapshots()` source in widget tests and counts
/// what a screen costs: how often it asked for a stream ([created]), how many
/// listeners that opened ([listens]) and how many were closed ([cancels]).
///
/// Every stream handed out is single-subscription, like the `async*` and
/// `Stream.value` streams some repositories return: a screen that keeps a
/// stream instance and listens to it a second time fails the test with
/// "Stream has already been listened to".
class CountingStreamSource<T> {
  int created = 0;
  int listens = 0;
  int cancels = 0;

  final List<StreamController<T>> _live = [];

  /// Listeners that are open right now.
  int get active => _live.length;

  /// A new stream. With [emitFirst] it delivers [first] on listen, as a
  /// Firestore listener delivers the current document.
  Stream<T> open({T? first, bool emitFirst = false}) {
    created += 1;
    late final StreamController<T> controller;
    controller = StreamController<T>(
      onListen: () {
        listens += 1;
        _live.add(controller);
        if (emitFirst) controller.add(first as T);
      },
      onCancel: () {
        cancels += 1;
        _live.remove(controller);
      },
    );
    return controller.stream;
  }

  /// Delivers [value] to every open listener.
  void add(T value) {
    for (final controller in List.of(_live)) {
      controller.add(value);
    }
  }

  @override
  String toString() =>
      'created=$created listens=$listens cancels=$cancels active=$active';
}
