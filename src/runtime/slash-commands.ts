/**
 * 人打的斜杠指令：`/compact [交接内容]` 与 `/stop`。
 *
 * ## compact / handoff（2026-12-15 合并）
 *
 * `/handoff` 不再单独存在：主动交接并入 `/compact`。
 *   • `/compact` 留空 → 默认 compact：由 `renderHandoffNote` 自动生成交接笔记；
 *   • `/compact <交接内容>` → 她/人写的那段内容原样作为摘要，再遮蔽截至此刻的历史；
 *   • 旧输入 `/handoff` 走 unknown，回一句“已并入 /compact”，不做独立动作。
 * 人类斜杠与她的 `command compact` 共用同一份 `planSlashCompaction`（同一遮蔽点/安全边界）。
 *
 * ## /stop
 *
 * 用户急停（2026-10-16 加）：不是“让她做点什么”，而是用户自己动手——掐断正在跑的流、
 * 清空待处理队列；在入口就办完，绝不该触发压缩。动作在 `real-loop.ts` 的 `handleStopCommand`。
 *
 * ## 边界
 *
 * 斜杠只认本机对话流（`wake/manual`，且 `via` 为空）；群里谁都能打的文字不能决定她该忘掉什么。
 * 解析只认整条消息以指令词开头：一句话中间出现 `/compact` 不算；全角斜杠也认。
 * 不认识的、形状像指令的词回 `unknown`（上层回一句“没有这个指令”，不当普通消息发给她）。
 *
 * 这个文件只做纯解析与文案；真正压缩在 `real-loop.ts` 的 `handleSlashCommands`。
 * `/compact` 与（旧）`/handoff` 的机制都是写 `compaction/summary`：那是唯一一条下一个
 * turn 读得到的路（渲染层只认这个事件，且 `coveredUpToSeq` 必须严格大于已有值）。
 */

/** 识别出来的指令种类 */
export type SlashCommandKind = 'compact' | 'stop' | 'unknown';

export interface SlashCommand {
  kind: SlashCommandKind;
  /** `unknown` 时是被打出来的那个词（回话时点名用），其余为指令名 */
  name: string;
  /** 指令后面跟的内容（/compact 的交接内容；/stop 不用）；没有就是空串 */
  argument: string;
}

/**
 * 指令词名单（小写比对；这里同时是"哪些词算指令"的唯一名单）。
 *
 * `stop`（2026-10-16 加）来自用户的原话：「加一个 **`/stop` 指令**，让我能**打断今天这种无限循环**。
 * **我重启了又 tm 重投了**」——它是这三条里唯一一条**框架动作**（掐流、清队列），
 * 也是唯一一条**在队列里也要能打断正在跑的活**的指令（见 `real-loop.ts` 的
 * `isStopCommand` 与 `handleStopCommand`）。
 */
const COMMANDS: readonly string[] = ['compact', 'stop'];

/**
 * "像一个指令词"的形状：字母开头，只含字母/数字/下划线/连字符。
 *
 * 为什么要这一条而不是"斜杠开头的都算"：`/home/user 这个路径`、`/tmp/a.txt` 这类
 * **以路径开头的正常消息**会被当成"不认识的指令"，然后回一句"没有这个指令 home/user"——
 * 那等于把她的日常输入吃掉。所以认不出来时也要先问一句"这长得像指令吗"。
 * 打错字的 `/compcat` 满足这个形状，仍会被当成"不认识的指令"报回去（这才是我们要的）。
 */
const COMMAND_SHAPE = /^[A-Za-z][A-Za-z0-9_-]*$/u;

/**
 * 解析一条输入。
 *
 * 返回 null = 这不是指令（照普通消息走）。
 */
export function parseSlashCommand(text: string): SlashCommand | null {
  const trimmed = text.trim();
  // 全角斜杠先归一：下面只认一种形状，省得每处判断都写两遍
  const normalized = trimmed.startsWith('／') ? `/${trimmed.slice(1)}` : trimmed;
  if (!normalized.startsWith('/')) return null;

  // 指令词 = 斜杠之后到第一个空白之前
  const body = normalized.slice(1);
  const match = /^(\S+)([\s\S]*)$/u.exec(body);
  if (match === null) return null; // 只有一个斜杠：不是指令
  const raw = match[1]!;
  const rest = match[2]!.trim();
  const word = raw.toLowerCase();

  if (COMMANDS.includes(word)) {
    return { kind: word as SlashCommandKind, name: word, argument: rest };
  }
  // 形状不像指令词（路径、网址……）：不是指令，照普通消息走
  if (!COMMAND_SHAPE.test(raw)) return null;
  // 像指令词但不在名单里：**明确**报回去，不当普通消息（见文件头）
  return { kind: 'unknown', name: raw, argument: rest };
}

/**
 * 三条指令各一句话（回话与文档共用一处文案：措辞只有一份，改的时候不会漏掉一处）。
 * 顺序与 {@link COMMANDS} 一致。
 */
