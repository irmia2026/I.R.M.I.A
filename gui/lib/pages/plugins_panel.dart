import 'package:flutter/material.dart';

import '../i18n/app_strings.dart';
import '../i18n/strings_scope.dart';
import '../theme.dart';
import '../ui_kit.dart';
import 'mood_kit.dart';

List<Map<String, dynamic>> parsePluginsResponse(Object? raw) {
  final Object? items;
  if (raw is List) {
    items = raw;
  } else if (raw is Map && raw['items'] is List) {
    items = raw['items'];
  } else if (raw is Map && raw['plugins'] is List) {
    items = raw['plugins'];
  } else {
    throw const FormatException('plugins response must be an array or contain an items/plugins array');
  }
  return [
    for (final item in items as List)
      if (item is Map) item.cast<String, dynamic>(),
  ];
}

typedef PluginInstall = Future<void> Function(String sourceDir);
typedef PluginCommand = Future<void> Function(String command, String id, String contentHash);

class PluginsPanel extends StatelessWidget {
  const PluginsPanel({
    super.key,
    required this.view,
    required this.busy,
    required this.onInstall,
    required this.onCommand,
    this.reloadingId,
  });

  final Map<String, dynamic> view;
  final bool busy;
  final PluginInstall onInstall;
  final PluginCommand onCommand;
  final String? reloadingId;

