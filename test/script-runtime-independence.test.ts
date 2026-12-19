import assert from 'node:assert/strict';
import { chmodSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createPwshTool, detectPowerShell, resetPowerShellProbeCache } from '../src/tools/pwsh.ts';
import type { ToolContext } from '../src/tools/types.ts';
import { tempDirSync } from './helpers/temp-dirs.ts';
import { resetShellBinaryCache, resolveShellBinary } from '../src/runtime/subagent-shell.ts';

test('Node 脚本不依赖 PowerShell，执行后的真实结果不能被回执探测改成失败', async t => {
  resetPowerShellProbeCache();
  const dir = tempDirSync('irmia-no-powershell-node-');
  let probes = 0;
  const tool = createPwshTool({ destructiveEnabled: true,
    depsProbe: async () => { probes += 1; throw new Error('PowerShell intentionally unavailable'); },
    langProbe: async () => ({ pathSlot: process.execPath, managedSlot: null }),
  });
  t.after(async () => { await tool.shutdown(); resetPowerShellProbeCache(); rmSync(dir, { recursive: true, force: true }); });
  const ctx: ToolContext = { workspaceRoot: dir, callId: 'node-no-ps', turn: 1, step: 1, signal: new AbortController().signal };
  const result = await tool.handler({ lang: 'node', command: 'import fs from "node:fs"; fs.appendFileSync("once.txt", "1"); console.log("actual-node-result");' }, ctx);
  assert.equal(result.isError, undefined, result.content);
  assert.match(result.content, /actual-node-result/);
  assert.equal(probes, 0);
  assert.equal(readFileSync(join(dir, 'once.txt'), 'utf8'), '1', '副作用只执行一次，回执不能谎报失败诱发重试');
  const failed = await tool.handler({ lang: 'node', command: 'console.error("actual-script-error"); process.exit(7);' }, ctx);
  assert.match(failed.content, /actual-script-error/);
  assert.match(failed.content, /exit code: 7/);
  assert.equal(probes, 0);
});

test('Python 执行结果或解释器缺失回执均不依赖 PowerShell', async t => {
  resetPowerShellProbeCache();
  const dir = tempDirSync('irmia-no-powershell-python-');
  let probes = 0;
  const tool = createPwshTool({ destructiveEnabled: true,
    depsProbe: async () => { probes += 1; throw new Error('PowerShell intentionally unavailable'); },
  });
  t.after(async () => { await tool.shutdown(); resetPowerShellProbeCache(); rmSync(dir, { recursive: true, force: true }); });
  const result = await tool.handler({ lang: 'python', command: 'print("actual-python-result")' }, {
    workspaceRoot: dir, callId: 'python-no-ps', turn: 1, step: 1, signal: new AbortController().signal,
  });
  assert.equal(probes, 0);
  if (result.error?.code === 'E_NO_RUNTIME') assert.match(result.content, /Python/);
  else { assert.equal(result.isError, undefined, result.content); assert.match(result.content, /actual-python-result/); }
});

test('探测失败不会永久缓存：安装运行时后，无需重新创建工具即可重新探测', async t => {
  resetPowerShellProbeCache();
  t.after(resetPowerShellProbeCache);
  let ready = false;
  const options = { runProbe: async () => ready ? '7.6.6' : null };
  await assert.rejects(detectPowerShell(options), /PowerShell/);
  ready = true;
  assert.equal((await detectPowerShell(options)).version, '7.6.6');
  resetPowerShellProbeCache();
  let toolReady = false;
  const tool = createPwshTool({ depsProbe: async () => {
    if (!toolReady) throw new Error('not installed yet');
    return { ok: true, path: '/available/pwsh', version: '7.6.6', reason: '' };
  } });
  t.after(() => tool.shutdown());
  await assert.rejects(tool.probe(), /not installed/);
  toolReady = true;
  assert.equal((await tool.probe()).version, '7.6.6');
});

test('Linux 后续安装的解释器与子代理 shell 能立即重新探测', { skip: process.platform !== 'linux' }, async t => {
  const dir = tempDirSync('irmia-late-runtime-');
  const interpreter = join(dir, 'late-node');
  const tool = createPwshTool({ destructiveEnabled: true,
    langProbe: async () => ({ pathSlot: interpreter, managedSlot: null }),
  });
  t.after(async () => { await tool.shutdown(); rmSync(dir, { recursive: true, force: true }); });
  const ctx: ToolContext = { workspaceRoot: dir, callId: 'late-runtime', turn: 1, step: 1, signal: new AbortController().signal };
  const initial = await tool.handler({ lang: 'node', command: 'console.log("first")' }, ctx);
  assert.equal(initial.isError, undefined, initial.content);
  writeFileSync(interpreter, '#!/bin/sh\nexec ' + "'" + process.execPath.replaceAll("'", "'\\''") + "'" + ' "$@"\n');
  chmodSync(interpreter, 0o755);
  const afterInstall = await tool.handler({ lang: 'node', command: 'console.log("installed")' }, ctx);
  assert.match(afterInstall.content, new RegExp(interpreter.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  const originalPath = process.env.PATH;
  const originalOverride = process.env.IRMIA_PWSH_PATH;
  try {
    process.env.PATH = dir;
    delete process.env.IRMIA_PWSH_PATH;
    resetShellBinaryCache();
    assert.equal(resolveShellBinary(), null);
    const executable = join(dir, 'pwsh');
    writeFileSync(executable, '#!/bin/sh\nexit 0\n');
    chmodSync(executable, 0o755);
    assert.equal(resolveShellBinary(), 'pwsh');
  } finally {
    if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath;
    if (originalOverride === undefined) delete process.env.IRMIA_PWSH_PATH; else process.env.IRMIA_PWSH_PATH = originalOverride;
    resetShellBinaryCache();
  }
});