const COMMAND_HELP: readonly string[] = [
  '/compact [交接内容] —— 主动交接：写下给下一个接手的自己的话（留空用框架默认交接笔记），并压缩截至此刻的上下文（原文仍在事件日志里）',
  '/stop —— 急停：掐断正在跑的那次模型输出、把待处理队列清掉（输入进死信，标注 stopped-by-owner）',
];

/**
 * 这条事件是不是"整条就是一条指令"的 `wake/manual`（给框架的，不是对她说的话）。
 *
 * **两个地方必须用同一个判据**（这就是它被导出的全部理由）：
 *   • `real-loop` 的 `eventFilter`：指令不进她的上下文。她该看见的是指令的**效果**
 *     （摘要 / 交接笔记），不是用户按的那个按钮。少了这一刀，打错的那个词
 *     （`/clear` 这种）会在**下一个 turn** 的历史里作为一条 user 消息出现在她眼前——
 *     她又得去猜"用户是不是想清空什么"，正是文件头写明不许发生的事；
 *   • `replay` 的归属过滤：重建必须与运行期看到的是同一份事件，
 *     否则"同一份日志重建同一份请求"这条承诺就断了。
 *
 * `via` 有值（框架替 `/dream` 拼的那条）**不算**指令：那条 note 是**对她说的话**
 * （"该做梦了……"），必须进她的上下文。
 *
 * 纯函数：同一条事件在任何时刻给出同一个结论（重建纪律）。解析口径本身只有一份
 * （{@link parseSlashCommand}），这里不重写一遍。
 */
export function isSlashCommandEvent(event: { type: string; data: unknown }): boolean {
  if (event.type !== 'wake/manual') return false;
  const data = (event.data ?? {}) as { note?: unknown; via?: unknown };
  if (data.via !== undefined) return false;
  return typeof data.note === 'string' && parseSlashCommand(data.note) !== null;
}

/**
 * **框架指令**进不进她的上下文：`isSlashCommandEvent` 之外，还认用户单聊里的 `/stop`。
 *
 * 为什么要多这一条（而 `isSlashCommandEvent` 本身不能改）：那个函数的判据是
 * 「整条就是一条指令的 `wake/manual`」——它被 `replay` 与 `agent-loop` 的 `eventFilter`
 * 共用，**改宽它就会改掉"旧日志重建出来的请求"**（同一份日志重建同一份请求，这条承诺不能断）。
 *
 * `/stop` 是唯一一条**会在通道里被用户打出来**的框架指令（`/compact` / `/handoff`
 * 刻意只认本机对话流，见 `real-loop.runSlashCommand` 的注释——让外部文字决定"她该忘掉什么"
 * 是把改她上下文的权力交给外人）。正常路径上它根本不会被落库（入口就拦下了，见
 * `real-loop.isStopCommand`），所以这一条是**防线第二道**：万一有一条 `/stop` 进了日志
 * （手工补写、旧版本回放、将来放宽了入口），它也不该以一条 user 消息的样子出现在她眼前——
 * 那只会让她去猜"用户是不是想让我停什么"，而那正是文件头写明不许发生的事。
 *
 * 代价（照实写）：这**确实**是对旧日志生效的一条行为变化——但影响面可以精确框住：
 * 只有"用户单聊里、正文恰好以 `/stop` 开头"的通道消息会从"进上下文"变成"不进"，
 * 而这类消息在此之前的代码里**从来没有人打过**（`/stop` 是这一版才有的指令）。
 *
 * 为什么"是不是用户"不在这里判：判据要联系人表 + 用户名字 + 已声明的用户 id（`runtime/trust.ts`
 * 那一套），而本函数是渲染/重建路径上的纯函数（不读配置）。入口那一处（`isStopCommand`）
 * 是**权限的判据点**——这里是"别让她看见按钮"的兜底，不是权限。
 */
export function isFrameworkCommandEvent(event: { type: string; data: unknown }): boolean {
  if (isSlashCommandEvent(event)) return true;
  if (event.type !== 'wake/channel') return false;
  const data = (event.data ?? {}) as { chatType?: unknown; text?: unknown };
  if (data.chatType !== 'c2c') return false;
  if (typeof data.text !== 'string') return false;
  return parseSlashCommand(data.text)?.kind === 'stop';
}

/**
 * 认不出来的斜杠词的回话。
 * 为什么必须**点名**那个词、并且**列出**可用的两个：打了 `/clear` 的人下一步要么改成正确的词，
 * 要么去提需求；只说"不认识的指令"他得自己猜有什么。（**不**把这条消息当成普通消息发给她——
 * 那会让她去猜"用户是不是在说别的"，见文件头。）
 */
export function unknownCommandReply(name: string): string {
  if (name.toLowerCase() === 'handoff') {
    return `'/handoff' 已并入 '/compact'：请用 /compact [交接内容]（留空 = 默认交接笔记）。可用：${COMMAND_HELP.join('；')}。`;
  }
  return `没有这个指令 ${name}。可用的有：${COMMAND_HELP.join('；')}。`;
}

