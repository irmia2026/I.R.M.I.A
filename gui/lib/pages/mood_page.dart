import 'dart:async';
import 'dart:math' as math;
import 'dart:ui' as ui;

import 'package:clock/clock.dart';
import 'package:flutter/material.dart';

import '../api.dart';
import '../app.dart';
import '../i18n/app_strings.dart';
import '../i18n/strings_scope.dart';
import '../theme.dart';
import '../ui_kit.dart';
import 'mood_kit.dart';
import 'stickers_panel.dart';

/// 情绪页：宽屏（≥980×620）非对称 2×2 网格（行 118:91、列 138:100），窄屏单列定高滚动。
///
/// - Tab 0（情绪）：消费 `GET /api/affect`，按返回 `emotions` 键序动态渲染九维心绪条，
///   支持今天 / 近 7 天心境轨迹（120s 邻近合并去竖刺）与右侧 `_DetailSheet` 详情浮层；
///   当 `linre-affect` 未启用（404）时展示优雅降级引导。
/// - Tab 1（表情包）：嵌入 `StickersPanel`（SmartMediaImage + 窄窗自适应分页 + 双槽审核）；
///   当 `linre-stickers` 未启用（404）时展示优雅降级引导。
/// - Tab 2（亲密）：默认隐藏，仅当探测 `GET /api/plugins/routes` 包含 `/api/intimacy` 时动态亮出。
class MoodPage extends StatefulWidget {
  const MoodPage({super.key, required this.state});

  final AppState state;

  @override
  State<MoodPage> createState() => _MoodPageState();
}

class _MoodPageState extends State<MoodPage> with WidgetsBindingObserver {
  int _tab = 0; // 0=情绪 1=表情包 2=亲密（仅探测到插件路由时亮出）

  // ── 表情包 ──
  Map<String, dynamic>? _stickers;
  String? _stickersError;
  bool _stickersUnavailable = false;
  bool _stickersLoading = true;

  // ── 情绪 ──
  _AffectSnapshot? _affect;
  String? _affectError;
  bool _affectInvalid = false;
  bool _affectUnavailable = false;
  bool _affectLoading = true;
  bool _saving = false;
  late int _revision;

  static const Duration _affectPollEvery = Duration(seconds: 60);
  Timer? _affectPoll;
  int _affectEpoch = 0;

  // ── 亲密（默认隐藏，仅当 /api/plugins/routes 包含 /api/intimacy 时亮出）──
  bool _intimacyAvailable = false;
  _IntimacySnapshot? _intimacy;
  String? _intimacyError;
  _IntimacyFailure _intimacyFailure = _IntimacyFailure.none;
  bool _intimacyLoading = false;
  bool _intimacySaving = false;
  int _intimacyEpoch = 0;

  static const Duration _intimacyPollEvery = Duration(seconds: 60);
  Timer? _intimacyPoll;

  @override
  void initState() {
    super.initState();
    _revision = widget.state.affectRevision;
    widget.state.addListener(_onStateChange);
    WidgetsBinding.instance.addObserver(this);
    _affectPoll = Timer.periodic(_affectPollEvery, (_) {
      if (!_saving && !_affectUnavailable) unawaited(_loadAffect(silent: true));
    });
    unawaited(_loadAffect());
    unawaited(_loadStickers());
    unawaited(_probeIntimacyRoute());
  }

