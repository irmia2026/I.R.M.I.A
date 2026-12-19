import 'package:flutter/material.dart';

import '../i18n/strings_scope.dart';
import '../theme.dart';
import 'official_extension_tools.dart';

class ComputerExtensionPanel extends StatefulWidget {
  const ComputerExtensionPanel({
    super.key,
    required this.view,
    required this.onCommand,
  });
  final Map<String, dynamic> view;
  final Future<void> Function(String command, Map<String, dynamic> payload)
  onCommand;
  @override
  State<ComputerExtensionPanel> createState() => _ComputerExtensionPanelState();
}

class _ComputerExtensionPanelState extends State<ComputerExtensionPanel> {
  final path = TextEditingController();
  bool busy = false;
  bool dirty = false;
  String? error;
  int idle = 3;
  int imageSize = 1280;
  int settle = 150;
  Map<String, dynamic> get config =>
      (widget.view['config'] as Map? ?? const {}).cast<String, dynamic>();
  @override
  void initState() {
    super.initState();
    sync();
  }

  @override
  void didUpdateWidget(covariant ComputerExtensionPanel oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (!busy && !dirty) sync();
  }

  void sync() {
    path.text = (config['pythonPath'] ?? '').toString();
    idle = (config['idleTimeoutMin'] as num?)?.toInt() ?? 3;
    imageSize = (config['maxImageSize'] as num?)?.toInt() ?? 1280;
    settle = (config['settleMs'] as num?)?.toInt() ?? 150;
  }

  @override
  void dispose() {
    path.dispose();
    super.dispose();
  }

  Future<void> run(String command, Map<String, dynamic> payload) async {
    setState(() {
      busy = true;
      error = null;
    });
    try {
      await widget.onCommand(command, payload);
      if (mounted) {
        setState(() {
          if (command == 'computer-configure') dirty = false;
          busy = false;
        });
      }
    } catch (err) {
      if (mounted) {
        setState(() {
          busy = false;
          error = '$err';
        });
      }
    }
  }

  Future<void> save(bool enabled) => run('computer-configure', {
    'enabled': enabled,
    'pythonPath': path.text.trim(),
    'idleTimeoutMin': idle,
    'maxImageSize': imageSize,
    'settleMs': settle,
  });
  @override
  Widget build(BuildContext context) {
    final s = IrmiaStrings.of(context);
    final scheme = Theme.of(context).colorScheme;
    final enabled = config['enabled'] == true;
    final supported = widget.view['supported'] == true;
    final running = widget.view['running'] == true;
    final paused = widget.view['paused'] == true;
    final status = !supported
        ? s.extComputerUnsupported
        : !enabled
        ? s.extBrowserOff
        : paused
        ? s.extComputerPaused
        : running
        ? s.extBrowserRunning
        : s.extBrowserReady;
    final failure = error ?? (widget.view['lastError'] as String?);
    Widget choice(
      String label,
      int value,
      Set<int> values,
      void Function(int) changed,
    ) => DropdownButtonFormField<int>(
      initialValue: value,
      decoration: InputDecoration(labelText: label),
      items: (values.toList()..sort())
          .map((n) => DropdownMenuItem(value: n, child: Text('$n')))
          .toList(),
      onChanged: busy
          ? null
          : (n) {
              if (n != null) {
                setState(() {
                  changed(n);
                  dirty = true;
                });
              }
            },
    );
    return Container(
      key: const ValueKey('official-computer-card'),
      decoration: BoxDecoration(
        color: scheme.surface,
        borderRadius: BorderRadius.circular(IrmiaTheme.radiusCard),
        border: Border.all(color: scheme.outlineVariant),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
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
                      Icons.desktop_windows_outlined,
                      color: scheme.primary,
                      size: 26,
                    ),
                    const SizedBox(width: 12),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            s.extComputerTitle,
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
                      key: const ValueKey('official-computer-toggle'),
                      value: enabled,
                      onChanged: busy || (!supported && !enabled) ? null : save,
                    ),
                  ],
                ),
                OfficialExtensionTools(id: 'computer', view: widget.view),
                const SizedBox(height: 16),
                Text(
                  s.extComputerBlurb,
                  style: TextStyle(
                    fontSize: 13,
                    height: 1.7,
                    color: scheme.onSurfaceVariant,
                  ),
                ),
                if (widget.view['experimental'] == true)
                  Padding(
                    padding: const EdgeInsets.only(top: 8),
                    child: Text(s.extComputerExperimental),
                  ),
                const SizedBox(height: 10),
                Text(
                  s.extComputerLifecycle,
                  style: TextStyle(
                    fontSize: 12,
                    height: 1.7,
                    color: scheme.onSurfaceVariant,
                  ),
                ),
                if (failure != null && failure.isNotEmpty)
                  Padding(
                    padding: const EdgeInsets.only(top: 12),
                    child: SelectableText(
                      failure,
                      style: TextStyle(color: scheme.error, fontSize: 12),
                    ),
                  ),
                if (enabled && supported)
                  Wrap(
                    spacing: 8,
                    children: [
                      TextButton.icon(
                        key: const ValueKey('official-computer-pause'),
                        onPressed: busy
                            ? null
                            : () => run(
                                paused ? 'computer-resume' : 'computer-pause',
                                {},
                              ),
                        icon: Icon(
                          paused
                              ? Icons.play_arrow_rounded
                              : Icons.pause_rounded,
                          size: 16,
                        ),
                        label: Text(
                          paused ? s.extComputerResume : s.extComputerPause,
                        ),
                      ),
                      if (running)
                        TextButton.icon(
                          key: const ValueKey('official-computer-close'),
                          onPressed: busy
                              ? null
                              : () => run('computer-close', {}),
                          icon: const Icon(Icons.close_rounded, size: 16),
                          label: Text(s.extComputerClose),
                        ),
                    ],
                  ),
                ExpansionTile(
                  key: const ValueKey('official-computer-settings'),
                  tilePadding: EdgeInsets.zero,
                  childrenPadding: const EdgeInsets.only(top: 12),
                  title: Text(
                    s.extComputerAdvanced,
                    style: const TextStyle(fontSize: 13),
                  ),
                  children: [
                    TextField(
                      key: const ValueKey('official-computer-path'),
                      controller: path,
                      enabled: !busy,
                      onChanged: (_) => setState(() => dirty = true),
                      decoration: InputDecoration(
                        labelText: s.extComputerPythonPath,
                        helperText: s.extComputerPythonHint,
                        helperMaxLines: 3,
                      ),
                    ),
                    const SizedBox(height: 12),
                    choice(s.extBrowserIdle, idle, {
                      1,
                      3,
                      5,
                      10,
                      15,
                      30,
                      60,
                      idle,
                    }, (n) => idle = n),
                    const SizedBox(height: 12),
                    choice(s.extComputerImageSize, imageSize, {
                      512,
                      768,
                      1024,
                      1280,
                      1600,
                      2048,
                      imageSize,
                    }, (n) => imageSize = n),
                    const SizedBox(height: 12),
                    choice(s.extComputerSettle, settle, {
                      0,
                      100,
                      150,
                      250,
                      500,
                      1000,
                      2000,
                      settle,
                    }, (n) => settle = n),
                    const SizedBox(height: 12),
                    Align(
                      alignment: Alignment.centerLeft,
                      child: FilledButton(
                        key: const ValueKey('official-computer-save'),
                        onPressed: busy || !supported
                            ? null
                            : () => save(enabled),
                        child: Text(s.extBrowserSave),
                      ),
                    ),
                    const SizedBox(height: 12),
                  ],
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}
