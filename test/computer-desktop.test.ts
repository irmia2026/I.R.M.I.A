import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { ComputerSession } from '../src/computer/session.ts';
import { DEFAULT_COMPUTER_CONFIG } from '../src/computer/config.ts';
import { prepareComputerArgs } from '../src/computer/tools.ts';
import { tempDirSync } from './helpers/temp-dirs.ts';

test('desktop: replacing text cannot turn the next application shortcut into text; explicit return uses focus without clicking', {
  skip: process.platform !== 'win32' || process.env.IRMIA_COMPUTER_E2E !== '1', timeout: 60_000,
}, async t => {
  const root = tempDirSync('irmia-computer-desktop-');
  const title = `IRMIA computer fixture 中文 ${process.pid}-${Date.now()}`;
  const replacement = 'replacement 中文 ✨';
  const statePath = join(root, 'state.json');
  const target = spawn('pwsh.exe', ['-NoProfile', '-STA', '-File', fileURLToPath(new URL('./fixtures/computer-target.ps1', import.meta.url)), '-TargetTitle', title, '-StatePath', statePath], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let targetError = '';
  target.stderr.on('data', chunk => { targetError = (targetError + chunk.toString()).slice(-2000); });
  const session = new ComputerSession(root, { ...DEFAULT_COMPUTER_CONFIG, enabled: true, pythonPath: 'python', maxImageSize: 512 });
  const request = async (op: 'read' | 'act', args: Record<string, unknown>) => (await session.request(op, args, AbortSignal.timeout(15_000))).result;
  try {
    let window: any;
    let summary: unknown;
    for (let tries = 0; tries < 30 && !window; tries++) {
      const list = await request('read', { what: 'windows' });
      summary = { ok: list.ok, count: list.count, error: list.error, exitCode: target.exitCode,
        matches: (list.windows as any[] ?? []).filter(item => item.title.includes('IRMIA computer')).map(item => item.title) };
      window = (list.windows as any[] ?? []).find(item => item.title === title);
      if (!window) await delay(100);
    }
    assert.ok(window, `isolated test window must appear: ${targetError} ${JSON.stringify(summary)}`);
    for (let tries = 0; tries < 40 && !existsSync(statePath); tries++) await delay(50);
    assert.ok(existsSync(statePath), `fixture must finish loading: ${targetError}`);
    assert.equal((await request('read', { what: 'look', hwnd: window.hwnd, image: false })).ok, true);
    const minimized = await request('act', { action: 'window', operation: 'min', hwnd: window.hwnd });
    assert.equal(minimized.ok, true, JSON.stringify(minimized));
    assert.equal(minimized.window_state_after, 'minimized');
    assert.equal((await request('act', { action: 'window', operation: 'restore', hwnd: window.hwnd })).ok, true);
    let look = await request('read', { what: 'look', hwnd: window.hwnd, image: false, details: true });
    for (let attempt = 0; attempt < 10 && !(look.elements as any[]).some(element => element.name === 'Canvas target'); attempt++) {
      await delay(100);
      look = await request('read', { what: 'look', hwnd: window.hwnd, image: false, details: true, focus: 'always' });
    }
    assert.equal(look.ok, true, JSON.stringify(look));
    const elements = look.elements as any[];
    const editor = elements.find(element => element.type === 'input' || element.type === 'edit');
    const canvas = elements.find(element => element.name === 'Canvas target');
    assert.ok(editor && canvas, JSON.stringify(look));
    assert.equal((await request('act', { action: 'click', element: editor.id })).ok, true);
    assert.equal((await request('act', { action: 'keys', keys: 'ctrl+a', scope: 'control', element: editor.id })).ok, true);
    assert.equal((await request('act', { action: 'type', text: replacement, scope: 'control' })).ok, true);
    const guard = await request('act', { action: 'keys', keys: 'v' });
    assert.equal(guard.ok, false, JSON.stringify(guard));
    assert.equal(guard.code, 'FOCUS_EDITABLE');
    const before = await request('read', { what: 'value', element: editor.id });
    assert.equal(before.ok, true, JSON.stringify(before));
    assert.ok(JSON.stringify(before).includes(replacement));
    assert.ok(!JSON.stringify(before).includes(`${replacement}v`));
    const targetedShortcut = await request('act', { action: 'keys', keys: 'v', element: canvas.id, scope: 'application' });
    assert.equal(targetedShortcut.ok, true, JSON.stringify(targetedShortcut));
    const afterTargeted = JSON.parse(readFileSync(statePath, 'utf8'));
    assert.equal(afterTargeted.shortcut, 1, 'confirmed non-editor focus must clear the earlier physical type latch');
    assert.equal(afterTargeted.clicks, 0, 'targeted keys must focus without invoking the button');
    assert.equal(afterTargeted.value, replacement);
    assert.equal((await request('act', { action: 'keys', keys: 'ctrl+a', scope: 'control', element: editor.id })).ok, true);
    assert.equal((await request('act', { action: 'type', text: replacement, scope: 'control' })).ok, true);
    const finished = await request('act', { action: 'finish_edit', method: 'focus', return_to: canvas.id });
    assert.equal(finished.ok, true, JSON.stringify(finished));
    const shortcut = await request('act', { action: 'keys', keys: 'v', scope: 'application' });
    assert.equal(shortcut.ok, true, JSON.stringify(shortcut));
    assert.equal(shortcut.screen_changed, null, 'fast dispatch does not claim visual verification');
    const verified = await request('act', { action: 'keys', keys: 'f8', verify: true });
    assert.equal(verified.ok, true, JSON.stringify(verified));
    assert.equal(typeof verified.screen_changed, 'boolean');
    const frame = await request('read', { what: 'screen', details: true });
    assert.equal(frame.ok, true, JSON.stringify(frame));
    const size = frame.image_size as number[];
    const rect = frame.window_rect as number[];
    assert.ok(size[0]! < (look.size as number[])[0]!, 'coordinate test must use a resized image');
    const pointed = await request('act', { action: 'click', image_id: frame.image_id,
      x: Math.round((editor.x - rect[0]!) * size[0]! / (rect[2]! - rect[0]!)),
      y: Math.round((editor.y - rect[1]!) * size[1]! / (rect[3]! - rect[1]!)) });
    assert.equal(pointed.ok, true, JSON.stringify(pointed));
    const focused = await request('read', { what: 'focus' });
    assert.equal((focused.focus as any).editable, true, 'resized screenshot coordinates must hit the actual editor');
    assert.equal((await request('act', { action: 'keys', keys: 'v' })).code, 'FOCUS_EDITABLE');
    const final = JSON.parse(readFileSync(statePath, 'utf8'));
    assert.equal(final.shortcut, 2, JSON.stringify(final));
    assert.equal(final.clicks, 0, 'restoring focus must not invoke the selected button');
    assert.equal(final.value, replacement);
    const rawText = 'Cafe\u0301👨‍👩‍👧‍👦';
    const exact = await request('act', prepareComputerArgs({ action: 'set_value', target: 'Fixture editor', codepoints: [...rawText].map(c => c.codePointAt(0)), confirm_overwrite: true }));
    assert.equal(exact.verified, true, JSON.stringify(exact));
    assert.equal((await request('read', { what: 'value', target: 'Fixture editor' })).value, rawText);
    const appended = await request('act', prepareComputerArgs({ action: 'append', target: 'Fixture editor', codepoints: [101, 769], separator: '' }));
    assert.equal(appended.verified, true, JSON.stringify(appended));
    assert.equal((await request('read', { what: 'value', target: 'Fixture editor' })).value, rawText + 'e\u0301');
    const longText = '😀'.repeat(15_000);
    const longWrite = await request('act', prepareComputerArgs({ action: 'set_value', target: 'Fixture editor', text: longText, confirm_overwrite: true }));
    assert.equal(longWrite.verified, true, JSON.stringify(longWrite));
    assert.equal((await request('read', { what: 'value', target: 'Fixture editor' })).value, longText, 'long astral text must retain the existing semantic write capacity');
    assert.equal((await request('act', { action: 'set_value', target: 'Fixture editor', text: replacement, confirm_overwrite: true })).verified, true);
    const fresh = await request('read', { what: 'look', hwnd: window.hwnd, image: false, details: true });
    const button = (fresh.elements as any[]).find(el => el.name === 'Canvas target');
    assert.ok(button);
    const moved = await request('act', { action: 'move', element: button.id, seconds: 0.1 });
    assert.equal(moved.ok, true, JSON.stringify(moved));
    assert.equal((await request('act', { action: 'finish_edit', method: 'focus', return_to: button.id })).ok, true);
    const held = await request('act', { action: 'key_down', keys: 'shift', scope: 'application' });
    assert.equal(held.ok, true, JSON.stringify(held));
    assert.ok((held.input as any).keys.includes(16));
    const down = await request('act', { action: 'mouse_down', element: button.id, button: 'middle' });
    assert.equal(down.ok, true, JSON.stringify(down));
    assert.equal((await request('act', { action: 'move', x: button.x + 12, y: button.y })).ok, true);
    const up = await request('act', { action: 'mouse_up', button: 'middle' });
    assert.equal(up.ok, true, JSON.stringify(up));
    assert.deepEqual((up.input as any).buttons, []);
    assert.equal((await request('act', { action: 'key_up', keys: 'shift' })).ok, true);
    const hold = await request('act', { action: 'hold', keys: 'f8', seconds: 0.1 });
    assert.equal(hold.ok, true, JSON.stringify(hold));
    assert.deepEqual((hold.input as any).keys, []);
    const expectedValue = await request('act', { action: 'wait', until: 'value', target: 'Fixture editor', expected: replacement, timeout: 1 });
    assert.equal(expectedValue.verified, true, JSON.stringify(expectedValue));
    const monitors = await request('read', { what: 'displays' });
    assert.ok((monitors.displays as any[]).length >= 1);
    const screen = await session.request('read', { what: 'screen', hwnd: window.hwnd }, AbortSignal.timeout(15_000));
    const fullSize = screen.result.image_size as number[];
    const viewId = screen.result.image_id;
    const cached = await session.request('read', { what: 'inspect', image_id: viewId, cell: 'A1', live: false }, AbortSignal.timeout(15_000));
    const changed = await request('act', { action: 'set_value', target: 'Fixture editor', text: 'Changed latest image text', confirm_overwrite: true });
    assert.equal(changed.ok, true, JSON.stringify(changed));
    const live = await session.request('read', { what: 'inspect', window: title, image_id: viewId, cell: 'A1', live: true }, AbortSignal.timeout(15_000));
    assert.equal(live.result.ok, true, JSON.stringify(live.result));
    assert.equal(live.result.live, true);
    assert.notEqual(live.image?.key, cached.image?.key, 'live zoom must capture changed pixels instead of the old snapshot');
    assert.ok(fullSize[0]! > 0);
    const workflowSteps = [
      { action: 'set_value', target: 'Fixture editor', text: 'verified workflow value', confirm_overwrite: true },
      { action: 'wait', until: 'value', target: 'Fixture editor', expected: 'verified workflow value', timeout: 1 },
    ];
    const executed = await request('act', { steps: workflowSteps });
    assert.equal(executed.ok, true, JSON.stringify(executed));
    const remembered = await request('act', { action: 'remember', name: 'fixture editing', values: { content: 'verified workflow value' },
      template: [{ ...workflowSteps[0], text: '${content}' }, { ...workflowSteps[1], expected: '${content}' }] });
    assert.equal(remembered.ok, true, JSON.stringify(remembered));
    const replayed = await request('act', { action: 'run_workflow', workflow: remembered.id, values: { content: 'new workflow content' } });
    assert.equal(replayed.ok, true, JSON.stringify(replayed));
    t.diagnostic(JSON.stringify({ shortcutMs: shortcut.elapsed_ms, finishMs: finished.elapsed_ms, focus: finished.focus, resizedImage: size }));
  } finally {
    await session.dispose();
    target.kill();
  }
});

test('desktop: dropdowns and owned modal dialogs retain a live target without blocking mouse clicks', {
  skip: process.platform !== 'win32' || process.env.IRMIA_COMPUTER_E2E !== '1', timeout: 60_000,
}, async () => {
  const root = tempDirSync('irmia-computer-modal-');
  const title = `IRMIA-CUA-BENCH-SMOKE-${process.pid}`;
  const statePath = join(root, 'state.json');
  const fixture = spawn('pwsh.exe', ['-NoProfile', '-STA', '-File', fileURLToPath(new URL('./fixtures/cua-model-target.ps1', import.meta.url)), '-TargetTitle', title, '-StatePath', statePath], { windowsHide: true, stdio: 'ignore' });
  const session = new ComputerSession(root, { ...DEFAULT_COMPUTER_CONFIG, enabled: true, pythonPath: 'python' });
  const request = async (op: 'read' | 'act', args: any) => (await session.request(op, args, AbortSignal.timeout(15_000))).result;
  try {
    for (let i = 0; i < 100 && !existsSync(statePath); i++) await delay(50);
    assert.ok(existsSync(statePath));
    const observed = await request('read', { what: 'look', window: title, details: true, image: false, limit: 100 });
    assert.equal(observed.ok, true, JSON.stringify(observed));
    assert.ok((observed.timings as any)?.capture?.calls >= 1, JSON.stringify(observed));
    const elements = observed.elements as any[];
    const combo = elements.find(e => e.name === '选择模式');
    assert.ok(combo);
    const invalidWrite = await request('act', { action: 'set_value', element: combo.id, text: 'Beta', confirm_overwrite: true });
    assert.equal(invalidWrite.ok, false, JSON.stringify(invalidWrite));
    assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).choice, 'Alpha');
    assert.equal((await request('act', { action: 'keys', element: combo.id, keys: 'home', scope: 'control' })).ok, true);
    assert.equal((await request('act', { action: 'keys', element: combo.id, keys: 'down', scope: 'control' })).ok, true);
    assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).choice, 'Beta');
    const selected = await request('act', { action: 'element', operation: 'select', element: combo.id, window: title, text: 'Gamma' });
    assert.equal(selected.verified, true, JSON.stringify(selected));
    assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).choice, 'Gamma');
    const checkbox = elements.find(e => e.name === '启用选项');
    assert.ok(checkbox);
    const toggled = await request('act', { action: 'element', element: checkbox.id, window: title });
    assert.equal(toggled.verified, true, JSON.stringify(toggled));
    assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).checked, true);
    const routed = await request('act', { action: 'type', target: '打开对话框', text: 'must not enter the new dialog' });
    assert.equal(routed.code, 'TARGET_NOT_EDITABLE', JSON.stringify(routed));
    assert.equal(routed.dispatched, false);
    assert.equal(routed.typed, 0);
    assert.equal((await request('act', { action: 'click', target: '打开对话框' })).ok, true);
    const dialog = await request('read', { what: 'look', image: false, details: true });
    assert.ok(String(dialog.window).endsWith(' 对话框'), JSON.stringify(dialog));
    const editor = (dialog.elements as any[]).find(e => e.name === '对话框文字');
    assert.ok(editor, JSON.stringify(dialog));
    const untouched = await request('read', { what: 'value', element: editor.id });
    assert.equal(untouched.value, '');
    const written = await request('act', { action: 'set_value', element: editor.id, text: '需要替换的原文', confirm_overwrite: true });
    assert.equal(written.ok, true, JSON.stringify(written));
    assert.equal((await request('act', { action: 'keys', element: editor.id, keys: 'ctrl+a', scope: 'control' })).ok, true);
    const replaced = await request('act', { action: 'type', element: editor.id, text: '确认测试' });
    assert.equal(replaced.ok, true, JSON.stringify(replaced));
    assert.equal((await request('read', { what: 'value', element: editor.id })).value, '确认测试', 'type must preserve the selection established by Ctrl+A');
    assert.equal((await request('act', { action: 'click', target: '确认' })).ok, true);
    assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).dialog, '确认测试');
    const parent = await request('read', { what: 'look', image: false, limit: 100 });
    assert.equal(parent.window, title, JSON.stringify(parent));
    const open = (parent.elements as any[]).find(e => e.name === '打开对话框');
    assert.ok(open, JSON.stringify(parent));
    const started = Date.now();
    const invoked = await request('act', { action: 'element', element: open.id, operation: 'invoke' });
    assert.equal(invoked.queued, true, JSON.stringify(invoked));
    assert.equal(invoked.verified, null, 'queue acceptance alone cannot verify task completion');
    assert.ok(Date.now() - started < 5000, 'Invoke must return while its modal dialog remains open');
    const reopened = await request('read', { what: 'look', image: false });
    assert.ok(String(reopened.window).endsWith(' 对话框'), JSON.stringify(reopened));
    const reeditor = (reopened.elements as any[]).find(e => e.name === '对话框文字');
    const confirm = (reopened.elements as any[]).find(e => e.name === '确认');
    assert.ok(reeditor && confirm, JSON.stringify(reopened));
    assert.equal((await request('act', { action: 'set_value', element: reeditor.id, text: '异步确认', confirm_overwrite: true })).ok, true);
    assert.equal((await request('act', { action: 'element', element: confirm.id, operation: 'invoke' })).queued, true);
    const returned = await request('read', { what: 'look', image: false, limit: 100 });
    assert.equal(returned.window, title, JSON.stringify(returned));
    assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).dialog, '异步确认');
    assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).value, 'original');
  } finally { await session.dispose(); fixture.kill(); }
});

