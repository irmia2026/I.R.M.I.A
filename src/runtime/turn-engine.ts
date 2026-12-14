/**
 * Irmia Agent — 可插拔 Turn 执行引擎抽象（`TurnEngine`）
 *
 * 两种引擎实现：
 * - `NativeTurnEngine`：L.i.N.R.E 原装循环（直接委托 `runTurn`），保持 100% 既有语义；
 * - `AgyTurnEngine`：将整轮 Turn 交给 Python AGY 引擎插件管理的常驻 `agy` 双向流，
 *   同时完整守住 L.i.N.R.E 的核心不变量：
 *     1. 事件日志是唯一真相源：`turn/start`、`input/claimed`、`step/start`、`tool/call`、
 *        `tool/result`、`message/assistant`、`budget/consumed`、`step/end`、`turn/end`
 *        全部按原装形状落库并折进投影，Flutter GUI 与事件重放原生兼容；
 *     2. 宿主工具回流：Turn 期间将 `AgyHostMcpBridge` 绑定到当前轮次的 `executeToolCalls`
 *        （含 `authzGate` / `planGate` / `hooks` / 两阶段落库 / OneBot 发言绑定）；
 *     3. 会话增量与缓存复用：首次会话注入完整人格与宿主工具契约，续聊轮只喂增量此刻层
 *        （时间 / 心绪与插件行 / 记忆索引 / 本轮唤醒），最大化吃满 AGY KV Cache；
 *     4. 中断与失败处置：响应 `/stop`（作废认领输入）与异常退回队列（`input/requeued`）。
 *
 * 零外部运行时依赖：只使用 node: 标准库。
 */

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

import type {
  AppEvent,
  AppEventType,
  IdleReason,
  ImageAttached,
  SideEffect,
  TurnEndReason,
  Visibility,
  WakeSource,
} from '../log/types.js';
import { buildContextImage, defaultVisibility } from '../log/types.ts';
import { idleReasonFromText } from '../log/idle-reason.ts';
import { RENDER_VERSION, renderWake } from '../model/render.ts';
import { allEventsOf } from '../state/event-snapshot.ts';
import { applyOne, wakeSourceOf } from '../state/fold.ts';
import { offloadIfLarge } from '../state/blob-store.ts';
import {
  executeToolCalls,
  type ExecutionContext,
  type ToolCallRequest,
  type ToolExecutionResult,
} from '../tools/executor.ts';
import { estimateTokens } from '../tools/registry.ts';
import {
  RECENT_TAIL_TOKENS,
  compactionCoveredUpToSeq,
  compactionDecision,
  handoffOptionsOf,
  runTurn,
  type AgentLoopDeps,
  type CompactionDecisionView,
} from './agent-loop.ts';
import {
  estimateMaskedTokens,
  mechanicalSummaryText,
  renderHandoffNote,
} from '../persona/handoff-note.ts';
import type { AgyEngineClient, AgyStreamEvent, AgyToolEvent } from './agy-engine-client.js';
import type {
  AgyHostMcpBridge,
  HostBridgeImageContent,
  HostBridgeToolResult,
} from './agy-host-mcp.js';
import {
  materializeTurnImages,
  parseDataUrlImage,
  type AgyImageAttachment,
} from './agy-multimodal.ts';
import type { LiveStreamHub, LiveStreamTarget } from './live-stream.ts';
import {
  appendPresenceInlineNotice,
  isExternalDeliveryAllFailed,
  isOneBotBusinessFailed,
  normalizeValidSid,
  type PresenceStateMachine,
} from './presence-state.ts';
import { formatPresenceNowLayerLine } from './presence-hook.ts';
import type { PresenceHook } from './presence-hook.js';
import { sidOf } from '../channel/sessions.ts';
import { channelOfServer, extractOneBotActionTarget } from '../channel/self-action.ts';

function maxCompactionCoverage(events: readonly AppEvent[]): number {
  let max = 0;
  for (const ev of events) {
    if (ev.type === 'compaction/summary' && ev.data.coveredUpToSeq > max) {
      max = ev.data.coveredUpToSeq;
    }
  }
  return max;
}

function latestCompactionSummaryText(events: readonly AppEvent[]): string | null {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (ev?.type === 'compaction/summary' && isNonEmpty(ev.data.summary)) {
      return ev.data.summary.trim();
    }
  }
  return null;
}

function countMaskedBetween(events: readonly AppEvent[], priorCovered: number, covered: number): number {
  let count = 0;
  for (const ev of events) {
    if (ev.seq <= priorCovered || ev.seq > covered) continue;
    if (ev.visibility !== 'model' || ev.type === 'compaction/summary') continue;
    count += 1;
  }
  return count;
}

function countCompletedTurnsAfter(events: readonly AppEvent[], afterSeq: number): number {
  let count = 0;
  for (const ev of events) {
    if (ev.seq <= afterSeq) continue;
    if (ev.type === 'turn/end' && ev.data.reason.kind === 'completed') count += 1;
  }
  return count;
}

const ORIGIN = 'runtime/turn-engine';
const MAX_TURN_ERROR_REQUEUE = 3;
const PROGRESS_EMIT_INTERVAL_MS = 1_500;
const TOOL_OUTPUT_LOG_LIMIT = 4_000;
const MAX_BRIDGE_TOOL_IMAGES = 8;
const MAX_BRIDGE_TOOL_IMAGE_BYTES = 6 * 1024 * 1024;
const MAX_DELIVERED_ATTACHED_SEQ_CACHE = 512;

function isPathInsideAllowedRoot(candidate: string, rootDir: string): boolean {
  try {
    const realRoot = realpathSync(resolve(rootDir));
    const realCand = realpathSync(resolve(candidate));
    const rel = relative(realRoot, realCand);
    return rel !== '' && !rel.startsWith('..') && !rel.includes(`..${sep}`) && !isAbsolute(rel);
  } catch {
    return false;
  }
}

function validateToolResultImage(raw: { data: string; mimeType: string }): HostBridgeImageContent | null {
  const b64 = raw.data.replace(/\s+/gu, '');
  if (b64.length === 0 || b64.length > Math.ceil(MAX_BRIDGE_TOOL_IMAGE_BYTES * 4 / 3) + 16) return null;
  let bytes: Buffer;
  try {
    bytes = Buffer.from(b64, 'base64');
  } catch {
    return null;
  }
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_BRIDGE_TOOL_IMAGE_BYTES) return null;
  // 严格只信真实字节头魔数，绝不回退信任声明的 mimeType（防 SVG/HTML 伪装成 image/png）
  const chosen = buildContextImage(bytes, null);
  if (chosen === null) return null;
  return { data: bytes.toString('base64'), mimeType: chosen.mediaType };
}

function resolveAttachedEventImage(
  ev: ImageAttached,
  deps: AgentLoopDeps,
  engineDataDir: string | null,
): HostBridgeImageContent | null {
  if (deps.loadImage !== undefined && deps.loadImage !== null) {
    const chosen = deps.loadImage({
      source: 'file',
      key: ev.data.key,
      mime: ev.data.mime,
      ...(ev.data.name === undefined ? {} : { name: ev.data.name }),
    });
    if (chosen !== null) {
      const parsed = parseDataUrlImage(chosen.dataUrl);
      if (parsed !== null && parsed.bytes.byteLength > 0 && parsed.bytes.byteLength <= MAX_BRIDGE_TOOL_IMAGE_BYTES) {
        const verified = buildContextImage(parsed.bytes, null);
        if (verified !== null) {
          return {
            data: Buffer.from(parsed.bytes).toString('base64'),
            mimeType: verified.mediaType,
          };
        }
      }
    }
  }

  const key = ev.data.key.trim();
  if (key === '') return null;
  const workspaceRoot = deps.workspaceRoot ?? process.cwd();
  const absPath = isAbsolute(key) ? resolve(key) : resolve(workspaceRoot, key);
  const allowed = isPathInsideAllowedRoot(absPath, workspaceRoot)
    || (engineDataDir !== null && isPathInsideAllowedRoot(absPath, engineDataDir));
  if (!allowed || !existsSync(absPath)) return null;
  try {
    const bytes = readFileSync(absPath);
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_BRIDGE_TOOL_IMAGE_BYTES) return null;
    const chosen = buildContextImage(bytes, null);
    if (chosen === null) return null;
    return { data: bytes.toString('base64'), mimeType: chosen.mediaType };
  } catch {
    return null;
  }
}

export interface TurnEngine {
  readonly id: string;
  runTurn(deps: AgentLoopDeps, wakeEvents: readonly AppEvent[]): Promise<TurnEndReason>;
  onCompactionReset?(reason: string, handoffText?: string): Promise<void>;
}

/** 原装 DeepSeek / HTTP 模型主循环引擎（零额外开销） */
export class NativeTurnEngine implements TurnEngine {
  readonly id = 'native';

  async runTurn(deps: AgentLoopDeps, wakeEvents: readonly AppEvent[]): Promise<TurnEndReason> {
    return await runTurn(deps, wakeEvents);
  }
}

export type AgyChannelTextFallback = 'drop-to-reasoning' | 'auto-speak';