  @override
  void dispose() {
    _affectPoll?.cancel();
    _affectPoll = null;
    _intimacyPoll?.cancel();
    _intimacyPoll = null;
    WidgetsBinding.instance.removeObserver(this);
    widget.state.removeListener(_onStateChange);
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state != AppLifecycleState.resumed) return;
    if (!_saving && !_affectUnavailable) unawaited(_loadAffect(silent: true));
    if (_intimacyAvailable && _tab == 2 && !_intimacySaving) {
      unawaited(_loadIntimacy(silent: true));
    }
  }

  void _onStateChange() {
    if (_revision == widget.state.affectRevision) return;
    _revision = widget.state.affectRevision;
    if (!_saving && !_affectUnavailable) unawaited(_loadAffect(silent: true));
  }

  /// 探测插件路由表：仅当注册了 `/api/intimacy` 时动态亮出第 3 Tab。
  Future<void> _probeIntimacyRoute() async {
    try {
      final raw = await widget.state.api.get('/api/plugins/routes');
      if (!mounted) return;
      final available = _hasIntimacyRoute(raw);
      if (available != _intimacyAvailable) {
        setState(() {
          _intimacyAvailable = available;
          if (!available && _tab == 2) {
            _tab = 0;
            _stopIntimacyPoll();
          }
        });
      }
    } catch (_) {
      // 探测失败静默保持隐藏，不打断主页面。
    }
  }

  void _selectTab(int index) {
    if (index == 2 && !_intimacyAvailable) return;
    if (index == _tab) return;
    setState(() => _tab = index);
    if (index == 2) {
      _startIntimacyPoll();
      unawaited(_loadIntimacy(silent: _intimacy != null));
    } else {
      _stopIntimacyPoll();
    }
  }

  void _startIntimacyPoll() {
    _intimacyPoll ??= Timer.periodic(_intimacyPollEvery, (_) {
      if (_tab == 2 && !_intimacySaving) unawaited(_loadIntimacy(silent: true));
    });
  }

  void _stopIntimacyPoll() {
    _intimacyPoll?.cancel();
    _intimacyPoll = null;
  }

  Future<void> _loadStickers() async {
    if (mounted) {
      setState(() {
        _stickersLoading = true;
        _stickersUnavailable = false;
      });
    }
    try {
      final raw = await widget.state.api.get('/api/stickers?status=approved');
      if (!mounted) return;
      if (raw is! Map<String, dynamic>) throw const FormatException('invalid stickers response');
      setState(() {
        _stickers = raw;
        _stickersError = null;
        _stickersUnavailable = false;
        _stickersLoading = false;
      });
    } catch (err) {
      if (!mounted) return;
      setState(() {
        if (err is ApiError && err.status == 404) {
          _stickersUnavailable = true;
          _stickersError = null;
        } else {
          _stickersUnavailable = false;
          _stickersError = '$err';
        }
        _stickersLoading = false;
      });
    }
  }

  Future<void> _loadAffect({bool silent = false}) async {
    if (!mounted) return;
    final epoch = ++_affectEpoch;
    if (!silent) {
      setState(() {
        _affectError = null;
        _affectInvalid = false;
        _affectUnavailable = false;
        if (_affect == null) _affectLoading = true;
      });
    }
    try {
      final raw = await widget.state.api.get('/api/affect');
      if (!mounted || epoch != _affectEpoch) return;
      final view = raw is Map ? _AffectSnapshot.parse(Map<String, dynamic>.from(raw)) : null;
      if (view == null) throw const FormatException('invalid affect response');
      setState(() {
        _affect = view;
        _affectError = null;
        _affectInvalid = false;
        _affectUnavailable = false;
        _affectLoading = false;
      });
    } catch (err) {
      if (!mounted || epoch != _affectEpoch) return;
      if (silent) return;
      setState(() {
        if (err is ApiError && err.status == 404) {
          _affectUnavailable = true;
          _affectError = null;
          _affectInvalid = false;
        } else {
          _affectUnavailable = false;
          _affectError = '$err';
          _affectInvalid = err is FormatException;
        }
        _affectLoading = false;
      });
    }
  }

  Future<void> _toggleAffect(bool next) async {
    if (_saving) return;
    setState(() => _saving = true);
    try {
      await widget.state.api.post(
        '/api/commands/config-update',
        {
          'fields': {'affect.enabled': next, 'affect.evaluatorEnabled': next},
        },
        confirm: 'config-update',
      );
      await _loadAffect(silent: true);
      if (!mounted) return;
      setState(() => _saving = false);
      final s = IrmiaStrings.of(context);
      final applied = _affect?.enabled == next;
      IrmiaToast.show(
        context,
        s.affectSaved(next, applied),
        kind: applied ? ToastKind.success : ToastKind.info,
      );
    } catch (err) {
      if (!mounted) return;
      setState(() => _saving = false);
      IrmiaToast.show(
        context,
        IrmiaStrings.of(context).affectSaveFailed('$err'),
        kind: ToastKind.error,
      );
    }
  }

  void _openDetails() {
    final view = _affect;
    if (view == null || !view.hasData) return;
    unawaited(_showDetailSheet(context, view));
  }

  // ── 亲密：读 / 写 ──

  Future<void> _loadIntimacy({bool silent = false}) async {
    if (!mounted) return;
    final epoch = ++_intimacyEpoch;
    if (!silent) {
      setState(() {
        _intimacyError = null;
        _intimacyFailure = _IntimacyFailure.none;
        _intimacyLoading = true;
      });
    }
    try {
      final raw = await widget.state.api.get('/api/intimacy');
      if (!mounted || epoch != _intimacyEpoch) return;
      final view = raw is Map ? _IntimacySnapshot.parse(Map<String, dynamic>.from(raw)) : null;
      if (view == null) throw const FormatException('invalid intimacy response');
      setState(() {
        _intimacy = view;
        _intimacyError = null;
        _intimacyFailure = _IntimacyFailure.none;
        _intimacyLoading = false;
      });
    } catch (err) {
      if (!mounted || epoch != _intimacyEpoch) return;
      if (silent) return;
      setState(() {
        _intimacyError = '$err';
        _intimacyFailure = switch (err) {
          ApiAuthError() => _IntimacyFailure.auth,
          ApiError(status: 404) => _IntimacyFailure.unsupported,
          FormatException() => _IntimacyFailure.invalid,
          _ => _IntimacyFailure.load,
        };
        _intimacyLoading = false;
      });
    }
  }

  Future<void> _postIntimacyFields(Map<String, dynamic> fields) async {
    await widget.state.api.post(
      '/api/commands/config-update',
      {'fields': fields},
      confirm: 'config-update',
    );
    await _loadIntimacy(silent: true);
  }

  Future<void> _toggleIntimacy(bool next) async {
    if (_intimacySaving) return;
    setState(() => _intimacySaving = true);
    try {
      await _postIntimacyFields({'intimacy.enabled': next});
      if (!mounted) return;
      setState(() => _intimacySaving = false);
      final s = IrmiaStrings.of(context);
      final applied = _intimacy?.enabled == next;
      IrmiaToast.show(
        context,
        s.intimacySaved(next, applied),
        kind: applied ? ToastKind.success : ToastKind.info,
      );
    } catch (err) {
      if (!mounted) return;
      setState(() => _intimacySaving = false);
      IrmiaToast.show(
        context,
        IrmiaStrings.of(context).intimacySaveFailed('$err'),
        kind: ToastKind.error,
      );
    }
  }

  Future<void> _setIntimacyLevel(String level) async {
    if (_intimacySaving) return;
    if (_intimacy?.maxLevel == level) return;
    setState(() => _intimacySaving = true);
    try {
      await _postIntimacyFields({'intimacy.maxLevel': level});
      if (!mounted) return;
      setState(() => _intimacySaving = false);
      final s = IrmiaStrings.of(context);
      final applied = _intimacy?.maxLevel == level;
      IrmiaToast.show(
        context,
        s.intimacyLevelSaved(s.intimacyLevel(level), applied),
        kind: applied ? ToastKind.success : ToastKind.info,
      );
    } catch (err) {
      if (!mounted) return;
      setState(() => _intimacySaving = false);
      IrmiaToast.show(
        context,
        IrmiaStrings.of(context).intimacySaveFailed('$err'),
        kind: ToastKind.error,
      );
    }
  }

  Future<bool> _saveIntimacySettings(bool enabled, String level) async {
    if (_intimacySaving) return false;
    final view = _intimacy;
    final fields = <String, dynamic>{
      if (view == null || view.enabled != enabled) 'intimacy.enabled': enabled,
      if (view == null || view.maxLevel != level) 'intimacy.maxLevel': level,
    };
    if (fields.isEmpty) return true;
    setState(() => _intimacySaving = true);
    try {
      await _postIntimacyFields(fields);
      if (!mounted) return false;
      setState(() => _intimacySaving = false);
      final s = IrmiaStrings.of(context);
      final applied = _intimacy?.enabled == enabled && _intimacy?.maxLevel == level;
      IrmiaToast.show(
        context,
        applied ? s.intimacySettingsSaved : s.intimacySettingsPending,
        kind: applied ? ToastKind.success : ToastKind.info,
      );
      return true;
    } catch (err) {
      if (!mounted) return false;
      setState(() => _intimacySaving = false);
      IrmiaToast.show(
        context,
        IrmiaStrings.of(context).intimacySaveFailed('$err'),
        kind: ToastKind.error,
      );
      return false;
    }
  }

  void _openIntimacySettings() {
    final view = _intimacy;
    if (view == null) return;
    unawaited(_showIntimacySettings(context, view: view, onSave: _saveIntimacySettings));
  }

  @override
  Widget build(BuildContext context) {
    final s = IrmiaStrings.of(context);
    final skin = MoodPanelSkin.of(context);
    final view = _affect;
    final intimacy = _intimacy;
    final onIntimacy = _intimacyAvailable && _tab == 2;
    final updatedLabel = onIntimacy
        ? (intimacy == null
            ? null
            : !intimacy.enabled
                ? s.moodAffectOff
                : intimacy.updatedAt == null
                    ? s.intimacyNoUpdated
                    : _agoLabel(s, intimacy.updatedAt!))
        : view == null
            ? null
            : !view.enabled
                ? s.moodAffectOff
                : view.hasData
                    ? _updatedLabel(s, view.updatedAt)
                    : null;

    final page = Column(
      children: [
        _MoodHeader(
          s: s,
          skin: skin,
          tab: _tab,
          showIntimacy: _intimacyAvailable,
          onTab: _selectTab,
          onDetails: onIntimacy
              ? (intimacy == null ? null : _openIntimacySettings)
              : (view?.hasData == true ? _openDetails : null),
          detailTooltip: onIntimacy ? s.intimacySettingsTooltip : s.moodDetailTooltip,
          updatedLabel: updatedLabel,
          showSystem: !onIntimacy && !_affectUnavailable,
          systemLabel: s.affectSystem,
          systemOn: view?.enabled == true,
          pending: !onIntimacy && view != null && view.configured != view.enabled,
          saving: onIntimacy ? _intimacySaving : _saving,
          onToggle: (onIntimacy || view == null) ? null : _toggleAffect,
          onRefresh: onIntimacy
              ? () => unawaited(_loadIntimacy())
              : () => unawaited(_loadAffect(silent: !_affectUnavailable && _affect != null)),
        ),
        Expanded(child: _tabBody(s, skin)),
        if (_tab == 0) _FooterLine(s: s, skin: skin),
      ],
    );
    return Container(
      key: const ValueKey('mood-page-background'),
      color: skin.bg,
      child: page,
    );
  }

  Widget _tabBody(AppStrings s, MoodPanelSkin skin) {
    switch (_tab) {
      case 0:
        return _affectBody(s, skin);
      case 1:
        return _stickersBody(s, skin);
      default:
        return _intimacyAvailable ? _intimacyBody(s, skin) : _affectBody(s, skin);
    }
  }

  Widget _affectBody(AppStrings s, MoodPanelSkin skin) {
    if (_affectLoading && _affect == null) {
      return Center(child: CircularProgressIndicator(strokeWidth: 2, color: skin.primary));
    }
    if (_affectUnavailable && _affect == null) {
      return _PluginUnavailableBlock(
        key: const ValueKey('mood-affect-unavailable'),
        s: s,
        skin: skin,
        title: s.moodAffectOff,
        body: s.moodAffectPluginUnavailableBody,
        onRetry: () => unawaited(_loadAffect()),
      );
    }
    if (_affect == null) {
      return _ErrorBlock(
        s: s,
        skin: skin,
        message: _affectInvalid ? s.affectInvalidData : s.affectLoadFailed(_affectError ?? ''),
        onRetry: () => unawaited(_loadAffect()),
      );
    }
    return Column(
      children: [
        if (_affectError != null)
          _InlineError(
            s: s,
            skin: skin,
            message: _affectInvalid ? s.affectInvalidData : s.affectLoadFailed(_affectError ?? ''),
            onRetry: () => unawaited(_loadAffect()),
          ),
        Expanded(child: _grid(s, skin)),
      ],
    );
  }

  Widget _grid(AppStrings s, MoodPanelSkin skin) {
    final view = _affect;
    final active = view?.hasData == true;
    return LayoutBuilder(
      builder: (context, constraints) {
        final wide = constraints.maxWidth >= 980 && constraints.maxHeight >= 620;
        const pad = EdgeInsets.fromLTRB(26, 14, 26, 4);
        if (wide) {
          return Padding(
            padding: pad,
            child: Column(
              children: [
                Expanded(
                  flex: 118,
                  child: Row(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      Expanded(flex: 138, child: _hero(s, skin, view)),
                      const SizedBox(width: 19),
                      Expanded(flex: 100, child: _emotions(s, skin, view, active)),
                    ],
                  ),
                ),
                const SizedBox(height: 19),
                Expanded(
                  flex: 91,
                  child: Row(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      Expanded(flex: 138, child: _timeline(s, skin, view, active)),
                      const SizedBox(width: 19),
                      Expanded(flex: 100, child: _factors(s, skin, view, active)),
                    ],
                  ),
                ),
              ],
            ),
          );
        }
        return SingleChildScrollView(
          padding: pad,
          child: Column(
            children: [
              SizedBox(height: 372, child: _hero(s, skin, view)),
              const SizedBox(height: 16),
              SizedBox(height: 360, child: _emotions(s, skin, view, active)),
              const SizedBox(height: 16),
              SizedBox(height: 300, child: _timeline(s, skin, view, active)),
              const SizedBox(height: 16),
              SizedBox(height: 300, child: _factors(s, skin, view, active)),
            ],
          ),
        );
      },
    );
  }

  Widget _hero(AppStrings s, MoodPanelSkin skin, _AffectSnapshot? view) => _HeroCard(
        s: s,
        skin: skin,
        view: view,
        onDetails: view?.hasData == true ? _openDetails : null,
      );

  Widget _emotions(AppStrings s, MoodPanelSkin skin, _AffectSnapshot? view, bool active) =>
      _EmotionMixCard(s: s, skin: skin, view: view, active: active);

  Widget _timeline(AppStrings s, MoodPanelSkin skin, _AffectSnapshot? view, bool active) =>
      _TimelineCard(s: s, skin: skin, view: view, active: active);

  Widget _factors(AppStrings s, MoodPanelSkin skin, _AffectSnapshot? view, bool active) =>
      _FactorsCard(
        s: s,
        skin: skin,
        view: view,
        active: active,
        onOpen: view?.hasData == true ? _openDetails : null,
      );

  Widget _stickersBody(AppStrings s, MoodPanelSkin skin) {
    if (_stickersLoading && _stickers == null) {
      return Center(child: CircularProgressIndicator(strokeWidth: 2, color: skin.primary));
    }
    if (_stickersUnavailable && _stickers == null) {
      return _PluginUnavailableBlock(
        key: const ValueKey('mood-stickers-unavailable'),
        s: s,
        skin: skin,
        title: s.stickerTitle,
        body: s.moodStickersPluginUnavailableBody,
        onRetry: () => unawaited(_loadStickers()),
      );
    }
    if (_stickersError != null && _stickers == null) {
      return _ErrorBlock(
        s: s,
        skin: skin,
        message: s.stickersLoadFailed(_stickersError ?? ''),
        onRetry: () => unawaited(_loadStickers()),
      );
    }
    return StickersPanel(state: widget.state, view: _stickers!);
  }

  // ── 亲密 Tab 正文（仅动态亮出时进入）──

  Widget _intimacyBody(AppStrings s, MoodPanelSkin skin) {
    if (_intimacyLoading && _intimacy == null) {
      return Center(child: CircularProgressIndicator(strokeWidth: 2, color: skin.primary));
    }
    final view = _intimacy;
    if (view == null) {
      return _ErrorBlock(
        s: s,
        skin: skin,
        message: _intimacyErrorBody(s),
        onRetry: () => unawaited(_loadIntimacy()),
      );
    }
    final hasInlineError = _intimacyFailure != _IntimacyFailure.none;
    return Column(
      children: [
        if (hasInlineError)
          _InlineError(
            s: s,
            skin: skin,
            message: _intimacyErrorBody(s),
            onRetry: () => unawaited(_loadIntimacy()),
          ),
        Expanded(
          child: view.enabled
              ? _intimacyOpenLayout(s, skin, view)
              : _intimacyClosedLayout(s, skin, view),
        ),
      ],
    );
  }

  String _intimacyErrorBody(AppStrings s) => switch (_intimacyFailure) {
        _IntimacyFailure.unsupported => s.intimacyErrorUnsupportedBody,
        _IntimacyFailure.auth => s.intimacyErrorAuthBody,
        _IntimacyFailure.invalid => s.intimacyErrorInvalidBody,
        _ => s.intimacyLoadFailed(_intimacyError ?? ''),
      };

  Widget _intimacyOpenLayout(AppStrings s, MoodPanelSkin skin, _IntimacySnapshot view) {
    const keys = <String>['intimacy', 'desire', 'satisfaction', 'restraint'];
    return SingleChildScrollView(
      padding: const EdgeInsets.fromLTRB(26, 14, 26, 22),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          moodPanelFrame(
            skin,
            key: const ValueKey('intimacy-phase-card'),
            padding: const EdgeInsets.fromLTRB(22, 18, 22, 18),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                MoodPanelTop(
                  icon: Icons.favorite_outline_rounded,
                  title: _intimacyPhaseLabel(s, view.phase),
                  caption: s.intimacySyncNote,
                  skin: skin,
                ),
                if (view.line != null) ...[
                  const SizedBox(height: 12),
                  Text(
                    view.line!,
                    style: TextStyle(fontSize: 13, height: 1.6, color: skin.ink),
                  ),
                ],
                const SizedBox(height: 14),
                Wrap(
                  spacing: 12,
                  runSpacing: 12,
                  children: [
                    for (final key in keys)
                      Container(
                        width: 180,
                        padding: const EdgeInsets.all(12),
                        decoration: BoxDecoration(
                          color: skin.chipBg,
                          borderRadius: BorderRadius.circular(10),
                          border: Border.all(color: skin.chipBorder),
                        ),
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text(
                              s.intimacyMetric(key),
                              style: TextStyle(fontSize: 11, color: skin.muted),
                            ),
                            const SizedBox(height: 4),
                            Text(
                              '${view.valueOf(key).round()}',
                              style: TextStyle(
                                fontSize: 18,
                                fontWeight: FontWeight.w700,
                                color: skin.statValue,
                                fontFeatures: const [FontFeature.tabularFigures()],
                              ),
                            ),
                            if (view.labelOf(key) != null) ...[
                              const SizedBox(height: 2),
                              Text(
                                view.labelOf(key)!,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: TextStyle(fontSize: 11, color: skin.mutedSoft),
                              ),
                            ],
                          ],
                        ),
                      ),
                  ],
                ),
              ],
            ),
          ),
          if (view.causes.isNotEmpty) ...[
            const SizedBox(height: 16),
            moodPanelFrame(
              skin,
              padding: const EdgeInsets.fromLTRB(22, 18, 22, 16),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  MoodPanelTop(
                    icon: Icons.timeline_rounded,
                    title: s.intimacyCausesTitle,
                    skin: skin,
                  ),
                  const SizedBox(height: 10),
                  for (final cause in view.causes.take(5))
                    Padding(
                      padding: const EdgeInsets.symmetric(vertical: 5),
                      child: Row(
                        children: [
                          Expanded(
                            child: Text(
                              cause.label.isNotEmpty ? cause.label : cause.reasonCode,
                              style: TextStyle(fontSize: 12, color: skin.ink),
                            ),
                          ),
                          Text(
                            '${cause.strength.round()}',
                            style: TextStyle(fontSize: 11, color: skin.muted),
                          ),
                        ],
                      ),
                    ),
                ],
              ),
            ),
          ],
          if (view.configured != view.enabled) ...[
            const SizedBox(height: 10),
            Text(
              s.intimacyPending,
              style: const TextStyle(fontSize: 11, color: IrmiaTheme.warn),
            ),
          ],
        ],
      ),
    );
  }

  Widget _intimacyClosedLayout(AppStrings s, MoodPanelSkin skin, _IntimacySnapshot view) {
    return SingleChildScrollView(
      padding: const EdgeInsets.fromLTRB(26, 14, 26, 22),
      child: Center(
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 680),
          child: moodPanelFrame(
            skin,
            key: const ValueKey('intimacy-closed-card'),
            padding: const EdgeInsets.fromLTRB(22, 20, 22, 20),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                MoodPanelTop(
                  icon: Icons.favorite_border_rounded,
                  title: s.intimacyTitle,
                  skin: skin,
                  trailing: Switch(
                    value: view.enabled,
                    onChanged: _intimacySaving ? null : _toggleIntimacy,
                  ),
                ),
                const SizedBox(height: 10),
                Text(
                  s.intimacyOffHint,
                  style: TextStyle(fontSize: 12, height: 1.6, color: skin.muted),
                ),
                const SizedBox(height: 14),
                Wrap(
                  spacing: 8,
                  runSpacing: 8,
                  children: [
                    for (final level in _IntimacySnapshot.levels)
                      ChoiceChip(
                        label: Text(s.intimacyLevel(level)),
                        selected: view.maxLevel == level,
                        onSelected: _intimacySaving ? null : (_) => unawaited(_setIntimacyLevel(level)),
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
}

bool _hasIntimacyRoute(dynamic raw) {
  if (raw is! Map) return false;
  final routes = raw['routes'];
  if (routes is! List) return false;
  for (final item in routes) {
    if (item is Map) {
      final path = item['path'];
      if (path is String && (path == '/api/intimacy' || path.startsWith('/api/intimacy/'))) {
        return true;
      }
    } else if (item is String &&
        (item == '/api/intimacy' || item.startsWith('/api/intimacy/'))) {
      return true;
    }
  }
  return false;
}

// ─────────────────────────────── 页头 / 页脚 ───────────────────────────────

class _MoodHeader extends StatelessWidget {
  const _MoodHeader({
    required this.s,
    required this.skin,
    required this.tab,
    required this.showIntimacy,
    required this.onTab,
    required this.onDetails,
    required this.detailTooltip,
    required this.updatedLabel,
    required this.showSystem,
    required this.systemLabel,
    required this.systemOn,
    required this.pending,
    required this.saving,
    required this.onToggle,
    required this.onRefresh,
  });

  final AppStrings s;
  final MoodPanelSkin skin;
  final int tab;
  final bool showIntimacy;
  final ValueChanged<int> onTab;
  final VoidCallback? onDetails;
  final String detailTooltip;
  final String? updatedLabel;
  final bool showSystem;
  final String systemLabel;
  final bool systemOn;
  final bool pending;
  final bool saving;
  final ValueChanged<bool>? onToggle;
  final VoidCallback? onRefresh;

  @override
  Widget build(BuildContext context) {
    final onIntimacy = showIntimacy && tab == 2;
    final eyebrow = onIntimacy ? s.intimacyPageEyebrow : s.moodPageEyebrow;
    final eyebrowColor = skin.primary.withValues(alpha: 0.8);
    final titleStyle = TextStyle(
      fontSize: 29,
      height: 1.1,
      letterSpacing: 0.5,
      fontWeight: FontWeight.w700,
      color: skin.heading,
    );
    final title = onIntimacy
        ? Text(
            '${s.intimacyHeadingLead}${s.intimacyHeadingAccent}${s.intimacyHeadingTail}',
            key: const ValueKey('intimacy-heading'),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: titleStyle,
          )
        : Text(s.moodHeading, style: titleStyle);
    final tagline = Text(
      onIntimacy ? s.intimacyTagline : s.moodTagline,
      maxLines: 1,
      overflow: TextOverflow.ellipsis,
      style: TextStyle(fontSize: 12, color: skin.mutedSoft),
    );
    final tabs = _SegmentedTabs(
      s: s,
      skin: skin,
      tab: tab,
      showIntimacy: showIntimacy,
      onTab: onTab,
    );
    final updated = updatedLabel == null
        ? null
        : Text(
            updatedLabel!,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(fontSize: 10, color: skin.mutedSoft),
          );
    final system = !showSystem
        ? null
        : Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(systemLabel, style: TextStyle(fontSize: 10, color: skin.mutedSoft)),
              const SizedBox(width: 4),
              SizedBox(
                width: 46,
                height: 28,
                child: FittedBox(
                  fit: BoxFit.contain,
                  child: Switch(
                    value: systemOn,
                    onChanged: saving ? null : onToggle,
                    materialTapTargetSize: MaterialTapTargetSize.shrinkWrap,
                  ),
                ),
              ),
            ],
          );
    final refresh = _SquareIconButton(
      key: const ValueKey('mood-refresh'),
      icon: Icons.refresh_rounded,
      tooltip: s.retry,
      skin: skin,
      onTap: onRefresh,
    );
    final gear = _SquareIconButton(
      key: const ValueKey('mood-details'),
      icon: Icons.settings_rounded,
      tooltip: detailTooltip,
      skin: skin,
      onTap: onDetails,
    );

    return Padding(
      key: const ValueKey('mood-header'),
      padding: const EdgeInsets.fromLTRB(26, 22, 26, 4),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            eyebrow,
            style: TextStyle(
              fontSize: 10,
              fontWeight: FontWeight.w800,
              letterSpacing: 2,
              color: eyebrowColor,
            ),
          ),
          const SizedBox(height: 8),
          LayoutBuilder(
            builder: (context, constraints) {
              if (constraints.maxWidth >= (onIntimacy ? 1000 : 640)) {
                final titleMaxWidth = onIntimacy
                    ? math.min(720.0, math.max(260.0, constraints.maxWidth - 480))
                    : null;
                final headerTitle = titleMaxWidth == null
                    ? title
                    : ConstrainedBox(
                        constraints: BoxConstraints(maxWidth: titleMaxWidth),
                        child: FittedBox(
                          fit: BoxFit.scaleDown,
                          alignment: Alignment.centerLeft,
                          child: title,
                        ),
                      );
                return Row(
                  children: [
                    headerTitle,
                    const SizedBox(width: 12),
                    Expanded(child: tagline),
                    const SizedBox(width: 10),
                    tabs,
                    const SizedBox(width: 10),
                    if (updated != null) ...[updated, const SizedBox(width: 10)],
                    if (system != null) ...[system, const SizedBox(width: 10)],
                    refresh,
                    const SizedBox(width: 10),
                    gear,
                  ],
                );
              }
              return Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Row(
                    children: [
                      Flexible(
                        child: FittedBox(
                          fit: BoxFit.scaleDown,
                          alignment: Alignment.centerLeft,
                          child: title,
                        ),
                      ),
                      const SizedBox(width: 12),
                      Expanded(child: tagline),
                    ],
                  ),
                  const SizedBox(height: 10),
                  Align(
                    alignment: Alignment.centerRight,
                    child: Wrap(
                      alignment: WrapAlignment.end,
                      crossAxisAlignment: WrapCrossAlignment.center,
                      spacing: 10,
                      runSpacing: 8,
                      children: [
                        tabs,
                        if (updated != null) updated,
                        if (system != null) system,
                        refresh,
                        gear,
                      ],
                    ),
                  ),
                ],
              );
            },
          ),
          if (pending) ...[
            const SizedBox(height: 6),
            Row(
              key: const ValueKey('mood-pending'),
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const Padding(
                  padding: EdgeInsets.only(top: 1),
                  child: Icon(Icons.info_outline_rounded, size: 12, color: IrmiaTheme.warn),
                ),
                const SizedBox(width: 6),
                Expanded(
                  child: Text(
                    s.affectPending,
                    maxLines: 3,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(fontSize: 10, height: 1.5, color: IrmiaTheme.warn),
                  ),
                ),
              ],
            ),
          ],
        ],
      ),
    );
  }
}

