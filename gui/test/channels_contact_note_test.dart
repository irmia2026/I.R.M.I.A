import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:irmia_gui/api.dart';
import 'package:irmia_gui/app.dart';
import 'package:irmia_gui/pages/channels_page.dart';
import 'package:irmia_gui/theme.dart';
import 'package:irmia_gui/ui_state.dart';

/// 消息适配器页的**群聊卡**（2026-12-14 从原「会话联系人」卡拆出来）。
///
/// 背景：用户要求「会话联系人」卡由新的统一管理页替代，会话改名与单聊预警从这一页移走；
/// 但**群成员名字编辑、群成员预警豁免、群聊场景开关**三类能力仍留在消息适配器页——
/// 它们问的是"这条通道里的群与群里的人"，不是"哪个 sid 叫什么"。
///
/// 这份文件原来钉「会话联系人」卡的备注（用户 2026-10-04 报的 bug：她的行为口径混进了名字格）。
/// 那句话仍然有效，只是那张卡不在了：现在钉的是
///   · 会话联系人卡（会话行、可编辑的会话名、单聊预警）确实移走了；
///   · 群成员名字编辑 / 成员预警豁免 / 群聊场景开关原样在，提交的命令与字段不变；
///   · 「其余能不能收到取决于官方 Bot 的消息权限」那句如实口径仍在「说明」折叠里；
///   · 群名单仍按通道分开（官 Bot 与 OneBot 是两台各自独立的手机）。
///
/// 数据全部是夹具：不碰真实 `data/`，与后端进程无关。
class _FakeApi extends IrmiaApi {
  _FakeApi(this.routes) : super(baseUrl: 'http://127.0.0.1:1');

  final Map<String, dynamic> routes;
  final posts = <({String path, Map<String, dynamic> body, String? confirm})>[];

  @override
  Future<dynamic> get(String path, {Duration? timeout}) async {
    if (path.startsWith('/api/events')) return routes['/api/events'];
    return routes[path];
  }

  @override
  Future<dynamic> post(String path, Map<String, dynamic> body, {String? confirm, Duration? timeout}) async {
    posts.add((path: path, body: body, confirm: confirm));
    return {'ok': true};
  }
}

const _qqGroupSid = 'qq:group:00000000000000000000000000000002';
const _onebotGroupSid = 'onebot:group:90001';

