/**
 * Irmia Agent — 聊天分段（speak 工具专用）
 *
 * 一级分段规则来自 YG 本人的口径：
 *
 *   **每个候选标点上只做一个决定——摘不摘它。摘了就分段，不摘就不断。**
 *
 * 长段的兜底可在保留标点的同时断开，把标点留在上一段。
 *
 *   | 标点 | 摘不摘 | 为什么 |
 *   |---|---|---|
 *   | `。` | **一定摘** | 书面语的收尾，真人打字不写它 |
 *   | `，` `,` | **一定摘** | 意群停顿 |
 *   | `！` | **短句不摘**，长句摘 | 「好！」的叹号是语气本身，摘了就没那股劲 |
 *   | `？` `…` `；` `～` | **基本不摘** | 它们本身就是停顿的表情，摘掉反而丢东西 |
 *   | `、` | **不摘也不断** | 列举项是同一口气里的几样东西，拆开就成了点名册（2026-10-02 用户："顿号不拆了"） |
 *
 * 语气词（「唉」「哼」）单独一条：它出现在逗号前时，那个逗号必摘、那句必断——这是
 * 「摘出语气词」那条初衷的落点。
 *
 * 「基本不摘」里的"基本"由兜底承担：某一段长过 `SPLIT_MAX_CHARS` 时，`splitLong` 仍会在
 * 最近的标点处断开——那时断的是"太长了"，不是"这是个句末"。
 *
 * 另学自 AstrBot 分段插件的两条保护（github.com/nuomicici/astrbot_plugin_splitter）：
 * **成对符号保护**（括号 / 引号 / 书名号内部不被切断）与 **代码块保护**（``` 整段保留）。
 * 未采用：拟真延迟（多段在同一次工具调用里发出，IM 侧延迟天然形成间隔）、组件控制、TTS。
 *
 * 还有一条实测补的：**只认中文标点**。ASCII 的 `. ! ? ;` 不能当句末——它们在
 * `server.ts`、`v1.2`、`example.com` 里是词的一部分，当断点就是把词劈开。
 *
 * ──────────────────────── 判定顺序（2026-10-02 用户的三条追加口径） ────────────────────────
 *
 * 按**这个顺序**判，前一条成立就不看后面：
 *
 *   1. **太短不拆**（不足 `SPLIT_MIN_CHARS` = 12 字）：整段原样作为一条发出。
 *      线下面拆开的样子实测很难看：「好，不说了。」→「好」「不说了」（seq 2842）。
 *   2. **成对符号保护**：`（` `「` `『` `《` `〈` `【` `〔` `“` `‘`（含 ASCII 对应）**内部不许有切点**；
 *      嵌套按**栈**配对。**配不齐就保守**——整篇不拆，宁可让她一次说完，也不切进括号里。
 *   3. **选切点**：`cutLine` 认句末（`。` 与逗号类，以及她自己换的行）；
 *      `splitLong` 只管"某段长过上限"时的兜底，且**同样不许切进成对符号里**。
 *
 * 这个模块只做一件事——切。**除了被"摘掉"的那些标点，它不改动任何字**。
 */

/**
 * 一定摘的标点：切在这里，并且把这个标点**删掉**。
 *
 * **逗号与句号同级**（用户的口径：逗号全摘全分段）。不要"有时留着、有时摘掉"的随机形态——
 * 一条消息本身就是一个意群，逗号留着反而像书面语。所以这里没有概率：摘与不摘是同一个决定，
 * 而这两类标点永远摘。概率机制（以及为它准备的随机源注入）随之删掉，规则少一层。
 *
 * **顿号不在这里**（用户 2026-10-02："顿号不拆了"）：列举项属于同一口气。
 *
 * **只收中文标点**，另加 ASCII 逗号。ASCII 的 `. ? ;` 一律不当断点——它们被当成句末，
 * 实际却常常是结构字符：`server.ts` 被切成 `server` + `ts`，`v1.2` 变成 `v1` + `2`，
 * `example.com` 变成两截。实测吃过这个亏（她说的正是“改的是 server | ts”）。
 * 中文句号与逗号绝不会出现在词内部，所以只信它们。
 */