class _SegmentedTabs extends StatelessWidget {
  const _SegmentedTabs({
    required this.s,
    required this.skin,
    required this.tab,
    required this.showIntimacy,
    required this.onTab,
  });

  final AppStrings s;
  final MoodPanelSkin skin;
  final int tab;
  final bool showIntimacy;
  final ValueChanged<int> onTab;

  @override
  Widget build(BuildContext context) {
    final labels = <String>[
      s.affectTitle,
      s.stickerTitle,
      if (showIntimacy) s.intimacyTitle,
    ];
    return Container(
      padding: const EdgeInsets.all(3),
      decoration: BoxDecoration(
        color: skin.tabBg,
        borderRadius: BorderRadius.circular(9),
        border: Border.all(color: skin.edge),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          for (var i = 0; i < labels.length; i++)
            InkWell(
              key: ValueKey('mood-tab-$i'),
              borderRadius: BorderRadius.circular(6),
              onTap: () => onTab(i),
              child: AnimatedContainer(
                duration: const Duration(milliseconds: 140),
                padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 7),
                decoration: BoxDecoration(
                  color: i == tab ? skin.card : Colors.transparent,
                  borderRadius: BorderRadius.circular(6),
                  boxShadow: i == tab ? skin.tabShadow : null,
                ),
                child: Text(
                  labels[i],
                  style: TextStyle(
                    fontSize: 11,
                    fontWeight: i == tab ? FontWeight.w600 : FontWeight.w500,
                    color: i == tab ? skin.tabActive : skin.mutedSoft,
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }
}

class _SquareIconButton extends StatelessWidget {
  const _SquareIconButton({
    super.key,
    required this.icon,
    required this.tooltip,
    required this.skin,
    required this.onTap,
  });

  final IconData icon;
  final String tooltip;
  final MoodPanelSkin skin;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final enabled = onTap != null;
    return Tooltip(
      message: tooltip,
      child: Material(
        color: skin.card,
        borderRadius: BorderRadius.circular(11),
        child: InkWell(
          borderRadius: BorderRadius.circular(11),
          onTap: onTap,
          child: Container(
            width: 38,
            height: 38,
            decoration: BoxDecoration(
              borderRadius: BorderRadius.circular(11),
              border: Border.all(color: skin.edge),
            ),
            child: Icon(icon, size: 18, color: enabled ? skin.muted : skin.mutedSoft),
          ),
        ),
      ),
    );
  }
}

class _FooterLine extends StatelessWidget {
  const _FooterLine({required this.s, required this.skin});

  final AppStrings s;
  final MoodPanelSkin skin;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(26, 6, 26, 14),
      child: Row(
        children: [
          Icon(Icons.info_outline_rounded, size: 13, color: skin.mutedSoft),
          const SizedBox(width: 6),
          Expanded(
            child: Text(
              s.moodFooterNote,
              maxLines: 2,
              style: TextStyle(fontSize: 10, height: 1.5, color: skin.mutedSoft),
            ),
          ),
          const SizedBox(width: 12),
          Text(
            s.moodEngineMark,
            style: TextStyle(
              fontSize: 10,
              letterSpacing: 0.4,
              color: skin.mutedSoft.withValues(alpha: 0.85),
            ),
          ),
        ],
      ),
    );
  }
}

// ─────────────────────────────── 当前心境 ───────────────────────────────

class _HeroCard extends StatelessWidget {
  const _HeroCard({
    required this.s,
    required this.skin,
    required this.view,
    required this.onDetails,
  });

  final AppStrings s;
  final MoodPanelSkin skin;
  final _AffectSnapshot? view;
  final VoidCallback? onDetails;

  @override
  Widget build(BuildContext context) {
    final enabled = view?.enabled == true;
    final hasData = view?.hasData == true;
    final dominant = hasData ? _dominantOf(view!) : null;
    final evaluatorOn = view?.evaluatorEnabled ?? true;
    final stateText = !enabled
        ? s.moodState('off')
        : !hasData
            ? (evaluatorOn ? s.moodState('quiet') : s.moodEvaluatorOffState)
            : s.moodState(
                view!.valence >= 0.35
                    ? 'positive'
                    : view!.valence <= -0.15
                        ? 'low'
                        : 'steady',
              );
    final headlineText = !enabled
        ? s.moodHeadline('off')
        : !hasData
            ? (evaluatorOn ? s.moodNoNewAppraisalTitle : s.moodEvaluatorOffTitle)
            : s.moodHeadline(_headlineKeyOf(dominant));
    final descText = !enabled
        ? s.moodDescription('off')
        : !hasData
            ? (evaluatorOn ? s.moodNoNewAppraisalBody : s.moodEvaluatorOffBody)
            : s.moodDescription(
                view!.valence >= 0.15
                    ? 'positive'
                    : view!.valence <= -0.15
                        ? 'low'
                        : 'warm',
              );
    final orb = _OrbSpace(skin: skin, dominant: dominant, active: hasData);
    final causes = hasData ? _causesOf(view!) : const <_CauseView>[];

    return moodPanelFrame(
      skin,
      key: const ValueKey('mood-hero'),
      padding: const EdgeInsets.fromLTRB(24, 20, 24, 18),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              MoodSectionBadge(icon: Icons.favorite_outline_rounded, skin: skin),
              const SizedBox(width: 9),
              Text(
                s.moodHeroTitle,
                style: TextStyle(fontSize: 14, fontWeight: FontWeight.w700, color: skin.title),
              ),
            ],
          ),
          Expanded(
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Expanded(
                  flex: 53,
                  child: LayoutBuilder(
                    builder: (context, constraints) {
                      final compact = constraints.maxHeight < 250 || constraints.maxWidth < 300;
                      final titleSize = constraints.maxWidth < 340 ? 24.0 : 30.0;
                      return Padding(
                        padding: const EdgeInsets.only(top: 4, right: 4),
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          mainAxisAlignment: MainAxisAlignment.center,
                          children: [
                            Row(
                              children: [
                                _SignalDot(color: _activeColor(dominant), skin: skin),
                                const SizedBox(width: 8),
                                Flexible(
                                  child: Text(
                                    stateText,
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                    style: TextStyle(
                                      fontSize: 10,
                                      fontWeight: FontWeight.w600,
                                      color: skin.muted,
                                    ),
                                  ),
                                ),
                              ],
                            ),
                            SizedBox(height: compact ? 6 : 16),
                            GestureDetector(
                              onTap: onDetails,
                              child: Text(
                                headlineText,
                                maxLines: 2,
                                overflow: TextOverflow.ellipsis,
                                style: TextStyle(
                                  fontSize: titleSize,
                                  height: 1.3,
                                  letterSpacing: 0.3,
                                  fontWeight: FontWeight.w600,
                                  color: skin.heading,
                                ),
                              ),
                            ),
                            SizedBox(height: compact ? 4 : 8),
                            Text(
                              descText,
                              maxLines: compact ? 2 : 3,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(fontSize: 11.5, height: 1.8, color: skin.muted),
                            ),
                            if (hasData) ...[
                              SizedBox(height: compact ? 8 : 18),
                              Wrap(
                                spacing: 10,
                                runSpacing: 8,
                                children: [
                                  _StatPill(
                                    skin: skin,
                                    compact: compact,
                                    label: s.moodValenceLabel,
                                    value: _signed(view!.valence),
                                    word: s.moodValenceWord(_valenceWord(view!.valence)),
                                  ),
                                  _StatPill(
                                    skin: skin,
                                    compact: compact,
                                    label: s.moodArousalLabel,
                                    value: s.moodArousalValue((view!.arousal.clamp(0, 1) * 100).round()),
                                    word: s.moodArousalWord(_arousalWord(view!.arousal)),
                                  ),
                                ],
                              ),
                            ],
                          ],
                        ),
                      );
                    },
                  ),
                ),
                Expanded(flex: 47, child: orb),
              ],
            ),
          ),
          Container(
            padding: const EdgeInsets.only(top: 12),
            decoration: BoxDecoration(border: Border(top: BorderSide(color: skin.edge))),
            child: Row(
              children: [
                Icon(Icons.info_outline_rounded, size: 13, color: skin.mutedSoft),
                const SizedBox(width: 6),
                Expanded(
                  child: Text(
                    hasData && causes.isNotEmpty
                        ? s.moodRecentCause(s.affectReason(causes.first.reasonCode))
                        : s.moodNoRecentCause,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(fontSize: 10, color: skin.muted),
                  ),
                ),
                if (hasData) ...[
                  const SizedBox(width: 8),
                  Text(
                    s.moodSettlesOverTime,
                    style: TextStyle(fontSize: 10, fontWeight: FontWeight.w600, color: skin.muted),
                  ),
                ],
              ],
            ),
          ),
        ],
      ),
    );
  }
}

