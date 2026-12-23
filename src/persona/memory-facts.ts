/**
 * 记忆事实的纯逻辑层：行内时间标签、有效区间、主体/属性/值与问题意图。
 *
 * 这一层不读盘、不写盘，也不调用模型。索引负责把每一条的原始行交进来，
 * 查询侧只依据这里的结构化结果判断“能不能用”，避免把猜测写回 Markdown。
 */

export interface MemoryEntry {
  raw: string;
  parsed: boolean;
  pinned: boolean;
  invalid: boolean;
  /** `[invalid 日期 →]` 的撤销日期；与 `[valid …]` 的有效区间分开保存。 */
  invalidAt: string | null;
  /** `[valid 起]` / `[valid 起 ~ 止]`（止为含端点的最后有效日）。 */
  start: string | null;
  end: string | null;
  body: string;
  /** 日期标签存在但日期非法/区间矛盾；该条不能拿来下“当前有效”的结论。 */
  dateError: boolean;
}

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/u;

export function isCalendarDay(value: string): boolean {
  const match = DAY_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

export function formatDayUtc(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** 只对合法日历日做加减；非法输入返回 null，不悄悄归一成另一天。 */
export function shiftDay(value: string, days: number): string | null {
  if (!isCalendarDay(value)) return null;
  const [year, month, day] = value.split('-').map(Number) as [number, number, number];
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return formatDayUtc(date);
}

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** 年/月区间的含端点边界；非法年月返回 null。 */
export function monthBounds(year: number, month: number): { from: string; to: string } | null {
  if (!Number.isInteger(year) || year < 1 || !Number.isInteger(month) || month < 1 || month > 12) return null;
  return {
    from: `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-01`,
    to: `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(daysInMonth(year, month)).padStart(2, '0')}`,
  };
}

export function yearBounds(year: number): { from: string; to: string } | null {
  if (!Number.isInteger(year) || year < 1 || year > 9999) return null;
  return { from: `${String(year).padStart(4, '0')}-01-01`, to: `${String(year).padStart(4, '0')}-12-31` };
}

/**
 * 解析 `- [!pinned] [valid 起 ~ 止] [invalid 日 →] (source: …) 正文`。
 *
 * 与旧实现的关键差别：`[invalid …]` 的日期不再覆盖 `[valid …]` 的起点；
 * 两个标签分别表示“何时适用”与“何时被撤销”。格式不合法的日期仍去掉标签，
 * 但会把 `dateError` 标出来，查询侧据此拒绝推定为现行事实。
 */
export function parseEntryLine(raw: string): MemoryEntry {
  const entry: MemoryEntry = {
    raw, parsed: false, pinned: false, invalid: false, invalidAt: null,
    start: null, end: null, body: raw.trim(), dateError: false,
  };
  const m = /^-\s+(.*)$/u.exec(raw);
  if (m === null) return entry;
  let rest = m[1] ?? '';
  let sawTag = false;
  let validSeen = false;
  let invalidSeen = false;
  for (;;) {
    const tag = /^\[([^\]]*)\]\s*/u.exec(rest);
    if (tag === null) break;
    const inner = (tag[1] ?? '').trim();
    if (inner === '!pinned') {
      entry.pinned = true;
      sawTag = true;
      rest = rest.slice(tag[0].length);
      continue;
    }
    const validity = /^(valid|invalid)\s+(\d{4}-\d{2}-\d{2})(?:\s*~\s*(\d{4}-\d{2}-\d{2}))?\s*(?:→|->)?$/u.exec(inner);
    if (validity === null) break;
    sawTag = true;
    rest = rest.slice(tag[0].length);
    const from = validity[2]!;
    const to = validity[3] ?? null;
    if (!isCalendarDay(from) || (to !== null && !isCalendarDay(to)) || (to !== null && to < from)) {
      entry.dateError = true;
      continue;
    }
    if (validity[1] === 'invalid') {
      if (to !== null) entry.dateError = true;
      if (invalidSeen && entry.invalidAt !== from) entry.dateError = true;
      invalidSeen = true;
      entry.invalid = true;
      entry.invalidAt = entry.invalidAt ?? from;
    } else {
      if (validSeen && (entry.start !== from || entry.end !== to)) entry.dateError = true;
      validSeen = true;
      entry.start = from;
      entry.end = to;
    }
  }
  entry.body = rest.trim();
  entry.parsed = sawTag;
  return entry;
}

export function formatEntry(e: {
  pinned: boolean; invalid: boolean; start: string | null; end: string | null; body: string;
  invalidAt?: string | null;
}, invalidDate: string): string {
  const tags: string[] = [];
  if (e.pinned) tags.push('[!pinned]');
  if (e.invalid) {
    const at = e.invalidAt !== null && e.invalidAt !== undefined && isCalendarDay(e.invalidAt)
      ? e.invalidAt : invalidDate;
    tags.push(`[invalid ${at} →]`);
    // 修订历史保留原有效区间：失效日期与曾经适用区间是两件事。
    if (e.start !== null) tags.push(e.end === null ? `[valid ${e.start}]` : `[valid ${e.start} ~ ${e.end}]`);
  } else if (e.start !== null) {
    tags.push(e.end === null ? `[valid ${e.start}]` : `[valid ${e.start} ~ ${e.end}]`);
  }
  const head = tags.length === 0 ? '- ' : `- ${tags.join(' ')} `;
  return `${head}${e.body}`.trimEnd();
}

export type FactKind = 'project' | 'preference' | 'other';

export interface FactShape {
  kind: FactKind;
  /** 结构化断言的主语（如“雾桥项目”“用户”）；无法可靠解析时为空。 */
  subject: string | null;
  /** 规范化属性（如“负责人”“travel.seat”）；无法可靠解析时为空。 */
  attribute: string | null;
  /** 主语在该属性上的值，用于判断重叠区间是否给出不同答案。 */
  value: string | null;
  topic: string | null;
  source: string | null;
  occurredAt: string | null;
}

const PROJECT_ATTRIBUTES = ['部署路径', '发布日', '负责人', '预算', '成员', '状态', '地址', '电话'] as const;
const PROJECT_FACT_RE = new RegExp(
  `^([\\p{L}\\p{N}_-]{1,24}?项目)(?:的)?(${PROJECT_ATTRIBUTES.join('|')})(?:是|为|在|改为|定为|[:：])?\\s*(.+)$`,
  'u',
);

const PREFERENCE_RE = /^(?:用户|主人|本人|我)(?:的|在|平时|通常|常|喜欢|偏好|习惯|优先|只|每次|一般|一向|向来|不吃|不喝)/u;
const PREFERENCE_WORD_RE = /偏好|喜欢|习惯|优先|常点|忌口|不吃|不喝|只喝|不加|过敏|通常/u;

function sourceOf(body: string): { source: string | null; text: string } {
  const match = /^\(source:\s*([^)]*)\)\s*/u.exec(body);
  return match
    ? { source: match[1]!.trim() || null, text: body.slice(match[0].length).trim() }
    : { source: null, text: body.trim() };
}

