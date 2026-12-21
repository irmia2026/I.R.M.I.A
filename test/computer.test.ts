import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { ComputerExtension } from '../src/computer/extension.ts';
import { DEFAULT_COMPUTER_CONFIG } from '../src/computer/config.ts';
import { ComputerSession } from '../src/computer/session.ts';
import { createComputerTools } from '../src/computer/tools.ts';
import { normalizeComputerCoordinates, prepareComputerArgs } from '../src/computer/tools.ts';
import { migrateLegacyComputerConfig, migrateLegacyComputerFile } from '../src/computer/migration.ts';
import { ToolRegistry } from '../src/tools/registry.ts';
import { defaultConfig, loadConfig } from '../src/config/config.ts';
import { groupIdOfTool, groupsForTools } from '../src/tools/groups.ts';
import { tempDirSync } from './helpers/temp-dirs.ts';

const python = process.platform === 'win32' ? 'python' : 'python3';

test('computer extension: disabled means no worker or files; enable registers native tools and preserves switches', async () => {
  const root = tempDirSync('irmia-computer-');
  const extension = new ComputerExtension(root, DEFAULT_COMPUTER_CONFIG);
  const registry = new ToolRegistry(); extension.bind(registry);
  try {
    assert.equal(registry.size, 0);
    assert.equal(existsSync(join(root, 'workspace')), false);
    await extension.configure({ ...DEFAULT_COMPUTER_CONFIG, enabled: true }, () => ['computer_act']);
    assert.deepEqual(registry.names(), ['computer_read', 'computer_act']);
    assert.equal(registry.isDisabled('computer_act'), true);
    assert.equal(extension.status().enabledToolCount, 1);
    assert.deepEqual(extension.status().toolStates, [
      { name: 'computer_read', enabled: true },
      { name: 'computer_act', enabled: false },
    ]);
    assert.equal(extension.status().running, false);
    assert.equal(groupIdOfTool('computer_read'), 'official:computer');
    assert.equal(groupsForTools(registry.names())[0]!.label, '计算机操作');
    assert.equal(existsSync(join(root, 'workspace')), false);
    await extension.configure(DEFAULT_COMPUTER_CONFIG, () => []);
    assert.equal(registry.size, 0);
    assert.equal(extension.status().enabledToolCount, 0);
    assert.ok((extension.status().toolStates as { enabled: boolean }[]).every(tool => !tool.enabled));
  } finally { await extension.dispose(); }
});

test('computer config roundtrips and rejects invalid limits', async () => {
  const root = tempDirSync('irmia-computer-config-');
  const config = defaultConfig(root);
  assert.equal(config.tools.computer?.enabled, false);
  writeFileSync(join(root, 'config.json'), JSON.stringify(config));
  assert.deepEqual((await loadConfig(root)).config.tools.computer, DEFAULT_COMPUTER_CONFIG);
  writeFileSync(join(root, 'config.json'), JSON.stringify({ ...config, tools: { ...config.tools, computer: { maxImageSize: 99999 } } }));
  await assert.rejects(loadConfig(root));
});

test('computer_act 接管 control 动作：status/release/close 不启动引擎，resume 被拒', async () => {
  const root = tempDirSync('irmia-computer-control-');
  const session = new ComputerSession(root, { ...DEFAULT_COMPUTER_CONFIG, enabled: true, pythonPath: python }, {
    platform: 'win32', workerPath: fakeWorker(root),
  });
  try {
    const act = createComputerTools(session).find(tool => tool.name === 'computer_act')!;
    const ctx = { callId: 'control', turn: 1, step: 1, signal: new AbortController().signal, workspaceRoot: root };
    for (const action of ['status', 'release', 'close']) {
      const result = await act.handler({ action }, ctx);
      assert.equal(result.isError, undefined, `${action}: ${result.content}`);
      assert.equal(JSON.parse(result.content).running, false, `${action} 不该启动引擎`);
    }
    const resume = await act.handler({ action: 'resume' }, ctx);
    assert.equal(resume.isError, true, '用户物理 Esc 暂停后，工具不能自行恢复');
    assert.match(resume.content, /恢复|Esc/u);
  } finally { await session.dispose(); }
});

