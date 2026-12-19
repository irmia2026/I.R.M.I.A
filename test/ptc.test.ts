import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { buildOfflineCatalogRegistry } from '../src/tools/catalog.ts';
import { executeToolCalls, type ToolPlanGate } from '../src/tools/executor.ts';
import { PTC_ALLOWED_TOOLS } from '../src/tools/ptc-policy.ts';
import { createPtcRuntime } from '../src/tools/ptc.ts';
import { createPwshTool } from '../src/tools/pwsh.ts';
import { ToolRegistry } from '../src/tools/registry.ts';
import { defaultVisibility } from '../src/log/types.ts';

interface PtcEvent { type: string; data: Record<string, unknown>; visibility?: string }

async function makeRig() {
  const dataDir = mkdtempSync(join(tmpdir(), 'irmia-ptc-'));
  const workspaceRoot = join(dataDir, 'workspace');
  mkdirSync(workspaceRoot, { recursive: true });
  const sample = join(workspaceRoot, 'sample.md');
  writeFileSync(sample, '# 标题\n第一行内容\n第二行内容\n第三行内容\n', 'utf8');
  const offline = await buildOfflineCatalogRegistry(dataDir);
  const registry = new ToolRegistry();
  const registered: string[] = [];
  for (const name of PTC_ALLOWED_TOOLS) {
    const def = offline.registry.get(name);
    if (def !== null) { registry.register(def); registered.push(name); }
  }
  const events: PtcEvent[] = [];
  const ptc = createPtcRuntime({
    registry: () => registry,
    emit: (type, data, visibility) => events.push({ type, data: data as Record<string, unknown>, ...(visibility === undefined ? {} : { visibility }) }),
    dataDir,
  });
  const pwsh = createPwshTool({ destructiveEnabled: true, ptc });
  registry.register(pwsh);
  const cleanup = async (): Promise<void> => {
    await pwsh.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  };
  return { dataDir, workspaceRoot, sample, registry, registered, events, pwsh, cleanup };
}

async function runPwsh(
  rig: Awaited<ReturnType<typeof makeRig>>,
  command: string,
  opts: { persistent?: boolean; lang?: string; planGate?: ToolPlanGate; callId?: string } = {},
) {
  const calls: Array<{ name: string; arguments: string }> = [];
  const results: Array<{ name: string; status: string; isError: boolean; content: string }> = [];
  let seq = 0;
  const ctx = {
    registry: rig.registry,
    turn: 1,
    step: 1,
    workspaceRoot: rig.workspaceRoot,
    ...(opts.planGate === undefined ? {} : { planGate: opts.planGate }),
    onToolCall: (call: { name: string; arguments: string }) => {
      calls.push({ name: call.name, arguments: call.arguments });
      seq += 1;
      return seq;
    },
    onToolResult: (call: { name: string }, result: { status: string; isError?: boolean; content: string }) => {
      results.push({ name: call.name, status: result.status, isError: result.isError === true, content: result.content });
    },
    signal: new AbortController().signal,
  };
  const records = await executeToolCalls(
    [{
      callId: opts.callId ?? 'call_ptc_test',
      name: 'pwsh',
      arguments: JSON.stringify({
        command,
        ...(opts.lang === undefined ? {} : { lang: opts.lang }),
        persistent: opts.persistent ?? false,
        timeoutMs: 30_000,
      }),
    }],
    ctx as never,
  );
  return { record: records[0]!, calls, results };
}