void main() {
  // 本机忽略标记会落 ui_state：测试指向临时文件，别踩真实 %APPDATA% 里的状态
  setUpAll(() {
    stateFileOverride = '${Directory.systemTemp.path}${Platform.pathSeparator}irmia-ui-state-group-chat-test.json';
  });

  final config = <String, dynamic>{
    'channels': {
      'qqOfficial': {'enabled': true, 'appIdEnv': 'QQ_BOT_APPID', 'clientSecretEnv': 'QQ_BOT_SECRET'},
    },
    'alerts': {'webhookUrl': '', 'rateLimitMin': 5},
    'web': {'host': '127.0.0.1', 'port': 7788},
  };
  final keys = <String, dynamic>{
    'qqAppId': {'configured': false, 'mask': null},
    'qqClientSecret': {'configured': false, 'mask': null},
  };

  /// `/api/sessions` 的群相关切片：群成员档案 + 按人的预警豁免 + 群聊场景开关。
  /// `sessions` 字段照旧给（服务端还发），但本页不再消费它——它只归聊天页/统一管理页。
  Map<String, dynamic> groupPayload() => {
        'sessions': <dynamic>[
          {'sid': 'qq:c2c:OPENID-C', 'channel': 'qq-official', 'chatType': 'c2c', 'name': null},
        ],
        'groupMembers': {
          _qqGroupSid: [
            {'openid': 'OPENID-A', 'name': '阿A', 'source': 'auto'},
            {'openid': 'OPENID-B', 'name': '阿B', 'source': 'auto'},
          ],
          _onebotGroupSid: [
            {'openid': '10001', 'name': '协议友', 'source': 'auto'},
          ],
        },
        'warnExempt': {
          'sessions': <dynamic>[],
          'members': {
            _qqGroupSid: ['OPENID-B'],
          },
        },
        'groupSceneHardRefusal': false,
      };

  Future<(_FakeApi, AppState)> pump(WidgetTester tester, {Map<String, dynamic>? sessions}) async {
    tester.view.physicalSize = const Size(1400, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);
    final api = _FakeApi({
      '/api/config': config,
      '/api/keys': keys,
      '/api/sessions': sessions ?? groupPayload(),
      '/api/events': {'events': <dynamic>[]},
      '/api/ingress-sources': {'sources': <dynamic>[]},
    });
    final state = AppState(api: api);
    addTearDown(state.dispose);
    await tester.pumpWidget(MaterialApp(
      theme: IrmiaTheme.light(),
      home: Scaffold(body: ChannelsPage(state: state)),
    ));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    return (api, state);
  }

  /// 群成员那一行的编辑框（点铅笔之后才出现；按控制器里的当前名字认，不数"第几个输入框"）
  Finder memberEditor(String current) => find.byWidgetPredicate(
        (widget) => widget is TextField && widget.controller?.text == current,
      );

  testWidgets('会话联系人卡已移除；群聊卡留着群名单与群场景，且只列本通道的群', (tester) async {
    await pump(tester);

    // 会话行 / 可编辑会话名 / 单聊那一套都不在了
    expect(find.text('会话联系人'), findsNothing, reason: '会话改名与单聊预警已迁到统一管理页');
    expect(find.text('这是谁（留空 = 不署名）'), findsNothing, reason: '那一格可编辑的会话名随卡移走');
    expect(find.text('qq:c2c:OPENID-C'), findsNothing, reason: '会话清单不再出现在这一页');

    // 群聊卡在：标题 + 一句要点 + 本通道的群
    expect(find.text('群聊场景'), findsOneWidget);
    expect(find.text('QQ 不给昵称，在这里告诉她谁是谁。'), findsOneWidget);
    expect(find.text(_qqGroupSid), findsOneWidget, reason: '官 Bot 的群在自己那一页');
    expect(find.text(_onebotGroupSid), findsNothing, reason: 'OneBot 的群不许出现在官 Bot 这一页：两台手机互相独立');

    // 切到 OneBot：看得到它自己的群，官 Bot 的群消失
    await tester.tap(find.text('OneBot 11'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.text(_onebotGroupSid), findsOneWidget);
    expect(find.text(_qqGroupSid), findsNothing, reason: '反过来也一样');
  });

  testWidgets('群成员名字编辑：点铅笔就地改名，提交的是 set-group-member（openid + groupSid）', (tester) async {
    final (api, _) = await pump(tester);

    final expand = find.byTooltip('展开群成员（2）');
    await tester.ensureVisible(expand);
    await tester.pump();
    await tester.tap(expand);
    await tester.pump();

    // 两个人各一行；名字来自群成员档案
    expect(find.byTooltip('给 阿A 起个名字'), findsOneWidget);
    expect(find.byTooltip('给 阿B 起个名字'), findsOneWidget);

    await tester.ensureVisible(find.byTooltip('给 阿A 起个名字'));
    await tester.pump();
    await tester.tap(find.byTooltip('给 阿A 起个名字'));
    await tester.pump();
    expect(memberEditor('阿A'), findsOneWidget, reason: '点铅笔后那一行才是输入框');

    await tester.enterText(memberEditor('阿A'), '阿A2');
    await tester.pump();
    final save = find.byTooltip('保存这个名字（下一轮生效）');
    await tester.ensureVisible(save);
    await tester.pump();
    await tester.tap(save);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));

    final post = api.posts.single;
    expect(post.path, '/api/commands/set-group-member');
    expect(post.body['openid'], 'OPENID-A', reason: '名字挂在人身上（openid），不是会话上');
    expect(post.body['name'], '阿A2');
    expect(post.body['groupSid'], _qqGroupSid, reason: '档案按群分组：同一个 openid 在不同群里可以不同名');
    expect(post.confirm, 'set-group-member');
  });

  testWidgets('群成员预警豁免：那个人的 chip 亮/暗，点一下就提交 set-warn-exempt（kind=member）', (tester) async {
    final (api, _) = await pump(tester);

    final expand = find.byTooltip('展开群成员（2）');
    await tester.ensureVisible(expand);
    await tester.pump();
    await tester.tap(expand);
    await tester.pump();

    // OPENID-B 在夹具里已豁免、OPENID-A 预警开着——两个 chip 的状态要能区分出来
    expect(find.text('框架预警：已豁免'), findsOneWidget);
    expect(find.text('框架预警：开'), findsOneWidget);

    await tester.ensureVisible(find.text('框架预警：开'));
    await tester.pump();
    await tester.tap(find.text('框架预警：开'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));

    final post = api.posts.single;
    expect(post.path, '/api/commands/set-warn-exempt');
    expect(post.body, {
      'kind': 'member',
      'groupSid': _qqGroupSid,
      'openid': 'OPENID-A',
      'on': true,
    }, reason: '群里只能按人豁免，没有整群那一档');
    expect(post.confirm, 'set-warn-exempt');
  });

  testWidgets('群聊场景开关：软提醒 ↔ 硬拒绝，提交 set-group-scene（立刻生效）', (tester) async {
    final (api, _) = await pump(tester);

    final soft = find.text('软提醒：讲清风险，判断留给她');
    expect(soft, findsOneWidget, reason: '默认是软提醒（安全的那一侧）');

    await tester.ensureVisible(soft);
    await tester.pump();
    await tester.tap(soft);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));

    final post = api.posts.single;
    expect(post.path, '/api/commands/set-group-scene');
    expect(post.body, {'hardRefusal': true});
    expect(post.confirm, 'set-group-scene');
  });

  testWidgets('平台权限那句如实口径仍在「说明」折叠里（不再许"一条不丢"）', (tester) async {
    // 2026-10-04 改准的判据（docs/unread-and-inbox-check.md §4）：非 @ 的群消息进不进信箱，
    // **前半段取决于官方 Bot 的消息权限**（平台推给我们才谈得上进信箱），我们这一侧单方面
    // 承诺不了"一条不丢"。这条测试锁两件事：如实的那半句在，旧的那句不在。
    // 2026-12-14 拆卡之后这段话跟着群聊卡留在本页（它本来就是这条通道的属性）。
    await pump(tester);

    // 展开这一处的「说明」折叠（按 key 找：页面上不止一处「说明」）。
    // 先滚进视口：这一页很长，折叠头在首屏之外时 tap 会打在空处（静默不触发）。
    await tester.ensureVisible(find.byKey(const ValueKey('group-chat-note')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('group-chat-note')));
    await tester.pump(const Duration(milliseconds: 200));
    expect(
      find.textContaining('其余能不能收到取决于官方 Bot 的消息权限——平台推给我们的，照旧进信箱。'),
      findsOneWidget,
      reason: '群里 @ 她/喊名字的进对话流，其余的能不能收到要如实说成平台侧的事',
    );
    expect(find.textContaining('进对话流'), findsOneWidget, reason: '我们真做得到的那半句照旧在');
    expect(find.textContaining('一条不丢'), findsNothing,
        reason: '那是我们侧单方面做不到的一句：官方 Bot 不推给我们，就一条也进不来');
  });
}
