import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { DepsManager, DepReportEntry } from '../deps/manager.ts';
import {
  extractTodoItems, planTodoWrite, type TodoItem,
} from '../persona/todo-state.ts';
import { validateRelationshipBookText } from '../persona/relationship-book.ts';

/**
 * 首次安装后的自检单。
 *
 * 这不是第二套安装状态：素材来自安装器写的 `install-profile.json`、`applyInstallProfile`
 * 写回的 bootstrap 结果，以及 `DepsManager.report()` 的实时探测。产物：
 *   · `workspace/CHECK.md` —— agent 读的检查单；
 *   · `persona/STATE.md` 里一条幂等 Todo —— 提醒它去读，并按约定询问用户；
 *   · 有待迁移的旧关系本时：`workspace/RELATIONSHIP-MIGRATION.json` —— 旧 md 全文 + 旧事件本
 *     内容 + 已有新卡摘要，交给 agent 按新格式自己迁（2026-12-16 摘除旧关系本路径后）。
 */

export const INSTALL_CHECK_FILE = 'CHECK.md';
export const RELATIONSHIP_MIGRATION_FILE = 'RELATIONSHIP-MIGRATION.json';
export const INSTALL_CHECK_TASK_PREFIX = '安装自检：';
const INSTALL_CHECK_TASK =
  '安装自检：读取 workspace/CHECK.md 逐项核对（含关系本迁移）；失败先说明影响并征得用户同意，修复后复验，再销项';

export interface RelationshipMigrationStatus {
  pending: boolean;
  jsonPath: string | null;
  legacyMd: number;
  legacyEventBooks: number;
  uncoveredEventBooks: number;
}

interface LegacyMdEntry { file: string; text: string }
interface LegacyEventBook {
  key: string; sid: string | null; seq: number; ts: string;
  agreements: string; observations: string;
}
interface ExistingBookSummary {
  file: string; kind: string; target: string; sessions: string[]; identities: string[];
}

/**
 * 旧事件关系本的会话 key 是 JSON 数组 `["qq-official","c2c","…"]`；
 * 迁移包里给 agent 一个规范 sid（与 `sidOf` 同口径：QQ 官方前缀 `qq`）。
 */
function sidFromLegacyKey(key: string): string | null {
  try {
    const parsed = JSON.parse(key) as unknown;
    if (!Array.isArray(parsed) || parsed.length !== 3
      || !parsed.every((part) => typeof part === 'string' && part !== '')) return null;
    const [channel, chatType, chatId] = parsed as [string, string, string];
    return `${channel === 'qq-official' ? 'qq' : channel}:${chatType}:${chatId}`;
  } catch {
    return null;
  }
}

function legacyEventBooksIn(dataDir: string): LegacyEventBook[] {
  const eventsDir = join(dataDir, 'events');
  let files: string[] = [];
  try { files = readdirSync(eventsDir).filter((file) => file.endsWith('.jsonl')).sort(); } catch { return []; }
  const latest = new Map<string, LegacyEventBook>();
  for (const file of files) {
    let text: string;
    try { text = readFileSync(join(eventsDir, file), 'utf8'); } catch { continue; }
    if (!text.includes('external/updated')) continue;
    for (const line of text.split(/\r?\n/)) {
      if (!line.includes('external/updated') || !line.includes('relationship')) continue;
      try {
        const event = JSON.parse(line) as {
          seq?: unknown; ts?: unknown; type?: unknown;
          data?: { kind?: unknown; key?: unknown; agreements?: unknown; observations?: unknown } | null;
        };
        if (event.type !== 'external/updated' || event.data?.kind !== 'relationship'
          || typeof event.data.key !== 'string' || typeof event.seq !== 'number') continue;
        const key = event.data.key;
        latest.set(key, {
          key, sid: sidFromLegacyKey(key), seq: event.seq,
          ts: typeof event.ts === 'string' ? event.ts : '',
          agreements: typeof event.data.agreements === 'string' ? event.data.agreements : '',
          observations: typeof event.data.observations === 'string' ? event.data.observations : '',
        });
      } catch { /* 坏行跳过；迁移包不因一行日志失败 */ }
    }
  }
  return [...latest.values()].sort((a, b) => a.seq - b.seq);
}

