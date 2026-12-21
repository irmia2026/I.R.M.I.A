/**
 * 统一框架命令 —— 命令定义与注册表。
 *
 * 命令（command）与工具（tool）分开：工具是模型能力，命令是“人也能做的框架操作”
 * （compact/reset/session.block…）。同一条命令只有一份定义、一份 handler、一份权限与
 * 审计；以后 Web 路由、斜杠、agent `command` 工具与 PTC 的 CLI 都从这里取。
 *
 * `args` 是 JSON Schema 的最小子集：运行期做基本类型/必填/enum/长度检查，不依赖
 * 完整 JSON Schema 校验器（与现有 tool 参数同样的取舍：schema 主要给模型看）。
 */

export type CommandEffect = 'read' | 'reversible' | 'context-mask' | 'destructive' | 'owner';
export type CommandTiming = 'immediate' | 'turn-boundary' | 'background';
export type CommandAgentAccess = 'allow' | 'confirm' | 'deny';

export interface CommandContext {
  signal?: AbortSignal;
  actor: 'agent' | 'human' | 'system';
  origin: string;
  turn?: number;
  callId?: string;
}

export interface CommandResult {
  ok: boolean;
  summary: string;
  data?: Record<string, unknown>;
  errorCode?: string;
}

export interface CommandDefinition {
  /** 稳定内部 id：compact / session.block（斜杠层显示为 /compact、/session block） */
  id: string;
  slash: string;
  group: string;
  summary: string;
  usage: string;
  args?: Record<string, unknown>;
  examples?: string[];
  effect: CommandEffect;
  timing: CommandTiming;
  agent: CommandAgentAccess;
  handler: (args: Record<string, unknown>, ctx: CommandContext) =>
    Promise<CommandResult> | CommandResult;
}

const GROUP_ORDER = ['context', 'memory', 'session', 'status', 'runtime'];
const GROUP_LABELS: Record<string, string> = {
  context: '上下文',
  memory: '记忆',
  session: '外部会话',
  status: '状态',
  runtime: '运行',
  contact: '通讯录与申请',
  group: '群管理',
  message: '平台消息',
  channel: '适配器',
  qq: 'QQ 特有操作',
};

export class CommandArgsError extends Error {}

function typeMatches(value: unknown, type: unknown): boolean {
  if (type === 'string') return typeof value === 'string';
  if (type === 'integer') return typeof value === 'number' && Number.isInteger(value);
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (type === 'boolean') return typeof value === 'boolean';
  if (type === 'array') return Array.isArray(value);
  if (type === 'object') return typeof value === 'object' && value !== null && !Array.isArray(value);
  return true;
}

/** 只校验 schema 里用得到的几格；报错说清哪个参数、应该是什么。 */
export function validateCommandArgs(def: CommandDefinition, args: Record<string, unknown>): void {
  const schema = def.args;
  if (schema === undefined) {
    if (Object.keys(args).length > 0) throw new CommandArgsError(`${def.id} 不接受参数（收到 ${Object.keys(args).join('、')}）。`);
    return;
  }
  const properties = (schema['properties'] as Record<string, Record<string, unknown>> | undefined) ?? {};
  const required = (schema['required'] as string[] | undefined) ?? [];
  if (schema['additionalProperties'] === false) {
    for (const key of Object.keys(args)) {
      if (!Object.hasOwn(properties, key)) throw new CommandArgsError(`${def.id} 不认识参数 ${key}；可用参数：${Object.keys(properties).join('、') || '无'}。`);
    }
  }
  for (const name of required) {
    if (args[name] === undefined || args[name] === null ||
        (args[name] === '' && properties[name]?.['minLength'] !== 0)) {
      throw new CommandArgsError(`${def.id} 缺少必填参数 ${name}。用法：${def.usage}`);
    }
  }
  for (const [name, raw] of Object.entries(args)) {
    if (raw === undefined) continue;
    const prop = properties[name];
    if (prop === undefined) continue;
    const type = prop['type'];
    if (Array.isArray(type) && !type.some(t => typeMatches(raw,t))) {
      throw new CommandArgsError(`${def.id} 的参数 ${name} 应为 ${type.join(' / ')}`);
    }
    if (typeof type === 'string' && !typeMatches(raw, type)) {
      throw new CommandArgsError(`${def.id} 的参数 ${name} 应为 ${type}，收到 ${typeof raw}。`);
    }
    const enumValues = prop['enum'];
    if (Array.isArray(enumValues) && !enumValues.includes(raw)) {
      throw new CommandArgsError(`${def.id} 的参数 ${name} 只能是 ${enumValues.join(' / ')}，收到 ${JSON.stringify(raw)}。`);
    }
    const maxLength = prop['maxLength'];
    if (typeof raw === 'string' && typeof maxLength === 'number' && raw.length > maxLength) {
      throw new CommandArgsError(`${def.id} 的参数 ${name} 太长（${raw.length} > ${maxLength} 字）。`);
    }
  }
}

