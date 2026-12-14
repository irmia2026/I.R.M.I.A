import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:irmia_gui/api.dart';
import 'package:irmia_gui/app.dart';
import 'package:irmia_gui/i18n/app_strings.dart';
import 'package:irmia_gui/pages/stickers_panel.dart';
import 'package:irmia_gui/theme.dart';
import 'package:irmia_gui/ui_kit.dart';
import 'package:irmia_gui/widgets/smart_image.dart';

class _NoIdleHttpOverrides extends HttpOverrides {
  @override
  HttpClient createHttpClient(SecurityContext? context) {
    final client = super.createHttpClient(context);
    client.idleTimeout = Duration.zero;
    return client;
  }
}

void main() {
  const s = ZhStrings();
  late HttpServer server;
  late AppState state;
  late List<Map<String, dynamic>> items;
  late Map<String, dynamic> settings;
  late List<Map<String, dynamic>> patches;
  late List<Uri> queries;
  bool return404 = false;
  final png = base64Decode(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  );

  Map<String, dynamic> entry(
    String id,
    String status,
    List<String> tags, {
    String source = 'owner',
    String ext = 'png',
  }) =>
      <String, dynamic>{
        'id': id,
        'file': 'cache/$id.$ext',
        'tags': tags,
        'intensity': 'obvious',
        'status': status,
        'sha256': id.padRight(64, '0'),
        'addedAt': '2026-10-31T04:00:00.000Z',
        'tagSource': 'auto',
        'tagConfidence': 0.96,
        'note': 'sample',
        'stats': {'sent': 2, 'lastSentAt': null},
        'packId': 'owner-stickers',
        'packTitle': 'default',
        'source': source,
        'imageUrl': '/api/stickers/$id/image',
      };

  Map<String, dynamic> viewFor(Uri uri) {
    final status = uri.queryParameters['status'];
    final tag = uri.queryParameters['tag'];
    final page = int.tryParse(uri.queryParameters['page'] ?? '1') ?? 1;
    final pageSize = int.tryParse(uri.queryParameters['pageSize'] ?? '48') ?? 48;
    bool matches(Map<String, dynamic> item) {
      final itemTags = (item['tags'] as List).map((v) => '$v');
      return (status == null || status.isEmpty || item['status'] == status) &&
          (tag == null || tag.isEmpty || itemTags.contains(tag));
    }

    final tags = <String, int>{for (final t in kStickerTags) t: 0};
    for (final item in items.where((item) => item['status'] == 'approved')) {
      for (final t in item['tags'] as List) {
        tags['$t'] = (tags['$t'] ?? 0) + 1;
      }
    }
    final filtered = items.where(matches).toList();
    final start = (page - 1) * pageSize;
    return <String, dynamic>{
      'items': filtered.skip(start).take(pageSize).toList(),
      'counts': <String, dynamic>{
        'approved': items.where((item) => item['status'] == 'approved').length,
        'pending': items.where((item) => item['status'] == 'pending').length,
        'rejected': items.where((item) => item['status'] == 'rejected').length,
        'blocked': items.where((item) => item['status'] == 'blocked').length,
        'sentToday': 0,
      },
      'tags': tags,
      'page': page,
      'pageSize': pageSize,
      'total': filtered.length,
      'totalPages': (filtered.length / pageSize).ceil(),
      'settings': settings,
    };
  }

  setUp(() async {
    HttpOverrides.global = _NoIdleHttpOverrides();
    items = <Map<String, dynamic>>[];
    settings = <String, dynamic>{
      'enabled': true,
      'harvestEnabled': true,
      'harvestProbability': 0.15,
      'taggingEnabled': true,
      'activeProbability': 0.5,
      'cooldownSeconds': 30,
    };
    patches = <Map<String, dynamic>>[];
    queries = <Uri>[];
    return404 = false;
    server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    server.listen((req) async {
      final path = req.uri.path;
      final response = req.response..headers.set(HttpHeaders.connectionHeader, 'close');
      dynamic body;
      if (req.method != 'GET') {
        final text = await utf8.decoder.bind(req).join();
        if (text.trim().isNotEmpty) body = jsonDecode(text);
      }
      if (path == '/api/stickers' && req.method == 'GET') {
        queries.add(req.uri);
        if (return404) {
          response.statusCode = 404;
          response.write(jsonEncode({'error': {'message': 'not found'}}));
        } else {
          response.write(jsonEncode(viewFor(req.uri)));
        }
      } else if (path.startsWith('/api/stickers/') && path.endsWith('/image')) {
        response.headers.contentType = ContentType('image', 'png');
        response.add(png);
      } else if (path.startsWith('/api/stickers/') && req.method == 'PATCH') {
        final id = path.split('/')[3];
        final patch = Map<String, dynamic>.from(body as Map);
        patches.add({'id': id, ...patch});
        for (final item in items) {
          if (item['id'] == id) item.addAll(patch);
        }
        response.write(jsonEncode({'ok': true}));
      } else if (path.startsWith('/api/stickers/') && req.method == 'DELETE') {
        final id = path.split('/')[3];
        items.removeWhere((item) => item['id'] == id);
        response.write(jsonEncode({'ok': true}));
      } else {
        response.statusCode = 404;
        response.write(jsonEncode({'error': {'message': 'not found'}}));
      }
      unawaited(response.close());
    });
    state = AppState(api: IrmiaApi(baseUrl: 'http://127.0.0.1:${server.port}'));
  });

  tearDown(() async {
    state.dispose();
    await server.close(force: true);
  });

  Future<void> pumpPanel(
    WidgetTester tester, {
    required Map<String, dynamic> initialView,
    Size size = const Size(1280, 900),
  }) async {
    tester.view.physicalSize = size;
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(
      MaterialApp(
        theme: IrmiaTheme.light(),
        home: Scaffold(
          body: StickersPanel(state: state, view: initialView),
        ),
      ),
    );
    await tester.pump();
  }

  Future<void> waitUntil(WidgetTester tester, bool Function() check, {int rounds = 120}) async {
    for (var i = 0; i < rounds; i++) {
      await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 20)));
      await tester.pump();
      if (check()) return;
    }
    fail('Condition not met in time');
  }

  testWidgets('uses SmartMediaImage with GIF pause-on-idle and DPR cacheEdge', (tester) async {
    items.addAll([
      entry('s1', 'approved', [kStickerTags.first], ext: 'gif'),
      entry('s2', 'approved', [kStickerTags[1]], ext: 'png'),
    ]);
    await pumpPanel(tester, initialView: viewFor(Uri.parse('/api/stickers?status=approved')));

    final gifImage = tester.widget<SmartMediaImage>(find.byKey(const ValueKey('sticker-image-s1')));
    expect(gifImage.pauseGifUntilHover, isTrue);
    expect(gifImage.animatedHint, isTrue);
    expect(gifImage.cacheEdge, 168);

    final pngImage = tester.widget<SmartMediaImage>(find.byKey(const ValueKey('sticker-image-s2')));
    expect(pngImage.animatedHint, isFalse);
    expect(pngImage.cacheEdge, 168);
  });

  testWidgets('hides page size dropdown on narrow window and steps back on empty tail page',
      (tester) async {
    for (var i = 0; i < 49; i += 1) {
      items.add(entry('st-$i', 'approved', [kStickerTags.first]));
    }
    await pumpPanel(
      tester,
      initialView: viewFor(Uri.parse('/api/stickers?status=approved&page=2&pageSize=48')),
      size: const Size(740, 800),
    );

    final pager = tester.widget<PagerBar>(find.byKey(const ValueKey('sticker-pager')));
    expect(pager.showPageSize, isFalse);

    await tester.tap(find.byKey(const ValueKey('sticker-delete-st-48')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('sticker-delete-confirm')));

    await waitUntil(
      tester,
      () =>
          queries.any((uri) => uri.queryParameters['page'] == '1') &&
          find.byKey(const ValueKey('sticker-card-st-0')).evaluate().isNotEmpty,
    );
    expect(find.byKey(const ValueKey('sticker-card-st-0')), findsOneWidget);
  });

  testWidgets('review tab loads independent pending and rejected slots and patches status',
      (tester) async {
    items.addAll([
      entry('p1', 'pending', [kStickerTags.first]),
      entry('r1', 'rejected', [kStickerTags.first]),
    ]);
    await pumpPanel(tester, initialView: viewFor(Uri.parse('/api/stickers?status=approved')));

    await tester.tap(find.byKey(const ValueKey('sticker-tab-2')));
    await waitUntil(
      tester,
      () =>
          find.byKey(const ValueKey('sticker-card-p1')).evaluate().isNotEmpty &&
          find.byKey(const ValueKey('sticker-card-r1')).evaluate().isNotEmpty,
    );

    await tester.tap(find.byKey(const ValueKey('sticker-approve-p1')));
    await waitUntil(
      tester,
      () =>
          patches.any((p) => p['id'] == 'p1' && p['status'] == 'approved') &&
          find.byKey(const ValueKey('sticker-card-p1')).evaluate().isEmpty,
    );
    expect(patches.last['status'], 'approved');
  });

  testWidgets('shows graceful unavailable state when /api/stickers returns 404', (tester) async {
    items.add(entry('s1', 'approved', [kStickerTags.first]));
    await pumpPanel(tester, initialView: viewFor(Uri.parse('/api/stickers?status=approved')));

    return404 = true;
    await tester.tap(find.byKey(const ValueKey('sticker-refresh')));
    await waitUntil(
      tester,
      () => find.byKey(const ValueKey('stickers-unavailable')).evaluate().isNotEmpty,
    );
    expect(find.text(s.stickerTitle), findsOneWidget);
    expect(find.text(s.moodStickersPluginUnavailableBody), findsOneWidget);
    expect(find.text(s.extSectionPluginsBlurb), findsNothing);
  });
}
