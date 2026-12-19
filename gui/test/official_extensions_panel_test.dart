import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:irmia_gui/api.dart';
import 'package:irmia_gui/app.dart';
import 'package:irmia_gui/pages/extensions_page.dart';
import 'package:irmia_gui/pages/official_extensions_panel.dart';
import 'package:irmia_gui/theme.dart';

Map<String, dynamic> view({bool enabled = false, bool running = false}) => {
  'browser': {
    'available': true,
    'executable': '/usr/bin/chromium',
    'running': running,
    'config': {
      'enabled': enabled,
      'executablePath': '',
      'headless': false,
      'idleTimeoutMin': 5,
    },
    'tools': ['browser_open', 'browser_read', 'browser_act'],
    'toolStates': [
      {'name': 'browser_open', 'enabled': enabled},
      {'name': 'browser_read', 'enabled': enabled},
      {'name': 'browser_act', 'enabled': false},
    ],
    'enabledToolCount': enabled ? 2 : 0,
  },
  'computer': {
    'config': {'enabled': false}, 'supported': true,
    'tools': ['computer_read', 'computer_act'], 'enabledToolCount': 0,
  },
};

class _Api extends IrmiaApi {
  _Api() : super(baseUrl: 'http://127.0.0.1:1');
  Map<String, dynamic> official = view();
  final posts = <String>[];
  @override
  Future<dynamic> get(String path, {Duration? timeout}) async => switch (path) {
    '/api/official-extensions' => official,
    '/api/tools' => {
      'groups': [
        {'id': 'builtin', 'label': '内置工具'},
        {'id': 'official:browser', 'label': '浏览器操控'},
      ],
      'tools': [
        {'name': 'browser_read', 'group': 'official:browser', 'enabled': true},
        {'name': 'browser_act', 'group': 'official:browser', 'enabled': false},
        {'name': 'computer_read', 'group': 'official:computer', 'enabled': true},
        {'name': 'safe_read', 'group': 'builtin', 'enabled': true},
      ],
    },
    _ => {
      'items': [],
      'entries': [],
      'servers': [],
      'rejected': [],
      'ignored': [],
    },
  };
  @override
  Future<dynamic> post(
    String path,
    Map<String, dynamic> body, {
    String? confirm,
    Duration? timeout,
  }) async {
    posts.add(path);
    if (path.endsWith('browser-configure')) {
      official = {
        ...official,
        'browser': {...official['browser'], 'config': body,
          'enabledToolCount': body['enabled'] == true ? 2 : 0},
      };
    }
    return {'ok': true};
  }
}

