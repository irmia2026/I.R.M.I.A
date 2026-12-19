import 'dart:async';

import 'package:flutter/material.dart';

import '../app.dart';
import '../markdown.dart';
import '../i18n/app_strings.dart';
import '../i18n/strings_scope.dart';
import '../theme.dart';
import '../theme/design_tokens.dart' show Shape, Space;
import 'page_chrome.dart';
import 'page_kit.dart';
import 'external_manage_page.dart';

typedef _Json = Map<String, dynamic>;

List<_Json> _rows(dynamic raw) =>
    raw is List ? raw.whereType<_Json>().toList() : [];

class ExternalConversationsPage extends StatefulWidget {
  const ExternalConversationsPage({
    super.key,
    required this.state,
    this.embedded = false,
  });

  final AppState state;

  /// 嵌进聊天页时不再画自己的页头（页头与「本地流 / 外部会话」分段控件由聊天页给）。
  final bool embedded;

  @override
  State<ExternalConversationsPage> createState() =>
      _ExternalConversationsPageState();
}

class _ExternalConversationsPageState extends State<ExternalConversationsPage> {
  final _search = TextEditingController();
  final _scroll = ScrollController();
  final _expanded = <String>{};
  final _name = TextEditingController();
  List<_Json> _sessions = [];
  List<_Json> _messages = [];
  _Json? _details;
  String? _selected;
  String? _error;
  String? _existingPerson;
  String _role = 'contact';
  bool _settings = false;
  bool _narrowThread = false;
  /// 左轨最顶上的「会话管理」被选中。
  bool _manageView = false;

  /// 管理视图当前是关系本（false = 会话表）。
  bool _manageRelationships = false;
  bool _loading = true;
  bool _saving = false;
  bool _loadingEarlier = false;
  bool _hasEarlier = false;
  int _tail = 0;
  int _request = 0;
  Timer? _poll;
  bool _polling = false;
  Map<String, dynamic> _policy = {};

  String get _base => '/api/external-conversations';
  AppStrings get _s => IrmiaStrings.of(context);

  @override
  void initState() {
    super.initState();
    _manageView = widget.embedded;
    unawaited(_loadList(initial: true));
    _poll = Timer.periodic(
      const Duration(seconds: 5),
      (_) => unawaited(_refresh()),
    );
  }

  @override
  void dispose() {
    _poll?.cancel();
    _search.dispose();
    _scroll.dispose();
    _name.dispose();
    super.dispose();
  }

  String _url(
    String action,
    String key, [
    Map<String, String> extras = const {},
  ]) => Uri(
    path: '$_base/$action',
    queryParameters: {'key': key, ...extras},
  ).toString();

  Future<void> _loadList({bool initial = false}) async {
    try {
      final data = await widget.state.api.get(_base) as _Json;
      if (!mounted) return;
      final sessions = _rows(data['sessions']);
      setState(() {
        _sessions = sessions;
        if (initial && sessions.isNotEmpty) {
          _expanded.add(
            sessions.first['blocked'] == true
                ? 'blocked'
                : sessions.first['channel'] as String,
          );
        }
        _loading = false;
      });
      if (initial && sessions.isNotEmpty && _selected == null && !_manageView) {
        await _select(sessions.first['key'] as String, openCompact: false);
      }
    } catch (error) {
      if (mounted) {
        setState(() {
          _error = '$error';
          _loading = false;
        });
      }
    }
  }

  Future<void> _refresh() async {
    if (!mounted || _polling || _saving) return;
    _polling = true;
    try {
      await _loadList();
      final key = _selected;
      final generation = _request;
      if (key == null || _tail == 0 || _settings) return;
      final atBottom = !_scroll.hasClients || _scroll.position.extentAfter < 48;
      final page =
          await widget.state.api.get(_url('timeline', key, {'after': '$_tail'}))
              as _Json;
      if (!mounted || generation != _request || _settings) return;
      final added = _rows(page['messages']);
      _tail = page['scannedThrough'] as int? ?? _tail;
      if (added.isEmpty) return;
      setState(() => _messages = [..._messages, ...added]);
      if (atBottom) {
        _jumpBottom();
        if (_narrowThread) await _markRead(key);
      }
    } catch (error) {
      if (mounted) setState(() => _error = '$error');
    } finally {
      _polling = false;
    }
  }

  Future<void> _select(String key, {bool openCompact = true}) async {
    final generation = ++_request;
    setState(() {
      _selected = key;
      _manageView = false;
      _narrowThread = openCompact;
      _settings = false;
      _details = null;
      _messages = [];
      _tail = 0;
      _hasEarlier = false;
      _loadingEarlier = false;
      _error = null;
    });
    try {
      final page = await widget.state.api.get(_url('timeline', key)) as _Json;
      if (!mounted || generation != _request) return;
      setState(() {
        _messages = _rows(page['messages']);
        _tail = page['scannedThrough'] as int? ?? 0;
        _hasEarlier = page['hasMore'] == true;
      });
      _jumpBottom();
      if (openCompact) await _markRead(key);
    } catch (error) {
      if (mounted && generation == _request) setState(() => _error = '$error');
    }
  }

