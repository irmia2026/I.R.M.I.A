---
name: onebot-interact
description: OneBot 原生互动用法：引用回复用 speak.replyTo、贴表情回应、戳一戳、查资料与合并转发。
version: 0.1.0
authors:
  - pashippercode
---

# OneBot 原生互动（onebot-interact）

在 QQ（OneBot 11）群聊与私聊中，除了普通文字聊天，常用四类原生互动按场景分工：

## 1. 引用回复：`speak.replyTo`

想针对某一条具体消息回复时，**直接给 `speak` 传 `replyTo`**，不要在正文里手拼 `[CQ:reply,...]`：

```json
{ "text": "这个我刚才看过了", "replyTo": "1447665289" }
```

- 消息 id 从唤醒框头的 `msg=` 或 `read_channel` 行尾的 `·m<id>` 里拿。
- 多气泡回复时框架会自动只在**第一条气泡**附带引用，后续气泡不重复刷引用。

## 2. 贴表情回应：`set_msg_emoji_like`

不想刷一条新消息、只想表态（点赞/爱心/笑哭/比心等）时，调用 `mcp` 的 `linre-onebot__onebot` → `invoke_action`：

```json
{
  "action": "set_msg_emoji_like",
  "params": { "message_id": 1447665289, "emoji_id": "76", "set": true }
}
```

常用 `emoji_id` 速查：
- `76` 赞 / `66` 爱心 / `424` 续火 / `319` 比心 / `277` 汪汪 / `181` 戳一戳 / `128077` 👍 / `128514` 😂 / `10084` ❤️

## 3. 戳一戳：`send_poke`

别人戳你或者你想轻轻招呼一声时，调用 `invoke_action`：

- 群聊：`{ "action": "send_poke", "params": { "group_id": 1082285662, "user_id": 3891958380 } }`
- 私聊：`{ "action": "send_poke", "params": { "user_id": 3891958380 } }`

## 4. 查资料 / 历史 / 合并转发：`query_action`

只读查询走 `linre-onebot__onebot` 的 `query_action`（安全无副作用）：

- 查个人资料：`get_stranger_info({ user_id })`
- 查群成员名片/身份：`get_group_member_info({ group_id, user_id })`
- 查群聊历史：`get_group_msg_history({ group_id, count: 20 })`
- 展开完整合并转发（当入站摘要被截断时）：`get_forward_msg({ id })`
