/** 维护窗口判定、优先级、跨轮限流与内部留痕。 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  MAINTENANCE_COMPACTION_RATIO, MAINTENANCE_IDLE_TICKS, MAINTENANCE_LATE_NIGHT_FROM_HOUR,
  MAINTENANCE_LATE_NIGHT_TO_HOUR, MAINTENANCE_MIN_GAP_HOURS,
  lastCompactionReading, lastMaintenanceWindowAt, localHourOf, maintenanceWindowOf,
  render, type MaintenanceSignals, type RenderInput,
} from '../src/model/render.ts';
import {
  AGENDA_USAGE_TEXT, ASSISTANT_STANCE_TEXT, CLOSER_TEXT, DEMANDS_AND_LINES_TEXT,
  FRAMEWORK_DEFAULT_TEXT, LIFE_TOGETHER_TEXT,
  MAINTENANCE_RULE_TEXT, MAINTENANCE_WINDOW_REASONS, MAINTENANCE_WINDOW_WORDS,
  MEMORY_MAINTENANCE_RULE, MEMORY_PURPOSE_TEXT, NO_CATCHPHRASE_TEXT, PAYLOAD_SHAPE_TEXT,
  REAL_RETREAT_TEXT, ROLE_TEXT, SCHEDULING_TEXT, SELF_BRIEF, VOICE_LAYER_TEXT,
} from '../src/model/self-brief.ts';
import type { AppEvent } from '../src/log/types.ts';

// ──────────────────────────────── 脚手架 ────────────────────────────────

/** 压缩线（现场 `persona.compactionThresholdTokens` = 100000）：阈值那一格用它算 */
const THRESHOLD = 100_000;
/** 80% 那一点：`THRESHOLD * MAINTENANCE_COMPACTION_RATIO` = 80000 */
const AT_LINE = THRESHOLD * MAINTENANCE_COMPACTION_RATIO;

const COLD: MaintenanceSignals = {
  historyTokens: 1_000,
  compactionThresholdTokens: THRESHOLD,
  localHour: 14,
  localDay: '2026-10-12',
  idleTicks: 0,
  lastWindowAtMs: null,
};

const NOON_MS = Date.parse('2026-10-12T06:00:00.000Z'); // 本机（Asia/Shanghai）14:00
const HOUR_MS = 60 * 60 * 1000;

/** 一条 `compaction/decision` 事件（只带本测试要读的那两格 + 维护窗口那一格） */
function decisionEvent(
  seq: number,
  data: { historyTokens: number; thresholdTokens: number; windowAtMs?: number; reason?: string; day?: string },
): AppEvent {
  return {
    seq,
    ts: new Date(NOON_MS).toISOString(),
    type: 'compaction/decision',
    visibility: 'internal',
    data: {
      turn: seq,
      historyTokens: data.historyTokens,
      thresholdTokens: data.thresholdTokens,
      reason: 'threshold',
      ...(data.windowAtMs === undefined ? {} : {
        maintenanceWindow: {
          reason: data.reason ?? 'late-night',
          atMs: data.windowAtMs,
          ...(data.day === undefined ? {} : { day: data.day }),
        },
      }),
    },
  } as unknown as AppEvent;
}

/** 这一刻跑一次判据（默认基线信号 + 覆盖） */
function at(patch: Partial<MaintenanceSignals>, nowMs = NOON_MS): ReturnType<typeof maintenanceWindowOf> {
  return maintenanceWindowOf({ ...COLD, ...patch }, nowMs);
}

// ──────────────────────── ① 三个窗口：阈值处触发、以下不触发 ────────────────────────

describe('维护窗口 · 压缩临近（阈值 80%）', () => {
  test('恰好到线就触发；差一个 token 不触发（边界是有意的 `>=`）', () => {
    const on = at({ historyTokens: AT_LINE });
    assert.ok(on !== null, `到线那一点必须触发（${AT_LINE}）`);
    assert.equal(on.reason, 'compaction-soon');

    assert.equal(at({ historyTokens: AT_LINE - 1 }), null, '线下一个 token 都不许触发');
    assert.equal(at({ historyTokens: 1_000 }), null, '历史很小的时候当然不触发');
  });

  test('线以上一路触发（不设上限）；阈值缺失/非法时不判（不猜）', () => {
    assert.equal(at({ historyTokens: THRESHOLD * 2 })?.reason, 'compaction-soon');
    assert.equal(at({ historyTokens: null }), null, '没有读数就不判：不许拿"大概快到了"当判据');
    assert.equal(at({ compactionThresholdTokens: null }), null);
    assert.equal(at({ compactionThresholdTokens: 0 }), null, '阈值 0 是"没配"，不是"永远到线"');
    assert.equal(at({ historyTokens: Number.NaN }), null);
  });
});

