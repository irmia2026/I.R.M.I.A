import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { BrowserExtension } from '../src/browser/extension.ts';
import { BrowserSession, findBrowser } from '../src/browser/session.ts';
import { DEFAULT_BROWSER_CONFIG } from '../src/browser/config.ts';
import { createBrowserTools } from '../src/browser/tools.ts';
import { ToolRegistry } from '../src/tools/registry.ts';
import { groupsForTools, groupIdOfTool } from '../src/tools/groups.ts';
import { estimateTokens } from '../src/tools/registry.ts';
import { tempDir } from './helpers/temp-dirs.ts';

test('browser extension: default off, schema opt-in, and disable/re-enable preserves tool switches', async () => {
  const data = await tempDir('irmia-browser-unit-');
  const extension = new BrowserExtension(data, DEFAULT_BROWSER_CONFIG);
  const registry = new ToolRegistry();
  extension.bind(registry);
  try {
    assert.equal(registry.size, 0);
    assert.equal(existsSync(join(data, 'browser')), false);
    await extension.configure({ ...DEFAULT_BROWSER_CONFIG, enabled: true }, () => ['browser_act']);
    assert.deepEqual(registry.names(), ['browser_open', 'browser_read', 'browser_act']);
    assert.equal(registry.get('browser_open')?.sideEffect, 'destructive');
    assert.equal(registry.get('browser_read')?.sideEffect, 'none');
    assert.equal(registry.isDisabled('browser_act'), true);
    assert.equal(extension.status().enabledToolCount, 2);
    assert.deepEqual(extension.status().toolStates, [
      { name: 'browser_open', enabled: true },
      { name: 'browser_read', enabled: true },
      { name: 'browser_act', enabled: false },
    ]);
    assert.equal(groupIdOfTool('browser_open'), 'official:browser');
    assert.equal(groupsForTools(registry.names()).some(group => group.id === 'official:browser'), true);
    assert.equal(existsSync(join(data, 'browser')), false, 'enabling must not launch or create a browser profile');
    await extension.configure(DEFAULT_BROWSER_CONFIG, () => ['browser_act']);
    assert.equal(registry.size, 0);
    assert.equal(extension.status().enabledToolCount, 0);
    assert.ok((extension.status().toolStates as { enabled: boolean }[]).every(tool => !tool.enabled));
    await extension.configure({ ...DEFAULT_BROWSER_CONFIG, enabled: true }, () => ['browser_act']);
    assert.equal(registry.isDisabled('browser_act'), true);
  } finally { await extension.dispose(); }
});

const engine = findBrowser();