  @override
  Widget build(BuildContext context) {
    final s = IrmiaStrings.of(context);
    final mood = MoodPalette.of(context);
    final items = [
      for (final item in view['items'] as List? ?? const [])
        if (item is Map) item.cast<String, dynamic>(),
    ];
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        _header(context, s),
        Padding(
          padding: const EdgeInsets.only(bottom: 12),
          child: Text(
            s.extPluginSummary(items.length),
            style: TextStyle(fontSize: 12.5, color: mood.muted),
          ),
        ),
        if (items.isEmpty)
          StateBlock.empty(
            key: const ValueKey('plugins-empty'),
            icon: Icons.extension_outlined,
            message: s.extPluginEmpty,
            hint: s.extPluginEmptyHint,
            padding: const EdgeInsets.symmetric(vertical: 14),
          )
        else
          for (final item in items)
            _PluginCard(
              item: item,
              busy: busy,
              reloading: reloadingId != null && reloadingId == _id(item),
              onReview: _review,
              onAction: _action,
              onReload: _reload,
            ),
      ],
    );
  }

  Widget _header(BuildContext context, AppStrings s) {
    final mood = MoodPalette.of(context);
    return Padding(
      padding: const EdgeInsets.only(bottom: 14),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          MoodPanelTop(
            icon: Icons.extension_outlined,
            title: s.extSectionPlugins,
            trailing: FilledButton.icon(
              key: const ValueKey('plugin-install'),
              onPressed: busy ? null : () => _install(context),
              icon: const Icon(Icons.add_rounded, size: 16),
              label: Text(s.extPluginInstall, style: const TextStyle(fontSize: 12.5)),
              style: FilledButton.styleFrom(
                padding: const EdgeInsets.symmetric(horizontal: 14),
                minimumSize: const Size(0, 34),
                tapTargetSize: MaterialTapTargetSize.shrinkWrap,
              ),
            ),
          ),
          const SizedBox(height: 6),
          Text(
            s.extSectionPluginsBlurb,
            style: TextStyle(fontSize: 12, height: 1.5, color: mood.muted),
          ),
        ],
      ),
    );
  }

  Future<void> _install(BuildContext context) async {
    final s = IrmiaStrings.read(context);
    final controller = TextEditingController();
    var submitted = false;
    String? error;
    await showDialog<void>(
      context: context,
      builder: (dialogContext) => StatefulBuilder(
        builder: (context, setDialogState) {
          return AlertDialog(
            constraints: const BoxConstraints(minWidth: 420, maxWidth: 560),
            title: Text(s.extPluginInstallTitle, style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w600)),
            content: TextField(
              key: const ValueKey('plugin-source-dir'),
              controller: controller,
              autofocus: true,
              decoration: InputDecoration(
                labelText: s.extPluginSourceDir,
                hintText: s.extPluginSourceHint,
                border: const OutlineInputBorder(),
                errorText: error,
              ),
            ),
            actions: [
              TextButton(onPressed: () => Navigator.of(dialogContext).pop(), child: Text(s.cancel)),
              FilledButton(
                key: const ValueKey('plugin-install-submit'),
                onPressed: () {
                  if (!_absoluteDirectory(controller.text.trim())) {
                    setDialogState(() => error = s.extPluginAbsoluteRequired);
                    return;
                  }
                  submitted = true;
                  Navigator.of(dialogContext).pop();
                },
                child: Text(s.extPluginInstall),
              ),
            ],
          );
        },
      ),
    );
    if (submitted) await onInstall(controller.text.trim());
    controller.dispose();
  }

  Future<void> _review(BuildContext context, Map<String, dynamic> item) async {
    final s = IrmiaStrings.read(context);
    final id = _id(item);
    final hash = _hash(item);
    final routes = _routesList(item);
    final commands = _commandsList(item);
    final permissions = _permissionsList(item);
    final net = _netAllowList(item);
    final hooks = _hooksList(item);
    final runtime = _runtimeSummary(item, s.extPluginReviewNone);

    final confirmed = await showDialog<bool>(
      context: context,
      builder: (dialogContext) {
        final mood = MoodPalette.of(dialogContext);
        Widget factRow(String label, String value) => Padding(
              padding: const EdgeInsets.only(top: 8),
              child: Container(
                width: double.infinity,
                padding: const EdgeInsets.fromLTRB(10, 8, 10, 8),
                decoration: BoxDecoration(
                  color: mood.chipBg,
                  borderRadius: BorderRadius.circular(IrmiaTheme.radiusCtl),
                  border: Border.all(color: mood.edge),
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      label,
                      style: TextStyle(fontSize: 11.5, fontWeight: FontWeight.w600, color: mood.muted),
                    ),
                    const SizedBox(height: 3),
                    SelectableText(
                      value,
                      style: TextStyle(fontFamily: 'monospace', fontSize: 12, height: 1.5, color: mood.ink),
                    ),
                  ],
                ),
              ),
            );

        return AlertDialog(
          constraints: const BoxConstraints(minWidth: 440, maxWidth: 600),
          title: Text(s.extPluginReviewTitle(id), style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w600)),
          content: SingleChildScrollView(
            key: const ValueKey('plugin-review-checklist'),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisSize: MainAxisSize.min,
              children: [
                Text(
                  s.extPluginReviewBody(id, hash),
                  style: TextStyle(fontSize: 13, height: 1.7, color: mood.muted),
                ),
                const SizedBox(height: 6),
                factRow(
                  s.extPluginReviewRoutesLabel,
                  routes.isEmpty ? s.extPluginReviewNone : routes.join('\n'),
                ),
                factRow(
                  s.extPluginReviewCommandsLabel,
                  commands.isEmpty ? s.extPluginReviewNone : commands.join(', '),
                ),
                factRow(
                  s.extPluginReviewPermissionsLabel,
                  permissions.isEmpty ? s.extPluginReviewNone : permissions.join(', '),
                ),
                factRow(
                  s.extPluginReviewNetAllowLabel,
                  net.isEmpty ? s.extPluginReviewNone : net.join(', '),
                ),
                factRow(
                  s.extPluginReviewHooksLabel,
                  hooks.isEmpty ? s.extPluginReviewNone : hooks.join(', '),
                ),
                factRow(
                  s.extPluginReviewRuntimeLabel,
                  runtime,
                ),
              ],
            ),
          ),
          actions: [
            TextButton(onPressed: () => Navigator.of(dialogContext).pop(false), child: Text(s.cancel)),
            FilledButton.tonal(
              key: const ValueKey('plugin-review-confirm'),
              onPressed: () => Navigator.of(dialogContext).pop(true),
              child: Text(s.extPluginReview),
            ),
          ],
        );
      },
    );
    if (confirmed == true) await onCommand('plugin-confirm', id, hash);
  }

  Future<void> _action(BuildContext context, Map<String, dynamic> item, String command) async {
    final s = IrmiaStrings.read(context);
    final id = _id(item);
    final enable = command == 'plugin-enable';
    final uninstall = command == 'plugin-uninstall';
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (dialogContext) {
        final scheme = Theme.of(dialogContext).colorScheme;
        return AlertDialog(
          title: Text(
            uninstall
                ? s.extPluginUninstallTitle(id)
                : enable
                    ? s.extPluginEnableTitle(id)
                    : s.extPluginDisableTitle(id),
            style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w600),
          ),
          content: Text(
            uninstall ? s.extPluginUninstallBody : s.extPluginRestartBody,
            style: TextStyle(fontSize: 13, height: 1.7, color: scheme.onSurfaceVariant),
          ),
          actions: [
            TextButton(onPressed: () => Navigator.of(dialogContext).pop(false), child: Text(s.cancel)),
            FilledButton.tonal(
              key: const ValueKey('plugin-action-confirm'),
              onPressed: () => Navigator.of(dialogContext).pop(true),
              style: enable ? null : FilledButton.styleFrom(backgroundColor: scheme.error, foregroundColor: scheme.onError),
              child: Text(
                uninstall
                    ? s.extPluginUninstall
                    : enable
                        ? s.extPluginEnable
                        : s.extPluginDisable,
              ),
            ),
          ],
        );
      },
    );
    if (confirmed == true) await onCommand(command, id, _hash(item));
  }

  Future<void> _reload(BuildContext context, Map<String, dynamic> item) =>
      onCommand('plugin-reload', _id(item), _hash(item));
}