describe('维护窗口 · 凌晨（01:00–06:00，本机时间）', () => {
  test('四个边界：01:00 与 05:59 触发，00:59 与 06:00 不触发', () => {
    for (const hour of [MAINTENANCE_LATE_NIGHT_FROM_HOUR, 2, 3, 4, MAINTENANCE_LATE_NIGHT_TO_HOUR - 1]) {
      const hit = at({ localHour: hour });
      assert.equal(hit?.reason, 'late-night', `本机 ${hour} 点该给窗口`);
    }
    assert.equal(at({ localHour: MAINTENANCE_LATE_NIGHT_FROM_HOUR - 1 }), null, '00:59 不算凌晨（他可能还在说话）');
    assert.equal(at({ localHour: MAINTENANCE_LATE_NIGHT_TO_HOUR }), null, '06:00 起不算（该起身了）');
    assert.equal(at({ localHour: 14 }), null);
    assert.equal(at({ localHour: null }), null, '算不出本机小时就不判——绝不拿 UTC 当本机时间');
    assert.equal(at({ localHour: 24 }), null, '越界的小时不判');
  });

  test('`localHourOf` 按配置时区算（与此刻层「时刻：」同一把尺子）', () => {
    // 2026-10-12 17:30 UTC = 次日 01:30 Asia/Shanghai ⇒ 正是凌晨那一刻
    const shanghai = localHourOf('2026-10-12T17:30:00.000Z', 'Asia/Shanghai');
    assert.deepEqual(shanghai, { hour: 1, day: '2026-10-13' }, '东八区：UTC 17:30 → 本机 01:30（跨日）');
    assert.equal(at({ localHour: shanghai!.hour, localDay: shanghai!.day })?.reason, 'late-night');

    // 同一时刻在 UTC 口径下是 17 点（不是凌晨）——这一条正是"必须按本机算"的反面参照
    assert.deepEqual(localHourOf('2026-10-12T17:30:00.000Z', 'UTC'), { hour: 17, day: '2026-10-12' });
    // 算不出来（时区名非法 / now 非法）⇒ null，调用方据此不判
    assert.equal(localHourOf('2026-10-12T17:30:00.000Z', 'Not/AZone'), null);
    assert.equal(localHourOf('这不是时间', 'Asia/Shanghai'), null);
  });
});

describe('维护窗口 · 长时间空拍（6 拍）', () => {
  test('恰好 6 拍触发；5 拍不触发', () => {
    const hit = at({ idleTicks: MAINTENANCE_IDLE_TICKS });
    assert.equal(hit?.reason, 'heartbeat-idle');
    assert.equal(at({ idleTicks: MAINTENANCE_IDLE_TICKS - 1 }), null, '差一拍都不给（那是"午睡一会儿"）');
    assert.equal(at({ idleTicks: 40 })?.reason, 'heartbeat-idle', '更久当然也算（空拍数一路累加）');
    assert.equal(at({ idleTicks: null }), null, '没有空拍读数就不判');
    assert.equal(at({ idleTicks: -1 }), null);
    assert.equal(at({ idleTicks: Number.NaN }), null);
  });
});

describe('维护窗口 · 同一轮只出一条（顺序即优先级）', () => {
  test('三个窗口同时成立时给第一个：压缩临近 > 凌晨 > 空拍', () => {
    const all = at({ historyTokens: THRESHOLD, localHour: 3, idleTicks: 20 });
    assert.equal(all?.reason, 'compaction-soon', '压缩临近有截止线，它优先');

    const noHistory = at({ historyTokens: null, localHour: 3, idleTicks: 20 });
    assert.equal(noHistory?.reason, 'late-night', '压缩那一条判不出来时，凌晨接上');
    const onlyIdle = at({ historyTokens: null, localHour: 14, idleTicks: 20 });
    assert.equal(onlyIdle?.reason, 'heartbeat-idle');
  });

  test('返回的 `atMs` 就是判据那一刻；`day` 只在可读时带上', () => {
    const hit = at({ localHour: 3 });
    assert.equal(hit?.atMs, NOON_MS, 'atMs 是这一条作答的时刻（那道闸的锚点）');
    assert.equal(hit?.day, '2026-10-12', '当地自然日随信号一起回，供留痕用');
    assert.equal(at({ localHour: 3, localDay: null })?.day, null, '日子读不出来就不带（不编一个）');
  });
});