const ALWAYS_STRIP = new Set<string>(['。', '，', ',']);

/**
 * 太短就不拆的下限：**按中文计字口径**数出来的字数（`charCount`：一个字算一个，
 * emoji / 增补平面字符也算一个）——与 `speak` 文本长度上限（`maxLength`）同一个口径。
 *
 * 12 是用户定的线。线下面那些拆开的样子实测很难看：「好，不说了。」变成
 * 「好」「不说了」，「嗨。找我什么事，说吧。」变成三条（日志 seq 2842 / 4700 / 5067）。
 */
export const SPLIT_MIN_CHARS = 12;

/**
 * 短句不摘的叹号。
 *
 * 「好！」「真的！」「成了！」——叹号是那句语气的一部分，摘掉就只剩一个干巴巴的词；
 * 而「太好了我总算把这个破玩意儿修好了！」里叹号只是收尾，摘掉更像随手打的。
 * 判据是断点前的字数（不含标点本身），到这个数以内算短句。
 */
export const SHORT_EXCLAIM_CHARS = 5;

/**
 * 「基本不摘」的那些标点：它们在 `cutLine` 里留着且不断，只在 `splitLong` 兜底时**可以**
 * 当断点。**顿号不在此列**——连兜底也不在它身上断（用户："顿号不拆了"）。
 */
const SOFT_KEEP = new Set<string>(['？', '；', '…', '～']);

/**
 * 长段可在这些标点之后断开。句号和逗号由 `trimTail` 摘除，其余留在上一段。
 */
const CUT_AFTER = new Set<string>(['。', '，', ',', '？', '；', '…', '～', '：', '—']);

/**
 * 切点**之后**不能是这些字符：它们是上一句的收尾，不该成为下一句的开头。
 * 与 `CUT_AFTER` 一起把「劈开问号」「下一段以冒号起头」（`[image/jpeg: 哈希 | .jpg]` 那种）
 * 挡在外面——半角标点也一并收进来。
 */
const NO_CUT_BEFORE = new Set<string>(['？', '！', '…', '；', '～', '：', '—',
  '」', '』', '）', ')', '》', '〉', '】', '〕', '”', '’',
  '.', ',', ';', ':', '!', '?']);

/**
 * 成对符号的开闭：内部一律不切。
 *
 * 用 `Map` 而不是两个互不相认的集合：`（` 与 `)` 混用（中文左 + 半角右）时也算一对——
 * 实测日志里两种混着写是常事。
 */
const PAIR_OPEN = new Map<string, string>([
  ['（', '）'], ['(', ')'],
  ['「', '」'], ['『', '』'],
  ['“', '”'], ['‘', '’'],
  ['《', '》'], ['〈', '〉'],
  ['【', '】'], ['〔', '〕'],
  ['[', ']'],
]);

/**
 * 同一族的左/右符号（`（` 与 `)` 算一族：实测混写很常见，不该判成配不齐）。
 * 左表与右表分开：配对判定问的是"这个符号是开口还是闭口"，不是"它属于哪一族"。
 */
const FAMILY_OPEN = new Set<string>(['（', '(', '「', '『', '“', '‘', '《', '〈', '【', '〔', '[']);
const FAMILY_CLOSE = new Set<string>(['）', ')', '」', '』', '”', '’', '》', '〉', '】', '〕', ']']);

/** 第几族（左 `（` 与右 `)` 同族）；-1 = 不是成对符号 */
function pairFamily(ch: string): number {
  if ('（()）'.includes(ch)) return 1;
  if ('「『'.includes(ch) || '」』'.includes(ch)) return 2;
  if ('“‘'.includes(ch) || '”’'.includes(ch)) return 3;
  if ('《〈'.includes(ch) || '》〉'.includes(ch)) return 4;
  if ('【〔'.includes(ch) || '】〕'.includes(ch)) return 5;
  if (ch === '[' || ch === ']') return 6;
  return -1;
}