export class CommandRegistry {
  private readonly defs = new Map<string, CommandDefinition>();
  private readonly unavailable = new Map<string, string>();

  explainUnavailable(id: string, reason: string): void {
    this.unavailable.set(id, reason);
  }

  register(def: CommandDefinition): void {
    if (def.id.trim() === '' || !/^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*)*$/u.test(def.id)) {
      throw new Error(`命令 id 必须形如 compact 或 session.block，收到 ${JSON.stringify(def.id)}`);
    }
    if (this.defs.has(def.id)) throw new Error(`命令重复注册：${def.id}`);
    if (def.summary.trim() === '' || def.usage.trim() === '') throw new Error(`命令 ${def.id} 缺少 summary/usage`);
    this.defs.set(def.id, def);
  }

  get(id: string): CommandDefinition | null {
    return this.defs.get(id) ?? null;
  }

  normalizeName(raw: string): string {
    const trimmed = raw.trim();
    const noSlash = trimmed.startsWith('/') ? trimmed.slice(1) : trimmed;
    return noSlash.trim().replace(/\s+/gu, '.');
  }

  listForAgent(): CommandDefinition[] {
    const order = (g: string): number => {
      const at = GROUP_ORDER.indexOf(g);
      return at < 0 ? GROUP_ORDER.length : at;
    };
    return [...this.defs.values()]
      .filter((def) => def.agent === 'allow')
      .sort((a, b) => order(a.group) - order(b.group) || a.id.localeCompare(b.id));
  }

  formatList(): string {
    const rows = this.listForAgent();
    if (rows.length === 0) return '当前没有可用的框架指令。';
    const groups = new Map<string, CommandDefinition[]>();
    for (const def of rows) {
      const list = groups.get(def.group) ?? [];
      list.push(def);
      groups.set(def.group, list);
    }
    const out: string[] = ['框架内指令（用 command({action:"run", name, args}) 执行；help 看用法）：'];
    for (const [group, list] of groups) {
      out.push(`${GROUP_LABELS[group] ?? group}：`);
      for (const def of list) out.push(`  ${def.slash} — ${def.summary}${def.effect === 'destructive' ? '（写操作）' : ''}`);
    }
    if (this.unavailable.size) {
      out.push('QQ 官机未授权（不可执行）：' + [...this.unavailable.keys()].join('、') + '。用 help 查看开启方式。');
    }
    return out.join('\n');
  }

  formatHelp(rawName: string): CommandResult {
    const id = this.normalizeName(rawName);
    const def = this.defs.get(id);
    const reason = this.unavailable.get(id);
    if (!def && reason) return {ok:false,summary:reason,errorCode:'command-disabled'};
    if (def === undefined || def.agent === 'deny') {
      return { ok: false, summary: `没有对她开放的指令 ${rawName}。先用 command({action:"list"}) 看可用清单。`, errorCode: 'unknown-command' };
    }
    const lines: string[] = [];
    lines.push(`${def.slash} — ${def.summary}`);
    lines.push(`用法：${def.usage}`);
    lines.push(`生效：${describeTiming(def.timing)}；可逆性：${describeEffect(def.effect)}。`);
    const props = (def.args?.['properties'] as Record<string, Record<string, unknown>> | undefined) ?? {};
    const required = new Set((def.args?.['required'] as string[] | undefined) ?? []);
    const argEntries = Object.entries(props);
    if (argEntries.length === 0) lines.push('参数：无');
    else {
      lines.push('参数：');
      for (const [name, prop] of argEntries) {
        const bits: string[] = [];
        if (required.has(name)) bits.push('必填');
        if (typeof prop['type'] === 'string') bits.push(String(prop['type']));
        if (Array.isArray(prop['type'])) bits.push(prop['type'].join(' / '));
        if (typeof prop['minimum'] === 'number' && typeof prop['maximum'] === 'number')
          bits.push(`${prop['minimum']} 至 ${prop['maximum']}`);
        if (Array.isArray(prop['enum'])) bits.push(`取值 ${prop['enum'].join(' / ')}`);
        if (typeof prop['maxLength'] === 'number') bits.push(`≤${prop['maxLength']} 字`);
        const description = typeof prop['description'] === 'string' ? `：${prop['description']}` : '';
        lines.push(`  - ${name}（${bits.join('，')}）${description}`);
      }
    }
    if (def.examples !== undefined && def.examples.length > 0) lines.push(`示例：${def.examples.join('；')}`);
    if (reason) lines.push(reason);
    if (def.agent === 'confirm') lines.push('权限：需要主人确认（当前不会直接执行）。');
    return { ok: true, summary: lines.join('\n') };
  }

  async run(rawName: string, rawArgs: unknown, ctx: CommandContext): Promise<CommandResult> {
    const id = this.normalizeName(rawName);
    const def = this.defs.get(id);
    if (def === undefined) {
      const reason = this.unavailable.get(id);
      if (reason) return {ok:false,summary:reason,errorCode:'command-disabled'};
      return { ok: false, summary: `没有这个指令 ${rawName}。先用 command({action:"list"}) 看可用指令。`, errorCode: 'unknown-command' };
    }
    if (def.agent === 'deny') {
      return { ok: false, summary: `这条指令不对她开放（人类专属）：${def.slash}`, errorCode: 'command-denied' };
    }
    if (def.agent === 'confirm') {
      return { ok: false, summary: `这条指令需要主人确认，当前不能直接执行：${def.slash}`, errorCode: 'command-needs-confirmation' };
    }
    const args = rawArgs === undefined || rawArgs === null
      ? {}
      : (typeof rawArgs === 'object' && rawArgs !== null && !Array.isArray(rawArgs) ? rawArgs as Record<string, unknown> : null);
    if (args === null) return { ok: false, summary: `${id} 的 args 必须是一个对象。`, errorCode: 'invalid-args' };
    try {
      validateCommandArgs(def, args);
      return await def.handler(args, ctx);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, summary: `指令 ${def.slash} 未执行：${message}`, errorCode: error instanceof CommandArgsError ? 'invalid-args' : 'command-failed' };
    }
  }
}

function describeEffect(effect: CommandEffect): string {
  switch (effect) {
    case 'read': return '只读';
    case 'reversible': return '可逆（可再改回来）';
    case 'context-mask': return '不可逆（只遮蔽上下文，原文保留在事件日志）';
    case 'destructive': return '有破坏性';
    case 'owner': return '仅主人可用';
  }
}

function describeTiming(timing: CommandTiming): string {
  switch (timing) {
    case 'immediate': return '立即';
    case 'turn-boundary': return '本轮结束后（安全边界）';
    case 'background': return '后台/下一拍';
  }
}