test('desktop: real modifier drag, middle drag and lease expiry leave no held input', {
  skip: process.platform !== 'win32' || process.env.IRMIA_COMPUTER_E2E !== '1', timeout: 60_000,
}, async () => {
  const root = tempDirSync('irmia-computer-drag-');
  const title = `IRMIA-CUA-BENCH-DRAG-${process.pid}`;
  const statePath = join(root, 'state.json');
  const fixture = spawn('pwsh.exe', ['-NoProfile', '-STA', '-File', fileURLToPath(new URL('./fixtures/cua-model-target.ps1', import.meta.url)), '-TargetTitle', title, '-StatePath', statePath, '-IncludeGeometry'], { windowsHide: true, stdio: 'ignore' });
  const session = new ComputerSession(root, { ...DEFAULT_COMPUTER_CONFIG, enabled: true, pythonPath: 'python', maxImageSize: 640 });
  const request = async (op: 'read' | 'act' | 'control', args: any) => (await session.request(op, args, AbortSignal.timeout(15_000))).result;
  try {
    for (let i = 0; i < 100 && !existsSync(statePath); i++) await delay(50);
    assert.ok(existsSync(statePath));
    const observed = await request('read', { what: 'look', window: title, focus: 'always', image: false, details: true, limit: 100 });
    assert.equal(observed.ok, true, JSON.stringify(observed));
    // The fixture explicitly opts into physical pixels before creating windows;
    // this geometry is used only by deterministic E2E, never given to the model.
    const [left, top, width, height] = JSON.parse(readFileSync(statePath, 'utf8')).canvasRect as number[];
    const x = left! + Math.floor(width! / 4), y = top! + Math.floor(height! * .65);
    const delta = Math.max(120, Math.floor(width! / 5));
    const frame = await request('read', { what: 'screen', details: true });
    const rect = frame.window_rect as number[], size = frame.image_size as number[];
    const px = Math.round((x - rect[0]!) * size[0]! / (rect[2]! - rect[0]!));
    const py = Math.round((y - rect[1]!) * size[1]! / (rect[3]! - rect[1]!));
    const end = Math.round((x + delta - rect[0]!) * size[0]! / (rect[2]! - rect[0]!));
    const shifted = await request('act', prepareComputerArgs({ image_id: frame.image_id, steps: [
      { action: 'key_down', keys: 'shift' },
      { action: 'mouse_down', x: px, y: py },
      { action: 'move', x: end, y: py },
      { action: 'mouse_up' },
      { action: 'key_up', keys: 'shift' },
    ] }));
    assert.equal(shifted.ok, true, JSON.stringify(shifted));
    assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).shiftDrag, true,
      JSON.stringify({ state: JSON.parse(readFileSync(statePath, 'utf8')), shifted, rect, size, x, y, px, py, end }));
    const middle = await request('act', { steps: [
      { action: 'mouse_down', x, y, button: 'middle' },
      { action: 'move', x: x + delta, y },
      { action: 'mouse_up', button: 'middle' },
    ] });
    assert.equal(middle.ok, true, JSON.stringify(middle));
    assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).middleDrag, true);
    assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).dragCount, 2);
    const atomicShift = await request('act', { action: 'drag', x1: x, y1: y, x2: x + delta, y2: y, keys: 'shift' });
    assert.equal(atomicShift.ok, true, JSON.stringify(atomicShift));
    assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).dragCount, 3);
    assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).dragStartDiagnostic[3], true);
    assert.deepEqual((atomicShift.input as any).keys, []);
    const atomicMiddle = await request('act', { action: 'drag', x1: x, y1: y, x2: x + delta, y2: y, button: 'middle' });
    assert.equal(atomicMiddle.ok, true, JSON.stringify(atomicMiddle));
    assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).dragCount, 4);
    assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).dragStartDiagnostic[2], 'Middle');
    assert.deepEqual((atomicMiddle.input as any).buttons, []);
    assert.equal((await request('act', { action: 'key_down', keys: 'shift', seconds: .1 })).ok, true);
    await delay(300);
    const status = await request('control', { action: 'status' });
    assert.deepEqual((status.input as any).keys, []);
    assert.deepEqual((status.input as any).buttons, []);
    const stopped = await request('act', { steps: [
      { action: 'key_down', keys: 'shift' },
      { action: 'unknown-action' },
    ] });
    assert.equal(stopped.ok, false);
    assert.equal(stopped.completed, 1, 'an error must retain the completed-prefix receipt');
    assert.deepEqual((stopped.input as any).keys, [], 'a failed batch immediately releases its owned modifiers');
    assert.deepEqual(((await request('control', { action: 'status' })).input as any).keys, []);
    await request('control', { action: 'release' });
    const idle = await request('control', { action: 'status' });
    assert.equal(idle.visible, false, 'turn cleanup hides the activity badge');
    assert.equal(idle.input_hooks_ready, true, 'hiding feedback keeps takeover monitoring alive');
    assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).value, 'original');
  } finally { await session.dispose(); fixture.kill(); }
});