class _PluginCard extends StatelessWidget {
  const _PluginCard({
    required this.item,
    required this.busy,
    required this.reloading,
    required this.onReview,
    required this.onAction,
    required this.onReload,
  });

  final Map<String, dynamic> item;
  final bool busy;
  final bool reloading;
  final Future<void> Function(BuildContext, Map<String, dynamic>) onReview;
  final Future<void> Function(BuildContext, Map<String, dynamic>, String) onAction;
  final Future<void> Function(BuildContext, Map<String, dynamic>) onReload;

  @override
  Widget build(BuildContext context) {
    final s = IrmiaStrings.of(context);
    final scheme = Theme.of(context).colorScheme;
    final mood = MoodPalette.of(context);
    final id = _id(item);
    final state = '${item['state'] ?? ''}';
    final manifest = _manifest(item);
    final contributions = manifest['contributions'] is Map
        ? (manifest['contributions'] as Map).cast<String, dynamic>()
        : const <String, dynamic>{};
    final skills = contributions['skills'] is List ? (contributions['skills'] as List).length : 0;
    final hooks = '${contributions['hooks'] ?? ''}'.isEmpty ? 0 : 1;
    final mcp = '${contributions['mcp'] ?? ''}'.isEmpty ? 0 : 1;
    final permissions = _permissionsList(item);
    final net = _netAllowList(item);
    final routes = _routesList(item);
    final namedHooks = _hookPoints(manifest['hooks']);
    final runtime = _runtimeSummary(item, s.extPluginReviewNone);
    final problems = [for (final value in item['problems'] as List? ?? const []) '$value'];
    final circuit = item['circuit'] is Map ? (item['circuit'] as Map).cast<String, dynamic>() : null;

    final actionTextStyle = const TextStyle(fontSize: 12.5, height: 1.0, fontWeight: FontWeight.w500);
    final actionShape = RoundedRectangleBorder(borderRadius: BorderRadius.circular(IrmiaTheme.radiusCtl));
    ButtonStyle actionStyle({Color? foregroundColor}) => TextButton.styleFrom(
          foregroundColor: foregroundColor,
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 0),
          minimumSize: const Size(0, 32),
          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
          visualDensity: VisualDensity.compact,
          shape: actionShape,
          textStyle: actionTextStyle,
        );