function occurredAtOf(source: string | null): string | null {
  if (!source) return null;
  const dates = [...source.matchAll(/\b(\d{4}-\d{2}-\d{2})\b/gu)].map(match => match[1]!).filter(isCalendarDay);
  if (dates.length === 0) return null;
  // 多日批次只有一个来源范围，不能伪造某一个精确事件日；留作来源日期区间。
  return dates.length === 1 ? dates[0]! : null;
}

/** 只识别能可靠落到结构化字段的断言；普通观察/自由文本不会被强行归类。 */
export function parseFactShape(body: string): FactShape {
  const initial = sourceOf(body);
  let source = initial.source;
  let text = initial.text;
  let effectiveOccurredAt = occurredAtOf(source);
  // 旧库把记录日/来源放在正文开头或彼此前后不定（`(source: …) [2026-12-03 03:08 私聊] …`
  // 或 `[2026-12-03 …] (source: …) …`）。只在解析事实视图时剥掉这些元数据；
  // 旧括号日期只作为 occurredAt 降级来源，不据此捏造有效期，也不改写原文。
  for (let i = 0; i < 4; i++) {
    const sourceTag = /^\(source:\s*([^)]*)\)\s*/u.exec(text);
    if (sourceTag) {
      source ??= sourceTag[1]!.trim() || null;
      effectiveOccurredAt ??= occurredAtOf(source);
      text = text.slice(sourceTag[0].length).trim();
      continue;
    }
    const legacy = /^\[(\d{4}-\d{2}-\d{2})(?:[ T][^\]\n]*)?\]\s*/u.exec(text);
    if (legacy && isCalendarDay(legacy[1]!)) {
      effectiveOccurredAt ??= legacy[1]!;
      text = text.slice(legacy[0].length).trim();
      continue;
    }
    const emphasis = /^\*\*\s*/u.exec(text);
    if (emphasis) { text = text.slice(emphasis[0].length).trim(); continue; }
    break;
  }
  text = text.replace(/\s*\*\*$/u, '').trim();
  const project = PROJECT_FACT_RE.exec(text);
  if (project) {
    return {
      kind: 'project', subject: project[1]!, attribute: project[2]!,
      value: project[3]!.replace(/\*\*$/u, '').trim(), topic: null, source, occurredAt: effectiveOccurredAt,
    };
  }
  if (PREFERENCE_RE.test(text) && PREFERENCE_WORD_RE.test(text)) {
    const coffee = /咖啡|拿铁|美式|卡布奇诺/u.test(text);
    const hotel = /酒店|住宿|住店|海景房|民宿/u.test(text);
    const train = /高铁|动车|二等座|一等座|靠窗|过道|座位/u.test(text);
    const dinner = /晚饭|晚餐|饮食|忌口|不吃|不喝/u.test(text);
    const tea = /茶|乌龙|绿茶|红茶|普洱/u.test(text);
    const topic = coffee ? 'food.coffee' : hotel ? 'travel.hotel' : train ? 'travel.seat'
      : dinner ? 'food.dinner' : tea ? 'drink.tea' : null;
    return {
      kind: 'preference', subject: '用户', attribute: topic, value: text,
      topic, source, occurredAt: effectiveOccurredAt,
    };
  }
  return { kind: 'other', subject: null, attribute: null, value: null, topic: null, source, occurredAt: effectiveOccurredAt };
}