export interface AgyTurnEngineOptions {
  readonly engine: AgyEngineClient;
  readonly bridge: AgyHostMcpBridge;
  readonly liveStream?: LiveStreamHub;
  /** 可选宿主级 Presence 状态机（未传时回落至 `deps.presence`） */
  readonly presence?: PresenceStateMachine;
  /** 可选进程内声明式 Presence Hook（未传时回落至 `deps.presenceHook`） */
  readonly presenceHook?: PresenceHook;
  /** 纯通道轮未调通道工具却输出纯文本时的兜底策略（默认 `'drop-to-reasoning'`，绝不盲发 QQ） */
  readonly channelTextFallback?: AgyChannelTextFallback;
  readonly onLog?: (line: string) => void;
}

function dedupeBySeq(events: readonly AppEvent[]): AppEvent[] {
  const seen = new Set<number>();
  const out: AppEvent[] = [];
  for (const ev of events) {
    if (seen.has(ev.seq)) continue;
    seen.add(ev.seq);
    out.push(ev);
  }
  return out;
}

function clipText(text: string, maxChars: number): string {
  const chars = [...text];
  if (chars.length <= maxChars) return text;
  return `${chars.slice(0, maxChars).join('')}…（已截断，共 ${chars.length} 字）`;
}

function parseToolParamsRecord(params: unknown): Record<string, unknown> | null {
  if (params !== null && typeof params === 'object' && !Array.isArray(params)) {
    return params as Record<string, unknown>;
  }
  if (typeof params === 'string') {
    const trimmed = params.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

function firstStringField(rec: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim() !== '') {
      return val.trim();
    }
  }
  const lowerTargets = new Set(keys.map((k) => k.toLowerCase()));
  for (const [k, val] of Object.entries(rec)) {
    if (lowerTargets.has(k.toLowerCase()) && typeof val === 'string' && val.trim() !== '') {
      return val.trim();
    }
  }
  return null;
}

/** 外发消息/互动类 OneBot/通道 MCP 动作白名单（用户补充：发消息大部分用 speak/report，偶尔用 MCP） */
const OUTBOUND_CHANNEL_MCP_ACTIONS = new Set([
  'send_group_msg',
  'send_private_msg',
  'send_msg',
  'send_group_forward_msg',
  'send_private_forward_msg',
  'send_forward_msg',
  'send_poke',
  'group_poke',
  'friend_poke',
]);

/**
 * 识别通过 MCP（`mcp` 入口或 `plugin__linre-onebot__*` 直调）执行的外发通道消息/互动动作，
 * 避免纯通道轮经 MCP 外发成功后仍被误判为未发言（`spoke=false`）。
 */
export function isOutboundChannelMcpCall(toolName: string, rawArgs: unknown): boolean {
  const args = parseToolParamsRecord(rawArgs) ?? {};
  if (toolName === 'mcp') {
    const server = firstStringField(args, ['server', 'server_name', 'serverName']) ?? '';
    const tool = firstStringField(args, ['tool', 'tool_name', 'toolName']) ?? '';
    if (server === '' || tool === '' || channelOfServer(server) === null) return false;
    const innerArgs = parseToolParamsRecord(args['args']) ?? {};
    const unpacked = extractOneBotActionTarget(tool, innerArgs);
    const action = (unpacked?.action ?? tool).toLowerCase();
    return OUTBOUND_CHANNEL_MCP_ACTIONS.has(action);
  }
  const onebotPrefix = 'plugin__linre-onebot__';
  if (toolName.startsWith(onebotPrefix)) {
    const subTool = toolName.slice(onebotPrefix.length).trim();
    if (subTool === '') return false;
    const unpacked = extractOneBotActionTarget(subTool, args);
    const action = (unpacked?.action ?? subTool).toLowerCase();
    return OUTBOUND_CHANNEL_MCP_ACTIONS.has(action);
  }
  return false;
}

/** 判断一条 AGY 工具事件是否带错误或以非 DONE 终态结束（此类失败绝不能被去重静默吞掉） */
export function isAgyToolEventFailed(
  tool: Pick<AgyToolEvent, 'error' | 'state'>,
): boolean {
  if (tool.error !== undefined && tool.error !== null) {
    if (typeof tool.error === 'string') {
      if (tool.error.trim() !== '') return true;
    } else {
      return true;
    }
  }
  if (typeof tool.state === 'string') {
    const norm = tool.state.trim().toUpperCase();
    if (norm !== '' && norm !== 'DONE') return true;
  }
  return false;
}

function inspectHostBridgeToolEvent(
  tool: Pick<AgyToolEvent, 'toolName' | 'parameters'>,
): { readonly isHostBridge: boolean; readonly isGenericMcpCall: boolean; readonly targetTool: string | null } {
  const name = tool.toolName.trim();
  const lower = name.toLowerCase();
  if (lower.includes('linre-host') || lower.includes('linre_host')) {
    const slashIdx = name.lastIndexOf('/');
    const dunderIdx = name.lastIndexOf('__');
    let targetTool: string | null = null;
    if (slashIdx >= 0 && slashIdx + 1 < name.length) {
      targetTool = name.slice(slashIdx + 1).trim() || null;
    } else if (dunderIdx >= 0 && dunderIdx + 2 < name.length) {
      targetTool = name.slice(dunderIdx + 2).trim() || null;
    }
    return { isHostBridge: true, isGenericMcpCall: false, targetTool };
  }
  if (lower === 'call_mcp_tool' || lower.endsWith(':call_mcp_tool') || lower.endsWith('/call_mcp_tool')) {
    const rec = parseToolParamsRecord(tool.parameters);
    if (rec === null) return { isHostBridge: false, isGenericMcpCall: true, targetTool: null };
    const server = firstStringField(rec, [
      'server_name', 'serverName', 'ServerName', 'server', 'Server', 'mcp_server', 'mcpServer', 'McpServer',
    ]);
    const targetTool = firstStringField(rec, ['tool_name', 'toolName', 'ToolName', 'tool', 'Tool', 'name', 'Name']);
    if (server !== null) {
      const serverLower = server.toLowerCase();
      return {
        isHostBridge: serverLower === 'linre-host' || serverLower === 'linre_host',
        isGenericMcpCall: true,
        targetTool,
      };
    }
    return { isHostBridge: false, isGenericMcpCall: true, targetTool };
  }
  return { isHostBridge: false, isGenericMcpCall: false, targetTool: name || null };
}

/**
 * 精准判断 AGY 回报的内部工具事件是否对应已经通过宿主回流桥（`linre-host`）执行并落库的宿主工具。
 * 兼容 agy.exe 上报的 PascalCase（`ServerName`/`ToolName`/`Arguments`）与小驼峰/蛇形键名，
 * 绝不把第三方 MCP server 的 `call_mcp_tool` 或带错误/非 DONE 的失败调用静默跳过。
 */
export function isHostBridgeToolEvent(
  tool: Pick<AgyToolEvent, 'toolName' | 'parameters' | 'error' | 'state'>,
  bridgeCalledNames: ReadonlySet<string>,
): boolean {
  if (isAgyToolEventFailed(tool)) return false;
  const info = inspectHostBridgeToolEvent(tool);
  if (info.isHostBridge) return true;
  if (info.isGenericMcpCall) {
    const rec = parseToolParamsRecord(tool.parameters);
    if (rec === null) return false;
    const server = firstStringField(rec, [
      'server_name', 'serverName', 'ServerName', 'server', 'Server', 'mcp_server', 'mcpServer', 'McpServer',
    ]);
    if (server !== null) return false;
    return info.targetTool !== null && bridgeCalledNames.has(info.targetTool);
  }
  return info.targetTool !== null && bridgeCalledNames.has(info.targetTool);
}

/**
 * 按次核销已到达宿主回流桥的工具事件（供 `AgyTurnEngine.runTurn` 使用）：
 * - 任何带 `error` 或非 `DONE` 终态的失败调用永不吞掉；
 * - 即使目标为 `linre-host`，也仅在 `bridgeCalledCounts` 中存在尚未核销的真实桥调用次数时才跳过，
 *   防止“根本没到达宿主桥的失败/断连调用”被静默抹除（返回 `unreachedHostBridge: true` 显式落错）。
 */
export function consumeHostBridgeToolEvent(
  tool: Pick<AgyToolEvent, 'toolName' | 'parameters' | 'error' | 'state'>,
  bridgeCalledCounts: Map<string, number>,
): { readonly consumed: boolean; readonly unreachedHostBridge: boolean } {
  if (isAgyToolEventFailed(tool)) {
    return { consumed: false, unreachedHostBridge: false };
  }
  const consumeOne = (key: string): boolean => {
    const cur = bridgeCalledCounts.get(key) ?? 0;
    if (cur <= 0) return false;
    if (cur === 1) bridgeCalledCounts.delete(key);
    else bridgeCalledCounts.set(key, cur - 1);
    return true;
  };
  const info = inspectHostBridgeToolEvent(tool);
  if (info.isHostBridge) {
    if (info.targetTool !== null) {
      if (consumeOne(info.targetTool)) {
        return { consumed: true, unreachedHostBridge: false };
      }
      return { consumed: false, unreachedHostBridge: true };
    }
    // 未解析出具体工具名时，仅当本轮仍有未核销的宿主桥调用才扣减一次
    for (const [k, v] of bridgeCalledCounts.entries()) {
      if (v > 0) {
        consumeOne(k);
        return { consumed: true, unreachedHostBridge: false };
      }
    }
    return { consumed: false, unreachedHostBridge: true };
  }
  if (info.isGenericMcpCall) {
    const rec = parseToolParamsRecord(tool.parameters);
    if (rec === null) return { consumed: false, unreachedHostBridge: false };
    const server = firstStringField(rec, [
      'server_name', 'serverName', 'ServerName', 'server', 'Server', 'mcp_server', 'mcpServer', 'McpServer',
    ]);
    if (server !== null) return { consumed: false, unreachedHostBridge: false };
    if (info.targetTool !== null && consumeOne(info.targetTool)) {
      return { consumed: true, unreachedHostBridge: false };
    }
    return { consumed: false, unreachedHostBridge: false };
  }
  if (info.targetTool !== null && consumeOne(info.targetTool)) {
    return { consumed: true, unreachedHostBridge: false };
  }
  return { consumed: false, unreachedHostBridge: false };
}

