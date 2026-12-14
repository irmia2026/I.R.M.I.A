/**
 * 轻量 SubagentRegistry —— 100% 对齐上游 `subagents_page.dart` 的 HTTP / SSE 契约。
 *
 * 职责：
 *   1. 维护内置 Profile 清单（`task` / `general`），实时反映可用工具数与状态；
 *   2. 追踪运行中与历史子代理会话（内存表 + `EventLog` 重启恢复，兼容既有仅带 `parentCallId` 的历史链）；
 *   3. 提供 `/api/subagents*` 与 `/api/commands/subagent-*` 对应的完整读/控接口与标准错误码；
 *   4. 持有运行中子代理的专属 `AbortController` 与待注入消息队列，支持即时取消与运行中发消息。
 */

import type { EventLog } from '../log/event-log.js';
import type {
  AppEvent,
  SubagentStatus,
} from '../log/types.js';
import { defaultVisibility } from '../log/types.ts';
import type { ListForModelOptions, ToolRegistry } from '../tools/registry.js';

// ──────────────────────────────── 常量 ────────────────────────────────

const ORIGIN = 'runtime/subagent-registry';

/** 列表视图的报告预览上限（与前端 `SubagentSummary.reportPreviewChars` 同口径） */
export const SUBAGENT_REPORT_PREVIEW_CHARS = 240;

/** 详情视图的报告正文上限 */
export const SUBAGENT_REPORT_MAX_CHARS = 16_000;

/** 追加消息最大长度 */
export const SUBAGENT_MESSAGE_MAX_CHARS = 8_000;

// ──────────────────────────────── 对外契约类型 ────────────────────────────────

export interface SubagentProfileSummary {
  id: string;
  label: string;
  description: string;
  toolCount: number;
  workspace: string;
  lane: string;
  workdir: string;
  shell: string;
  reasoningEffort: string;
  contextLimit: number;
  compactAt: number;
  skills: string[];
  mcpServers: string[];
  available: boolean;
  locked: boolean;
  missing: string[];
}

export interface SubagentSummary {
  agentId: string;
  profileId: string;
  label: string;
  status: SubagentStatus;
  parentCallId: string;
  parentTurn: number;
  createdAt: string;
  updatedAt: string;
  lastReportPreview: string | null;
  tokens: { used: number; limit: number };
  canResume: boolean;
  canCancel: boolean;
}

/**
 * 详情视图：与 `SubagentSummary` 同源但不含 `lastReportPreview`（遵循 `subagents_page.dart` 契约），
 * 改由 `lastReport`（≤16000 字）与 `headError` 提供完整信息。
 */
export interface SubagentDetail {
  agentId: string;
  profileId: string;
  label: string;
  status: SubagentStatus;
  parentCallId: string;
  parentTurn: number;
  createdAt: string;
  updatedAt: string;
  tokens: { used: number; limit: number };
  canResume: boolean;
  canCancel: boolean;
  lastReport: string | null;
  headError: string | null;
}

export interface SubagentApiError {
  ok: false;
  status: 400 | 404 | 409;
  code:
    | 'subagents-disabled'
    | 'subagent-not-found'
    | 'subagent-terminal'
    | 'subagent-not-resumable'
    | 'message-invalid'
    | 'profile-unknown';
  message: string;
}

export type SubagentDetailResult =
  | { ok: true; status: 200; detail: SubagentDetail & { enabled: boolean } }
  | SubagentApiError;

export type SubagentCancelResult =
  | { ok: true; status: 200; agentId: string; statusText: 'canceled'; summary: SubagentSummary }
  | SubagentApiError;

export type SubagentMessageResult =
  | { ok: true; status: 200; agentId: string; queued: true; seq?: number }
  | SubagentApiError;

export type SubagentResumeResult =
  | { ok: true; status: 200; agentId: string; statusText: 'running'; summary: SubagentSummary }
  | SubagentApiError;

