import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:irmia_gui/api.dart';
import 'package:irmia_gui/app.dart';
import 'package:irmia_gui/pages/external_manage_page.dart';
import 'package:irmia_gui/theme.dart';

/// 「会话管理」页的 widget 测试。
///
/// 判据分三层：
///   ① 列表画得出来（名称 / 身份标签 / 两个 ID / 通道与类型 / 关系本状态 / 预警开关），
///      搜索按名称与 ID 过滤；
///   ② **写命令的参数与 X-Confirm 短语逐字对上**——假 API 把每一次 post 的
///      path / body / confirm 记下来，测试直接断这三样（这是这一页与后端之间唯一的契约）；
///   ③ 关系本 tab：总表只给计数，编辑前必须去会话详情读正文（否则保存会把已有约定写成空的），
///      保存带 revision。

/// 一次命令 POST：路径、body 与 X-Confirm（后端的危险动作门）。
class _Command {
  _Command(this.path, this.body, this.confirm);

  final String path;
  final Map<String, dynamic> body;
  final String? confirm;
}

/// 真实会话 key 是 `externalAddress` 认的 JSON 数组串（`["通道","类型","对方 id"]`）。
String _key(String channel, String kind, String chatId) =>
    '["$channel","$kind","$chatId"]';

final String _c1Key = _key('qq-official', 'c2c', 'PEER-1');
final String _c2Key = _key('qq-official', 'c2c', 'PEER-2');
final String _groupKey = _key('qq-official', 'group', 'GROUP-1');

class _ManageApi extends IrmiaApi {
  _ManageApi() : super(baseUrl: 'http://127.0.0.1:1');

  final List<_Command> commands = <_Command>[];
  int conversationReads = 0;
  int relationshipReads = 0;
  int detailsReads = 0;

  final List<Map<String, dynamic>> sessions = <Map<String, dynamic>>[
    <String, dynamic>{
      'key': _c1Key,
      'sid': 'qq-official:c2c:PEER-1',
      'name': '林',
      'channel': 'qq-official',
      'kind': 'c2c',
      'chatId': 'PEER-1',
      'peerId': 'PEER-1',
      'selfIds': <String>['BOT-9'],
      'unread': true,
      'blocked': false,
      'identity': <String, dynamic>{
        'personId': 'p-1',
        'name': '林',
        'role': 'owner',
      },
      'relationshipBook': <String, dynamic>{
        'file': '林.md',
        'target': '林',
        'kind': 'person',
        'totalChars': 50,
        'limit': 300,
      },
      'warnExempt': false,
      'lastIncomingSeq': 7,
    },
    <String, dynamic>{
      'key': _c2Key,
      'sid': 'qq-official:c2c:PEER-2',
      'name': '周',
      'channel': 'qq-official',
      'kind': 'c2c',
      'chatId': 'PEER-2',
      'peerId': 'PEER-2',
      'selfIds': <String>['BOT-9'],
      'unread': false,
      'blocked': false,
      'identity': null,
      'warnExempt': true,
      'lastIncomingSeq': 3,
    },
    <String, dynamic>{
      'key': _groupKey,
      'sid': 'qq-official:group:GROUP-1',
      'name': '群A',
      'channel': 'qq-official',
      'kind': 'group',
      'chatId': 'GROUP-1',
      'peerId': 'GROUP-1',
      'selfIds': <String>[],
      'unread': false,
      'blocked': true,
      'identity': null,
      'warnExempt': false,
      'lastIncomingSeq': 5,
    },
  ];

  final List<Map<String, dynamic>> relationships = <Map<String, dynamic>>[
    <String, dynamic>{
      'file': '林.md',
      'kind': 'person',
      'target': '林',
      'sessions': <String>['onebot:c2c:10001'],
      'identities': <String>['onebot:10001'],
      'updated': '2026-12-14',
      'sources': <int>[4],
      'totalChars': 20,
      'limit': 300,
      'raw': '---\nkind: person\ntarget: 林\nidentities:\n  - onebot:10001\nsessions:\n  - onebot:c2c:10001\nupdated: 2026-12-14\nsources: [4]\n---\n\n## 关系\n朋友。\n',
    },
    <String, dynamic>{
      'file': '群A.md',
      'kind': 'group',
      'target': '群A',
      'sessions': <String>['onebot:group:777'],
      'identities': <String>[],
      'updated': '2026-12-13',
      'sources': <int>[],
      'totalChars': 0,
      'limit': 500,
      'raw': '---\nkind: group\ntarget: 群A\nsessions:\n  - onebot:group:777\nupdated: 2026-12-13\nsources: []\n---\n',
    },
  ];

