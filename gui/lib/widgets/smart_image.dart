// 公共媒体降载组件：从 plugin_view.dart 抽离并升级为全壳复用件（表情包 Tab 与插件页共用）。
//
// 核心能力：
//   1. GIF 首帧冻结（RawImage）+ Hover 播放，大幅降低动图网格 GPU/CPU 重绘开销；
//   2. RepaintBoundary 隔离，防止单张动图重绘波及整页滚动容器；
//   3. 按 `cacheEdge * MediaQuery.devicePixelRatioOf(context)` 计算缩略图解码尺寸
//      （`ResizeImage(policy: ResizeImagePolicy.fit)`），压缩大图内存占用；
//   4. 兼容相对路径（自动拼 apiBaseUrl + Bearer 头）、同源鉴权头与 `data:image/` Base64；
//   5. 点击支持打开原图预览弹窗。
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/material.dart';

import '../theme.dart';

class SmartMediaImage extends StatefulWidget {
  const SmartMediaImage({
    super.key,
    required this.src,
    this.fit = BoxFit.cover,
    this.apiBaseUrl,
    this.apiToken,
    this.cacheEdge,
    this.cacheWidth,
    this.pauseGifUntilHover = false,
    this.animatedHint = false,
    this.enablePreview = true,
    this.previewTitle = '',
    this.gifBadgeLabel = 'GIF',
    this.gifPlayingBadgeLabel = 'GIF',
    this.emptyPlaceholder,
    this.errorPlaceholder,
  });

  final String src;
  final BoxFit fit;
  final String? apiBaseUrl;
  final String? apiToken;

  /// 缩略图逻辑像素边长（非空时按 `cacheEdge * devicePixelRatio` 走 `ResizeImage(policy: ResizeImagePolicy.fit)`）。
  final double? cacheEdge;

  /// 兼容旧调用方的物理像素缓存宽（仅在 [cacheEdge] 为空时生效）。
  final int? cacheWidth;

  /// GIF 是否默认冻结首帧，悬停时再播放。
  final bool pauseGifUntilHover;

  /// 调用方显式提示该资源为动图（例如无 `.gif` 后缀的接口路径）。
  final bool animatedHint;

  /// 点击是否打开原图预览弹窗。
  final bool enablePreview;

  /// 原图预览弹窗标题（空串时不显示文字标题，仅保留关闭键）。
  final String previewTitle;

  /// GIF 静止态角标文案。
  final String gifBadgeLabel;

  /// GIF 悬停播放态角标文案。
  final String gifPlayingBadgeLabel;

  /// 空地址占位（缺省为图标，不含硬编码中文）。
  final Widget? emptyPlaceholder;

  /// 加载失败占位（缺省为图标，不含硬编码中文）。
  final Widget? errorPlaceholder;

  @override
  State<SmartMediaImage> createState() => _SmartMediaImageState();
}

class _SmartMediaImageState extends State<SmartMediaImage> {
  ImageProvider<Object>? _provider;
  ImageStream? _stream;
  ImageStreamListener? _listener;
  ImageInfo? _firstFrame;
  double? _lastDpr;
  bool _failed = false;
  bool _hovered = false;

  bool get _isGif {
    if (widget.animatedHint) return true;
    final lower = widget.src.toLowerCase();
    if (lower.startsWith('data:image/gif')) return true;
    final qIdx = lower.indexOf('?');
    final clean = qIdx >= 0 ? lower.substring(0, qIdx) : lower;
    return clean.endsWith('.gif');
  }

