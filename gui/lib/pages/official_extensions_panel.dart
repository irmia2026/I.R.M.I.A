import 'package:flutter/material.dart';

import '../i18n/strings_scope.dart';
import '../theme.dart';
import 'computer_extension_panel.dart';
import 'official_extension_tools.dart';

typedef OfficialExtensionCommand =
    Future<void> Function(String command, Map<String, dynamic> payload);

class OfficialExtensionsPanel extends StatefulWidget {
  const OfficialExtensionsPanel({
    super.key,
    required this.view,
    required this.onCommand,
  });
  final Map<String, dynamic> view;
  final OfficialExtensionCommand onCommand;

  @override
  State<OfficialExtensionsPanel> createState() =>
      _OfficialExtensionsPanelState();
}

class _OfficialExtensionsPanelState extends State<OfficialExtensionsPanel> {
  final path = TextEditingController();
  bool headless = false;
  int idle = 5;
  bool busy = false;
  bool dirty = false;
  String? error;

  Map<String, dynamic> get browser =>
      (widget.view['browser'] as Map? ?? const {}).cast<String, dynamic>();
  Map<String, dynamic> get config =>
      (browser['config'] as Map? ?? const {}).cast<String, dynamic>();

  @override
  void initState() {
    super.initState();
    _sync();
  }

  @override
  void didUpdateWidget(covariant OfficialExtensionsPanel oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (!dirty && !busy) _sync();
  }

  void _sync() {
    path.text = '${config['executablePath'] ?? ''}';
    headless = config['headless'] == true;
    idle = (config['idleTimeoutMin'] as num?)?.toInt() ?? 5;
  }

  @override
  void dispose() {
    path.dispose();
    super.dispose();
  }

