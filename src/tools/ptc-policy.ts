/**
 * PTC（pwsh 内的只读工具桥）第一版政策。
 *
 * 为什么把白名单与返回提示单独放一个无依赖模块：
 *   - 执行器（executor.ts）与桥（ptc.ts）都需要同一份白名单，不能各写一句；
 *   - CLI 的 `describe` 需要返回形状提示（return-shape hints），而工具的 handler 实现
 *     不适合反过来 import 桥。这里只放静态政策与说明，不碰运行时。
 *
 * 2026-12-16 用户确认的 v1.1：
 *   - 只给只读、幂等、无用户可见副作用的 6 件工具；
 *   - 其余工具、命令、用户通道、媒体、电脑/浏览器、子代理、MCP 全部 direct-only；
 *   - PTC 不是安全沙箱，也不是 pwsh 的替代品；它只压缩中间结果、提供统一只读接口。
 */

export const PTC_ALLOWED_TOOLS = [
  'safe_read',
  'grep',
  'find',
  'http_get',
  'web_search',
  'memory_read',
] as const;

export type PtcAllowedTool = (typeof PTC_ALLOWED_TOOLS)[number];

/** 一次 pwsh 脚本里最多允许的 PTC 调用数；到顶返回结构化错误，不执行。 */
export const PTC_MAX_CALLS = 50;
/** 同时在飞的 PTC 调用上限（超过排队，避免脚本自己把宿主打爆）。 */
export const PTC_MAX_CONCURRENCY = 4;
/** 单个嵌套工具结果回给脚本的字符上限（超大结果请用 offset/max_chars 自己分页）。 */
export const PTC_MAX_RESULT_CHARS = 500_000;
/** 审计事件里保留的结果预览长度；完整内容只回给脚本，不进模型上下文。 */
export const PTC_PREVIEW_CHARS = 400;

export interface PtcToolHint {
  summary: string;
  /** 返回 content 的形状/字段；这是 Beyond Plain MCP 里最关键的 return-shape hints。 */
  returns: string;
  examples: ReadonlyArray<{ arguments: Record<string, unknown>; note: string }>;
  errors: readonly string[];
}

/**
 * 六件只读工具的返回形状与示例。`describe` 会把这里的静态提示与当前注册表里的
 * description / parameters 合并；不在白名单里的工具不会出现。
 */