  @override
  Future<dynamic> get(String path, {Duration? timeout}) async {
    final url = Uri.parse(path);
    if (url.path == '/api/external-conversations') {
      conversationReads += 1;
      return <String, dynamic>{
        'sessions': <Map<String, dynamic>>[
          for (final row in sessions) Map<String, dynamic>.from(row),
        ],
      };
    }
    if (url.path == '/api/relationship-books') {
      relationshipReads += 1;
      return <String, dynamic>{
        'books': <Map<String, dynamic>>[
          for (final row in relationships) Map<String, dynamic>.from(row),
        ],
        'errors': <String>[],
      };
    }
    // AppState 自己的轮询（dashboard 等）会打到这里：给个空对象，不干扰本页断言。
    return <String, dynamic>{};
  }

  @override
  Future<dynamic> post(
    String path,
    Map<String, dynamic> body, {
    String? confirm,
    Duration? timeout,
  }) async {
    commands.add(_Command(path, Map<String, dynamic>.from(body), confirm));
    if (path == '/api/commands/set-contact') {
      _sessionBySid(body['sid'] as String)['name'] = body['name'];
    } else if (path == '/api/commands/set-warn-exempt') {
      _sessionBySid(body['sid'] as String)['warnExempt'] = body['on'];
    } else if (path == '/api/commands/external-policy') {
      final values = body['values'] as Map<dynamic, dynamic>;
      _sessionByKey(body['key'] as String)['blocked'] = values['blocked'];
    } else if (path == '/api/commands/external-delete') {
      sessions.removeWhere((row) => row['key'] == body['key']);
    } else if (path == '/api/commands/external-identity') {
      _applyIdentity(body);
    } else if (path == '/api/commands/relationship-book-save') {
      _applyRelationshipBook(body);
    } else if (path == '/api/commands/relationship-book-bind') {
      final row = _sessionByKey(body['key'] as String);
      final file = body['file'] as String;
      final target = relationships.firstWhere((book) => book['file'] == file);
      row['relationshipBook'] = <String, dynamic>{
        'file': file,
        'target': target['target'],
        'kind': target['kind'],
        'totalChars': target['totalChars'],
        'limit': target['limit'],
      };
    }
    return <String, dynamic>{'ok': true};
  }

  Map<String, dynamic> _sessionBySid(String sid) =>
      sessions.firstWhere((row) => row['sid'] == sid);

  Map<String, dynamic> _sessionByKey(String key) =>
      sessions.firstWhere((row) => row['key'] == key);

  void _applyIdentity(Map<String, dynamic> body) {
    final row = _sessionByKey(body['key'] as String);
    // 绑定命令不带 personId（由服务端复用/新建人物）；解除绑定才显式给 personId:null。
    final unlink = body.containsKey('personId') && body['personId'] == null;
    if (unlink) {
      row['identity'] = null;
      return;
    }
    row['identity'] = <String, dynamic>{
      'personId': 'p-${body['key']}',
      'name': body['name'],
      'role': body['role'],
    };
  }

  void _applyRelationshipBook(Map<String, dynamic> body) {
    final file = body['file'] as String;
    final content = body['content'] as String;
    for (final row in relationships) {
      if (row['file'] != file) continue;
      row['raw'] = content;
      row['totalChars'] = content.replaceAll(RegExp(r'\s+'), '').length;
    }
  }

}

Future<void> _pumpPage(WidgetTester tester, _ManageApi api) async {
  tester.view.physicalSize = const Size(1280, 900);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);

  final state = AppState(api: api);
  addTearDown(state.dispose);
  await tester.pumpWidget(
    MaterialApp(
      theme: IrmiaTheme.light(),
      home: Scaffold(body: ExternalManagePage(state: state)),
    ),
  );
  await tester.pumpAndSettle();
}

Iterable<_Command> _commandsTo(_ManageApi api, String path) =>
    api.commands.where((command) => command.path == path);

/// 点一个行内菜单项：按 key 点，避免与工具条上的同名批量动作（「设置身份」两处都有）混淆。
Future<void> _tapMenuItem(WidgetTester tester, String key) async {
  await tester.tap(find.byKey(ValueKey(key)));
  await tester.pumpAndSettle();
}