test('legacy migration preserves the enabled choice, unrelated MCPs and explicit native preferences', () => {
  const old = { tools: { disabled: ['mcp__deskhand__type_text'] }, mcp: { servers: [
    { name: 'deskhand', command: 'C:/Python/python.exe', args: ['-m', 'deskhand_mcp.server'], disabled: false },
    { name: 'other', command: 'other' }, { name: 'deskhand', command: 'unrelated-custom-server' },
  ] } };
  const result = migrateLegacyComputerConfig(old);
  assert.equal(result.changed, true);
  const native = (result.doc.tools as any).computer;
  assert.equal(native.enabled, true);
  assert.equal(native.pythonPath, 'C:/Python/python.exe');
  assert.ok((result.doc.tools as any).disabled.includes('computer_act'));
  assert.equal((result.doc.mcp as any).servers.length, 2);
  assert.equal(old.mcp.servers.length, 3);
  assert.equal(migrateLegacyComputerConfig(result.doc).changed, false);
  const explicit = migrateLegacyComputerConfig({ ...old, tools: { computer: { ...DEFAULT_COMPUTER_CONFIG, enabled: false } } });
  assert.equal((explicit.doc.tools as any).computer.enabled, false);
  const renamed = migrateLegacyComputerConfig({ tools: { disabled: ['mcp__my-desktop__click'] },
    mcp: { servers: [{ name: 'my-desktop', command: 'python', args: ['-m', 'deskhand_mcp.server'] }] } });
  assert.equal((renamed.doc.mcp as any).servers.length, 0);
  assert.ok((renamed.doc.tools as any).disabled.includes('computer_act'));
});

test('disk migration keeps a private original backup and is idempotent', async () => {
  const root = tempDirSync('irmia-computer-migration-');
  const path = join(root, 'config.json');
  const original = JSON.stringify({ mcp: { servers: [{ name: 'deskhand', command: 'deskhand-mcp', disabled: true }] } });
  writeFileSync(path, original);
  assert.equal(await migrateLegacyComputerFile(path), true);
  assert.equal(readFileSync(`${path}.before-computer-extension.bak`, 'utf8'), original);
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).tools.computer.enabled, false);
  assert.equal(await migrateLegacyComputerFile(path), false);
  assert.equal(await migrateLegacyComputerFile(join(root, 'missing.json')), false);
});

function fakeWorker(root: string): string {
  const file = join(root, 'worker.py');
  writeFileSync(file, `import sys,json,time\nprint(json.dumps({'ready':{'supported':True,'missing':[]}}),flush=True)\nfor line in sys.stdin.buffer:\n r=json.loads(line)\n if r.get('op') in ('shutdown','cancel'): break\n if r.get('args',{}).get('slow'): time.sleep(5)\n print(json.dumps({'id':r['id'],'result':{'ok':True,'args':r.get('args'), 'paused':r.get('args',{}).get('pause',False)}}),flush=True)\n`);
  return file;
}

test('native worker protocol handles requests and releases its process on close', async () => {
  const root = tempDirSync('irmia-computer-rpc-');
  const session = new ComputerSession(root, { ...DEFAULT_COMPUTER_CONFIG, enabled: true, pythonPath: python }, { platform: 'win32', workerPath: fakeWorker(root) });
  try {
    const reply = await session.request('read', { what: 'windows' }, AbortSignal.timeout(10_000));
    assert.deepEqual(reply.result.args, { what: 'windows' });
    assert.equal(session.status().running, true);
    await session.close();
    assert.equal(session.status().running, false);
    assert.equal(session.status().lastError, '');
  } finally { await session.dispose(); }
});

test('cancelling an in-flight native action stops the owned worker and does not replay it', async () => {
  const root = tempDirSync('irmia-computer-cancel-');
  const session = new ComputerSession(root, { ...DEFAULT_COMPUTER_CONFIG, enabled: true, pythonPath: python }, { platform: 'win32', workerPath: fakeWorker(root) });
  try {
    await session.request('read', {}, AbortSignal.timeout(10_000));
    const abort = new AbortController();
    const request = session.request('act', { slow: true }, abort.signal);
    setTimeout(() => abort.abort(), 40);
    await assert.rejects(request, /取消/u);
    await session.close();
    assert.equal(session.status().running, false);
    assert.equal(session.status().paused, false);
  } finally { await session.dispose(); }
});