function stringifyCompact(value: unknown, maxChars: number): string {
  if (typeof value === 'string') return clipText(value, maxChars);
  try {
    return clipText(JSON.stringify(value ?? {}), maxChars);
  } catch {
    return clipText(String(value), maxChars);
  }
}

function isNonEmpty(value: string | null | undefined): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function isFrameworkManualWake(ev: AppEvent): boolean {
  if (ev.type !== 'wake/manual') return false;
  const source = (ev.data as { source?: unknown }).source;
  return source === 'dream' || source === 'mcp';
}

function isSilentMarker(text: string | null): boolean {
  if (text === null) return false;
  return /^\[SILENT\]$/iu.test(text.trim());
}

export class AgyTurnEngine implements TurnEngine {
  readonly id = 'agy';

  private readonly engine: AgyEngineClient;
  private readonly bridge: AgyHostMcpBridge;
  private readonly liveStream: LiveStreamHub | undefined;
  private readonly presence: PresenceStateMachine | undefined;
  private readonly presenceHook: PresenceHook | undefined;
  private readonly channelTextFallback: AgyChannelTextFallback;
  private readonly onLog: ((line: string) => void) | undefined;

  private bootstrappedConversationId: string | null = null;
  private lastInjectedPersonaHash: string | null = null;
  private pendingHandoffNote: string | null = null;
  private readonly deliveredAttachedImageSeqs = new Set<number>();

  private markDeliveredAttachedImageSeq(seq: number): void {
    this.deliveredAttachedImageSeqs.add(seq);
    if (this.deliveredAttachedImageSeqs.size > MAX_DELIVERED_ATTACHED_SEQ_CACHE) {
      const first = this.deliveredAttachedImageSeqs.values().next().value;
      if (typeof first === 'number') this.deliveredAttachedImageSeqs.delete(first);
    }
  }

  constructor(options: AgyTurnEngineOptions) {
    this.engine = options.engine;
    this.bridge = options.bridge;
    this.liveStream = options.liveStream;
    this.presence = options.presence;
    this.presenceHook = options.presenceHook;
    this.channelTextFallback = options.channelTextFallback ?? 'drop-to-reasoning';
    this.onLog = options.onLog;
  }

  async onCompactionReset(reason: string, handoffText?: string): Promise<void> {
    this.bootstrappedConversationId = null;
    this.lastInjectedPersonaHash = null;
    this.pendingHandoffNote = isNonEmpty(handoffText) ? handoffText.trim() : null;
    this.deliveredAttachedImageSeqs.clear();
    await this.engine.resetSession(reason);
  }

