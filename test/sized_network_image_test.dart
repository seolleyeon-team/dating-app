// B-15: the remaining network image call sites decode at the size they are
// displayed at (through ImageDecodeSize), stay sharp where sharpness matters,
// and keep the image path memory-only.

import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:seolleyeon/features/onboarding/widgets/avatar_candidate_tile.dart';
import 'package:seolleyeon/features/onboarding/widgets/avatar_generation_models.dart';
import 'package:seolleyeon/features/profile/widgets/friend_invite_confirmation_sheet.dart';
import 'package:seolleyeon/shared/widgets/sized_network_image.dart';

const _url = 'https://example.invalid/photo.png';

Widget _fallback(BuildContext _, Object _, StackTrace? _) =>
    const SizedBox.shrink();

Future<void> _pump(
  WidgetTester tester,
  Widget child, {
  double devicePixelRatio = 3,
  Size logicalSize = const Size(400, 800),
}) async {
  tester.view.devicePixelRatio = devicePixelRatio;
  tester.view.physicalSize = logicalSize * devicePixelRatio;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(
    MaterialApp(
      home: Scaffold(body: Center(child: child)),
    ),
  );
}

ImageProvider _providerOf(WidgetTester tester) =>
    tester.widget<Image>(find.byType(Image)).image;

int? _decodeWidthOf(ImageProvider provider) =>
    provider is ResizeImage ? provider.width : null;

/// Decoded RGBA bytes of a [width] x [height] image.
int _bytes(int width, int height) => width * height * 4;