test('browser: live delta receipts preserve state, reuse refs, and reduce repeated output', {
  skip: !engine || (process.platform !== 'win32' && process.getuid?.() === 0), timeout: 90_000,
}, async t => {
  const directory = await tempDir('irmia-browser-delta-live-');
  const session = new BrowserSession(directory, { ...DEFAULT_BROWSER_CONFIG, enabled: true, headless: true });
  t.after(() => session.dispose());
  const server = createServer((_req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(`<title>Delta fixture</title><h1>Delta fixture</h1><input aria-label="Query" value="old">
      <button id="toggle" onclick="window.count=(window.count||0)+1;document.querySelector('output').textContent='Result '+window.count;
      const old=document.querySelector('#temporary');if(old)old.remove();else{const b=document.createElement('button');b.id='temporary';b.textContent='Temporary action';document.body.append(b)}">Toggle</button>
      <input type="checkbox" aria-label="Consent"><output>Result 0</output>
      ${Array.from({ length: 200 }, (_, index) => `<button onclick="window.lastStatic=${index}">Unchanged button ${index}</button>`).join('')}`);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve, reject) => {
    server.closeAllConnections(); server.close(error => error ? reject(error) : resolve());
  }));
  const tools = createBrowserTools(session);
  let step = 0;
  const invoke = (name: string, args: unknown, scope = 'live-main-turn-1') => tools.find(tool => tool.name === name)!.handler(args, {
    callId: `live-${++step}`, turn: 1, step, observationScope: scope, workspaceRoot: directory,
    signal: AbortSignal.timeout(30_000),
  });
  const must = async (name: string, args: unknown, scope?: string) => {
    const result = await invoke(name, args, scope);
    assert.notEqual(result.isError, true, result.content); return result.content;
  };
  const ref = (text: string, role: string, name: string) => {
    const line = text.split('\n').find(line => line.includes(`] ${role} ${JSON.stringify(name)}`));
    assert.ok(line, `Missing ${name}: ${text}`);
    return /\[([^\]]+)\]/u.exec(line)![1]!;
  };
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const opened = await must('browser_open', { url });
  const query = ref(opened, 'textbox', 'Query');
  const toggle = ref(opened, 'button', 'Toggle');
  let legacyTokens = 0;
  let optimizedTokens = 0;
  let checkpoints = 0;
  let temporary = '';
  for (let index = 1; index <= 12; index++) {
    const operation = index % 2 === 1 ? { action: 'fill', ref: query, text: `query ${index}` }
      : { action: 'click', ref: toggle };
    const result = await must('browser_act', { steps: [operation] });
    if (index === 1) { assert.match(result, /\[增量 /); assert.match(result, /query 1/); }
    if (index === 2) {
      assert.match(result, /Result 1/);
      assert.match(result, /\+ .*Temporary action/);
      temporary = ref(result, 'button', 'Temporary action');
    }
    if (index === 4) {
      assert.ok(result.includes(`- [${temporary}]`), result);
      const retired = await invoke('browser_act', { steps: [{ action: 'click', ref: temporary }] });
      assert.equal(retired.error?.code, 'BROWSER_STALE_REF');
    }
    optimizedTokens += estimateTokens(result);
    if (result.includes('[全量 ')) checkpoints++;
    const snapshot = await session.snapshot(session.tab(), AbortSignal.timeout(10_000));
    // Same live page/state; reconstruct the previous 250-row receipt for comparison.
    const legacy = result.split('\n')[0] + '\n'
      + `标签页 t1 · ${snapshot.title}\n${snapshot.url}\n${snapshot.lines.slice(0, 250).join('\n')}`;
    legacyTokens += estimateTokens(legacy);
    assert.equal(snapshot.rows.find(row => row.line.includes('] textbox "Query"'))?.ref, query);
  }
  const savings = 1 - optimizedTokens / legacyTokens;
  assert.ok(savings > 0.65, `Live receipt savings too small: ${savings}`);
  assert.ok(checkpoints > 0, 'Include the cost of periodic full checkpoints');
  const state = await must('browser_act', { steps: [{ action: 'eval',
    script: "document.querySelector('input[type=checkbox]').checked=true;document.querySelector('#toggle').disabled=true" }] });
  assert.match(state, /checked=true/);
  assert.match(state, /disabled=true/);
  const forceFull = await must('browser_act', { observation: 'full', steps: [{ action: 'wait', ms: 1 }] });
  assert.match(forceFull, /\[全量 /);
  await must('browser_act', { steps: [{ action: 'eval', script: `{
    const fragment=document.createDocumentFragment();for(let i=0;i<200;i++){
      const button=document.createElement('button');button.textContent='Paged button '+i;
      button.onclick=()=>{window.lastStatic=i};fragment.append(button)
    }document.body.append(fragment)
  }` }] });
  const tailRead = await must('browser_read', { what: 'find', text: 'Paged button 199' });
  const tail = ref(tailRead, 'button', 'Paged button 199');
  await must('browser_act', { observation: 'full', steps: [{ action: 'eval', script: 'window.lastStatic=-1' }] });
  const unpublished = await invoke('browser_act', { steps: [{ action: 'click', ref: tail }] });
  assert.equal(unpublished.error?.code, 'BROWSER_STALE_REF');
  assert.equal(await session.evaluate(session.tab(), 'window.lastStatic', AbortSignal.timeout(5000)), -1);
  await must('browser_read', { what: 'find', text: 'Paged button 199' });
  await must('browser_act', { steps: [{ action: 'click', ref: tail }] });
  assert.equal(await session.evaluate(session.tab(), 'window.lastStatic', AbortSignal.timeout(5000)), 199);
  const newTurn = await must('browser_act', { steps: [{ action: 'wait', ms: 1 }] }, 'live-main-turn-2');
  assert.match(newTurn, /\[全量 /);
  await must('browser_open', { url });
  const oldDocument = await invoke('browser_act', { steps: [{ action: 'fill', ref: query, text: 'must not apply' }] });
  assert.equal(oldDocument.error?.code, 'BROWSER_STALE_REF');
  t.diagnostic(JSON.stringify({ kind: 'live-browser-receipts', steps: 12, legacyTokens,
    optimizedTokens, fullCheckpoints: checkpoints, estimatedSavingsPercent: savings * 100,
    realModelCalls: 0 }));
});
test('browser: real Chromium interaction, refs, upload, screenshots, popups, partial failure and release', {
  skip: !engine || (process.platform !== 'win32' && process.getuid?.() === 0), timeout: 90_000,
}, async t => {
  const directory = await tempDir('irmia-browser-live-');
  const session = new BrowserSession(directory, { ...DEFAULT_BROWSER_CONFIG, enabled: true, headless: true }, [join(directory, 'private.txt')]);
  t.after(() => session.dispose());
  const server = createServer((_req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(`<title>Browser fixture</title><h1>交互页面</h1><label>姓名<input aria-label="姓名" value="old"></label>
      <label>城市<select aria-label="城市"><option value="a">杭州</option><option value="b">上海</option></select></label>
      <input type="file" aria-label="附件"><button onclick="document.querySelector('output').textContent=document.querySelector('input').value">提交</button>
      <input type="password" aria-label="密码" value="super-private">
      <button onclick="alert('提示')">提示框</button><output>尚未提交</output>
      <a href="/popup" target="_blank">新窗口</a><script>console.log('fixture ready')</script>`);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve, reject) => { server.closeAllConnections(); server.close(error => error ? reject(error) : resolve()); }));
  const port = (server.address() as { port: number }).port;
  const tools = createBrowserTools(session);
  const invoke = (name: string, args: unknown, signal = AbortSignal.timeout(35_000)) => tools.find(tool => tool.name === name)!.handler(args, {
    callId: 'browser-test', turn: 1, step: 1, workspaceRoot: directory, signal,
  });
  const must = async (name: string, args: unknown): Promise<string> => {
    const result = await invoke(name, args);
    assert.equal(result.isError, undefined, result.content);
    return result.content;
  };
  const ref = (text: string, role: string, name: string): string => {
    const line = text.split('\n').find(line => line.includes(`] ${role} ${JSON.stringify(name)}`));
    assert.ok(line, `missing ${role} ${name}: ${text}`);
    return /^\[([^\]]+)\]/u.exec(line)![1]!;
  };
  const opened = await must('browser_open', { url: `http://127.0.0.1:${port}` });
  assert.match(opened, /交互页面/u);
  assert.doesNotMatch(opened, /super-private/u);
  const input = ref(opened, 'textbox', '姓名');
  const submit = ref(opened, 'button', '提交');
  const select = ref(opened, 'combobox', '城市');
  await writeFile(join(directory, 'upload.txt'), 'fixture');
  await writeFile(join(directory, 'private.txt'), 'protected');
  // File input is exposed as a button by Chromium's accessibility tree.
  const upload = ref(opened, 'button', '附件');
  const acted = await must('browser_act', { steps: [
    { action: 'fill', ref: input, text: '林测试' },
    { action: 'select', ref: select, values: ['b'] },
    { action: 'upload', ref: upload, files: ['upload.txt'] },
    { action: 'click', ref: submit },
    { action: 'wait_for', text: '林测试' },
    { action: 'eval', script: '({city:document.querySelector("select").value,file:document.querySelector("input[type=file]").files[0].name})' },
  ] });
  assert.match(acted, /upload.txt/u);
  assert.match(acted, /林测试/u);
  const retained = await invoke('browser_act', { steps: [{ action: 'click', ref: submit }] });
  assert.equal(retained.isError, undefined, 'unchanged DOM nodes retain references across snapshots');
  await must('browser_act', { steps: [{ action: 'eval', script: "document.querySelector('button').remove()" }] });
  const stale = await invoke('browser_act', { steps: [{ action: 'click', ref: submit }] });
  assert.equal(stale.error?.code, 'BROWSER_STALE_REF');
  const failed = await invoke('browser_act', { steps: [
    { action: 'eval', script: 'window.fixtureCount=1' },
    { action: 'click', ref: 'missing' },
    { action: 'eval', script: 'window.fixtureCount=99' },
  ] });
  assert.match(failed.content, /1\/3/u);
  assert.match(await must('browser_act', { steps: [{ action: 'eval', script: 'window.fixtureCount' }] }), /"1"/u);
  const blocked = await invoke('browser_act', { steps: [{ action: 'upload', ref: upload, files: ['../outside.txt'] }] });
  assert.equal(blocked.error?.code, 'E_UNSAFE_PATH');
  assert.equal((await invoke('browser_act', { steps: [{ action: 'upload', ref: upload, files: ['private.txt'] }] })).error?.code, 'E_PROTECTED_TARGET');
  const shot = JSON.parse(await must('browser_read', { what: 'screenshot' }));
  assert.ok(shot.width > 300 && shot.height > 200);
  assert.deepEqual([...((await readFile(shot.path)).subarray(0, 8))], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.match(await must('browser_read', { what: 'logs' }), /fixture ready/u);
  const network = await must('browser_read', { what: 'network' });
  assert.match(network, /127.0.0.1/u);
  assert.match(network, /GET/u);
  const latest = await must('browser_read', {});
  await must('browser_act', { steps: [{ action: 'click', ref: ref(latest, 'link', '新窗口') }, { action: 'wait', ms: 300 }] });
  const tabs = JSON.parse(await must('browser_read', { what: 'tabs' })).tabs;
  assert.equal(tabs.length, 2);
  const dialogPage = await must('browser_read', {});
  const dialog = await must('browser_act', { steps: [{ action: 'click', ref: ref(dialogPage, 'button', '提示框') }] });
  assert.match(dialog, /对话框/u);
  await must('browser_act', { steps: [{ action: 'dialog', accept: true }] });
  const scriptDialog = await invoke('browser_act', { steps: [{ action: 'eval', script: "alert('脚本暂停');window.afterDialog=true" }] });
  assert.equal(scriptDialog.error?.code, 'BROWSER_DIALOG_PENDING');
  await must('browser_act', { steps: [{ action: 'dialog', accept: true }] });
  assert.match(await must('browser_act', { steps: [{ action: 'eval', script: 'window.afterDialog' }] }), /true/u);
  await must('browser_act', { steps: [{ action: 'eval', script: "localStorage.setItem('fixture','preserved')" }] });
  // Cancel a running operation: it must release the process before the next caller starts.
  const abort = new AbortController();
  const pending = invoke('browser_act', { steps: [{ action: 'wait', ms: 10_000 }] }, abort.signal);
  setTimeout(() => abort.abort(), 100);
  assert.equal((await pending).error?.code, 'E_ABORTED');
  assert.equal(session.status().running, false);
  await must('browser_open', { url: `http://127.0.0.1:${port}` });
  assert.match(await must('browser_act', { steps: [{ action: 'eval', script: "localStorage.getItem('fixture')" }] }), /preserved/u);
  const waiting = invoke('browser_act', { steps: [{ action: 'wait', ms: 10_000 }] });
  await delay(100);
  await session.configure(DEFAULT_BROWSER_CONFIG);
  assert.equal((await waiting).error?.code, 'E_ABORTED');
  assert.equal(session.status().running, false);
  assert.deepEqual(session.tabList(), []);
  // Shorten only the internal test clock; public config enforces whole minutes >= 1.
  await session.configure({ ...DEFAULT_BROWSER_CONFIG, enabled: true, headless: true, idleTimeoutMin: 0.01 });
  await must('browser_open', { url: `http://127.0.0.1:${port}` });
  const processes = await session.exclusive(() => session.command('SystemInfo.getProcessInfo', {}));
  const pids = processes.processInfo.map((info: { id: number }) => info.id);
  const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline && (session.status().running || pids.some(alive))) await delay(100);
  assert.equal(session.status().running, false, 'idle timer must release the browser');
  assert.deepEqual(pids.filter(alive), [], 'browser subprocesses must exit too');
});