  void _jumpBottom() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted && _scroll.hasClients) {
        _scroll.jumpTo(_scroll.position.maxScrollExtent);
      }
    });
  }

  Future<void> _markRead(String key) async {
    final seqs = _messages
        .where((row) => row['direction'] == 'incoming')
        .map((row) => row['seq']);
    if (seqs.isEmpty || _selected != key) return;
    final readThrough = seqs.last;
    await widget.state.api.post('/api/commands/external-read', {
      'key': key,
      'throughSeq': readThrough,
    });
    if (!mounted || _selected != key) return;
    setState(() {
      for (final session in _sessions) {
        if (session['key'] == key &&
            (session['lastIncomingSeq'] as int? ?? 0) <= (readThrough as int)) {
          session['unread'] = false;
        }
      }
    });
  }

  Future<void> _earlier() async {
    final key = _selected;
    if (key == null || _messages.isEmpty || _loadingEarlier) return;
    final generation = _request;
    setState(() => _loadingEarlier = true);
    try {
      final page =
          await widget.state.api.get(
                _url('timeline', key, {'before': '${_messages.first['seq']}'}),
              )
              as _Json;
      if (!mounted || generation != _request) return;
      final oldExtent = _scroll.hasClients
          ? _scroll.position.maxScrollExtent
          : 0.0;
      final oldOffset = _scroll.hasClients ? _scroll.offset : 0.0;
      setState(() {
        _messages = [..._rows(page['messages']), ..._messages];
        _hasEarlier = page['hasMore'] == true;
      });
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!mounted || generation != _request || !_scroll.hasClients) return;
        _scroll.jumpTo(
          (oldOffset + _scroll.position.maxScrollExtent - oldExtent)
              .clamp(0, _scroll.position.maxScrollExtent)
              .toDouble(),
        );
      });
    } catch (error) {
      if (mounted && generation == _request) setState(() => _error = '$error');
    } finally {
      if (mounted && generation == _request) {
        setState(() => _loadingEarlier = false);
      }
    }
  }

  Future<void> _showSettings({String? savedPanel}) async {
    final key = _selected;
    if (key == null) return;
    final generation = _request;
    setState(() {
      _settings = true;
      if (savedPanel == null) _details = null;
      _error = null;
    });
    try {
      final data = await widget.state.api.get(_url('details', key)) as _Json;
      if (!mounted || !_settings || generation != _request) return;
      final identity = data['identity'] as _Json?;
      setState(() {
        _details = data;
        if (savedPanel == null || savedPanel == 'policy') {
          _policy = Map<String, dynamic>.from(
            data['policy']?['overrides'] as Map? ?? const {},
          );
        }
        if (savedPanel == null || savedPanel == 'identity') {
          _existingPerson = identity?['personId'] as String?;
          _role = identity?['role'] as String? ?? 'contact';
          _name.text = identity?['name'] as String? ?? '';
        }
      });
    } catch (error) {
      if (mounted && generation == _request) setState(() => _error = '$error');
    }
  }

  Future<void> _source(_Json source) async {
    final key = source['key'] as String;
    final before = (source['seq'] as int) + 1;
    final generation = ++_request;
    setState(() {
      _selected = key;
      _narrowThread = true;
      _settings = false;
      _tail = 0;
      _messages = [];
    });
    try {
      final page =
          await widget.state.api.get(
                _url('timeline', key, {'before': '$before'}),
              )
              as _Json;
      if (!mounted || generation != _request) return;
      setState(() {
        _messages = _rows(page['messages']);
        _tail = page['scannedThrough'] as int? ?? 0;
        _hasEarlier = page['hasMore'] == true;
      });
      _jumpBottom();
    } catch (error) {
      if (mounted && generation == _request) {
        setState(() => _error = '$error');
      }
    }
  }

  String? _imagePath(_Json message, _Json attachment) {
    final id = attachment['stickerId'];
    if (id is String) return '/api/stickers/${Uri.encodeComponent(id)}/image';
    final key = _selected;
    if (key == null || attachment['previewIndex'] is! int) return null;
    return _url('preview', key, {
      'seq': '${message['seq']}',
      'index': '${attachment['previewIndex']}',
      'format': 'image',
    });
  }

  Widget _image(
    String path, {
    required String label,
    required int edge,
    Key? key,
  }) {
    final api = widget.state.api;
    final token = api.token;
    return Image.network(
      '${api.baseUrl}$path',
      key: key,
      headers: token == null ? null : {'Authorization': 'Bearer $token'},
      cacheWidth: edge,
      fit: BoxFit.contain,
      semanticLabel: label,
      errorBuilder: (context, error, stack) => Center(
        child: Tooltip(
          message: label,
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              const Icon(Icons.broken_image_outlined, size: 19),
              const SizedBox(height: 4),
              Text(
                _s.externalImageUnavailable,
                style: Theme.of(context).textTheme.bodySmall,
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _attachment(_Json message, _Json attachment) {
    final path = _imagePath(message, attachment);
    if (path == null) {
      return Text(
        '📎 ${attachment['name'] ?? attachment['type'] ?? _s.externalAttachment}',
      );
    }
    final sticker = attachment['stickerId'] is String;
    final label = sticker
        ? _s.stickerTitle
        : attachment['name'] as String? ?? _s.externalAttachment;
    return Semantics(
      button: true,
      child: InkWell(
        borderRadius: BorderRadius.circular(IrmiaTheme.radiusCtl),
        onTap: () => showDialog<void>(
          context: context,
          builder: (context) => Dialog(
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 680, maxHeight: 540),
              child: InteractiveViewer(
                child: _image(path, label: label, edge: 1000),
              ),
            ),
          ),
        ),
        child: ClipRRect(
          borderRadius: BorderRadius.circular(IrmiaTheme.radiusCtl),
          child: sticker
              ? SizedBox(
                  width: 112,
                  height: 112,
                  child: _image(
                    path,
                    label: label,
                    edge: 224,
                    key: ValueKey(path),
                  ),
                )
              : ConstrainedBox(
                  constraints: const BoxConstraints(
                    minWidth: 160,
                    minHeight: 100,
                    maxWidth: 220,
                    maxHeight: 300,
                  ),
                  child: _image(
                    path,
                    label: label,
                    edge: 520,
                    key: ValueKey(path),
                  ),
                ),
        ),
      ),
    );
  }

  Future<void> _command(
    String command,
    _Json values, {
    String? confirm,
    bool reloadSettings = true,
  }) async {
    final key = _selected;
    if (key == null || _saving) return;
    setState(() {
      _saving = true;
      _error = null;
    });
    try {
      await widget.state.api.post('/api/commands/external-$command', {
        'key': key,
        ...values,
      }, confirm: confirm);
      if (!mounted || _selected != key) return;
      if (reloadSettings && _settings) await _showSettings(savedPanel: command);
      await _loadList();
      if (mounted) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text(_s.externalSaved)));
      }
    } catch (error) {
      if (mounted && _selected == key) setState(() => _error = '$error');
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  Future<void> _block(bool currentlyBlocked) async {
    if (!currentlyBlocked) {
      final confirmed = await showDialog<bool>(
        context: context,
        builder: (context) => AlertDialog(
          title: Text(_s.externalBlockThisConversation),
          content: Text(
            _s.externalSuspendReceivingAndSendingAndRemoveThisContactAddressExistingMessagesAreRetained,
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(context, false),
              child: Text(_s.cancel),
            ),
            FilledButton(
              onPressed: () => Navigator.pop(context, true),
              child: Text(_s.externalBlock),
            ),
          ],
        ),
      );
      if (confirmed != true || !mounted) return;
    }
    final channel = _current?['channel'] as String?;
    setState(
      () =>
          _expanded.add(currentlyBlocked ? (channel ?? 'blocked') : 'blocked'),
    );
    await _command('policy', {
      'values': {'blocked': !currentlyBlocked},
    }, reloadSettings: false);
  }

  _Json? get _current {
    for (final row in _sessions) {
      if (row['key'] == _selected) return row;
    }
    return null;
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    if (widget.embedded) {
      return Padding(
        padding: const EdgeInsets.fromLTRB(26, 12, 26, 21),
        child: _shell(scheme),
      );
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        PageHeader(
          title: _s.navExternalConversations,
          subtitle:
              _s.externalBrowseAndManageConversationsFromConnectedAdapters,
          action: IconButton(
            tooltip: _s.extRefresh,
            onPressed: _refresh,
            icon: const Icon(Icons.refresh_rounded),
          ),
        ),
        Expanded(
          child: Padding(
            padding: const EdgeInsets.fromLTRB(26, 16, 26, 21),
            child: _shell(scheme),
          ),
        ),
      ],
    );
  }

  Widget _shell(ColorScheme scheme) {
    return Card(
      clipBehavior: Clip.antiAlias,
      child: LayoutBuilder(
        builder: (context, bounds) {
          if (_loading) {
            return const Center(child: CircularProgressIndicator());
          }
          final narrow = bounds.maxWidth < 640;
          if (narrow) {
            return _narrowThread || _manageView
                ? _detail(scheme, narrow: true)
                : _rail(scheme);
          }
          return Row(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              SizedBox(width: _kRailWidth, child: _rail(scheme)),
              VerticalDivider(
                width: Shape.hairline,
                color: scheme.outlineVariant,
              ),
              Expanded(child: _detail(scheme)),
            ],
          );
        },
      ),
    );
  }

  // ──────────────────────────────── 左侧会话轨 ────────────────────────────────

  /// 左轨最顶上的管理入口（用户 2026-12-14 指定位置）：会话管理与关系本各占一行，
  /// 与下面会话行同高，不另做一层工具条。
  Widget _manageEntry(ColorScheme scheme, {required bool relationships}) {
    final selected =
        _manageView && _manageRelationships == relationships;
    return Padding(
      padding: const EdgeInsets.fromLTRB(Space.x2, 0, Space.x2, Space.x1),
      child: RailItem(
        key: ValueKey(
          relationships
              ? 'external-manage-relationships-entry'
              : 'external-manage-sessions-entry',
        ),
        icon: relationships
            ? Icons.menu_book_outlined
            : Icons.space_dashboard_outlined,
        label: relationships
            ? _s.manageTabRelationships
            : _s.navExternalManage,
        subtitle: relationships
            ? _s.manageRelationshipEntryHint
            : _s.manageEntryHint,
        selected: selected,
        onTap: () => _openManage(relationships: relationships),
      ),
    );
  }

  void _openManage({required bool relationships}) {
    setState(() {
      _manageView = true;
      _manageRelationships = relationships;
      _settings = false;
      _narrowThread = true;
    });
  }

  Widget _rail(ColorScheme scheme) {
    final query = _search.text.trim().toLowerCase();
    final groups = <String, List<_Json>>{};
    for (final row in _sessions) {
      if (!'${row['name']} ${row['channel']}'.toLowerCase().contains(query)) {
        continue;
      }
      (groups[row['blocked'] == true ? 'blocked' : row['channel'] as String] ??=
              [])
          .add(row);
    }
    final entries = groups.entries.toList()
      ..sort(
        (a, b) => a.key == 'blocked'
            ? 1
            : b.key == 'blocked'
            ? -1
            : 0,
      );
    return ColoredBox(
      color: scheme.surfaceContainerLow,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(
              Space.x3,
              Space.x3,
              Space.x3,
              Space.x1,
            ),
            child: TextField(
              controller: _search,
              onChanged: (_) => setState(() {}),
              textInputAction: TextInputAction.search,
              style: const TextStyle(fontSize: 13, height: 1.5),
              decoration: InputDecoration(
                hintText: _s.externalSearchConversations,
                hintStyle: TextStyle(
                  fontSize: 13,
                  color: scheme.onSurfaceVariant,
                ),
                prefixIcon: const Icon(Icons.search_rounded, size: 17),
                prefixIconConstraints: const BoxConstraints(
                  minWidth: 36,
                  minHeight: 36,
                ),
                suffixIcon: _search.text.isEmpty
                    ? null
                    : IconButton(
                        tooltip: _s.schedClearSearch,
                        visualDensity: VisualDensity.compact,
                        icon: const Icon(Icons.close_rounded, size: 16),
                        onPressed: () => setState(_search.clear),
                      ),
              ),
            ),
          ),
          _manageEntry(scheme, relationships: false),
          _manageEntry(scheme, relationships: true),
          if (entries.isEmpty && _error != null)
            Padding(
              padding: const EdgeInsets.fromLTRB(
                Space.x3,
                Space.x2,
                Space.x3,
                Space.x2,
              ),
              child: SelectableText(
                _error!,
                style: TextStyle(
                  fontSize: 12,
                  height: 1.5,
                  color: scheme.error,
                ),
              ),
            ),
          Expanded(
            child: _sessions.isEmpty
                ? Center(
                    child: Padding(
                      padding: const EdgeInsets.all(Space.x4),
                      child: Text(
                        _s.externalNoConversations,
                        textAlign: TextAlign.center,
                        style: TextStyle(
                          fontSize: 12.5,
                          height: 1.5,
                          color: scheme.onSurfaceVariant,
                        ),
                      ),
                    ),
                  )
                : ListView(
                    padding: const EdgeInsets.fromLTRB(
                      Space.x2,
                      0,
                      Space.x2,
                      Space.x3,
                    ),
                    children: [
                      for (final group in entries)
                        ..._sessionGroup(group, scheme, query.isNotEmpty),
                    ],
                  ),
          ),
        ],
      ),
    );
  }

  List<Widget> _sessionGroup(
    MapEntry<String, List<_Json>> group,
    ColorScheme scheme,
    bool searching,
  ) {
    final isOpen = searching || _expanded.contains(group.key);
    final label = group.key == 'blocked'
        ? _s.externalBlocked
        : _channel(group.key);
    return [
      Padding(
        padding: const EdgeInsets.only(top: Space.x2),
        child: InkWell(
          borderRadius: BorderRadius.circular(IrmiaTheme.radiusCtl),
          onTap: searching
              ? null
              : () => setState(() {
                  if (isOpen) {
                    _expanded.remove(group.key);
                  } else {
                    _expanded.add(group.key);
                  }
                }),
          child: Padding(
            padding: const EdgeInsets.fromLTRB(
              Space.x2,
              Space.x1,
              Space.x1,
              Space.x1,
            ),
            child: Row(
              children: [
                Expanded(
                  child: Text(
                    label,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: 11.5,
                      fontWeight: FontWeight.w600,
                      letterSpacing: .2,
                      color: scheme.onSurfaceVariant,
                    ),
                  ),
                ),
                Icon(
                  isOpen
                      ? Icons.expand_less_rounded
                      : Icons.expand_more_rounded,
                  size: 15,
                  color: scheme.onSurfaceVariant,
                ),
              ],
            ),
          ),
        ),
      ),
      if (isOpen)
        for (final row in group.value) _conversationTile(row, scheme),
    ];
  }

  Widget _conversationTile(_Json row, ColorScheme scheme) {
    final selected = row['key'] == _selected;
    final blocked = row['blocked'] == true;
    final group = row['kind'] != 'c2c';
    final preview = row['preview'] as String? ?? '';
    return Padding(
      padding: const EdgeInsets.only(bottom: 2),
      child: Material(
        color: selected ? scheme.surface : Colors.transparent,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(IrmiaTheme.radiusCtl),
          side: selected
              ? BorderSide(color: scheme.outlineVariant)
              : BorderSide.none,
        ),
        clipBehavior: Clip.antiAlias,
        child: InkWell(
          onTap: () => _select(row['key'] as String),
          child: Padding(
            padding: const EdgeInsets.symmetric(
              horizontal: Space.x2,
              vertical: Space.x2,
            ),
            child: Row(
              children: [
                SizedBox(
                  width: 30,
                  height: 30,
                  child: Icon(
                    blocked
                        ? Icons.block_rounded
                        : group
                        ? Icons.groups_2_outlined
                        : Icons.person_outline_rounded,
                    size: 17,
                    color: selected ? scheme.primary : scheme.onSurfaceVariant,
                  ),
                ),
                const SizedBox(width: Space.x2),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Text(
                        row['name'] as String? ?? '',
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 13,
                          height: 1.5,
                          fontWeight: FontWeight.w500,
                          color: scheme.onSurface,
                        ),
                      ),
                      if (preview.isNotEmpty)
                        Text(
                          preview,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 11.5,
                            height: 1.5,
                            color: scheme.onSurfaceVariant,
                          ),
                        ),
                    ],
                  ),
                ),
                if (row['unread'] == true)
                  Padding(
                    padding: const EdgeInsets.only(left: Space.x1),
                    child: Container(
                      width: 6,
                      height: 6,
                      decoration: BoxDecoration(
                        color: scheme.primary,
                        shape: BoxShape.circle,
                      ),
                    ),
                  ),
              ],
            ),
          ),
        ),
      ),
    );
  }

  // ──────────────────────────────── 右侧详情 ────────────────────────────────

  Widget _detail(ColorScheme scheme, {bool narrow = false}) {
    if (_manageView) {
      return ExternalManagePage(
        state: widget.state,
        embedded: true,
        tab: _manageRelationships
            ? ExternalManageTab.relationships
            : ExternalManageTab.sessions,
        onBack: narrow
            ? () => setState(() {
                _manageView = false;
                _narrowThread = false;
              })
            : null,
      );
    }
    final row = _current;
    if (row == null) {
      return _emptyState(
        scheme,
        Icons.forum_outlined,
        _s.externalSelectAConversationToViewItsHistory,
      );
    }
    final blocked = row['blocked'] == true;
    final isGroup = row['kind'] != 'c2c';
    final timeline = _settings
        ? <_Json>[]
        : [
            for (final message in _messages)
              if (_rows(message['bubbles']).isEmpty)
                message
              else
                for (final bubble in _rows(message['bubbles']))
                  {...message, 'text': bubble['text'], 'at': bubble['at']},
          ];
    return ColoredBox(
      color: _settings ? scheme.surfaceContainerLow : scheme.surface,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          _detailHeader(scheme, row, narrow: narrow),
          Divider(height: Shape.hairline, color: scheme.outlineVariant),
          if (_error != null) _errorBanner(scheme),
          if (_settings)
            Expanded(child: _settingsPanel(scheme, row))
          else ...[
            if (blocked) _blockedBanner(scheme),
            Expanded(
              child: _messages.isEmpty
                  ? _emptyState(
                      scheme,
                      Icons.chat_bubble_outline_rounded,
                      _s.externalNoMessagesRecorded,
                    )
                  : ListView(
                      key: ValueKey(_selected),
                      controller: _scroll,
                      padding: const EdgeInsets.fromLTRB(
                        Space.x6,
                        Space.x3,
                        Space.x6,
                        Space.x4,
                      ),
                      children: [
                        if (_hasEarlier)
                          Center(
                            child: TextButton.icon(
                              onPressed: _loadingEarlier ? null : _earlier,
                              icon: const Icon(
                                Icons.expand_less_rounded,
                                size: 16,
                              ),
                              label: Text(_s.externalEarlierMessages),
                            ),
                          ),
                        for (var i = 0; i < timeline.length; i++)
                          _messageRow(
                            scheme,
                            timeline[i],
                            i == 0 ? null : timeline[i - 1],
                            isGroup: isGroup,
                          ),
                      ],
                    ),
            ),
            if (row['channel'] == 'qq-official' && row['kind'] != 'c2c')
              Padding(
                padding: const EdgeInsets.fromLTRB(
                  Space.x6,
                  0,
                  Space.x6,
                  Space.x3,
                ),
                child: Text(
                  _s.externalOnlyMessagesReceivedByThisBotAreShown,
                  style: TextStyle(
                    fontSize: 11.5,
                    height: 1.5,
                    color: scheme.onSurfaceVariant,
                  ),
                ),
              ),
          ],
        ],
      ),
    );
  }

  Widget _detailHeader(ColorScheme scheme, _Json row, {required bool narrow}) {
    final channel = _channel(row['channel'] as String?);
    final title = _settings
        ? _s.externalConversationSettings
        : row['name'] as String? ?? '';
    final subtitle = _settings ? '${row['name'] ?? ''} · $channel' : channel;
    return Padding(
      padding: EdgeInsets.fromLTRB(
        _settings || narrow ? Space.x1 : Space.x4,
        Space.x1,
        Space.x2,
        Space.x1,
      ),
      child: Row(
        children: [
          if (_settings || narrow)
            IconButton(
              tooltip: _s.externalBack,
              visualDensity: VisualDensity.compact,
              onPressed: () => setState(() {
                if (_settings) {
                  _settings = false;
                } else {
                  _narrowThread = false;
                }
              }),
              icon: const Icon(Icons.arrow_back_rounded, size: 20),
            ),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisSize: MainAxisSize.min,
              children: [
                Text(
                  title,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(
                    fontSize: 14,
                    fontWeight: FontWeight.w600,
                    height: 1.5,
                  ),
                ),
                Text(
                  subtitle,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: 11.5,
                    height: 1.5,
                    color: scheme.onSurfaceVariant,
                  ),
                ),
                if (!_settings) ...[
                  const SizedBox(height: 2),
                  _idLine(scheme, row),
                ],
              ],
            ),
          ),

        ],
      ),
    );
  }

  String _peerIdOf(_Json row) =>
      row['peerId'] as String? ?? row['chatId'] as String? ?? '';

  List<String> _selfIdsOf(_Json row) {
    final raw = row['selfIds'];
    return raw is List
        ? raw.whereType<String>().where((id) => id.trim().isNotEmpty).toList()
        : const [];
  }

  Widget _idLine(ColorScheme scheme, _Json row) {
    final peer = _peerIdOf(row);
    final selfIds = _selfIdsOf(row);
    return Wrap(
      spacing: Space.x3,
      runSpacing: 1,
      children: [
        if (peer.isNotEmpty) _idPair(scheme, _s.externalPeerId, peer),
        _idPair(
          scheme,
          _s.externalBotId,
          selfIds.isEmpty ? _s.externalIdUnknown : selfIds.join(' / '),
        ),
      ],
    );
  }

  Widget _idPair(ColorScheme scheme, String label, String value) {
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        Text(
          label,
          style: TextStyle(
            fontSize: 10.5,
            height: 1.4,
            color: scheme.onSurfaceVariant,
          ),
        ),
        const SizedBox(width: Space.x1),
        SelectableText(
          value,
          style: TextStyle(
            fontFamily: 'monospace',
            fontSize: 10.5,
            height: 1.4,
            color: scheme.onSurfaceVariant,
            fontFeatures: const [FontFeature.tabularFigures()],
          ),
        ),
      ],
    );
  }

  Widget _idRow(ColorScheme scheme, String label, String value) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: Space.x1),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          SizedBox(
            width: 90,
            child: Text(
              label,
              style: TextStyle(
                fontSize: 12.5,
                height: 1.5,
                color: scheme.onSurfaceVariant,
              ),
            ),
          ),
          Expanded(
            child: SelectableText(
              value,
              style: TextStyle(
                fontFamily: 'monospace',
                fontSize: 11.5,
                height: 1.5,
                color: scheme.onSurface,
                fontFeatures: const [FontFeature.tabularFigures()],
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _errorBanner(ColorScheme scheme) {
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
          _error!,
          style: TextStyle(fontSize: 12, height: 1.5, color: scheme.error),
        ),
      ),
    );
  }

  Widget _blockedBanner(ColorScheme scheme) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(Space.x4, Space.x3, Space.x4, 0),
      child: Container(
        padding: const EdgeInsets.fromLTRB(
          Space.x3,
          Space.x1,
          Space.x1,
          Space.x1,
        ),
        decoration: BoxDecoration(
          color: scheme.error.withValues(alpha: .05),
          borderRadius: BorderRadius.circular(IrmiaTheme.radiusCtl),
          border: Border.all(color: scheme.error.withValues(alpha: .25)),
        ),
        child: Row(
          children: [
            Icon(Icons.block_rounded, size: 16, color: scheme.error),
            const SizedBox(width: Space.x2),
            Expanded(
              child: Text(
                _s.externalBlocked,
                style: const TextStyle(fontSize: 12.5, height: 1.5),
              ),
            ),
            TextButton(
              onPressed: _saving ? null : () => _block(true),
              child: Text(_s.externalUnblock),
            ),
          ],
        ),
      ),
    );
  }

  Widget _emptyState(ColorScheme scheme, IconData icon, String text) {
    return Center(
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Icon(icon, size: 28, color: scheme.onSurfaceVariant),
          const SizedBox(height: Space.x2),
          Text(
            text,
            textAlign: TextAlign.center,
            style: TextStyle(
              fontSize: 13,
              height: 1.5,
              color: scheme.onSurfaceVariant,
            ),
          ),
        ],
      ),
    );
  }

  Widget _messageRow(
    ColorScheme scheme,
    _Json message,
    _Json? previous, {
    required bool isGroup,
  }) {
    final sent = message['direction'] == 'outgoing';
    final when = DateTime.tryParse(message['at'] as String? ?? '')?.toLocal();
    final lastTime = DateTime.tryParse(
      previous?['at'] as String? ?? '',
    )?.toLocal();
    final showDate =
        when != null &&
        (lastTime == null ||
            when.day != lastTime.day ||
            when.month != lastTime.month ||
            when.year != lastTime.year);
    final newSpeaker =
        previous?['direction'] != message['direction'] ||
        previous?['person'] != message['person'];
    final speaker = message['name'] as String? ?? message['person'] as String?;
    final failed = message['status'] == 'failed';
    final attachments = _rows(message['attachments']);
    final text = message['text'] as String? ?? '';
    final timeText = when == null
        ? ''
        : [
            when.hour,
            when.minute,
            when.second,
          ].map((part) => part.toString().padLeft(2, '0')).join(':');
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (showDate)
          Padding(
            padding: const EdgeInsets.only(top: Space.x3, bottom: Space.x2),
            child: Center(
              child: Container(
                padding: const EdgeInsets.symmetric(
                  horizontal: Space.x2,
                  vertical: Space.x1,
                ),
                decoration: BoxDecoration(
                  color: scheme.surfaceContainer,
                  borderRadius: BorderRadius.circular(IrmiaTheme.radiusCtl),
                ),
                child: Text(
                  '${when.year}/${when.month}/${when.day}',
                  style: TextStyle(
                    fontSize: 11,
                    height: 1.4,
                    color: scheme.onSurfaceVariant,
                  ),
                ),
              ),
            ),
          ),
        Padding(
          padding: EdgeInsets.only(top: newSpeaker ? Space.x3 : Space.x1),
          child: Row(
            mainAxisAlignment: sent
                ? MainAxisAlignment.start
                : MainAxisAlignment.end,
            crossAxisAlignment: CrossAxisAlignment.end,
            children: [
              if (sent) ...[
                const HerFace(size: 24),
                const SizedBox(width: Space.x2),
              ],
              Flexible(
                child: Column(
                  crossAxisAlignment: sent
                      ? CrossAxisAlignment.start
                      : CrossAxisAlignment.end,
                  children: [
                    if (isGroup &&
                        !sent &&
                        (showDate || newSpeaker) &&
                        speaker != null)
                      Padding(
                        padding: const EdgeInsets.only(
                          right: Space.x1,
                          bottom: Space.x1,
                        ),
                        child: Text(
                          speaker,
                          style: TextStyle(
                            fontSize: 11.5,
                            height: 1.4,
                            color: scheme.onSurfaceVariant,
                          ),
                        ),
                      ),
                    Container(
                      constraints: const BoxConstraints(maxWidth: 440),
                      padding: text.isEmpty && attachments.isNotEmpty
                          ? const EdgeInsets.all(2)
                          : const EdgeInsets.symmetric(
                              horizontal: Space.x3,
                              vertical: Space.x2,
                            ),
                      decoration: BoxDecoration(
                        color: sent ? scheme.surface : scheme.primary,
                        borderRadius: BorderRadius.only(
                          topLeft: const Radius.circular(14),
                          topRight: const Radius.circular(14),
                          bottomLeft: Radius.circular(sent ? 4 : 14),
                          bottomRight: Radius.circular(sent ? 14 : 4),
                        ),
                        border: sent
                            ? Border.all(color: scheme.outlineVariant)
                            : null,
                        boxShadow: sent ? Shape.shadows : null,
                      ),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          if (text.isNotEmpty)
                            MarkdownText(
                              text,
                              base: TextStyle(
                                fontSize: 13.5,
                                height: 1.65,
                                color: sent
                                    ? scheme.onSurface
                                    : scheme.onPrimary,
                              ),
                            ),
                          for (final attachment in attachments)
                            _attachment(message, attachment),
                        ],
                      ),
                    ),
                    if (timeText.isNotEmpty)
                      Padding(
                        padding: EdgeInsets.only(
                          top: Space.x1,
                          left: sent ? Space.x1 : 0,
                          right: sent ? 0 : Space.x1,
                        ),
                        child: Text(
                          timeText,
                          style: TextStyle(
                            fontSize: 11,
                            height: 1.4,
                            color: scheme.onSurfaceVariant,
                            fontFeatures: const [FontFeature.tabularFigures()],
                          ),
                        ),
                      ),
                    if (failed)
                      Padding(
                        padding: const EdgeInsets.only(top: Space.x1),
                        child: Text(
                          _s.externalDeliveryFailed,
                          style: TextStyle(
                            fontSize: 11.5,
                            height: 1.4,
                            color: scheme.error,
                          ),
                        ),
                      ),
                  ],
                ),
              ),
              if (!sent) ...[
                const SizedBox(width: Space.x2),
                Container(
                  width: 24,
                  height: 24,
                  decoration: BoxDecoration(
                    color: scheme.surfaceContainer,
                    shape: BoxShape.circle,
                    border: Border.all(color: scheme.outlineVariant),
                  ),
                  child: Icon(
                    isGroup
                        ? Icons.groups_2_outlined
                        : Icons.person_outline_rounded,
                    size: 13,
                    color: scheme.onSurfaceVariant,
                  ),
                ),
              ],
            ],
          ),
        ),
      ],
    );
  }

  // ──────────────────────────────── 会话设置 ────────────────────────────────

  Widget _settingsPanel(ColorScheme scheme, _Json row) {
    final details = _details;
    if (details == null) {
      return Center(
        child: _error == null
            ? const CircularProgressIndicator()
            : TextButton(onPressed: _showSettings, child: Text(_s.retry)),
      );
    }
    final effective = details['policy'] as _Json? ?? {};
    final known = <String, String>{};
    for (final entry in _rows(details['identities'])) {
      if (entry['personId'] is String) {
        known[entry['personId'] as String] = entry['name'] as String? ?? '';
      }
    }
    final audit = _rows(details['audit']);
    final blocked = row['blocked'] == true;
    return ListView(
      padding: const EdgeInsets.fromLTRB(
        Space.x6,
        Space.x6,
        Space.x6,
        Space.x6,
      ),
      children: [
        _section(
          title: _s.externalAccount,
          children: [
            _idRow(scheme, _s.externalPeerId, _peerIdOf(row)),
            _idRow(
              scheme,
              _s.externalBotId,
              _selfIdsOf(row).isEmpty
                  ? _s.externalIdUnknown
                  : _selfIdsOf(row).join(' / '),
            ),
          ],
        ),
        _section(
          title: _s.externalRepliesAndContact,
          children: [
            _policyRow(
              scheme,
              _s.externalReplyMode,
              'reply',
              effective['reply'],
              {
                'normal': _s.externalNormalReplies,
                'mention': _s.externalMentionsOnly,
                'record': _s.externalRecordOnly,
              },
            ),
            _policyRow(
              scheme,
              _s.externalProactiveContact,
              'proactive',
              effective['proactive'],
              {true: _s.externalAllow, false: _s.externalDisallow},
            ),
            _policyRow(
              scheme,
              _s.externalRelationshipContext,
              'relationship',
              effective['relationship'],
              {true: _s.externalAllow, false: _s.externalOff},
            ),
            const SizedBox(height: Space.x3),
            Align(
              alignment: Alignment.centerRight,
              child: FilledButton(
                style: _compactButton,
                onPressed: _saving
                    ? null
                    : () => _command('policy', {
                        'values': {
                          for (final field in [
                            'reply',
                            'proactive',
                            'relationship',
                          ])
                            field: _policy[field],
                        },
                      }),
                child: Text(_s.externalSaveConversationSettings),
              ),
            ),
          ],
        ),
        if (row['kind'] == 'c2c')
          _section(
            title: _s.externalIdentity,
            children: [
              _selectRow<String>(
                scheme,
                _s.externalLinkPerson,
                _existingPerson ?? '',
                [
                  DropdownMenuItem(
                    value: '',
                    child: Text(_s.externalNewPerson),
                  ),
                  for (final item in known.entries)
                    DropdownMenuItem(value: item.key, child: Text(item.value)),
                ],
                (value) => setState(() {
                  _existingPerson = (value == null || value.isEmpty)
                      ? null
                      : value;
                }),
              ),
              if (_existingPerson == null) ...[
                const SizedBox(height: Space.x2),
                _fieldLabel(_s.externalPersonName),
                TextField(
                  key: const ValueKey('external-person-name-field'),
                  controller: _name,
                  maxLength: 80,
                  style: const TextStyle(fontSize: 13, height: 1.6),
                ),
              ],
              const SizedBox(height: Space.x2),
              _selectRow<String>(
                scheme,
                _s.externalPermissionsForThisAccount,
                _role,
                [
                  DropdownMenuItem(
                    value: 'contact',
                    child: Text(_s.externalContact),
                  ),
                  DropdownMenuItem(
                    value: 'trusted',
                    child: Text(_s.externalTrustedContact),
                  ),
                  DropdownMenuItem(
                    value: 'owner',
                    child: Text(_s.externalOwnerAccess),
                  ),
                ],
                (value) => setState(() => _role = value ?? 'contact'),
              ),
              const SizedBox(height: Space.x3),
              Row(
                mainAxisAlignment: MainAxisAlignment.end,
                children: [
                  if (details['identity']?['personId'] != null)
                    TextButton(
                      style: TextButton.styleFrom(
                        foregroundColor: scheme.error,
                      ),
                      onPressed: _saving
                          ? null
                          : () => _command('identity', {
                              'personId': null,
                            }, confirm: 'external-identity'),
                      child: Text(_s.externalUnlink),
                    ),
                  const SizedBox(width: Space.x2),
                  FilledButton(
                    style: _compactButton,
                    onPressed: _saving ? null : _saveIdentity,
                    child: Text(_s.externalConfirmLink),
                  ),
                ],
              ),
            ],
          ),
        if (audit.isNotEmpty)
          _section(
            title: _s.externalChangeHistory,
            children: [for (final item in audit) _auditRow(scheme, item)],
          ),
        _section(
          title: blocked ? _s.externalUnblock : _s.externalBlockConversation,
          children: [
            Text(
              blocked
                  ? _s.externalBlocked
                  : _s.externalSuspendReceivingAndSendingAndRemoveThisContactAddressExistingMessagesAreRetained,
              style: TextStyle(
                fontSize: 12,
                height: 1.6,
                color: scheme.onSurfaceVariant,
              ),
            ),
            const SizedBox(height: Space.x3),
            Align(
              alignment: Alignment.centerRight,
              child: TextButton.icon(
                style: TextButton.styleFrom(
                  foregroundColor: blocked ? scheme.primary : scheme.error,
                ),
                onPressed: _saving ? null : () => _block(blocked),
                icon: Icon(
                  blocked ? Icons.lock_open_rounded : Icons.block_rounded,
                  size: 16,
                ),
                label: Text(
                  blocked ? _s.externalUnblock : _s.externalBlockConversation,
                ),
              ),
            ),
          ],
        ),
      ],
    );
  }

  static final ButtonStyle _compactButton = FilledButton.styleFrom(
    minimumSize: const Size(0, 34),
    padding: const EdgeInsets.symmetric(
      horizontal: Space.x4,
      vertical: Space.x2,
    ),
    tapTargetSize: MaterialTapTargetSize.shrinkWrap,
  );

  Widget _section({required String title, required List<Widget> children}) {
    final scheme = Theme.of(context).colorScheme;
    return Container(
      margin: const EdgeInsets.only(bottom: Space.x4),
      padding: const EdgeInsets.fromLTRB(
        Space.x4,
        Space.x4,
        Space.x4,
        Space.x4,
      ),
      decoration: BoxDecoration(
        color: scheme.surface,
        borderRadius: BorderRadius.circular(IrmiaTheme.radiusCard),
        border: Border.all(color: scheme.outlineVariant),
        boxShadow: IrmiaTheme.hairline,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            title,
            style: const TextStyle(
              fontSize: 14,
              fontWeight: FontWeight.w600,
              height: 1.5,
            ),
          ),
          const SizedBox(height: Space.x3),
          ...children,
        ],
      ),
    );
  }

  Widget _fieldLabel(String text) {
    return Padding(
      padding: const EdgeInsets.only(bottom: Space.x2),
      child: Text(
        text,
        style: const TextStyle(fontSize: 12.5, fontWeight: FontWeight.w500),
      ),
    );
  }

  Widget _policyRow(
    ColorScheme scheme,
    String label,
    String field,
    dynamic effective,
    Map<Object, String> labels,
  ) {
    final inherited = _policy[field] == null ? labels[effective] : null;
    return _selectRow<Object>(
      scheme,
      label,
      _policy[field] as Object? ?? 'inherit',
      [
        DropdownMenuItem(
          value: 'inherit',
          child: Text(
            inherited == null
                ? _s.externalInherit
                : '${_s.externalInherit} · $inherited',
          ),
        ),
        for (final item in labels.entries)
          DropdownMenuItem(value: item.key, child: Text(item.value)),
      ],
      (value) =>
          setState(() => _policy[field] = value == 'inherit' ? null : value),
    );
  }

  Widget _selectRow<T>(
    ColorScheme scheme,
    String label,
    T value,
    List<DropdownMenuItem<T>> items,
    ValueChanged<T?> onChanged,
  ) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: Space.x1),
      child: Row(
        children: [
          Expanded(
            child: Text(
              label,
              style: const TextStyle(fontSize: 12.5, height: 1.5),
            ),
          ),
          Container(
            height: 34,
            padding: const EdgeInsets.symmetric(horizontal: Space.x2),
            decoration: BoxDecoration(
              color: scheme.surface,
              borderRadius: BorderRadius.circular(IrmiaTheme.radiusCtl),
              border: Border.all(color: scheme.outlineVariant),
            ),
            child: DropdownButtonHideUnderline(
              child: DropdownButton<T>(
                value: value,
                items: items,
                onChanged: onChanged,
                isDense: true,
                borderRadius: BorderRadius.circular(IrmiaTheme.radiusCtl),
                style: Theme.of(context).textTheme.bodyMedium?.copyWith(
                  fontSize: 12.5,
                  color: scheme.onSurface,
                ),
                icon: Icon(
                  Icons.expand_more_rounded,
                  size: 18,
                  color: scheme.onSurfaceVariant,
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _auditRow(ColorScheme scheme, _Json item) {
    final data = item['data'] as _Json? ?? {};
    final identity = data['kind'] == 'identity';
    final evidence = identity ? data['evidenceSeq'] as int? : null;
    final role = switch (data['role']) {
      'owner' => _s.externalOwnerAccess,
      'trusted' => _s.externalTrustedContact,
      'contact' => _s.externalContact,
      _ => null,
    };
    final label = [
      _auditLabel(item),
      if (identity && data['name'] is String) data['name'] as String,
      if (identity && role != null) role,
    ].join(' · ');
    return InkWell(
      borderRadius: BorderRadius.circular(IrmiaTheme.radiusCtl),
      onTap: evidence == null
          ? null
          : () => _source({'key': data['key'], 'seq': evidence}),
      child: Padding(
        padding: const EdgeInsets.symmetric(
          vertical: Space.x2,
          horizontal: Space.x1,
        ),
        child: Row(
          children: [
            Icon(
              Icons.history_rounded,
              size: 15,
              color: scheme.onSurfaceVariant,
            ),
            const SizedBox(width: Space.x2),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    label,
                    style: const TextStyle(fontSize: 12.5, height: 1.5),
                  ),
                  Text(
                    '${item['ts']} · #${item['seq']}${evidence == null ? '' : ' ← #$evidence'}',
                    style: TextStyle(
                      fontSize: 10.5,
                      height: 1.4,
                      color: scheme.onSurfaceVariant,
                      fontFeatures: const [FontFeature.tabularFigures()],
                    ),
                  ),
                ],
              ),
            ),
            if (evidence != null)
              Icon(
                Icons.chevron_right_rounded,
                size: 18,
                color: scheme.onSurfaceVariant,
              ),
          ],
        ),
      ),
    );
  }

  Future<void> _saveIdentity() async {
    if (_role == 'owner') {
      final confirmed = await showDialog<bool>(
        context: context,
        builder: (context) => AlertDialog(
          title: Text(_s.externalGrantOwnerAccess),
          content: Text(
            _s.externalThisAccountCanActAsTheOwnerInThisPrivateConversation,
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(context, false),
              child: Text(_s.cancel),
            ),
            FilledButton(
              onPressed: () => Navigator.pop(context, true),
              child: Text(_s.externalGrantAccess),
            ),
          ],
        ),
      );
      if (confirmed != true || !mounted) return;
    }
    final evidence = _current?['lastIncomingSeq'];
    await _command('identity', {
      if (_existingPerson != null) 'personId': _existingPerson,
      'name': _name.text,
      'role': _role,
      if (evidence is int && evidence > 0) 'evidenceSeq': evidence,
    }, confirm: 'external-identity');
  }

  String _auditLabel(_Json item) {
    final data = item['data'] as _Json? ?? {};
    if (item['type'] == 'external/relationship-context') {
      return _s.externalRelationshipContextIncluded;
    }
    return switch (data['kind']) {
      'identity' =>
        data['personId'] == null
            ? _s.externalIdentityUnlinked
            : _s.externalIdentityAndPermissionsConfirmed,
      'policy' => _s.externalConversationSettingsUpdated,
      'relationship' =>
        data['actor'] == 'light'
            ? _s.externalRelationshipNotesReviewed
            : _s.externalRelationshipNotesUpdated,
      _ => '',
    };
  }

  String _channel(String? channel) => switch (channel) {
    'qq-official' || 'qq' => _s.externalQqOfficialBot,
    'onebot' => 'OneBot 11',
    _ => channel ?? '',
  };
}

const double _kRailWidth = 236;
