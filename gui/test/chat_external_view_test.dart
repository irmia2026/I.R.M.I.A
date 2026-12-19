import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:irmia_gui/api.dart';
import 'package:irmia_gui/app.dart';
import 'package:irmia_gui/pages/chat_page.dart';

/// 聊天页顶部「本地流 / 外部会话」分段控件的回归用例（2026-12-14）：
/// 外部会话不再单独占一个侧栏入口，而是聊天页里的第二个视图；
/// 这个用例钉住三条：① 默认是本地流（输入条在）；② 切到外部会话后输入条收起、
/// 会话轨与时间线出数；③ 切回来本地流原样回来。
class _MergeApi extends IrmiaApi {
  _MergeApi() : super(baseUrl: 'http://127.0.0.1:1');

  @override
  Future<dynamic> get(String path, {Duration? timeout}) async {
    final uri = Uri.parse(path);
    if (uri.path == '/api/events') return {'events': <dynamic>[]};
    if (uri.path == '/api/sessions') {
      return {'contacts': <String, dynamic>{}, 'sessions': <dynamic>[]};
    }
    if (uri.path == '/api/external-relationships') {
      return {'relationships': <dynamic>[]};
    }
    if (uri.path == '/api/external-relationships') {
      return {'relationships': <dynamic>[]};
    }
    if (uri.path == '/api/external-conversations') {
      return {
        'sessions': [
          {
            'key': 'lin',
            'channel': 'qq-official',
            'kind': 'c2c',
            'name': '林舟',
            'chatId': 'PEER-OPENID-0001',
            'selfIds': ['BOT-OPENID-0002'],
            'preview': '好，发出去之前我先给你留一份。',
            'lastIncomingSeq': 18,
          },
        ],
      };
    }
    if (uri.path.endsWith('/timeline')) {
      return {
        'messages': [
          {
            'seq': 13,
            'at': '2026-12-14T13:59:40+08:00',
            'direction': 'incoming',
            'text': '昨天那张插画我看到了。',
          },
        ],
        'scannedThrough': 18,
      };
    }
    return {'ok': true};
  }

  @override
  Future<dynamic> post(
    String path,
    Map<String, dynamic> body, {
    String? confirm,
    Duration? timeout,
  }) async => {'ok': true};

  @override
  Stream<Map<String, dynamic>> events({int? lastEventId}) =>
      const Stream.empty();
}

void main() {
  testWidgets('聊天页的本地流 / 外部会话可以来回切换', (tester) async {
    await tester.binding.setSurfaceSize(const Size(1200, 800));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    final state = AppState(api: _MergeApi());
    addTearDown(state.dispose);
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(body: ChatPage(state: state)),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('本地流'), findsOneWidget);
    expect(find.text('外部会话'), findsOneWidget);
    expect(find.byKey(const ValueKey('chat-composer-field')), findsOneWidget);

    await tester.tap(find.text('外部会话'));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('chat-composer-field')), findsNothing);
    expect(find.text('搜索会话'), findsOneWidget);
    expect(find.text('林舟'), findsWidgets);
    // 外部会话的首页是左轨最顶上的「会话管理」；嵌入视图不再叠一层自己的标题/切换条。
    expect(find.text('会话管理'), findsOneWidget);
    expect(find.byKey(const ValueKey('external-manage-sessions-entry')), findsOneWidget);
    expect(find.byKey(const ValueKey('external-manage-relationships-entry')), findsOneWidget);
    expect(find.text('会话'), findsWidgets);
    expect(find.text('关系本'), findsWidgets);
    expect(find.text('好，发出去之前我先给你留一份。'), findsOneWidget);

    // 左轨「关系本」入口直接切到关系本总表，不再需要页内第二排 tab。
    await tester.tap(find.byKey(const ValueKey('external-manage-relationships-entry')));
    await tester.pumpAndSettle();
    expect(find.text('搜索关系本'), findsOneWidget);
    expect(find.text('会话管理'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('external-manage-sessions-entry')));
    await tester.pumpAndSettle();

    // 点会话才回到时间线；会话头两串 ID 都在。
    await tester.tap(find.text('好，发出去之前我先给你留一份。'));
    await tester.pumpAndSettle();
    expect(find.text('昨天那张插画我看到了。'), findsOneWidget);
    expect(find.text('PEER-OPENID-0001'), findsWidgets, reason: '会话头要显示对方 ID');
    expect(find.text('BOT-OPENID-0002'), findsWidgets, reason: '会话头要显示 Bot ID');

    await tester.tap(find.text('本地流'));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('chat-composer-field')), findsOneWidget);
    expect(find.text('搜索会话'), findsNothing);
    await tester.pumpWidget(const SizedBox.shrink());
  });
}