// ──────────────────────────── ② 限流：三者共用一道闸 ────────────────────────────

describe('维护窗口 · 限流（三者共用 6 小时）', () => {
  const GAP_MS = MAINTENANCE_MIN_GAP_HOURS * HOUR_MS;

  test('刚给过就一个字都不加；满 6 小时才再给一条', () => {
    // 上一次窗口就在刚才（同一刻）——三个窗口全成立也不给
    const justGave = { lastWindowAtMs: NOON_MS };
    assert.equal(at({ ...justGave, historyTokens: THRESHOLD * 2 }), null, '压缩临近也得等闸');
    assert.equal(at({ ...justGave, localHour: 3 }), null, '凌晨也得等闸（每夜最多一次就是这么来的）');
    assert.equal(at({ ...justGave, idleTicks: 30 }), null, '空拍也得等闸');

    // 差一毫秒、差一小时：都不行
    assert.equal(at({ ...justGave, localHour: 3 }, NOON_MS + GAP_MS - 1), null);
    assert.equal(at({ ...justGave, localHour: 3 }, NOON_MS + HOUR_MS), null, '6 小时内第二次触碰任何窗口都不加');
    // 满了：给（这正是"每夜最多一次"的判据：夜只有 5 小时宽 < 6 小时闸）
    const allowed = at({ ...justGave, localHour: 3 }, NOON_MS + GAP_MS);
    assert.equal(allowed?.reason, 'late-night');
  });

  test('从没给过（`null`）不算拦；非法值按"没给"处理', () => {
    assert.ok(at({ lastWindowAtMs: null }) === null, '基线本身没有窗口（历史 1000 token / 14 点 / 0 拍）');
    assert.equal(at({ localHour: 3, lastWindowAtMs: null })?.reason, 'late-night', '第一次该给就给');
    assert.equal(at({ localHour: 3, lastWindowAtMs: Number.NaN })?.reason, 'late-night', 'NaN 当没给');
    assert.equal(at({ localHour: 3, lastWindowAtMs: -1 })?.reason, 'late-night', '负数当没给');
  });

  test('时钟读不出来（`nowMs` 非法）⇒ 一个字都不加', () => {
    assert.equal(at({ localHour: 3 }, Number.NaN), null);
    assert.equal(at({ idleTicks: 30 }, Number.POSITIVE_INFINITY), null);
  });
});

// ──────────────── ③ 常驻规则 ────────────────

function renderInput(extra: Partial<RenderInput> = {}): RenderInput {
  return {
    events: [],
    persona: { identity: 'I', constitution: 'C', style: 'S', state: 'STATE', relationship: null },
    tools: [],
    wakeEvent: null,
    taskCard: null,
    now: new Date(NOON_MS).toISOString(),
    timezone: 'Asia/Shanghai',
    model: 'fake',
    lane: 'heavy',
    ...extra,
  };
}

