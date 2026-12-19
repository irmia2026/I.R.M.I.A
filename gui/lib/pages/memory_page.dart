import 'dart:async';

import 'package:flutter/material.dart';

import '../app.dart';
import '../i18n/strings_scope.dart';
import '../markdown.dart';
import '../theme/design_tokens.dart' show Space;
import 'memory_history_dialog.dart';
import 'page_chrome.dart' show PageHeader, kListCap;
import 'page_kit.dart';

class MemoryPage extends StatefulWidget {
  const MemoryPage({super.key, required this.state});
  final AppState state;

  @override
  State<MemoryPage> createState() => _MemoryPageState();
}

class _MemoryHit {
  _MemoryHit(Map row)
    : path = row['path'] as String,
      line = (row['line'] as num).toInt(),
      lineHash = row['lineHash'] as String? ?? '',
      excerpt = row['excerpt'] as String? ?? '',
      archived = row['archived'] == true;

  final String path;
  final int line;
  final String lineHash;
  final String excerpt;
  final bool archived;
}

class _MemoryPageState extends State<MemoryPage> {
  final search = TextEditingController();
  final visibleFiles = <String, int>{};
  Timer? debounce;
  Map<String, dynamic>? files;
  List<_MemoryHit> hits = [];
  String? listError;
  String? searchError;
  String? readError;
  String? selected;
  _MemoryHit? selectedHit;
  Map<String, dynamic>? document;
  bool loadingFiles = true;
  bool searching = false;
  bool reading = false;
  bool includeArchive = false;
  bool incompleteSearch = false;
  bool showReader = false;
  int listRequest = 0;
  int searchRequest = 0;
  int readRequest = 0;

  @override
  void initState() {
    super.initState();
    unawaited(load());
  }

  @override
  void dispose() {
    debounce?.cancel();
    search.dispose();
    super.dispose();
  }

  Future<void> load() async {
    final request = ++listRequest;
    setState(() {
      loadingFiles = true;
      listError = null;
    });
    try {
      final raw = await widget.state.api.get('/api/memory');
      if (!mounted || request != listRequest) return;
      setState(() {
        files = (raw as Map).cast<String, dynamic>();
        loadingFiles = false;
      });
    } catch (error) {
      if (!mounted || request != listRequest) return;
      setState(() {
        listError = error.toString();
        loadingFiles = false;
      });
    }
  }

  void changeSearch({bool immediate = false}) {
    debounce?.cancel();
    final request = ++searchRequest;
    final query = search.text.trim();
    setState(() {
      hits = [];
      searchError = null;
      incompleteSearch = false;
      searching = query.isNotEmpty;
      showReader = false;
    });
    if (query.isEmpty) return;
    if (immediate) {
      unawaited(find(query, request));
    } else {
      debounce = Timer(const Duration(milliseconds: 260), () {
        unawaited(find(query, request));
      });
    }
  }

  Future<void> find(String query, int request) async {
    try {
      final url = Uri(
        path: '/api/memory/search',
        queryParameters: {'q': query, if (includeArchive) 'archived': 'true'},
      );
      final raw = await widget.state.api.get(url.toString()) as Map;
      if (!mounted || request != searchRequest) return;
      setState(() {
        hits = (raw['results'] as List)
            .whereType<Map>()
            .map(_MemoryHit.new)
            .toList();
        incompleteSearch = raw['incomplete'] == true;
        searching = false;
      });
    } catch (error) {
      if (!mounted || request != searchRequest) return;
      setState(() {
        searchError = error.toString();
        searching = false;
      });
    }
  }