export const PTC_TOOL_HINTS: Record<PtcAllowedTool, PtcToolHint> = {
  safe_read: {
    summary: '读文本文件（带真实行号）或列目录；只读。',
    returns:
      '`content` 是文本：首行是摘要（路径 · 编码 · 字节 · 行数 · 显示区间）；'
      + '之后每行是 `   1│ 内容` 形式的带行号正文；末尾可能有 [提示]。'
      + '传目录时返回目录条目列表（类型/大小/修改时间）。'
      + '超长文件用 offset/limit/head/tail 分页；不要一次把整个大文件 read 回上下文。',
    examples: [
      { arguments: { path: 'MEMORIES/facts.md', offset: 1, limit: 60 }, note: '读一段记忆，带行号' },
      { arguments: { path: 'D:/IrmiaAgent/data/workspace/meow/kit', depth: 2 }, note: '列目录' },
    ],
    errors: ['路径不存在/越界、编码或读取失败会返回 ok:false 的 JSON envelope。', '目录/文件读取本身没有副作用。'],
  },
  grep: {
    summary: '用 ripgrep 搜文件内容（不是文件名）；只搜 UTF-8。',
    returns:
      '`content` 是文本：首行是「模式 … · 命中 N 处 / 文件 M 个」摘要，随后按文件分组的 '
      + '`path:line:column: 匹配文本`（列号也带；带 context 时邻近行用 `-` 分隔，按文件分组）；0 命中会明确写 `(无命中)`。'
      + '结果被截断时末尾有提示。只搜 UTF-8，0 命中不等于文件里没有。',
    examples: [
      { arguments: { pattern: '对账', path: 'MEMORIES', max_results: 10 }, note: '先找命中，再按 path/line 精确 read' },
      { arguments: { pattern: 'toUpperCase', path: 'src', glob: '*.ts', fixed_strings: true }, note: '按扩展名过滤' },
    ],
    errors: ['ripgrep 引擎缺失/超时会返回 ok:false；按文件名找请改用 find。'],
  },
  find: {
    summary: '按文件名（glob/字面量/正则）搜文件或目录；只读。',
    returns:
      '`content` 是文本：先写 `engine: …` 与「模式 … · 命中 N 个」，空行后每行一个路径；'
      + '`detail:"full"` 时带大小/时间；`max_results:0` 只报数量；大结果可能只返回部分并有提示。',
    examples: [
      { arguments: { pattern: '*.log', path: 'D:/IrmiaAgent/data/logs', max_results: 20 }, note: '列近期日志' },
      { arguments: { pattern: 'config', path: 'src', file_type: 'file', max_results: 0 }, note: '只数数量' },
    ],
    errors: ['pattern 为空、path 不是目录、引擎失败会返回 ok:false。'],
  },
  http_get: {
    summary: '抓取 http/https 网页正文；JSON/纯文本原样返回。',
    returns:
      '对 HTML：`content` 是 Markdown/text/html（由 format 决定），保留标题、表格、代码、链接，'
      + '可能附图片候选；对 JSON/纯文本：原样文本（脚本可 JSON.parse(content)）。'
      + '超长正文用 offset 续读（两分钟快照）；`meta.chars` 是本次返回字符数。',
    examples: [
      { arguments: { url: 'https://api.github.com/repos/huggingface/smolagents/releases/latest', max_chars: 4000 }, note: '抓 API JSON 后只抽字段' },
      { arguments: { url: 'https://example.com/article', max_chars: 8000, format: 'markdown', images: false }, note: '抓网页正文' },
    ],
    errors: ['SSRF/私网拒绝、超时、HTTP 错误或动态页失败会返回 ok:false；动态页面可走浏览器工具（direct）。'],
  },
  web_search: {
    summary: '联网搜索（AnySearch）：返回标题、链接、摘要的 Markdown。',
    returns:
      '`content` 是 Markdown 结果列表（标题 + URL + 摘要）；`extract:true` 时会附前两条正文摘录；'
      + '一次最多 10 条；`count` 是期望条数（默认 5）。上游无结果/报错时返回可读文本或 ok:false。',
    examples: [
      { arguments: { query: 'Qwen3 GGUF 量化 显存需求', count: 5, extract: false }, note: '先拿候选，再挑 URL 用 http_get' },
      { arguments: { query: 'site:github.com free idml templates', count: 8 }, note: '多候选后由脚本过滤' },
    ],
    errors: ['query 为空、路由参数不合法、上游额度/网络失败会返回 ok:false 或上游错误文本。'],
  },
  memory_read: {
    summary: '读长期记忆：BM25 query、按 id、按 path+line、版本/历史。',
    returns:
      '`query`：`content` 是带编号的结果，每行含 `N. \`path:line\` id=… 分数=… 摘要`，末尾写共几条；'
      + '`id` / `path+line` / `index`：返回对应正文或片段（index 是本轮编号，不要跨脚本依赖）；'
      + '`history` 列版本，`revision` 读旧版本；`archived:true` 才含归档。',
    examples: [
      { arguments: { query: '用户对什么茶感兴趣', n: 5 }, note: '多查询后只看相关条目' },
      { arguments: { id: '68916d77c9546422d5cf' }, note: '用 id 精确读正文（可跨轮）' },
    ],
    errors: ['id/路径不存在或 query 为空会返回可读错误；读本身无写入（只记访问账）。'],
  },
};

/** `irmia-ptc` 的通用说明（`describe` 顶层与 CLI --help 共用）。 */
export const PTC_GUIDE = [
  'PTC 第一版：只在 pwsh 脚本里调用六件只读工具：safe_read、grep、find、http_get、web_search、memory_read。',
  '用法：irmia-ptc list；irmia-ptc describe <tool>；irmia-ptc call <tool> \'<json>\'（JSON 参数直接传，不走 stdin）。',
  'Python/Node 里可读 IRMIA_PTC_NODE 与 IRMIA_PTC_CLI 环境变量，用 [node, cli, "call", tool, json] 调同一个 CLI。',
  '只在多读/大结果/可预知的循环或聚合时用；单次小读取、需要每步语义判断、写操作、审批、用户通道、媒体、电脑/浏览器请走 direct 工具。',
  '中间结果只留在脚本里；只有脚本最终 stdout 会作为 pwsh 返回给模型。用完请只打印结论与来源（路径/行号/URL/id）。',
].join('\n');