void main() {
  group('SizedNetworkImage', () {
    testWidgets('fills a 56 px avatar box: decoded at 384 px', (tester) async {
      await _pump(
        tester,
        const SizedBox(
          width: 56,
          height: 56,
          child: SizedNetworkImage(_url, errorBuilder: _fallback),
        ),
      );
      final provider = _providerOf(tester);
      expect(provider, isA<ResizeImage>());
      final resized = provider as ResizeImage;
      // 56 * 3 * 2 = 336 -> 384.
      expect(resized.width, 384);
      expect(resized.height, isNull, reason: 'the aspect ratio is kept');
      expect(resized.allowUpscaling, isFalse, reason: 'never upscaled');
      expect(resized.imageProvider, isA<NetworkImage>());
      expect((resized.imageProvider as NetworkImage).url, _url);
    });

    testWidgets('an explicit size needs no layout pass', (tester) async {
      await _pump(
        tester,
        const SizedNetworkImage(
          _url,
          width: 64,
          height: 64,
          errorBuilder: _fallback,
        ),
      );
      expect(find.byType(LayoutBuilder), findsNothing);
      final image = tester.widget<Image>(find.byType(Image));
      expect(image.width, 64);
      expect(image.height, 64);
      // 64 * 3 * 2 = 384.
      expect(_decodeWidthOf(image.image), 384);
    });

    testWidgets('follows the device pixel ratio', (tester) async {
      await _pump(
        tester,
        const SizedBox(
          width: 48,
          height: 48,
          child: SizedNetworkImage(_url, errorBuilder: _fallback),
        ),
        devicePixelRatio: 2,
      );
      // 48 * 2 * 2 = 192.
      expect(_decodeWidthOf(_providerOf(tester)), 192);
    });

    testWidgets('a large card is not shrunk below what it shows', (
      tester,
    ) async {
      await _pump(
        tester,
        const SizedBox(
          width: 320,
          height: 420,
          child: SizedNetworkImage(_url, errorBuilder: _fallback),
        ),
      );
      // 420 * 3 * 2 = 2520: above the largest bucket, so the source
      // resolution is kept.
      expect(_providerOf(tester), isA<NetworkImage>());
    });

    testWidgets('an unbounded box asks for no decode size', (tester) async {
      await _pump(
        tester,
        const SingleChildScrollView(
          child: SizedNetworkImage(_url, errorBuilder: _fallback),
        ),
      );
      expect(_providerOf(tester), isA<NetworkImage>());
    });

    testWidgets('a contained image needs no covering margin; an unscaled one '
        'is never resized', (tester) async {
      await _pump(
        tester,
        const SizedBox(
          width: 100,
          height: 100,
          child: SizedNetworkImage(
            _url,
            fit: BoxFit.contain,
            errorBuilder: _fallback,
          ),
        ),
      );
      // 100 * 3 = 300 -> 384.
      expect(_decodeWidthOf(_providerOf(tester)), 384);

      await _pump(
        tester,
        const SizedBox(
          width: 100,
          height: 100,
          child: SizedNetworkImage(
            _url,
            fit: BoxFit.fitHeight,
            errorBuilder: _fallback,
          ),
        ),
      );
      // May be wider than the box: 100 * 3 * 2 = 600 -> 768.
      expect(_decodeWidthOf(_providerOf(tester)), 768);

      await _pump(
        tester,
        const SizedBox(
          width: 100,
          height: 100,
          child: SizedNetworkImage(
            _url,
            fit: BoxFit.none,
            errorBuilder: _fallback,
          ),
        ),
      );
      expect(_providerOf(tester), isA<NetworkImage>());
    });

    testWidgets('a list of 50 avatars uses one bucketed decode size', (
      tester,
    ) async {
      await _pump(
        tester,
        ListView(
          children: [
            for (var i = 0; i < 50; i++)
              Align(
                alignment: Alignment.centerLeft,
                child: SizedBox(
                  // Rows are not all exactly the same size.
                  width: 48.0 + (i % 5),
                  height: 48.0 + (i % 5),
                  child: SizedNetworkImage(
                    'https://example.invalid/avatar-$i.png',
                    errorBuilder: _fallback,
                  ),
                ),
              ),
          ],
        ),
        logicalSize: const Size(400, 4000),
      );
      final images = tester.widgetList<Image>(find.byType(Image)).toList();
      expect(images, hasLength(50));
      expect(images.map((image) => _decodeWidthOf(image.image)).toSet(), {384});

      // Fifty 1024x1024 sources at the source resolution, against fifty
      // 384 px decodes.
      final before = 50 * _bytes(1024, 1024);
      final after = 50 * _bytes(384, 384);
      expect(before, 209715200); // 200 MB: twice the 100 MB image cache
      expect(after, 29491200); // 28 MB
    });
  });

  group('sizedNetworkImageProvider', () {
    testWidgets('sizes a provider for a decoration or a CircleAvatar', (
      tester,
    ) async {
      late ImageProvider avatar;
      late ImageProvider sheet;
      late ImageProvider unbounded;
      await _pump(
        tester,
        Builder(
          builder: (context) {
            avatar = sizedNetworkImageProvider(
              context,
              _url,
              box: const Size(56, 56),
            );
            sheet = sizedNetworkImageProvider(
              context,
              _url,
              box: const Size(84, 84),
            );
            unbounded = sizedNetworkImageProvider(
              context,
              _url,
              box: const Size(double.infinity, 120),
            );
            return const SizedBox.shrink();
          },
        ),
      );
      expect(_decodeWidthOf(avatar), 384);
      // 84 * 3 * 2 = 504 -> 512.
      expect(_decodeWidthOf(sheet), 512);
      final resized = avatar as ResizeImage;
      expect(resized.height, isNull);
      expect(resized.allowUpscaling, isFalse);
      expect(unbounded, isA<NetworkImage>());
    });
  });

  group('call sites', () {
    testWidgets('the friend-invite sheet avatar is decoded at its 84 px box', (
      tester,
    ) async {
      await _pump(
        tester,
        const FriendInviteConfirmationSheet(
          inviterName: '민지',
          inviterImageUrl: _url,
        ),
      );
      final decorated = tester
          .widgetList<Container>(find.byType(Container))
          .map((container) => container.decoration)
          .whereType<BoxDecoration>()
          .map((decoration) => decoration.image)
          .whereType<DecorationImage>()
          .single;
      expect(_decodeWidthOf(decorated.image), 512);
      // The test HTTP client answers 400: the decoration reports it.
      tester.takeException();
    });

    testWidgets('an avatar candidate stays sharp in the 2-column picker', (
      tester,
    ) async {
      Future<int?> decodeWidth(double tile, double devicePixelRatio) async {
        await _pump(
          tester,
          SizedBox(
            width: tile,
            child: AvatarCandidateTile(
              candidate: const AvatarCandidate(
                candidateId: 'c1',
                previewUrl: _url,
              ),
              isSelected: false,
              index: 0,
              onTap: () {},
            ),
          ),
          devicePixelRatio: devicePixelRatio,
        );
        return _decodeWidthOf(_providerOf(tester));
      }

      // A 360-430 px wide phone gives tiles of about 160-190 px.
      for (final (tile, ratio) in [
        (160.0, 2.0),
        (175.0, 2.625),
        (190.0, 3.0),
      ]) {
        final width = await decodeWidth(tile, ratio);
        expect(width, isNotNull);
        expect(
          width! >= 2 * tile * ratio,
          isTrue,
          reason: 'at least two decoded pixels per screen pixel ($width)',
        );
        expect(width, lessThanOrEqualTo(1536));
      }
      expect(await decodeWidth(160, 2), 768);
      expect(await decodeWidth(175, 2.625), 1024);
      expect(await decodeWidth(190, 3), 1536);
    });
  });

  group('source contract', () {
    final dartFiles = Directory('lib')
        .listSync(recursive: true)
        .whereType<File>()
        .where((file) => file.path.endsWith('.dart'))
        .toList();
    String rel(File file) => file.path.replaceAll('\\', '/');

    test('every network image is decoded at its display size or is on the '
        'reviewed full-resolution list', () {
      // path -> why it is not routed through SizedNetworkImage.
      const reviewed = {
        // The helper itself.
        'lib/shared/widgets/sized_network_image.dart',
        // Pass `cacheWidth: ImageDecodeSize.widthFor(...)` themselves.
        'lib/shared/widgets/capture_protected_image.dart',
        'lib/features/profile/widgets/friends_list_shared.dart',
        // Full-screen swipe card whose provider is also the precache key;
        // above the largest bucket on a phone.
        'lib/features/matching/screens/ai_preference_screen.dart',
        // Protected file: one const hosted illustration.
        'lib/features/event/screens/random_mathcing_screen.dart',
      };
      final unsized = RegExp(r'\bImage\.network\(|(?<!Sized)NetworkImage\(');
      final offenders = [
        for (final file in dartFiles)
          if (!reviewed.contains(rel(file)) &&
              unsized.hasMatch(file.readAsStringSync()))
            rel(file),
      ];
      expect(offenders, isEmpty);

      for (final path in [
        'lib/shared/widgets/capture_protected_image.dart',
        'lib/features/profile/widgets/friends_list_shared.dart',
      ]) {
        final source = File(path).readAsStringSync();
        expect(
          'Image.network('.allMatches(source).length,
          'cacheWidth: ImageDecodeSize.widthFor('.allMatches(source).length,
          reason: path,
        );
      }
    });

    test('images stay memory-only: no disk cache, no cache of our own', () {
      for (final file in dartFiles) {
        final source = file.readAsStringSync();
        for (final diskCache in [
          'cached_network_image',
          'CachedNetworkImage',
          'flutter_cache_manager',
          'CacheManager',
        ]) {
          expect(source, isNot(contains(diskCache)), reason: rel(file));
        }
        // The process-wide LRU keeps its default bounds: resized entries
        // must not be given more room than full-size ones had.
        expect(source, isNot(contains('maximumSizeBytes')), reason: rel(file));
        expect(
          source,
          isNot(contains('imageCache.maximumSize')),
          reason: rel(file),
        );
      }
      final pubspec = File('pubspec.yaml').readAsStringSync();
      expect(pubspec, isNot(contains('cached_network_image')));
      expect(pubspec, isNot(contains('flutter_cache_manager')));

      final helper = File(
        'lib/shared/widgets/sized_network_image.dart',
      ).readAsStringSync();
      expect(helper, contains('ResizeImage.resizeIfNeeded('));
      expect(helper, contains('NetworkImage(url)'));
      for (final forbidden in [
        'dart:io',
        'path_provider',
        'File(',
        'precacheImage',
        'static ',
        'Map<',
      ]) {
        expect(helper, isNot(contains(forbidden)), reason: forbidden);
      }
    });

    test('the session reset still empties the decoded-image cache and the '
        'avatar preview URL is still checked', () {
      expect(
        File('lib/providers/auth_provider.dart').readAsStringSync(),
        contains('clearSessionImageCache();'),
      );
      expect(
        File('lib/shared/utils/session_image_cache.dart').readAsStringSync(),
        allOf(contains('..clear()'), contains('..clearLiveImages()')),
      );
      expect(
        File(
          'lib/features/onboarding/widgets/avatar_generation_models.dart',
        ).readAsStringSync(),
        contains('_safePreviewUrl('),
      );
      expect(
        File(
          'lib/features/onboarding/widgets/avatar_candidate_tile.dart',
        ).readAsStringSync(),
        matches(RegExp(r'SizedNetworkImage\(\s*candidate\.previewUrl,')),
      );
    });
  });
}