export type SubagentProfileActionResult =
  | { ok: true; status: 200; profile: SubagentProfileSummary; verified: true }
  | SubagentApiError;

export interface SubagentResumeRequest {
  agentId: string;
  profileId: string;
  label: string;
  parentCallId: string;
  parentTurn: number;
  taskText: string;
  workspaceRoot: string;
  boundaryRoot?: string | null;
  by?: string;
}

export type SubagentResumeRunner = (req: SubagentResumeRequest) => Promise<void>;

export interface RunningSubagentRegistration {
  agentId: string;
  profileId: string;
  label?: string;
  parentCallId: string;
  parentTurn: number;
  abortController: AbortController;
  tokenLimit?: number;
  taskText?: string;
  workspaceRoot?: string;
  boundaryRoot?: string | null;
  createdAt?: string;
}

export interface SubagentRegistryOptions {
  /** 是否启用子代理控制面（默认 true；也可传动态函数） */
  enabled?: boolean | (() => boolean);
  /** 事件日志句柄（用于写 `subagent/message` / `subagent/canceled` 与恢复历史） */
  log?: EventLog;
  /** 时钟注入（ISO 8601） */
  now?: () => string;
  /** 实时读取可用工具数（优先于 `toolRegistry`） */
  toolCountProvider?: () => number;
  /** 父工具注册表（用于实时计算默认子代理工具数） */
  toolRegistry?: () => ToolRegistry | null;
  /** 进模型工具可见性口径（与父循环一致） */
  modelVisibility?: () => ListForModelOptions;
  /** 模型上下文上限（Profile 展示用，默认 128000） */
  contextLimit?: number | (() => number);
  /** 自动压缩阈值（Profile 展示用，默认 0.8） */
  compactAt?: number;
  /** 后台恢复执行器（缺省时 `canResume` 恒为 false，`resume()` 诚实返回 409） */
  resumeRunner?: SubagentResumeRunner;
}

// ──────────────────────────────── 内部记录 ────────────────────────────────

interface SubagentRecord {
  agentId: string;
  profileId: string;
  label: string;
  status: SubagentStatus;
  parentCallId: string;
  parentTurn: number;
  createdAt: string;
  updatedAt: string;
  lastReport: string | null;
  headError: string | null;
  tokensUsed: number;
  tokenLimit: number;
  archived: boolean;
  /** 恢复所需元数据（内存态存在时可支持 resume） */
  taskText?: string;
  workspaceRoot?: string;
  boundaryRoot?: string | null;
  /** 运行中句柄 */
  abortController: AbortController | null;
  pendingMessages: string[];
  cancelBy?: string;
  cancelReason?: string;
  terminalEventWritten: boolean;
}

interface BuiltinProfileSpec {
  id: string;
  label: string;
  description: string;
  workspace: string;
  lane: string;
  workdir: string;
  shell: string;
  reasoningEffort: string;
}

const BUILTIN_PROFILES: readonly BuiltinProfileSpec[] = [
  {
    id: 'task',
    label: 'Task Subagent',
    description: '隔离上下文的前台子任务代理，复用主核工具集（不含 task 本身）并从父任务预算扣减。',
    workspace: 'shared',
    lane: 'heavy',
    workdir: 'workspace',
    shell: 'powershell',
    reasoningEffort: 'medium',
  },
  {
    id: 'general',
    label: 'General Subagent',
    description: '通用子代理角色，适合独立检索、文件汇总与无状态分析任务。',
    workspace: 'shared',
    lane: 'heavy',
    workdir: 'workspace',
    shell: 'powershell',
    reasoningEffort: 'medium',
  },
];

// ──────────────────────────────── 小工具 ────────────────────────────────