  async runTurn(deps: AgentLoopDeps, rawWakeEvents: readonly AppEvent[]): Promise<TurnEndReason> {
    const wakeEvents = dedupeBySeq(rawWakeEvents);
    const allEvents = await allEventsOf(deps.log);
    const maxTurn = allEvents.reduce((max, ev) => {
      if (ev.type === 'turn/start' && typeof (ev.data as { turn?: unknown }).turn === 'number') {
        return Math.max(max, (ev.data as { turn: number }).turn);
      }
      return max;
    }, 0);
    const turn = Math.max(maxTurn, deps.turnBase ?? 0) + 1;
    const step = 1;
    const claimedCounts = new Map<number, number>();
    let spoke = false;
    let hostSpokeLocal = false;
    let hostDeliveredChannel = false;
    let pushedAnyDelta = false;
    let lastHostToolFailed = false;
    let anyAgyToolFailed = false;
    let hostToolCallCount = 0;
    let agyToolCallCount = 0;
    let resolvedIdleReason: IdleReason | null = null;
    const bridgeCalledCounts = new Map<string, number>();

    const hasChannelWake = wakeEvents.some((e) => e.type === 'wake/channel');
    const hasGuiUserWake = wakeEvents.some((e) => e.type === 'wake/manual' && !isFrameworkManualWake(e));
    const hasDirectUserWake = hasGuiUserWake || wakeEvents.some((e) => (
      e.type === 'wake/channel'
      && e.data.wakeReason !== 'presence'
      && (e.data.chatType === 'c2c' || e.data.chatType === 'group-at' || e.data.mentionsMe === true)
    ));
    const isPureChannelTurn = hasChannelWake && !hasGuiUserWake;
    const streamTarget: LiveStreamTarget = isPureChannelTurn ? 'channel' : 'gui';

    const write = (
      type: AppEventType,
      data: unknown,
      opts: { sync: boolean; ts?: string; visibility?: Visibility },
    ): AppEvent => {
      const visibility = opts.visibility ?? defaultVisibility(type);
      const event = {
        seq: deps.log.nextSeq(),
        ts: opts.ts ?? deps.now(),
        type,
        data,
        visibility,
        origin: ORIGIN,
        ...(deps.parentCallId === undefined ? {} : { parentCallId: deps.parentCallId }),
      } as unknown as AppEvent;
      deps.log.append(event, { sync: opts.sync });
      applyOne(deps.projection, event);
      deps.onEvent?.(event);
      return event;
    };

    let lastContextInputTokens = 0;
    let turnStartSeq = 0;

    const finalizeCompaction = async (reason: TurnEndReason): Promise<void> => {
      if (deps.compaction === undefined && deps.compactionWarning === undefined && deps.maintenanceWindow === undefined) {
        return;
      }
      const latestEvents = await allEventsOf(deps.log);
      const cfg = deps.compaction ?? null;
      let decision: CompactionDecisionView = compactionDecision({
        events: latestEvents,
        turn,
        turnStartSeq,
        cfg,
      });

      // AGY 真实上下文水位联动：AGY 内部原生工具/多步思考使真实上下文体积常大于宿主事件日志估算，
      // 当 agyContextTokens 顶穿 compaction.thresholdTokens 且单调/闸门允许时，同样触发框架自动压缩并重置老会话。
      if (
        cfg !== null
        && reason.kind === 'completed'
        && decision.reason === 'threshold'
        && lastContextInputTokens > cfg.thresholdTokens
      ) {
        const coveredUpToSeq = compactionCoveredUpToSeq(latestEvents, turnStartSeq, 0, true);
        const previousCoveredUpToSeq = maxCompactionCoverage(latestEvents);
        if (coveredUpToSeq > previousCoveredUpToSeq) {
          const maskedTokens = estimateMaskedTokens(latestEvents, previousCoveredUpToSeq, coveredUpToSeq);
          const turnsSince = countCompletedTurnsAfter(latestEvents, previousCoveredUpToSeq);
          const gatePassed = previousCoveredUpToSeq === 0
            || maskedTokens >= RECENT_TAIL_TOKENS
            || turnsSince >= 3;
          if (gatePassed) {
            decision = {
              ...decision,
              trigger: 'history-tokens',
              reason: 'wrote',
              coveredUpToSeq,
              previousCoveredUpToSeq,
              maskedTokens,
            };
          } else {
            decision = {
              ...decision,
              trigger: 'history-tokens',
              reason: 'gate',
              coveredUpToSeq,
              previousCoveredUpToSeq,
              maskedTokens,
            };
          }
        }
      }

      if (decision.reason === 'wrote' && cfg !== null) {
        const priorCovered = decision.previousCoveredUpToSeq ?? 0;
        const covered = decision.coveredUpToSeq ?? 0;
        const note = renderHandoffNote(latestEvents, handoffOptionsOf(cfg));
        const summary = note.text.trim() === ''
          ? mechanicalSummaryText(countMaskedBetween(latestEvents, priorCovered, covered))
          : note.text;
        write('compaction/summary', { coveredUpToSeq: covered, summary }, { sync: true, visibility: 'model' });
        deps.log.flush();
        this.onLog?.(
          `[AGY] Turn ${turn} 触发框架自动压缩（historyTokens=${decision.historyTokens}, agyContextTokens=${lastContextInputTokens}, threshold=${cfg.thresholdTokens}, coveredUpToSeq=${covered}），正在重置 AGY 会话`,
        );
        try {
          await this.onCompactionReset('auto-compaction', summary);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.onLog?.(`[AGY] Turn ${turn} 自动压缩后重置 AGY 会话失败（已保留 compaction/summary）：${msg}`);
        }
      }

      const effectiveTokens = lastContextInputTokens > 0
        ? Math.max(decision.historyTokens, lastContextInputTokens)
        : decision.historyTokens;
      const warning = deps.compactionWarning?.(
        effectiveTokens,
        decision.reason,
        decision.thresholdTokens,
      ) ?? null;
      const window = deps.maintenanceWindow ?? null;
      write('compaction/decision', {
        ...decision,
        ...(lastContextInputTokens > 0
          ? {
              inputTokens: lastContextInputTokens,
              estimatedInputTokens: decision.historyTokens,
            }
          : {}),
        ...(window === null ? {} : {
          maintenanceWindow: {
            reason: window.reason,
            atMs: window.atMs,
            ...(window.day === null || window.day === '' ? {} : { day: window.day }),
          },
        }),
        ...(warning === null ? {} : { warning }),
      }, { sync: false });
      deps.log.flush();
    };

    const endTurn = async (reason: TurnEndReason): Promise<TurnEndReason> => {
      if (reason.kind === 'error' && reason.retry !== 'none') {
        this.requeueOnError(deps, claimedCounts, write, reason.message);
      }
      if (reason.kind === 'aborted') {
        if (reason.cause === 'stop') {
          this.discardOnStop(claimedCounts, write);
        } else {
          this.requeueOnInterrupt(deps, claimedCounts, write);
        }
      }
      let idleReason: IdleReason | null = null;
      if (!spoke && reason.kind === 'completed') {
        idleReason = resolvedIdleReason ?? (wakeEvents.length === 0
          ? { code: 'nothing_worth_saying' }
          : idleReasonFromText(''));
      }
      write('turn/end', {
        turn,
        reason,
        spoke,
        ...(idleReason === null ? {} : { idleReason }),
      }, { sync: true });
      deps.log.flush();
      await finalizeCompaction(reason);
      return reason;
    };

    // 1. turn/start
    const turnStartEv = write('turn/start', { turn }, { sync: true });
    turnStartSeq = turnStartEv.seq;
    (this.presenceHook ?? deps.presenceHook)?.onTurnStart(turn);

    // 2. input/claimed
    const wakeSeqs: number[] = [];
    const claimCountsArr: number[] = [];
    for (const ev of wakeEvents) {
      const item = deps.projection.pending.find((p) => p.wakeSeq === ev.seq);
      const count = item?.claimCount ?? 0;
      wakeSeqs.push(ev.seq);
      claimCountsArr.push(count);
      claimedCounts.set(ev.seq, count);
    }
    if (wakeSeqs.length === 0) {
      return await endTurn({ kind: 'completed' });
    }
    write('input/claimed', { turn, wakeSeqs, claimCounts: claimCountsArr }, { sync: true });

    // 3. 刹车与取消检查
    const preVerdict = deps.budget?.checkBeforeStep(deps.projection) ?? null;
    if (preVerdict !== null) return await endTurn(preVerdict);
    if (isSignalAborted(deps.signal)) {
      return await endTurn({ kind: 'aborted', cause: deps.signalCause?.() ?? 'signal' });
    }

    // 4. 记忆注入账（与原生主循环同形）
    if (deps.memorySelector !== undefined && deps.memorySelector !== null) {
      try {
        const sel = deps.memorySelector({ turn, wakeEvents });
        if (sel !== null && sel !== undefined) {
          write('memory/selected', sel, { sync: false });
        }
      } catch {
        // 记忆选材观测失败不阻塞主流程
      }
    }

    // 5. 预热附件与收集插件实时行（九维心绪、梗百科预查、表情包推荐）
    if (deps.prewarmStepImages !== undefined && deps.prewarmStepImages !== null) {
      let prewarmTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          deps.prewarmStepImages(),
          new Promise<void>((r) => {
            prewarmTimer = setTimeout(r, deps.prewarmStepTimeoutMs ?? 5_000);
            prewarmTimer.unref?.();
          }),
        ]);
      } catch { /* fail-open */ } finally {
        if (prewarmTimer !== undefined) clearTimeout(prewarmTimer);
      }
    }

    let pluginLines: string[] = [];
    if (deps.pluginPromptLines !== undefined) {
      try {
        const rawLines = await deps.pluginPromptLines({ turn, step, now: deps.now() });
        pluginLines = Array.isArray(rawLines) ? rawLines.filter((l): l is string => typeof l === 'string' && l.trim() !== '') : [];
      } catch {
        pluginLines = [];
      }
    }

    // 6. Wake 钩子
    let wakeHookContext: string | null = null;
    if (deps.hooks !== undefined && (deps.hooks.size ?? 0) > 0 && deps.hooks.wake !== undefined) {
      try {
        const wakeSummary = wakeEvents.map((e) => renderWake(e, undefined, undefined, deps.channelRender ?? undefined, null, deps.warnExempt ?? null)).join('\n');
        const sources = [...new Set(wakeEvents.map((e) => wakeSourceOf(e.type)))];
        const hookRes = await deps.hooks.wake({ text: wakeSummary, sources, turn });
        if (hookRes.context !== null && hookRes.context.trim() !== '') {
          wakeHookContext = hookRes.context.trim();
        }
      } catch { /* fail-open */ }
    }

    // 7. 决定全量基线注入还是轻量增量注入（纳入 try/catch，防止悬空 turn/start 与丢输入）
    try {
      await this.engine.start();
    } catch (err) {
      if (isSignalAborted(deps.signal)) {
        return await endTurn({ kind: 'aborted', cause: deps.signalCause?.() ?? 'signal' });
      }
      const message = err instanceof Error ? err.message : String(err);
      this.onLog?.(`[AGY] Turn ${turn} 启动 AGY 引擎失败：${message}`);
      return await endTurn({ kind: 'error', message, code: 'agy_start_failed' });
    }
    if (isSignalAborted(deps.signal)) {
      return await endTurn({ kind: 'aborted', cause: deps.signalCause?.() ?? 'signal' });
    }
    const currentCid = this.engine.initializedInfo?.conversationId ?? null;
    const needsBootstrap = this.bootstrappedConversationId === null
      || currentCid === null
      || this.bootstrappedConversationId !== currentCid
      || this.pendingHandoffNote !== null;

    const nowIso = deps.now();
    const model = this.engine.heavyModel;
    const prompt = this.buildPrompt({
      deps,
      wakeEvents,
      nowIso,
      pluginLines,
      wakeHookContext,
      needsBootstrap,
      hasChannelWake,
      hasGuiUserWake,
      latestHandoffSummary: needsBootstrap ? latestCompactionSummaryText(allEvents) : null,
    });

    // 物化本轮多模态图片附件（wake/manual、wake/channel 及最近未消费的 image/attached）
    let turnImages: AgyImageAttachment[] = [];
    const engineDataDir = typeof this.engine.dataDir === 'string' && this.engine.dataDir.trim() !== ''
      ? this.engine.dataDir
      : null;
    if (engineDataDir !== null) {
      let lastTurnEndSeq = 0;
      for (let i = allEvents.length - 1; i >= 0; i -= 1) {
        if (allEvents[i]!.type === 'turn/end') {
          lastTurnEndSeq = allEvents[i]!.seq;
          break;
        }
      }
      const recentAttached = allEvents.filter(
        (ev) => ev.type === 'image/attached'
          && ev.seq > lastTurnEndSeq
          && !this.deliveredAttachedImageSeqs.has(ev.seq),
      );
      turnImages = materializeTurnImages({
        wakeEvents,
        extraEvents: recentAttached,
        dataDir: engineDataDir,
        ...(deps.workspaceRoot === undefined ? {} : { workspaceRoot: deps.workspaceRoot }),
        loadImage: deps.loadImage ?? null,
      });
    }

    // 8. step/start
    write('step/start', {
      turn,
      step,
      model,
      lane: 'heavy',
      renderVersion: RENDER_VERSION,
      personaHash: deps.persona.personaHash,
      channelRender: deps.channelRender ?? null,
    }, { sync: true, ts: nowIso });

    // 9. 绑定宿主工具回流桥，让 agy 调用的 linre-host/* 工具走原装执行器与两阶段落库
    const claimInterruption = (wakeSeq: number): void => {
      const item = deps.projection.pending.find((p) => p.wakeSeq === wakeSeq);
      if (item === undefined) return;
      const count = item.claimCount;
      if (!claimedCounts.has(wakeSeq)) claimedCounts.set(wakeSeq, count);
      write('input/claimed', {
        turn,
        wakeSeqs: [wakeSeq],
        claimCounts: [count],
      }, { sync: true });
    };

    const execCtxBase: Omit<
      ExecutionContext,
      'onToolCall' | 'onToolResult' | 'onToolZombie' | 'onPolicyDenied' | 'onHookContext'
    > = {
      registry: deps.registry,
      turn,
      step,
      workspaceRoot: deps.workspaceRoot ?? process.cwd(),
      ...(deps.boundaryRoot === undefined ? {} : { boundaryRoot: deps.boundaryRoot }),
      ...(deps.outboundPolicy === undefined ? {} : { outboundPolicy: deps.outboundPolicy }),
      ...(deps.signal === undefined ? {} : { signal: deps.signal }),
      ...(deps.interruptEpoch === undefined
        ? {}
        : {
            interruptEpoch: deps.interruptEpoch,
            claimInterruption,
          }),
      ...(deps.modelVisibility === undefined ? {} : { modelVisibility: deps.modelVisibility }),
      ...(deps.planGate === undefined ? {} : { planGate: deps.planGate }),
      ...(deps.hooks === undefined ? {} : { hooks: deps.hooks }),
      ...(deps.isolation === undefined ? {} : { isolation: deps.isolation }),
    };

    const bridgeExecutor = async (
      toolName: string,
      toolArgs: Record<string, unknown>,
    ): Promise<HostBridgeToolResult> => {
      bridgeCalledCounts.set(toolName, (bridgeCalledCounts.get(toolName) ?? 0) + 1);
      const callId = `agy-host-${turn}-${++hostToolCallCount}-${randomUUID().slice(0, 8)}`;
      const callReq: ToolCallRequest = {
        callId,
        name: toolName,
        arguments: JSON.stringify(toolArgs ?? {}),
      };
      const hookContexts: string[] = [];
      const activePresenceHook = this.presenceHook ?? deps.presenceHook;
      const activePresence = this.presence ?? deps.presence;
      let presenceNotice: string | null = null;
      const fallbackReplyTarget = (() => {
        for (let i = wakeEvents.length - 1; i >= 0; i -= 1) {
          const ev = wakeEvents[i];
          if (ev?.type === 'wake/channel') {
            return sidOf(ev.data.channel, ev.data.chatType, ev.data.chatId);
          }
        }
        return null;
      })();
      const execCtx: ExecutionContext = {
        ...execCtxBase,
        onToolCall: (call, def) => {
          const sideEffect: SideEffect = def?.sideEffect ?? 'destructive';
          const ev = write('tool/call', {
            turn,
            step,
            callId: call.callId,
            name: call.name,
            arguments: call.arguments,
            sideEffect,
          }, { sync: true });
          return ev.seq;
        },
        onToolResult: async (call, result: ToolExecutionResult, callSeq: number) => {
          const offloaded = result.status === 'ok'
            && result.content.length > 0
            && deps.blobOffload !== undefined
            ? await offloadIfLarge(result.content, deps.blobOffload)
            : { content: result.content };
          let finalContent = offloaded.content;
          if (activePresenceHook !== undefined) {
            const hookRes = activePresenceHook.afterToolResult({
              toolName: call.name,
              args: call.arguments,
              status: result.status,
              ...(result.isError === undefined ? {} : { isError: result.isError }),
              content: result.content,
              fallbackReplyTarget,
              turn,
              callId: call.callId,
              callSeq,
              latestSeq: deps.log.latestSeq(),
              enqueue: true,
              claimSeqs: (wakeSeqs) => {
                for (const seq of wakeSeqs) claimInterruption(seq);
              },
            });
            if (hookRes.inlineNotice !== null) {
              presenceNotice = hookRes.inlineNotice;
              finalContent = appendPresenceInlineNotice(finalContent, hookRes.inlineNotice);
            }
          } else if (activePresence !== undefined) {
            const transition = activePresence.afterToolResult({
              toolName: call.name,
              args: call.arguments,
              status: result.status,
              ...(result.isError === undefined ? {} : { isError: result.isError }),
              content: result.content,
              fallbackReplyTarget,
              turn,
              callId: call.callId,
              callSeq,
              latestSeq: deps.log.latestSeq(),
              enqueue: true,
            });
            if (transition.inlineNotice !== null) {
              presenceNotice = transition.inlineNotice;
              finalContent = appendPresenceInlineNotice(finalContent, transition.inlineNotice);
            }
          }
          write('tool/result', {
            turn,
            step,
            callId: call.callId,
            callSeq,
            status: result.status,
            content: finalContent,
            durationMs: result.durationMs,
            ...(offloaded.contentRef === undefined ? {} : { contentRef: offloaded.contentRef }),
            ...(result.error === undefined
              ? (result.status !== 'ok'
                  ? { error: { message: clipText(result.content, 500) || `工具执行状态：${result.status}`, code: 'TOOL_ERROR' } }
                  : {})
              : { error: result.error }),
          }, { sync: true });
          if (result.isError === true || result.status !== 'ok') {
            lastHostToolFailed = true;
          } else {
            lastHostToolFailed = false;
            if (call.name === 'speak' || call.name === 'report') {
              hostSpokeLocal = true;
              const externalAllFailed = isExternalDeliveryAllFailed(result.content);
              if (!externalAllFailed) {
                hostDeliveredChannel = true;
                spoke = true;
              } else if (!isPureChannelTurn) {
                spoke = true;
              }
              if (pushedAnyDelta) {
                this.liveStream?.reset({ turn, step, reason: 'superseded-by-tool' });
                pushedAnyDelta = false;
              }
            } else if (call.name === 'send_media') {
              hostDeliveredChannel = true;
              spoke = true;
            } else if (isOutboundChannelMcpCall(call.name, call.arguments) && !isOneBotBusinessFailed(result.content)) {
              hostDeliveredChannel = true;
              spoke = true;
            }
          }
        },
        onToolZombie: (call, note) => {
          write('tool/zombie', { callId: call.callId, name: call.name, note }, { sync: false });
        },
        onPolicyDenied: (call, rule, reason) => {
          const detail = rule === 'hook' ? reason : `${reason}（命中 ${rule}）`;
          write('policy/denied', {
            tool: call.name,
            rule: 'hook',
            reason: detail,
            callId: call.callId,
          }, { sync: true });
        },
        onHookContext: (text) => {
          const trimmed = text.trim();
          if (trimmed !== '') hookContexts.push(trimmed);
        },
      };

      const capturedAttached: ImageAttached[] = [];
      const unsubAppend = deps.log.onAppend((ev) => {
        if (ev.type === 'image/attached') capturedAttached.push(ev);
      });
      let records;
      try {
        records = await executeToolCalls([callReq], execCtx);
      } finally {
        unsubAppend();
      }
      const drainTarget = activePresence ?? activePresenceHook?.stateMachine;
      if (drainTarget !== undefined) {
        for (const ev of drainTarget.drainPendingEvents()) {
          const written = write(ev.type, ev.data, { sync: false });
          drainTarget.setCursorSeq(written.seq);
        }
      }
      const first = records[0];
      if (first === undefined) {
        return { content: `宿主工具未返回执行记录：${toolName}`, isError: true };
      }

      // 将工具直返的图片与本次调用新落库的 image/attached（如 read_channel 点名图、
      // vision_read inline）合并去重，经 linre-host MCP ImageContent 当拍直吐给 AGY。
      const mcpImages: HostBridgeImageContent[] = [];
      const seenImageHashes = new Set<string>();
      const pushBridgeImage = (img: HostBridgeImageContent | null): boolean => {
        if (img === null || mcpImages.length >= MAX_BRIDGE_TOOL_IMAGES) return false;
        const hash = createHash('sha256').update(img.mimeType).update('\u0000').update(img.data).digest('hex');
        if (seenImageHashes.has(hash)) return true;
        seenImageHashes.add(hash);
        mcpImages.push(img);
        return true;
      };
      for (const rawImg of first.result.images ?? []) {
        pushBridgeImage(validateToolResultImage(rawImg));
      }
      for (const attachedEv of capturedAttached) {
        const resolvedImg = resolveAttachedEventImage(attachedEv, deps, engineDataDir);
        if (resolvedImg !== null && pushBridgeImage(resolvedImg)) {
          this.markDeliveredAttachedImageSeq(attachedEv.seq);
        }
      }

      const baseContent = appendPresenceInlineNotice(first.result.content, presenceNotice);
      const content = hookContexts.length > 0
        ? `${baseContent}\n\n[框架钩子附加上下文]\n${hookContexts.join('\n\n')}`
        : baseContent;
      return {
        content,
        isError: first.result.isError === true,
        ...(mcpImages.length > 0 ? { images: mcpImages } : {}),
      };
    };

    // 10. 执行 AGY Turn，实时转发进度给 GUI 状态行与看门狗保活
    let progressChars = 0;
    let lastProgressEmitAt = 0;
    const emitProgress = (force = false, allowZero = false): void => {
      const nowMs = Date.now();
      if (!force && nowMs - lastProgressEmitAt < PROGRESS_EMIT_INTERVAL_MS) return;
      if (!allowZero && progressChars <= 0) return;
      lastProgressEmitAt = nowMs;
      write('step/reasoning-progress', { turn, step, chars: progressChars }, { sync: false, visibility: 'internal' });
    };

    const recordedAgyTools: AgyToolEvent[] = [];
    let flushedAgyToolIndex = 0;
    const flushRecordedAgyTools = (): void => {
      while (flushedAgyToolIndex < recordedAgyTools.length) {
        const agyTool = recordedAgyTools[flushedAgyToolIndex]!;
        flushedAgyToolIndex += 1;
        const callId = `agy-native-${turn}-${++agyToolCallCount}`;
        const argsJson = stringifyCompact(agyTool.parameters, 2_000);
        const callEv = write('tool/call', {
          turn,
          step,
          callId,
          name: `agy:${agyTool.toolName}`,
          arguments: argsJson,
          sideEffect: 'idempotent' as SideEffect,
        }, { sync: false });
        const hasErr = isAgyToolEventFailed(agyTool);
        if (hasErr) {
          lastHostToolFailed = true;
          anyAgyToolFailed = true;
        }
        const errPayload = agyTool.error !== undefined && agyTool.error !== null && String(agyTool.error).trim() !== ''
          ? agyTool.error
          : `AGY 工具以非 DONE 状态结束：${agyTool.state ?? 'UNKNOWN'}`;
        const outText = hasErr
          ? stringifyCompact(errPayload, TOOL_OUTPUT_LOG_LIMIT)
          : stringifyCompact(agyTool.output ?? '', TOOL_OUTPUT_LOG_LIMIT);
        if (hasErr) {
          this.onLog?.(`[AGY] Turn ${turn} 记录到 AGY 侧工具失败 (${agyTool.toolName}): ${clipText(outText, 240)}`);
        }
        write('tool/result', {
          turn,
          step,
          callId,
          callSeq: callEv.seq,
          status: hasErr ? 'error' : 'ok',
          content: outText,
          durationMs: typeof agyTool.durationSeconds === 'number' ? Math.round(agyTool.durationSeconds * 1000) : 0,
          ...(hasErr
            ? { error: { message: clipText(outText, 500) || 'AGY 工具执行失败', code: 'AGY_TOOL_ERROR' } }
            : {}),
        }, { sync: false });
      }
    };

    const onAgyStreamEvent = (ev: AgyStreamEvent): void => {
      const kind = ev.kind;
      if (kind === 'text_delta' && typeof ev.delta === 'string') {
        progressChars += ev.delta.length;
        emitProgress(false, false);
        if (ev.delta !== '' && !hostSpokeLocal) {
          this.liveStream?.pushDelta({
            turn,
            step,
            engine: 'agy',
            delta: ev.delta,
            target: streamTarget,
          });
          pushedAnyDelta = true;
        }
      } else if (kind === 'tool_done' && ev.tool !== undefined) {
        const verdict = consumeHostBridgeToolEvent(ev.tool, bridgeCalledCounts);
        if (!verdict.consumed) {
          const toRecord: AgyToolEvent = verdict.unreachedHostBridge
            ? {
                ...ev.tool,
                error: ev.tool.error ?? '宿主回流桥未收到本次 linre-host 工具调用（可能本地代理/MCP 断开或 CLI 侧未放行）',
              }
            : ev.tool;
          if (isAgyToolEventFailed(toRecord)) {
            anyAgyToolFailed = true;
          }
          recordedAgyTools.push(toRecord);
        }
        // 原生工具完成立即向看门狗打点保活（防止连续跑原生工具超 3min 误告警 / 6min 强杀）
        emitProgress(false, true);
      } else if (kind === 'tool_active' || kind === 'step_progress') {
        // 原生工具执行中或思考步骤推进时节流打点保活
        emitProgress(false, true);
      }
    };

    this.bridge.bindTurnExecutor(bridgeExecutor, deps.modelVisibility ?? null);
    let runRes;
    try {
      runRes = await this.engine.runTurn(
        {
          prompt,
          ...(turnImages.length > 0 ? { images: turnImages } : {}),
        },
        {
          ...(deps.signal === undefined ? {} : { signal: deps.signal }),
          onEvent: onAgyStreamEvent,
        },
      );

      // 调完工具后若 AGY 正常收尾却吐出空响应且尚未对外发言，或直接唤醒轮发生工具失败却静默 [SILENT]，
      // 触发至多 1 次轻量续跑纠偏（绝不死循环）
      const trimmedInitial = runRes.text.trim();
      const emptyAfterTools = trimmedInitial === '' && (hostToolCallCount > 0 || recordedAgyTools.length > 0);
      const silentAfterToolErrorOnDirectWake = hasDirectUserWake
        && isSilentMarker(trimmedInitial)
        && (lastHostToolFailed || anyAgyToolFailed);
      if (
        runRes.status === 'SUCCESS'
        && !hostDeliveredChannel
        && !hostSpokeLocal
        && (emptyAfterTools || silentAfterToolErrorOnDirectWake)
        && !isSignalAborted(deps.signal)
      ) {
        this.onLog?.(
          silentAfterToolErrorOnDirectWake
            ? `[AGY] Turn ${turn} 直接唤醒轮发生工具失败后输出 [SILENT]，触发单次续跑纠偏`
            : `[AGY] Turn ${turn} 调完工具后返回空响应，触发单次续跑纠偏`,
        );
        const nudgePrompt = silentAfterToolErrorOnDirectWake
          ? (isPureChannelTurn
            ? '（框架提醒：本轮为对方直接找你的消息，且你刚才有一次工具调用失败并输出了 `[SILENT]`。如是临时故障请重试调用 `speak` / `report` / `send_media` 回复对方，或简短告知对方刚刚通道出错；若确认仍无需回复再输出 `[SILENT]`。）'
            : '（框架提醒：本轮为用户直接发来的消息，且你刚才有一次工具调用失败并输出了 `[SILENT]`。请基于现有情况重试或直接简短说明失败原因；若确认无需回复再输出 `[SILENT]`。）')
          : (isPureChannelTurn
            ? '（框架提醒：你刚才调用完工具后返回了空响应，且尚未对外发言。请基于工具结果完成回复——如需发往外部通道请调用 `speak` / `report` / `send_media`；若确认确实无需回复请显式输出 `[SILENT]`。）'
            : '（框架提醒：你刚才调用完工具后返回了空响应。请基于工具结果直接给出回复；若确认确实无需回复请显式输出 `[SILENT]`。）');
        const retryRes = await this.engine.runTurn(
          { prompt: nudgePrompt },
          {
            ...(deps.signal === undefined ? {} : { signal: deps.signal }),
            onEvent: onAgyStreamEvent,
          },
        );
        const mergedReasoning = [runRes.reasoning.trim(), retryRes.reasoning.trim()].filter(Boolean).join('\n\n');
        runRes = {
          ...retryRes,
          reasoning: mergedReasoning,
          conversationId: retryRes.conversationId ?? runRes.conversationId,
          usage: {
            inputTokens: runRes.usage.inputTokens + retryRes.usage.inputTokens,
            outputTokens: runRes.usage.outputTokens + retryRes.usage.outputTokens,
            cachedTokens: runRes.usage.cachedTokens + retryRes.usage.cachedTokens,
            reasoningTokens: runRes.usage.reasoningTokens + retryRes.usage.reasoningTokens,
          },
          durationMs: runRes.durationMs + retryRes.durationMs,
          ...(typeof retryRes.contextInputTokens === 'number' && retryRes.contextInputTokens > 0
            ? { contextInputTokens: retryRes.contextInputTokens }
            : (typeof runRes.contextInputTokens === 'number' && runRes.contextInputTokens > 0
                ? { contextInputTokens: runRes.contextInputTokens }
                : {})),
        };
      }
      lastContextInputTokens = Math.max(
        runRes.contextInputTokens ?? 0,
        runRes.usage.inputTokens,
      );
    } catch (err) {
      this.bridge.bindTurnExecutor(null);
      flushRecordedAgyTools();
      if (isSignalAborted(deps.signal)) {
        if (pushedAnyDelta) {
          this.liveStream?.reset({ turn, step, reason: 'aborted' });
          pushedAnyDelta = false;
        }
        write('step/end', { turn, step, toolCalls: hostToolCallCount + agyToolCallCount }, { sync: true });
        deps.log.flush();
        return await endTurn({ kind: 'aborted', cause: deps.signalCause?.() ?? 'signal' });
      }
      if (pushedAnyDelta) {
        this.liveStream?.reset({ turn, step, reason: 'error' });
        pushedAnyDelta = false;
      }
      const message = err instanceof Error ? err.message : String(err);
      this.onLog?.(`[AGY] Turn ${turn} 调用异常：${message}`);
      write('step/end', { turn, step, toolCalls: hostToolCallCount + agyToolCallCount }, { sync: true });
      deps.log.flush();
      return await endTurn({ kind: 'error', message, code: 'agy_worker_error' });
    } finally {
      this.bridge.bindTurnExecutor(null);
    }

    // 11. 记录 AGY 内部工具轨迹（排除已通过回流桥核销落库的宿主工具）
    flushRecordedAgyTools();

    const failed = runRes.status !== 'SUCCESS';
    const trimmedText = runRes.text.trim();
    const assistantText = trimmedText.length > 0 ? trimmedText : null;
    if (!failed && runRes.conversationId !== null) {
      this.bootstrappedConversationId = runRes.conversationId;
      this.lastInjectedPersonaHash = deps.persona.personaHash;
      this.pendingHandoffNote = null;
    }

    // 12. 落 message/assistant 与 message/reasoning（四象限防重发 / 防漏发收口）
    const reasoningParts: string[] = [];
    if (runRes.reasoning.trim() !== '') {
      reasoningParts.push(runRes.reasoning.trim());
    }
    const silentText = isSilentMarker(assistantText);

    if (failed) {
      if (pushedAnyDelta) {
        const resetReason = runRes.status === 'CANCELED' || isSignalAborted(deps.signal) ? 'aborted' : 'error';
        this.liveStream?.reset({ turn, step, reason: resetReason });
        pushedAnyDelta = false;
      }
      if (!hostSpokeLocal) {
        write('message/assistant', {
          text: assistantText,
          toolCalls: [],
          interrupted: true,
        }, { sync: true });
      }
    } else if (!isPureChannelTurn) {
      if (hostSpokeLocal) {
        // 象限 ①：桌面直聊且已调 speak/report（工具自身已落 message/assistant），不再写第二条
        if (pushedAnyDelta) {
          this.liveStream?.reset({ turn, step, reason: 'superseded-by-tool' });
          pushedAnyDelta = false;
        }
        if (assistantText !== null && !silentText) {
          reasoningParts.push(`[AGY 轮末补充文本（已由 speak/report 发言，归档为推理）]\n${assistantText}`);
        }
      } else {
        // 象限 ②：桌面直聊且未调 speak/report，直接以文本定稿
        if (assistantText !== null && !silentText) {
          this.liveStream?.finish(turn, step);
          pushedAnyDelta = false;
          write('message/assistant', {
            text: assistantText,
            toolCalls: [],
          }, { sync: true });
          spoke = true;
        } else if (pushedAnyDelta) {
          this.liveStream?.reset({ turn, step, reason: 'superseded-by-tool' });
          pushedAnyDelta = false;
        }
      }
    } else if (hostDeliveredChannel) {
      // 象限 ③：纯通道轮且已调通道工具（speak/report/send_media），绝不写额外 message/assistant
      if (pushedAnyDelta) {
        this.liveStream?.finish(turn, step);
        pushedAnyDelta = false;
      }
      if (assistantText !== null && !silentText) {
        reasoningParts.push(`[AGY 通道轮末补充文本（已通过通道工具投递，归档为推理）]\n${assistantText}`);
      }
    } else {
      // 象限 ④：纯通道轮未调通道工具
      if (pushedAnyDelta) {
        this.liveStream?.reset({ turn, step, reason: 'superseded-by-tool' });
        pushedAnyDelta = false;
      }
      if (assistantText !== null && !silentText) {
        if (this.channelTextFallback === 'auto-speak' && deps.registry.get('speak') !== null) {
          const fallbackRes = await bridgeExecutor('speak', { text: assistantText });
          if (fallbackRes.isError) {
            reasoningParts.push(`[AGY 纯通道轮纯文本兜底 auto-speak 失败，归档为推理]\n${assistantText}`);
            this.onLog?.(`[AGY] Turn ${turn} 纯通道轮 auto-speak 兜底失败：${fallbackRes.content}`);
            resolvedIdleReason = { code: 'other', note: 'channel_text_dropped：auto-speak 兜底失败，纯文本归入 reasoning' };
          }
        } else {
          // 缺省 drop-to-reasoning：绝不盲发 QQ 防社死，落入 reasoning + 诊断日志并保 spoke=false
          reasoningParts.push(`[AGY 纯通道轮未调通道工具的纯文本（已拦截未盲发）]\n${assistantText}`);
          this.onLog?.(`[AGY] Turn ${turn} 纯通道轮未调用 speak/report/send_media，已将纯文本归入 message/reasoning（spoke=false）`);
          resolvedIdleReason = { code: 'other', note: 'channel_text_dropped：纯通道轮未调外发工具，纯文本归入 reasoning' };
        }
      }
    }

    if (!failed && !spoke && resolvedIdleReason === null) {
      const trimmedReasoning = runRes.reasoning.trim();
      if (silentText) {
        if (trimmedReasoning !== '') {
          resolvedIdleReason = idleReasonFromText(trimmedReasoning);
        } else if (lastHostToolFailed) {
          resolvedIdleReason = { code: 'other', note: 'silent_after_tool_error：工具调用报错后模型输出 [SILENT]' };
        } else {
          resolvedIdleReason = { code: 'nothing_worth_saying', note: 'silent_marker：模型输出 [SILENT]' };
        }
      } else if (assistantText === null) {
        resolvedIdleReason = trimmedReasoning !== ''
          ? idleReasonFromText(trimmedReasoning)
          : { code: 'other', note: 'empty_response：AGY 返回空响应且未调用外发工具' };
      } else if (reasoningParts.length > 0) {
        resolvedIdleReason = idleReasonFromText(reasoningParts.join('\n'));
      }
    }

    if (reasoningParts.length > 0) {
      write('message/reasoning', { turn, step, text: reasoningParts.join('\n\n') }, { sync: false });
    }

    // 13. 落 budget/consumed（增量口径，准确反馈到投影与 GUI 预算页）
    const u = runRes.usage;
    const cacheHit = Math.max(0, Math.min(u.cachedTokens, u.inputTokens));
    const cacheMiss = Math.max(0, u.inputTokens - cacheHit);
    write('budget/consumed', {
      turn,
      step,
      lane: 'heavy',
      model: runRes.model,
      inputTokens: u.inputTokens,
      outputTokens: u.outputTokens,
      cacheHitTokens: cacheHit,
      cacheMissTokens: cacheMiss,
      cacheReported: cacheHit > 0,
      cacheEstimated: false,
      reasoningTokens: u.reasoningTokens,
      outputTextTokens: estimateTokens(runRes.text),
      outputToolArgTokens: 0,
      durationMs: runRes.durationMs,
      retryCount: 0,
      finishReason: failed ? (runRes.status === 'CANCELED' ? 'aborted' : 'failed') : 'completed',
      tokensTodayAccum: deps.projection.budget.tokensToday + cacheMiss + u.outputTokens,
    }, { sync: false });

    // 14. step/end 与 turn/end
    write('step/end', { turn, step, toolCalls: hostToolCallCount + agyToolCallCount }, { sync: true });
    deps.log.flush();

    if (runRes.status === 'CANCELED' || (failed && isSignalAborted(deps.signal))) {
      return await endTurn({ kind: 'aborted', cause: deps.signalCause?.() ?? 'signal' });
    }
    if (failed) {
      return await endTurn({
        kind: 'error',
        message: runRes.error ?? `AGY 执行失败（status=${runRes.status}）`,
        code: runRes.status === 'TIMEOUT' ? 'timeout_silent' : 'agy_turn_failed',
      });
    }
    return await endTurn({ kind: 'completed' });
  }

  private buildPrompt(ctx: {
    deps: AgentLoopDeps;
    wakeEvents: readonly AppEvent[];
    nowIso: string;
    pluginLines: readonly string[];
    wakeHookContext: string | null;
    needsBootstrap: boolean;
    hasChannelWake: boolean;
    hasGuiUserWake: boolean;
    latestHandoffSummary?: string | null;
  }): string {
    const {
      deps,
      wakeEvents,
      nowIso,
      pluginLines,
      wakeHookContext,
      needsBootstrap,
      hasChannelWake,
      hasGuiUserWake,
    } = ctx;
    const sections: string[] = [];

    if (needsBootstrap) {
      sections.push([
        '# L.i.N.R.E 宿主主循环身份与运行契约',
        '你现在作为 L.i.N.R.E（Irmia Agent）常驻宿主的主脑引擎运行，负责完整的人格延续、日常对话、QQ/通道互动、记忆维护与本机事务。',
        '',
        '## 宿主工具调用铁律（通过 MCP 服务器 `linre-host` 调用）',
        '- 收到 QQ/OneBot 通道消息并决定回复时，**必须**调用 `linre-host` 的 `speak`（短聊）/ `report`（长技术报告）/ `send_media`（发图），不要只在纯文本里空回；若本轮是 L.i.N.R.E 桌面 GUI 本机直聊，则直接回复文本即可。',
        '- 读/写长期记忆、更新状态或待办、定闹钟、翻群记录、用梗百科或表情包插件时，统一通过 `linre-host` 暴露的实时工具（`memory_read` / `memory_write` / `update_state` / `todo` / `timer` / `read_channel` / `plugin__*`），禁止绕过宿主硬读写 `data/` 内部日志。',
        '- 看图捷径：`read_channel`（点名图）、`vision_read(paths=[路径或 http(s) URL], inline=true)` 与外部 MCP 返回的图片，宿主回流桥都会直接作为原生图像块随 MCP 回执交到你眼前；需要看聊天里某条图片 URL 时，直接调 `vision_read(paths=[url], inline=true)` 即可一步看清，无需先 `http_download` 再 `read_file`。',
        '- 心跳唤醒或无需打扰时保持克制；没有必要开口可以直接简短说明本轮观察结果，不强制发群消息。',
        '- 写代码、查仓库、跑命令行或上网调研时，可以自由发挥你原生最强的工具链。',
      ].join('\n'));

      if (isNonEmpty(deps.persona.identity)) sections.push(`## IDENTITY.md\n${deps.persona.identity.trim()}`);
      if (isNonEmpty(deps.persona.constitution)) sections.push(`## CONSTITUTION.md\n${deps.persona.constitution.trim()}`);
      if (isNonEmpty(deps.persona.style)) sections.push(`## STYLE.md\n${deps.persona.style.trim()}`);
      if (isNonEmpty(deps.persona.state)) sections.push(`## STATE.md\n${deps.persona.state.trim()}`);
      const effectiveHandoff = isNonEmpty(this.pendingHandoffNote)
        ? this.pendingHandoffNote.trim()
        : (isNonEmpty(ctx.latestHandoffSummary) ? ctx.latestHandoffSummary.trim() : null);
      if (effectiveHandoff !== null) {
        sections.push(`## 上一段会话交接笔记（Handoff）\n${effectiveHandoff}`);
      }
    } else if (this.lastInjectedPersonaHash !== deps.persona.personaHash && isNonEmpty(deps.persona.state)) {
      sections.push(`## STATE.md（已更新）\n${deps.persona.state.trim()}`);
    }

    // 此刻上下文（每轮增量）
    const nowMeta: string[] = [`当前时刻：${nowIso}（时区：${deps.timezone}）`];
    if (deps.trust !== undefined) nowMeta.push(`本轮可信级：${deps.trust}`);
    if (deps.channelRender !== undefined && deps.channelRender !== null) {
      const cr = deps.channelRender;
      const parts = [
        cr.sessionLabel ? `会话=${cr.sessionLabel}` : '',
        cr.sid ? `sid=${cr.sid}` : '',
        cr.personLabel ? `发言人=${cr.personLabel}` : '',
      ].filter(Boolean);
      if (parts.length > 0) nowMeta.push(`通道定位：${parts.join(' · ')}`);
    }
    if (deps.persona.relationship !== null && deps.persona.relationship !== undefined) {
      const rel = deps.persona.relationship;
      const secs = rel.sections.length > 0 ? `（小节：${rel.sections.join(' / ')}）` : '';
      nowMeta.push(`相关人物档案：${rel.who} → ${rel.path}${secs}（需要正文可调 linre-host 读取）`);
    }
    if (pluginLines.length > 0) {
      nowMeta.push(`插件实时感知：\n${pluginLines.map((l) => `- ${l}`).join('\n')}`);
    }
    const activePresenceHook = this.presenceHook ?? deps.presenceHook;
    const activePresence = this.presence ?? deps.presence ?? activePresenceHook?.stateMachine;
    const parsedNowMs = Date.parse(nowIso);
    const nowMs = Number.isFinite(parsedNowMs) ? parsedNowMs : Date.now();
    if (!pluginLines.some((l) => l.startsWith('在场窗口：'))) {
      if (activePresenceHook !== undefined) {
        nowMeta.push(activePresenceHook.formatNowLayerLine(nowMs));
      } else if (activePresence !== undefined) {
        nowMeta.push(formatPresenceNowLayerLine(activePresence, nowMs));
      }
    }
    if (isNonEmpty(deps.memoryIndex)) {
      nowMeta.push(`相关记忆索引（需要正文请调 linre-host/memory_read）：\n${deps.memoryIndex.trim()}`);
    }
    if (wakeHookContext !== null) {
      nowMeta.push(`框架钩子提示：\n${wakeHookContext}`);
    }
    const isPurePresenceWake = wakeEvents.length > 0
      && wakeEvents.every((e) => e.type === 'wake/channel' && e.data.wakeReason === 'presence');
    const hasDirectC2cWake = wakeEvents.some((e) => e.type === 'wake/channel' && e.data.chatType === 'c2c');
    if (hasChannelWake && !hasGuiUserWake) {
      if (isPurePresenceWake) {
        nowMeta.push(
          '本轮回复出口指令：这是当前停留窗口滚入的普通群消息（未 @ 你），不想插嘴直接输出 `[SILENT]`；若决定回复，**必须**调用 `linre-host` 的 `speak` / `report` / `send_media` 工具，直接输出纯文本不会发送给对方。',
        );
      } else if (hasDirectC2cWake) {
        nowMeta.push(
          '本轮回复出口指令：本轮为外部私聊消息（对方正在直接对你说话）。请优先调用 `linre-host` 的 `speak` / `report` / `send_media`（或相应通道 MCP 外发工具）回复，不要在工具调用后无故静默结束；直接输出纯文本不会发送给对方；仅在确认无需回复时输出 `[SILENT]`。',
        );
      } else {
        nowMeta.push(
          '本轮回复出口指令：本轮为外部通道消息。若要回复对方，**必须**调用 `linre-host` 的 `speak` / `report` / `send_media` 工具，直接输出纯文本不会发送给对方；决定不回复时仅输出 `[SILENT]`。',
        );
      }
    } else if (hasGuiUserWake && !hasChannelWake) {
      nowMeta.push(
        '本轮回复出口指令：本轮为 L.i.N.R.E 桌面直聊。直接输出回复文本即可（不要重复调用 `speak`）；决定不回复时仅输出 `[SILENT]`。',
      );
    } else if (hasChannelWake && hasGuiUserWake) {
      nowMeta.push(
        '本轮回复出口指令：本轮同时包含外部通道消息与桌面直聊。发往外部通道请调用 `speak` / `report` / `send_media`，桌面直聊可直接输出文本（若已用 `speak` 回复则勿重复输出相同内容）；决定不回复时仅输出 `[SILENT]`。',
      );
    } else {
      nowMeta.push(
        '本轮回复出口指令：本轮为后台/定时唤醒。无需打扰时直接输出 `[SILENT]`；确需对外发消息时调用 `linre-host` 的 `speak` / `report` / `send_media`。',
      );
    }
    if (activePresence !== undefined) {
      activePresence.syncFromDisk();
      const activeSnap = activePresence.snapshot();
      const activeExpired = activePresence.isExpired(nowMs);
      if (activeSnap.sid !== null && !activeExpired) {
        const hasOtherChannelPopup = wakeEvents.some((e) => {
          if (e.type !== 'wake/channel') return false;
          if (e.data.wakeReason === 'presence') return false;
          const isRealMentionOrC2c = e.data.chatType === 'c2c'
            || e.data.chatType === 'group-at'
            || e.data.mentionsMe === true;
          if (!isRealMentionOrC2c) return false;
          const evSid = normalizeValidSid(sidOf(e.data.channel, e.data.chatType, e.data.chatId));
          return evSid !== null && evSid !== activeSnap.sid;
        });
        if (hasOtherChannelPopup) {
          nowMeta.push('窗口提示：此条为其他会话弹窗提醒，未自动切换你当前停留的窗口。');
        }
      }
    }
    sections.push(`## 此刻状态\n${nowMeta.join('\n')}`);

    // 本轮唤醒输入（复用原装 renderWake 保持通道、提及、附件格式一致）
    const renderedWakes = wakeEvents.map((ev) => {
      const body = renderWake(
        ev,
        undefined,
        undefined,
        deps.channelRender ?? undefined,
        null,
        deps.warnExempt ?? null,
      );
      return `[${ev.type} seq=${ev.seq} ts=${ev.ts}]\n${body}`;
    });
    sections.push(`## 本轮唤醒输入\n${renderedWakes.join('\n\n')}`);

    return sections.join('\n\n---\n\n');
  }

  private requeueOnError(
    deps: AgentLoopDeps,
    claimedCounts: Map<number, number>,
    write: (type: AppEventType, data: unknown, opts: { sync: boolean }) => AppEvent,
    lastError?: string,
  ): void {
    if (claimedCounts.size === 0) return;
    const wakeSeqs: number[] = [];
    const claimCounts: number[] = [];
    const sources: WakeSource[] = [];
    for (const [seq, prevCount] of claimedCounts) {
      const nextCount = prevCount + 1;
      const ev = deps.log.get(seq);
      if (ev !== null && deps.isInternalTimerWake?.(ev) === true) {
        write('input/discarded', {
          inputSeq: seq,
          claimCount: nextCount,
          reason: 'internal-timer-failed',
          by: 'system',
        }, { sync: true });
        continue;
      }
      if (nextCount >= MAX_TURN_ERROR_REQUEUE) {
        write('input/dead-letter', {
          inputSeq: seq,
          claimCount: nextCount,
          reason: 'claim-limit',
          ...(isNonEmpty(lastError) ? { lastError } : {}),
        }, { sync: true });
        continue;
      }
      wakeSeqs.push(seq);
      claimCounts.push(nextCount);
      sources.push(ev === null ? 'manual' : wakeSourceOf(ev.type));
    }
    if (wakeSeqs.length > 0) {
      write('input/requeued', {
        wakeSeqs,
        claimCounts,
        sources,
        reason: 'turn-error',
      }, { sync: true });
    }
  }

  private requeueOnInterrupt(
    deps: AgentLoopDeps,
    claimedCounts: Map<number, number>,
    write: (type: AppEventType, data: unknown, opts: { sync: boolean }) => AppEvent,
  ): void {
    if (claimedCounts.size === 0) return;
    const wakeSeqs: number[] = [];
    const claimCounts: number[] = [];
    const sources: WakeSource[] = [];
    for (const [seq, prevCount] of claimedCounts) {
      const ev = deps.log.get(seq);
      wakeSeqs.push(seq);
      claimCounts.push(prevCount);
      sources.push(ev === null ? 'manual' : wakeSourceOf(ev.type));
    }
    write('input/requeued', {
      wakeSeqs,
      claimCounts,
      sources,
      reason: 'turn-interrupted',
    }, { sync: true });
  }

  private discardOnStop(
    claimedCounts: Map<number, number>,
    write: (type: AppEventType, data: unknown, opts: { sync: boolean }) => AppEvent,
  ): void {
    for (const [inputSeq, claimCount] of claimedCounts) {
      write('input/discarded', {
        inputSeq,
        claimCount,
        reason: 'owner-stop',
        by: 'owner',
      }, { sync: true });
    }
  }
}