test('an unconfirmed input release pauses and closes the worker with a visible error', async () => {
  const root = tempDirSync('irmia-computer-release-failure-');
  const worker = join(root, 'worker.py');
  writeFileSync(worker, [
    'import sys,json',
    "print(json.dumps({'ready':{'supported':True,'missing':[]}}),flush=True)",
    'for line in sys.stdin:',
    ' r=json.loads(line)',
    " if r.get('op') in ('shutdown','cancel'): break",
    " result={'ok':False,'errors':['input rejected']} if r.get('args',{}).get('action')=='release' else {'ok':True}",
    " print(json.dumps({'id':r['id'],'result':result}),flush=True)",
  ].join('\n'));
  const session = new ComputerSession(root, { ...DEFAULT_COMPUTER_CONFIG, enabled: true, pythonPath: python }, { platform: 'win32', workerPath: worker });
  try {
    await session.request('read', { what: 'windows' }, AbortSignal.timeout(10_000));
    await session.release(1);
    assert.equal(session.status().running, false);
    assert.equal(session.status().paused, true);
    assert.match(String(session.status().lastError), /释放未能确认/u);
  } finally { await session.dispose(); }
});

test('oversized arguments and unsupported platforms cannot start a worker', async () => {
  const root = tempDirSync('irmia-computer-limits-');
  const session = new ComputerSession(root, { ...DEFAULT_COMPUTER_CONFIG, enabled: true }, { platform: 'freebsd' });
  try {
    await assert.rejects(session.request('act', { text: 'x'.repeat(140_000) }, AbortSignal.timeout(500)), /容量/u);
    await assert.rejects(session.request('read', {}, AbortSignal.timeout(500)), /不支持/u);
    assert.equal(session.status().running, false);
    const act = createComputerTools(session).find(tool => tool.name === 'computer_act')!;
    const result = await act.handler({ action: 'resume' }, { callId: 'guard', turn: 1, step: 1, signal: new AbortController().signal, workspaceRoot: root });
    assert.equal(result.isError, true, 'the model cannot override a physical user pause');
  } finally { await session.dispose(); }
});

test('cancelling runtime resolution returns immediately and prevents a late worker', async () => {
  const root = tempDirSync('irmia-computer-start-cancel-');
  let resolvePython: (path: string) => void = () => undefined;
  const resolved = new Promise<string>(resolve => { resolvePython = resolve; });
  const session = new ComputerSession(root, { ...DEFAULT_COMPUTER_CONFIG, enabled: true }, {
    platform: 'win32', workerPath: fakeWorker(root), resolvePython: () => resolved,
  });
  try {
    const abort = new AbortController();
    const request = session.request('read', {}, abort.signal);
    abort.abort();
    await assert.rejects(request, /取消/u);
    resolvePython(python);
    await session.exclusive(async () => undefined);
    assert.equal(session.status().running, false);
  } finally { resolvePython(python); await session.dispose(); }
});