  Future<void> open(String path, {_MemoryHit? hit}) async {
    final request = ++readRequest;
    setState(() {
      selected = path;
      selectedHit = hit;
      document = null;
      readError = null;
      reading = true;
      showReader = true;
    });
    try {
      final url = Uri(
        path: '/api/memory',
        queryParameters: {
          'file': path,
          if (hit != null) 'line': '${hit.line}',
          if (hit != null && hit.lineHash.isNotEmpty) 'lineHash': hit.lineHash,
        },
      );
      final raw = await widget.state.api.get(url.toString()) as Map;
      if (!mounted || request != readRequest) return;
      setState(() {
        document = raw.cast<String, dynamic>();
        reading = false;
      });
    } catch (error) {
      if (!mounted || request != readRequest) return;
      setState(() {
        readError = error.toString();
        reading = false;
      });
    }
  }

  final _openSections = <String>{'files'};

  @override
  Widget build(BuildContext context) {
    final s = IrmiaStrings.of(context);
    final scheme = Theme.of(context).colorScheme;
    final hasQuery = search.text.trim().isNotEmpty;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        PageHeader(
          title: s.navMemory,
          subtitle: s.memorySubtitle,
          action: IconButton(
            tooltip: s.extRefresh,
            icon: const Icon(Icons.refresh_rounded),
            onPressed: () {
              unawaited(load());
              if (hasQuery) {
                changeSearch(immediate: true);
              } else if (selected != null) {
                unawaited(open(selected!));
              }
            },
          ),
        ),
        Expanded(
          child: Padding(
            padding: kPageBodyPadding,
            child: Card(
              clipBehavior: Clip.antiAlias,
              child: LayoutBuilder(
                builder: (context, bounds) {
                  final narrow = bounds.maxWidth < 640;
                  if (narrow) {
                    return showReader && selected != null
                        ? _reader(scheme, narrow: true)
                        : _rail(scheme);
                  }
                  return Row(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      SizedBox(width: kRailWidth, child: _rail(scheme)),
                      VerticalDivider(width: 1, color: scheme.outlineVariant),
                      Expanded(child: _reader(scheme)),
                    ],
                  );
                },
              ),
            ),
          ),
        ),
      ],
    );
  }

  Widget _rail(ColorScheme scheme) {
    final s = IrmiaStrings.of(context);
    final hasQuery = search.text.trim().isNotEmpty;
    return ColoredBox(
      color: scheme.surfaceContainerLow,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          RailSearchField(
            controller: search,
            hint: s.memorySearchHint,
            clearTooltip: s.schedClearSearch,
            onChanged: (_) => changeSearch(),
            onSubmitted: (_) => changeSearch(immediate: true),
            onClear: () {
              search.clear();
              changeSearch();
            },
          ),
          if (hasQuery)
            Padding(
              padding: const EdgeInsets.fromLTRB(
                Space.x3,
                0,
                Space.x3,
                Space.x2,
              ),
              child: Align(
                alignment: Alignment.centerLeft,
                child: FilterChip(
                  label: Text(s.memorySearchArchive),
                  selected: includeArchive,
                  visualDensity: VisualDensity.compact,
                  materialTapTargetSize: MaterialTapTargetSize.shrinkWrap,
                  onSelected: (value) {
                    includeArchive = value;
                    changeSearch(immediate: true);
                  },
                ),
              ),
            ),
          Expanded(child: hasQuery ? _results(scheme) : _library(scheme)),
        ],
      ),
    );
  }

  Widget _library(ColorScheme scheme) {
    final s = IrmiaStrings.of(context);
    if (loadingFiles && files == null) {
      return const Center(child: CircularProgressIndicator());
    }
    if (listError != null) {
      return PageEmptyState(
        icon: Icons.cloud_off_outlined,
        text: listError!,
        retryLabel: s.retry,
        onRetry: () => unawaited(load()),
      );
    }
    final facts = files?['facts'] as Map?;
    final factsPath = facts?['path'] as String? ?? 'MEMORIES/facts.md';
    return ListView(
      key: const PageStorageKey('memory-library'),
      padding: const EdgeInsets.fromLTRB(Space.x2, 0, Space.x2, Space.x3),
      children: [
        if (facts != null && ((facts['bytes'] as num?) ?? 0) > 0)
          RailItem(
            icon: Icons.push_pin_outlined,
            label: s.memoryFacts,
            selected: factsPath == selected,
            onTap: () => unawaited(open(factsPath)),
          ),
        _section(s.memoryNotes, 'files', 'MEMORIES/'),
        _section(s.memoryDiary, 'diary', 'diary/'),
        _section(s.memoryEpisodes, 'episodes', 'MEMORIES/episodes/'),
        _section(s.memoryArchive, 'archive', 'MEMORIES/episodes/archive/'),
        if (files?['empty'] == true)
          Padding(
            padding: const EdgeInsets.all(Space.x4),
            child: Text(
              s.empty,
              style: TextStyle(
                fontSize: 12,
                height: 1.5,
                color: scheme.onSurfaceVariant,
              ),
            ),
          ),
        if (files?['incomplete'] == true) _limited(scheme),
      ],
    );
  }

  Widget _section(String title, String key, String prefix) {
    final s = IrmiaStrings.of(context);
    final list = (files?[key] as List? ?? const [])
        .whereType<Map>()
        .where((row) => row['name'] != 'INDEX.md')
        .toList();
    if (list.isEmpty) return const SizedBox.shrink();
    final expanded = _openSections.contains(key);
    final limit = visibleFiles[key] ?? kListCap;
    final entries = <Widget>[];
    for (final row in list.take(limit)) {
      final name = row['name'].toString();
      final path = row['path'] as String? ?? '$prefix$name';
      entries.add(
        RailItem(
          icon: Icons.description_outlined,
          label: name,
          selected: path == selected,
          onTap: () => unawaited(open(path)),
        ),
      );
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        RailGroupHeader(
          label: title,
          open: expanded,
          onTap: () => setState(() {
            if (expanded) {
              _openSections.remove(key);
            } else {
              _openSections.add(key);
            }
          }),
        ),
        if (expanded) ...[
          ...entries,
          if (list.length > limit)
            Align(
              alignment: Alignment.centerLeft,
              child: TextButton(
                onPressed: () =>
                    setState(() => visibleFiles[key] = limit + kListCap),
                child: Text(s.navMore),
              ),
            ),
        ],
      ],
    );
  }

  Widget _results(ColorScheme scheme) {
    final s = IrmiaStrings.of(context);
    if (searching) return const Center(child: CircularProgressIndicator());
    if (searchError != null) {
      return PageEmptyState(
        icon: Icons.cloud_off_outlined,
        text: searchError!,
        retryLabel: s.retry,
        onRetry: () => changeSearch(immediate: true),
      );
    }
    if (hits.isEmpty) {
      return PageEmptyState(
        icon: Icons.search_off_rounded,
        text: s.memorySearchEmpty,
      );
    }
    return ListView.builder(
      key: ValueKey(search.text.trim()),
      padding: const EdgeInsets.fromLTRB(Space.x2, 0, Space.x2, Space.x3),
      itemCount: hits.length + (incompleteSearch ? 1 : 0),
      itemBuilder: (_, index) {
        if (index >= hits.length) return _limited(scheme);
        final hit = hits[index];
        return RailItem(
          icon: hit.archived
              ? Icons.archive_outlined
              : Icons.description_outlined,
          label: hit.excerpt,
          labelMaxLines: 2,
          subtitle: '${hit.path}:${hit.line}',
          selected:
              selectedHit?.path == hit.path && selectedHit?.line == hit.line,
          onTap: () => unawaited(open(hit.path, hit: hit)),
        );
      },
    );
  }

  Widget _limited(ColorScheme scheme) => Padding(
    padding: const EdgeInsets.all(Space.x3),
    child: Text(
      IrmiaStrings.of(context).memoryListIncomplete,
      style: TextStyle(color: scheme.onSurfaceVariant, fontSize: 12),
    ),
  );

  Widget _reader(ColorScheme scheme, {bool narrow = false}) {
    final s = IrmiaStrings.of(context);
    final path = selected;
    if (path == null) {
      return PageEmptyState(
        icon: Icons.menu_book_outlined,
        text: s.memorySelectFile,
      );
    }
    final focus = document?['focus'] as Map?;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Padding(
          padding: EdgeInsets.fromLTRB(
            narrow ? Space.x1 : Space.x4,
            Space.x1,
            Space.x2,
            Space.x1,
          ),
          child: Row(
            children: [
              if (narrow)
                IconButton(
                  tooltip: s.memoryBack,
                  visualDensity: VisualDensity.compact,
                  icon: const Icon(Icons.arrow_back_rounded, size: 20),
                  onPressed: () => setState(() => showReader = false),
                ),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Text(
                      path.split('/').last,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(
                        fontSize: 14,
                        fontWeight: FontWeight.w600,
                        height: 1.5,
                      ),
                    ),
                    Text(
                      path,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontFamily: 'monospace',
                        fontSize: 11,
                        height: 1.5,
                        color: scheme.onSurfaceVariant,
                      ),
                    ),
                  ],
                ),
              ),
              if (selectedHit != null)
                IconButton(
                  tooltip: s.memoryOpenFile,
                  visualDensity: VisualDensity.compact,
                  icon: const Icon(Icons.open_in_new_rounded, size: 19),
                  onPressed: () => unawaited(open(path)),
                ),
              IconButton(
                tooltip: s.memoryHistory,
                visualDensity: VisualDensity.compact,
                icon: const Icon(Icons.history_rounded, size: 19),
                onPressed: path == 'MEMORIES/INDEX.md'
                    ? null
                    : () => unawaited(
                        showDialog<void>(
                          context: context,
                          builder: (_) => MemoryHistoryDialog(
                            path: path,
                            fetch: widget.state.api.get,
                          ),
                        ),
                      ),
              ),
            ],
          ),
        ),
        Divider(height: 1, color: scheme.outlineVariant),
        Expanded(
          child: reading
              ? const Center(child: CircularProgressIndicator())
              : readError != null
              ? PageEmptyState(
                  icon: Icons.error_outline_rounded,
                  text: readError!,
                  retryLabel: s.retry,
                  onRetry: () => unawaited(open(path)),
                )
              : _body(scheme, focus),
        ),
      ],
    );
  }

  Widget _body(ColorScheme scheme, Map? focus) {
    final content = document?['content'] as String? ?? '';
    if (content.isEmpty) {
      return PageEmptyState(
        icon: Icons.menu_book_outlined,
        text: IrmiaStrings.of(context).empty,
      );
    }
    final textStyle = Theme.of(
      context,
    ).textTheme.bodyMedium?.copyWith(fontSize: 14, height: 1.65);
    return SingleChildScrollView(
      key: ValueKey(readRequest),
      padding: const EdgeInsets.fromLTRB(
        Space.x6,
        Space.x4,
        Space.x6,
        Space.x6,
      ),
      child: Center(
        child: ConstrainedBox(
          // 阅读栏宽：中文正文一行约 45–55 字，宽屏下不要把一行拉到整张卡宽。
          constraints: const BoxConstraints(maxWidth: 760),
          child: focus == null
              ? (content.length <= 80_000
                    ? MarkdownText(content, base: textStyle)
                    : SelectableText(content, style: textStyle))
              : SelectableText.rich(
                  TextSpan(
                    children: [
                      for (final (index, line) in (focus['lines'] as List).indexed)
                        TextSpan(
                          text: '$line\n',
                          style: focus['firstLine'] + index == focus['line']
                              ? TextStyle(
                                  backgroundColor: scheme.secondaryContainer,
                                  color: scheme.onSecondaryContainer,
                                )
                              : null,
                        ),
                    ],
                  ),
                  style: textStyle,
                ),
        ),
      ),
    );
  }
}