function readCachedMigrationBooks(path: string): LegacyEventBook[] | null {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { legacyEventBooks?: unknown };
    if (!Array.isArray(parsed.legacyEventBooks)) return null;
    return parsed.legacyEventBooks.filter((row): row is LegacyEventBook =>
      typeof row === 'object' && row !== null
      && typeof (row as LegacyEventBook).key === 'string'
      && typeof (row as LegacyEventBook).seq === 'number');
  } catch {
    return null;
  }
}

/**
 * 旧事件关系本 / 旧 md 关系本 → agent 自迁移包（2026-12-16）。
 *
 * 旧注入 fallback 与旧写入口已摘除，新关系本只看 `persona/RELATIONSHIPS/*.md`。
 * 重装/升级后的一次性自检里，如果还发现读不成新格式的 md，或旧事件本覆盖的会话还没有
 * 新文件卡，就把旧内容导出到 workspace/RELATIONSHIP-MIGRATION.json，交给 agent 自己整理
 * 成新卡；框架不替 agent 猜内容、不自动覆盖已有新卡。
 */
function scanRelationshipMigration(dataDir: string, now: Date): RelationshipMigrationStatus {
  const relDir = join(dataDir, 'persona', 'RELATIONSHIPS');
  let files: string[] = [];
  try { files = readdirSync(relDir).filter((file) => file.endsWith('.md')).sort(); } catch { /* 目录还没有也行 */ }
  const existingBooks: ExistingBookSummary[] = [];
  const legacyMd: LegacyMdEntry[] = [];
  for (const file of files) {
    let text: string;
    try { text = readFileSync(join(relDir, file), 'utf8'); } catch { continue; }
    const check = validateRelationshipBookText(text, file);
    if (check.ok && check.book !== null) {
      existingBooks.push({
        file, kind: check.book.meta.kind, target: check.book.meta.target,
        sessions: [...check.book.meta.sessions], identities: [...check.book.meta.identities],
      });
    } else {
      legacyMd.push({ file, text });
    }
  }

  const jsonPath = join(dataDir, 'workspace', RELATIONSHIP_MIGRATION_FILE);
  let legacyEventBooks: LegacyEventBook[] = [];
  const needEventScan = legacyMd.length > 0 || existingBooks.length === 0;
  if (needEventScan) {
    const cached = existsSync(jsonPath) ? readCachedMigrationBooks(jsonPath) : null;
    legacyEventBooks = cached ?? legacyEventBooksIn(dataDir);
  }
  const covered = new Set(existingBooks.flatMap((book) => book.sessions));
  const uncovered = legacyEventBooks.filter((book) => book.sid === null || !covered.has(book.sid));
  const pending = legacyMd.length > 0 || uncovered.length > 0;
  if (pending) {
    atomicWrite(jsonPath, JSON.stringify({
      version: 1,
      generatedAt: now.toISOString(),
      note: '旧关系本的迁移资料：legacyMd 全文 + 旧事件本 agreements/observations；已有新卡见 existingBooks。请 agent 按 SELF_BRIEF §7 的新格式迁移，不要机械照搬旧长文。',
      existingBooks,
      legacyMd,
      legacyEventBooks,
    }, null, 2) + '\n');
  }
  return { pending, jsonPath: pending ? jsonPath : null, legacyMd: legacyMd.length,
    legacyEventBooks: legacyEventBooks.length, uncoveredEventBooks: uncovered.length };
}

export interface EnsureInstallCheckOptions {
  dataDir: string;
  configPath: string;
  deps: Pick<DepsManager, 'report'>;
  now: () => Date;
  write?: (line: string) => void;
}

export interface EnsureInstallCheckResult {
  found: boolean;
  checkPath: string | null;
  needsAttention: boolean;
  todoAdded: boolean;
  errors: string[];
  relationshipMigration?: RelationshipMigrationStatus;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    : [];
}

function atomicWrite(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(temp, text, 'utf8');
  renameSync(temp, path);
}

const DEP_IMPACT: Record<string, string> = {
  pwsh: 'pwsh 工具会回退到 Windows PowerShell 5.1；部分命令与编码行为不同',
  rg: 'rg_search 不会注册，按内容搜索不可用',
  es: 'es_search / find 不会注册，按文件名搜索不可用',
  python: 'python 工具、office 与 codegraph 相关能力受影响',
};