class _StatPill extends StatelessWidget {
  const _StatPill({
    required this.skin,
    required this.compact,
    required this.label,
    required this.value,
    required this.word,
  });

  final MoodPanelSkin skin;
  final bool compact;
  final String label;
  final String value;
  final String word;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: EdgeInsets.symmetric(horizontal: compact ? 9 : 11, vertical: compact ? 6 : 8),
      constraints: BoxConstraints(minWidth: compact ? 96 : 106),
      decoration: BoxDecoration(
        color: skin.chipBg,
        borderRadius: BorderRadius.circular(9),
        border: Border.all(color: skin.chipBorder),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(label, style: TextStyle(fontSize: 10, color: skin.mutedSoft)),
          const SizedBox(height: 4),
          Row(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.baseline,
            textBaseline: TextBaseline.alphabetic,
            children: [
              Text(
                value,
                style: TextStyle(
                  fontSize: 15,
                  fontWeight: FontWeight.w700,
                  letterSpacing: 0.2,
                  color: skin.primary,
                  fontFeatures: const [FontFeature.tabularFigures()],
                ),
              ),
              const SizedBox(width: 4),
              Text(word, style: TextStyle(fontSize: 10, color: skin.muted)),
            ],
          ),
        ],
      ),
    );
  }
}

class _SignalDot extends StatelessWidget {
  const _SignalDot({required this.color, required this.skin});

  final Color color;
  final MoodPanelSkin skin;

  @override
  Widget build(BuildContext context) {
    return Container(
      width: 13,
      height: 13,
      decoration: BoxDecoration(color: color.withValues(alpha: 0.16), shape: BoxShape.circle),
      child: Center(
        child: Container(
          width: 7,
          height: 7,
          decoration: BoxDecoration(color: color, shape: BoxShape.circle),
        ),
      ),
    );
  }
}

class _OrbSpace extends StatefulWidget {
  const _OrbSpace({required this.skin, required this.dominant, required this.active});

  final MoodPanelSkin skin;
  final String? dominant;
  final bool active;

  @override
  State<_OrbSpace> createState() => _OrbSpaceState();
}

class _OrbSpaceState extends State<_OrbSpace> with SingleTickerProviderStateMixin {
  late final AnimationController _float = AnimationController(
    vsync: this,
    duration: const Duration(seconds: 7),
  );
  bool _started = false;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final reduce = MediaQuery.maybeDisableAnimationsOf(context) ?? false;
    if (reduce) {
      _float.stop();
      _float.value = 0.5;
    } else if (!_started) {
      _started = true;
      _float.repeat(reverse: true);
    }
  }

  @override
  void dispose() {
    _float.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final (colors, stops) = MoodPalette.orbGradient(widget.dominant);
    return IgnorePointer(
      child: LayoutBuilder(
        builder: (context, constraints) {
          final base = math.min(constraints.maxWidth, constraints.maxHeight);
          final orb = (base * 0.56).clamp(92.0, 186.0).toDouble();
          final outer = base * 0.98;
          return Stack(
            alignment: Alignment.center,
            children: [
              _orbit(outer, widget.skin.primary.withValues(alpha: 0.10)),
              _orbit(outer * 0.84, widget.skin.primary.withValues(alpha: 0.12)),
              _orbit(outer * 0.65, widget.skin.primary.withValues(alpha: 0.18)),
              Positioned(right: outer * 0.17, top: outer * 0.12, child: _star(4, widget.skin.primary)),
              Positioned(left: outer * 0.14, top: outer * 0.38, child: _star(3, widget.skin.primary)),
              Positioned(right: outer * 0.16, bottom: outer * 0.17, child: _star(3, widget.skin.primary)),
              AnimatedBuilder(
                animation: _float,
                builder: (context, child) => Transform.translate(
                  offset: Offset(0, -8 * Curves.easeInOut.transform(_float.value)),
                  child: child,
                ),
                child: _Orb(colors: colors, stops: stops, size: orb, active: widget.active),
              ),
            ],
          );
        },
      ),
    );
  }

  Widget _orbit(double size, Color color) => Container(
        width: size,
        height: size,
        decoration: BoxDecoration(shape: BoxShape.circle, border: Border.all(color: color)),
      );

  Widget _star(double size, Color color) => Container(
        width: size,
        height: size,
        decoration: BoxDecoration(shape: BoxShape.circle, color: color.withValues(alpha: 0.25)),
      );
}

class _Orb extends StatelessWidget {
  const _Orb({
    required this.colors,
    required this.stops,
    required this.size,
    required this.active,
  });

  final List<Color> colors;
  final List<double> stops;
  final double size;
  final bool active;

  @override
  Widget build(BuildContext context) {
    return Opacity(
      opacity: active ? 1 : 0.5,
      child: Container(
        width: size,
        height: size,
        decoration: BoxDecoration(
          shape: BoxShape.circle,
          boxShadow: [
            BoxShadow(
              color: colors[3].withValues(alpha: 0.26),
              blurRadius: size * 0.22,
              offset: Offset(0, size * 0.1),
            ),
            BoxShadow(
              color: colors[2].withValues(alpha: 0.30),
              blurRadius: size * 0.42,
              spreadRadius: size * 0.05,
            ),
          ],
        ),
        child: ClipOval(
          child: CustomPaint(
            painter: _OrbPainter(colors: colors, stops: stops),
            size: Size.square(size),
          ),
        ),
      ),
    );
  }
}

class _OrbPainter extends CustomPainter {
  _OrbPainter({required this.colors, required this.stops});

  final List<Color> colors;
  final List<double> stops;

