import 'package:flutter/material.dart';

import '../theme.dart';
import '../theme/design_tokens.dart' show Space;

/// 主从页 / 设置页共用的版式常量与小部件。
///
/// 2026-12-14 起 GUI 开始收口：页头统一走 [PageHeader]，内容区统一留白与卡片，
/// 左轨宽度、搜索框、分组头、行项只有这一份实现。新页面直接用这里的积木，
/// 老页面在被改到时逐步迁过来——**不要在页面里再抄第二份**。

/// 页面内容区统一留白（与页头 26 的左边线同一条基线）。
const EdgeInsets kPageBodyPadding = EdgeInsets.fromLTRB(26, 16, 26, 21);

/// 主从布局左轨宽度。
const double kRailWidth = 236;

/// 左轨顶部的搜索框：浅色底、圆角控件、可选清除键。
class RailSearchField extends StatelessWidget {
  const RailSearchField({
    super.key,
    required this.controller,
    required this.hint,
    required this.onChanged,
    this.onSubmitted,
    this.onClear,
    this.clearTooltip,
  });

  final TextEditingController controller;
  final String hint;
  final ValueChanged<String> onChanged;
  final ValueChanged<String>? onSubmitted;
  final VoidCallback? onClear;
  final String? clearTooltip;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Padding(
      padding: const EdgeInsets.fromLTRB(
        Space.x3,
        Space.x3,
        Space.x3,
        Space.x1,
      ),
      child: TextField(
        controller: controller,
        onChanged: onChanged,
        onSubmitted: onSubmitted,
        textInputAction: TextInputAction.search,
        style: const TextStyle(fontSize: 13, height: 1.5),
        decoration: InputDecoration(
          hintText: hint,
          hintStyle: TextStyle(fontSize: 13, color: scheme.onSurfaceVariant),
          prefixIcon: const Icon(Icons.search_rounded, size: 17),
          prefixIconConstraints: const BoxConstraints(
            minWidth: 36,
            minHeight: 36,
          ),
          suffixIcon: controller.text.isEmpty || onClear == null
              ? null
              : IconButton(
                  tooltip: clearTooltip,
                  visualDensity: VisualDensity.compact,
                  icon: const Icon(Icons.close_rounded, size: 16),
                  onPressed: onClear,
                ),
        ),
      ),
    );
  }
}

/// 左轨的分组头（通道 / 分区 / 归档）：一行小字 + 展开箭头。
class RailGroupHeader extends StatelessWidget {
  const RailGroupHeader({
    super.key,
    required this.label,
    required this.open,
    this.onTap,
  });

  final String label;
  final bool open;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Padding(
      padding: const EdgeInsets.only(top: Space.x2),
      child: InkWell(
        borderRadius: BorderRadius.circular(IrmiaTheme.radiusCtl),
        onTap: onTap,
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
                open ? Icons.expand_less_rounded : Icons.expand_more_rounded,
                size: 15,
                color: scheme.onSurfaceVariant,
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// 左轨的一行（会话 / 文件 / 搜索结果）：图标 + 标题 + 可选副标题 + 可选未读点。
class RailItem extends StatelessWidget {
  const RailItem({
    super.key,
    required this.icon,
    required this.label,
    this.subtitle,
    this.selected = false,
    this.unread = false,
    this.labelMaxLines = 1,
    this.onTap,
  });

  final IconData icon;
  final String label;
  final String? subtitle;
  final bool selected;
  final bool unread;
  final int labelMaxLines;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final subtitleText = subtitle ?? '';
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
          onTap: onTap,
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
                    icon,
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
                        label,
                        maxLines: labelMaxLines,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 13,
                          height: 1.5,
                          fontWeight: FontWeight.w500,
                          color: scheme.onSurface,
                        ),
                      ),
                      if (subtitleText.isNotEmpty)
                        Text(
                          subtitleText,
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
                if (unread)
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
}

/// 空态：图标 + 一句话，可选一个重试动作。
class PageEmptyState extends StatelessWidget {
  const PageEmptyState({
    super.key,
    required this.icon,
    required this.text,
    this.retryLabel,
    this.onRetry,
  });

  final IconData icon;
  final String text;
  final String? retryLabel;
  final VoidCallback? onRetry;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(Space.x4),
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
            if (onRetry != null && retryLabel != null)
              Padding(
                padding: const EdgeInsets.only(top: Space.x2),
                child: TextButton(onPressed: onRetry, child: Text(retryLabel!)),
              ),
          ],
        ),
      ),
    );
  }
}

/// 一张分组卡片（设置页 / 会话设置用）：白底、描边、标题 + 可选说明 + 内容。
class SectionCard extends StatelessWidget {
  const SectionCard({
    super.key,
    required this.title,
    this.note,
    this.trailing,
    required this.children,
  });

  final String title;
  final String? note;
  final Widget? trailing;
  final List<Widget> children;

  @override
  Widget build(BuildContext context) {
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
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Expanded(
                child: Text(
                  title,
                  style: const TextStyle(
                    fontSize: 14,
                    fontWeight: FontWeight.w600,
                    height: 1.5,
                  ),
                ),
              ),
              if (trailing != null) trailing!,
            ],
          ),
          if (note != null)
            Padding(
              padding: const EdgeInsets.only(top: Space.x1),
              child: Text(
                note!,
                style: TextStyle(
                  fontSize: 12,
                  height: 1.5,
                  color: scheme.onSurfaceVariant,
                ),
              ),
            ),
          const SizedBox(height: Space.x3),
          ...children,
        ],
      ),
    );
  }
}
