import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:irmia_gui/api.dart';
import 'package:irmia_gui/app.dart';
import 'package:irmia_gui/i18n/app_strings.dart';
import 'package:irmia_gui/pages/mood_page.dart';
import 'package:irmia_gui/theme.dart';
import 'package:irmia_gui/ui_kit.dart';

void main() {
  const s = ZhStrings();
  late HttpServer server;
  late AppState state;
  late Map<String, dynamic> view;
  Map<String, dynamic>? lastBody;
  String? lastConfirm;
  int affectStatus = 200;
  int stickersStatus = 200;
  bool exposeIntimacyRoute = false;
  int intimacyReads = 0;

  Map<String, dynamic> emptyView({bool enabled = true, bool? evaluatorEnabled}) =>
      <String, dynamic>{
        'enabled': enabled,
        'configured': enabled,
        'evaluatorEnabled': evaluatorEnabled ?? enabled,
        'atMs': null,
        'updatedAt': null,
        'emotions': <String, double>{
          for (final key in MoodPalette.linreEmotionOrder) key: 0,
        },
        'mood': <String, double>{'valence': 0.2, 'arousal': 0.35},
        'causes': <dynamic>[],
        'neutral': true,
        'renderLine': null,
        'history': <dynamic>[],
      };

  Map<String, dynamic> activeNineDimView() {
    final now = DateTime.now();
    final day = DateTime(now.year, now.month, now.day);
    return <String, dynamic>{
      'enabled': true,
      'configured': true,
      'evaluatorEnabled': true,
      'atMs': now.millisecondsSinceEpoch,
      'updatedAt': now.subtract(const Duration(minutes: 45)).toUtc().toIso8601String(),
      'emotions': <String, double>{
        'joy': 0.74,
        'sadness': 0.12,
        'anger': 0.05,
        'anxiety': 0.18,
        'longing': 0.42,
        'trust': 0.66,
        'pride': 0.31,
        'shame': 0.09,
        'curiosity': 0.53,
      },
      'mood': <String, double>{'valence': 0.42, 'arousal': 0.48},
      'causes': <dynamic>[
        {
          'reasonCode': 'owner_success',
          'dominantEmotion': 'joy',
          'strength': 0.28,
          'evaluatedAtMs': now.subtract(const Duration(minutes: 20)).millisecondsSinceEpoch,
        },
        {
          'reasonCode': 'task_success',
          'dominantEmotion': 'pride',
          'strength': 0.16,
          'evaluatedAtMs': now.subtract(const Duration(minutes: 90)).millisecondsSinceEpoch,
        },
      ],
      'neutral': false,
      'renderLine': 'mood: steady',
      'history': <dynamic>[
        for (var i = 0; i < 6; i += 1)
          {
            'atMs': day.add(Duration(hours: 8 + i)).millisecondsSinceEpoch,
            'valence': const [0.18, 0.24, 0.22, 0.31, 0.37, 0.42][i],
            'arousal': const [0.32, 0.38, 0.36, 0.42, 0.45, 0.48][i],
            'dominant': 'joy',
            'reasonCode': i.isEven ? 'owner_success' : 'task_success',
            'strength': 0.2,
          },
      ],
    };
  }

  setUp(() async {
    HttpOverrides.global = null;
    view = activeNineDimView();
    lastBody = null;
    lastConfirm = null;
    affectStatus = 200;
    stickersStatus = 200;
    exposeIntimacyRoute = false;
    intimacyReads = 0;
    server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    server.listen((request) async {
      final response = request.response..headers.contentType = ContentType.json;
      final path = request.uri.path;
      if (path == '/api/affect') {
        response.statusCode = affectStatus;
        if (affectStatus == 200) {
          response.write(jsonEncode(view));
        } else {
          response.write(jsonEncode({'error': {'code': 'not_found', 'message': 'affect unavailable'}}));
        }
      } else if (path == '/api/stickers') {
        response.statusCode = stickersStatus;
        if (stickersStatus == 200) {
          response.write(jsonEncode(<String, dynamic>{
            'items': <dynamic>[],
            'counts': <String, dynamic>{'approved': 0, 'pending': 0, 'rejected': 0, 'blocked': 0, 'sentToday': 0},
            'settings': <String, dynamic>{},
            'tags': <String, dynamic>{},
          }));
        } else {
          response.write(jsonEncode({'error': {'code': 'not_found', 'message': 'stickers unavailable'}}));
        }
      } else if (path == '/api/plugins/routes') {
        response.write(jsonEncode(<String, dynamic>{
          'routes': exposeIntimacyRoute
              ? <Map<String, dynamic>>[
                  {'pluginId': 'intimacy', 'method': 'GET', 'path': '/api/intimacy', 'match': 'exact'},
                ]
              : <Map<String, dynamic>>[],
          'commands': <dynamic>[],
          'warnings': <dynamic>[],
        }));
      } else if (path == '/api/intimacy') {
        intimacyReads += 1;
        response.write(jsonEncode(<String, dynamic>{
          'enabled': false,
          'configured': false,
          'privateOnly': true,
          'maxLevel': 'subtle',
          'atMs': DateTime.now().millisecondsSinceEpoch,
          'updatedAt': null,
          'intimacy': 0,
          'desire': 0,
          'satisfaction': 0,
          'restraint': 0,
          'level': 'subtle',
          'line': null,
          'renderLine': null,
          'phase': 'calm',
          'estrus': false,
          'afterglow': false,
          'labels': <String, String>{
            'intimacy': 'low',
            'desire': 'low',
            'satisfaction': 'low',
            'restraint': 'low',
          },
          'causes': <dynamic>[],
          'history': <dynamic>[],
        }));
      } else if (path == '/api/commands/config-update') {
        lastBody = jsonDecode(await utf8.decoder.bind(request).join()) as Map<String, dynamic>;
        lastConfirm = request.headers.value('x-confirm');
        final next = (lastBody!['fields'] as Map)['affect.enabled'] == true;
        view = emptyView(enabled: next);
        response.write(jsonEncode({'ok': true, 'requiresRestart': false}));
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

  Future<void> pumpUntil(WidgetTester tester, Finder target, {int rounds = 160}) async {
    for (var i = 0; i < rounds; i++) {
      await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 20)));
      await tester.pump();
      if (target.evaluate().isNotEmpty) {
        await tester.pump();
        return;
      }
    }
    fail('Target did not appear: $target');
  }

  Future<void> pumpPage(WidgetTester tester, Finder ready, {Size size = const Size(1280, 900)}) async {
    tester.view.physicalSize = size;
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(
      MaterialApp(
        theme: IrmiaTheme.light(),
        home: Scaffold(
          body: MediaQuery(
            data: MediaQueryData(size: size, disableAnimations: true),
            child: MoodPage(state: state),
          ),
        ),
      ),
    );
    await pumpUntil(tester, ready);
  }

  test('collapseNearbyHistory merges adjacent points within 120s and keeps the latest', () {
    final samples = <Map<String, int>>[
      {'atMs': 1000, 'v': 1},
      {'atMs': 53000, 'v': 2},
      {'atMs': 200000, 'v': 3},
    ];
    final collapsed = collapseNearbyHistory(samples, (item) => item['atMs']!);
    expect(collapsed.length, 2);
    expect(collapsed.first['v'], 2);
    expect(collapsed.last['v'], 3);
  });

  testWidgets('renders 9-dim emotions in backend key order and hides intimacy tab by default',
      (tester) async {
    await pumpPage(tester, find.text(s.moodValenceLabel));

    expect(find.byKey(const ValueKey('mood-tab-0')), findsOneWidget);
    expect(find.byKey(const ValueKey('mood-tab-1')), findsOneWidget);
    expect(find.byKey(const ValueKey('mood-tab-2')), findsNothing);

    final emotions = find.byKey(const ValueKey('mood-emotions'));
    final renderedTexts = tester
        .widgetList<Text>(find.descendant(of: emotions, matching: find.byType(Text)))
        .map((t) => t.data)
        .whereType<String>()
        .toList();
    final expectedLabels = [for (final key in MoodPalette.linreEmotionOrder) s.moodEmotion(key)];
    final indices = [for (final label in expectedLabels) renderedTexts.indexOf(label)];
    expect(indices, everyElement(greaterThanOrEqualTo(0)));
    for (var i = 0; i < indices.length - 1; i += 1) {
      expect(indices[i] < indices[i + 1], isTrue);
    }
    expect(find.byKey(const ValueKey('mood-chart')), findsOneWidget);
  });

  testWidgets('tapping a factor opens detail sheet and switch updates config', (tester) async {
    await pumpPage(tester, find.text(s.affectReason('owner_success')));

    await tester.tap(find.text(s.affectReason('owner_success')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));
    expect(find.text(s.moodSheetTitle), findsOneWidget);
    await tester.tap(find.byTooltip(s.moodSheetClose));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));

    final header = find.byKey(const ValueKey('mood-header'));
    await tester.tap(find.descendant(of: header, matching: find.byType(Switch)));
    await pumpUntil(tester, find.text(s.moodAffectOff));
    expect(lastConfirm, 'config-update');
    expect((lastBody?['fields'] as Map?)?['affect.enabled'], isFalse);

    await tester.pump(IrmiaToast.duration + const Duration(milliseconds: 500));
  });

  testWidgets('gracefully degrades when linre-affect or linre-stickers returns 404',
      (tester) async {
    affectStatus = 404;
    stickersStatus = 404;
    await pumpPage(tester, find.byKey(const ValueKey('mood-affect-unavailable')));

    expect(find.byKey(const ValueKey('mood-affect-unavailable')), findsOneWidget);
    expect(find.text(const ZhStrings().moodAffectPluginUnavailableBody), findsOneWidget);
    expect(find.text(const ZhStrings().extSectionPluginsBlurb), findsNothing);

    await tester.tap(find.byKey(const ValueKey('mood-tab-1')));
    await pumpUntil(tester, find.byKey(const ValueKey('mood-stickers-unavailable')));
    expect(find.byKey(const ValueKey('mood-stickers-unavailable')), findsOneWidget);
    expect(find.text(const ZhStrings().moodStickersPluginUnavailableBody), findsOneWidget);
    expect(find.text(const ZhStrings().extSectionPluginsBlurb), findsNothing);
  });

  testWidgets('dynamically reveals intimacy tab when /api/plugins/routes exposes /api/intimacy',
      (tester) async {
    exposeIntimacyRoute = true;
    await pumpPage(tester, find.byKey(const ValueKey('mood-tab-2')));

    expect(find.byKey(const ValueKey('mood-tab-2')), findsOneWidget);
    expect(intimacyReads, 0);

    await tester.tap(find.byKey(const ValueKey('mood-tab-2')));
    await pumpUntil(tester, find.byKey(const ValueKey('intimacy-closed-card')));
    expect(intimacyReads, greaterThanOrEqualTo(1));
  });
}
