import 'dart:async';

import 'package:flutter/material.dart';

import '../i18n/strings_scope.dart';

typedef MemoryHistoryFetch = Future<dynamic> Function(String path);

/// Read-only history: selecting a snapshot never changes the current memory.
class MemoryHistoryDialog extends StatefulWidget {
  const MemoryHistoryDialog({
    super.key,
    required this.path,
    required this.fetch,
  });
  final String path;
  final MemoryHistoryFetch fetch;

  @override
  State<MemoryHistoryDialog> createState() => _MemoryHistoryDialogState();
}

class _MemoryHistoryDialogState extends State<MemoryHistoryDialog> {
  List<Map<String, dynamic>>? versions;
  String? selected;
  String? content;
  String? error;
  bool busy = false;
  int request = 0;

  @override
  void initState() {
    super.initState();
    unawaited(load());
  }

  Future<void> load() async {
    setState(() => error = null);
    try {
      final raw = await widget.fetch(
        '/api/memory/history?path=${Uri.encodeComponent(widget.path)}',
      );
      if (!mounted) return;
      final rows = ((raw as Map)['versions'] as List? ?? const [])
          .whereType<Map>()
          .map((row) => row.cast<String, dynamic>())
          .toList();
      setState(() => versions = rows);
      if (rows.isNotEmpty) await open(rows.first['hash'].toString());
    } catch (err) {
      if (mounted) setState(() => error = '$err');
    }
  }

  Future<void> open(String hash) async {
    final token = ++request;
    setState(() {
      selected = hash;
      busy = true;
      content = null;
      error = null;
    });
    try {
      final raw = await widget.fetch(
        '/api/memory/revision?path=${Uri.encodeComponent(widget.path)}&revision=$hash',
      );
      if (!mounted || token != request) return;
      setState(() {
        content = ((raw as Map)['content'] ?? '').toString();
        busy = false;
      });
    } catch (err) {
      if (!mounted || token != request) return;
      setState(() {
        error = '$err';
        busy = false;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final s = IrmiaStrings.of(context);
    final scheme = Theme.of(context).colorScheme;
    return Dialog(
      child: SizedBox(
        width: 880,
        height: 560,
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(20, 14, 12, 12),
              child: Row(
                children: [
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          s.memoryHistory,
                          style: Theme.of(context).textTheme.titleMedium,
                        ),
                        Text(
                          widget.path,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                      ],
                    ),
                  ),
                  IconButton(
                    onPressed: () => Navigator.of(context).pop(),
                    icon: const Icon(Icons.close),
                  ),
                ],
              ),
            ),
            Padding(
              padding: const EdgeInsets.fromLTRB(20, 0, 20, 12),
              child: Text(
                s.memoryHistoryReadOnly,
                style: TextStyle(color: scheme.onSurfaceVariant, fontSize: 12),
              ),
            ),
            const Divider(height: 1),
            Expanded(
              child: versions == null
                  ? Center(
                      child: error == null
                          ? const CircularProgressIndicator()
                          : Column(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                Text(error!),
                                TextButton(
                                  onPressed: () => unawaited(load()),
                                  child: Text(s.retry),
                                ),
                              ],
                            ),
                    )
                  : versions!.isEmpty
                  ? Center(child: Text(s.memoryHistoryEmpty))
                  : Row(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        SizedBox(
                          width: 220,
                          child: ListView(
                            children: [
                              for (final version in versions!)
                                ListTile(
                                  selected: selected == version['hash'],
                                  title: Text(
                                    _time(version['at']),
                                    style: const TextStyle(fontSize: 12),
                                  ),
                                  subtitle: Text(
                                    '${version['bytes']} B',
                                    style: const TextStyle(fontSize: 11),
                                  ),
                                  onTap: () => unawaited(
                                    open(version['hash'].toString()),
                                  ),
                                ),
                            ],
                          ),
                        ),
                        const VerticalDivider(width: 1),
                        Expanded(
                          child: busy
                              ? const Center(child: CircularProgressIndicator())
                              : error != null
                              ? Center(child: SelectableText(error!))
                              : SingleChildScrollView(
                                  padding: const EdgeInsets.all(20),
                                  child: SelectableText(
                                    content ?? '',
                                    style: const TextStyle(
                                      fontFamily: 'monospace',
                                      height: 1.6,
                                    ),
                                  ),
                                ),
                        ),
                      ],
                    ),
            ),
          ],
        ),
      ),
    );
  }
}

String _time(dynamic input) {
  final date = DateTime.tryParse(input?.toString() ?? '')?.toLocal();
  if (date == null) return input?.toString() ?? '';
  return date.toString().split('.').first;
}