function truncateReport(text: string | null | undefined, maxChars: number, withEllipsis: boolean): string | null {
  if (text === undefined || text === null) return null;
  const trimmed = text.trim();
  if (trimmed === '') return null;
  if (trimmed.length <= maxChars) return trimmed;
  if (!withEllipsis) return trimmed.slice(0, maxChars);
  return `${trimmed.slice(0, maxChars)}...`;
}

function profileLabelOf(profileId: string): string {
  const found = BUILTIN_PROFILES.find((p) => p.id === profileId);
  return found?.label ?? profileId;
}

function isTerminalStatus(status: SubagentStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'canceled';
}

// ──────────────────────────────── 主类 ────────────────────────────────

export class SubagentRegistry {
  private readonly enabledGetter: () => boolean;
  private readonly log: EventLog | undefined;
  private readonly now: () => string;
  private readonly toolCountProvider: (() => number) | undefined;
  private readonly toolRegistryGetter: (() => ToolRegistry | null) | undefined;
  private readonly modelVisibilityGetter: (() => ListForModelOptions) | undefined;
  private readonly contextLimitGetter: () => number;
  private readonly compactAt: number;
  private resumeRunner: SubagentResumeRunner | undefined;

  private readonly records = new Map<string, SubagentRecord>();

  constructor(options: SubagentRegistryOptions = {}) {
    const enabledOpt = options.enabled;
    this.enabledGetter = typeof enabledOpt === 'function'
      ? enabledOpt
      : () => enabledOpt ?? true;
    this.log = options.log;
    this.now = options.now ?? (() => new Date().toISOString());
    this.toolCountProvider = options.toolCountProvider;
    this.toolRegistryGetter = options.toolRegistry;
    this.modelVisibilityGetter = options.modelVisibility;
    const contextLimitOpt = options.contextLimit;
    this.contextLimitGetter = typeof contextLimitOpt === 'function'
      ? contextLimitOpt
      : () => contextLimitOpt ?? 128_000;
    this.compactAt = options.compactAt ?? 0.8;
    this.resumeRunner = options.resumeRunner;
  }

  /** 是否启用子代理控制面 */
  isEnabled(): boolean {
    return this.enabledGetter();
  }

  /** 运行期补充或替换恢复执行器 */
  setResumeRunner(runner: SubagentResumeRunner | undefined): void {
    this.resumeRunner = runner;
  }

  // ── Profile 接口 ──

  listProfiles(): { enabled: boolean; items: SubagentProfileSummary[] } {
    const enabled = this.isEnabled();
    const toolCount = this.currentToolCount();
    const contextLimit = this.contextLimitGetter();
    const items = BUILTIN_PROFILES.map((spec): SubagentProfileSummary => ({
      id: spec.id,
      label: spec.label,
      description: spec.description,
      toolCount,
      workspace: spec.workspace,
      lane: spec.lane,
      workdir: spec.workdir,
      shell: spec.shell,
      reasoningEffort: spec.reasoningEffort,
      contextLimit,
      compactAt: this.compactAt,
      skills: [],
      mcpServers: [],
      available: true,
      locked: false,
      missing: [],
    }));
    return { enabled, items };
  }

  installProfile(profileId: string): SubagentProfileActionResult {
    return this.verifyProfile(profileId);
  }

  verifyProfile(profileId: string): SubagentProfileActionResult {
    if (!this.isEnabled()) {
      return { ok: false, status: 400, code: 'subagents-disabled', message: '子代理功能当前未启用' };
    }
    const id = profileId.trim();
    const profile = this.listProfiles().items.find((p) => p.id === id);
    if (profile === undefined) {
      return { ok: false, status: 400, code: 'profile-unknown', message: `未知的子代理角色：${id || '(空)'}` };
    }
    return { ok: true, status: 200, profile, verified: true };
  }

  // ── 会话列表与详情 ──

