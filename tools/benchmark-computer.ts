/** Local hot-engine timing on an owned fixture window. No LLM or external app data. */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import ts from 'typescript';
import { ComputerSession } from '../src/computer/session.ts';
import { DEFAULT_COMPUTER_CONFIG } from '../src/computer/config.ts';
import { tempDirSync } from '../test/helpers/temp-dirs.ts';

const [cooRoot, legacyRoot] = process.argv.slice(2);
if (process.platform !== 'win32' || !cooRoot) throw new Error('Windows required. Usage: node --experimental-strip-types tools/benchmark-computer.ts <Coopanion root> [deskhand-mcp root]');
const scratch = fileURLToPath(new URL('../_research/cu-bench/', import.meta.url));
if (!existsSync(join(scratch, 'node_modules', 'koffi'))) throw new Error('Install benchmark-only dependencies: npm install --prefix _research/cu-bench koffi@3.3.1 jpeg-js@0.4.4');
for (const name of ['win32', 'fail', 'image']) {
  const source = readFileSync(join(cooRoot, 'packages/cortico-world-desktop-pet/src/cua/engine', `${name}.ts`), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText.replaceAll('./fail.ts', './fail.mjs');
  writeFileSync(join(scratch, `${name}.mjs`), code);
}
const coo = await import(pathToFileURL(join(scratch, 'win32.mjs')).href);
const image = await import(pathToFileURL(join(scratch, 'image.mjs')).href);
const root = tempDirSync('irmia-cu-benchmark-');
const statePath = join(root, 'fixture.json');
const title = `Computer benchmark ${process.pid}-${Date.now()}`;
const fixture = spawn('pwsh.exe', ['-NoProfile', '-STA', '-File', fileURLToPath(new URL('../test/fixtures/computer-target.ps1', import.meta.url)), '-TargetTitle', title, '-StatePath', statePath], { windowsHide: true, stdio: 'ignore' });
const session = new ComputerSession(root, { ...DEFAULT_COMPUTER_CONFIG, enabled: true, pythonPath: 'python' });
const request = async (op: 'read' | 'act', args: Record<string, unknown>) => session.request(op, args, AbortSignal.timeout(15_000));
function stats(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return { samplesMs: values.map(n => Math.round(n)), medianMs: Math.round(sorted[Math.floor(sorted.length / 2)]!), minMs: Math.round(sorted[0]!), maxMs: Math.round(sorted.at(-1)!) };
}
async function measure(fn: () => Promise<void>, count = 5) {
  await fn();
  const times: number[] = [];
  for (let i = 0; i < count; i++) { const start = performance.now(); await fn(); times.push(performance.now() - start); }
  return stats(times);
}
try {
  for (let tries = 0; tries < 80 && !existsSync(statePath); tries++) await delay(50);
  if (!existsSync(statePath)) throw new Error('Fixture did not load');
  const windows = coo.windows();
  const target = windows.find((w: any) => w.title === title);
  if (!target) throw new Error('Owned window missing');
  const hwnd = parseInt(target.handle, 16);
  const cold = performance.now();
  let look = (await request('read', { what: 'look', hwnd, image: false, details: true })).result;
  const coldStartMs = Math.round(performance.now() - cold);
  let canvas = (look.elements as any[]).find(item => item.name === 'Canvas target');
  // Shown precedes the first completed accessibility layout on some WinForms runs.
  for (let attempt = 0; !canvas && attempt < 10; attempt++) {
    await delay(100);
    look = (await request('read', { what: 'look', hwnd, image: false, details: true, focus: 'always' })).result;
    canvas = (look.elements as any[]).find(item => item.name === 'Canvas target');
  }
  if (!canvas) throw new Error(JSON.stringify(look));
  await request('act', { action: 'finish_edit', method: 'focus', return_to: canvas.id });
  const nativeNoImage = await measure(async () => {
    const reply = await request('act', { action: 'keys', keys: 'f8' });
    if (!reply.result.ok) throw new Error(JSON.stringify(reply.result));
  });
  const nativePixelVerified = await measure(async () => {
    const reply = await request('act', { action: 'keys', keys: 'f8', verify: true });
    if (!reply.result.ok) throw new Error(JSON.stringify(reply.result));
  });
  const nativeWithImage = await measure(async () => {
    const reply = await request('act', { action: 'keys', keys: 'f8', screenshot: true, observation: 'screen' });
    if (!reply.result.ok || !reply.image) throw new Error(JSON.stringify(reply.result));
  });
  const workerPid = (session as unknown as { child: { pid: number } }).child.pid;
  const memory = spawnSync('pwsh.exe', ['-NoProfile', '-Command', `$p = Get-Process -Id ${workerPid}; @{workingSetMiB=[math]::Round($p.WorkingSet64/1MB,1);privateMiB=[math]::Round($p.PrivateMemorySize64/1MB,1)} | ConvertTo-Json -Compress`], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  if (memory.status !== 0) throw new Error(memory.stderr);
  const nativeWorkerMemoryMiB = JSON.parse(memory.stdout);
  const display = coo.displays().find((d: any) => d.primary);
  const rect = look.window_rect as number[];
  const sameWindow = { ...display, x: rect[0], y: rect[1], width: rect[2]! - rect[0]!, height: rect[3]! - rect[1]! };
  async function cooKey(wait: number, d?: any) {
    coo.chord([{ vk: 0x77, extended: false }]);
    await delay(wait);
    if (d) {
      const capture = coo.capture(d);
      const fit = image.fit(capture.width, capture.height, 1280, 800);
      const rgba = image.downscale(capture.bgra, capture.width, capture.height, fit);
      const cursor = coo.cursor();
      image.drawCursor(rgba, fit.width, fit.height, (cursor.x - d.x) * fit.scale, (cursor.y - d.y) * fit.scale);
      image.encodeJpeg(rgba, fit.width, fit.height, 75);
    }
  }
  const cooNoImage = await measure(() => cooKey(500));
  const cooDisplayImage = await measure(() => cooKey(500, display));
  const cooSameWindowSameWait = await measure(() => cooKey(150, sameWindow));
  const oldCode = `import sys,json,time,asyncio\nsys.path.insert(0,sys.argv[1])\nfrom deskhand_mcp import tools\nfrom deskhand_mcp.engine import desktop,overlay,scene\noverlay._instance=overlay.AgentOverlay()\ntools.setup({'ocr_enabled':False})\nasync def main():\n await tools.look(hwnd=int(sys.argv[2]),image=False,source='uia',use_ocr=False,use_cv=False)\n times=[]\n for i in range(6):\n  t=time.perf_counter();r=await tools.press_key(['f8']);elapsed=(time.perf_counter()-t)*1000\n  if not r.get('ok'): raise RuntimeError(str(r))\n  if i: times.append(elapsed)\n print(json.dumps(times))\n scene.clear();overlay._instance.close();desktop.shutdown()\nasyncio.run(main())\n`;
  let legacyNoImage = null;
  if (legacyRoot) {
    const old = spawnSync('python', ['-B', '-c', oldCode, legacyRoot, String(hwnd)], { encoding: 'utf8', timeout: 30_000, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
    if (old.status !== 0) throw new Error(old.stderr || old.stdout);
    legacyNoImage = stats(JSON.parse(old.stdout.trim().split('\n').at(-1)!));
  }
  console.log(JSON.stringify({ conditions: { samples: 5, key: 'F8', excludesLLMAndNetwork: true,
    coldStartMs, display, window: sameWindow, cooDefaultWaitMs: 500, nativeDefaultWaitMs: 150,
    nativeImage: 'owned window, raw JPEG 80', cooImage: 'full display, JPEG 75', legacyOcrDiff: false },
    nativeWorkerMemoryMiB, nativeNoImage, nativeWithImage, nativePixelVerified, legacyNoImage, cooNoImage, cooDisplayImage, cooSameWindowSameWait }, null, 2));
} finally { await session.dispose(); fixture.kill(); }
