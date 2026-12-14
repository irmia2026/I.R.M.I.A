// 全壳共用面板件（情绪页 / 子代理页 / 其余全壳页面统一消费）。
//
// 所有取色均由挂在 ThemeData 上的 [MoodPalette] 驱动（`MoodPalette.of(context)`），
// 亮色模为浅蓝灰底 `#F8FBFD` + 19px 圆角 + `#E5EDF3` 发丝边 + 柔影，
// 暗色模保留本地精调的深灰蓝底（`#14161A` / `#1A1D22`）与提亮数据色，
// 改一处全壳明暗双模一起动。
import 'package:flutter/material.dart';

import '../theme.dart';

/// 全壳面板皮肤视图：直接从 [MoodPalette] 派生，保持明暗双模与全壳页面一致。
@immutable
class MoodPanelSkin {
  const MoodPanelSkin({
    required this.palette,
    required this.bg,
    required this.card,
    required this.ink,
    required this.heading,
    required this.title,
    required this.muted,
    required this.mutedSoft,
    required this.edge,
    required this.primary,
    required this.soft,
    required this.track,
    required this.chipBg,
    required this.chipBorder,
    required this.tabBg,
    required this.tabActive,
    required this.hover,
    required this.sheetBg,
    required this.statValue,
    required this.deltaUp,
    required this.deltaUpBg,
    required this.deltaDown,
    required this.deltaDownBg,
    required this.chartLine,
    required this.chartGrid,
    required this.chartAreaTop,
    required this.chartAreaBottom,
    required this.sheetMask,
    required this.shadow,
    required this.tabShadow,
  });

  factory MoodPanelSkin.fromPalette(MoodPalette p) => MoodPanelSkin(
        palette: p,
        bg: p.shell,
        card: p.card,
        ink: p.ink,
        heading: p.heading,
        title: p.title,
        muted: p.muted,
        mutedSoft: p.mutedSoft,
        edge: p.edge,
        primary: p.primary,
        soft: p.primarySoft,
        track: p.track,
        chipBg: p.chipBg,
        chipBorder: p.chipBorder,
        tabBg: p.tabBg,
        tabActive: p.tabActive,
        hover: p.hover,
        sheetBg: p.sheetBg,
        statValue: p.statValue,
        deltaUp: p.deltaUp,
        deltaUpBg: p.deltaUpBg,
        deltaDown: p.deltaDown,
        deltaDownBg: p.deltaDownBg,
        chartLine: p.chartLine,
        chartGrid: p.chartGrid,
        chartAreaTop: p.chartAreaTop,
        chartAreaBottom: p.chartAreaBottom,
        sheetMask: p.sheetMask,
        shadow: p.cardShadow,
        tabShadow: p.tabShadow,
      );

  static MoodPanelSkin of(BuildContext context) =>
      MoodPanelSkin.fromPalette(MoodPalette.of(context));

  final MoodPalette palette;
  final Color bg;
  final Color card;
  final Color ink;
  final Color heading;
  final Color title;
  final Color muted;
  final Color mutedSoft;
  final Color edge;
  final Color primary;
  final Color soft;
  final Color track;
  final Color chipBg;
  final Color chipBorder;
  final Color tabBg;
  final Color tabActive;
  final Color hover;
  final Color sheetBg;
  final Color statValue;
  final Color deltaUp;
  final Color deltaUpBg;
  final Color deltaDown;
  final Color deltaDownBg;
  final Color chartLine;
  final Color chartGrid;
  final Color chartAreaTop;
  final Color chartAreaBottom;
  final Color sheetMask;
  final List<BoxShadow> shadow;
  final List<BoxShadow> tabShadow;
}

/// 全壳 19px 圆角面板容器（组件形态，可直接消费 `Theme.of(context).extension<MoodPalette>()`）。
class MoodPanelFrame extends StatelessWidget {
  const MoodPanelFrame({
    super.key,
    required this.child,
    this.padding = const EdgeInsets.all(20),
    this.skin,
  });

  final Widget child;
  final EdgeInsetsGeometry padding;
  final MoodPanelSkin? skin;

  @override
  Widget build(BuildContext context) {
    final s = skin ?? MoodPanelSkin.of(context);
    return Container(
      decoration: BoxDecoration(
        color: s.card,
        borderRadius: BorderRadius.circular(MoodPalette.radius),
        border: Border.all(color: s.edge),
        boxShadow: s.shadow,
      ),
      child: Padding(padding: padding, child: child),
    );
  }
}

/// 面板顶部栏头：左侧圆角图标徽章 + 标题，右侧可选副说明或自定义尾件。
class MoodPanelTop extends StatelessWidget {
  const MoodPanelTop({
    super.key,
    required this.icon,
    required this.title,
    this.skin,
    this.caption,
    this.trailing,
  });

  final IconData icon;
  final String title;
  final MoodPanelSkin? skin;
  final String? caption;
  final Widget? trailing;

  @override
  Widget build(BuildContext context) {
    final s = skin ?? MoodPanelSkin.of(context);
    return Row(
      children: [
        MoodSectionBadge(icon: icon, skin: s),
        const SizedBox(width: 9),
        Text(
          title,
          style: TextStyle(
            fontSize: 14,
            fontWeight: FontWeight.w700,
            color: s.title,
          ),
        ),
        const Spacer(),
        if (trailing != null)
          trailing!
        else if (caption != null)
          Flexible(
            child: Text(
              caption!,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(fontSize: 10, color: s.mutedSoft),
            ),
          ),
      ],
    );
  }
}

/// 栏头左侧 23×23 软底圆角图标徽章。
class MoodSectionBadge extends StatelessWidget {
  const MoodSectionBadge({super.key, required this.icon, this.skin});

  final IconData icon;
  final MoodPanelSkin? skin;

  @override
  Widget build(BuildContext context) {
    final s = skin ?? MoodPanelSkin.of(context);
    return Container(
      width: 23,
      height: 23,
      decoration: BoxDecoration(
        color: s.soft,
        borderRadius: BorderRadius.circular(7),
      ),
      child: Icon(icon, size: 14, color: s.primary),
    );
  }
}

/// 函数式面板框（与上游 `moodPanelFrame` 签名兼容）。
Widget moodPanelFrame(
  MoodPanelSkin skin, {
  Key? key,
  required Widget child,
  required EdgeInsets padding,
}) =>
    Container(
      key: key,
      decoration: BoxDecoration(
        color: skin.card,
        borderRadius: BorderRadius.circular(MoodPalette.radius),
        border: Border.all(color: skin.edge),
        boxShadow: skin.shadow,
      ),
      child: Padding(padding: padding, child: child),
    );

/// 状态点的取色（只跟状态名有关，不另造色表）。
Color moodStatusColor(String status, ColorScheme scheme) => switch (status) {
      'running' || 'waiting' || 'reporting' => IrmiaTheme.ok,
      'queued' => IrmiaTheme.warn,
      'interrupted' => IrmiaTheme.warn,
      'completed' => scheme.primary,
      'cancelled' || 'archived' => scheme.onSurfaceVariant,
      _ => scheme.onSurfaceVariant,
    };
