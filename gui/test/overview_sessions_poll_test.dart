import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:irmia_gui/api.dart';
import 'package:irmia_gui/app.dart';
import 'package:irmia_gui/pages/overview_page.dart';
import 'package:irmia_gui/theme.dart';
import 'package:irmia_gui/win_trace.dart';

/// 运行情况页**不再读会话清单**（2026-12-14 用户要求把「外部会话」卡移走）。
///
/// 这张文件原来钉的是「外部会话」卡未读徽章的 15 秒轮询（2026-10-24 那次 bug 的回归用例）：
/// 页面开着不动、她那边 `read_channel` 之后，未读数字要自己消失。那张卡随会话清单一起并进了
/// 聊天页的第二个视图（见 `chat_page.dart` 的分段控件），这条轮询也整条删掉了——于是这份用例
/// 反向钉住三件事：
///   · 页面**一次都不请求** `GET /api/sessions`（会话清单只归聊天页/统一管理页）；
///   · 页面上没有「外部会话」卡，也没有未读徽章；
///   · 窗口可见性变化（收托盘 / 最小化 / 恢复）不再触发任何会话读取——那正是原来那条轮询的
///     触发条件，删掉之后它不许以别的方式回来。
class _RecordingApi extends IrmiaApi {
  _RecordingApi() : super(baseUrl: 'http://127.0.0.1:1');

  /// 收到的所有 GET 路径，按到达顺序（用来钉"一次会话请求都没有"）
  final reads = <String>[];

  @override
  Future<dynamic> get(String path, {Duration? timeout}) async {
    reads.add(path);
    return switch (path) {
      '/api/stats/dashboard' => {
          'state': 'idle',
          'tiles': {'pending': 0, 'failStreak': 0, 'needsReview': 0, 'cacheHitRate': 0.9},
          'budget': {'tokensToday': 1200},
          'hourly': <dynamic>[],
          'recent': <dynamic>[],
          'suggestions': <dynamic>[],
          'personaIsSeed': false,
          'guardedDays': 3,
          'nextWakeAt': null,
        },
      '/api/projection' => {'needsReview': <dynamic>[]},
      '/api/framework-notes' => {'notes': <dynamic>[], 'count': 0, 'limit': 20},
      '/api/context/breakdown' => {'empty': true},
      _ => null,
    };
  }
}

Future<_RecordingApi> _pump(WidgetTester tester) async {
  final api = _RecordingApi();
  final state = AppState(api: api);
  addTearDown(state.dispose);
  tester.view.physicalSize = const Size(1400, 1800);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(
    MaterialApp(theme: IrmiaTheme.light(), home: Scaffold(body: OverviewPage(state: state))),
  );
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 50));
  return api;
}

void main() {
  testWidgets('运行情况页不再读会话清单：一次 /api/sessions 请求都没有', (tester) async {
    final api = await _pump(tester);

    expect(api.reads, isNot(contains('/api/sessions')),
        reason: '会话清单只归聊天页/统一管理页，运行情况页不该再读它');
    expect(api.reads, contains('/api/framework-notes'), reason: '框架提示照旧读');
    expect(find.text('外部会话'), findsNothing);
    expect(find.textContaining('未读'), findsNothing, reason: '未读徽章随卡一起移走');

    // 收尾：拆页面。若还留着那条 15 秒周期定时器，测试框架会报"悬挂的定时器"。
    await tester.pumpWidget(const SizedBox());
  });

  testWidgets('窗口收进托盘/最小化/恢复都不再触发会话读取', (tester) async {
    final trace = WinTrace.instance;
    addTearDown(trace.noteShown);
    final api = await _pump(tester);
    final before = api.reads.length;
    expect(api.reads, isNot(contains('/api/sessions')));

    trace.noteHidden();
    await tester.pump(const Duration(minutes: 1));
    trace.onWindowMinimize();
    await tester.pump(const Duration(minutes: 1));
    expect(api.reads.length, before, reason: '窗口状态变化不该偷偷重读会话清单');

    trace.onWindowRestore();
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(api.reads, isNot(contains('/api/sessions')));
    expect(find.text('框架提示'), findsOneWidget, reason: '窗口回来后页面照常');

    await tester.pumpWidget(const SizedBox());
  });

  testWidgets('页面开着不动也不再轮询会话（原来 15 秒一拍不会回来）', (tester) async {
    final api = await _pump(tester);
    final before = api.reads.length;

    await tester.pump(const Duration(seconds: 31));
    expect(api.reads.length, before, reason: '这一页已经没有自己的周期轮询了');

    await tester.pumpWidget(const SizedBox());
  });

  testWidgets('托盘和最小化时暂停会话轮询，恢复后立即刷新', (tester) async {
    final trace = WinTrace.instance;
    addTearDown(trace.noteShown);
    final api = _PollingApi(sessionPayloads: [_payload(3), _payload(0)]);
    await _pump(tester, api);
    expect(api.sessionReads, 1);

    trace.noteHidden();
    await tester.pump(const Duration(minutes: 1));
    trace.onWindowMinimize();
    await tester.pump(const Duration(minutes: 1));
    expect(api.sessionReads, 1);

    trace.onWindowRestore();
    expect(api.sessionReads, 2);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.text('未读 3'), findsNothing);

    await tester.pumpWidget(const SizedBox());
  });
}
