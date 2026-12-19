import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:irmia_gui/api.dart';
import 'package:irmia_gui/app.dart';
import 'package:irmia_gui/markdown.dart';
import 'package:irmia_gui/pages/external_conversations_page.dart';

class _ExternalApi extends IrmiaApi {
  _ExternalApi() : super(baseUrl: 'http://127.0.0.1:1');

  final commands = <Map<String, dynamic>>[];
  bool blocked = false;

  @override
  Future<dynamic> get(String path, {Duration? timeout}) async {
    final url = Uri.parse(path);
    if (url.path.endsWith('/details')) {
      return {
        'policy': {'overrides': {}, 'reply': 'legacy'},
        'audit': [],
      };
    }
    if (url.path.endsWith('/timeline')) {
      return {
        'messages': [
          {
            'seq': 7,
            'at': '2026-12-13T14:00:00+08:00',
            'direction': 'incoming',
            'text': 'The test preview',
          },
          {
            'seq': 8,
            'at': '2026-12-13T14:00:10+08:00',
            'direction': 'outgoing',
            'text': 'First bubbleSecond bubble',
            'bubbles': [
              {'text': 'First bubble', 'at': '2026-12-13T14:00:09+08:00'},
              {'text': 'Second bubble', 'at': '2026-12-13T14:00:10+08:00'},
            ],
          },
          {
            'seq': 9,
            'at': '2026-12-13T14:00:11+08:00',
            'direction': 'outgoing',
            'text': '',
            'attachments': [
              {'type': 'sticker', 'stickerId': 'example-sticker'},
            ],
          },
        ],
        'scannedThrough': 7,
      };
    }
    return {
      'sessions': [
        {
          'key': 'sample',
          'channel': 'qq-official',
          'kind': 'c2c',
          'name': 'Lin',
          'chatId': 'PEER-OPENID-0001',
          'selfIds': ['BOT-OPENID-0002'],
          'blocked': blocked,
          'lastIncomingSeq': 7,
        },
      ],
    };
  }

  @override
  Future<dynamic> post(
    String path,
    Map<String, dynamic> body, {
    String? confirm,
    Duration? timeout,
  }) async {
    commands.add({'path': path, ...body});
    if (path.endsWith('/external-policy'))
      blocked = body['values']['blocked'] == true;
    return {'ok': true};
  }
}

void main() {
  testWidgets(
    'timeline shows both sides with IDs, multi-bubble split and sticker',
    (tester) async {
      await tester.binding.setSurfaceSize(const Size(1040, 800));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      final api = _ExternalApi();
      final state = AppState(api: api);
      addTearDown(state.dispose);
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(body: ExternalConversationsPage(state: state)),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('The test preview'), findsOneWidget);
      expect(find.byType(MarkdownText), findsWidgets, reason: '外部会话的正文也走 Markdown 渲染');
      expect(
        find.text('PEER-OPENID-0001'),
        findsWidgets,
        reason: '会话头要显示对方 ID',
      );
      expect(
        find.text('BOT-OPENID-0002'),
        findsWidgets,
        reason: '会话头要显示 Bot ID',
      );
      expect(find.text('First bubble'), findsOneWidget);
      expect(find.text('Second bubble'), findsOneWidget);
      expect(find.text('First bubbleSecond bubble'), findsNothing);
      expect(
        find.byKey(const ValueKey('/api/stickers/example-sticker/image')),
        findsOneWidget,
      );
      final firstBubbleTime = DateTime.parse(
        '2026-12-13T14:00:09+08:00',
      ).toLocal();
      final timeText = [
        firstBubbleTime.hour,
        firstBubbleTime.minute,
        firstBubbleTime.second,
      ].map((part) => part.toString().padLeft(2, '0')).join(':');
      expect(find.text(timeText), findsOneWidget);
      // 会话级设置与拉黑入口已收进统一管理页；详情头不再重复摆这一对。
      expect(find.byIcon(Icons.settings_outlined), findsNothing);
      expect(find.byIcon(Icons.block_outlined), findsNothing);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );
}