/** 超过这个长度时尝试在附近的标点处分段。 */
export const SPLIT_MAX_CHARS = 20;

export interface SplitOptions {
  max?: number;
}

/** 中文计字口径：一个字算一个（`text.length` 会把 emoji 数成两个） */
export function charCount(text: string): number {
  return [...text].length;
}

/**
 * 成对符号能不能配齐（**栈式**配对，嵌套也算配齐）。
 *
 * 贪心配对在括号串上是可靠的：左符号先假定被后面的某个右符号闭合，一旦发现配不上
 * （右符号来的时候栈空、或栈顶不是同族；收尾时栈非空）就返回 false。这就是"保守"的判据
 * ——配不齐时调用方整篇不拆，绝不切进括号里。
 */
export function pairsBalanced(text: string): boolean {
  const stack: string[] = [];
  for (const ch of text) {
    if (FAMILY_OPEN.has(ch)) {
      stack.push(ch);
      continue;
    }
    if (!FAMILY_CLOSE.has(ch)) continue;
    const top = stack.pop();
    if (top === undefined) return false; // 多余的闭口
    if (pairFamily(top) !== pairFamily(ch)) return false; // 张冠李戴（`（` 用 `]` 闭）
  }
  return stack.length === 0;
}

/**
 * 按一级断点切一段文本，切点处的标点丢弃；**成对符号内部不切**（栈式深度）。
 *
 * 收整篇文本（不是一行）：它内部要先认出 ``` 围栏，再把围栏内部整段保护起来。
 * 换行与句末标点同级——她自己分的行就是最准的边界。
 */