test('PTC：irmia-ptc list/describe/call 在真实 pwsh 里跑通，嵌套事件 internal 且带 parentCallId', async () => {
  const rig = await makeRig();
  try {
    const sampleJson = JSON.stringify({ path: rig.sample.replace(/\\/g, '/'), limit: 3 });
    const command = [
      '$list = & irmia-ptc list | ConvertFrom-Json',
      '"tools=" + $list.tools.Count',
      '$desc = & irmia-ptc describe safe_read | ConvertFrom-Json',
      '"shape=" + [bool]$desc.returns + ":" + ($desc.examples.Count -gt 0)',
      `$r = & irmia-ptc call safe_read '${sampleJson}' | ConvertFrom-Json`,
      '"read=" + $r.ok + ":" + $r.content.Contains("第一行内容")',
      '$bad = & irmia-ptc call safe_edit \'{"path":"nope"}\' | ConvertFrom-Json',
      '"bad=" + $bad.ok + ":" + $bad.error.code',
      '"done"',
    ].join('; ');
    const { record } = await runPwsh(rig, command, { callId: 'call_ptc_main' });
    assert.equal(record.result.status, 'ok');
    assert.equal(record.result.isError, undefined);
    assert.match(record.result.content, new RegExp(`tools=${rig.registered.length}`, 'u'));
    assert.match(record.result.content, /shape=True:True/u);
    assert.match(record.result.content, /read=True:True/u);
    assert.match(record.result.content, /bad=False:PTC_TOOL_NOT_ALLOWED/u);

    assert.equal(defaultVisibility('ptc/call'), 'internal');
    assert.equal(defaultVisibility('ptc/result'), 'internal');
    const callEvents = rig.events.filter((e) => e.type === 'ptc/call');
    assert.equal(callEvents.length, 2, '两次 PTC call 都应审计（含被白名单拒绝的一次）');
    assert.equal(callEvents[0]?.data['parentCallId'], 'call_ptc_main');
    assert.equal(callEvents[0]?.data['tool'], 'safe_read');
    assert.equal(callEvents[1]?.data['tool'], 'safe_edit');
    assert.ok(rig.events.every((e) => e.type !== 'ptc/call' && e.type !== 'ptc/result' || e.visibility === 'internal'));
    const resultEvents = rig.events.filter((e) => e.type === 'ptc/result');
    assert.equal(resultEvents.length, 2);
    assert.equal(resultEvents[0]?.data['status'], 'ok');
    assert.equal(resultEvents[1]?.data['status'], 'denied');
    assert.equal(resultEvents[1]?.data['error'] && (resultEvents[1]!.data['error'] as { code: string }).code, 'PTC_TOOL_NOT_ALLOWED');
  } finally {
    await rig.cleanup();
  }
});

test('PTC：宿主 Plan/authz 门对嵌套调用同样生效（动态参数也拦）', async () => {
  const rig = await makeRig();
  try {
    const sampleJson = JSON.stringify({ path: rig.sample.replace(/\\/g, '/') });
    const planGate: ToolPlanGate = {
      intercept(call) {
        if (call.tool !== 'safe_read') return null;
        return { content: '嵌套调用被测试门拒绝', code: 'TEST_NESTED_DENIED', message: 'nested denied' };
      },
    };
    const command = [
      `$r = & irmia-ptc call safe_read '${sampleJson}' | ConvertFrom-Json`,
      '"denied=" + $r.ok + ":" + $r.error.code',
      '"done"',
    ].join('; ');
    const { record } = await runPwsh(rig, command, { planGate, callId: 'call_ptc_gate' });
    assert.equal(record.result.status, 'ok');
    assert.match(record.result.content, /denied=False:TEST_NESTED_DENIED/u);
    const res = rig.events.find((e) => e.type === 'ptc/result');
    assert.ok(res);
    assert.equal(res.data['status'], 'denied');
    assert.equal((res.data['error'] as { code: string }).code, 'TEST_NESTED_DENIED');
    assert.equal(rig.events.filter((e) => e.type === 'ptc/call').length, 1, '被门拒绝的调用仍应有 ptc/call 审计');
  } finally {
    await rig.cleanup();
  }
});

test('PTC：持久 pwsh 会话保留变量与 cwd，第二轮仍可调桥；node 档可用 IRMIA_PTC_NODE/CLI', async () => {
  const rig = await makeRig();
  try {
    const sampleJson = JSON.stringify({ path: rig.sample.replace(/\\/g, '/') });
    const first = await runPwsh(
      rig,
      '$x = 7; "set=$x"; $l = & irmia-ptc list | ConvertFrom-Json; "list=" + $l.tools.Count',
      { persistent: true, callId: 'call_ptc_persist_1' },
    );
    assert.equal(first.record.result.status, 'ok');
    assert.match(first.record.result.content, new RegExp(`set=7[\\s\\S]*list=${rig.registered.length}`, 'u'));
    const second = await runPwsh(
      rig,
      `"x=$x"; $r = & irmia-ptc call safe_read '${sampleJson}' | ConvertFrom-Json; "read=" + $r.ok; "path_hits=" + @($env:PATH -split ';' | Where-Object { $_ -eq $env:IRMIA_PTC_BIN }).Count`,
      { persistent: true, callId: 'call_ptc_persist_2' },
    );
    assert.equal(second.record.result.status, 'ok');
    assert.match(second.record.result.content, /x=7[\s\S]*read=True[\s\S]*path_hits=1/u);

    const nodeScript = [
      "const { execFileSync } = await import('node:child_process');",
      "const out = execFileSync(process.env.IRMIA_PTC_NODE, [process.env.IRMIA_PTC_CLI, 'list'], { encoding: 'utf8', env: process.env });",
      "console.log('node-tools=' + JSON.parse(out).tools.length);",
    ].join(' ');
    const nodeRun = await runPwsh(rig, nodeScript, { lang: 'node', callId: 'call_ptc_node' });
    assert.equal(nodeRun.record.result.status, 'ok');
    assert.match(nodeRun.record.result.content, new RegExp(`node-tools=${rig.registered.length}`, 'u'));
  } finally {
    await rig.cleanup();
  }
});