function depLine(entry: DepReportEntry): string {
  const state = entry.ok ? 'ready' : entry.status;
  const impact = (process.platform === 'linux' ? entry.impact : undefined) ?? DEP_IMPACT[entry.name];
  const detail = entry.ok
    ? [entry.version, entry.path, entry.pipVersion === null ? '' : `pip ${entry.pipVersion}`]
      .filter((part) => part !== '').join('；')
    : [entry.reason, `影响：${impact ?? '相关能力不可用'}`]
      .filter((part) => part !== '').join('；');
  return `- ${entry.label}（${entry.name}）：${state}${detail === '' ? '' : `；${detail}`}`;
}

function componentState(selected: boolean, value: unknown): string {
  if (!selected) return '未勾选';
  if (value === 'ready') return 'ready';
  if (value === 'failed') return 'failed';
  if (value === 'skipped') return 'skipped';
  return 'pending';
}

function appendMissingSections(stateText: string, missing: readonly string[]): string {
  const eol = stateText.includes('\r\n') ? '\r\n' : '\n';
  let out = stateText;
  if (!out.endsWith(eol)) out += eol;
  for (const section of missing) out += `${eol}## ${section}${eol}`;
  return out;
}

function ensureTodo(dataDir: string): boolean {
  const statePath = join(dataDir, 'persona', 'STATE.md');
  let stateText = existsSync(statePath)
    ? readFileSync(statePath, 'utf8')
    : '# 当前状态\n\n## 当前任务\n\n## 接着干\n';
  const first = extractTodoItems(stateText);
  if (first.items.some((item) => item.content.startsWith(INSTALL_CHECK_TASK_PREFIX))) return false;
  if (first.missingSections.length > 0) stateText = appendMissingSections(stateText, first.missingSections);

  const parsed = extractTodoItems(stateText);
  const item: TodoItem = { content: INSTALL_CHECK_TASK, status: 'pending' };
  const planned = planTodoWrite(stateText, [...parsed.items, item]);
  if (!planned.ok) throw new Error(planned.message);
  if (!planned.changed) return false;
  atomicWrite(statePath, planned.text);
  return true;
}