  list(options: { includeArchived?: boolean } = {}): { enabled: boolean; items: SubagentSummary[] } {
    const includeArchived = options.includeArchived ?? false;
    const items: SubagentSummary[] = [];
    for (const rec of this.records.values()) {
      if (!includeArchived && rec.archived) continue;
      items.push(this.toSummary(rec));
    }
    items.sort((a, b) => {
      if (b.updatedAt !== a.updatedAt) return b.updatedAt.localeCompare(a.updatedAt);
      return b.createdAt.localeCompare(a.createdAt);
    });
    return { enabled: this.isEnabled(), items };
  }

  getDetail(agentId: string): SubagentDetailResult {
    const rec = this.records.get(agentId);
    if (rec === undefined) {
      return { ok: false, status: 404, code: 'subagent-not-found', message: `子代理不存在：${agentId}` };
    }
    return {
      ok: true,
      status: 200,
      detail: {
        enabled: this.isEnabled(),
        ...this.toDetail(rec),
      },
    };
  }

  // ── 控制命令 ──

  cancel(agentId: string, options: { reason?: string; by?: string } = {}): SubagentCancelResult {
    if (!this.isEnabled()) {
      return { ok: false, status: 400, code: 'subagents-disabled', message: '子代理功能当前未启用' };
    }
    const rec = this.records.get(agentId);
    if (rec === undefined) {
      return { ok: false, status: 404, code: 'subagent-not-found', message: `子代理不存在：${agentId}` };
    }
    if (isTerminalStatus(rec.status)) {
      return {
        ok: false,
        status: 409,
        code: 'subagent-terminal',
        message: `子代理 ${agentId} 已处于终态（${rec.status}），无法取消`,
      };
    }

    const reason = options.reason?.trim() || 'canceled-by-user';
    const by = options.by?.trim() || 'local';
    rec.cancelReason = reason;
    rec.cancelBy = by;
    rec.status = 'canceled';
    rec.updatedAt = this.now();

    const controller = rec.abortController;
    rec.abortController = null;
    if (controller !== null && !controller.signal.aborted) {
      controller.abort(new Error(reason));
    }

    if (!rec.terminalEventWritten) {
      rec.terminalEventWritten = true;
      this.appendEvent('subagent/canceled', rec.parentCallId, {
        agentId: rec.agentId,
        profileId: rec.profileId,
        parentCallId: rec.parentCallId,
        parentTurn: rec.parentTurn,
        status: 'canceled' as const,
        reason,
        by,
        tokensUsed: rec.tokensUsed,
        ...(rec.tokenLimit > 0 ? { tokenLimit: rec.tokenLimit } : {}),
      });
    }

    return {
      ok: true,
      status: 200,
      agentId: rec.agentId,
      statusText: 'canceled',
      summary: this.toSummary(rec),
    };
  }

  message(agentId: string, text: unknown, options: { by?: string } = {}): SubagentMessageResult {
    if (!this.isEnabled()) {
      return { ok: false, status: 400, code: 'subagents-disabled', message: '子代理功能当前未启用' };
    }
    if (typeof text !== 'string') {
      return { ok: false, status: 400, code: 'message-invalid', message: '消息内容必须是非空字符串' };
    }
    const trimmed = text.trim();
    if (trimmed === '' || trimmed.length > SUBAGENT_MESSAGE_MAX_CHARS) {
      return {
        ok: false,
        status: 400,
        code: 'message-invalid',
        message: `消息长度必须在 1–${SUBAGENT_MESSAGE_MAX_CHARS} 字符之间`,
      };
    }

    const rec = this.records.get(agentId);
    if (rec === undefined) {
      return { ok: false, status: 404, code: 'subagent-not-found', message: `子代理不存在：${agentId}` };
    }
    if (isTerminalStatus(rec.status)) {
      return {
        ok: false,
        status: 409,
        code: 'subagent-terminal',
        message: `子代理 ${agentId} 已处于终态（${rec.status}），无法发送消息`,
      };
    }

    rec.pendingMessages.push(trimmed);
    rec.updatedAt = this.now();
    const by = options.by?.trim() || 'local';
    const written = this.appendEvent('subagent/message', rec.parentCallId, {
      agentId: rec.agentId,
      profileId: rec.profileId,
      parentCallId: rec.parentCallId,
      parentTurn: rec.parentTurn,
      status: rec.status,
      text: trimmed,
      by,
    });

    return {
      ok: true,
      status: 200,
      agentId: rec.agentId,
      queued: true,
      ...(written !== null ? { seq: written.seq } : {}),
    };
  }

