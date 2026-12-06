import 'package:flutter/widgets.dart';

import '../utils/image_decode_size.dart';

/// A `NetworkImage` for [url] that is decoded at the size of the [box] it is
/// displayed in (see [ImageDecodeSize]) instead of the source resolution.
///
/// For the places that need a provider rather than a widget: a
/// `DecorationImage` or a `CircleAvatar.backgroundImage`.
///
/// Like `Image.network(cacheWidth: ...)` this is a `ResizeImage` around a
/// plain `NetworkImage`: the bytes and the decoded image live in the
/// in-memory `ImageCache` only (nothing is written to disk), only the width
/// is constrained (the aspect ratio is kept) and a source smaller than the
/// target is never upscaled.
ImageProvider<Object> sizedNetworkImageProvider(
  BuildContext context,
  String url, {
  required Size box,
  BoxFit fit = BoxFit.cover,
}) {
  return ResizeImage.resizeIfNeeded(
    _decodeWidth(context, box, fit),
    null,
    NetworkImage(url),
  );
}

int? _decodeWidth(BuildContext context, Size box, BoxFit fit) {
  // `BoxFit.none` paints the decoded pixels unscaled: a smaller decode would
  // change what is shown, not only how sharp it is.
  if (fit == BoxFit.none) return null;
  return ImageDecodeSize.widthFor(
    box: box,
    devicePixelRatio: MediaQuery.devicePixelRatioOf(context),
    // Only `contain` and `scaleDown` keep the whole image inside the box.
    // Every other fit may show the image wider than the box, so it gets the
    // same margin as a covering fit.
    fit: fit == BoxFit.contain || fit == BoxFit.scaleDown
        ? BoxFit.contain
        : BoxFit.cover,
  );
}

/// `Image.network` that decodes at the size it is laid out at.
///
/// With both [width] and [height] the decode size comes from them; otherwise
/// the image fills what its parent gives it and the size is measured with a
/// `LayoutBuilder`. An unbounded box is decoded at the source resolution.
class SizedNetworkImage extends StatelessWidget {
  const SizedNetworkImage(
    this.url, {
    super.key,
    this.width,
    this.height,
    this.fit = BoxFit.cover,
    this.errorBuilder,
    this.loadingBuilder,
  });

  final String url;
  final double? width;
  final double? height;
  final BoxFit fit;
  final ImageErrorWidgetBuilder? errorBuilder;
  final ImageLoadingBuilder? loadingBuilder;

  @override
  Widget build(BuildContext context) {
    final width = this.width;
    final height = this.height;
    if (width != null && height != null) {
      return _image(context, Size(width, height));
    }
    return LayoutBuilder(
      builder: (context, constraints) => _image(
        context,
        Size(width ?? constraints.maxWidth, height ?? constraints.maxHeight),
      ),
    );
  }

  Widget _image(BuildContext context, Size box) {
    return Image.network(
      url,
      width: width,
      height: height,
      fit: fit,
      cacheWidth: _decodeWidth(context, box, fit),
      errorBuilder: errorBuilder,
      loadingBuilder: loadingBuilder,
    );
  }
}