  @override
  void paint(Canvas canvas, Size size) {
    final center = Offset(size.width * 0.31, size.height * 0.25);
    final shader = ui.Gradient.radial(center, size.width * 0.92, colors, stops);
    final rect = Offset.zero & size;
    canvas.save();
    canvas.clipPath(Path()..addOval(rect));
    canvas.drawRect(rect, Paint()..shader = shader);
    canvas.save();
    canvas.translate(size.width / 2, size.height / 2);
    canvas.rotate(-26 * math.pi / 180);
    canvas.scale(0.88, 1);
    canvas.drawOval(
      Rect.fromCircle(center: Offset.zero, radius: size.width * 0.38),
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 1
        ..color = Colors.white.withValues(alpha: 0.42),
    );
    canvas.restore();
    canvas.save();
    canvas.translate(size.width / 2, size.height / 2);
    canvas.rotate(-33 * math.pi / 180);
    canvas.drawOval(
      Rect.fromCenter(center: Offset.zero, width: size.width * 1.8, height: size.height * 0.56),
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 1.5
        ..color = Colors.white.withValues(alpha: 0.62),
    );
    canvas.restore();
    canvas.drawCircle(
      Offset(size.width * 0.31, size.height * 0.24),
      size.width * 0.30,
      Paint()
        ..shader = ui.Gradient.radial(
          Offset(size.width * 0.31, size.height * 0.24),
          size.width * 0.30,
          [Colors.white.withValues(alpha: 0.64), Colors.white.withValues(alpha: 0)],
        ),
    );
    canvas.restore();
  }

  @override
  bool shouldRepaint(covariant _OrbPainter old) => old.colors != colors || old.stops != stops;
}

// ─────────────────────────────── 动态心绪条 ───────────────────────────────

class _EmotionMixCard extends StatelessWidget {
  const _EmotionMixCard({
    required this.s,
    required this.skin,
    required this.view,
    required this.active,
  });

  final AppStrings s;
  final MoodPanelSkin skin;
  final _AffectSnapshot? view;
  final bool active;

  @override
  Widget build(BuildContext context) {
    final keys = view?.emotionKeys ?? MoodPalette.linreEmotionOrder;
    return moodPanelFrame(
      skin,
      key: const ValueKey('mood-emotions'),
      padding: const EdgeInsets.fromLTRB(22, 20, 22, 16),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          MoodPanelTop(
            icon: Icons.layers_outlined,
            title: s.moodEmotionsTitle,
            caption: s.moodEmotionsCaption,
            skin: skin,
          ),
          const SizedBox(height: 14),
          Expanded(
            child: active
                ? Column(
                    children: [
                      for (final key in keys)
                        Expanded(
                          child: _EmotionBar(
                            s: s,
                            skin: skin,
                            emotionKey: key,
                            value: view?.emotions[key] ?? 0,
                          ),
                        ),
                    ],
                  )
                : Center(
                    child: Text(
                      s.moodEmotionsEmpty,
                      textAlign: TextAlign.center,
                      style: TextStyle(fontSize: 11.5, height: 1.6, color: skin.mutedSoft),
                    ),
                  ),
          ),
          const SizedBox(height: 10),
          Text(s.moodEmotionsNote, style: TextStyle(fontSize: 10, height: 1.5, color: skin.mutedSoft)),
        ],
      ),
    );
  }
}

class _EmotionBar extends StatelessWidget {
  const _EmotionBar({
    required this.s,
    required this.skin,
    required this.emotionKey,
    required this.value,
  });

  final AppStrings s;
  final MoodPanelSkin skin;
  final String emotionKey;
  final double value;

  @override
  Widget build(BuildContext context) {
    final color = skin.palette.emotionColor(emotionKey);
    final v = value.clamp(0.0, 1.0).toDouble();
    return Row(
      children: [
        SizedBox(
          width: 70,
          child: Row(
            children: [
              Container(
                width: 7,
                height: 7,
                decoration: BoxDecoration(
                  color: color,
                  shape: BoxShape.circle,
                  boxShadow: [BoxShadow(color: color.withValues(alpha: 0.13), spreadRadius: 3)],
                ),
              ),
              const SizedBox(width: 8),
              Flexible(
                child: Text(
                  s.moodEmotion(emotionKey),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(fontSize: 12, fontWeight: FontWeight.w500, color: skin.ink),
                ),
              ),
            ],
          ),
        ),
        const SizedBox(width: 12),
        Expanded(
          child: SizedBox(
            height: 6,
            child: ClipRRect(
              borderRadius: BorderRadius.circular(99),
              child: Stack(
                fit: StackFit.expand,
                children: [
                  ColoredBox(color: skin.track),
                  TweenAnimationBuilder<double>(
                    tween: Tween<double>(begin: 0, end: v),
                    duration: const Duration(milliseconds: 550),
                    curve: Curves.easeOutCubic,
                    builder: (context, animated, _) => Align(
                      alignment: Alignment.centerLeft,
                      child: FractionallySizedBox(
                        widthFactor: animated.clamp(0.0, 1.0),
                        heightFactor: 1,
                        child: DecoratedBox(
                          decoration: BoxDecoration(
                            color: color,
                            borderRadius: BorderRadius.circular(99),
                          ),
                        ),
                      ),
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
        const SizedBox(width: 12),
        SizedBox(
          width: 40,
          child: Text(
            '${(v * 100).round()}%',
            textAlign: TextAlign.right,
            style: TextStyle(
              fontSize: 11,
              fontWeight: FontWeight.w700,
              color: skin.muted,
              fontFeatures: const [FontFeature.tabularFigures()],
            ),
          ),
        ),
      ],
    );
  }
}

// ─────────────────────────────── 心境轨迹 ───────────────────────────────

class _TimelineCard extends StatefulWidget {
  const _TimelineCard({
    required this.s,
    required this.skin,
    required this.view,
    required this.active,
  });

  final AppStrings s;
  final MoodPanelSkin skin;
  final _AffectSnapshot? view;
  final bool active;

  @override
  State<_TimelineCard> createState() => _TimelineCardState();
}

class _TimelineCardState extends State<_TimelineCard> {
  bool _week = false;

  @override
  Widget build(BuildContext context) {
    final s = widget.s;
    final skin = widget.skin;
    final now = clock.now();
    final history =
        widget.active ? (widget.view?.history ?? const <_HistoryPoint>[]) : const <_HistoryPoint>[];
    final points = <_ChartPoint>[];
    final labels = <String>[];
    final fractions = <double>[];
    double? delta;

    if (!_week) {
      final rawToday = <_HistoryPoint>[];
      for (final point in history) {
        final at = DateTime.fromMillisecondsSinceEpoch(point.atMs);
        if (at.year == now.year && at.month == now.month && at.day == now.day) {
          rawToday.add(point);
        }
      }
      rawToday.sort((a, b) => a.atMs.compareTo(b.atMs));
      final today = collapseNearbyHistory(rawToday, (point) => point.atMs);
      if (today.length >= 2) {
        final first = today.first.atMs;
        final last = today.last.atMs;
        final span = last - first;
        for (final point in today) {
          final x = span == 0 ? 0.5 : (point.atMs - first) / span;
          points.add(_ChartPoint(x.clamp(0.0, 1.0), point.valence));
        }
        final rawIndexes = <int>{
          0,
          (today.length * 0.25).round(),
          (today.length * 0.5).round(),
          (today.length * 0.75).round(),
          today.length - 1,
        };
        final indexes = rawIndexes
            .map((index) => math.min(math.max(index, 0), today.length - 1))
            .toSet()
            .toList()
          ..sort();
        for (final index in indexes) {
          labels.add(_hourLabel(DateTime.fromMillisecondsSinceEpoch(today[index].atMs)));
          fractions.add(points[index].x);
        }
        delta = today.last.valence - today.first.valence;
      }
    } else {
      final start = DateTime(now.year, now.month, now.day).subtract(const Duration(days: 6));
      final dayValues = <double?>[];
      for (var i = 0; i < 7; i += 1) {
        final day = start.add(Duration(days: i));
        double? value;
        for (final point in history) {
          final at = DateTime.fromMillisecondsSinceEpoch(point.atMs);
          if (at.year == day.year && at.month == day.month && at.day == day.day) {
            value = point.valence;
          }
        }
        dayValues.add(value);
        labels.add(_weekday(s, day.weekday));
        fractions.add(i / 6);
      }
      final filled = <_ChartPoint>[];
      double? firstValue;
      for (var i = 0; i < 7; i += 1) {
        final value = dayValues[i];
        if (value == null) continue;
        firstValue ??= value;
        filled.add(_ChartPoint(i / 6, value));
        delta = value - firstValue;
      }
      if (filled.length >= 2) points.addAll(filled);
      if (filled.length < 2) delta = null;
    }

    final enough = points.length >= 2;
    final current = widget.active ? widget.view?.valence : null;
    final flat = delta != null && delta.abs() < 0.005;
    final up = (delta ?? 0) >= 0;

    return moodPanelFrame(
      skin,
      key: const ValueKey('mood-timeline'),
      padding: const EdgeInsets.fromLTRB(22, 20, 22, 14),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          MoodPanelTop(
            icon: Icons.show_chart_rounded,
            title: s.moodTimelineTitle,
            skin: skin,
            trailing: _RangeTabs(
              s: s,
              skin: skin,
              week: _week,
              onChanged: (week) => setState(() => _week = week),
            ),
          ),
          const SizedBox(height: 6),
          Row(
            crossAxisAlignment: CrossAxisAlignment.baseline,
            textBaseline: TextBaseline.alphabetic,
            children: [
              Text(
                current == null ? s.dash : _signed(current),
                style: TextStyle(
                  fontSize: 23,
                  fontWeight: FontWeight.w700,
                  color: skin.statValue,
                  fontFeatures: const [FontFeature.tabularFigures()],
                ),
              ),
              const SizedBox(width: 9),
              if (delta != null && !flat)
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 4),
                  decoration: BoxDecoration(
                    color: up ? skin.deltaUpBg : skin.deltaDownBg,
                    borderRadius: BorderRadius.circular(5),
                  ),
                  child: Text(
                    s.moodChartDelta(up, _signed(delta)),
                    style: TextStyle(
                      fontSize: 10,
                      fontWeight: FontWeight.w700,
                      color: up ? skin.deltaUp : skin.deltaDown,
                    ),
                  ),
                )
              else if (delta != null)
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 4),
                  decoration: BoxDecoration(
                    color: skin.chipBg,
                    borderRadius: BorderRadius.circular(5),
                  ),
                  child: Text(
                    s.moodChartFlat,
                    style: TextStyle(fontSize: 10, fontWeight: FontWeight.w600, color: skin.muted),
                  ),
                ),
              const SizedBox(width: 9),
              if (current != null)
                Flexible(
                  child: Text(
                    _week ? s.moodChartInfoWeek : s.moodChartInfoToday,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(fontSize: 10, color: skin.mutedSoft),
                  ),
                ),
            ],
          ),
          const SizedBox(height: 6),
          Expanded(
            child: enough
                ? CustomPaint(
                    key: const ValueKey('mood-chart'),
                    painter: _MoodChartPainter(
                      points: points,
                      line: skin.chartLine,
                      grid: skin.chartGrid,
                      areaTop: skin.chartAreaTop,
                      areaBottom: skin.chartAreaBottom,
                      dotFill: skin.card,
                    ),
                    size: Size.infinite,
                  )
                : Center(
                    child: Text(
                      _week ? s.moodChartEmptyWeek : s.moodChartEmptyToday,
                      textAlign: TextAlign.center,
                      style: TextStyle(fontSize: 11.5, color: skin.mutedSoft),
                    ),
                  ),
          ),
          const SizedBox(height: 2),
          SizedBox(
            height: 14,
            child: LayoutBuilder(
              builder: (context, constraints) {
                if (!enough || labels.isEmpty) return const SizedBox.shrink();
                final width = constraints.maxWidth;
                return Stack(
                  clipBehavior: Clip.none,
                  children: [
                    for (var i = 0; i < labels.length; i++)
                      Positioned(
                        left: (fractions[i] * width - 22).clamp(0.0, math.max(0.0, width - 44)),
                        width: 44,
                        top: 0,
                        child: Text(
                          labels[i],
                          textAlign: TextAlign.center,
                          maxLines: 1,
                          style: TextStyle(fontSize: 10, color: skin.mutedSoft),
                        ),
                      ),
                  ],
                );
              },
            ),
          ),
        ],
      ),
    );
  }
}

class _RangeTabs extends StatelessWidget {
  const _RangeTabs({
    required this.s,
    required this.skin,
    required this.week,
    required this.onChanged,
  });