    return Padding(
      padding: const EdgeInsets.only(bottom: 12),
      child: MoodPanelFrame(
        key: ValueKey('plugin-$id'),
        padding: const EdgeInsets.fromLTRB(16, 13, 12, 14),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              crossAxisAlignment: CrossAxisAlignment.center,
              children: [
                Expanded(
                  child: Wrap(
                    spacing: 8,
                    runSpacing: 6,
                    crossAxisAlignment: WrapCrossAlignment.center,
                    children: [
                      Text(
                        id,
                        style: TextStyle(
                          fontFamily: 'monospace',
                          fontSize: 14,
                          fontWeight: FontWeight.w600,
                          color: mood.heading,
                        ),
                      ),
                      _badge(s.extPluginState(state), _stateColor(scheme, state)),
                      if (item['requiresRestart'] == true) _badge(s.extPluginRestartRequired, IrmiaTheme.warn),
                    ],
                  ),
                ),
                const SizedBox(width: 8),
                Row(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.center,
                  children: [
                    Tooltip(
                      message: s.extPluginReloadTooltip,
                      child: TextButton.icon(
                        key: ValueKey('plugin-reload-$id'),
                        onPressed: busy ? null : () => onReload(context, item),
                        style: actionStyle(foregroundColor: mood.primary),
                        icon: reloading
                            ? SizedBox(
                                width: 13,
                                height: 13,
                                child: CircularProgressIndicator(strokeWidth: 1.8, color: mood.primary),
                              )
                            : const Icon(Icons.refresh_rounded, size: 15),
                        label: Text(
                          reloading ? s.extPluginReloading : s.extPluginReload,
                          style: actionTextStyle,
                        ),
                      ),
                    ),
                    const SizedBox(width: 2),
                    TextButton(
                      key: ValueKey('plugin-uninstall-$id'),
                      onPressed: busy ? null : () => onAction(context, item, 'plugin-uninstall'),
                      style: actionStyle(foregroundColor: IrmiaTheme.danger),
                      child: Text(s.extPluginUninstall, style: actionTextStyle),
                    ),
                    if (state == 'untrusted') ...[
                      const SizedBox(width: 2),
                      TextButton(
                        key: ValueKey('plugin-review-$id'),
                        onPressed: busy ? null : () => onReview(context, item),
                        style: actionStyle(),
                        child: Text(s.extPluginReview, style: actionTextStyle),
                      ),
                    ] else if (state == 'disabled') ...[
                      const SizedBox(width: 2),
                      TextButton(
                        key: ValueKey('plugin-enable-$id'),
                        onPressed: busy ? null : () => onAction(context, item, 'plugin-enable'),
                        style: actionStyle(),
                        child: Text(s.extPluginEnable, style: actionTextStyle),
                      ),
                    ] else if (state == 'enabled' || state == 'quarantined' || state == 'probing') ...[
                      const SizedBox(width: 2),
                      TextButton(
                        key: ValueKey('plugin-disable-$id'),
                        onPressed: busy ? null : () => onAction(context, item, 'plugin-disable'),
                        style: actionStyle(),
                        child: Text(s.extPluginDisable, style: actionTextStyle),
                      ),
                    ],
                  ],
                ),
              ],
            ),
            const SizedBox(height: 5),
            SelectableText(
              s.extPluginVersionHash('${manifest['version'] ?? '—'}', _hash(item)),
              style: TextStyle(fontFamily: 'monospace', fontSize: 11.5, height: 1.5, color: mood.muted),
            ),
            const SizedBox(height: 4),
            Text(
              s.extPluginContributions(skills, hooks, mcp),
              style: TextStyle(fontSize: 12.5, height: 1.5, color: mood.ink),
            ),
            const SizedBox(height: 4),
            Text(
              '${s.extPluginPermissionsLabel}: ${permissions.isEmpty ? s.extPluginReviewNone : permissions.join(', ')}',
              style: TextStyle(fontSize: 12, height: 1.5, color: mood.muted),
            ),
            Text(
              '${s.extPluginReviewNetAllowLabel}: ${net.isEmpty ? s.extPluginReviewNone : net.join(', ')} · '
              '${s.extPluginReviewRuntimeLabel}: $runtime',
              style: TextStyle(fontSize: 12, height: 1.5, color: mood.muted),
            ),
            Text(
              '${s.extPluginReviewRoutesLabel}: ${routes.isEmpty ? s.extPluginReviewNone : routes.join(', ')}',
              style: TextStyle(fontSize: 12, height: 1.5, color: mood.muted),
            ),
            if (namedHooks.isNotEmpty)
              Text(
                '${s.extPluginReviewHooksLabel}: ${namedHooks.join(', ')}',
                style: TextStyle(fontSize: 12, height: 1.5, color: mood.muted),
              ),
            if (problems.isNotEmpty) ...[
              const SizedBox(height: 7),
              Text(s.extPluginProblemsLabel,
                  style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: IrmiaTheme.danger)),
              for (final problem in problems)
                Text(problem, style: TextStyle(fontSize: 12, height: 1.5, color: IrmiaTheme.danger)),
            ],
            if (circuit != null) ...[
              const SizedBox(height: 7),
              Text(
                s.extPluginCircuit(
                  '${circuit['contributionKind'] ?? '—'}/${circuit['contributionName'] ?? '—'}',
                  _int(circuit['count']),
                ),
                style: TextStyle(fontSize: 12, height: 1.5, color: IrmiaTheme.danger),
              ),
              if ('${circuit['lastError'] ?? ''}'.isNotEmpty)
                Text(s.extPluginCircuitReason('${circuit['lastError']}'),
                    style: TextStyle(fontSize: 12, height: 1.5, color: mood.muted)),
              if ('${circuit['retryAt'] ?? ''}'.isNotEmpty)
                Text(s.extPluginRetryAt('${circuit['retryAt']}'),
                    style: TextStyle(fontSize: 12, height: 1.5, color: mood.muted)),
            ],
          ],
        ),
      ),
    );
  }
}

