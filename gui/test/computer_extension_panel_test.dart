import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:irmia_gui/pages/computer_extension_panel.dart';
import 'package:irmia_gui/pages/official_extensions_panel.dart';

Map<String, dynamic> view({bool enabled = false, bool paused = false}) => {
  'supported': true,
  'running': false,
  'paused': paused,
  'config': {
    'enabled': enabled,
    'pythonPath': '',
    'idleTimeoutMin': 3,
    'maxImageSize': 1280,
    'settleMs': 150,
  },
};

void main() {
  testWidgets(
    'experimental platforms show their desktop requirements before enabling',
    (tester) async {
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SingleChildScrollView(
              child: ComputerExtensionPanel(
                view: {...view(), 'experimental': true},
                onCommand: (_, _) async {},
              ),
            ),
          ),
        ),
      );
      expect(find.text('此平台为实验支持，需要桌面权限和运行组件。'), findsOneWidget);
      expect(
        find.byKey(const ValueKey('official-computer-toggle')),
        findsOneWidget,
      );
    },
  );

  testWidgets(
    'an unsupported device can still turn off a copied enabled config',
    (tester) async {
      Map<String, dynamic>? payload;
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SingleChildScrollView(
              child: ComputerExtensionPanel(
                view: {...view(enabled: true), 'supported': false},
                onCommand: (_, values) async => payload = values,
              ),
            ),
          ),
        ),
      );
      await tester.tap(find.byKey(const ValueKey('official-computer-toggle')));
      await tester.pumpAndSettle();
      expect(payload?['enabled'], false);
    },
  );

  testWidgets(
    'computer operation is an optional official extension and applies native config',
    (tester) async {
      final calls = <String>[];
      Map<String, dynamic>? payload;
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SingleChildScrollView(
              child: OfficialExtensionsPanel(
                view: {
                  'computer': view(),
                  'browser': {
                    'config': {'enabled': false},
                  },
                },
                onCommand: (command, values) async {
                  calls.add(command);
                  payload = values;
                },
              ),
            ),
          ),
        ),
      );
      expect(find.text('计算机操作'), findsOneWidget);
      expect(
        find.byKey(const ValueKey('official-browser-card')),
        findsOneWidget,
      );
      await tester.tap(find.byKey(const ValueKey('official-computer-toggle')));
      await tester.pumpAndSettle();
      expect(calls, ['computer-configure']);
      expect(payload?['enabled'], true);
      expect(payload?.containsKey('mcp'), false);
      expect(payload?['settleMs'], 150);
    },
  );

  testWidgets('only the person can resume a paused desktop engine', (
    tester,
  ) async {
    final calls = <String>[];
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SingleChildScrollView(
            child: ComputerExtensionPanel(
              view: view(enabled: true, paused: true),
              onCommand: (command, _) async => calls.add(command),
            ),
          ),
        ),
      ),
    );
    expect(find.text('已暂停'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('official-computer-pause')));
    await tester.pumpAndSettle();
    expect(calls, ['computer-resume']);
  });

  testWidgets(
    'failed save and status polling preserve unsaved runtime settings',
    (tester) async {
      Future<void> pump(Map<String, dynamic> data) => tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SingleChildScrollView(
              child: ComputerExtensionPanel(
                view: data,
                onCommand: (_, _) async => throw Exception('save failed'),
              ),
            ),
          ),
        ),
      );
      await pump(view());
      await tester.tap(
        find.byKey(const ValueKey('official-computer-settings')),
      );
      await tester.pumpAndSettle();
      await tester.enterText(
        find.byKey(const ValueKey('official-computer-path')),
        'C:/Test/python.exe',
      );
      await pump(view(enabled: true));
      final field = tester.widget<TextField>(
        find.byKey(const ValueKey('official-computer-path')),
      );
      expect(field.controller!.text, 'C:/Test/python.exe');
      await tester.ensureVisible(
        find.byKey(const ValueKey('official-computer-save')),
      );
      await tester.tap(find.byKey(const ValueKey('official-computer-save')));
      await tester.pumpAndSettle();
      expect(find.textContaining('save failed'), findsOneWidget);
      expect(field.controller!.text, 'C:/Test/python.exe');
    },
  );
}
