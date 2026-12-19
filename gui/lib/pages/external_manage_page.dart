// 外部会话统一管理页（一级入口「会话管理」，2026-12-14 起也是应用默认首页）。
//
// 它回答的是「外部会话多起来之后，怎么一处管完」：会话 tab 做批量操作
// （框架预警豁免 / 拉黑 / 删除 / 设置身份），关系本 tab 把一份份关系本按最近修改
// 排开、点开就能改。**浏览某条会话的消息记录仍是聊天页的分段视图**——这一页不重做
// 时间线，只做「管」。
//
// 版式：页头（PageHeader）右侧挂 会话/关系本 分段控件 + 刷新；内容区 padding 走
// `kPageBodyPadding`、外层一张 Card。表格不用 DataTable：行是自绘的（可勾选、行尾一颗
// 预警开关与一个菜单），这样一行里的东西才不会为了对齐被挤成两行。字号/间距/圆角只从
// `theme/design_tokens.dart` 的 [Space] / [Shape] / [Type] 与 ThemeData 取——与
// `external_conversations_page.dart` 的行密度同一档。
//
// 数据契约（服务端 2026-12-16；关系本已文件化）：
//   · GET  /api/external-conversations            → { sessions:[...] }，每行有
//     sid/key/name/channel/kind/chatId/peerId/selfIds/unread/blocked/identity/
//     relationshipBook/warnExempt/lastIncomingSeq；**字段缺失不许崩**（后端在演进）。
//   · GET  /api/relationship-books                → { books:[...], errors }，每本有
//     file/kind/target/sessions/identities/fields/totalChars/limit/raw。
//   · 命令：set-contact / set-warn-exempt / external-policy / external-delete /
//     external-identity / relationship-book-save / relationship-book-bind。
//
// 文案一律走 i18n（`s.manageXxx` / 复用的 `s.externalXxx`），页面里不写中文——
// `copy_coverage_test` 钉着这一条。
import 'dart:async';

import 'package:flutter/material.dart';

import '../app.dart';
import '../i18n/app_strings.dart';
import '../i18n/strings_scope.dart';
import '../theme.dart';
import '../theme/design_tokens.dart' show Shape, Space;
import 'page_chrome.dart';
import 'page_kit.dart';

typedef _Json = Map<String, dynamic>;

const String _kConversationsPath = '/api/external-conversations';
const String _kRelationshipsPath = '/api/relationship-books';

/// 从响应里取一个对象数组：见到 `{field: [...]}` 用 field，见到裸数组也认。
/// 元素不是对象就跳过——后端字段在演进，界面不该因为多一行怪东西整页空掉。
List<_Json> _rowsOf(dynamic raw, String field) {
  final value = raw is Map ? raw[field] : null;
  final list = value is List ? value : (raw is List ? raw : const <dynamic>[]);
  return [
    for (final item in list)
      if (item is Map) item.cast<String, dynamic>(),
  ];
}

/// 外部会话统一管理页。
class ExternalManagePage extends StatefulWidget {
  const ExternalManagePage({
    super.key,
    required this.state,
    this.embedded = false,
    this.onBack,
    this.tab = ExternalManageTab.sessions,
  });

  final AppState state;

  /// 嵌在聊天页「外部会话」右栏时不再画自己的页头/切换条；当前看哪一块由左轨入口决定。
  final bool embedded;

  /// 窄窗里管理视图的返回；宽窗左轨一直可见，不需要。
  final VoidCallback? onBack;

  /// 当前视图（会话 / 关系本）。嵌在聊天页时由外层左轨切换，独立页仍可用页头分段控件。
  final ExternalManageTab tab;

  @override
  State<ExternalManagePage> createState() => _ExternalManagePageState();
}

enum ExternalManageTab { sessions, relationships }

enum _RowAction { rename, identity, bindBook, block, unblock, delete }

/// 设置身份对话框的结果：`unlink` 为真只发 `{key, personId: null}`。
class _IdentityResult {
  const _IdentityResult({this.name = '', this.role = 'contact', this.unlink = false});

  final String name;
  final String role;
  final bool unlink;
}

/// 关系本编辑对话框的结果（整张 Markdown 文本）。
typedef _RelationshipText = ({String content});

class _ExternalManagePageState extends State<ExternalManagePage> {
  final TextEditingController _sessionSearch = TextEditingController();
  final TextEditingController _relationSearch = TextEditingController();

  /// 勾选中的会话 key（刷新后自动剔除已经不存在的）。
  final Set<String> _selected = <String>{};

  ExternalManageTab _tab = ExternalManageTab.sessions;
  List<_Json> _sessions = const <_Json>[];
  List<_Json> _relationships = const <_Json>[];
  String? _sessionError;
  String? _relationshipError;
  bool _loadingSessions = true;
  bool _loadingRelationships = true;
  bool _relationshipsLoaded = false;

  /// 有一条命令在飞（行内开关 / 菜单 / 批量 / 对话框保存都会置它）。
  /// 置上时所有写入口都禁用，避免连点两下发两份命令。
  bool _busy = false;

  int _sessionRequest = 0;
  int _relationshipRequest = 0;

  AppStrings get _s => IrmiaStrings.of(context);

  @override
  void initState() {
    super.initState();
    unawaited(_loadSessions());
  }

  @override
  void dispose() {
    _sessionSearch.dispose();
    _relationSearch.dispose();
    super.dispose();
  }

  // ───────────────────────────── 取数 ─────────────────────────────

  Future<void> _loadSessions({bool showLoading = false}) async {
    final request = ++_sessionRequest;
    if (showLoading) {
      setState(() {
        _loadingSessions = true;
        _sessionError = null;
      });
    }
    try {
      final raw = await widget.state.api.get(_kConversationsPath);
      if (!mounted || request != _sessionRequest) return;
      final sessions = _rowsOf(raw, 'sessions');
      setState(() {
        _sessions = sessions;
        _loadingSessions = false;
        _sessionError = null;
        final keys = <String>{for (final row in sessions) _keyOf(row)};
        _selected.removeWhere((key) => !keys.contains(key));
      });
    } catch (error) {
      if (!mounted || request != _sessionRequest) return;
      setState(() {
        _loadingSessions = false;
        _sessionError = '$error';
      });
    }
  }

