/** Full owned-worker/tool-handler comparison, frozen baseline versus working tree. No LLM. */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { ComputerSession } from '../src/computer/session.ts';
import { DEFAULT_COMPUTER_CONFIG } from '../src/computer/config.ts';
import { createComputerTools } from '../src/computer/tools.ts';
import { tempDirSync } from '../test/helpers/temp-dirs.ts';
import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';

const [baselinePath, outputArg] = process.argv.slice(2);
if (process.platform !== 'win32' || !baselinePath) throw new Error('Windows and a frozen baseline directory required');
const baseline = {
  ...await import(pathToFileURL(join(resolve(baselinePath), 'src/computer/session.ts')).href),
  ...await import(pathToFileURL(join(resolve(baselinePath), 'src/computer/config.ts')).href),
  ...await import(pathToFileURL(join(resolve(baselinePath), 'src/computer/tools.ts')).href),
};
const current = { ComputerSession, DEFAULT_COMPUTER_CONFIG, createComputerTools };
const output = resolve(outputArg ?? '_research/cu-bench/pipeline-optimization-2026-11-20.json');
const samples: any[] = [];
const resources: any[] = [];
const sourceHashes: Record<string, string> = {};
function fingerprint(root: string) {
  for (const file of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!file.isFile() || !/\.(py|ts)$/u.test(file.name)) continue;
    const path = join(file.parentPath, file.name);
    sourceHashes[path] = createHash('sha256').update(readFileSync(path)).digest('hex');
  }
}
fingerprint('src/computer'); fingerprint(join(resolve(baselinePath), 'src/computer'));
const conditions = { fixture: '960x540 owned WinForms window', samplesPerCase: 10, rounds: 2,
  order: ['baseline,current', 'current,baseline'], warmupPerCasePerRound: 1,
  includes: 'tool handler, RPC, worker, target/focus checks, requested evidence and image persistence',
  excludes: 'LLM, network, cold startup, per-case preparation and independent state verification' };
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
for (let round = 0; round < 2; round++) for (const name of round ? ['current', 'baseline'] : ['baseline', 'current']) {
  const implementation = name === 'baseline' ? baseline : current;
  const root = tempDirSync('irmia-pipeline-profile-');
  const statePath = join(root, 'state.json'), title = `IRMIA pipeline ${process.pid}-${round}-${name}`;
  const fixture = spawn('pwsh.exe', ['-NoProfile', '-STA', '-File', fileURLToPath(new URL('../test/fixtures/computer-target.ps1', import.meta.url)), '-TargetTitle', title, '-StatePath', statePath], { windowsHide: true, stdio: 'ignore' });
  const session = new implementation.ComputerSession(root, { ...implementation.DEFAULT_COMPUTER_CONFIG, enabled: true, pythonPath: 'python' });
  const tools = implementation.createComputerTools(session, () => true);
  let sequence = 0;
  async function call(name: string, args: any): Promise<any> {
    const result = await tools.find((t: any) => t.name === name).handler(args, {
      callId: String(++sequence), turn: 1, step: sequence, workspaceRoot: join(root, 'workspace'), signal: AbortSignal.timeout(15_000),
    });
    assert.notEqual(result.isError, true, result.content);
    return JSON.parse(result.content);
  }
  async function state() {
    for (let i = 0; i < 20; i++) {
      try { return JSON.parse(readFileSync(statePath, 'utf8')); } catch { await delay(10); }
    }
    throw new Error('Fixture state unavailable');
  }
  async function confirm(key: string, expected: unknown) {
    for (let i = 0; i < 30; i++) { if ((await state())[key] === expected) return; await delay(10); }
    assert.equal((await state())[key], expected);
  }
  try {
    for (let i = 0; i < 100 && !existsSync(statePath); i++) await delay(50);
    assert.ok(existsSync(statePath));
    for (const kind of ['keys', 'keys_image', 'click_element', 'click_image_point', 'click_point_image', 'set_value', 'screen', 'look']) {
      const seen = await call('computer_read', { what: 'look', window: title, image: false, details: true, limit: 100, focus: 'always' });
      const canvas = seen.elements.find((e: any) => e.name === 'Canvas target');
      const editor = seen.elements.find((e: any) => e.name === 'Fixture editor');
      assert.ok(canvas && editor, JSON.stringify(seen));
      await call('computer_act', { action: 'finish_edit', method: 'focus', return_to: canvas.id });
      for (let i = -1; i < 5; i++) {
        let args: any, tool = 'computer_act';
        if (kind === 'keys' || kind === 'keys_image') args = { action: 'keys', keys: 'v', screenshot: kind.endsWith('_image'), observation: 'screen' };
        else if (kind === 'click_element') args = { action: 'click', element: canvas.id };
        else if (kind.startsWith('click_')) {
          const frame = await call('computer_read', { what: 'screen', details: true });
          const [left, top, right, bottom] = frame.window_rect, [width, height] = frame.image_size;
          args = { action: 'click', image_id: frame.image_id, x: Math.round((canvas.x - left) * width / (right - left)), y: Math.round((canvas.y - top) * height / (bottom - top)), screenshot: kind === 'click_point_image', observation: 'screen' };
        } else if (kind === 'set_value') args = { action: 'set_value', element: editor.id, text: `value-${name}-${round}-${i}`, confirm_overwrite: true };
        else { tool = 'computer_read'; args = { what: kind, view: 'raw', source: 'uia' }; }
        args.details = true;
        const before = await state(), started = performance.now();
        const result = await call(tool, args), wallMs = performance.now() - started;
        if (kind.startsWith('click_')) await confirm('clicks', before.clicks + 1);
        if (kind.startsWith('keys')) await confirm('shortcut', before.shortcut + 1);
        if (kind === 'set_value') await confirm('value', args.text);
        if (i >= 0) samples.push({ name, round, kind, wallMs, workerMs: result.elapsed_ms, timings: result.timings ?? {}, verified: true });
      }
      console.log(JSON.stringify({ progress: name, round, kind }));
    }
    const status = (await session.request('control', { action: 'status' }, AbortSignal.timeout(5000))).result;
    const pid = (session as any).child.pid;
    const script = `Add-Type 'using System; using System.Runtime.InteropServices; public class CuaResource { [DllImport("user32.dll")] public static extern uint GetGuiResources(IntPtr process, uint flags); }'; $taskProcess=Get-Process -Id ${pid}; @{privateMiB=[math]::Round($taskProcess.PrivateMemorySize64/1MB,2); workingMiB=[math]::Round($taskProcess.WorkingSet64/1MB,2); gdi=[CuaResource]::GetGuiResources($taskProcess.Handle,0); user=[CuaResource]::GetGuiResources($taskProcess.Handle,1)} | ConvertTo-Json -Compress`;
    const memory = spawnSync('pwsh.exe', ['-NoProfile', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
    assert.equal(memory.status, 0, memory.stderr);
    resources.push({ name, round, memory: JSON.parse(memory.stdout), overlay: { lastFrameMs: status.last_frame_ms, frameSize: status.frame_size } });
  } finally { await session.dispose(); fixture.kill(); }
}
const summary = [...new Set(samples.map(s => s.kind))].map(kind => {
  const side = (name: string) => {
    const rows = samples.filter(s => s.name === name && s.kind === kind);
    return { samples: rows.length, medianMs: median(rows.map(s => s.wallMs)), minMs: Math.min(...rows.map(s => s.wallMs)), maxMs: Math.max(...rows.map(s => s.wallMs)) };
  };
  const before = side('baseline'), after = side('current');
  return { kind, baseline: before, current: after, reductionPercent: (1 - after.medianMs / before.medianMs) * 100 };
});
mkdirSync(fileURLToPath(new URL('../_research/cu-bench/', import.meta.url)), { recursive: true });
writeFileSync(output, JSON.stringify({ conditions, sourceHashes, summary, samples, resources }, null, 2));
console.log(JSON.stringify(summary, null, 2));