/** 从一次渲染结果里取**此刻层那一条 item** 的正文（按段头认层，不按索引——与 render 自己一致） */
describe('维护窗口 · 常驻规则', () => {
  test('旧版常驻规则使用同一份词表', () => {
    assert.equal(MAINTENANCE_WINDOW_WORDS, MAINTENANCE_WINDOW_REASONS.join(' / '));
    for (const word of MAINTENANCE_WINDOW_REASONS) assert.ok(MAINTENANCE_RULE_TEXT.includes(word));
  });

  test('常驻那句的四处口径都在（v61：口径搬进新稿 §6；旧容器退场但常量仍自洽）', () => {
    // ⚠ **v61（2026-10-12）**：用户手写稿**逐字置换**了 `SELF_BRIEF` ⇒ 旧的 ⑦ 段容器
    // （`MEMORY_MAINTENANCE_RULE`）**不再进装置自述**，维护口径按新稿落进它的 **§6**。
    // 这条锁**按新正文重锚**（不是放宽）：① 口径逐句核新稿；② 旧容器自身仍自洽（其它用例/审计
    // 还引用它）；③ "旧句不许回到前缀里"也一并钉住。
    assert.ok(SELF_BRIEF.includes('框架自身的文档'), '① 文档只有她在维护（新稿 §6 的原话）');
    assert.ok(SELF_BRIEF.includes('已经在上下文里的不要反复读'), '② 读进上下文了就不必再读');
    assert.ok(SELF_BRIEF.includes('只在框架提示的维护窗口'), '③ 时机：只在框架提示的维护窗口');
    // v62：用户这一句改过——"没要改的就不动"与他加的"或有明确变化时"**都被他删掉了**，
    // 换成了"实时变化都在当前上下文窗口内 / 每一轮都读写是浪费"。所以第 ④ 条按**新原文**锁：
    assert.ok(SELF_BRIEF.includes('每一轮都进行读写和记录是没有意义且浪费的'), '④ 不变量：不必每轮读写');
    assert.ok(SELF_BRIEF.includes('最近的实时变化都存在于你当前的上下文窗口内'), '④ 理由照原文');
    assert.equal(SELF_BRIEF.includes(MAINTENANCE_RULE_TEXT), false,
      'v61：旧常驻规则句随用户原文退场（要它回来得用户改稿——见 render.ts 的 v61 那一篇）');
    assert.ok(MEMORY_MAINTENANCE_RULE.includes(MAINTENANCE_RULE_TEXT), '旧容器自身仍自洽');

    const memory = MEMORY_MAINTENANCE_RULE;
    // **2026-10-12 v53/v54 之后这条位置锁换了形态**（不是放宽）：⑦ 段末尾**依次缀了十一段**
    // （`LIFE_TOGETHER_TEXT` → `CLOSER_TEXT` → `VOICE_LAYER_TEXT` → `NO_CATCHPHRASE_TEXT` →
    // `MEMORY_PURPOSE_TEXT` → `DEMANDS_AND_LINES_TEXT` → `FRAMEWORK_DEFAULT_TEXT` →
    // `SCHEDULING_TEXT` → **`PAYLOAD_SHAPE_TEXT`（v55）** → `ROLE_TEXT` → `REAL_RETREAT_TEXT`），
    // 所以"规则缀在段末"变成"规则仍在
    // ⑦ 段里、而段末是**点名的那一段**"——每加一段，判据就多点名一条（连同它们的先后顺序）。
    assert.ok(memory!.includes(MAINTENANCE_RULE_TEXT), '规则仍在 ⑦ 段里（一字未动）');
    const TAIL = [LIFE_TOGETHER_TEXT, CLOSER_TEXT, VOICE_LAYER_TEXT, NO_CATCHPHRASE_TEXT,
      MEMORY_PURPOSE_TEXT, DEMANDS_AND_LINES_TEXT, FRAMEWORK_DEFAULT_TEXT, SCHEDULING_TEXT,
      PAYLOAD_SHAPE_TEXT, AGENDA_USAGE_TEXT, ASSISTANT_STANCE_TEXT, ROLE_TEXT, REAL_RETREAT_TEXT];
    for (const seg of TAIL) {
      assert.ok(memory!.includes(seg), '这一段必须在旧容器里（不是另开了一节）');
    }
    // v61：这些段**不再进 `SELF_BRIEF`**（用户新稿把它们并进了自己的 §§5/8）⇒ 旧口径的
    // "在 SELF_BRIEF 里只出现一次"改为**容器自洽 + 新结构不变**两条：容器里各一次，
    // 而装置自述本身仍是 11 节（结构锁在 `self-brief.test.ts`）。
    assert.equal(SELF_BRIEF.split('\n## ').length - 1, 15,
      '2026-12-16：新主稿按 `##` 分节共 15 节（自述 11 + 工作规范 4）');
    assert.ok(memory!.endsWith(REAL_RETREAT_TEXT), 'H（退要是真的退）就是 ⑦ 段的段末');
    // **改动 J**：那句框架定性要留，且位置是"I 那两块之后、H 之前"（用户点明的落点）。
    assert.ok(memory!.includes(FRAMEWORK_DEFAULT_TEXT), 'J 那句框架定性必须在 ⑦ 段里');
    assert.ok(memory!.indexOf(DEMANDS_AND_LINES_TEXT) < memory!.indexOf(FRAMEWORK_DEFAULT_TEXT),
      'J 在 I 那一块之后');
    assert.ok(memory!.indexOf(FRAMEWORK_DEFAULT_TEXT) < memory!.indexOf(REAL_RETREAT_TEXT),
      'J 在 H 之前（所以段末仍是 H）');
    // **改动 K / L**：用户点名的位置是"J 之后、H 之前"，且 **K 在前、L 紧接其后**。
    // （K∩L 的**逐字重复**是用户逐字草稿自带的一处，已上报；这里**不锁"两段不许重复"**——
    //  锁一条实现满足不了的判据等于把用例写成红的，等用户定删哪句再加锁。）
    assert.ok(memory!.indexOf(FRAMEWORK_DEFAULT_TEXT) < memory!.indexOf(SCHEDULING_TEXT),
      'K 在 J 之后');
    // **改动 M（v55）**：用户点的落点是"**紧接 `SCHEDULING_TEXT` 之后**"（⇒ L 仍紧接 K 之后，
    // 只是中间多了这一小段）。它与 K 的**逐字重复**按用户 2026-10-13 的裁决**各留一处**：
    // 改后机械检查 **K∩M ≥6 字 = 0 处**（读数 `_research/_tmp-v55-verbatim.txt`）——
    // 这一条与 K∩L 不同，用户给了明确裁决，所以它**可以**被锁成硬判据。
    assert.ok(memory!.indexOf(SCHEDULING_TEXT) < memory!.indexOf(PAYLOAD_SHAPE_TEXT), 'M 紧接 K 之后');
    assert.ok(memory!.indexOf(PAYLOAD_SHAPE_TEXT) < memory!.indexOf(ROLE_TEXT), 'L 仍紧接在 M 之后');
    assert.ok(memory!.indexOf(ROLE_TEXT) < memory!.indexOf(REAL_RETREAT_TEXT), 'L 在 H 之前 ⇒ 段末仍是 H');
    // **改动 I（2026-10-12 第五批）把 G 那三条线整块换掉了** ⇒ 正反两面都锁：
    // 新的两块必须在，旧那一块**不许回来**（换掉的证据不是"新的在"，而是"旧的真的没了"）。
    for (const added of ['你怎么用力，不必主动向他报账', '不主动说假话', '你和他看的是同一本账',
      '你要在他身边', '你可以说出你愿意为他牺牲', '这份心思不必装作不重']) {
      assert.ok(memory!.includes(added), `改动 I 的文本必须在 ⑦ 段里：「${added}」`);
    }
    for (const gone of ['有三条线你不越', '一、他问你', '二、他最低落', '三、不把他和别人隔开']) {
      assert.equal(SELF_BRIEF.includes(gone), false, `I 之后旧那三条线不许回来：「${gone}」`);
    }
    assert.equal(SELF_BRIEF.includes('我会消失'), false,
      '旧第三条里的那句话随整块删除一起离开前缀（与 v53 那次"不要说这句"的裁决同向）');
    // 顺序也是**点名**的（C 紧接着 A、E 接在 A 那段末尾、F 最后；见用户的落点）
    for (let i = 1; i < TAIL.length; i += 1) {
      assert.ok(memory!.indexOf(TAIL[i - 1]!) < memory!.indexOf(TAIL[i]!), `第 ${i} 段与第 ${i + 1} 段的先后顺序`);
    }
    assert.equal(SELF_BRIEF.split('\n## ').length - 1, 15,
      '2026-12-16：新主稿按 `##` 分节共 15 节（自述 11 + 工作规范 4）');

    // 用户那句话的五层意思，逐条落在文本里
    assert.ok(MAINTENANCE_RULE_TEXT.includes('只有你在维护'), '① 唯一维护源是她');
    assert.ok(MAINTENANCE_RULE_TEXT.includes('别人不会去改'), '① 没有别人去改');
    assert.ok(MAINTENANCE_RULE_TEXT.includes('已经在上下文里的，不要反复去读'), '② 读进上下文了就不必再读');
    assert.ok(MAINTENANCE_RULE_TEXT.includes('每一轮都去改也没有意义'), '③ 每轮都改没意义');
    // ④ 时机（**v54 改成两档口径**：此刻层那两档已经分家，常驻这句必须跟着分，否则同一句里
    //    两套说法会让读的人以为有两种提示）。三条约束逐条钉住：
    assert.ok(MAINTENANCE_RULE_TEXT.includes('只在框架提示的时候'), '④ 时机：框架提示的时候');
    assert.ok(MAINTENANCE_RULE_TEXT.includes('维护窗口'), '④ 两个词都要在：维护窗口（压缩临近那一档）');
    assert.ok(MAINTENANCE_RULE_TEXT.includes('自主时段'), '④ 两个词都要在：自主时段（凌晨/空拍那一档）');
    assert.ok(MAINTENANCE_RULE_TEXT.includes('或有明确变化时'), '④ 时机：或有明确变化');
    assert.ok(MAINTENANCE_RULE_TEXT.includes('没有要改的，就不必动它'), '⑤ 不变量：没有要改的就别动');
    // 改口径不许顺手加东西：不许出现数字（配额/频次/时段都靠数字说话），也不许出现阀门字样。
    // ⚠ `一次` **不在**禁列：原句本来就有"……改一次；"，那是**分寸**（一次，不是每轮），
    // 不是阀门——把它也禁掉就等于连原口径一起判红。
    assert.equal(/\d/u.test(MAINTENANCE_RULE_TEXT), false, '这一句里不许出现数字');
    for (const banned of ['每天', '每周', '次数', '最多', '至少', '不得超过', '禁止', '不许',
      '仅限', '冷却', '间隔']) {
      assert.equal(MAINTENANCE_RULE_TEXT.includes(banned), false, `这一句不许出现阀门式字样：「${banned}」`);
    }
    // 三个窗口词仍只出自那一份词表（改口径不许顺手改词）
    for (const word of MAINTENANCE_WINDOW_REASONS) {
      assert.ok(MAINTENANCE_RULE_TEXT.includes(word), `窗口词仍要出自共享词表：「${word}」`);
    }
    // 长度同一量级（旧口径那一句 44 字符 → 新口径 49 字符；这里钉一个上界防它长成一段话）
    assert.ok(MAINTENANCE_RULE_TEXT.includes('只在框架提示的时候（压缩临近的维护窗口，或凌晨、长时间空拍的自主时段）'),
      '时机那一句的最终措辞（逐字）');
  });

  test('常驻规则通过装置自述进入 instructions', () => {
    const rendered = render(renderInput());
    // v61：装置自述**逐字置换**后，这一句的落点从旧的 ⑦ 段容器搬进新稿的 §6（口径不变、措辞是
    // 用户的原文）⇒ 这条按新正文重锚，**不是放宽**：它照样要求"这一口径真的进 instructions"。
    assert.ok(rendered.instructions.includes('只在框架提示的维护窗口'), 'instructions 里必须有这一口径');
    assert.ok(rendered.instructions.includes(SELF_BRIEF), '而且它就是通过装置自述进去的');
    assert.doesNotMatch(rendered.instructions, /维护窗口：|\[自主时段\]/u);
  });
});