/** 生成检查单并确保 Todo 只出现一次；没有安装 profile（开发/测试）时不做任何事。 */
export async function ensureInstallCheck(options: EnsureInstallCheckOptions): Promise<EnsureInstallCheckResult> {
  const profilePath = join(dirname(options.configPath), 'install-profile.json');
  if (!existsSync(profilePath)) {
    return { found: false, checkPath: null, needsAttention: false, todoAdded: false, errors: [] };
  }
  let profile: Record<string, unknown>;
  try {
    profile = record(JSON.parse(readFileSync(profilePath, 'utf8')));
  } catch (error) {
    return {
      found: true, checkPath: null, needsAttention: true, todoAdded: false,
      errors: [`install-profile.json 解析失败：${error instanceof Error ? error.message : String(error)}`],
    };
  }

  const report = await options.deps.report(options.now);
  const components = strings(profile['components']);
  const office = record(profile['office']);
  const bootstrap = record(profile['bootstrap']);
  const officeSelected = components.includes('office');
  const deskhandSelected = components.includes('deskhand');
  const officeState = componentState(officeSelected, bootstrap['office']);
  const deskhandState = componentState(deskhandSelected, bootstrap['deskhand']);
  const componentFailures = [officeState, deskhandState].filter((state) => state === 'failed').length;
  let relationshipMigration: RelationshipMigrationStatus;
  try {
    relationshipMigration = scanRelationshipMigration(options.dataDir, options.now());
  } catch (error) {
    relationshipMigration = { pending: false, jsonPath: null, legacyMd: 0, legacyEventBooks: 0, uncoveredEventBooks: 0 };
    options.write?.(`[安装自检] 关系本迁移扫描失败：${error instanceof Error ? error.message : String(error)}`);
  }
  const needsAttention = report.needsAttention || componentFailures > 0
    || officeState === 'pending' || deskhandState === 'pending' || relationshipMigration.pending;
  const migrationLines = [
    '## 关系本迁移（本次更新）',
    relationshipMigration.pending
      ? `- 状态：**有待迁移**（读不成新格式的旧 md ${relationshipMigration.legacyMd} 个；未覆盖的旧事件本 ${relationshipMigration.uncoveredEventBooks} 条）。`
      : '- 状态：**无需迁移**（没有旧格式 md；旧事件本要么没有，要么已被新文件卡覆盖）。',
    '- 旧事件关系本的注入 fallback 和旧事件本写入口已摘除；现在只认 `persona/RELATIONSHIPS/*.md` 新文件卡，旧数据只保留在日志/归档与迁移包里。',
    ...(relationshipMigration.pending
      ? [
        `- 迁移资料：\`workspace/${RELATIONSHIP_MIGRATION_FILE}\`（旧 md 全文、旧事件本 agreements/observations、已存在的新卡摘要）。`,
        '- **请 agent 自己迁**：读迁移资料和 `SELF_BRIEF` §7，按新格式用 `write_persona` 建/补 `persona/RELATIONSHIPS/*.md`（单人 ≤300 字、群 ≤500 字；front matter 固定 kind/target/identities/sessions/updated/sources）。',
        '- 保留已有新卡的内容；同一 sid/identity 不能同时写进两本；不确定归属、或旧内容互相冲突时先问主人再写。旧 md 全文已在迁移包里，写前无需另删旧数据。',
        '- 迁移后逐条核对 `session.show` / 管理页能按 sid 命中新卡；确认全部覆盖才销项。',
      ]
      : ['- 无需操作；如果发现历史会话没有新文件卡，再按 `SELF_BRIEF` §7 补建。']),
    '',
  ];

  const lines = [
    '# 安装自检',
    '<!-- install-check: receipt-v1 -->',
    '',
    `生成时间：${options.now().toISOString()}`,
    `总体：${needsAttention ? '需要处理' : '全部可用'}`,
    '',
    '## 依赖',
    ...report.entries.map(depLine),
    '',
    '## 组件',
    `- office：${officeState}${officeSelected ? '；影响 Word / Excel / PPT / PDF 能力' : ''}`,
    `- 计算机操作依赖：${deskhandState}${deskhandSelected ? '；影响计算机操作官方拓展' : ''}`,
    '',
    ...migrationLines,
    '## Agent 处理约定',
    '1. 先按本文件逐项确认；不要把“安装器跑完”当成“能力可用”。',
    '2. 失败项要告诉用户：缺什么、影响什么、建议怎么修；先问是否允许执行修复。',
    '3. 没得到同意时不要安装、不要改 MCP 配置；记录“已告知，待用户决定”。',
    '4. 得到同意后再按现有依赖安装/配置路径处理，修复后重新检查；确认成功才销项。',
    '',
    `检查单路径：${join(options.dataDir, 'workspace', INSTALL_CHECK_FILE)}`,
    '',
  ];
  const checkPath = join(options.dataDir, 'workspace', INSTALL_CHECK_FILE);
  // 待办是可销项的工作，不是持久去重标记。安装器会重写 profile，故按数据目录记账。
  // 老版本先写检查单再加待办，已有生成单视为已提醒。不要碰用户保留或改过的任务。
  const receipt = join(options.dataDir, 'install-check-reminded.json');
  const previous = existsSync(checkPath) ? readFileSync(checkPath, 'utf8') : '';
  const legacy = previous.startsWith('# 安装自检') && previous.includes('检查单路径：')
    && !previous.includes('<!-- install-check: receipt-v1 -->');
  const reminded = existsSync(receipt);
  const errors: string[] = [];
  let todoAdded = false;
  const fresh = !reminded && !legacy;
  // 生成时间指最近一次报告内容变更，普通重启不再触碰工作区文件。
  const text = lines.join('\n');
  const unchanged = previous.replace(/^生成时间：.*$/mu, '') === text.replace(/^生成时间：.*$/mu, '');
  if (!unchanged) atomicWrite(checkPath, text);
  try {
    if (fresh) todoAdded = ensureTodo(options.dataDir);
    if (!reminded) {
      atomicWrite(receipt, JSON.stringify({
        recordedAt: options.now().toISOString(),
        source: legacy ? 'legacy-check' : todoAdded ? 'created' : 'existing-todo',
      }) + '\n');
    }
    options.write?.(`[安装自检] persona/STATE.md → 首步[当前状态]：${todoAdded ? '首次加入自检待办' : '已提醒，不再补写'}`);
  } catch (error) {
    errors.push(`记录自检提醒失败：${error instanceof Error ? error.message : String(error)}`);
  }
  for (const line of errors) options.write?.(`[安装自检] ${line}`);
  options.write?.(`[安装自检] ${unchanged ? '沿用' : '已生成'} ${checkPath}；${needsAttention ? '有待处理项' : '全部可用'}`);
  return { found: true, checkPath, needsAttention, todoAdded, errors, relationshipMigration };
}
