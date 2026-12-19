/**
 * PTC（Programmatic Tool Calling）本地桥——2026-12-16 v1.1。
 *
 * 定位：她在 `pwsh` 里已经能写任意脚本；PTC 不新增代码执行能力、不做沙箱，
 * 只是给脚本一个**只读、可审计、返回契约明确**的工具入口：
 *
 *   脚本 --HTTP(127.0.0.1, 一次性 token)--> 本次 pwsh 调用的 PTC 会话
 *        --> ctx.ptcExecute（executor 注入：可见性 / PreToolUse / Plan+authz / 超时）
 *        --> 第一版 6 件只读工具之一
 *
 * 关键约束：
 *   - 只在本机回环监听；token 只对本次 pwsh 调用有效，会话关闭即失效；
 *   - 嵌套调用不写 model 可见的 tool/call（那些是模型发出的调用）；只写 internal
 *     `ptc/call` / `ptc/result`，带 parentCallId；模型只看到父 pwsh 的最终 stdout；
 *   - 调用次数/并发/结果大小有上限；工具超时沿用原工具 timeoutMs；
 *   - 失败返回结构化 JSON envelope，不让脚本因 HTTP/解析错误直接崩。
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ToolContext } from './types.ts';
import type { ToolRegistry } from './registry.ts';
import {
  PTC_ALLOWED_TOOLS, PTC_GUIDE, PTC_MAX_CALLS, PTC_MAX_CONCURRENCY, PTC_MAX_RESULT_CHARS,
  PTC_PREVIEW_CHARS, PTC_TOOL_HINTS,
} from './ptc-policy.ts';

export type PtcEmit = (type: string, data: unknown, visibility?: 'internal' | 'model') => void;

export interface PtcRuntimeOptions {
  /** 惰性取注册表：catalog 装配时 registry 还没建好，真正调用时已有。 */
  registry: () => ToolRegistry | null;
  emit: PtcEmit;
  dataDir: string;
}

/** 一次 pwsh 调用对应的 PTC 会话租约。 */
export interface PtcLease {
  /** 注入给 python/node 子进程的环境变量（PATH 已含 wrapper 目录）。 */
  env: Record<string, string>;
  /** 注入到 pwsh 脚本开头的环境赋值 + `irmia-ptc` 函数定义。 */
  pwshPrefix: string;
  close(): Promise<void>;
}

export interface PtcRuntime {
  /** 为本次 pwsh 调用开一个桥；没有可用只读工具/没有执行口时返回 null。 */
  begin(ctx: ToolContext): Promise<PtcLease | null>;
}

const PTC_CLI_PATH = fileURLToPath(new URL('./ptc-cli.mjs', import.meta.url));
const PTC_BODY_LIMIT = 1_000_000;