void main() {
  testWidgets('会话 tab：名称/身份/关系本状态都画得出来，搜索按名称与 ID 过滤', (tester) async {
    final api = _ManageApi();
    await _pumpPage(tester, api);

    expect(find.text('林'), findsOneWidget);
    expect(find.text('周'), findsOneWidget);
    expect(find.text('群A'), findsOneWidget);
    // 列表行只留通道/类型，不在每行重复两串 ID（ID 在会话详情头里）。
    expect(find.text('PEER-1'), findsNothing);
    expect(find.text('BOT-9'), findsNothing);
    expect(find.textContaining('QQ 官方 Bot · 单聊'), findsWidgets);
    // 身份标签：只有绑定了人物的会话才有；群聊那条没有身份
    expect(find.text('主人'), findsOneWidget);
    expect(find.text('受信'), findsNothing);
    expect(find.text('普通'), findsNothing);
    // 拉黑标记 / 关系本状态（有、无）
    expect(find.text('已拉黑'), findsOneWidget);
    expect(find.text('关系本·有'), findsOneWidget);
    expect(find.text('关系本·无'), findsNWidgets(2));
    expect(find.text('已选 0'), findsOneWidget);
    expect(find.text('预警开'), findsOneWidget);
    expect(find.text('预警关'), findsOneWidget);
    // 群聊不能按会话关预警（服务端只支持单聊按会话豁免）⇒ 那一格显示破折号
    expect(find.text('—'), findsOneWidget);

    // 按 ID 搜索：只剩第二条
    final search = find.byType(TextField).first;
    await tester.enterText(search, 'PEER-2');
    await tester.pump();
    expect(find.text('周'), findsOneWidget);
    expect(find.text('林'), findsNothing);
    expect(find.text('群A'), findsNothing);

    // 清空后恢复
    await tester.enterText(search, '');
    await tester.pump();
    expect(find.text('林'), findsOneWidget);
    expect(find.text('群A'), findsOneWidget);
  });

  testWidgets('行内预警开关与批量预警/拉黑：参数与 confirm 短语都对得上', (tester) async {
    final api = _ManageApi();
    await _pumpPage(tester, api);

    // 行内文字开关：第一条会话现在是「预警开」，点一下关掉（服务端写 warnExempt=true）
    await tester.tap(find.text('预警开'));
    await tester.pumpAndSettle();
    final single = _commandsTo(api, '/api/commands/set-warn-exempt').toList();
    expect(single, hasLength(1));
    expect(single.single.body, <String, dynamic>{
      'kind': 'session',
      'sid': 'qq-official:c2c:PEER-1',
      'on': true,
    });
    expect(single.single.confirm, 'set-warn-exempt');

    // 勾选前两条 → 工具条读数变化
    await tester.tap(find.byType(Checkbox).at(0));
    await tester.tap(find.byType(Checkbox).at(1));
    await tester.pump();
    expect(find.text('已选 2'), findsOneWidget);

    // 批量开预警：先打开预警菜单，再选「开启预警」。
    await tester.tap(find.byKey(const ValueKey('external-manage-batch-warn')));
    await tester.pumpAndSettle();
    await tester.tap(find.text('开启预警'));
    await tester.pumpAndSettle();
    final warn = _commandsTo(api, '/api/commands/set-warn-exempt').toList();
    expect(warn, hasLength(3));
    expect(warn[1].body['sid'], 'qq-official:c2c:PEER-1');
    expect(warn[2].body['sid'], 'qq-official:c2c:PEER-2');
    expect(warn[1].body['on'], isFalse);
    expect(warn[2].body['on'], isFalse);
    expect(warn[1].confirm, 'set-warn-exempt');
    expect(warn[2].confirm, 'set-warn-exempt');

    // 批量拉黑：external-policy 没有 confirm
    await tester.tap(find.text('拉黑'));
    await tester.pumpAndSettle();
    final policy = _commandsTo(api, '/api/commands/external-policy').toList();
    expect(policy, hasLength(2));
    expect(policy[0].body, <String, dynamic>{
      'key': _c1Key,
      'values': <String, dynamic>{'blocked': true},
    });
    expect(policy[1].body, <String, dynamic>{
      'key': _c2Key,
      'values': <String, dynamic>{'blocked': true},
    });
    expect(policy[0].confirm, isNull);
    // 批量结束的条数提示
    expect(find.text('成功 2 条，失败 0 条'), findsOneWidget);
  });

  testWidgets('批量删除：确认对话框 → 逐条 external-delete（带 confirm）→ 刷新列表', (tester) async {
    final api = _ManageApi();
    await _pumpPage(tester, api);

    await tester.tap(find.byType(Checkbox).at(0));
    await tester.tap(find.byType(Checkbox).at(1));
    await tester.pump();
    await tester.tap(find.text('删除').first);
    await tester.pumpAndSettle();
    expect(find.text('删除会话？'), findsOneWidget);

    await tester.tap(find.widgetWithText(FilledButton, '删除'));
    await tester.pumpAndSettle();
    final deletes = _commandsTo(api, '/api/commands/external-delete').toList();
    expect(deletes, hasLength(2));
    expect(deletes[0].body, <String, dynamic>{'key': _c1Key});
    expect(deletes[1].body, <String, dynamic>{'key': _c2Key});
    expect(deletes.every((command) => command.confirm == 'external-delete'), isTrue);
    // 刷新后两条不再出现，没选的群还在
    expect(find.text('林'), findsNothing);
    expect(find.text('周'), findsNothing);
    expect(find.text('群A'), findsOneWidget);
  });

  testWidgets('改名：菜单 → 对话框 → set-contact（sid/name + confirm）', (tester) async {
    final api = _ManageApi();
    await _pumpPage(tester, api);

    await tester.tap(find.byIcon(Icons.more_vert_rounded).first);
    await tester.pumpAndSettle();
    await _tapMenuItem(tester, 'external-manage-row-rename');
    await tester.pumpAndSettle();

    await tester.enterText(
      find.byKey(const ValueKey('external-manage-rename-field')),
      '林林',
    );
    await tester.pump();
    await tester.tap(find.widgetWithText(FilledButton, '保存'));
    await tester.pumpAndSettle();

    final posts = _commandsTo(api, '/api/commands/set-contact').toList();
    expect(posts, hasLength(1));
    expect(posts.single.body, <String, dynamic>{
      'sid': 'qq-official:c2c:PEER-1',
      'name': '林林',
    });
    expect(posts.single.confirm, 'set-contact');
    // 刷新后列表上就是新名字
    expect(find.text('林林'), findsOneWidget);
  });

  testWidgets('设置身份：预填当前绑定、角色下拉；已绑定时可解除', (tester) async {
    final api = _ManageApi();
    await _pumpPage(tester, api);

    await tester.tap(find.byIcon(Icons.more_vert_rounded).first);
    await tester.pumpAndSettle();
    await _tapMenuItem(tester, 'external-manage-row-identity');

    final nameField = find.byKey(const ValueKey('external-manage-identity-name'));
    expect(tester.widget<TextField>(nameField).controller!.text, '林');
    await tester.enterText(nameField, '阿林');
    // 角色：默认是当前绑定的「主人」，改成「受信」
    await tester.tap(find.byKey(const ValueKey('external-manage-identity-role')));
    await tester.pumpAndSettle();
    await tester.tap(find.text('受信').last);
    await tester.pumpAndSettle();
    await tester.tap(find.widgetWithText(FilledButton, '保存'));
    await tester.pumpAndSettle();

    var posts = _commandsTo(api, '/api/commands/external-identity').toList();
    expect(posts, hasLength(1));
    expect(posts.single.body, <String, dynamic>{
      'key': _c1Key,
      'name': '阿林',
      'role': 'trusted',
      'evidenceSeq': 7,
    });
    expect(posts.single.confirm, 'external-identity');

    // 再打开一次：已经绑定 ⇒ 有「解除绑定」，走 personId:null 的解绑路
    await tester.tap(find.byIcon(Icons.more_vert_rounded).first);
    await tester.pumpAndSettle();
    await _tapMenuItem(tester, 'external-manage-row-identity');
    expect(
      tester
          .widget<TextField>(
            find.byKey(const ValueKey('external-manage-identity-name')),
          )
          .controller!
          .text,
      '阿林',
    );
    await _tapMenuItem(tester, 'external-manage-identity-unlink');
    await tester.pumpAndSettle();

    posts = _commandsTo(api, '/api/commands/external-identity').toList();
    expect(posts, hasLength(2));
    expect(posts.last.body, <String, dynamic>{'key': _c1Key, 'personId': null});
    expect(posts.last.confirm, 'external-identity');
  });

  testWidgets('批量设置身份：从空白开始，对每个选中会话各发一条（同名复用同一人物）', (tester) async {
    final api = _ManageApi();
    await _pumpPage(tester, api);

    await tester.tap(find.byType(Checkbox).at(0));
    await tester.tap(find.byType(Checkbox).at(1));
    await tester.pump();
    await tester.tap(find.text('设置身份'));
    await tester.pumpAndSettle();

    await tester.enterText(
      find.byKey(const ValueKey('external-manage-identity-name')),
      '阿林',
    );
    await tester.pump();
    await tester.tap(find.widgetWithText(FilledButton, '保存'));
    await tester.pumpAndSettle();

    final posts = _commandsTo(api, '/api/commands/external-identity').toList();
    expect(posts, hasLength(2));
    expect(posts[0].body, <String, dynamic>{
      'key': _c1Key,
      'name': '阿林',
      'role': 'contact',
      'evidenceSeq': 7,
    });
    expect(posts[1].body, <String, dynamic>{
      'key': _c2Key,
      'name': '阿林',
      'role': 'contact',
      'evidenceSeq': 3,
    });
    expect(posts.every((command) => command.confirm == 'external-identity'), isTrue);
  });

  testWidgets('关系本 tab：文件卡读数、搜索、整张 Markdown 编辑', (tester) async {
    final api = _ManageApi();
    await _pumpPage(tester, api);

    await tester.tap(find.text('关系本').first);
    await tester.pumpAndSettle();
    expect(api.relationshipReads, 1);
    expect(find.text('林'), findsOneWidget);
    expect(find.textContaining('人物 · 正文 20/300 字'), findsOneWidget);
    expect(find.textContaining('更新'), findsWidgets);

    // 搜索过滤
    final search = find.byType(TextField).first;
    await tester.enterText(search, '群A');
    await tester.pump();
    expect(find.text('林'), findsNothing);
    expect(find.text('群A'), findsWidgets);
    await tester.enterText(search, '');
    await tester.pump();

    // 点行 → 直接打开整张 Markdown（不再去会话详情读正文）
    await tester.tap(find.text('林'));
    await tester.pumpAndSettle();
    expect(api.detailsReads, 0);
    final contentField = find.byKey(
      const ValueKey('external-manage-relationship-content-field'),
    );
    final initial = tester.widget<TextField>(contentField).controller!.text;
    expect(tester.widget<TextField>(contentField).maxLength, isNull,
        reason: 'raw 编辑不能按正文上限截断整张 Markdown（front matter 也占字符）');
    expect(initial, contains('target: 林'));
    expect(initial, contains('onebot:10001'));

    final updated = initial.replaceAll('## 关系\n朋友。', '## 关系\n朋友。\n\n## 相处\n正常说话。');
    await tester.enterText(contentField, updated);
    await tester.tap(find.widgetWithText(FilledButton, '保存'));
    await tester.pumpAndSettle();

    final posts = _commandsTo(api, '/api/commands/relationship-book-save').toList();
    expect(posts, hasLength(1));
    expect(posts.single.body['file'], '林.md');
    expect(posts.single.body['content'], updated);
    expect(posts.single.confirm, isNull);
  });

  testWidgets('绑定关系本：会话菜单 → 选同类目标本 → relationship-book-bind', (tester) async {
    final api = _ManageApi();
    await _pumpPage(tester, api);

    // 第二条是单聊「周」；菜单里现在有「绑定关系本」
    await tester.tap(find.byIcon(Icons.more_vert_rounded).at(1));
    await tester.pumpAndSettle();
    await _tapMenuItem(tester, 'external-manage-row-bind-book');
    expect(find.text('选一本关系本'), findsOneWidget);
    // 只列同类的个人关系本（群本不可选）
    expect(find.byKey(const ValueKey('external-manage-bind-option-林.md')), findsOneWidget);
    expect(find.byKey(const ValueKey('external-manage-bind-option-群A.md')), findsNothing);
    await tester.tap(find.byKey(const ValueKey('external-manage-bind-confirm')));
    await tester.pumpAndSettle();

    final posts = _commandsTo(api, '/api/commands/relationship-book-bind').toList();
    expect(posts, hasLength(1));
    expect(posts.single.body, <String, dynamic>{
      'key': _c2Key,
      'file': '林.md',
    });
    expect(posts.single.confirm, isNull);
    // 刷新后行上「关系本·有」跟着文件化关系本走。
    expect(find.text('关系本·有'), findsNWidgets(2));
  });

  testWidgets('批量工具条在窄窗里也会把「删除」摆出来（不靠横向裁切藏动作）', (tester) async {
    final api = _ManageApi();
    await _pumpPage(tester, api);

    final delete = find.text('删除');
    expect(delete, findsOneWidget);
    final rect = tester.getRect(delete);
    expect(rect.left, greaterThanOrEqualTo(0));
    expect(rect.right, lessThanOrEqualTo(1280));
    expect(rect.width, greaterThan(0));
  });

}