test('desktop: native region capture matches Pillow colour and leaks no GDI handles', {
  skip: process.platform !== 'win32' || process.env.IRMIA_COMPUTER_E2E !== '1', timeout: 30_000,
}, async () => {
  const root = tempDirSync('irmia-capture-desktop-');
  const statePath = join(root, 'state.json'), title = `IRMIA capture calibration ${process.pid}`;
  const fixture = spawn('pwsh.exe', ['-NoProfile', '-STA', '-File', fileURLToPath(new URL('./fixtures/computer-target.ps1', import.meta.url)), '-TargetTitle', title, '-StatePath', statePath, '-CaptureCalibration'], { windowsHide: true, stdio: 'ignore' });
  const session = new ComputerSession(root, { ...DEFAULT_COMPUTER_CONFIG, enabled: true, pythonPath: 'python' });
  try {
    for (let i = 0; i < 100 && !existsSync(statePath); i++) await delay(50);
    const view = (await session.request('read', { what: 'look', window: title, focus: 'always', image: false, details: true, limit: 100 }, AbortSignal.timeout(15_000))).result;
    const button = (view.elements as any[]).find(e => e.name === 'Canvas target');
    assert.ok(button, JSON.stringify(view));
    const region = [button.left + 10, button.top + 10, button.left + 26, button.top + 26];
    const script = `import sys,json,ctypes\nfrom ctypes import wintypes\nsys.path.insert(0,sys.argv[1])\nfrom PIL import ImageGrab\nfrom deskhand.engine.capture import grab_region\nfrom deskhand.engine.desktop import _ensure_dpi_aware\n_ensure_dpi_aware()\nbox=json.loads(sys.argv[2])\nold=ImageGrab.grab(bbox=box,all_screens=True)\nnew=grab_region(box)\nassert old.tobytes()==new.tobytes(), 'Native colours differ from legacy capture'\nassert new.getpixel((5,5))[2]>new.getpixel((5,5))[0], 'Calibration must distinguish RGB channels'\nold.close();new.close()\nuser=ctypes.windll.user32\nuser.GetGuiResources.argtypes=[wintypes.HANDLE,wintypes.DWORD]\nuser.GetGuiResources.restype=wintypes.DWORD\nprocess=ctypes.c_void_p(-1)\nfor i in range(10): grab_region(box).close()\nbefore=user.GetGuiResources(process,0)\nfor i in range(300): grab_region(box).close()\nafter=user.GetGuiResources(process,0)\nassert after==before,(before,after)\nprint(json.dumps({'captures':300,'gdiBefore':before,'gdiAfter':after,'colourMatch':True}))\n`;
    const result = spawnSync('python', ['-I', '-B', '-c', script, fileURLToPath(new URL('../src/computer/python', import.meta.url)), JSON.stringify(region)], { encoding: 'utf8', windowsHide: true, timeout: 15_000 });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    console.log(result.stdout.trim());
  } finally { await session.dispose(); fixture.kill(); }
});