  Future<void> _loadRelationships({bool showLoading = false}) async {
    final request = ++_relationshipRequest;
    if (showLoading) {
      setState(() {
        _loadingRelationships = true;
        _relationshipError = null;
      });
    }
    try {
      final raw = await widget.state.api.get(_kRelationshipsPath);
      if (!mounted || request != _relationshipRequest) return;
      final errors = raw is Map && raw['errors'] is List
          ? (raw['errors'] as List).map((item) => '$item').toList()
          : const <String>[];
      setState(() {
      _relationships = _rowsOf(raw, 'books');
        _loadingRelationships = false;
        _relationshipsLoaded = true;
        _relationshipError = errors.isEmpty ? null : _s.manageLoadFailed(errors.first);
      });
    } catch (error) {
      if (!mounted || request != _relationshipRequest) return;
      setState(() {
        _loadingRelationships = false;
        _relationshipError = '$error';
      });
    }
  }

  /// 任何一条写命令落地后都走这里：会话与关系本都可能被它改到
  /// （认人会换关系本的 scope、改关系本会更新总表的读数）。
  Future<void> _reloadAfterChange() async {
    await _loadSessions();
    if (_relationshipsLoaded) await _loadRelationships();
  }

  Future<void> _refresh() async {
    if (_tab == ExternalManageTab.sessions) {
      await _loadSessions();
    } else {
      await _loadRelationships();
    }
  }

  void _selectTab(ExternalManageTab tab) {
    if (_tab == tab) return;
    setState(() => _tab = tab);
    if (tab == ExternalManageTab.relationships && !_relationshipsLoaded) {
      unawaited(_loadRelationships(showLoading: true));
    }
  }

  // ───────────────────────────── 字段读取（缺字段不崩） ─────────────────────────────

  String _str(_Json row, String field) {
    final value = row[field];
    if (value == null) return '';
    return value is String ? value : '$value';
  }

  String? _optStr(_Json row, String field) {
    final value = _str(row, field).trim();
    return value.isEmpty ? null : value;
  }

  int _int(_Json row, String field) => _intOf(row[field]);

  int _intOf(dynamic value, {int fallback = 0}) {
    if (value is num) return value.toInt();
    if (value is String) return int.tryParse(value) ?? fallback;
    return fallback;
  }

  bool _bool(_Json row, String field) {
    final value = row[field];
    if (value is bool) return value;
    if (value is num) return value != 0;
    if (value is String) return value == 'true';
    return false;
  }

  /// 会话的稳定标识：契约里是 `key`；老服务端/缺字段时退到 sid、chatId。
  String _keyOf(_Json row) =>
      _optStr(row, 'key') ?? _optStr(row, 'sid') ?? _optStr(row, 'chatId') ?? '';

  String _sidOf(_Json row) => _optStr(row, 'sid') ?? _keyOf(row);

  List<String> _selfIdsOf(_Json row) {
    final raw = row['selfIds'];
    return raw is List
        ? [
            for (final id in raw)
              if (id is String && id.trim().isNotEmpty) id,
          ]
        : const <String>[];
  }

  /// 只有单聊能按会话关框架预警（服务端只认 `kind:'session'` 的 c2c sid）。
  bool _isPrivate(_Json row) {
    final kind = _str(row, 'kind');
    if (kind.isNotEmpty) return kind == 'c2c';
    return _sidOf(row).contains(':c2c:');
  }

  /// 身份：`identity` 是服务端 Binding（personId/name/role）。
  /// 也容忍它是一串角色名（后端要是换形状，界面照样画得出标签）。
  ({String? personId, String? role, String? name})? _identityOf(_Json row) {
    final value = row['identity'];
    if (value is Map) {
      final personId = value['personId'];
      final role = value['role'];
      final name = value['name'];
      final boundPerson = personId is String && personId.trim().isNotEmpty
          ? personId.trim()
          : null;
      final roleText = role is String && role.trim().isNotEmpty ? role.trim() : null;
      final nameText = name is String && name.trim().isNotEmpty ? name.trim() : null;
      if (boundPerson == null && roleText == null) return null;
      return (personId: boundPerson, role: roleText, name: nameText);
    }
    if (value is String && value.trim().isNotEmpty) {
      return (personId: null, role: value.trim(), name: null);
    }
    return null;
  }

  /// 「关系本状态」：服务端给 null（没有）或文件关系本投影 `relationshipBook`。
  bool _hasNotebook(_Json row) {
    final fileBook = row['relationshipBook'];
    if (fileBook is Map) return true;
    if (fileBook is String) return fileBook.trim().isNotEmpty;
    return false;
  }

  String _channelLabel(_Json row) {
    final channel = _str(row, 'channel');
    return switch (channel) {
      'qq-official' || 'qq' => _s.externalQqOfficialBot,
      'onebot' => 'OneBot 11',
      _ => channel,
    };
  }

  String _kindLabel(_Json row) {
    final kind = _str(row, 'kind');
    if (kind.isEmpty) return '';
    if (kind == 'group') return _s.manageKind(true);
    return _s.manageKind(false);
  }

  String? _roleLabel(String? role) => switch (role) {
    'owner' => _s.manageRoleOwner,
    'trusted' => _s.manageRoleTrusted,
    'contact' => _s.manageRoleContact,
    _ => null,
  };

  String? _relationshipKindLabel(_Json row) {
    final kind = _str(row, 'kind');
    return switch (kind) {
      'person' => _s.manageRelKindPerson,
      'group' => _s.manageKind(true),
      'conversation' || 'session' => _s.manageRelKindConversation,
      _ => kind.isEmpty ? null : kind,
    };
  }

  static String? _textOf(dynamic value) => value is String ? value : null;

  static String _formatUpdatedAt(String? raw) {
    if (raw == null || raw.trim().isEmpty) return '';
    final parsed = DateTime.tryParse(raw)?.toLocal();
    if (parsed == null) return raw;
    String two(int value) => value.toString().padLeft(2, '0');
    return '${two(parsed.month)}-${two(parsed.day)} ${two(parsed.hour)}:${two(parsed.minute)}';
  }

  // ───────────────────────────── 页面骨架 ─────────────────────────────