Map<String, dynamic> _manifest(Map<String, dynamic> item) {
  if (item['package'] is! Map) return const {};
  final package = (item['package'] as Map).cast<String, dynamic>();
  return package['manifest'] is Map ? (package['manifest'] as Map).cast<String, dynamic>() : const {};
}

Map<String, dynamic> _audit(Map<String, dynamic> item) =>
    item['audit'] is Map ? (item['audit'] as Map).cast<String, dynamic>() : const {};

String _id(Map<String, dynamic> item) => '${_manifest(item)['id'] ?? ''}';

String _hash(Map<String, dynamic> item) {
  if (item['package'] is! Map) return '';
  return '${(item['package'] as Map)['contentHash'] ?? ''}';
}

List<String> _stringList(Object? value) => [
      if (value is List)
        for (final entry in value)
          if ('$entry'.trim().isNotEmpty) '$entry',
    ];

List<String> _permissionsList(Map<String, dynamic> item) {
  final fromAudit = _stringList(_audit(item)['permissions']);
  if (fromAudit.isNotEmpty) return fromAudit;
  return _stringList(_manifest(item)['permissions']);
}

List<String> _netAllowList(Map<String, dynamic> item) {
  final direct = _stringList(item['net']);
  if (direct.isNotEmpty) return direct;
  final manifest = _manifest(item);
  final net = manifest['net'];
  if (net is Map) return _stringList(net['allow']);
  return _stringList(net);
}