export function parseSourceDate(body: string): string | null {
  return occurredAtOf(sourceOf(body).source);
}

// ─────────────────────────────── 问题理解 ───────────────────────────────

export type PreferenceIntent = 'allowed' | 'history' | 'blocked' | 'none';
export type TemporalKind = 'day' | 'month' | 'year' | 'change' | 'any' | 'unknown';

export interface TemporalTarget {
  kind: TemporalKind;
  /** 含端点；change 时只表示“截至 today”的上界。 */
  from?: string;
  to?: string;
}

export interface QuestionAnalysis {
  raw: string;
  subjects: string[];
  /** true 表示问到了某个项目但该主体不在索引里，不能拿别的项目顶替。 */
  unknownSubject: boolean;
  attribute: string | null;
  temporal: TemporalTarget;
  preference: PreferenceIntent;
  preferenceTopic: string | null;
  /** 用户明确在问自己的偏好，可作为历史模式回读。 */
  asksOwnPreference: boolean;
  asksChange: boolean;
  explicitTime: boolean;
}

const CN_DIGIT: Record<string, number> = {
  一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
};

function numberToken(raw: string): number | null {
  if (/^\d{1,4}$/u.test(raw)) return Number(raw);
  if (raw === '十') return 10;
  if (raw === '十一') return 11;
  if (raw === '十二') return 12;
  if (raw === '零') return 0;
  if (raw.includes('十')) {
    const [tens, ones] = raw.split('十');
    return (tens === '' ? 1 : CN_DIGIT[tens!] ?? NaN) * 10 + (ones === '' ? 0 : CN_DIGIT[ones!] ?? NaN);
  }
  return CN_DIGIT[raw] ?? null;
}

function fullYear(short: number): number {
  return short < 100 ? 2000 + short : short;
}