function cutLine(text: string): string[] {
  const out: string[] = [];
  let buffer = '';
  const stack: string[] = [];
  let inFence = false;
  let fenceMarker = '';

  const flush = (): void => {
    const piece = buffer.trim();
    if (piece !== '') out.push(piece);
    buffer = '';
  };

  const parts = text.split(/(?<=\n)/u);
  for (const part of parts) {
    const fence = /^\s*(```|~~~)/u.exec(part);
    if (fence !== null) {
      if (!inFence) {
        flush();
        buffer = part;
        inFence = true;
        fenceMarker = fence[1]!;
      } else if (part.trimStart().startsWith(fenceMarker)) {
        buffer += part;
        flush();
        inFence = false;
        fenceMarker = '';
      } else {
        buffer += part;
      }
      continue;
    }
    if (inFence) {
      buffer += part;
      continue;
    }

    for (const ch of part) {
      if (PAIR_OPEN.has(ch)) {
        stack.push(ch);
        buffer += ch;
        continue;
      }
      if (pairFamily(ch) !== -1) {
        if (stack.length > 0) stack.pop();
        buffer += ch;
        continue;
      }
      const atTop = stack.length === 0;
      // 换行与「一定摘」的句末标点同级：换行本身就是句子结束（句号是书面语，所以它消失、它不留）
      if (atTop && (ch === '\n' || ALWAYS_STRIP.has(ch))) {
        flush();
        continue;
      }
      // 叹号：短句留着它（「好！」摘了就没了那股劲），长句摘掉并断开
      if (atTop && ch === '！') {
        const piece = buffer.trim();
        if (piece !== '' && charCount(piece) <= SHORT_EXCLAIM_CHARS) {
          buffer += ch;
          continue;
        }
        flush();
        continue;
      }
      // 问号、分号、省略号、波浪号、顿号：不摘也不断——它们本身就是停顿的表情
      // （顿号是"同一口气里的并列"）。真正的"断开"留给兜底 splitLong。
      if (atTop && (SOFT_KEEP.has(ch) || ch === '、')) {
        buffer += ch;
        continue;
      }
      buffer += ch;
    }
  }
  flush();
  return out;
}

/**
 * 在长段前 `max` 字内寻找成对符号之外的标点，找不到就保留整段。
 * 空格和中英文交界保留在同一气泡内，例如「这个 React 组件」。
 */
function splitLong(text: string, max: number): string[] {
  const minPiece = Math.max(2, Math.floor(max / 3));
  const out: string[] = [];
  let rest = text;
  while (charCount(rest) > max) {
    const window = [...rest].slice(0, max).join('');
    const beyond = [...rest].slice(max, max + 1).join('');
    const open: string[] = []; // 开着的成对符号（栈）：非空即"这一刀不许落在这儿"
    let cut = -1;
    for (let i = 0; i < window.length; i += 1) {
      const ch = window[i]!;
      if (FAMILY_OPEN.has(ch)) {
        open.push(ch);
        continue;
      }
      if (FAMILY_CLOSE.has(ch)) {
        if (open.length > 0 && pairFamily(open[open.length - 1]!) === pairFamily(ch)) open.pop();
        continue;
      }
      if (open.length > 0) continue; // 成对符号内部：一个切点都不许有
      if (i < minPiece - 1) continue; // 太靠前就不切（不然会切出「好」这种孤零零一段）
      if (!CUT_AFTER.has(ch)) continue;
      const next = window[i + 1] ?? beyond;
      if (NO_CUT_BEFORE.has(next)) continue; // 下一段不许以收尾标点起头
      cut = i + 1;
      break;
    }
    if (cut <= 0) break; // 没有断点：不硬切，剩下的整段作为一条
    const headText = rest.slice(0, cut).trim();
    if (headText !== '') out.push(headText);
    rest = rest.slice(cut).trim();
  }
  if (rest !== '') out.push(rest);
  return out;
}

/**
 * 段末收尾：**只去掉决定要摘的那些**——句号与逗号类。
 *
 * 这里曾经是"段末标点一律去掉"，那与上面的口径直接冲突：问号、省略号、叹号之所以还在，
 * 正是因为判定为**不摘**（它们本身就是停顿的表情）；到段末又被清掉，等于把刚做的决定推翻。
 * 所以兜底只处理"本来就是摘掉派"的那几个，其余一概留着。
 *
 * **顿号同样留着**（它现在与问号同级）：`苹果、梨` 不再被削成 `苹果`。
 */
function trimTail(piece: string): string {
  return piece.replace(/[。，,\s]+$/u, '').trim();
}

/**
 * 把一段话切成聊天节奏的分段。空输入返回空数组（调用方据此跳过投递）。
 *
 * 不合并短条：三段话就是三条，一个字也是合法的一条（「唉」）——**但整段不到
 * `SPLIT_MIN_CHARS` 字时不拆**（见文件头的判定顺序第 1 条）。
 */
export function splitForChat(text: string, options: SplitOptions = {}): string[] {
  const max = options.max ?? SPLIT_MAX_CHARS;
  const trimmed = text.trim();
  if (trimmed === '') return [];

  // ① 太短不拆：整段作为一条（先于一切其它规则）
  if (charCount(trimmed) < SPLIT_MIN_CHARS) return [trimmed];

  // ② 成对符号配不齐就保守：整段不拆（宁可一次说完，也不切进括号里）
  if (!pairsBalanced(trimmed)) return [trimmed];

  // ③ 选切点。不在外面按行预切：cutLine 要把 ``` 围栏当成整体看，预先拆行会让它再也
  // 认不出 fence（换行本身已由 cutLine 当断点处理，无需另切一道）。
  const out: string[] = [];
  for (const piece of cutLine(trimmed)) {
    // 代码块整段保留：它内部的行长与标点都不该被拆
    if (/^\s*(```|~~~)/u.test(piece)) {
      out.push(piece);
      continue;
    }
    out.push(...splitLong(piece, max));
  }
  return out
    .map(trimTail)
    .filter((seg) => seg !== '');
}