List<String> _routesList(Map<String, dynamic> item) {
  final auditRoutes = _audit(item)['routes'];
  final contributions = _manifest(item)['contributions'];
  final raw = auditRoutes is List
      ? auditRoutes
      : (contributions is Map && contributions['routes'] is List ? contributions['routes'] : null);
  if (raw is! List) return const [];
  final out = <String>[];
  for (final entry in raw) {
    if (entry is Map) {
      final path = '${entry['path'] ?? ''}'.trim();
      final methods = _stringList(entry['methods']);
      final match = '${entry['match'] ?? ''}'.trim();
      final prefix = methods.isEmpty ? '' : '${methods.join('/')} ';
      final suffix = match == 'prefix' ? ' (prefix)' : '';
      final line = '$prefix$path$suffix'.trim();
      if (line.isNotEmpty) out.add(line);
    } else if ('$entry'.trim().isNotEmpty) {
      out.add('$entry');
    }
  }
  return out;
}

List<String> _commandsList(Map<String, dynamic> item) {
  final auditCommands = _audit(item)['commands'];
  final contributions = _manifest(item)['contributions'];
  final raw = auditCommands is List
      ? auditCommands
      : (contributions is Map && contributions['commands'] is List ? contributions['commands'] : null);
  if (raw is! List) return const [];
  final out = <String>[];
  for (final entry in raw) {
    if (entry is Map) {
      final name = '${entry['name'] ?? ''}'.trim();
      final method = '${entry['method'] ?? ''}'.trim();
      final line = method.isEmpty ? name : '$method $name';
      if (line.isNotEmpty) out.add(line);
    } else if ('$entry'.trim().isNotEmpty) {
      out.add('$entry');
    }
  }
  return out;
}

List<String> _hookPoints(Object? value) => [
      if (value is List)
        for (final entry in value)
          if (entry is Map && entry['point'] != null) '${entry['point']}' else '$entry',
    ];

List<String> _hooksList(Map<String, dynamic> item) {
  final named = _hookPoints(_manifest(item)['hooks']);
  if (named.isNotEmpty) return named;
  final auditHooks = '${_audit(item)['hooks'] ?? ''}'.trim();
  if (auditHooks.isNotEmpty) return [auditHooks];
  final contributions = _manifest(item)['contributions'];
  final contribHooks = contributions is Map ? '${contributions['hooks'] ?? ''}'.trim() : '';
  if (contribHooks.isNotEmpty) return [contribHooks];
  return const [];
}

String _runtimeSummary(Map<String, dynamic> item, String fallback) {
  final manifest = _manifest(item);
  final runtime = item['runtime'] is Map
      ? (item['runtime'] as Map).cast<String, dynamic>()
      : manifest['runtime'] is Map
          ? (manifest['runtime'] as Map).cast<String, dynamic>()
          : const <String, dynamic>{};
  final type = '${runtime['type'] ?? ''}';
  final state = '${runtime['state'] ?? ''}';
  final pid = runtime['pid'];
  final parts = [
    if (type.isNotEmpty) type,
    if (state.isNotEmpty) state,
    if (pid is num && pid > 0) 'pid $pid',
  ];
  return parts.isEmpty ? fallback : parts.join(' · ');
}

int _int(Object? value) => value is num ? value.toInt() : int.tryParse('$value') ?? 0;

bool _absoluteDirectory(String value) =>
    RegExp(r'^(?:[A-Za-z]:[\\/]|/|\\\\)').hasMatch(value);

Color _stateColor(ColorScheme scheme, String state) => switch (state) {
      'enabled' => IrmiaTheme.ok,
      'invalid' || 'quarantined' => IrmiaTheme.danger,
      'untrusted' || 'probing' => IrmiaTheme.warn,
      _ => scheme.onSurfaceVariant,
    };

Widget _badge(String text, Color color) => Container(
      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.10),
        borderRadius: BorderRadius.circular(IrmiaTheme.radiusCtl),
        border: Border.all(color: color.withValues(alpha: 0.35)),
      ),
      child: Text(text, style: TextStyle(fontSize: 11, color: color, fontWeight: FontWeight.w500)),
    );