  final AppStrings s;
  final MoodPanelSkin skin;
  final bool week;
  final ValueChanged<bool> onChanged;

  @override
  Widget build(BuildContext context) {
    final labels = [s.moodRangeToday, s.moodRangeWeek];
    return Container(
      padding: const EdgeInsets.all(3),
      decoration: BoxDecoration(
        color: skin.tabBg,
        borderRadius: BorderRadius.circular(9),
        border: Border.all(color: skin.edge),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          for (var i = 0; i < 2; i++)
            InkWell(
              borderRadius: BorderRadius.circular(6),
              onTap: () => onChanged(i == 1),
              child: AnimatedContainer(
                duration: const Duration(milliseconds: 140),
                padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 7),
                decoration: BoxDecoration(
                  color: (i == 1) == week ? skin.card : Colors.transparent,
                  borderRadius: BorderRadius.circular(6),
                  boxShadow: (i == 1) == week ? skin.tabShadow : null,
                ),
                child: Text(
                  labels[i],
                  style: TextStyle(
                    fontSize: 10,
                    fontWeight: (i == 1) == week ? FontWeight.w700 : FontWeight.w500,
                    color: (i == 1) == week ? skin.tabActive : skin.mutedSoft,
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }
}

class _ChartPoint {
  const _ChartPoint(this.x, this.value);

  final double x;
  final double value;
}

/// 同一小段时间内的相邻评价合并成后一条（保留最新值），避免时间轴按真实跨度铺开时出现竖刺。
@visibleForTesting
List<T> collapseNearbyHistory<T>(
  List<T> items,
  int Function(T) atMsOf, {
  int minGapMs = 120000,
}) {
  final out = <T>[];
  for (final item in items) {
    if (out.isNotEmpty && atMsOf(item) - atMsOf(out.last) < minGapMs) {
      out[out.length - 1] = item;
    } else {
      out.add(item);
    }
  }
  return out;
}

class _MoodChartPainter extends CustomPainter {
  _MoodChartPainter({
    required this.points,
    required this.line,
    required this.grid,
    required this.areaTop,
    required this.areaBottom,
    required this.dotFill,
  });

  final List<_ChartPoint> points;
  final Color line;
  final Color grid;
  final Color areaTop;
  final Color areaBottom;
  final Color dotFill;

  @override
  void paint(Canvas canvas, Size size) {
    const top = 6.0;
    const bottom = 10.0;
    final height = size.height - top - bottom;
    if (height <= 0 || size.width <= 0) return;
    double yFor(double value) => top + (0.8 - value.clamp(-0.8, 0.8)) / 1.6 * height;

    final gridPaint = Paint()
      ..color = grid
      ..strokeWidth = 1;
    for (final fraction in const [0.22, 0.5, 0.78]) {
      _dashedLine(
        canvas,
        Offset(0, top + height * fraction),
        Offset(size.width, top + height * fraction),
        gridPaint,
      );
    }

    final offsets = <Offset>[
      for (final point in points) Offset(point.x * size.width, yFor(point.value)),
    ];
    if (offsets.length < 2) return;
    final path = _smoothPath(offsets);
    final area = Path.from(path)
      ..lineTo(offsets.last.dx, size.height)
      ..lineTo(offsets.first.dx, size.height)
      ..close();
    canvas.drawPath(
      area,
      Paint()
        ..shader = ui.Gradient.linear(
          Offset(0, top),
          Offset(0, size.height),
          [areaTop, areaBottom],
        ),
    );
    canvas.drawPath(
      path,
      Paint()
        ..color = line
        ..style = PaintingStyle.stroke
        ..strokeWidth = 2.5
        ..strokeCap = StrokeCap.round
        ..strokeJoin = StrokeJoin.round,
    );
    canvas.drawCircle(offsets.last, 4.8, Paint()..color = dotFill);
    canvas.drawCircle(
      offsets.last,
      4.8,
      Paint()
        ..color = line
        ..style = PaintingStyle.stroke
        ..strokeWidth = 2.6,
    );
  }

  Path _smoothPath(List<Offset> offsets) {
    final path = Path()..moveTo(offsets.first.dx, offsets.first.dy);
    for (var i = 0; i < offsets.length - 1; i += 1) {
      final a = offsets[math.max(0, i - 1)];
      final b = offsets[i];
      final c = offsets[i + 1];
      final e = offsets[math.min(offsets.length - 1, i + 2)];
      path.cubicTo(
        b.dx + (c.dx - a.dx) / 6,
        b.dy + (c.dy - a.dy) / 6,
        c.dx - (e.dx - b.dx) / 6,
        c.dy - (e.dy - b.dy) / 6,
        c.dx,
        c.dy,
      );
    }
    return path;
  }

  void _dashedLine(Canvas canvas, Offset from, Offset to, Paint paint) {
    const dash = 3.0;
    const gap = 6.0;
    var x = from.dx;
    while (x < to.dx) {
      final end = math.min(x + dash, to.dx);
      canvas.drawLine(Offset(x, from.dy), Offset(end, to.dy), paint);
      x += dash + gap;
    }
  }

  @override
  bool shouldRepaint(covariant _MoodChartPainter old) =>
      old.points != points ||
      old.line != line ||
      old.grid != grid ||
      old.areaTop != areaTop ||
      old.areaBottom != areaBottom ||
      old.dotFill != dotFill;
}

// ─────────────────────────────── 最近的影响 ───────────────────────────────

class _FactorsCard extends StatelessWidget {
  const _FactorsCard({
    required this.s,
    required this.skin,
    required this.view,
    required this.active,
    required this.onOpen,
  });

  final AppStrings s;
  final MoodPanelSkin skin;
  final _AffectSnapshot? view;
  final bool active;
  final VoidCallback? onOpen;

  @override
  Widget build(BuildContext context) {
    final current = view;
    final causes = active && current != null ? _causesOf(current) : const <_CauseView>[];
    return moodPanelFrame(
      skin,
      key: const ValueKey('mood-factors'),
      padding: const EdgeInsets.fromLTRB(22, 20, 22, 14),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          MoodPanelTop(
            icon: Icons.chat_bubble_outline_rounded,
            title: s.moodFactorsTitle,
            caption: s.moodFactorsCaption,
            skin: skin,
          ),
          const SizedBox(height: 10),
          Expanded(
            child: causes.isEmpty
                ? Center(
                    child: Text(
                      s.moodFactorsEmpty,
                      textAlign: TextAlign.center,
                      style: TextStyle(fontSize: 11.5, height: 1.6, color: skin.mutedSoft),
                    ),
                  )
                : Column(
                    children: [
                      for (final cause in causes.take(5))
                        Expanded(
                          child: _FactorRow(s: s, skin: skin, cause: cause, onTap: onOpen),
                        ),
                    ],
                  ),
          ),
        ],
      ),
    );
  }
}

class _FactorRow extends StatefulWidget {
  const _FactorRow({
    required this.s,
    required this.skin,
    required this.cause,
    required this.onTap,
  });

  final AppStrings s;
  final MoodPanelSkin skin;
  final _CauseView cause;
  final VoidCallback? onTap;

  @override
  State<_FactorRow> createState() => _FactorRowState();
}

class _FactorRowState extends State<_FactorRow> {
  bool _hovered = false;

  @override
  Widget build(BuildContext context) {
    final s = widget.s;
    final skin = widget.skin;
    final cause = widget.cause;
    final tone = _toneOf(cause.reasonCode, skin.palette);
    final at = DateTime.fromMillisecondsSinceEpoch(cause.evaluatedAtMs);
    return MouseRegion(
      cursor: widget.onTap == null ? MouseCursor.defer : SystemMouseCursors.click,
      onEnter: (_) => setState(() => _hovered = true),
      onExit: (_) => setState(() => _hovered = false),
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: widget.onTap,
        child: AnimatedContainer(
          duration: const Duration(milliseconds: 140),
          padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 5),
          decoration: BoxDecoration(
            color: _hovered ? skin.hover : Colors.transparent,
            borderRadius: BorderRadius.circular(11),
          ),
          child: Row(
            children: [
              Container(
                width: 30,
                height: 30,
                decoration: BoxDecoration(color: tone.bg, borderRadius: BorderRadius.circular(10)),
                child: Icon(tone.icon, size: 15, color: tone.fg),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisAlignment: MainAxisAlignment.center,
                  children: [
                    Text(
                      s.affectReason(cause.reasonCode),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(fontSize: 11.5, fontWeight: FontWeight.w600, color: skin.ink),
                    ),
                    const SizedBox(height: 3),
                    Text(
                      s.moodFactorMeta(
                        '${_two(at.hour)}:${_two(at.minute)}',
                        s.moodSource(_sourceOf(cause.reasonCode)),
                      ),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(fontSize: 9.5, color: skin.mutedSoft),
                    ),
                  ],
                ),
              ),
              const SizedBox(width: 8),
              Text(
                s.moodFactorEffect(s.moodEmotion(cause.dominantEmotion), _signed(cause.strength)),
                style: TextStyle(fontSize: 9.5, fontWeight: FontWeight.w700, color: tone.fg),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _FactorTone {
  const _FactorTone({required this.icon, required this.bg, required this.fg});

  final IconData icon;
  final Color bg;
  final Color fg;
}

_FactorTone _toneOf(String reason, MoodPalette p) => switch (reason) {
      'owner_success' || 'task_success' =>
        _FactorTone(icon: Icons.check_rounded, bg: p.toneGoldBg, fg: p.toneGold),
      'new_discovery' =>
        _FactorTone(icon: Icons.auto_awesome_outlined, bg: p.toneGreenBg, fg: p.toneGreen),
      'friendly_contact' =>
        _FactorTone(icon: Icons.chat_bubble_outline_rounded, bg: p.tonePurpleBg, fg: p.tonePurple),
      'unfriendly_contact' =>
        _FactorTone(icon: Icons.forum_outlined, bg: p.toneRoseBg, fg: p.toneRose),
      'task_failure' =>
        _FactorTone(icon: Icons.report_gmailerrorred_rounded, bg: p.toneGrayBg, fg: p.toneGray),
      _ => _FactorTone(icon: Icons.chat_bubble_outline_rounded, bg: p.toneBlueBg, fg: p.toneBlue),
    };

String _sourceOf(String reason) => switch (reason) {
      'task_success' || 'task_failure' => 'task',
      'new_discovery' => 'discovery',
      'general' => 'general',
      _ => 'chat',
    };

// ─────────────────────────────── 右侧详情浮层 ───────────────────────────────

Future<void> _showDetailSheet(BuildContext context, _AffectSnapshot view) {
  final s = IrmiaStrings.of(context);
  final skin = MoodPanelSkin.of(context);
  return showGeneralDialog<void>(
    context: context,
    barrierDismissible: true,
    barrierLabel: s.moodSheetClose,
    barrierColor: skin.sheetMask,
    transitionDuration: const Duration(milliseconds: 220),
    pageBuilder: (dialogContext, _, __) => Align(
      alignment: Alignment.centerRight,
      child: SizedBox(
        width: 355,
        height: double.infinity,
        child: Material(
          color: skin.sheetBg,
          child: SafeArea(child: _DetailSheet(s: s, skin: skin, view: view)),
        ),
      ),
    ),
    transitionBuilder: (dialogContext, animation, _, child) {
      final curved = CurvedAnimation(parent: animation, curve: Curves.easeOutCubic);
      return SlideTransition(
        position: Tween<Offset>(begin: const Offset(1, 0), end: Offset.zero).animate(curved),
        child: FadeTransition(opacity: animation, child: child),
      );
    },
  );
}

class _DetailSheet extends StatelessWidget {
  const _DetailSheet({required this.s, required this.skin, required this.view});

  final AppStrings s;
  final MoodPanelSkin skin;
  final _AffectSnapshot view;

  @override
  Widget build(BuildContext context) {
    final dominant = _dominantOf(view);
    final causes = _causesOf(view);
    final latest = causes.isEmpty ? null : causes.first;
    final renderLine = view.renderLine?.trim() ?? '';
    final stateTime = view.atMs == null ? s.moodSheetStateTimeMissing : _stateTimeLabel(s, view.atMs!);
    return Padding(
      padding: const EdgeInsets.fromLTRB(24, 22, 24, 20),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Expanded(
                child: Text(
                  s.moodSheetTitle,
                  style: TextStyle(fontSize: 20, fontWeight: FontWeight.w700, color: skin.title),
                ),
              ),
              IconButton(
                tooltip: s.moodSheetClose,
                onPressed: () => Navigator.of(context).pop(),
                icon: const Icon(Icons.close_rounded, size: 19),
                color: skin.muted,
              ),
            ],
          ),
          const SizedBox(height: 2),
          Text(s.moodSheetBlurb, style: TextStyle(fontSize: 11, height: 1.8, color: skin.mutedSoft)),
          const SizedBox(height: 14),
          Expanded(
            child: SingleChildScrollView(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  _DetailBlock(
                    skin: skin,
                    label: s.moodSheetMoodLabel,
                    rows: [
                      _DetailRow(skin: skin, label: s.moodSheetValence, value: _signed(view.valence)),
                      _DetailRow(
                        skin: skin,
                        label: s.moodSheetArousal,
                        value: view.arousal.toStringAsFixed(2),
                      ),
                      _DetailRow(
                        skin: skin,
                        label: s.moodSheetChangeMode,
                        value: s.moodSheetHalfLife,
                      ),
                    ],
                  ),
                  _DetailBlock(
                    skin: skin,
                    label: s.moodSheetPrimaryLabel,
                    rows: [
                      _DetailRow(
                        skin: skin,
                        label: dominant == null ? s.moodEmotionsEmpty : s.moodEmotion(dominant),
                        value: dominant == null ? s.dash : (view.emotions[dominant] ?? 0).toStringAsFixed(2),
                      ),
                      _DetailRow(
                        skin: skin,
                        label: s.moodSheetRecentCause,
                        value: latest == null ? s.moodNoRecentCause : s.affectReason(latest.reasonCode),
                        alignEnd: true,
                      ),
                      _DetailRow(
                        skin: skin,
                        label: s.moodSheetSnapshot,
                        value: s.moodSheetSnapshotValue,
                      ),
                    ],
                  ),
                  _DetailBlock(
                    skin: skin,
                    label: s.moodSheetRequestLabel,
                    rows: [
                      _DetailRow(
                        skin: skin,
                        label: s.moodSheetRenderLine,
                        value: renderLine.isEmpty ? s.moodSheetRenderLineMissing : renderLine,
                      ),
                      _DetailRow(
                        skin: skin,
                        label: s.moodSheetStateTime,
                        value: stateTime,
                        alignEnd: true,
                      ),
                    ],
                  ),
                  Container(
                    width: double.infinity,
                    margin: const EdgeInsets.only(top: 14),
                    padding: const EdgeInsets.all(15),
                    decoration: BoxDecoration(
                      color: skin.soft,
                      borderRadius: BorderRadius.circular(12),
                    ),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          s.moodSheetPrincipleTitle,
                          style: TextStyle(fontSize: 11, fontWeight: FontWeight.w700, color: skin.primary),
                        ),
                        Container(
                          height: 1,
                          color: skin.edge,
                          margin: const EdgeInsets.symmetric(vertical: 8),
                        ),
                        Text(
                          s.moodSheetPrincipleBody,
                          style: TextStyle(fontSize: 11, height: 1.8, color: skin.muted),
                        ),
                      ],
                    ),
                  ),
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class _DetailBlock extends StatelessWidget {
  const _DetailBlock({required this.skin, required this.label, required this.rows});

  final MoodPanelSkin skin;
  final String label;
  final List<_DetailRow> rows;

  @override
  Widget build(BuildContext context) {
    return Container(
      margin: const EdgeInsets.only(bottom: 12),
      padding: const EdgeInsets.fromLTRB(14, 12, 14, 10),
      decoration: BoxDecoration(
        color: skin.card,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: skin.edge),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            label,
            style: TextStyle(
              fontSize: 10,
              fontWeight: FontWeight.w700,
              letterSpacing: 0.5,
              color: skin.mutedSoft,
            ),
          ),
          const SizedBox(height: 8),
          for (final row in rows) row,
        ],
      ),
    );
  }
}

class _DetailRow extends StatelessWidget {
  const _DetailRow({
    required this.skin,
    required this.label,
    required this.value,
    this.alignEnd = false,
  });

  final MoodPanelSkin skin;
  final String label;
  final String value;
  final bool alignEnd;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 4),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Expanded(
            flex: 4,
            child: Text(label, style: TextStyle(fontSize: 11.5, color: skin.muted)),
          ),
          const SizedBox(width: 8),
          Expanded(
            flex: 5,
            child: Text(
              value,
              textAlign: alignEnd ? TextAlign.right : TextAlign.right,
              style: TextStyle(
                fontSize: 11.5,
                fontWeight: FontWeight.w600,
                color: skin.ink,
                fontFeatures: const [FontFeature.tabularFigures()],
              ),
            ),
          ),
        ],
      ),
    );
  }
}

Future<void> _showIntimacySettings(
  BuildContext context, {
  required _IntimacySnapshot view,
  required Future<bool> Function(bool enabled, String level) onSave,
}) {
  final s = IrmiaStrings.of(context);
  var enabled = view.enabled;
  var level = view.maxLevel;
  var saving = false;
  return showDialog<void>(
    context: context,
    builder: (ctx) => StatefulBuilder(
      builder: (ctx, setDialogState) => AlertDialog(
        title: Text(s.intimacySettingsTitle),
        content: SizedBox(
          width: 380,
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              SwitchListTile(
                contentPadding: EdgeInsets.zero,
                title: Text(s.intimacySystem),
                value: enabled,
                onChanged: saving ? null : (v) => setDialogState(() => enabled = v),
              ),
              const SizedBox(height: 8),
              Wrap(
                spacing: 8,
                runSpacing: 8,
                children: [
                  for (final candidate in _IntimacySnapshot.levels)
                    ChoiceChip(
                      label: Text(s.intimacyLevel(candidate)),
                      selected: level == candidate,
                      onSelected: saving ? null : (_) => setDialogState(() => level = candidate),
                    ),
                ],
              ),
            ],
          ),
        ),
        actions: [
          TextButton(
            onPressed: saving ? null : () => Navigator.of(ctx).pop(),
            child: Text(s.cancel),
          ),
          FilledButton(
            onPressed: saving
                ? null
                : () async {
                    setDialogState(() => saving = true);
                    final ok = await onSave(enabled, level);
                    if (ctx.mounted) {
                      if (ok) {
                        Navigator.of(ctx).pop();
                      } else {
                        setDialogState(() => saving = false);
                      }
                    }
                  },
            child: Text(s.confirm),
          ),
        ],
      ),
    ),
  );
}