// ──────────────────────────────── `/stop`（急停） ────────────────────────────────

/**
 * 这条唤醒是不是用户按下的 `/stop`（**跨通道**：GUI 的 `wake/manual` 与通道的 `wake/channel`）。
 *
 * 与另外两条指令的差别（每一处都是刻意的）：
 *   · 它**认通道**（用户可能在 QQ 单聊里按，也可能在 GUI 里按）——"停下来"这件事
 *     与他从哪个窗口说无关，而 `/compact` / `/handoff` 只认本机对话流（改她上下文的能力不外放）；
 *   · 它**不进队列**（入口就拦下，见 `real-loop.ts` 的 `isStopCommand`）：让它排进 pending
 *     等下一拍就晚了——用户要的是"现在就停"；
 *   · **权限不在这个函数里判**：这里只回答"这是不是一条 `/stop`"，
 *     "发的人是不是用户"由入口那一处判（判据要联系人表与用户名字，纯函数拿不到）。
 *
 * 全角斜杠（`／`）由 `parseSlashCommand` 归一，所以 `／stop` 也认。
 */
export function isStopCommandText(type: string, text: string | undefined): boolean {
  if (type !== 'wake/manual' && type !== 'wake/channel') return false;
  if (typeof text !== 'string' || text.trim() === '') return false;
  return parseSlashCommand(text)?.kind === 'stop';
}

/**
 * 急停的回执（**按真实结局分两种**，不许用一句话糊过去两种情形）。
 *
 * 措辞对着三件真事写：
 *   ① **已经停了什么**——正在跑的那次模型输出被掐断（已收到的部分照既有 `interrupted` 语义留档），
 *      队列里的输入进了死信并标了 `stopped-by-owner`；
 *   ② **它们没有消失**——死信可以在界面上重投（`requeue`）或丢弃（`discard`），原文都在日志里；
 *   ③ **不会再自动重投**——这正是用户今天最痛的那件事（「我重启了又 tm 重投了」）：
 *      停在死信里就是停在死信里，除非人点头。
 */
export const STOP_RECEIPT =
  '已经急停：正在跑的那次模型输出被掐断（已收到的部分照旧留在日志里），'
  + '待处理队列里的输入全部移进死信并标注 stopped-by-owner——它们不会自己重投。'
  + '要接着做：在界面的死信队列里挑一条重投（认领次数会归零），或者丢掉。';

/**
 * 没有在跑的活、队列也空时的回执（幂等的落点）。
 *
 * 为什么这也必须回一句：用户按了按钮却什么都不显示，他分不清"停了"和"按了没反应"
 * （`/dream` 那次"按了没反应"的教训写在 `runSlashCommand` 里）。这一句同时是**事实**：
 * 确实没有在跑的活、队列也确实空。
 */
export const STOP_IDLE_RECEIPT = '没有在跑的活：此刻没有正在进行的模型输出，待处理队列也是空的。';

/**
 * 压缩的收据（接线时随动作一起回给用户）。
 *
 * 说的是四件事实：**已经压了**、**哪一段不再逐字进上下文**、**没处理完的输入没被动**、
 * **原文仍在日志里**（可查可回放）。最后一句不是安慰话：事件日志是唯一真相源，压缩只是
 * 渲染层的遮蔽——不说清楚，人会以为"原文被删了"而不敢用这个指令。
 *
 * 2026-10-04 逐字核对过一遍（B1 第二步）：遮蔽点不是"此刻"这个模糊界限，而是
 * `max(已有摘要, 上一个已结束 turn 的 turn/end, 队列里最早那条待处理输入 − 1)` 取大
 * （见 `agent-loop.ts` 的 `compactionCoveredUpToSeq`）。所以文案说的是"**截至此刻的往来**
 * （队列里还没轮到处理的输入除外）"——两个边界都点到了，没有一个字是替实现圆场的。
 */
export const COMPACT_RECEIPT =
  '已经强制压缩：截至此刻的往来（队列里还没轮到处理的输入除外）换成摘要进上下文，'
  + '那一段不再逐字进。'
  + '原文仍然逐条留在事件日志里（可查、可回放），但**这一步不可逆**——遮蔽已经生效，摘要已经代替了它。';

/**
 * 没有可写内容时的收据（`outcome: 'empty'`）。
 *
 * 为什么宁可什么都不做：写一份只有标题的空摘要，会把它覆盖的那段历史遮掉却不留下替代品
 * ——那是净损失。没有内容就如实说没有。
 */
export const COMPACT_EMPTY_RECEIPT =
  '这一次什么都没压：日志里没有能写进交接笔记的内容，不写空摘要（那会把历史遮掉却不留替代品）。';

export const COMPACT_HANDOFF_RECEIPT =
  '已按你的交接内容写入摘要并压缩：截至此刻的往来（队列里还没轮到处理的输入除外）不再逐字进上下文；'
  + '下一个 turn 会带着你写的交接内容开始。原文仍逐条留在事件日志里，但**这一步不可逆**——遮蔽已经生效。';