  @override
  void didUpdateWidget(covariant ExternalManagePage oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.tab == widget.tab) return;
    if (widget.tab == ExternalManageTab.relationships && !_relationshipsLoaded) {
      unawaited(_loadRelationships(showLoading: true));
    }
  }

  @override
  Widget build(BuildContext context) {
    final s = _s;
    final tab = widget.embedded ? widget.tab : _tab;
    final body = tab == ExternalManageTab.sessions
        ? _sessionsView(s)
        : _relationshipsView(s);
    if (widget.embedded) {
      final content = widget.onBack == null
          ? body
          : Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Align(
                  alignment: Alignment.centerLeft,
                  child: IconButton(
                    visualDensity: VisualDensity.compact,
                    icon: const Icon(Icons.arrow_back_rounded, size: 20),
                    onPressed: widget.onBack,
                  ),
                ),
                Expanded(child: body),
              ],
            );
      return content;
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        PageHeader(
          title: s.navExternalManage,
          subtitle: s.manageSubtitle,
          action: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              SegmentedButton<ExternalManageTab>(
                showSelectedIcon: false,
                segments: [
                  ButtonSegment<ExternalManageTab>(
                    value: ExternalManageTab.sessions,
                    label: Text(s.manageTabSessions),
                  ),
                  ButtonSegment<ExternalManageTab>(
                    value: ExternalManageTab.relationships,
                    label: Text(s.manageTabRelationships),
                  ),
                ],
                selected: <ExternalManageTab>{_tab},
                onSelectionChanged: (selection) => _selectTab(selection.first),
              ),
              const SizedBox(width: Space.x2),
              IconButton(
                tooltip: s.extRefresh,
                onPressed: _busy ? null : () => unawaited(_refresh()),
                icon: const Icon(Icons.refresh_rounded),
              ),
            ],
          ),
        ),
        Expanded(
          child: Padding(
            padding: kPageBodyPadding,
            child: Card(clipBehavior: Clip.antiAlias, child: body),
          ),
        ),
      ],
    );
  }

  // ───────────────────────────── 会话 tab ─────────────────────────────

  Widget _sessionsView(AppStrings s) {
    final scheme = Theme.of(context).colorScheme;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        _sessionsToolbar(s),
        Divider(height: Shape.hairline, color: scheme.outlineVariant),
        if (_sessionError != null && _sessions.isNotEmpty)
          _errorStrip(scheme, _sessionError!),
        Expanded(child: _sessionsBody(s, scheme)),
      ],
    );
  }

  Widget _sessionsToolbar(AppStrings s) {
    final scheme = Theme.of(context).colorScheme;
    final enabled = _selected.isNotEmpty && !_busy;
    final rows = _selectedRows;
    final allBlocked = rows.isNotEmpty && rows.every((row) => _bool(row, 'blocked'));
    return Padding(
      // 左 0：搜索框自己带 12 的左边距（与下一行的行首对齐），右侧留 12 给工具条。
      padding: const EdgeInsets.fromLTRB(0, Space.x2, Space.x3, Space.x2),
      child: Row(
        children: [
          SizedBox(
            width: kRailWidth,
            child: RailSearchField(
              key: const ValueKey('external-manage-session-search'),
              controller: _sessionSearch,
              hint: s.manageSearchSessions,
              clearTooltip: s.schedClearSearch,
              onChanged: (_) => setState(() {}),
              onClear: () {
                _sessionSearch.clear();
                setState(() {});
              },
            ),
          ),
          const SizedBox(width: Space.x2),
          Text(
            s.manageSelected(_selected.length),
            style: Theme.of(context).textTheme.bodySmall?.copyWith(
              color: scheme.onSurfaceVariant,
            ),
          ),
          // 批量动作靠右；窄窗里在剩余宽内换行，不藏起最后一个动作。
          Expanded(
            child: Align(
              alignment: Alignment.centerRight,
              child: Wrap(
                alignment: WrapAlignment.end,
                crossAxisAlignment: WrapCrossAlignment.center,
                spacing: Space.x1,
                children: [
                  _batchWarnMenu(s, enabled),
                  _batchButton(
                    allBlocked ? s.externalUnblock : s.manageBlock,
                    allBlocked ? Icons.lock_open_rounded : Icons.block_outlined,
                    enabled ? () => unawaited(_batchBlock(!allBlocked)) : null,
                  ),
                  _batchButton(
                    s.manageSetIdentity,
                    Icons.badge_outlined,
                    enabled ? () => unawaited(_batchIdentity()) : null,
                  ),
                  _batchButton(
                    s.manageDelete,
                    Icons.delete_outline_rounded,
                    enabled ? () => unawaited(_deleteRows(_selectedRows)) : null,
                    danger: true,
                  ),
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _batchWarnMenu(AppStrings s, bool enabled) {
    final scheme = Theme.of(context).colorScheme;
    return Opacity(
      opacity: enabled ? 1 : .38,
      child: PopupMenuButton<bool>(
        key: const ValueKey('external-manage-batch-warn'),
        enabled: enabled,
        tooltip: s.manageWarnExempt,
        onSelected: (on) => unawaited(_batchWarn(on)),
        itemBuilder: (context) => [
          PopupMenuItem<bool>(value: true, child: Text(s.manageWarnOn)),
          PopupMenuItem<bool>(value: false, child: Text(s.manageWarnOff)),
        ],
        child: Padding(
          padding: const EdgeInsets.symmetric(
            horizontal: Space.x2,
            vertical: Space.x1,
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(
                Icons.notifications_active_outlined,
                size: 16,
                color: scheme.primary,
              ),
              const SizedBox(width: Space.x1),
              Text(
                s.manageWarnExempt,
                style: TextStyle(fontSize: 13, color: scheme.primary),
              ),
              Icon(
                Icons.arrow_drop_down_rounded,
                size: 18,
                color: scheme.primary,
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _batchButton(
    String label,
    IconData icon,
    VoidCallback? onPressed, {
    bool danger = false,
  }) {
    final scheme = Theme.of(context).colorScheme;
    return TextButton.icon(
      style: TextButton.styleFrom(
        minimumSize: const Size(0, 34),
        padding: const EdgeInsets.symmetric(horizontal: Space.x2),
        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
        visualDensity: VisualDensity.compact,
        foregroundColor: danger ? scheme.error : null,
      ),
      onPressed: onPressed,
      icon: Icon(icon, size: 16),
      label: Text(label),
    );
  }

  Widget _sessionsBody(AppStrings s, ColorScheme scheme) {
    if (_loadingSessions && _sessions.isEmpty) {
      return PageEmptyState(icon: Icons.hourglass_empty_rounded, text: s.loading);
    }
    if (_sessionError != null && _sessions.isEmpty) {
      return PageEmptyState(
        icon: Icons.cloud_off_outlined,
        text: _sessionError!,
        retryLabel: s.retry,
        onRetry: () => unawaited(_loadSessions(showLoading: true)),
      );
    }
    final query = _sessionSearch.text.trim().toLowerCase();
    final rows = <_Json>[
      for (final row in _sessions)
        if (_sessionMatches(row, query)) row,
    ];
    if (rows.isEmpty) {
      if (query.isNotEmpty) {
        return PageEmptyState(
          icon: Icons.search_off_rounded,
          text: s.manageNoMatch,
        );
      }
      return PageEmptyState(icon: Icons.forum_outlined, text: s.externalNoConversations);
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        _sessionsHeader(s, scheme),
        Expanded(
          child: ListView.builder(
            padding: const EdgeInsets.fromLTRB(
              Space.x2,
              0,
              Space.x2,
              Space.x3,
            ),
            itemCount: rows.length,
            itemBuilder: (context, index) =>
                _sessionRow(s, scheme, rows[index]),
          ),
        ),
      ],
    );
  }

  /// 表头只在视觉上对齐；行内右侧四列宽度与这里保持同一档。
  Widget _sessionsHeader(AppStrings s, ColorScheme scheme) {
    final style = TextStyle(
      fontSize: 11.5,
      height: 1.5,
      fontWeight: FontWeight.w500,
      letterSpacing: .2,
      color: scheme.onSurfaceVariant,
    );
    return Padding(
      padding: const EdgeInsets.fromLTRB(
        Space.x2 + 28,
        Space.x1,
        Space.x2,
        0,
      ),
      child: Row(
        children: [
          Expanded(child: Text(s.manageSessionColumn, style: style)),
          SizedBox(
            width: 64,
            child: Text(s.manageWarnExempt, style: style),
          ),
          SizedBox(
            width: 68,
            child: Text(s.manageNotebookColumn, style: style),
          ),
          const SizedBox(width: 40),
        ],
      ),
    );
  }

  bool _sessionMatches(_Json row, String query) {
    if (query.isEmpty) return true;
    final haystack = [
      _str(row, 'name'),
      _str(row, 'channel'),
      _str(row, 'kind'),
      _str(row, 'peerId'),
      _str(row, 'chatId'),
      _keyOf(row),
      _sidOf(row),
      ..._selfIdsOf(row),
    ].join(' ').toLowerCase();
    return haystack.contains(query);
  }

  Widget _sessionRow(AppStrings s, ColorScheme scheme, _Json row) {
    final key = _keyOf(row);
    final selected = _selected.contains(key);
    final identity = _identityOf(row);
    final role = _roleLabel(identity?.role);
    final blocked = _bool(row, 'blocked');
    final unread = _bool(row, 'unread');
    final name = _optStr(row, 'name') ?? s.manageUnnamed;
    final meta = [
      _channelLabel(row),
      _kindLabel(row),
    ].where((part) => part.isNotEmpty).join(' · ');
    final canExempt = _isPrivate(row);
    return Padding(
      padding: const EdgeInsets.only(bottom: 2),
      child: Material(
        color: Colors.transparent,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(IrmiaTheme.radiusCtl),
        ),
        clipBehavior: Clip.antiAlias,
        child: InkWell(
          onTap: key.isEmpty
              ? null
              : () => setState(() {
                  if (selected) {
                    _selected.remove(key);
                  } else {
                    _selected.add(key);
                  }
                }),
          child: Padding(
            padding: const EdgeInsets.symmetric(
              horizontal: Space.x2,
              vertical: Space.x1 + 2,
            ),
            child: Row(
              children: [
                Checkbox(
                  value: selected,
                  onChanged: key.isEmpty
                      ? null
                      : (value) => setState(() {
                          if (value == true) {
                            _selected.add(key);
                          } else {
                            _selected.remove(key);
                          }
                        }),
                  materialTapTargetSize: MaterialTapTargetSize.shrinkWrap,
                  visualDensity: VisualDensity.compact,
                ),
                const SizedBox(width: Space.x1),
                Expanded(
                  child: Row(
                    children: [
                      Flexible(
                        child: Text(
                          name,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            // 13/500 是这套列表行的既有档位（见
                            // external_conversations_page 的会话行），比正文小三档更容易扫。
                            fontSize: 13,
                            height: 1.5,
                            fontWeight: FontWeight.w500,
                            color: scheme.onSurface,
                          ),
                        ),
                      ),
                      if (role != null) ...[
                        const SizedBox(width: Space.x1),
                        _chip(role, scheme.primary),
                      ],
                      if (blocked) ...[
                        const SizedBox(width: Space.x1),
                        _chip(s.externalBlocked, scheme.error),
                      ],
                      const SizedBox(width: Space.x2),
                      // 通道/类型放在名字右边同一行：整行压成一行，列表更紧凑。
                      Flexible(
                        child: Text(
                          meta,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          textAlign: TextAlign.end,
                          style: Theme.of(context).textTheme.bodySmall?.copyWith(
                            color: scheme.onSurfaceVariant,
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
                if (unread)
                  Tooltip(
                    message: s.manageUnread,
                    child: Container(
                      width: 6,
                      height: 6,
                      margin: const EdgeInsets.only(left: Space.x1, right: Space.x2),
                      decoration: BoxDecoration(
                        color: scheme.primary,
                        shape: BoxShape.circle,
                      ),
                    ),
                  ),
                Tooltip(
                  message: canExempt
                      ? s.manageWarnExempt
                      : s.manageWarnSessionOnly,
                  child: _warnToggle(s, row, canExempt),
                ),
                const SizedBox(width: Space.x1),
                Text(
                  s.manageNotebook(_hasNotebook(row)),
                  style: Theme.of(context).textTheme.bodySmall?.copyWith(
                    color: scheme.onSurfaceVariant,
                  ),
                ),
                const SizedBox(width: Space.x1),
                PopupMenuButton<_RowAction>(
                  tooltip: s.manageRowMenu,
                  icon: const Icon(Icons.more_vert_rounded, size: 19),
                  padding: EdgeInsets.zero,
                  onSelected: (action) => unawaited(_runRowAction(row, action)),
                  itemBuilder: (context) => [
                    PopupMenuItem<_RowAction>(
                      key: const ValueKey('external-manage-row-rename'),
                      value: _RowAction.rename,
                      child: Text(s.manageRename),
                    ),
                    // 群聊不能在会话上认人（服务端的 external-identity 只接受私聊），
                    // 所以这条菜单只对单聊出现，避免点进去必失败。
                    if (_isPrivate(row))
                      PopupMenuItem<_RowAction>(
                        key: const ValueKey('external-manage-row-identity'),
                        value: _RowAction.identity,
                        child: Text(s.manageSetIdentity),
                      ),
                    PopupMenuItem<_RowAction>(
                      key: const ValueKey('external-manage-row-bind-book'),
                      value: _RowAction.bindBook,
                      child: Text(s.manageBindBook),
                    ),
                    if (blocked)
                      PopupMenuItem<_RowAction>(
                        key: const ValueKey('external-manage-row-unblock'),
                        value: _RowAction.unblock,
                        child: Text(s.externalUnblock),
                      )
                    else
                      PopupMenuItem<_RowAction>(
                        key: const ValueKey('external-manage-row-block'),
                        value: _RowAction.block,
                        child: Text(s.manageBlock),
                      ),
                    PopupMenuItem<_RowAction>(
                      key: const ValueKey('external-manage-row-delete'),
                      value: _RowAction.delete,
                      child: Text(s.manageDelete),
                    ),
                  ],
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }

  /// 行内的"文字开关"：显示当前状态，点一下切换；群聊不支持按会话关预警，显示破折号。
  Widget _warnToggle(AppStrings s, _Json row, bool canExempt) {
    final scheme = Theme.of(context).colorScheme;
    if (!canExempt) {
      return SizedBox(
        width: 64,
        child: Center(
          child: Text('—', style: TextStyle(color: scheme.onSurfaceVariant)),
        ),
      );
    }
    final on = !_bool(row, 'warnExempt');
    return SizedBox(
      width: 64,
      child: TextButton(
        style: TextButton.styleFrom(
          padding: EdgeInsets.zero,
          minimumSize: const Size(0, 28),
          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
          visualDensity: VisualDensity.compact,
        ),
        onPressed: _busy ? null : () => unawaited(_toggleWarn(row, !on)),
        child: Text(
          on ? s.manageWarnStateOn : s.manageWarnStateOff,
          style: TextStyle(
            fontSize: 12,
            color: on ? scheme.primary : scheme.onSurfaceVariant,
          ),
        ),
      ),
    );
  }

  Widget _chip(String text, Color color) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: Space.x1),
      decoration: BoxDecoration(
        color: color.withValues(alpha: .06),
        borderRadius: Shape.control,
        border: Border.all(color: color.withValues(alpha: .28)),
      ),
      child: Text(
        text,
        style: Theme.of(context).textTheme.labelSmall?.copyWith(color: color),
      ),
    );
  }

  Widget _errorStrip(ColorScheme scheme, String error) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(Space.x4, Space.x2, Space.x4, 0),
      child: Container(
        padding: const EdgeInsets.symmetric(
          horizontal: Space.x3,
          vertical: Space.x2,
        ),
        decoration: BoxDecoration(
          color: scheme.error.withValues(alpha: .05),
          borderRadius: BorderRadius.circular(IrmiaTheme.radiusCtl),
          border: Border.all(color: scheme.error.withValues(alpha: .3)),
        ),
        child: SelectableText(
          error,
          style: TextStyle(fontSize: 12, height: 1.5, color: scheme.error),
        ),
      ),
    );
  }

  // ───────────────────────────── 会话写入 ─────────────────────────────

  List<_Json> get _selectedRows => [
    for (final row in _sessions)
      if (_selected.contains(_keyOf(row))) row,
  ];

  /// 单条命令：成功返回 true；失败把原因上屏并返回 false。失败不改列表。
  Future<bool> _command(Future<dynamic> Function() action) async {
    if (_busy) return false;
    setState(() => _busy = true);
    try {
      await action();
      return true;
    } catch (error) {
      if (mounted) _toast(_s.manageActionFailed('$error'));
      return false;
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  /// 批量命令：对每一行依次发，最后报「成功 N 条，失败 M 条」并刷新。
  /// 逐条发（而不是 Promise.all）是刻意的：服务端每条命令都要走事件日志，
  /// 一条失败不该让其余条目的结果不可知——成功/失败分别数得出来才叫"批量"。
  Future<void> _runBatch(
    List<_Json> rows,
    Future<dynamic> Function(_Json row) send,
  ) async {
    if (_busy || rows.isEmpty) return;
    setState(() => _busy = true);
    var ok = 0;
    var failed = 0;
    for (final row in rows) {
      try {
        await send(row);
        ok += 1;
      } catch (_) {
        failed += 1;
      }
    }
    if (!mounted) return;
    setState(() => _busy = false);
    await _reloadAfterChange();
    if (!mounted) return;
    _toast(_s.manageBatchDone(ok, failed));
  }

  /// 行内开关的语义是「框架预警是否开启」；服务端字段是 warnExempt（豁免），
  /// 所以写命令时要取反，避免界面 ON 反而关掉预警。
  Future<void> _toggleWarn(_Json row, bool warnOn) async {
    final sid = _sidOf(row);
    if (sid.isEmpty) return;
    final ok = await _command(
      () => widget.state.api.post(
        '/api/commands/set-warn-exempt',
        <String, dynamic>{'kind': 'session', 'sid': sid, 'on': !warnOn},
        confirm: 'set-warn-exempt',
      ),
    );
    if (ok) await _reloadAfterChange();
  }

  Future<void> _batchWarn(bool warnOn) async {
    final rows = _selectedRows;
    if (rows.isEmpty) return;
    await _runBatch(
      rows,
      (row) => widget.state.api.post(
        '/api/commands/set-warn-exempt',
        <String, dynamic>{
          'kind': 'session',
          'sid': _sidOf(row),
          'on': !warnOn,
        },
        confirm: 'set-warn-exempt',
      ),
    );
  }

  Future<void> _batchBlock(bool blocked) async {
    final rows = _selectedRows;
    if (rows.isEmpty) return;
    await _runBatch(
      rows,
      (row) => widget.state.api.post(
        '/api/commands/external-policy',
        <String, dynamic>{
          'key': _keyOf(row),
          'values': <String, dynamic>{'blocked': blocked},
        },
      ),
    );
  }

  Future<void> _deleteRows(List<_Json> rows) async {
    if (rows.isEmpty || _busy) return;
    final s = _s;
    final confirmed = await _confirm(
      s.manageDeleteTitle,
      s.manageDeleteBody,
      s.manageDelete,
    );
    if (confirmed != true || !mounted) return;
    await _runBatch(
      rows,
      (row) => widget.state.api.post(
        '/api/commands/external-delete',
        <String, dynamic>{'key': _keyOf(row)},
        confirm: 'external-delete',
      ),
    );
  }

  Future<void> _runRowAction(_Json row, _RowAction action) async {
    switch (action) {
      case _RowAction.rename:
        await _rename(row);
      case _RowAction.identity:
        await _editIdentity(row);
      case _RowAction.bindBook:
        await _bindRelationshipBook(row);
      case _RowAction.block:
        await _setBlocked(row, true);
      case _RowAction.unblock:
        await _setBlocked(row, false);
      case _RowAction.delete:
        await _deleteRows(<_Json>[row]);
    }
  }

  Future<void> _setBlocked(_Json row, bool blocked) async {
    final s = _s;
    if (blocked) {
      final confirmed = await _confirm(
        s.externalBlockThisConversation,
        s.externalSuspendReceivingAndSendingAndRemoveThisContactAddressExistingMessagesAreRetained,
        s.externalBlock,
      );
      if (confirmed != true || !mounted) return;
    }
    final ok = await _command(
      () => widget.state.api.post(
        '/api/commands/external-policy',
        <String, dynamic>{
          'key': _keyOf(row),
          'values': <String, dynamic>{'blocked': blocked},
        },
      ),
    );
    if (ok) await _reloadAfterChange();
  }

  Future<void> _rename(_Json row) async {
    final s = _s;
    final name = await showDialog<String>(
      context: context,
      builder: (context) => _RenameDialog(
        strings: s,
        initialName: _optStr(row, 'name') ?? '',
      ),
    );
    if (name == null || name.isEmpty || !mounted) return;
    final sid = _sidOf(row);
    final ok = await _command(
      () => widget.state.api.post(
        '/api/commands/set-contact',
        <String, dynamic>{'sid': sid, 'name': name},
        confirm: 'set-contact',
      ),
    );
    if (ok) await _reloadAfterChange();
  }

  Future<void> _editIdentity(_Json row) async {
    final result = await _askIdentity(row, batch: false);
    if (result == null || !mounted) return;
    final key = _keyOf(row);
    final bool ok;
    if (result.unlink) {
      ok = await _command(
        () => widget.state.api.post(
          '/api/commands/external-identity',
          <String, dynamic>{'key': key, 'personId': null},
          confirm: 'external-identity',
        ),
      );
    } else {
      final evidence = _int(row, 'lastIncomingSeq');
      ok = await _command(
        () => widget.state.api.post(
          '/api/commands/external-identity',
          <String, dynamic>{
            'key': key,
            'name': result.name,
            'role': result.role,
            if (evidence > 0) 'evidenceSeq': evidence,
          },
          confirm: 'external-identity',
        ),
      );
    }
    if (ok) await _reloadAfterChange();
  }

  /// 把一个会话绑定到已有关系本；服务端会把同一 sid/identity 从旧关系本移出，
  /// 旧本被移空且无正文时自动删除（详见 `RelationshipBookStore.bindConversation`）。
  Future<void> _bindRelationshipBook(_Json row) async {
    final s = _s;
    final expectedKind = _isPrivate(row) ? 'person' : 'group';
    List<_Json> books;
    try {
      final raw = await widget.state.api.get(_kRelationshipsPath);
      books = _rowsOf(raw, 'books')
          .where((book) => _str(book, 'kind') == expectedKind)
          .toList();
    } catch (error) {
      if (mounted) _toast(s.manageLoadFailed('$error'));
      return;
    }
    if (!mounted) return;
    if (books.isEmpty) {
      _toast(s.manageBindBookNone);
      return;
    }
    final current = row['relationshipBook'];
    final currentFileRaw = current is Map ? current['file'] : null;
    final currentFile = currentFileRaw is String && currentFileRaw.trim().isNotEmpty
        ? currentFileRaw.trim()
        : null;
    var selected = currentFile != null && books.any((book) => _str(book, 'file') == currentFile)
        ? currentFile
        : _str(books.first, 'file');
    final chosen = await showDialog<String>(
      context: context,
      builder: (context) => StatefulBuilder(
        builder: (context, setDialogState) => AlertDialog(
          title: Text(s.manageBindBookPick),
          content: SizedBox(
            width: 460,
            child: SingleChildScrollView(
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Padding(
                    padding: const EdgeInsets.only(bottom: Space.x2),
                    child: Text(
                      s.manageBindBookHint,
                      style: Theme.of(context).textTheme.bodySmall?.copyWith(
                        color: Theme.of(context).colorScheme.onSurfaceVariant,
                      ),
                    ),
                  ),
                  for (final book in books)
                    ListTile(
                      key: ValueKey(
                        'external-manage-bind-option-${_str(book, 'file')}',
                      ),
                      dense: true,
                      contentPadding: EdgeInsets.zero,
                      leading: Icon(
                        selected == _str(book, 'file')
                            ? Icons.radio_button_checked_rounded
                            : Icons.radio_button_unchecked_rounded,
                      ),
                      title: Text(
                        _optStr(book, 'target') ?? _str(book, 'file'),
                      ),
                      subtitle: Text(
                        s.manageRelChars(
                          _int(book, 'totalChars'),
                          _int(book, 'limit'),
                        ),
                      ),
                      onTap: () => setDialogState(
                        () => selected = _str(book, 'file'),
                      ),
                    ),
                ],
              ),
            ),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(context),
              child: Text(s.cancel),
            ),
            FilledButton(
              key: const ValueKey('external-manage-bind-confirm'),
              onPressed: () => Navigator.pop(context, selected),
              child: Text(s.manageBindBook),
            ),
          ],
        ),
      ),
    );
    if (chosen == null || chosen.isEmpty || !mounted) return;
    final ok = await _command(
      () => widget.state.api.post(
        '/api/commands/relationship-book-bind',
        <String, dynamic>{'key': _keyOf(row), 'file': chosen},
      ),
    );
    if (ok) {
      _toast(s.externalSaved);
      await _reloadAfterChange();
    }
  }

  Future<void> _batchIdentity() async {
    final rows = _selectedRows;
    if (rows.isEmpty || _busy) return;
    final result = await _askIdentity(rows.first, batch: true);
    if (result == null || result.unlink || !mounted) return;
    await _runBatch(rows, (row) {
      final evidence = _int(row, 'lastIncomingSeq');
      return widget.state.api.post(
        '/api/commands/external-identity',
        <String, dynamic>{
          'key': _keyOf(row),
          'name': result.name,
          'role': result.role,
          if (evidence > 0) 'evidenceSeq': evidence,
        },
        confirm: 'external-identity',
      );
    });
  }

  Future<_IdentityResult?> _askIdentity(_Json row, {required bool batch}) {
    // 批量时从空白开始（要输入的是这批会话共同的新身份），单条时预填当前绑定。
    final identity = batch ? null : _identityOf(row);
    return showDialog<_IdentityResult>(
      context: context,
      builder: (context) => _IdentityDialog(
        strings: _s,
        initialName: identity?.name ?? '',
        initialRole: identity?.role ?? 'contact',
        canUnlink: !batch && identity?.personId != null,
      ),
    );
  }

  Future<bool?> _confirm(String title, String body, String confirmLabel) {
    final s = _s;
    return showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: Text(title),
        content: Text(body),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context, false),
            child: Text(s.cancel),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(context, true),
            child: Text(confirmLabel),
          ),
        ],
      ),
    );
  }

  void _toast(String message) {
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text(message)),
    );
  }

  // ───────────────────────────── 关系本 tab ─────────────────────────────

  Widget _relationshipsView(AppStrings s) {
    final scheme = Theme.of(context).colorScheme;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(0, Space.x2, Space.x3, Space.x2),
          child: SizedBox(
            width: kRailWidth,
            child: RailSearchField(
              key: const ValueKey('external-manage-relationship-search'),
              controller: _relationSearch,
              hint: s.manageSearchRelationships,
              clearTooltip: s.schedClearSearch,
              onChanged: (_) => setState(() {}),
              onClear: () {
                _relationSearch.clear();
                setState(() {});
              },
            ),
          ),
        ),
        Divider(height: Shape.hairline, color: scheme.outlineVariant),
        if (_relationshipError != null && _relationships.isNotEmpty)
          _errorStrip(scheme, _relationshipError!),
        Expanded(child: _relationshipsBody(s, scheme)),
      ],
    );
  }

  Widget _relationshipsBody(AppStrings s, ColorScheme scheme) {
    if (_loadingRelationships && _relationships.isEmpty) {
      return PageEmptyState(icon: Icons.hourglass_empty_rounded, text: s.loading);
    }
    if (_relationshipError != null && _relationships.isEmpty) {
      return PageEmptyState(
        icon: Icons.cloud_off_outlined,
        text: _relationshipError!,
        retryLabel: s.retry,
        onRetry: () => unawaited(_loadRelationships(showLoading: true)),
      );
    }
    final query = _relationSearch.text.trim().toLowerCase();
    final rows = <_Json>[
      for (final row in _relationships)
        if (_relationshipMatches(row, query)) row,
    ];
    if (rows.isEmpty) {
      if (query.isNotEmpty) {
        return PageEmptyState(
          icon: Icons.search_off_rounded,
          text: s.manageNoMatch,
        );
      }
      return PageEmptyState(icon: Icons.menu_book_outlined, text: s.manageRelEmpty);
    }
    return ListView.builder(
      padding: const EdgeInsets.fromLTRB(Space.x2, Space.x2, Space.x2, Space.x3),
      itemCount: rows.length,
      itemBuilder: (context, index) {
        final row = rows[index];
        final name = _optStr(row, 'target') ??
            _optStr(row, 'name') ??
            _optStr(row, 'scope') ??
            _optStr(row, 'key') ??
            s.manageUnnamed;
        final kind = _relationshipKindLabel(row);
        final updatedAt = _formatUpdatedAt(_optStr(row, 'updated'));
        final meta = [
          if (kind != null) kind,
          s.manageRelChars(_int(row, 'totalChars'), _int(row, 'limit')),
          if (updatedAt.isNotEmpty) s.manageRelUpdatedAt(updatedAt),
        ].join(' · ');
        return RailItem(
          icon: _str(row, 'kind') == 'person'
              ? Icons.person_outline_rounded
              : Icons.forum_outlined,
          label: name,
          subtitle: meta,
          // key 为 null 也照旧打开：对话框只读并提示"先绑定人物"，
          // 比"点了没反应"更容易让人知道下一步该做什么。
          onTap: () => unawaited(_openRelationshipEditor(row)),
        );
      },
    );
  }

  bool _relationshipMatches(_Json row, String query) {
    if (query.isEmpty) return true;
    final haystack = [
      _str(row, 'target'),
      _str(row, 'file'),
      _str(row, 'kind'),
      _str(row, 'sessions'),
      _str(row, 'identities'),
    ].join(' ').toLowerCase();
    return haystack.contains(query);
  }

  Future<void> _openRelationshipEditor(_Json row) async {
    final s = _s;
    final file = _optStr(row, 'file');
    final content = _textOf(row['raw']) ?? '';
    final limit = _int(row, 'limit');
    final editable = file != null && file.isNotEmpty;
    final result = await showDialog<_RelationshipText>(
      context: context,
      builder: (context) => _RelationshipEditDialog(
        strings: s,
        content: content,
        limit: limit > 0 ? limit : 300,
        editable: editable,
      ),
    );
    if (result == null || file == null || !mounted) return;
    final ok = await _command(
      () => widget.state.api.post(
        '/api/commands/relationship-book-save',
        <String, dynamic>{'file': file, 'content': result.content},
      ),
    );
    if (ok) {
      _toast(s.externalSaved);
      await _reloadAfterChange();
    }
  }

}

// ───────────────────────────── 对话框 ─────────────────────────────

/// 改名：只改联系人表里的名字（`config.persona.contacts`），不动会话内容。
class _RenameDialog extends StatefulWidget {
  const _RenameDialog({required this.strings, required this.initialName});

  final AppStrings strings;
  final String initialName;

  @override
  State<_RenameDialog> createState() => _RenameDialogState();
}

class _RenameDialogState extends State<_RenameDialog> {
  // 控制器归对话框自己（在 State.dispose 里释放）：调用方不能在 pop 之后立刻
  // dispose——退场动画期间 TextField 还挂着监听。
  late final TextEditingController _name = TextEditingController(
    text: widget.initialName,
  );

  @override
  void dispose() {
    _name.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final s = widget.strings;
    return AlertDialog(
      title: Text(s.manageRename),
      content: TextField(
        key: const ValueKey('external-manage-rename-field'),
        controller: _name,
        autofocus: true,
        maxLength: 80,
        style: const TextStyle(fontSize: 13, height: 1.6),
        onChanged: (_) => setState(() {}),
        decoration: InputDecoration(labelText: s.manageNameLabel),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.pop(context),
          child: Text(s.cancel),
        ),
        FilledButton(
          onPressed: _name.text.trim().isEmpty
              ? null
              : () => Navigator.pop(context, _name.text.trim()),
          child: Text(s.save),
        ),
      ],
    );
  }
}

/// 设置身份：人物名称 + 角色（主人/受信/普通）；已绑定时可解除。
class _IdentityDialog extends StatefulWidget {
  const _IdentityDialog({
    required this.strings,
    required this.initialName,
    required this.initialRole,
    required this.canUnlink,
  });

  final AppStrings strings;
  final String initialName;
  final String initialRole;
  final bool canUnlink;

  @override
  State<_IdentityDialog> createState() => _IdentityDialogState();
}

class _IdentityDialogState extends State<_IdentityDialog> {
  late final TextEditingController _name = TextEditingController(
    text: widget.initialName,
  );
  late String _role = switch (widget.initialRole) {
    'owner' => 'owner',
    'trusted' => 'trusted',
    _ => 'contact',
  };

  @override
  void dispose() {
    _name.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final s = widget.strings;
    final scheme = Theme.of(context).colorScheme;
    final canSave = _name.text.trim().isNotEmpty;
    return AlertDialog(
      title: Text(s.manageSetIdentity),
      content: SizedBox(
        width: 360,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            TextField(
              key: const ValueKey('external-manage-identity-name'),
              controller: _name,
              autofocus: true,
              maxLength: 80,
              style: const TextStyle(fontSize: 13, height: 1.6),
              onChanged: (_) => setState(() {}),
              decoration: InputDecoration(labelText: s.externalPersonName),
            ),
            const SizedBox(height: Space.x2),
            Container(
              height: 40,
              padding: const EdgeInsets.symmetric(horizontal: Space.x2),
              decoration: BoxDecoration(
                color: scheme.surface,
                borderRadius: BorderRadius.circular(IrmiaTheme.radiusCtl),
                border: Border.all(color: scheme.outlineVariant),
              ),
              child: DropdownButtonHideUnderline(
                child: DropdownButton<String>(
                  key: const ValueKey('external-manage-identity-role'),
                  value: _role,
                  isExpanded: true,
                  borderRadius: BorderRadius.circular(IrmiaTheme.radiusCtl),
                  items: [
                    DropdownMenuItem<String>(
                      value: 'owner',
                      child: Text(s.manageRoleOwner),
                    ),
                    DropdownMenuItem<String>(
                      value: 'trusted',
                      child: Text(s.manageRoleTrusted),
                    ),
                    DropdownMenuItem<String>(
                      value: 'contact',
                      child: Text(s.manageRoleContact),
                    ),
                  ],
                  onChanged: (value) {
                    if (value != null) setState(() => _role = value);
                  },
                ),
              ),
            ),
          ],
        ),
      ),
      actions: [
        if (widget.canUnlink)
          TextButton(
            key: const ValueKey('external-manage-identity-unlink'),
            style: TextButton.styleFrom(foregroundColor: scheme.error),
            onPressed: () => Navigator.pop(
              context,
              const _IdentityResult(unlink: true),
            ),
            child: Text(s.externalUnlink),
          ),
        TextButton(
          onPressed: () => Navigator.pop(context),
          child: Text(s.cancel),
        ),
        FilledButton(
          onPressed: canSave
              ? () => Navigator.pop(
                  context,
                  _IdentityResult(name: _name.text.trim(), role: _role),
                )
              : null,
          child: Text(s.save),
        ),
      ],
    );
  }
}

/// 关系本编辑：整张 Markdown（固定字段 + front matter），由服务端做 schema/字数硬校验。
class _RelationshipEditDialog extends StatefulWidget {
  const _RelationshipEditDialog({
    required this.strings,
    required this.content,
    required this.limit,
    required this.editable,
  });

  final AppStrings strings;
  final String content;
  final int limit;
  final bool editable;

  @override
  State<_RelationshipEditDialog> createState() =>
      _RelationshipEditDialogState();
}

class _RelationshipEditDialogState extends State<_RelationshipEditDialog> {
  late final TextEditingController _content = TextEditingController(
    text: widget.content,
  );

  @override
  void dispose() {
    _content.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final s = widget.strings;
    return AlertDialog(
      title: Text(s.manageRelEditTitle),
      content: SizedBox(
        width: 640,
        child: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              if (!widget.editable)
                Padding(
                  padding: const EdgeInsets.only(bottom: Space.x2),
                  child: Text(
                    s.manageRelUnbound,
                    style: TextStyle(fontSize: 12, height: 1.5),
                  ),
                ),
              TextField(
                key: const ValueKey('external-manage-relationship-content-field'),
                controller: _content,
                enabled: widget.editable,
                minLines: 12,
                maxLines: 24,
                style: const TextStyle(fontSize: 12.5, height: 1.55, fontFamily: 'monospace'),
                decoration: InputDecoration(
                  labelText: s.externalRelationshipNotes,
                ),
              ),
            ],
          ),
        ),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.pop(context),
          child: Text(s.cancel),
        ),
        FilledButton(
          onPressed: widget.editable
              ? () => Navigator.pop<_RelationshipText>(
                  context,
                  (content: _content.text),
                )
              : null,
          child: Text(s.save),
        ),
      ],
    );
  }
}