  async resume(agentId: string, options: { by?: string } = {}): Promise<SubagentResumeResult> {
    if (!this.isEnabled()) {
      return { ok: false, status: 400, code: 'subagents-disabled', message: '子代理功能当前未启用' };
    }
    const rec = this.records.get(agentId);
    if (rec === undefined) {
      return { ok: false, status: 404, code: 'subagent-not-found', message: `子代理不存在：${agentId}` };
    }
    if (!this.canResumeRecord(rec) || this.resumeRunner === undefined || rec.taskText === undefined || rec.workspaceRoot === undefined) {
      return {
        ok: false,
        status: 409,
        code: 'subagent-not-resumable',
        message: `子代理 ${agentId} 当前不可恢复（状态：${rec.status}）`,
      };
    }

    const req: SubagentResumeRequest = {
      agentId: rec.agentId,
      profileId: rec.profileId,
      label: rec.label,
      parentCallId: rec.parentCallId,
      parentTurn: rec.parentTurn,
      taskText: rec.taskText,
      workspaceRoot: rec.workspaceRoot,
      ...(rec.boundaryRoot !== undefined ? { boundaryRoot: rec.boundaryRoot } : {}),
      ...(options.by !== undefined ? { by: options.by } : {}),
    };

    rec.status = 'running';
    rec.headError = null;
    rec.terminalEventWritten = false;
    rec.updatedAt = this.now();

    // 后台触发恢复执行（由 runner 内部自行处理异常并写终态事件）
    void this.resumeRunner(req).catch(() => undefined);

    return {
      ok: true,
      status: 200,
      agentId: rec.agentId,
      statusText: 'running',
      summary: this.toSummary(rec),
    };
  }

  // ── 供 `subagent.ts` 挂接的运行期接口 ──

  /** 注册一个正在启动的子代理会话 */
  registerRunning(reg: RunningSubagentRegistration): void {
    const ts = reg.createdAt ?? this.now();
    const existing = this.records.get(reg.agentId);
    const label = reg.label?.trim() || existing?.label || profileLabelOf(reg.profileId);
    const rec: SubagentRecord = {
      agentId: reg.agentId,
      profileId: reg.profileId,
      label,
      status: 'running',
      parentCallId: reg.parentCallId,
      parentTurn: reg.parentTurn,
      createdAt: existing?.createdAt ?? ts,
      updatedAt: ts,
      lastReport: existing?.lastReport ?? null,
      headError: null,
      tokensUsed: existing?.tokensUsed ?? 0,
      tokenLimit: reg.tokenLimit ?? existing?.tokenLimit ?? 0,
      archived: false,
      ...(reg.taskText !== undefined ? { taskText: reg.taskText } : {}),
      ...(reg.workspaceRoot !== undefined ? { workspaceRoot: reg.workspaceRoot } : {}),
      ...(reg.boundaryRoot !== undefined ? { boundaryRoot: reg.boundaryRoot } : {}),
      abortController: reg.abortController,
      pendingMessages: existing?.pendingMessages ?? [],
      terminalEventWritten: false,
    };
    this.records.set(reg.agentId, rec);
  }

  /** 取出并清空等待注入子代理下一步的追加消息 */
  drainPendingMessages(agentId: string): string[] {
    const rec = this.records.get(agentId);
    if (rec === undefined || rec.pendingMessages.length === 0) return [];
    const items = rec.pendingMessages.splice(0, rec.pendingMessages.length);
    return items;
  }

