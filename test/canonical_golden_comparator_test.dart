import 'dart:convert';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/canonical_golden_comparator.dart';

// 2x2 white, 2x2 black and 1x1 white PNGs.
const _white2x2 =
    'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAE0lEQVR4nGP8//8/AwMDEwMYAAAkBgMBXaJOiAAAAABJRU5ErkJggg==';
const _black2x2 =
    'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAC0lEQVR4nGNgQAYAAA4AAamRc7EAAAAASUVORK5CYII=';
const _white1x1 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late Directory directory;
  final golden = Uri(path: 'goldens/sample.png');

  CanonicalGoldenComparator comparator({required bool canonical}) {
    return CanonicalGoldenComparator(
      Uri.file('${directory.path}${Platform.pathSeparator}case_test.dart'),
      isCanonicalRenderer: canonical,
    );
  }

  Future<void> writeGolden(String base64Png) async {
    final file = File(
      '${directory.path}${Platform.pathSeparator}goldens'
      '${Platform.pathSeparator}sample.png',
    );
    await file.parent.create(recursive: true);
    await file.writeAsBytes(base64Decode(base64Png));
  }

  setUp(() async {
    directory = await Directory.systemTemp.createTemp('canonical-golden-');
  });

  tearDown(() async {
    await directory.delete(recursive: true);
  });

  test('canonical renderer: identical bytes pass', () async {
    await writeGolden(_white2x2);
    expect(
      await comparator(
        canonical: true,
      ).compare(base64Decode(_white2x2), golden),
      isTrue,
    );
  });

  test(
    'canonical renderer: any pixel difference fails, no tolerance',
    () async {
      await writeGolden(_white2x2);
      await expectLater(
        comparator(canonical: true).compare(base64Decode(_black2x2), golden),
        throwsA(isA<FlutterError>()),
      );
    },
  );

  test('other renderer: pixels are not compared', () async {
    await writeGolden(_white2x2);
    expect(
      await comparator(
        canonical: false,
      ).compare(base64Decode(_black2x2), golden),
      isTrue,
    );
  });

  test('other renderer: a different size still fails', () async {
    await writeGolden(_white2x2);
    await expectLater(
      comparator(canonical: false).compare(base64Decode(_white1x1), golden),
      throwsA(isA<FlutterError>()),
    );
  });

  test('other renderer: a missing golden still fails', () async {
    await expectLater(
      comparator(canonical: false).compare(base64Decode(_white2x2), golden),
      throwsA(anything),
    );
  });

  test('the default canonical renderer is Linux', () {
    final comparator = CanonicalGoldenComparator(
      Uri.file('${directory.path}${Platform.pathSeparator}case_test.dart'),
    );
    expect(comparator.isCanonicalRenderer, Platform.isLinux);
  });
}
