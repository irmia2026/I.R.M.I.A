# linre-onebot

L.i.N.R.E 内置插件：通过 OneBot 11 正向 WebSocket（直接复用 `channels.onebot.wsUrl`）向 SnowLuma / NapCat 等 OneBot 11 协议端发起动作调用，无需依赖独立的 HTTP MCP 端口或外部 npm 依赖。

## 暴露的 MCP 工具（server: `linre-onebot__onebot`）

- `search_actions`：按关键词或分类检索可用的 OneBot 11 / SnowLuma 动作。
- `get_action`：查看单个动作的参数定义、必填项与只读标记。
- `query_action`：执行只读查询动作（例如 `get_stranger_info`、`get_group_member_info`、`get_group_msg_history`、`get_login_info` 等），自动拦截写操作。
- `invoke_action`：执行任意 OneBot 11 / SnowLuma 动作（包含戳一戳、贴表情、群管理等写操作）。

## 端点解析优先级

1. 环境变量 `ONEBOT_WS_URL`（以及可选的 `ONEBOT_ACCESS_TOKEN`）
2. 向上查找宿主配置文件 `config.json` / `data/config.json` 中的 `channels.onebot`
3. 兜底查找 `data/services/snowluma/config/onebot.json`
4. 默认 `ws://127.0.0.1:3001`