  /** 查询该子代理是否已写入终态事件（防 `cancel()` 与 `SubagentRun.execute()` 重复落盘） */
  hasTerminalEventWritten(agentId: string): boolean {
    return this.records.get(agentId)?.terminalEventWritten === true;
  }

  /** 标记终态事件已落盘，并释放运行中句柄 */
  markSettled(agentId: string, status: Exclude<SubagentStatus, 'running'>, details?: {
    report?: string | null;
    error?: string | null;
    tokensUsed?: number;
    tokenLimit?: number;
    updatedAt?: string;
  }): void {
    const rec = this.records.get(agentId);
    if (rec === undefined) return;
    rec.status = status;
    rec.abortController = null;
    rec.terminalEventWritten = true;
    rec.updatedAt = details?.updatedAt ?? this.now();
    if (details?.report !== undefined && details.report !== null && details.report.trim() !== '') {
      rec.lastReport = truncateReport(details.report, SUBAGENT_REPORT_MAX_CHARS, false);
    }
    if (details?.error !== undefined) {
      rec.headError = details.error;
    }
    if (details?.tokensUsed !== undefined) {
      rec.tokensUsed = details.tokensUsed;
    }
    if (details?.tokenLimit !== undefined && details.tokenLimit > 0) {
      rec.tokenLimit = details.tokenLimit;
    }
  }

  /** 更新运行中的最新汇报或 token 计数 */
  noteProgress(agentId: string, update: { report?: string; tokensUsed?: number; tokenLimit?: number; updatedAt?: string }): void {
    const rec = this.records.get(agentId);
    if (rec === undefined) return;
    if (update.report !== undefined && update.report.trim() !== '') {
      rec.lastReport = truncateReport(update.report, SUBAGENT_REPORT_MAX_CHARS, false);
    }
    if (update.tokensUsed !== undefined) {
      rec.tokensUsed = update.tokensUsed;
    }
    if (update.tokenLimit !== undefined && update.tokenLimit > 0) {
      rec.tokenLimit = update.tokenLimit;
    }
    rec.updatedAt = update.updatedAt ?? this.now();
  }

  // ── EventLog 吸收与历史恢复 ──

  /**
   * 从 EventLog 重建历史子代理会话。
   * 支持两类记录：
   *   1. 明确的 `subagent/*` 事件；
   *   2. 旧版本仅带 `parentCallId` 的历史子代理链（按 `parentCallId` 派生）。
   * 重启后仍停在 `running` 的历史会话统一收敛为 `canceled`（`canCancel = false`）。
   */
  async hydrateFromLog(log: EventLog): Promise<void> {
    for await (const event of log.readAll()) {
      this.ingestEvent(event);
    }
    // 重启恢复：没有内存 AbortController 的 running 会话收敛为 canceled
    for (const rec of this.records.values()) {
      if (rec.status === 'running' && rec.abortController === null) {
        rec.status = 'canceled';
        rec.terminalEventWritten = true;
      }
    }
  }