// ─────────────────────────────── 降级与错误块 ───────────────────────────────

class _PluginUnavailableBlock extends StatelessWidget {
  const _PluginUnavailableBlock({
    super.key,
    required this.s,
    required this.skin,
    required this.title,
    required this.body,
    required this.onRetry,
  });

  final AppStrings s;
  final MoodPanelSkin skin;
  final String title;
  final String body;
  final VoidCallback onRetry;

  @override
  Widget build(BuildContext context) {
    return Center(
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 460),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 24),
          child: moodPanelFrame(
            skin,
            padding: const EdgeInsets.fromLTRB(22, 22, 22, 18),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                MoodSectionBadge(icon: Icons.extension_outlined, skin: skin),
                const SizedBox(height: 12),
                Text(
                  title,
                  textAlign: TextAlign.center,
                  style: TextStyle(fontSize: 15, fontWeight: FontWeight.w700, color: skin.title),
                ),
                const SizedBox(height: 8),
                Text(
                  body,
                  textAlign: TextAlign.center,
                  style: TextStyle(fontSize: 12, height: 1.6, color: skin.muted),
                ),
                const SizedBox(height: 10),
                TextButton(onPressed: onRetry, child: Text(s.retry)),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class _ErrorBlock extends StatelessWidget {
  const _ErrorBlock({
    required this.s,
    required this.skin,
    required this.message,
    required this.onRetry,
  });

  final AppStrings s;
  final MoodPanelSkin skin;
  final String message;
  final VoidCallback onRetry;

  @override
  Widget build(BuildContext context) {
    return Center(
      child: Container(
        width: 460,
        margin: const EdgeInsets.symmetric(horizontal: 24),
        padding: const EdgeInsets.fromLTRB(20, 20, 20, 16),
        decoration: BoxDecoration(
          color: skin.card,
          borderRadius: BorderRadius.circular(MoodPalette.radius),
          border: Border.all(color: skin.edge),
          boxShadow: skin.shadow,
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            const Icon(Icons.error_outline_rounded, size: 28, color: IrmiaTheme.danger),
            const SizedBox(height: 10),
            Text(
              message,
              textAlign: TextAlign.center,
              style: TextStyle(fontSize: 12, height: 1.6, color: skin.ink),
            ),
            const SizedBox(height: 6),
            TextButton(onPressed: onRetry, child: Text(s.retry)),
          ],
        ),
      ),
    );
  }
}

class _InlineError extends StatelessWidget {
  const _InlineError({
    required this.s,
    required this.skin,
    required this.message,
    required this.onRetry,
  });

  final AppStrings s;
  final MoodPanelSkin skin;
  final String message;
  final VoidCallback onRetry;

  @override
  Widget build(BuildContext context) {
    return Container(
      margin: const EdgeInsets.fromLTRB(26, 10, 26, 0),
      padding: const EdgeInsets.fromLTRB(12, 6, 6, 6),
      decoration: BoxDecoration(
        color: IrmiaTheme.danger.withValues(alpha: 0.07),
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: IrmiaTheme.danger.withValues(alpha: 0.28)),
      ),
      child: Row(
        children: [
          const Icon(Icons.error_outline_rounded, size: 15, color: IrmiaTheme.danger),
          const SizedBox(width: 8),
          Expanded(
            child: Text(
              message,
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(fontSize: 11, height: 1.5, color: skin.ink),
            ),
          ),
          TextButton(onPressed: onRetry, child: Text(s.retry)),
        ],
      ),
    );
  }
}

// ─────────────────────────────── 数据模型 ───────────────────────────────

enum _IntimacyFailure { none, load, unsupported, auth, invalid }

class _HistoryPoint {
  const _HistoryPoint({
    required this.atMs,
    required this.valence,
    required this.arousal,
    required this.dominant,
    required this.reasonCode,
    required this.strength,
  });

  final int atMs;
  final double valence;
  final double arousal;
  final String dominant;
  final String reasonCode;
  final double strength;
}

