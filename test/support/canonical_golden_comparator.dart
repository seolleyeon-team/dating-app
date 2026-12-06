import 'dart:io';
import 'dart:ui' as ui;

import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';

/// Golden comparison with ONE canonical renderer.
///
/// The baselines under `test/goldens/` that use this comparator are the
/// images the CI runner draws (Linux, the Flutter version pinned in
/// `.github/workflows/ci.yml`). Text and shadow rasterisation differs between
/// operating systems by 1 – 4 % of the pixels of these screens, so an exact
/// baseline can pass on one renderer only (see `test/goldens/README.md`).
///
/// * On the canonical renderer the comparison is exact: no tolerance.
/// * On any other operating system the pixel comparison is not performed.
///   The golden must still exist and the rendered image must still have the
///   baseline's dimensions; everything else the test asserts runs as usual.
class CanonicalGoldenComparator extends LocalFileComparator {
  CanonicalGoldenComparator(super.testFile, {bool? isCanonicalRenderer})
    : isCanonicalRenderer = isCanonicalRenderer ?? Platform.isLinux;

  final bool isCanonicalRenderer;

  static final Set<String> _announced = <String>{};

  @override
  Future<bool> compare(Uint8List imageBytes, Uri golden) async {
    if (isCanonicalRenderer) {
      return super.compare(imageBytes, golden);
    }

    final goldenBytes = Uint8List.fromList(await getGoldenBytes(golden));
    final actual = await _decode(imageBytes);
    final expected = await _decode(goldenBytes);
    final actualDimensions = '${actual.width}x${actual.height}';
    final expectedDimensions = '${expected.width}x${expected.height}';
    actual.dispose();
    expected.dispose();
    final filename = golden.pathSegments.last;
    if (actualDimensions != expectedDimensions) {
      throw FlutterError(
        'Golden "$filename" dimension mismatch. '
        'Expected $expectedDimensions; actual $actualDimensions.',
      );
    }
    if (_announced.add(filename)) {
      debugPrint(
        'Golden "$filename": pixel comparison runs on the canonical renderer '
        '(Linux CI) only; dimensions checked on ${Platform.operatingSystem}.',
      );
    }
    return true;
  }

  static Future<ui.Image> _decode(Uint8List bytes) async {
    final codec = await ui.instantiateImageCodec(bytes);
    final frame = await codec.getNextFrame();
    codec.dispose();
    return frame.image;
  }
}