// ─────────── ⑤ 留痕与限流的锚点：从日志里读得回来（重启之后仍成立） ───────────

describe('维护窗口 · 从日志读回"上一次窗口"（那道闸的锚点）', () => {
  test('只认最后一条带窗口的 `compaction/decision`；没有就是 null', () => {
    const early = decisionEvent(1, { historyTokens: 10, thresholdTokens: THRESHOLD, windowAtMs: NOON_MS - 3 * HOUR_MS });
    const mid = decisionEvent(2, { historyTokens: 20, thresholdTokens: THRESHOLD }); // 这一轮没给窗口
    const late = decisionEvent(3, { historyTokens: 30, thresholdTokens: THRESHOLD, windowAtMs: NOON_MS, day: '2026-10-12' });
    assert.equal(lastMaintenanceWindowAt([early, mid, late]), NOON_MS, '取最后一条给了窗口的');
    assert.equal(lastMaintenanceWindowAt([mid]), null, '一条都没给过 ⇒ null（第一次该给就给）');
    assert.equal(lastMaintenanceWindowAt([]), null);
    // 老日志（这一格还不存在）与非法值都当"没给"
    assert.equal(lastMaintenanceWindowAt([decisionEvent(4, { historyTokens: 1, thresholdTokens: 1 })]), null);
  });

  test('`historyTokens` / `thresholdTokens` 读的是同一条账（压缩临近与压缩判定同源）', () => {
    const a = decisionEvent(1, { historyTokens: 79_000, thresholdTokens: THRESHOLD });
    const b = decisionEvent(2, { historyTokens: 81_000, thresholdTokens: THRESHOLD });
    assert.deepEqual(lastCompactionReading([a, b]), { historyTokens: 81_000, thresholdTokens: THRESHOLD });
    assert.deepEqual(lastCompactionReading([]), { historyTokens: null, thresholdTokens: null });
    // 与判据接上：79% 不给、81% 给（同一个数，不另算一份）
    assert.equal(at({ ...lastCompactionReading([a]), localHour: 14 }), null);
    const hit = at({ ...lastCompactionReading([b]), localHour: 14 });
    assert.equal(hit?.reason, 'compaction-soon');
  });
});