class _CauseView {
  const _CauseView({
    required this.reasonCode,
    required this.dominantEmotion,
    required this.strength,
    required this.evaluatedAtMs,
  });

  final String reasonCode;
  final String dominantEmotion;
  final double strength;
  final int evaluatedAtMs;
}

class _AffectSnapshot {
  const _AffectSnapshot({
    required this.enabled,
    required this.configured,
    required this.evaluatorEnabled,
    required this.updatedAt,
    required this.atMs,
    required this.emotions,
    required this.valence,
    required this.arousal,
    required this.causes,
    required this.history,
    required this.neutral,
    required this.renderLine,
  });

  final bool enabled;
  final bool configured;
  final bool evaluatorEnabled;
  final DateTime? updatedAt;
  final int? atMs;
  final Map<String, double> emotions;
  final double valence;
  final double arousal;
  final List<_CauseView> causes;
  final List<_HistoryPoint> history;
  final bool neutral;
  final String? renderLine;

  bool get hasData => enabled && updatedAt != null;

  /// 动态按后端返回 `emotions` 键序渲染；空对象时回退本地九维顺序。
  List<String> get emotionKeys =>
      emotions.isEmpty ? MoodPalette.linreEmotionOrder : List<String>.unmodifiable(emotions.keys);

  static _AffectSnapshot? parse(Map<String, dynamic> raw) {
    final enabled = raw['enabled'];
    final configured = raw['configured'];
    final evaluator = raw['evaluatorEnabled'];
    final at = raw['atMs'];
    final emotions = raw['emotions'];
    final mood = raw['mood'];
    final causes = raw['causes'];
    if (enabled is! bool ||
        configured is! bool ||
        emotions is! Map ||
        mood is! Map ||
        causes is! List) {
      return null;
    }
    final updatedRaw = raw['updatedAt'];
    if (updatedRaw != null && updatedRaw is! String) return null;
    final valence = mood['valence'];
    final arousal = mood['arousal'];
    if (valence is! num || arousal is! num) return null;
    final parsedEmotions = <String, double>{};
    for (final entry in emotions.entries) {
      final value = entry.value;
      if (value is num) parsedEmotions['${entry.key}'] = value.toDouble();
    }
    final parsedCauses = <_CauseView>[];
    for (final item in causes) {
      if (item is! Map) continue;
      final reason = item['reasonCode'];
      final dominant = item['dominantEmotion'];
      final strength = item['strength'];
      final evaluated = item['evaluatedAtMs'];
      if (reason is! String || dominant is! String || strength is! num || evaluated is! num) {
        continue;
      }
      parsedCauses.add(
        _CauseView(
          reasonCode: reason,
          dominantEmotion: dominant,
          strength: strength.toDouble(),
          evaluatedAtMs: evaluated.toInt(),
        ),
      );
    }
    final parsedHistory = <_HistoryPoint>[];
    final history = raw['history'];
    if (history is List) {
      for (final item in history) {
        if (item is! Map) continue;
        final atPoint = item['atMs'];
        final itemValence = item['valence'];
        final itemArousal = item['arousal'];
        final dominant = item['dominant'];
        if (atPoint is! num ||
            itemValence is! num ||
            itemArousal is! num ||
            dominant is! String) {
          continue;
        }
        final reason = item['reasonCode'];
        final strength = item['strength'];
        parsedHistory.add(
          _HistoryPoint(
            atMs: atPoint.toInt(),
            valence: itemValence.toDouble(),
            arousal: itemArousal.toDouble(),
            dominant: dominant,
            reasonCode: reason is String && reason.isNotEmpty ? reason : 'general',
            strength: strength is num ? strength.toDouble() : 0,
          ),
        );
      }
    }
    parsedHistory.sort((a, b) => a.atMs.compareTo(b.atMs));
    final parsedUpdated = updatedRaw == null ? null : DateTime.tryParse(updatedRaw);
    return _AffectSnapshot(
      enabled: enabled,
      configured: configured,
      evaluatorEnabled: evaluator is bool ? evaluator : true,
      updatedAt: parsedUpdated,
      atMs: at is num ? at.toInt() : null,
      emotions: parsedEmotions,
      valence: valence.toDouble(),
      arousal: arousal.toDouble(),
      causes: parsedCauses,
      history: parsedHistory,
      neutral: raw['neutral'] == true,
      renderLine: raw['renderLine']?.toString(),
    );
  }
}

List<_CauseView> _causesOf(_AffectSnapshot view) {
  if (view.causes.isNotEmpty) return view.causes;
  return <_CauseView>[
    for (final point in view.history.reversed.take(5))
      _CauseView(
        reasonCode: point.reasonCode,
        dominantEmotion: point.dominant,
        strength: point.strength,
        evaluatedAtMs: point.atMs,
      ),
  ];
}

String? _dominantOf(_AffectSnapshot view) {
  if (view.neutral) return null;
  String? best;
  var strongest = 0.0;
  for (final entry in view.emotions.entries) {
    if (entry.value > strongest) {
      strongest = entry.value;
      best = entry.key;
    }
  }
  return strongest >= 0.15 ? best : null;
}

String _headlineKeyOf(String? dominant) => switch (dominant) {
      'joy' || 'pride' => 'joy',
      'warmth' || 'trust' || 'longing' => 'warmth',
      'concern' || 'curiosity' || 'anxiety' => 'concern',
      'shyness' || 'shame' => 'shyness',
      'distress' || 'sadness' => 'distress',
      'irritation' || 'anger' => 'irritation',
      null => 'neutral',
      _ => dominant,
    };

Color _activeColor(String? dominant) {
  final (colors, _) = MoodPalette.orbGradient(dominant);
  return colors[3];
}

String _valenceWord(double value) => value >= 0.35
    ? 'high'
    : value <= -0.15
        ? 'low'
        : 'mid';

String _arousalWord(double value) => value >= 0.57
    ? 'high'
    : value < 0.30
        ? 'low'
        : 'mid';

String _updatedLabel(AppStrings s, DateTime? updatedAt) {
  if (updatedAt == null) return s.moodUpdatedJustNow;
  final minutes = clock.now().difference(updatedAt).inMinutes;
  return minutes <= 0 ? s.moodUpdatedJustNow : s.moodUpdatedMinutesAgo(minutes);
}

String _stateTimeLabel(AppStrings s, int atMs) {
  final at = DateTime.fromMillisecondsSinceEpoch(atMs);
  return '${at.year}-${_two(at.month)}-${_two(at.day)} ${_two(at.hour)}:${_two(at.minute)}'
      ' · ${_updatedLabel(s, at)}';
}

String _signed(double value, {int digits = 2}) {
  final normalized = value.abs() < 0.0005 ? 0.0 : value;
  return '${normalized >= 0 ? '+' : ''}${normalized.toStringAsFixed(digits)}';
}

String _two(int value) => value.toString().padLeft(2, '0');

class _IntimacyCause {
  const _IntimacyCause({
    required this.atMs,
    required this.reasonCode,
    required this.strength,
    required this.label,
  });

  final int atMs;
  final String reasonCode;
  final double strength;
  final String label;
}

class _IntimacySnapshot {
  const _IntimacySnapshot({
    required this.enabled,
    required this.configured,
    required this.maxLevel,
    required this.updatedAt,
    required this.intimacy,
    required this.desire,
    required this.satisfaction,
    required this.restraint,
    required this.phase,
    required this.line,
    required this.labels,
    required this.causes,
  });

  static const List<String> levels = <String>['subtle', 'obvious', 'strong'];
  static const List<String> phases = <String>['calm', 'warm', 'tense', 'estrus'];

  final bool enabled;
  final bool configured;
  final String maxLevel;
  final DateTime? updatedAt;
  final double intimacy;
  final double desire;
  final double satisfaction;
  final double restraint;
  final String phase;
  final String? line;
  final Map<String, String> labels;
  final List<_IntimacyCause> causes;

  double valueOf(String key) => switch (key) {
        'intimacy' => intimacy,
        'desire' => desire,
        'satisfaction' => satisfaction,
        _ => restraint,
      };

  String? labelOf(String key) => labels[key];

  static _IntimacySnapshot? parse(Map<String, dynamic> raw) {
    final enabled = raw['enabled'];
    final configured = raw['configured'];
    final maxLevel = raw['maxLevel'];
    final phase = raw['phase'];
    if (enabled is! bool || configured is! bool) return null;
    if (maxLevel is! String || !levels.contains(maxLevel)) return null;
    if (phase is! String || !phases.contains(phase)) return null;
    final updatedRaw = raw['updatedAt'];
    DateTime? updatedAt;
    if (updatedRaw != null) {
      if (updatedRaw is! String) return null;
      updatedAt = DateTime.tryParse(updatedRaw);
      if (updatedAt == null) return null;
    }
    const keys = <String>['intimacy', 'desire', 'satisfaction', 'restraint'];
    final metrics = <String, double>{};
    for (final key in keys) {
      final v = raw[key];
      if (v is! num || !v.isFinite) return null;
      metrics[key] = v.toDouble().clamp(0.0, 100.0);
    }
    final labels = <String, String>{};
    final rawLabels = raw['labels'];
    if (rawLabels is Map) {
      for (final key in keys) {
        final v = rawLabels[key];
        if (v is String && v.trim().isNotEmpty) labels[key] = v.trim();
      }
    }
    final causes = <_IntimacyCause>[];
    final rawCauses = raw['causes'];
    if (rawCauses is List) {
      for (final item in rawCauses) {
        if (item is! Map) continue;
        final at = item['atMs'];
        final strength = item['strength'];
        if (at is! num || strength is! num) continue;
        causes.add(
          _IntimacyCause(
            atMs: at.toInt(),
            reasonCode: item['reasonCode']?.toString() ?? '',
            strength: strength.toDouble().clamp(0.0, 100.0),
            label: item['label']?.toString() ?? '',
          ),
        );
      }
    }
    causes.sort((a, b) => b.atMs.compareTo(a.atMs));
    final rawLine = raw['line'];
    final line = rawLine is String && rawLine.trim().isNotEmpty ? rawLine.trim() : null;
    return _IntimacySnapshot(
      enabled: enabled,
      configured: configured,
      maxLevel: maxLevel,
      updatedAt: updatedAt,
      intimacy: metrics['intimacy']!,
      desire: metrics['desire']!,
      satisfaction: metrics['satisfaction']!,
      restraint: metrics['restraint']!,
      phase: phase,
      line: line,
      labels: labels,
      causes: causes.take(5).toList(),
    );
  }
}

String _intimacyPhaseLabel(AppStrings s, String phase) => switch (phase) {
      'warm' => s.intimacyPhaseWarm,
      'tense' => s.intimacyPhaseTense,
      'estrus' => s.intimacyPhaseEstrus,
      _ => s.intimacyPhaseCalm,
    };

String _agoLabel(AppStrings s, DateTime at) {
  final diff = clock.now().difference(at);
  if (diff.inMinutes < 1) return s.intimacyJustNow;
  if (diff.inMinutes < 60) return s.intimacyMinutesAgo(diff.inMinutes);
  if (diff.inHours < 24) return s.intimacyHoursAgo(diff.inHours);
  return s.intimacyDaysAgo(diff.inDays);
}

String _hourLabel(DateTime at) => '${_two(at.hour)}:00';

String _weekday(AppStrings s, int weekday) => switch (weekday) {
      DateTime.monday => s.schedWeekdayMon,
      DateTime.tuesday => s.schedWeekdayTue,
      DateTime.wednesday => s.schedWeekdayWed,
      DateTime.thursday => s.schedWeekdayThu,
      DateTime.friday => s.schedWeekdayFri,
      DateTime.saturday => s.schedWeekdaySat,
      _ => s.schedWeekdaySun,
    };
