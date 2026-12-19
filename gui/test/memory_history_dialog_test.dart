import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:irmia_gui/pages/memory_history_dialog.dart';

void main() {
  testWidgets('history shows saved versions without a write action', (
    tester,
  ) async {
    final calls = <String>[];
    await tester.pumpWidget(
      MaterialApp(
        home: MemoryHistoryDialog(
          path: 'MEMORIES/atlas.md',
          fetch: (path) async {
            calls.add(path);
            return path.startsWith('/api/memory/history')
                ? {
                    'versions': [
                      {'hash': 'new', 'at': '2026-11-19T12:00:00Z', 'bytes': 8},
                      {'hash': 'old', 'at': '2026-11-18T12:00:00Z', 'bytes': 6},
                    ],
                  }
                : {
                    'content': path.endsWith('old')
                        ? 'old snapshot'
                        : 'current snapshot',
                  };
          },
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('版本历史'), findsOneWidget);
    expect(find.text('current snapshot'), findsOneWidget);
    await tester.tap(find.text('6 B'));
    await tester.pumpAndSettle();
    expect(find.text('old snapshot'), findsOneWidget);
    expect(calls.length, 3);
    expect(calls.every((call) => call.startsWith('/api/memory/')), isTrue);
  });

  testWidgets('late preview response cannot replace the selected version', (
    tester,
  ) async {
    final first = Completer<dynamic>();
    await tester.pumpWidget(
      MaterialApp(
        home: MemoryHistoryDialog(
          path: 'MEMORIES/atlas.md',
          fetch: (path) async {
            if (path.startsWith('/api/memory/history')) {
              return {
                'versions': [
                  {'hash': 'slow', 'at': '2026-11-19T12:00:00Z', 'bytes': 100},
                  {'hash': 'fast', 'at': '2026-11-18T12:00:00Z', 'bytes': 200},
                ],
              };
            }
            if (path.endsWith('slow')) return first.future;
            return {'content': 'selected snapshot'};
          },
        ),
      ),
    );
    await tester.pump();
    await tester.pump();
    await tester.tap(find.text('200 B'));
    await tester.pumpAndSettle();
    first.complete({'content': 'stale snapshot'});
    await tester.pumpAndSettle();
    expect(find.text('selected snapshot'), findsOneWidget);
    expect(find.text('stale snapshot'), findsNothing);
  });

  testWidgets('files predating version tracking have a clear empty state', (
    tester,
  ) async {
    await tester.pumpWidget(
      MaterialApp(
        home: MemoryHistoryDialog(
          path: 'MEMORIES/atlas.md',
          fetch: (_) async => {'versions': []},
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.textContaining('还没有版本记录'), findsOneWidget);
    expect(find.byType(CircularProgressIndicator), findsNothing);
  });
}