  /** 吸收单条事件更新内存视图（幂等，可用于实时流或日志回放） */
  ingestEvent(event: AppEvent): void {
    switch (event.type) {
      case 'subagent/started': {
        const d = event.data;
        const existing = this.records.get(d.agentId);
        const rec: SubagentRecord = existing ?? {
          agentId: d.agentId,
          profileId: d.profileId,
          label: d.label?.trim() || profileLabelOf(d.profileId),
          status: 'running',
          parentCallId: d.parentCallId,
          parentTurn: d.parentTurn,
          createdAt: event.ts,
          updatedAt: event.ts,
          lastReport: null,
          headError: null,
          tokensUsed: 0,
          tokenLimit: d.tokenLimit ?? 0,
          archived: false,
          abortController: null,
          pendingMessages: [],
          terminalEventWritten: false,
        };
        rec.profileId = d.profileId;
        if (d.label !== undefined && d.label.trim() !== '') rec.label = d.label.trim();
        rec.parentCallId = d.parentCallId;
        rec.parentTurn = d.parentTurn;
        rec.status = 'running';
        rec.updatedAt = event.ts;
        if (d.tokenLimit !== undefined && d.tokenLimit > 0) rec.tokenLimit = d.tokenLimit;
        if (d.task !== undefined && d.task.trim() !== '') rec.taskText = d.task;
        this.records.set(d.agentId, rec);
        return;
      }
      case 'subagent/report': {
        const d = event.data;
        const rec = this.ensureRecord(d.agentId, d.profileId, d.parentCallId, d.parentTurn, event.ts);
        rec.lastReport = truncateReport(d.report, SUBAGENT_REPORT_MAX_CHARS, false);
        if (d.tokensUsed !== undefined) rec.tokensUsed = d.tokensUsed;
        if (d.tokenLimit !== undefined && d.tokenLimit > 0) rec.tokenLimit = d.tokenLimit;
        rec.updatedAt = event.ts;
        return;
      }
      case 'subagent/message': {
        const d = event.data;
        const rec = this.ensureRecord(d.agentId, d.profileId, d.parentCallId, d.parentTurn, event.ts);
        rec.updatedAt = event.ts;
        return;
      }
      case 'subagent/finished': {
        const d = event.data;
        const rec = this.ensureRecord(d.agentId, d.profileId, d.parentCallId, d.parentTurn, event.ts);
        rec.status = 'completed';
        rec.headError = null;
        if (d.report !== undefined) {
          rec.lastReport = truncateReport(d.report, SUBAGENT_REPORT_MAX_CHARS, false);
        }
        if (d.tokensUsed !== undefined) rec.tokensUsed = d.tokensUsed;
        if (d.tokenLimit !== undefined && d.tokenLimit > 0) rec.tokenLimit = d.tokenLimit;
        rec.updatedAt = event.ts;
        rec.terminalEventWritten = true;
        return;
      }
      case 'subagent/canceled': {
        const d = event.data;
        const rec = this.ensureRecord(d.agentId, d.profileId, d.parentCallId, d.parentTurn, event.ts);
        rec.status = 'canceled';
        if (d.reason !== undefined) rec.cancelReason = d.reason;
        if (d.by !== undefined) rec.cancelBy = d.by;
        if (d.tokensUsed !== undefined) rec.tokensUsed = d.tokensUsed;
        if (d.tokenLimit !== undefined && d.tokenLimit > 0) rec.tokenLimit = d.tokenLimit;
        rec.updatedAt = event.ts;
        rec.terminalEventWritten = true;
        return;
      }
      case 'subagent/failed': {
        const d = event.data;
        const rec = this.ensureRecord(d.agentId, d.profileId, d.parentCallId, d.parentTurn, event.ts);
        rec.status = 'failed';
        rec.headError = d.error;
        if (d.tokensUsed !== undefined) rec.tokensUsed = d.tokensUsed;
        if (d.tokenLimit !== undefined && d.tokenLimit > 0) rec.tokenLimit = d.tokenLimit;
        rec.updatedAt = event.ts;
        rec.terminalEventWritten = true;
        return;
      }
      default:
        break;
    }

    // 兼容历史日志：没有 `subagent/*` 事件但带 `parentCallId` 的既有事件
    const parentCallId = event.parentCallId;
    if (typeof parentCallId !== 'string' || parentCallId === '') return;

    const rec = this.ensureRecord(parentCallId, 'task', parentCallId, 0, event.ts);
    rec.updatedAt = event.ts;

    if (event.type === 'wake/manual' && rec.taskText === undefined) {
      rec.taskText = event.data.note;
    } else if (event.type === 'message/assistant') {
      const text = event.data.text;
      if (text !== null && text.trim() !== '') {
        rec.lastReport = truncateReport(text, SUBAGENT_REPORT_MAX_CHARS, false);
      }
    } else if (event.type === 'budget/consumed') {
      const nonCachedInput = Math.max(0, event.data.inputTokens - (event.data.cacheHitTokens ?? 0));
      rec.tokensUsed += nonCachedInput + event.data.outputTokens;
    } else if (event.type === 'turn/end' && !rec.terminalEventWritten) {
      const kind = event.data.reason.kind;
      if (kind === 'completed') {
        rec.status = 'completed';
      } else if (kind === 'aborted') {
        rec.status = 'canceled';
      } else {
        rec.status = 'failed';
        rec.headError = kind;
      }
    }
  }

