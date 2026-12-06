// B-16 / RES-23 source contract: in the blind-meeting, event / team and
// friend-list widgets no `StreamBuilder` or `FutureBuilder` is handed a
// stream or future that is created in `build()`. The behaviour is tested in
// test/features/blind_meeting/blind_meeting_stream_lifecycle_test.dart and
// test/features/event/event_stream_lifecycle_test.dart.

import 'dart:io';

import 'package:flutter_test/flutter_test.dart';

void main() {
  final files = [
    ...Directory(
      'lib/features/blind_meeting/presentation/screens',
    ).listSync().whereType<File>(),
    ...Directory(
      'lib/features/event',
    ).listSync(recursive: true).whereType<File>(),
    File('lib/features/profile/widgets/friends_list_shared.dart'),
  ].where((file) => file.path.endsWith('.dart')).toList();

  test('no stream or future is created where it is handed to a builder', () {
    // `stream: _repository.watchX(...)`, `stream: EventTeamService().watchX(`,
    // `future: _loadX(...)`: a call directly in the argument. A kept field
    // (`stream: _stream`) or a keyed lookup (`stream: _x.of(...)`) is fine.
    final createdInPlace = RegExp(
      r'\b(?:stream|future):\s*(?!_\w+\.of\()[\w.!()]*?(?:\b|_)(?:watch|load|get|fetch)\w*\(',
    );
    expect(files, isNotEmpty);
    for (final file in files) {
      final source = file.readAsStringSync();
      final match = createdInPlace.firstMatch(source);
      expect(
        match,
        isNull,
        reason: '${file.path}: ${match == null ? '' : match.group(0)}',
      );
    }
  });

  test('every StreamBuilder in these files gets a kept stream', () {
    final streamArgument = RegExp(
      r'StreamBuilder<[^(]*\(\s*stream:\s*([^\n]+)',
    );
    var builders = 0;
    for (final file in files) {
      for (final match in streamArgument.allMatches(file.readAsStringSync())) {
        builders += 1;
        final argument = match.group(1)!.trim();
        expect(
          argument,
          anyOf(matches(RegExp(r'^_\w+\.of\(\(?$')), '_stream,', 'stream,'),
          reason: file.path,
        );
      }
    }
    // 4 blind-meeting screens (5 builders), 5 event screens (7), the friend
    // list (1).
    expect(builders, 13);
  });
}
