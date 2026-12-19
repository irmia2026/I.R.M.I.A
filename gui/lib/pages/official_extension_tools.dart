import 'package:flutter/material.dart';

import '../i18n/strings_scope.dart';

/// Lists the tool entry points advertised by the backend, including individual switches.
class OfficialExtensionTools extends StatelessWidget {
  const OfficialExtensionTools({
    super.key,
    required this.id,
    required this.view,
  });

  final String id;
  final Map<String, dynamic> view;

  @override
  Widget build(BuildContext context) {
    final s = IrmiaStrings.of(context);
    final scheme = Theme.of(context).colorScheme;
    final names = (view['tools'] as List? ?? const [])
        .whereType<String>()
        .toList();
    final enabledCount = (view['enabledToolCount'] as num?)?.toInt() ?? 0;
    final states = <String, bool>{
      for (final state
          in (view['toolStates'] as List? ?? const []).whereType<Map>())
        if (state['name'] is String && state['enabled'] is bool)
          state['name'] as String: state['enabled'] as bool,
    };
    return ExpansionTile(
      key: ValueKey('official-$id-tools'),
      tilePadding: const EdgeInsets.only(left: 38),
      childrenPadding: const EdgeInsets.only(left: 38, bottom: 8),
      minTileHeight: 36,
      shape: const Border(),
      collapsedShape: const Border(),
      title: Text(
        s.extStatTools(enabledCount, names.length),
        key: ValueKey('official-$id-tool-count'),
        style: TextStyle(fontSize: 12, color: scheme.onSurfaceVariant),
      ),
      children: [
        for (final name in names)
          Padding(
            key: ValueKey('official-tool-$name'),
            padding: const EdgeInsets.symmetric(vertical: 8),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      SelectableText(
                        name,
                        style: const TextStyle(
                          fontSize: 13,
                          fontWeight: FontWeight.w500,
                        ),
                      ),
                      if (s.extOfficialToolPurpose(name).isNotEmpty) ...[
                        const SizedBox(height: 4),
                        Text(
                          s.extOfficialToolPurpose(name),
                          style: TextStyle(
                            fontSize: 12,
                            color: scheme.onSurfaceVariant,
                          ),
                        ),
                      ],
                    ],
                  ),
                ),
                const SizedBox(width: 12),
                Text(
                  switch (states[name] ??
                      (enabledCount == names.length
                          ? true
                          : enabledCount == 0
                          ? false
                          : null)) {
                    true => s.chanStatusOn,
                    false => s.extDisabledBadge,
                    null => s.extStatusUnknown,
                  },
                  key: ValueKey('official-tool-state-$name'),
                  style: TextStyle(
                    fontSize: 12,
                    color: scheme.onSurfaceVariant,
                  ),
                ),
              ],
            ),
          ),
      ],
    );
  }
}