void main() {
  testWidgets('each extension expands its own tool names, purposes and individual enabled states', (tester) async {
    await tester.pumpWidget(MaterialApp(
      theme: IrmiaTheme.light(),
      home: Scaffold(body: SingleChildScrollView(child: OfficialExtensionsPanel(
        view: view(enabled: true), onCommand: (_, _) async {},
      ))),
    ));
    expect(find.text('computer_read'), findsNothing);
    expect(find.text('browser_read'), findsNothing);
    await tester.tap(find.byKey(const ValueKey('official-computer-tools')));
    await tester.pumpAndSettle();
    for (final name in ['computer_read', 'computer_act']) {
      expect(find.text(name), findsOneWidget);
      expect(tester.widget<Text>(find.byKey(ValueKey('official-tool-state-$name'))).data, '已停用');
    }
    expect(find.text('查看桌面、窗口与界面元素'), findsOneWidget);
    final browser = find.byKey(const ValueKey('official-browser-tools'));
    await tester.ensureVisible(browser);
    await tester.tap(browser);
    await tester.pumpAndSettle();
    for (final name in ['browser_open', 'browser_read', 'browser_act']) {
      expect(find.text(name), findsOneWidget);
    }
    expect(tester.widget<Text>(find.byKey(const ValueKey('official-tool-state-browser_read'))).data, '已启用');
    expect(tester.widget<Text>(find.byKey(const ValueKey('official-tool-state-browser_act'))).data, '已停用');
  });
  for (final kind in ['computer', 'browser']) {
    testWidgets('$kind settings keep a floating path label inside the expanded panel at 150% text size', (tester) async {
      final data = view();
      if (kind == 'computer') {
        data['computer']['config'] = <String, dynamic>{'enabled': false, 'pythonPath': 'C:/Program Files/Python/python.exe'};
      } else {
        (data['browser']['config'] as Map)['executablePath'] = '/usr/bin/chromium';
      }
      await tester.pumpWidget(MaterialApp(
        theme: IrmiaTheme.light(),
        builder: (context, child) => MediaQuery(
          data: MediaQuery.of(context).copyWith(textScaler: TextScaler.linear(1.5)),
          child: child!,
        ),
        home: Scaffold(body: SingleChildScrollView(child: OfficialExtensionsPanel(
          view: data,
          onCommand: (_, _) async {},
        ))),
      ));
      final settings = find.byKey(ValueKey('official-$kind-settings'));
      await tester.ensureVisible(settings);
      await tester.tap(settings);
      await tester.pumpAndSettle();
      expect(find.text(kind == 'computer' ? '计算机操作设置' : '浏览器设置'), findsOneWidget);
      final field = find.byKey(ValueKey('official-$kind-path'));
      await tester.ensureVisible(field);
      await tester.pumpAndSettle();
      final label = tester.widget<TextField>(field).decoration!.labelText!;
      final labelRect = tester.getRect(find.descendant(of: field, matching: find.text(label)));
      final clipRect = tester.getRect(find.ancestor(of: field, matching: find.byType(ClipRect)).first);
      expect(labelRect.top, greaterThanOrEqualTo(clipRect.top), reason: 'The floating label must not be cut by the expansion clip.');
      expect(labelRect.bottom, lessThanOrEqualTo(clipRect.bottom));
      expect(tester.takeException(), isNull);
    });
  }

  testWidgets(
    'official extensions is beside built-ins; enabling applies immediately and browser tools stay in their own section',
    (tester) async {
      tester.view.physicalSize = const Size(1400, 1000);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      final api = _Api();
      await tester.pumpWidget(
        MaterialApp(
          theme: IrmiaTheme.light(),
          home: Scaffold(
            body: ExtensionsPage(state: AppState(api: api)),
          ),
        ),
      );
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 50));
      final builtins = find.byKey(const ValueKey('ext-item-tools'));
      final official = find.byKey(
        const ValueKey('ext-item-official-extensions'),
      );
      expect(
        tester.getTopLeft(official).dy,
        greaterThan(tester.getTopLeft(builtins).dy),
      );
      expect(find.descendant(of: builtins, matching: find.text('1 件启用 / 共 1')), findsOneWidget);
      expect(find.descendant(of: official, matching: find.text('0 项开启 / 共 2')), findsOneWidget);
      await tester.tap(official);
      await tester.pump(const Duration(milliseconds: 300));
      expect(find.text('浏览器操控'), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('official-browser-toggle')));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 300));
      expect(api.posts, ['/api/commands/browser-configure']);
      expect(find.text('已开启 · 等待使用'), findsOneWidget);
      expect(find.descendant(of: official, matching: find.text('1 项开启 / 共 2')), findsOneWidget);
      expect(tester.widget<Text>(find.byKey(const ValueKey('official-browser-tool-count'))).data, '2 件启用 / 共 3');
      expect(tester.widget<Text>(find.byKey(const ValueKey('official-computer-tool-count'))).data, '0 件启用 / 共 2');
      await tester.tap(builtins);
      await tester.pump(const Duration(milliseconds: 300));
      expect(find.text('safe_read'), findsOneWidget);
      expect(find.text('browser_read'), findsNothing);
      expect(find.text('computer_read'), findsNothing);
      await tester.pumpWidget(const SizedBox());
    },
  );

  testWidgets(
    'browser settings survive polling and failed saves show an error without discarding input',
    (tester) async {
      Future<void> pump(Map<String, dynamic> data) => tester.pumpWidget(
        MaterialApp(
          theme: IrmiaTheme.light(),
          home: Scaffold(
            body: SingleChildScrollView(
              child: OfficialExtensionsPanel(
                view: data,
                onCommand: (_, _) async => throw Exception('save failed'),
              ),
            ),
          ),
        ),
      );
      await pump(view());
      await tester.tap(find.byKey(const ValueKey('official-browser-settings')));
      await tester.pumpAndSettle();
      final path = find.byKey(const ValueKey('official-browser-path'));
      await tester.enterText(path, '/custom/chrome');
      await pump(view(enabled: true));
      expect(tester.widget<TextField>(path).controller!.text, '/custom/chrome');
      await tester.ensureVisible(
        find.byKey(const ValueKey('official-browser-save')),
      );
      await tester.tap(find.byKey(const ValueKey('official-browser-save')));
      await tester.pumpAndSettle();
      expect(find.text('Exception: save failed'), findsOneWidget);
      expect(tester.widget<TextField>(path).controller!.text, '/custom/chrome');
    },
  );
}
