---
name: stickers
description: 表情包自动偷取、AI分类审核与语境配图。当需要查找或发送表情包、收录群友新图、或看到表情包注入提示时读取。
version: 0.2.0
authors:
  - linre
---

# 表情包（linre-stickers v0.2.0）

集成自动偷图、VLM 情绪分类、人工审核工作台、黑名单去重、5 轮纯文字兜底配图以及 MCP 主动检索/收录工具。

## 铁律

- **只认审核过的**：`pending` 与 `disabled` 的图片永远不会出现在推荐注入或 `sticker_find` 结果里。
- **不自己发图**：插件只推荐或返回本机路径，真正发图必须调用宿主 `send_media`。
- **黑名单不可绕过**：被拒绝/删除拉黑的图片会记录 `sha256` 与 `fp64` 感知指纹，后续自动偷图与 `sticker_steal` 都会自动拦截。

## MCP 工具

- `sticker_find({ query?, emotion?, limit? })`：从已入库（`approved`）表情包中按关键词或 9 类情绪（开心/难过/担心/生气/亲近/好奇/无语/得意/害羞）检索并返回可直接交给 `send_media` 的路径。
- `sticker_steal({ filePath, caption?, emotion?, tags? })`：把本地图片收录进待审核池（默认 `pending`），等待人工审核或批量通过。

## 触发、熔断与核心路由

- 情绪联动：实时监听 `plugin/linre-affect/appraised` 与 `speak/sent`，同步当前九维主导情绪与严肃语境信号（`owner_setback` / `task_failure`）。
- 6 道统一门禁（`sticker/select` & `sticker/commit`）：① 全局/群聊开关；② 全局冷却熔断 `cooldownSeconds`（仅真正发出后在 `sticker/commit` 刷新，不预扣）；③ 单轮 1 张硬上限；④ 主动标签合法性（支持 `before:<标签>` 前缀）与概率；⑤ 被动 `minTurnsBetween` + 严肃语境避让 + 连续 `fallbackAfterSpeaks`（默认 5）轮兜底；⑥ 久未用 + 低频优先并避开最近 5 张。
- 声明式核心路由：提供 `GET/POST /api/stickers`、`GET /api/stickers/tags`、`GET /api/stickers/events`、`PATCH /api/stickers/settings`、`GET /api/stickers/:id/image`（受控 `filePath` 流）、`GET/PATCH/DELETE /api/stickers/:id`，以及命令 `DELETE /api/commands/stickers-purge` 与 `POST /api/commands/sticker-harvest`。