test('Python focus and coordinate contracts', () => {
  const path = fileURLToPath(new URL('./computer-focus.test.py', import.meta.url));
  const result = spawnSync(python, ['-B', path], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test('computer text chunks preserve graphemes, combining characters and line boundaries', () => {
  const text = '👨‍👩‍👧‍👦'.repeat(4) + 'e\u0301中文\r\n下一行\t尾';
  const prepared = prepareComputerArgs({ action: 'type', text });
  const chunks = prepared.__text_chunks as string[];
  assert.equal(chunks.join(''), text);
  assert.equal(prepared.text, undefined);
  const boundaries = new Set([0, ...Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text), x => x.index + x.segment.length)]);
  let offset = 0;
  for (const chunk of chunks) { offset += chunk.length; assert.ok(boundaries.has(offset)); }
  assert.equal((prepareComputerArgs({ steps: [{ action: 'type', text }] }).steps as any[])[0].text, undefined);
});

test('exact Unicode entry preserves raw codepoints and literal text; invalid batch payloads fail before dispatch', () => {
  const text = 'Cafe\u0301👨‍👩‍👧‍👦';
  const codepoints = [...text].map(character => character.codePointAt(0)!);
  assert.equal((prepareComputerArgs({ action: 'type', codepoints }).__text_chunks as string[]).join(''), text);
  for (const action of ['set_value', 'append']) {
    const prepared = prepareComputerArgs({ action, codepoints });
    assert.equal(prepared.text, text);
    assert.equal(prepared.codepoints, undefined);
  }
  const literal = String.raw`Cafe\u0301 &#769;`;
  assert.equal((prepareComputerArgs({ action: 'type', text: literal }).__text_chunks as string[]).join(''), literal);
  assert.equal(prepareComputerArgs({ action: 'append', text: '\u0301', separator: '' }).separator, '');
  for (const points of [[], [0xd800], [0xdfff], [-1], [0x110000], [1.5], ['101'], [null], Array(20_001).fill(65)]) {
    assert.throws(() => prepareComputerArgs({ steps: [{ action: 'click', element: 'e1' }, { action: 'type', codepoints: points }] }), /Unicode/u);
  }
  assert.throws(() => prepareComputerArgs({ action: 'type', codepoints, text }), /不能同时/u);
  assert.throws(() => prepareComputerArgs({ action: 'keys', codepoints }), /仅用于/u);
  assert.throws(() => prepareComputerArgs({ action: 'type', codepoints: Array(20_000).fill(0x1f600) }), /20000/u);
  assert.throws(() => prepareComputerArgs({ action: 'append', text: 'a', separator: false }), /仅用于 append/u);
  assert.throws(() => prepareComputerArgs({ action: 'type', text: 'a', separator: '' }), /仅用于 append/u);
});

test('semantic writes retain the worker Unicode scalar limit while physical typing retains its existing limit', () => {
  const text = '😀'.repeat(15_000);
  for (const action of ['set_value', 'append']) {
    assert.equal(prepareComputerArgs({ action, text }).text, text);
    assert.equal(prepareComputerArgs({ action, codepoints: Array(20_000).fill(0x1f600) }).text, '😀'.repeat(20_000));
    assert.throws(() => prepareComputerArgs({ action, text: '😀'.repeat(20_001) }), /20000/u);
  }
  assert.throws(() => prepareComputerArgs({ action: 'type', text }), /20000/u);
});

test('coordinate units must be explicit and batches inherit a single image mapping before dispatch', () => {
  for (const args of [{ action: 'move', x: 10, y: 20 }, { what: 'value', x: 10, y: 20 },
    { action: 'drag_path', points: [[10, 20], [30, 40]] },
    { steps: [{ action: 'key_down', keys: 'shift' }, { action: 'move', x: 10, y: 20 }] }]) {
    assert.throws(() => prepareComputerArgs(args), /image_id/u);
  }
  const steps = [{ action: 'key_down', keys: 'shift' }, { action: 'mouse_down', x: 10, y: 20 },
    { action: 'move', x: 30, y: 20 }, { action: 'drag_path', points: [[10, 20], [30, 40]] },
    { action: 'scroll', x: 30, y: 20, direction: 'down' }, { action: 'key_up', keys: 'shift' }];
  const image = prepareComputerArgs({ image_id: 'g1v1', steps }).steps as any[];
  assert.equal(image[0].image_id, undefined);
  for (const step of image.slice(1, -1)) assert.equal(step.image_id, 'g1v1');
  const screen = prepareComputerArgs({ coordinate_space: 'screen', steps }).steps as any[];
  for (const step of screen) {
    assert.equal(step.coordinate_space, undefined);
    assert.equal(step.image_id, undefined);
  }
  const mixed = prepareComputerArgs({ image_id: 'g1v1', steps: [
    { action: 'move', x: 10, y: 20, coordinate_space: 'screen' },
    { action: 'move', x: 30, y: 40, image_id: 'g1v2' },
  ] }).steps as any[];
  assert.equal(mixed[0].image_id, undefined);
  assert.equal(mixed[1].image_id, 'g1v2');
  assert.equal((prepareComputerArgs({ coordinate_space: 'screen', steps: [
    { action: 'move', x: 10, y: 20, coordinate_space: 'image', image_id: 'g1v2' },
  ] }).steps as any[])[0].image_id, 'g1v2');
  assert.throws(() => prepareComputerArgs({ coordinate_space: 'screen', steps: [
    { action: 'move', x: 10, y: 20, coordinate_space: 'image' },
  ] }), /image_id/u);
  for (const what of ['value', 'selection', 'document']) {
    assert.equal(normalizeComputerCoordinates({ what, x: 10, y: 20, image_id: 'g1v1' }).image_id, 'g1v1');
    assert.equal(normalizeComputerCoordinates({ what, x: 10, y: 20, coordinate_space: 'screen' }).coordinate_space, undefined);
  }
  assert.throws(() => prepareComputerArgs({ action: 'move', x: 1, y: 2, coordinate_space: 'screen', image_id: 'g1' }), /screen/u);
  assert.throws(() => prepareComputerArgs({ steps: [{ steps: [{ action: 'key_down', keys: 'shift' }] }] }), /嵌套/u);
  assert.throws(() => prepareComputerArgs({ steps: Array(9).fill({ action: 'mouse_up' }) }), /1–8/u);
  assert.throws(() => prepareComputerArgs({ action: 'move', x: 1, y: 2, coordinate_space: 'imaginary' }), /image 或 screen/u);
});

test('invalid coordinate batches never reach the worker or hold their first key', async () => {
  const root = tempDirSync('irmia-computer-coordinate-');
  const session = new ComputerSession(root, { ...DEFAULT_COMPUTER_CONFIG, enabled: true, pythonPath: python }, { platform: 'win32', workerPath: fakeWorker(root) });
  try {
    const tool = createComputerTools(session).find(t => t.name === 'computer_act')!;
    const context = { callId: 'coordinates', turn: 1, step: 1, signal: new AbortController().signal, workspaceRoot: root };
    const bad = await tool.handler({ steps: [{ action: 'key_down', keys: 'shift' }, { action: 'move', x: 1, y: 2 }] }, context);
    assert.equal(bad.isError, true);
    assert.equal(session.status().running, false);
    const good = await tool.handler({ coordinate_space: 'screen', steps: [{ action: 'move', x: 1, y: 2 }] }, context);
    assert.notEqual(good.isError, true);
    assert.equal(JSON.parse(good.content).args.steps[0].coordinate_space, undefined);
  } finally { await session.dispose(); }
});

test('computer_act advertises the Windows label selector and passes it through without coordinates', async () => {
  const root = tempDirSync('irmia-computer-label-');
  const session = new ComputerSession(root, { ...DEFAULT_COMPUTER_CONFIG, enabled: true, pythonPath: python }, { platform: 'win32', workerPath: fakeWorker(root) });
  try {
    const tool = createComputerTools(session).find(t => t.name === 'computer_act')!;
    assert.match(tool.description, /Windows.*click\(target=/u);
    const context = { callId: 'click-label', turn: 1, step: 1, signal: new AbortController().signal, workspaceRoot: root };
    const result = await tool.handler({ action: 'click', target: '保存' }, context);
    assert.notEqual(result.isError, true);
    assert.deepEqual(JSON.parse(result.content).args, { action: 'click', target: '保存', __turn: 1 });
  } finally { await session.dispose(); }
});

test('computer tool replies keep state and element selectors while removing repeated metadata', async () => {
  const root = tempDirSync('irmia-computer-receipt-');
  const session = new ComputerSession(root, { ...DEFAULT_COMPUTER_CONFIG, enabled: true, pythonPath: python }, { platform: 'win32', workerPath: fakeWorker(root) });
  const observation = {
    ok: true, window: 'Fixture', target: { hwnd: 122, title: 'Fixture', scope: 'window', app: 'fixture' },
    foreground: { hwnd: 122, title: 'Fixture', rect: [0, 0, 320, 260] },
    focus: { editable: true, pending_edit: true, name: 'Editor', password: false },
    elements: [{ id: 'e1_1', name: 'Save', type: 'button', source: 'uia', uia_patterns: ['invoke'], text_target: true }],
    image_id: 'g1v1', next_cursor: null, usage: 'Repeated instructions.',
  };
  const full = {
    ok: true, dispatched: true, effective: null, verdict: 'uncertain', target_changed: false,
    observation, foreground: observation.foreground, focus: observation.focus,
    input: { keys: [], buttons: [], needs_observation: false, lease_limit_ms: 30000 },
    result_note: 'Routine dispatch notice.', elapsed_ms: 100,
  };
  session.request = async () => ({ result: full });
  try {
    const tool = createComputerTools(session).find(t => t.name === 'computer_act')!;
    const context = { callId: 'receipt', turn: 1, step: 1, signal: new AbortController().signal, workspaceRoot: root };
    const result = JSON.parse((await tool.handler({ action: 'click', target: 'Save', screenshot: true }, context)).content);
    assert.equal(result.dispatched, true);
    assert.equal(result.effective, null);
    assert.equal(result.verdict, 'uncertain');
    assert.equal(result.input, undefined);
    assert.equal(result.result_note, undefined);
    assert.equal(result.observation.usage, undefined);
    assert.equal(result.observation.image_id, 'g1v1');
    assert.equal(result.observation.focus.pending_edit, true);
    assert.equal(result.observation.source, 'uia');
    assert.deepEqual(result.observation.elements, [{ id: 'e1_1', name: 'Save', type: 'button', text_target: true }]);
    assert.deepEqual(JSON.parse((await tool.handler({ action: 'click', target: 'Save', details: true }, context)).content), full);

    session.request = async () => ({ result: {
      ok: true, dispatched: true, verified: false, target_changed: true,
      foreground: { hwnd: 123, title: 'Dialog', rect: [10, 10, 100, 100] },
      input: { keys: [16], buttons: [], needs_observation: true, owner_turn: 1 },
      next_step: 'Observe the new dialog.',
    } });
    const switched = JSON.parse((await tool.handler({ action: 'key_down', keys: 'shift' }, context)).content);
    assert.equal(switched.verified, false);
    assert.equal(switched.target_changed, true);
    assert.deepEqual(switched.foreground, { hwnd: 123, title: 'Dialog' });
    assert.deepEqual(switched.input, { keys: [16], buttons: [], needs_observation: true });
    assert.equal(switched.next_step, 'Observe the new dialog.');

    const failure = { ok: false, code: 'INPUT_INTERRUPTED', dispatched: null, typed: 4, error: 'Input interrupted' };
    session.request = async () => ({ result: failure });
    const failed = await tool.handler({ action: 'type', text: 'example' }, context);
    assert.equal(failed.isError, true);
    assert.deepEqual(JSON.parse(failed.content), failure);
  } finally { await session.dispose(); }
});

test('Python input arbitration, leases, partial typing and display-layout contracts', () => {
  const result = spawnSync(python, ['-B', fileURLToPath(new URL('./computer-interaction.test.py', import.meta.url))], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test('portable desktop contracts use a fake driver, never the operator desktop', () => {
  const result = spawnSync(python, ['-B', fileURLToPath(new URL('./computer-portable.test.py', import.meta.url))], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test('workflow privacy, verification and application-version contracts', () => {
  const result = spawnSync(python, ['-B', fileURLToPath(new URL('./computer-workflows.test.py', import.meta.url))], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test('opt-in timing and no-effect advice preserve uncertain outcomes', () => {
  const result = spawnSync(python, ['-B', fileURLToPath(new URL('./computer-diagnostics.test.py', import.meta.url))], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test('dropdown selection uses guarded keys and refuses ambiguous or modifier-held targets', () => {
  const result = spawnSync(python, ['-B', fileURLToPath(new URL('./computer-selection.test.py', import.meta.url))], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test('action routing refuses post-click target hops and chooses a matching UIA pattern', () => {
  const result = spawnSync(python, ['-B', fileURLToPath(new URL('./computer-actions.test.py', import.meta.url))], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test('native region capture owns its pixel data and releases handles on every failure', () => {
  const result = spawnSync(python, ['-B', fileURLToPath(new URL('./computer-capture.test.py', import.meta.url))], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test('电脑观察参数给出具体更正，批次中的错误在任何动作派发前拒绝', () => {
  assert.throws(() => normalizeComputerCoordinates({ what: 'find', text: '保存' }), /query/u);
  assert.throws(() => normalizeComputerCoordinates({ what: 'look', offset: 12 }), /cursor/u);
  assert.throws(() => normalizeComputerCoordinates({ what: 'look', detail: true }), /details/u);
  for (const step of [{ action: 'keys', keys: ['A'], count: 2 }, { action: 'wait', seconds: 1 }]) {
    assert.throws(() => prepareComputerArgs({ action: 'steps', steps: [{ action: 'click', target: '保存' }, step] }), /整批尚未执行/u);
  }
  assert.doesNotThrow(() => prepareComputerArgs({ action: 'steps', steps: [
    { action: 'click', target: '保存', count: 2 }, { action: 'wait', until: 'stable', timeout: 2 },
  ] }));
});

test('批次缺动作、未知动作或管理动作不能等前一步执行后才失败', () => {
  for (const step of [{}, {action:'typo'}, {action:'close'}, {action:'steps'}, {action:'status'}]) {
    assert.throws(() => prepareComputerArgs({action:'steps', steps:[{action:'click', target:'保存'}, step]}), /steps\[1\]/u);
  }
});