function parseTemporal(text: string, today: string | undefined): { target: TemporalTarget; explicit: boolean } {
  const normalized = text.replace(/\s+/gu, '');
  const now = today && isCalendarDay(today) ? today : undefined;
  const nowYear = now ? Number(now.slice(0, 4)) : null;
  const nowMonth = now ? Number(now.slice(5, 7)) : null;
  const invalidExplicit = (): { target: TemporalTarget; explicit: boolean } =>
    ({ target: { kind: 'unknown' }, explicit: true });

  const iso = /(\d{4})-(\d{1,2})-(\d{1,2})/u.exec(normalized);
  if (iso) {
    const day = `${iso[1]!.padStart(4, '0')}-${iso[2]!.padStart(2, '0')}-${iso[3]!.padStart(2, '0')}`;
    return isCalendarDay(day)
      ? { target: { kind: 'day', from: day, to: day }, explicit: true }
      : invalidExplicit();
  }
  const dayTarget = (year: number, monthRaw: string, dayRaw: string): { target: TemporalTarget; explicit: boolean } | null => {
    const month = numberToken(monthRaw);
    const dayOfMonth = numberToken(dayRaw);
    if (month === null || dayOfMonth === null) return invalidExplicit();
    const day = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(dayOfMonth).padStart(2, '0')}`;
    return isCalendarDay(day) ? { target: { kind: 'day', from: day, to: day }, explicit: true } : invalidExplicit();
  };
  const chineseDay = /(\d{4})年([0-9]{1,2}|[一二三四五六七八九十]{1,3})月([0-9]{1,2}|[一二三四五六七八九十]{1,3})[日号]/u.exec(normalized);
  if (chineseDay) return dayTarget(Number(chineseDay[1]), chineseDay[2]!, chineseDay[3]!)!;

  // 相对年 + 日也要先于“相对月”与“裸月”：`今年3月5日` 不是整个三月。
  const relativeDay = /(去年|今年|明年|前年)([0-9]{1,2}|[一二三四五六七八九十]{1,3})月([0-9]{1,2}|[一二三四五六七八九十]{1,3})[日号]/u.exec(normalized);
  if (relativeDay && nowYear !== null) {
    const offset = relativeDay[1] === '去年' ? -1 : relativeDay[1] === '明年' ? 1 : relativeDay[1] === '前年' ? -2 : 0;
    return dayTarget(nowYear + offset, relativeDay[2]!, relativeDay[3]!)!;
  }

  const yearMonth = /(\d{4})年([0-9]{1,2}|[一二三四五六七八九十]{1,3})月/u.exec(normalized);
  if (yearMonth) {
    const month = numberToken(yearMonth[2]!);
    const bounds = month === null ? null : monthBounds(Number(yearMonth[1]), month);
    if (bounds) return { target: { kind: 'month', ...bounds }, explicit: true };
    return invalidExplicit();
  }
  const relativeMonth = /(去年|今年|明年|前年)([0-9]{1,2}|[一二三四五六七八九十]{1,3})月/u.exec(normalized);
  if (relativeMonth && nowYear !== null) {
    const offset = relativeMonth[1] === '去年' ? -1 : relativeMonth[1] === '明年' ? 1 : relativeMonth[1] === '前年' ? -2 : 0;
    const month = numberToken(relativeMonth[2]!);
    const bounds = month === null ? null : monthBounds(nowYear + offset, month);
    if (bounds) return { target: { kind: 'month', ...bounds }, explicit: true };
    return invalidExplicit();
  }
  // 日必须优先于月：`3月5日` 不能被 `3月` 抢先解析成整月。
  const monthDay = /(\d{1,2}|[一二三四五六七八九十]{1,3})月(\d{1,2}|[一二三四五六七八九十]{1,3})[日号]/u.exec(normalized);
  if (monthDay && nowYear !== null) {
    const month = numberToken(monthDay[1]!);
    const date = numberToken(monthDay[2]!);
    const day = `${nowYear}-${String(month ?? 0).padStart(2, '0')}-${String(date ?? 0).padStart(2, '0')}`;
    if (isCalendarDay(day)) return { target: { kind: 'day', from: day, to: day }, explicit: true };
    return invalidExplicit();
  }
  const bareMonth = /(?<!\d)(\d{1,2}|[一二三四五六七八九十]{1,3})月(?:份)?(?!个)/u.exec(normalized);
  if (bareMonth && nowYear !== null) {
    const month = numberToken(bareMonth[1]!);
    const bounds = month === null ? null : monthBounds(nowYear, month);
    if (bounds) return { target: { kind: 'month', ...bounds }, explicit: true };
    return invalidExplicit();
  }
  const yearOnly = /(\d{4})年/u.exec(normalized);
  if (yearOnly) {
    const bounds = yearBounds(Number(yearOnly[1]));
    if (bounds) return { target: { kind: 'year', ...bounds }, explicit: true };
    return invalidExplicit();
  }
  const relativeYear = /(去年|今年|明年|前年)/u.exec(normalized);
  if (relativeYear && nowYear !== null) {
    const offset = relativeYear[1] === '去年' ? -1 : relativeYear[1] === '明年' ? 1 : relativeYear[1] === '前年' ? -2 : 0;
    const bounds = yearBounds(nowYear + offset);
    if (bounds) return { target: { kind: 'year', ...bounds }, explicit: true };
  }
  if (now) {
    const rel = /(前天|昨天|今天|明天|后天)/u.exec(normalized);
    if (rel) {
      const offset = rel[1] === '前天' ? -2 : rel[1] === '昨天' ? -1 : rel[1] === '明天' ? 1 : rel[1] === '后天' ? 2 : 0;
      const day = shiftDay(now, offset);
      if (day) return { target: { kind: 'day', from: day, to: day }, explicit: true };
    }
    if (/这个月|本月/u.test(normalized) && nowMonth !== null) {
      const bounds = monthBounds(nowYear!, nowMonth);
      if (bounds) return { target: { kind: 'month', ...bounds }, explicit: true };
    }
  }
  return { target: now ? { kind: 'day', from: now, to: now } : { kind: 'unknown' }, explicit: false };
}

const ATTRIBUTE_PATTERNS: Array<[RegExp, string]> = [
  [/部署(?:路径|位置|在哪|在什么|地址|到哪)|安装路径|路径在哪/u, '部署路径'],
  [/负责人|谁负责|谁在负责|由谁负责|谁主管|谁在管|主管是谁|领导是谁|谁牵头|牵头人|谁主导|责任人/u, '负责人'],
  [/预算|经费|开支|花多少|成本多少/u, '预算'],
  [/发布日|发布日期|发布时间|上线日期|上线时间|什么时候发布|哪天发布/u, '发布日'],
  [/成员|有谁参与|谁参与/u, '成员'],
  [/地址|地点|位置/u, '地址'],
  [/电话|联系方式/u, '电话'],
];

function attributeOf(text: string): string | null {
  return ATTRIBUTE_PATTERNS.find(([pattern]) => pattern.test(text))?.[1] ?? null;
}

const PREFERENCE_TOPIC_PATTERNS: Array<[string, RegExp]> = [
  ['travel.seat', /动车|高铁|二等座|一等座|靠窗|过道|座位|坐哪|选座/u],
  ['travel.hotel', /酒店|旅馆|住宿|民宿|海景房|住哪|订房/u],
  ['food.coffee', /咖啡|拿铁|美式|卡布奇诺/u],
  ['food.dinner', /晚饭|晚餐|吃什么|忌口|餐厅/u],
  ['drink.tea', /茶|乌龙|绿茶|红茶|普洱/u],
];

function preferenceTopicOf(text: string): string | null {
  return PREFERENCE_TOPIC_PATTERNS.find(([, pattern]) => pattern.test(text))?.[0] ?? null;
}

const SELF_RE = /我(?:想|要|打算|准备|来|喝|点|买|订|选|挑|坐|吃|住|用|通常|平时|一般|习惯|喜欢)|我.{0,6}(?:想|要|打算|准备)(?:坐|选|挑|喝|吃|买|订|来|用)|帮我|给我|替我|为我|今天想|今晚想|明天想|周末/u;
const IMPLICIT_SELF_RE = /^(?:请|麻烦)?(?:来|要|买|订|选|挑|推荐|安排|点)(?:一|个|杯|张|下|点|份)?/u;
const THIRD_PARTY_RE = /(?:替|给|帮|为|代)(?!我|自己|俺)(?:朋友|同事|家人|父母|妈妈|爸爸|表姐|表哥|妻子|丈夫|孩子|客户|他|她|别人)|(?:替|给|帮|为|代)(?!我|自己|俺)[\p{L}]{1,4}(?:挑|选|点|买|订|安排|推荐|找|做|决定|写)|(?:表姐|表哥|妈妈|爸爸|朋友|同事|客户|家人|别人|孩子|妻子|丈夫|他|她).{0,12}(?:挑|选|点|买|订|安排|推荐|要)|我(?:的)?(?:朋友|同事|家人|父母|妈妈|爸爸|表姐|表哥|妻子|丈夫|孩子|客户|他|她|别人)/u;
// 人类亲属/关系称谓比少数例子多得多；偏好应用是高风险动作，默认一律按“他人”处理。
const THIRD_PARTY_KIN_RE = /(?:老婆|老公|丈夫|妻子|媳妇|太太|女朋友|男朋友|女友|男友|对象|室友|舍友|闺蜜|兄弟|姐妹|同事|同学|老师|老板|领导|亲戚|叔叔|阿姨|舅舅|姑姑|爷爷|奶奶|外公|外婆|表哥|表姐|堂哥|堂姐|表弟|表妹|朋友|家人|父母|妈妈|爸爸|儿子|女儿|孩子|别人|姥爷|姥姥|岳母|岳父|婆婆|公公|嫂子|姐夫|妹夫|弟媳|妈|爸|姐|哥|弟|妹)/u;
const QUOTE_RE = /翻译|翻成|译成|英文怎么说|英语怎么说|引述|引用|转述|原话|把[“"「『].{1,30}[”"」』]/u;
const NEGATE_RE = /不想|不太想|不太喜欢|不太愿意|不要|别再|不用再|不再喜欢|不许|别给我|不考虑|不喜欢|不愿意|没打算|没有打算|没想|不打算|没准备|戒了|这次不|今天不|今晚不|暂时不/u;
const OVERRIDE_RE = /以后(?:都)?(?:改|换|不)|改坐|改成|改为|换成/u;
const DISCUSS_RE = /写|论文|研究|讨论|分析|比较|介绍|学习|文章|报告|关于|测评|菜谱|教程/u;
const ASK_OWN_PREF_RE = /我(?:的|以前|过去|曾经|平时|通常)?(?:座位|咖啡|酒店|饮食)?(?:的)?(?:偏好|习惯|喜好|喜欢什么|喜欢.{0,8}吗|通常.{0,8}吗|是不是喜欢)/u;

/**
 * 分析当前问题（只应传当前原句/已裁剪的焦点，不要传“最近 5 条”聚合）。
 * 解析不到的主体/属性保持 null；调用侧不得把未知当成“可以随便替代”。
 */
export function analyzeQuestion(text: string, entries: readonly { summary?: string }[] = [], today?: string): QuestionAnalysis {
  const raw = text.trim();
  const normalized = raw.replace(/\s+/gu, '');
  const explicitSubjects: string[] = [];
  // 先从已有索引中认出主体（覆盖“现在谁在负责雾桥项目”这类倒装）。
  const known = new Set<string>();
  for (const entry of entries) {
    const shape = parseFactShape((entry as { summary?: string }).summary ?? '');
    if (shape.kind === 'project' && shape.subject) known.add(shape.subject);
  }
  for (const subject of [...known].sort((a, b) => b.length - a.length)) {
    if (normalized.includes(subject) && !explicitSubjects.includes(subject)) explicitSubjects.push(subject);
  }
  // 没见过的项目名也要认出来：否则会把另一个项目的事实当作答案。
  const rawMatches = normalized.match(/[\p{L}\p{N}_-]{1,24}?项目/gu) ?? [];
  for (const rawMatch of rawMatches) {
    let candidate = rawMatch;
    for (;;) {
      const stripped = candidate.replace(/^(?:请问|麻烦|想问|问一下|告诉我|我想知道|现在|目前|当前|如今|眼下|谁|在|由|是|负责|管理|主管|的|那|这|和|与|跟|及|还有|以及|一下|查|问问|知道|告诉|我|你)+/u, '');
      if (stripped === candidate) break;
      candidate = stripped;
    }
    if (candidate.endsWith('项目') && candidate.length >= 3 && !explicitSubjects.includes(candidate)) {
      explicitSubjects.push(candidate);
    }
  }
  const unknownSubject = explicitSubjects.some(subject => !known.has(subject));
  const attribute = attributeOf(normalized);
  const { target: parsedTemporal, explicit: explicitTime } = parseTemporal(raw, today);
  const asksChange = /(?:从.{0,24}(?:换|变|改)|换(?:成|为|到|给)?了?谁|怎么(?:变|换)|如何(?:变|换)|历任|先后|前后任|变更|接任|接替|继任|沿革|(?:负责人|项目|计划).{0,16}(?:变化|变动)|(?:变化|变动).{0,8}(?:负责人|项目))/u.test(normalized);
  let temporal: TemporalTarget = parsedTemporal;
  if (asksChange && !explicitTime) temporal = { kind: 'change', ...(today && isCalendarDay(today) ? { to: today } : {}) };
  if (/(?:以前|过去|曾经|历史上|当时)/u.test(normalized) && !explicitTime && !asksChange) temporal = { kind: 'any' };

  const preferenceTopic = preferenceTopicOf(normalized);
  const asksOwnPreference = ASK_OWN_PREF_RE.test(normalized);
  let preference: PreferenceIntent = 'none';
  if (preferenceTopic) {
    if (NEGATE_RE.test(normalized) && !/(?:不要了|不再喜欢了).*?(?:以后|现在)/u.test(normalized)) preference = 'blocked';
    else if (QUOTE_RE.test(normalized) || THIRD_PARTY_RE.test(normalized)
      || THIRD_PARTY_KIN_RE.test(normalized) || DISCUSS_RE.test(normalized)) preference = 'blocked';
    else if (OVERRIDE_RE.test(normalized) && !/换一种方式/u.test(normalized)) preference = 'blocked';
    else if (asksOwnPreference) preference = /以前|过去|曾经/u.test(normalized) ? 'history' : 'allowed';
    else if (SELF_RE.test(normalized) || IMPLICIT_SELF_RE.test(normalized)) preference = 'allowed';
    else preference = 'blocked';
  } else if (asksOwnPreference && !NEGATE_RE.test(normalized) && !QUOTE_RE.test(normalized)
    && !THIRD_PARTY_RE.test(normalized) && !THIRD_PARTY_KIN_RE.test(normalized)) {
    // “我喜欢什么？”没有主题词也是合法询问：交给 BM25 找候选，但只在本人语境下。
    preference = /以前|过去|曾经/u.test(normalized) ? 'history' : 'allowed';
  }

  return {
    raw, subjects: explicitSubjects, unknownSubject, attribute, temporal,
    preference, preferenceTopic, asksOwnPreference, asksChange, explicitTime,
  };
}

export function rangeCoversDay(entry: Pick<MemoryEntry, 'start' | 'end' | 'dateError'>, day: string): boolean {
  if (!isCalendarDay(day)) return false;
  if (entry.dateError) return false;
  if (entry.start !== null && day < entry.start) return false;
  if (entry.end !== null && day > entry.end) return false;
  return true;
}

export function rangeIntersects(entry: Pick<MemoryEntry, 'start' | 'end' | 'dateError'>, from: string, to: string): boolean {
  if (!isCalendarDay(from) || !isCalendarDay(to) || from > to || entry.dateError) return false;
  if (entry.start !== null && entry.start > to) return false;
  if (entry.end !== null && entry.end < from) return false;
  return true;
}

export function hasBoundedRange(entry: MemoryEntry): boolean {
  return entry.start !== null || entry.end !== null || entry.invalid;
}