  // ── 内部方法 ──

  private ensureRecord(
    agentId: string,
    profileId: string,
    parentCallId: string,
    parentTurn: number,
    ts: string,
  ): SubagentRecord {
    const existing = this.records.get(agentId);
    if (existing !== undefined) return existing;
    const rec: SubagentRecord = {
      agentId,
      profileId,
      label: profileLabelOf(profileId),
      status: 'running',
      parentCallId,
      parentTurn,
      createdAt: ts,
      updatedAt: ts,
      lastReport: null,
      headError: null,
      tokensUsed: 0,
      tokenLimit: 0,
      archived: false,
      abortController: null,
      pendingMessages: [],
      terminalEventWritten: false,
    };
    this.records.set(agentId, rec);
    return rec;
  }

  private currentToolCount(): number {
    if (this.toolCountProvider !== undefined) {
      return Math.max(0, this.toolCountProvider());
    }
    const registry = this.toolRegistryGetter?.() ?? null;
    if (registry === null) return 0;
    const visibility = this.modelVisibilityGetter?.() ?? {};
    return registry.listForModel(visibility).filter((t) => t.name !== 'task').length;
  }

  private canResumeRecord(rec: SubagentRecord): boolean {
    if (this.resumeRunner === undefined) return false;
    if (rec.status !== 'canceled' && rec.status !== 'failed') return false;
    return rec.taskText !== undefined && rec.taskText.trim() !== '' && rec.workspaceRoot !== undefined;
  }

  private toSummary(rec: SubagentRecord): SubagentSummary {
    return {
      agentId: rec.agentId,
      profileId: rec.profileId,
      label: rec.label,
      status: rec.status,
      parentCallId: rec.parentCallId,
      parentTurn: rec.parentTurn,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
      lastReportPreview: truncateReport(rec.lastReport, SUBAGENT_REPORT_PREVIEW_CHARS, true),
      tokens: { used: rec.tokensUsed, limit: rec.tokenLimit },
      canResume: this.canResumeRecord(rec),
      canCancel: rec.status === 'running' && rec.abortController !== null,
    };
  }

  private toDetail(rec: SubagentRecord): SubagentDetail {
    return {
      agentId: rec.agentId,
      profileId: rec.profileId,
      label: rec.label,
      status: rec.status,
      parentCallId: rec.parentCallId,
      parentTurn: rec.parentTurn,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
      tokens: { used: rec.tokensUsed, limit: rec.tokenLimit },
      canResume: this.canResumeRecord(rec),
      canCancel: rec.status === 'running' && rec.abortController !== null,
      lastReport: rec.lastReport,
      headError: rec.headError,
    };
  }

  private appendEvent(type: AppEvent['type'], parentCallId: string, data: unknown): AppEvent | null {
    if (this.log === undefined) return null;
    const event = {
      seq: this.log.nextSeq(),
      ts: this.now(),
      type,
      data,
      visibility: defaultVisibility(type),
      origin: ORIGIN,
      parentCallId,
    } as unknown as AppEvent;
    this.log.append(event, { sync: true });
    return event;
  }
}
