import { spawn } from 'node:child_process';
import { closeSync, existsSync, openSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export function linuxRestartPlan(input: {
  configPath: string; dataDir: string; port: number; oldPid: number; host: string;
  moduleUrl?: string;
}): { worker: string; entry: string; args: string[]; cwd: string } {
  if (!isAbsolute(input.configPath) || !isAbsolute(input.dataDir)
      || !Number.isInteger(input.port) || input.port < 1 || input.port > 65535
      || !Number.isInteger(input.oldPid) || input.oldPid < 1) throw new Error('Invalid restart instance');
  const moduleUrl = input.moduleUrl ?? import.meta.url;
  const extension = moduleUrl.endsWith('.ts') ? '.ts' : '.js';
  const worker = fileURLToPath(new URL(`./restart-worker${extension}`, moduleUrl));
  const entry = fileURLToPath(new URL(`../main${extension}`, moduleUrl));
  return {
    worker, entry, cwd: dirname(input.configPath),
    args: ['--old-pid', String(input.oldPid), '--root', dirname(input.configPath),
      '--node', process.execPath, '--entry', entry, '--trace', join(input.dataDir, 'restart-trace.log'),
      '--out', join(input.dataDir, 'restart-backend.log'), '--data-dir', input.dataDir,
      '--host', input.host, '--port', String(input.port), '--preserve-instance', '--config-file', input.configPath],
  };
}

/** Service managers own their restart lifecycle; a desktop worker must not bypass one. */
export function linuxManagedService(cgroup: string): boolean {
  return cgroup.split('\n').some(line => /\/[^/]+\.service$/.test(line.trim()));
}

/** Start and acknowledge a detached worker, while the current backend is still healthy. */
export async function launchLinuxRestart(plan: ReturnType<typeof linuxRestartPlan>, dataDir: string): Promise<number> {
  for (const path of [plan.worker, plan.entry]) if (!existsSync(path)) throw new Error(`Restart file missing: ${path}`);
  const fd = openSync(join(dataDir, 'restart-worker.log'), 'a', 0o600);
  try {
    // The type-stripping flag is only needed when developing directly from TS sources.
    const args = [...(plan.worker.endsWith('.ts') ? ['--experimental-strip-types'] : []), plan.worker, ...plan.args];
    const child = spawn(process.execPath, args, {
      detached: true, cwd: plan.cwd, stdio: ['ignore', fd, fd, 'ipc'], windowsHide: true,
      env: { ...process.env },
    });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { child.kill('SIGTERM'); reject(new Error('Restart worker did not acknowledge startup')); }, 5000);
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('exit', () => { clearTimeout(timer); reject(new Error('Restart worker exited before acknowledging startup')); });
      child.once('message', message => {
        if (message === null || typeof message !== 'object' || !('type' in message)
            || message.type !== 'irmia-restart-ready' || !('pid' in message) || message.pid !== child.pid) return;
        clearTimeout(timer);
        resolve();
      });
    });
    child.disconnect();
    child.unref();
    return child.pid!;
  } finally {
    closeSync(fd);
  }
}