  bool get _useStaticFirstFrame => widget.pauseGifUntilHover && _isGif;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final dpr = MediaQuery.devicePixelRatioOf(context);
    final dprChanged = _lastDpr == null || (dpr - _lastDpr!).abs() > 0.01;
    if (dprChanged) {
      _lastDpr = dpr;
      _stopStream();
      _disposeFirstFrame();
      _failed = false;
      _rebuildProvider(dpr);
    }
    if (_useStaticFirstFrame && _firstFrame == null && !_failed && _listener == null) {
      _resolveFirstFrame();
    }
  }

  @override
  void didUpdateWidget(covariant SmartMediaImage oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.src != widget.src ||
        oldWidget.apiBaseUrl != widget.apiBaseUrl ||
        oldWidget.apiToken != widget.apiToken ||
        oldWidget.cacheEdge != widget.cacheEdge ||
        oldWidget.cacheWidth != widget.cacheWidth ||
        oldWidget.animatedHint != widget.animatedHint ||
        oldWidget.pauseGifUntilHover != widget.pauseGifUntilHover) {
      _stopStream();
      _disposeFirstFrame();
      _failed = false;
      _hovered = false;
      final dpr = _lastDpr ?? MediaQuery.devicePixelRatioOf(context);
      _lastDpr = dpr;
      _rebuildProvider(dpr);
      if (_useStaticFirstFrame) {
        _resolveFirstFrame();
      }
    }
  }

  void _rebuildProvider(double dpr) {
    final src = widget.src.trim();
    if (src.isEmpty) {
      _provider = null;
      return;
    }
    ImageProvider<Object>? base;
    if (src.startsWith('data:image/')) {
      final comma = src.indexOf(',');
      if (comma > 0) {
        try {
          final Uint8List bytes = base64Decode(src.substring(comma + 1));
          base = MemoryImage(bytes);
        } catch (_) {
          _failed = true;
          _provider = null;
          return;
        }
      } else {
        _failed = true;
        _provider = null;
        return;
      }
    } else {
      final hasToken = widget.apiToken != null && widget.apiToken!.isNotEmpty;
      if (src.startsWith('/')) {
        final fullUrl = '${widget.apiBaseUrl ?? ''}$src';
        final headers = hasToken
            ? <String, String>{'Authorization': 'Bearer ${widget.apiToken}'}
            : null;
        base = NetworkImage(fullUrl, headers: headers);
      } else {
        final isSameOrigin = widget.apiBaseUrl != null &&
            widget.apiBaseUrl!.isNotEmpty &&
            src.startsWith(widget.apiBaseUrl!);
        final headers = (isSameOrigin && hasToken)
            ? <String, String>{'Authorization': 'Bearer ${widget.apiToken}'}
            : null;
        base = NetworkImage(src, headers: headers);
      }
    }

    final edge = widget.cacheEdge;
    if (edge != null && edge > 0) {
      final px = (edge * dpr).round().clamp(1, 4096);
      _provider = ResizeImage(
        base,
        width: px,
        height: px,
        policy: ResizeImagePolicy.fit,
      );
      return;
    }
    _provider = widget.cacheWidth != null
        ? ResizeImage.resizeIfNeeded(widget.cacheWidth, null, base)
        : base;
  }

  void _resolveFirstFrame() {
    _stopStream();
    final provider = _provider;
    if (provider == null) return;
    final stream = provider.resolve(createLocalImageConfiguration(context));
    _stream = stream;
    late final ImageStreamListener listener;
    listener = ImageStreamListener(
      (ImageInfo info, bool syncCall) {
        final cloned = info.clone();
        if (!mounted) {
          cloned.dispose();
          return;
        }
        final prev = _firstFrame;
        _firstFrame = cloned;
        prev?.dispose();
        _failed = false;
        if (syncCall) {
          WidgetsBinding.instance.addPostFrameCallback((_) {
            if (_stream == stream && _listener == listener) {
              stream.removeListener(listener);
              _listener = null;
            }
          });
        } else {
          stream.removeListener(listener);
          if (_listener == listener) _listener = null;
          setState(() {});
        }
      },
      onError: (Object error, StackTrace? stackTrace) {
        if (!mounted) return;
        if (_listener == listener) {
          stream.removeListener(listener);
          _listener = null;
        }
        if (!_failed) {
          WidgetsBinding.instance.addPostFrameCallback((_) {
            if (mounted) setState(() => _failed = true);
          });
        }
      },
    );
    _listener = listener;
    stream.addListener(listener);
  }

  void _stopStream() {
    if (_stream != null && _listener != null) {
      _stream!.removeListener(_listener!);
    }
    _listener = null;
    _stream = null;
  }

  void _disposeFirstFrame() {
    _firstFrame?.dispose();
    _firstFrame = null;
  }

  @override
  void dispose() {
    _stopStream();
    _disposeFirstFrame();
    super.dispose();
  }

  void _openPreview(BuildContext context) {
    if (!widget.enablePreview || widget.src.trim().isEmpty) return;
    final m = MoodPalette.of(context);
    final title = widget.previewTitle.trim();
    showDialog<void>(
      context: context,
      builder: (ctx) => Dialog(
        backgroundColor: m.card,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(MoodPalette.radius),
          side: BorderSide(color: m.edge),
        ),
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 520, maxHeight: 560),
          child: Padding(
            padding: const EdgeInsets.all(16),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Row(
                  children: [
                    Expanded(
                      child: title.isEmpty
                          ? const SizedBox.shrink()
                          : Text(
                              title,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(
                                fontSize: 14,
                                fontWeight: FontWeight.w600,
                                color: m.title,
                              ),
                            ),
                    ),
                    IconButton(
                      onPressed: () => Navigator.of(ctx).pop(),
                      icon: const Icon(Icons.close_rounded, size: 18),
                      visualDensity: VisualDensity.compact,
                    ),
                  ],
                ),
                const SizedBox(height: 8),
                Flexible(
                  child: Container(
                    constraints: const BoxConstraints(minHeight: 200, maxHeight: 440),
                    width: double.infinity,
                    decoration: BoxDecoration(
                      color: m.track,
                      borderRadius: BorderRadius.circular(10),
                    ),
                    child: ClipRRect(
                      borderRadius: BorderRadius.circular(10),
                      child: SmartMediaImage(
                        src: widget.src,
                        fit: BoxFit.contain,
                        apiBaseUrl: widget.apiBaseUrl,
                        apiToken: widget.apiToken,
                        enablePreview: false,
                        emptyPlaceholder: widget.emptyPlaceholder,
                        errorPlaceholder: widget.errorPlaceholder,
                      ),
                    ),
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }

  Widget _emptyBox(MoodPalette m) =>
      widget.emptyPlaceholder ??
      ColoredBox(
        color: m.track,
        child: Center(
          child: Icon(Icons.image_not_supported_outlined, size: 22, color: m.mutedSoft),
        ),
      );

  Widget _errorBox(MoodPalette m) =>
      widget.errorPlaceholder ??
      ColoredBox(
        color: m.track,
        child: Center(
          child: Icon(Icons.broken_image_outlined, size: 22, color: m.mutedSoft),
        ),
      );

  @override
  Widget build(BuildContext context) {
    final m = MoodPalette.of(context);
    if (widget.src.trim().isEmpty) return _emptyBox(m);
    final provider = _provider;
    if (_failed || provider == null) return _errorBox(m);

    if (!_useStaticFirstFrame) {
      final img = RepaintBoundary(
        child: Image(
          image: provider,
          fit: widget.fit,
          gaplessPlayback: true,
          filterQuality: FilterQuality.low,
          errorBuilder: (c, e, s) => _errorBox(m),
        ),
      );
      if (!widget.enablePreview) return img;
      return MouseRegion(
        cursor: SystemMouseCursors.click,
        child: GestureDetector(
          onTap: () => _openPreview(context),
          child: img,
        ),
      );
    }

    Widget content;
    if (_hovered) {
      content = Image(
        image: provider,
        fit: widget.fit,
        gaplessPlayback: true,
        filterQuality: FilterQuality.low,
        frameBuilder: (ctx, child, frame, syncLoaded) {
          if (frame == null && _firstFrame != null) {
            return SizedBox.expand(
              child: RawImage(
                image: _firstFrame!.image,
                scale: _firstFrame!.scale,
                fit: widget.fit,
                filterQuality: FilterQuality.low,
              ),
            );
          }
          return SizedBox.expand(child: child);
        },
        errorBuilder: (c, e, s) => _errorBox(m),
      );
    } else if (_firstFrame != null) {
      content = SizedBox.expand(
        child: RawImage(
          image: _firstFrame!.image,
          scale: _firstFrame!.scale,
          fit: widget.fit,
          filterQuality: FilterQuality.low,
        ),
      );
    } else {
      content = ColoredBox(
        color: m.track,
        child: Center(
          child: SizedBox(
            width: 18,
            height: 18,
            child: CircularProgressIndicator(strokeWidth: 2, color: m.mutedSoft),
          ),
        ),
      );
    }

    Widget body = RepaintBoundary(
      child: Stack(
        fit: StackFit.expand,
        children: [
          content,
          Positioned(
            top: 6,
            right: 6,
            child: Container(
              padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
              decoration: BoxDecoration(
                color: (_hovered ? m.primary : Colors.black)
                    .withValues(alpha: _hovered ? 0.85 : 0.58),
                borderRadius: BorderRadius.circular(6),
              ),
              child: Text(
                _hovered ? widget.gifPlayingBadgeLabel : widget.gifBadgeLabel,
                style: const TextStyle(
                  fontSize: 10,
                  fontWeight: FontWeight.w700,
                  color: Colors.white,
                  height: 1.2,
                ),
              ),
            ),
          ),
        ],
      ),
    );

    if (widget.enablePreview) {
      body = GestureDetector(
        onTap: () => _openPreview(context),
        child: body,
      );
    }

    return MouseRegion(
      cursor: widget.enablePreview ? SystemMouseCursors.click : MouseCursor.defer,
      onEnter: (_) => setState(() => _hovered = true),
      onExit: (_) => setState(() => _hovered = false),
      child: body,
    );
  }
}
