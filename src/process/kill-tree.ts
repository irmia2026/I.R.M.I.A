/**
 * Irmia Agent — 杀掉一整棵子进程树（design §4.19 的"超时即杀"与关机序列共用）
 *
 * 为什么不只是 `child.kill()`：Windows 上 `child.kill('SIGTERM')` 长期不生效
 * （Node 只为 `SIGKILL`/`SIGTERM` 做终止，但对**不响应信号的进程**毫无办法），
 * 而钩子与 MCP server 这两类外部进程都可能自己再拉子进程——
 * 只杀父进程会留下一串谁都管不到的孤儿进程。
 *
 * 三处调用点（钩子执行器、MCP 客户端池、GUI 的 MCP 测试连接）都要同一条纪律：
 * **先直接杀，Windows 上再用 `taskkill /T /F` 兜底**。两份实现迟早会漂移，
 * 所以只有这一个定义点（v28 记过一次同类教训：同一件事写两遍，总有一遍会过期）。
 *
 * 本模块零外部依赖，只用 node: 标准库。
 */

import { spawn, type ChildProcess } from 'node:child_process';

/** 进程树终止的结果：给调用方判定用（`taskkill` 不可用时仍会尝试直接 kill） */
export interface KillTreeOutcome {
  /** 是否走到过 `taskkill /T /F`（Windows 上才有） */
  usedTaskkill: boolean;
  /** `taskkill` 的退出码；异步发起尚未结束或没跑过则为 null */
  taskkillCode: number | null;
}

const DEFAULT_TASKKILL_TIMEOUT_MS = 2_000;

function fallbackKillChild(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill('SIGKILL');
  } catch {
    // 已经退出
  }
}

function spawnWindowsTaskkill(
  child: ChildProcess,
  pid: number,
  options: { forceTree?: boolean; timeoutMs?: number },
): Promise<number | null> {
  const timeoutMs = Math.max(100, Math.trunc(options.timeoutMs ?? DEFAULT_TASKKILL_TIMEOUT_MS));
  return new Promise<number | null>((resolve) => {
    let settled = false;
    let killer: ChildProcess | null = null;
    const finish = (code: number | null, failed: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (failed || options.forceTree !== true || code !== 0) {
        fallbackKillChild(child);
      }
      resolve(code);
    };

    const timer = setTimeout(() => {
      try {
        killer?.kill('SIGKILL');
      } catch {
        // 忽略超时清理异常
      }
      finish(null, true);
    }, timeoutMs);
    timer.unref?.();

    try {
      killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.unref?.();
      killer.once('error', () => {
        finish(null, true);
      });
      killer.once('close', (code) => {
        finish(code ?? null, false);
      });
    } catch {
      finish(null, true);
    }
  });
}

/**
 * 杀掉 `child` 及其子孙进程。**永不抛、永不阻塞事件循环**：
 * Windows 上异步拉起 `taskkill /T /F`（避免 `spawnSync` 同步卡住主循环最多 2s），
 * 失败或超时自动回落 `child.kill('SIGKILL')`。
 */
export function killProcessTree(child: ChildProcess, options: { forceTree?: boolean; timeoutMs?: number } = {}): KillTreeOutcome {
  const pid = child.pid;
  if (process.platform === 'win32' && pid !== undefined) {
    void spawnWindowsTaskkill(child, pid, options);
    return { usedTaskkill: true, taskkillCode: null };
  }

  fallbackKillChild(child);
  return { usedTaskkill: false, taskkillCode: null };
}

/**
 * 异步等待进程树终止完成（供 async 关停路径按需 await，同样永不抛、不阻塞事件循环）。
 */
export async function killProcessTreeAsync(
  child: ChildProcess,
  options: { forceTree?: boolean; timeoutMs?: number } = {},
): Promise<KillTreeOutcome> {
  const pid = child.pid;
  if (process.platform === 'win32' && pid !== undefined) {
    const taskkillCode = await spawnWindowsTaskkill(child, pid, options);
    return { usedTaskkill: true, taskkillCode };
  }

  fallbackKillChild(child);
  return { usedTaskkill: false, taskkillCode: null };
}
