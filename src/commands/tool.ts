/**
 * `command` —— 统一框架指令的模型入口：list / help / run。
 *
 * 不把整份命令目录塞进 SELF_BRIEF 或拆成 N 件工具：清单由 registry 动态生成、按当前
 * 权限过滤（deny/confirm 不出现），参数细节只在 help 里按需取。PTC 以后复用同一 registry。
 */
import { argsRecord, errorResult, okResult, requiredString, type ToolDefinition } from '../tools/types.ts';
import type { CommandRegistry } from './registry.ts';

export const COMMAND_TOOL_DESCRIPTION =
  '框架内指令：action=list 看当前可用（分组+风险）；不猜命令名，help 看 name 用法；run 执行 name+args。'
  + '含 compact（主动交接，可写交接内容）/restart（重启实例）/reset/dream/status/session.*。';

export function createCommandTool(registry: CommandRegistry): ToolDefinition {
  return {
    name: 'command',
    description: COMMAND_TOOL_DESCRIPTION + (registry.get('session.members') ? ' 成员、通讯录、群管理、撤回：session.list 取 sid，session.show 查可用操作。' : ''),
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'help', 'run'], description: 'list 看清单 / help 看用法 / run 执行' },
        name: { type: 'string', description: 'help/run：命令 id 或斜杠形式，如 compact、session.block、/session block' },
        args: { type: 'object', description: 'run：命令参数对象（先 help 看参数）' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    executionMode: 'exclusive',
    // 命令含 session.block 等写操作；按 destructive 归类，避免在不受信任的群聊/外部轮里暴露。
    sideEffect: 'destructive',
    timeoutMs: 20_000,
    handler: async (rawArgs, ctx) => {
      try {
        const args = argsRecord(rawArgs, 'command');
        const action = requiredString(args, 'action', { maxLength: 16 });
        if (action === 'list') return okResult(registry.formatList());
        if (action === 'help') {
          const name = requiredString(args, 'name', { maxLength: 80 });
          const result = registry.formatHelp(name);
          return result.ok ? okResult(result.summary) : errorResult(result.summary, result.errorCode ?? 'unknown-command');
        }
        if (action === 'run') {
          const name = requiredString(args, 'name', { maxLength: 80 });
          const result = await registry.run(name, args['args'], {
            actor: 'agent',
            origin: 'tool:command',
            signal: ctx.signal,
            turn: ctx.turn,
            callId: ctx.callId,
          });
          return result.ok
            ? okResult(result.summary)
            : errorResult(result.summary, result.errorCode ?? 'command-failed');
        }
        return errorResult(`command 的 action 只能是 list / help / run，收到 ${JSON.stringify(action)}。`, 'E_INVALID_ARGS');
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error), 'E_INVALID_ARGS');
      }
    },
  };
}