function json(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  });
  res.end(text);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > PTC_BODY_LIMIT) {
        reject(new Error(`请求体超过 ${PTC_BODY_LIMIT} 字节上限`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function psQuote(text: string): string {
  return `'${text.replace(/'/g, "''")}'`;
}

function errorEnvelope(code: string, message: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { ok: false, error: { code, message }, ...extra };
}

/**
 * 建 PTC 运行时。真正开服务器是在每次 pwsh 调用开始时（begin），所以不会在启动时占端口。
 * 生产装配：`buildShellTools` 用 `options.ptcRegistry` + `options.emit` + dataDir 调它。
 */
export function createPtcRuntime(options: PtcRuntimeOptions): PtcRuntime {
  return {
    begin: async (ctx: ToolContext): Promise<PtcLease | null> => {
      const ptcExecute = ctx.ptcExecute;
      if (ptcExecute === undefined) return null;
      // 子代理有自己的 scoped registry；可用性必须按“执行这次调用的注册表”算，而不是宿主总表。
      const registry = ctx.registry ?? options.registry();
      if (registry === null) return null;
      const allowedNow = (): string[] => {
        const visible = new Set(registry.listForModel(ctx.modelVisibility ?? {}).map((spec) => spec.name));
        return PTC_ALLOWED_TOOLS.filter((name) => {
          const def = registry.get(name);
          return def !== null && def.sideEffect === 'none' && !registry.isDisabled(name) && visible.has(name);
        });
      };
      if (allowedNow().length === 0) return null;

      const token = randomBytes(24).toString('hex');
      const callIdPrefix = ctx.callId;
      let callCounter = 0;
      let active = 0;
      let closed = false;
      const waiters: Array<() => void> = [];
      const acquire = async (): Promise<void> => {
        while (active >= PTC_MAX_CONCURRENCY) {
          await new Promise<void>((resolve) => waiters.push(resolve));
        }
        active += 1;
      };
      const release = (): void => {
        active = Math.max(0, active - 1);
        const next = waiters.shift();
        if (next !== undefined) next();
      };

      const emitAudit = (type: string, data: unknown): void => {
        try { options.emit(type, data, 'internal'); } catch { /* 审计失败不打断脚本；宿主会自行报错 */ }
      };

      let server: Server;
      const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (url.pathname === '/health') {
          json(res, 200, { ok: true, pid: process.pid });
          return;
        }
        if (req.headers['x-irmia-ptc-token'] !== token) {
          json(res, 401, errorEnvelope('PTC_UNAUTHORIZED', 'PTC 令牌无效或已过期；本次 pwsh 调用的桥可能已关闭。'));
          return;
        }
        if (req.method === 'GET' && url.pathname === '/tools') {
          json(res, 200, {
            ok: true,
            tools: allowedNow().map((name) => ({
              name,
              summary: PTC_TOOL_HINTS[name as keyof typeof PTC_TOOL_HINTS].summary,
              sideEffect: 'none',
              callers: ['direct', 'programmatic'],
            })),
            guide: PTC_GUIDE,
          });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/describe') {
          const tool = (url.searchParams.get('tool') ?? '').trim();
          if (!(PTC_ALLOWED_TOOLS as readonly string[]).includes(tool)) {
            json(res, 404, errorEnvelope('PTC_TOOL_NOT_ALLOWED',
              `PTC 第一版只允许：${PTC_ALLOWED_TOOLS.join('、')}。`));
            return;
          }
          const def = registry.get(tool);
          if (def === null || !allowedNow().includes(tool)) {
            json(res, 404, errorEnvelope('PTC_TOOL_NOT_VISIBLE', `工具 ${tool} 当前不可用/不可见。`));
            return;
          }
          const hint = PTC_TOOL_HINTS[tool as keyof typeof PTC_TOOL_HINTS];
          json(res, 200, {
            ok: true,
            name: tool,
            summary: hint.summary,
            description: def.description,
            parameters: def.parameters,
            returns: hint.returns,
            examples: hint.examples,
            errors: hint.errors,
            limits: {
              maxCallsPerPwsh: PTC_MAX_CALLS,
              maxConcurrency: PTC_MAX_CONCURRENCY,
              maxResultChars: PTC_MAX_RESULT_CHARS,
              toolTimeoutMs: def.timeoutMs,
            },
            caller: ['direct', 'programmatic'],
          });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/call') {
          let body: Record<string, unknown>;
          try {
            const raw = await readBody(req);
            const parsed: unknown = JSON.parse(raw);
            if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
              throw new Error('body 必须是 JSON 对象');
            }
            body = parsed as Record<string, unknown>;
          } catch (err) {
            json(res, 400, errorEnvelope('PTC_BAD_REQUEST',
              `请求体不是合法 JSON 对象：${err instanceof Error ? err.message : String(err)}`));
            return;
          }
          const tool = typeof body['tool'] === 'string' ? body['tool'].trim() : '';
          if (tool === '') {
            json(res, 400, errorEnvelope('PTC_BAD_REQUEST', '缺少 tool。'));
            return;
          }
          let argsText: string;
          const rawArgs = body['arguments'];
          if (typeof rawArgs === 'string') argsText = rawArgs;
          else if (rawArgs === undefined) argsText = '{}';
          else argsText = JSON.stringify(rawArgs);
          let argsValue: unknown;
          try { argsValue = JSON.parse(argsText); } catch (err) {
            json(res, 400, errorEnvelope('PTC_INVALID_ARGUMENTS',
              `arguments 不是合法 JSON：${err instanceof Error ? err.message : String(err)}`, { tool }));
            return;
          }
          if (typeof argsValue !== 'object' || argsValue === null || Array.isArray(argsValue)) {
            json(res, 400, errorEnvelope('PTC_INVALID_ARGUMENTS', 'arguments 必须是 JSON 对象。', { tool }));
            return;
          }
          // 上限/白名单失败也尽量给审计留痕：先计数；不执行时写 error 结果。
          const index = ++callCounter;
          const callId = `${callIdPrefix}:ptc:${index}`;
          const startedAt = Date.now();
          const auditCall = (): void => {
            emitAudit('ptc/call', {
              turn: ctx.turn, step: ctx.step, parentCallId: ctx.callId,
              callId, tool, arguments: argsText,
            });
          };
          const reject = (code: string, message: string, status = 429): void => {
            auditCall();
            const durationMs = Date.now() - startedAt;
            emitAudit('ptc/result', {
              turn: ctx.turn, step: ctx.step, parentCallId: ctx.callId,
              callId, tool, status: 'denied', chars: 0, returnedChars: 0, truncated: false,
              preview: message.slice(0, PTC_PREVIEW_CHARS), durationMs,
              error: { message, code },
            });
            json(res, status, {
              ok: false, tool, callId, status: 'denied', isError: true,
              error: { code, message }, content: message,
              meta: { chars: 0, returnedChars: 0, truncated: false, durationMs },
            });
          };
          if (index > PTC_MAX_CALLS) {
            reject('PTC_CALL_LIMIT', `本次 pwsh 调用的 PTC 调用次数已达上限 ${PTC_MAX_CALLS}；未执行。`);
            return;
          }
          if (!(PTC_ALLOWED_TOOLS as readonly string[]).includes(tool)) {
            reject('PTC_TOOL_NOT_ALLOWED',
              `PTC 第一版只允许只读工具：${PTC_ALLOWED_TOOLS.join('、')}；${tool} 未执行。`, 403);
            return;
          }
          const toolDef = registry.get(tool);
          if (toolDef === null || toolDef.sideEffect !== 'none') {
            reject('PTC_TOOL_NOT_ALLOWED', `PTC 工具 ${tool} 当前不可用或不是只读工具，未执行。`, 403);
            return;
          }
          if (registry.isDisabled(tool)) {
            reject('PTC_TOOL_DISABLED', `工具 ${tool} 已被配置关闭，未执行。`, 403);
            return;
          }
          if (!allowedNow().includes(tool)) {
            reject('PTC_TOOL_NOT_VISIBLE', `工具 ${tool} 在当前轮次不可见，未执行。`, 403);
            return;
          }
          if (ctx.signal.aborted) {
            reject('PTC_ABORTED', '父 pwsh 调用已取消，PTC 调用未执行。', 499);
            return;
          }
          auditCall();
          await acquire();
          if (closed || ctx.signal.aborted) {
            release();
            const code = closed ? 'PTC_CLOSED' : 'PTC_ABORTED';
            const message = closed ? '父 pwsh 调用已结束，等待中的 PTC 调用未执行。' : '父 pwsh 调用已取消，PTC 调用未执行。';
            const durationMs = Date.now() - startedAt;
            emitAudit('ptc/result', {
              turn: ctx.turn, step: ctx.step, parentCallId: ctx.callId,
              callId, tool, status: 'aborted', chars: 0, returnedChars: 0, truncated: false,
              preview: message, durationMs, error: { message, code },
            });
            json(res, 499, {
              ok: false, tool, callId, status: 'aborted', isError: true,
              error: { code, message }, content: message,
              meta: { chars: 0, returnedChars: 0, truncated: false, durationMs },
            });
            return;
          }
          let result;
          try {
            result = await ptcExecute({ callId, name: tool, arguments: argsText });
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            result = {
              status: 'error' as const, content: `PTC 嵌套工具 ${tool} 执行异常：${message}`,
              isError: true, error: { message, code: 'PTC_EXECUTION_ERROR' }, durationMs: Date.now() - startedAt,
            };
          } finally {
            release();
          }
          const durationMs = result.durationMs ?? (Date.now() - startedAt);
          const rawContent = typeof result.content === 'string' ? result.content : String(result.content ?? '');
          const truncated = rawContent.length > PTC_MAX_RESULT_CHARS;
          const content = truncated
            ? `${rawContent.slice(0, PTC_MAX_RESULT_CHARS)}\n\n[PTC] 本次嵌套结果超过 ${PTC_MAX_RESULT_CHARS} 字符，已截断；请用 offset/limit 或更窄的查询继续。`
            : rawContent;
          emitAudit('ptc/result', {
            turn: ctx.turn, step: ctx.step, parentCallId: ctx.callId,
            callId, tool, status: result.status, chars: rawContent.length,
            returnedChars: content.length, truncated,
            preview: content.slice(0, PTC_PREVIEW_CHARS), durationMs,
            ...(result.error === undefined ? {} : { error: result.error }),
          });
          json(res, 200, {
            ok: result.isError !== true,
            tool, callId, status: result.status,
            ...(result.isError === true ? { isError: true } : {}),
            ...(result.error === undefined ? {} : { error: result.error }),
            content,
            meta: { chars: rawContent.length, returnedChars: content.length, truncated, durationMs },
          });
          return;
        }
        json(res, 404, errorEnvelope('PTC_NOT_FOUND', '未知的 PTC 路径；可用：GET /tools, GET /describe?tool=..., POST /call。'));
      };

      server = createServer((req, res) => {
        void handler(req, res).catch((err) => {
          try {
            json(res, 500, errorEnvelope('PTC_INTERNAL_ERROR', err instanceof Error ? err.message : String(err)));
          } catch { res.destroy(); }
        });
      });
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolve());
      });
      const address = server.address();
      if (address === null || typeof address === 'string') {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        throw new Error('PTC bridge 未能获得本机端口');
      }
      const url = `http://127.0.0.1:${address.port}`;

      // CLI 包装：PowerShell 用函数（参数传 JSON 更稳），python/node 用 PATH 上的 .cmd。
      const binDir = join(options.dataDir, 'ptc', 'bin');
      try {
        mkdirSync(binDir, { recursive: true });
        if (process.platform === 'win32') {
          writeFileSync(
            join(binDir, 'irmia-ptc.cmd'),
            `@echo off\r\n"${process.execPath}" "${PTC_CLI_PATH}" %*\r\n`,
            'utf8',
          );
        } else {
          const shim = join(binDir, 'irmia-ptc');
          writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${PTC_CLI_PATH}" "$@"\n`, 'utf8');
          chmodSync(shim, 0o755);
        }
      } catch (error) {
        await new Promise<void>((resolve) => {
          try { server.close(() => resolve()); server.closeAllConnections?.(); } catch { resolve(); }
        });
        throw error;
      }
      const pathWithBin = `${binDir}${delimiter}${process.env['PATH'] ?? process.env['Path'] ?? ''}`;
      const env: Record<string, string> = {
        IRMIA_PTC_URL: url,
        IRMIA_PTC_TOKEN: token,
        IRMIA_PTC_NODE: process.execPath,
        IRMIA_PTC_CLI: PTC_CLI_PATH,
        IRMIA_PTC_BIN: binDir,
        PATH: pathWithBin,
      };
      const pwshPrefix = [
        `$env:IRMIA_PTC_URL=${psQuote(url)}`,
        `$env:IRMIA_PTC_TOKEN=${psQuote(token)}`,
        `$env:IRMIA_PTC_NODE=${psQuote(process.execPath)}`,
        `$env:IRMIA_PTC_CLI=${psQuote(PTC_CLI_PATH)}`,
        `$env:IRMIA_PTC_BIN=${psQuote(binDir)}`,
        // 持久会话里每轮都会执行前缀：PATH 只在还没含这一档时前置，避免无限增长。
        `if (-not (($env:PATH -split [regex]::Escape([IO.Path]::PathSeparator)) -contains ${psQuote(binDir)})) `
          + `{ $env:PATH=${psQuote(binDir)} + [IO.Path]::PathSeparator + $env:PATH }`,
        `function irmia-ptc { & ${psQuote(process.execPath)} ${psQuote(PTC_CLI_PATH)} @args }`,
      ].join('; ');

      return {
        env,
        pwshPrefix,
        close: async (): Promise<void> => {
          closed = true;
          await new Promise<void>((resolve) => {
            try {
              server.close(() => resolve());
              // 进程内没有其他长连接；关闭监听后直接断开 keep-alive，避免 close 等待。
              server.closeAllConnections?.();
            } catch {
              resolve();
            }
          });
        },
      };
    },
  };
}