  Future<void> _run(String command, Map<String, dynamic> payload) async {
    setState(() {
      busy = true;
      error = null;
    });
    try {
      await widget.onCommand(command, payload);
      if (mounted) {
        setState(() {
          dirty = false;
          _sync();
        });
      }
    } catch (err) {
      if (mounted) setState(() => error = '$err');
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  Future<void> _save(bool enabled) => _run('browser-configure', {
    'enabled': enabled,
    'executablePath': path.text.trim(),
    'headless': headless,
    'idleTimeoutMin': idle,
  });

  @override
  Widget build(BuildContext context) {
    final s = IrmiaStrings.of(context);
    final scheme = Theme.of(context).colorScheme;
    final enabled = config['enabled'] == true;
    final running = browser['running'] == true;
    final available = browser['available'] == true;
    final status = !enabled
        ? s.extBrowserOff
        : !available
        ? s.extBrowserMissing
        : running
        ? s.extBrowserRunning
        : s.extBrowserReady;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          s.extOfficialTitle,
          style: const TextStyle(fontSize: 20, fontWeight: FontWeight.w600),
        ),
        const SizedBox(height: 6),
        Text(
          s.extOfficialBlurb,
          style: TextStyle(
            fontSize: 13,
            height: 1.6,
            color: scheme.onSurfaceVariant,
          ),
        ),
        const SizedBox(height: 20),
        ComputerExtensionPanel(
          view: (widget.view['computer'] as Map? ?? const {}).cast<String, dynamic>(),
          onCommand: widget.onCommand,
        ),
        const SizedBox(height: 20),
        Container(
          key: const ValueKey('official-browser-card'),
          decoration: BoxDecoration(
            color: scheme.surface,
            borderRadius: BorderRadius.circular(IrmiaTheme.radiusCard),
            border: Border.all(color: scheme.outlineVariant),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              if (busy) const LinearProgressIndicator(minHeight: 2),
              Padding(
                padding: const EdgeInsets.all(20),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        Icon(
                          Icons.language_outlined,
                          color: scheme.primary,
                          size: 26,
                        ),
                        const SizedBox(width: 12),
                        Expanded(
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Text(
                                s.extBrowserTitle,
                                style: const TextStyle(
                                  fontSize: 16,
                                  fontWeight: FontWeight.w600,
                                ),
                              ),
                              const SizedBox(height: 4),
                              Text(
                                status,
                                style: TextStyle(
                                  fontSize: 12,
                                  color: scheme.onSurfaceVariant,
                                ),
                              ),
                            ],
                          ),
                        ),
                        Switch(
                          key: const ValueKey('official-browser-toggle'),
                          value: enabled,
                          onChanged: busy ? null : (value) => _save(value),
                        ),
                      ],
                    ),
                    OfficialExtensionTools(id: 'browser', view: browser),
                    const SizedBox(height: 16),
                    Text(
                      s.extBrowserBlurb,
                      style: TextStyle(
                        fontSize: 13,
                        height: 1.7,
                        color: scheme.onSurfaceVariant,
                      ),
                    ),
                    const SizedBox(height: 10),
                    Text(
                      s.extBrowserIsolation,
                      style: TextStyle(
                        fontSize: 12,
                        height: 1.7,
                        color: scheme.onSurfaceVariant,
                      ),
                    ),
                    if (error != null)
                      Padding(
                        padding: const EdgeInsets.only(top: 12),
                        child: SelectableText(
                          error!,
                          style: TextStyle(color: scheme.error, fontSize: 12),
                        ),
                      ),
                    if (running)
                      Padding(
                        padding: const EdgeInsets.only(top: 12),
                        child: TextButton.icon(
                          key: const ValueKey('official-browser-close'),
                          onPressed: busy
                              ? null
                              : () => _run('browser-close', {}),
                          icon: const Icon(Icons.close_rounded, size: 16),
                          label: Text(s.extBrowserClose),
                        ),
                      ),
                    ExpansionTile(
                      key: const ValueKey('official-browser-settings'),
                      tilePadding: EdgeInsets.zero,
                      childrenPadding: const EdgeInsets.only(top: 12),
                      title: Text(
                        s.extBrowserAdvanced,
                        style: const TextStyle(fontSize: 13),
                      ),
                      children: [
                        TextField(
                          key: const ValueKey('official-browser-path'),
                          controller: path,
                          enabled: !busy,
                          onChanged: (_) => setState(() => dirty = true),
                          decoration: InputDecoration(
                            labelText: s.extBrowserPath,
                            hintText: s.extBrowserPathHint,
                            helperText: available
                                ? '${browser['executable'] ?? ''}'
                                : s.extBrowserMissing,
                            helperMaxLines: 3,
                            border: const OutlineInputBorder(),
                          ),
                        ),
                        const SizedBox(height: 12),
                        SwitchListTile(
                          contentPadding: EdgeInsets.zero,
                          value: headless,
                          title: Text(
                            s.extBrowserHeadless,
                            style: const TextStyle(fontSize: 13),
                          ),
                          subtitle: Text(
                            s.extBrowserHeadlessHint,
                            style: const TextStyle(fontSize: 12),
                          ),
                          onChanged: busy
                              ? null
                              : (value) => setState(() {
                                  headless = value;
                                  dirty = true;
                                }),
                        ),
                        const SizedBox(height: 12),
                        DropdownButtonFormField<int>(
                          key: ValueKey('browser-idle-$idle'),
                          initialValue: idle,
                          decoration: InputDecoration(
                            labelText: s.extBrowserIdle,
                            border: const OutlineInputBorder(),
                          ),
                          items: ({1, 5, 10, 15, 30, 60, idle}.toList()..sort())
                              .map(
                                (value) => DropdownMenuItem(
                                  value: value,
                                  child: Text('$value'),
                                ),
                              )
                              .toList(),
                          onChanged: busy
                              ? null
                              : (value) => setState(() {
                                  idle = value!;
                                  dirty = true;
                                }),
                        ),
                        const SizedBox(height: 16),
                        Align(
                          alignment: Alignment.centerRight,
                          child: FilledButton.tonal(
                            key: const ValueKey('official-browser-save'),
                            onPressed: busy || !dirty
                                ? null
                                : () => _save(enabled),
                            child: Text(s.extBrowserSave),
                          ),
                        ),
                      ],
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
      ],
    );
  }
}
