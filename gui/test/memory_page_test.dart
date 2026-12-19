import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:irmia_gui/api.dart';
import 'package:irmia_gui/app.dart';
import 'package:irmia_gui/pages/memory_page.dart';

class _MemoryApi extends IrmiaApi {
  _MemoryApi() : super(baseUrl: 'http://127.0.0.1:1');
  final requests = <Uri>[];
  final outdated = Completer<Map<String, dynamic>>();

  @override
  Future<dynamic> get(String path, {Duration? timeout}) async {
    final url = Uri.parse(path);
    requests.add(url);
    if (url.path == '/api/memory/search') {
      if (url.queryParameters['q'] == 'older') return outdated.future;
      return {
        'results': [
          {
            'path': 'diary/2026-12-01.md',
            'line': 3,
            'lineHash': 'abc',
            'excerpt': 'The match',
            'archived': url.queryParameters['archived'] == 'true',
          },
        ],
      };
    }
    if (url.queryParameters.containsKey('line')) {
      return {
        'content': 'Context\nThe match',
        'focus': {
          'firstLine': 2,
          'line': 3,
          'lines': ['Context', 'The match'],
        },
      };
    }
    if (url.queryParameters.containsKey('file')) {
      return {'content': 'Whole diary'};
    }
    return {
      'facts': {'path': 'MEMORIES/facts.md', 'bytes': 30},
      'archive': [
        {'name': 'old.md', 'path': 'MEMORIES/episodes/archive/old.md'},
      ],
    };
  }
}

Future<void> _mount(
  WidgetTester tester,
  _MemoryApi api, {
  double width = 950,
}) async {
  await tester.binding.setSurfaceSize(Size(width, 650));
  addTearDown(() => tester.binding.setSurfaceSize(null));
  final state = AppState(api: api);
  addTearDown(state.dispose);
  await tester.pumpWidget(
    MaterialApp(
      home: Scaffold(body: MemoryPage(state: state)),
    ),
  );
  await tester.pumpAndSettle();
}

void main() {
  testWidgets(
    'search opens the verified passage, with an option to see the full file',
    (tester) async {
      final api = _MemoryApi();
      await _mount(tester, api, width: 590);
      expect(find.text('长期事实'), findsOneWidget);
      expect(find.text('old.md'), findsNothing);
      await tester.enterText(find.byType(TextField), 'lunar + harbor');
      await tester.pump(const Duration(milliseconds: 270));
      await tester.pumpAndSettle();
      expect(api.requests.last.queryParameters['q'], 'lunar + harbor');
      await tester.tap(find.text('包含归档'));
      await tester.pumpAndSettle();
      expect(api.requests.last.queryParameters['archived'], 'true');
      await tester.tap(find.text('The match'));
      await tester.pumpAndSettle();
      expect(api.requests.last.queryParameters, {
        'file': 'diary/2026-12-01.md',
        'line': '3',
        'lineHash': 'abc',
      });
      expect(find.byTooltip('返回列表'), findsOneWidget);
      expect(find.byTooltip('版本历史'), findsOneWidget);
      await tester.tap(find.byTooltip('查看全文'));
      await tester.pumpAndSettle();
      expect(find.text('Whole diary'), findsOneWidget);
      expect(api.requests.last.queryParameters, {
        'file': 'diary/2026-12-01.md',
      });
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets('a response for an outdated query leaves newer results intact', (
    tester,
  ) async {
    final api = _MemoryApi();
    await _mount(tester, api);
    await tester.enterText(find.byType(TextField), 'older');
    await tester.pump(const Duration(milliseconds: 270));
    await tester.enterText(find.byType(TextField), 'newer');
    await tester.pump(const Duration(milliseconds: 270));
    await tester.pumpAndSettle();
    api.outdated.complete({'results': []});
    await tester.pumpAndSettle();
    expect(find.text('The match'), findsOneWidget);
  });
}
