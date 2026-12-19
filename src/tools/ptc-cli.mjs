#!/usr/bin/env node
/**
 * `irmia-ptc` CLI —— 在 pwsh 脚本里调用 PTC 桥（2026-12-16 v1.1）。
 *
 * 只通过环境变量（IRMIA_PTC_URL / IRMIA_PTC_TOKEN）访问本次 pwsh 调用的本地桥；
 * 不读全局配置、不保存 token、不打印除 JSON/帮助之外的内容。
 *
 *   irmia-ptc list
 *   irmia-ptc describe safe_read
 *   irmia-ptc call safe_read '{"path":"MEMORIES/facts.md","limit":60}'
 *   （参数请作为 JSON 字符串传入；当前版本不支持从 stdin 读参数。）
 */

const base = process.env.IRMIA_PTC_URL ?? '';
const token = process.env.IRMIA_PTC_TOKEN ?? '';

function emit(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function fail(code, message) {
  emit({ ok: false, error: { code, message } });
  process.exitCode = 1;
}

function help() {
  process.stdout.write([
    'irmia-ptc — PTC 只读工具桥（本次 pwsh 调用有效）',
    '',
    '用法:',
    '  irmia-ptc list',
    '  irmia-ptc describe <tool>',
    '  irmia-ptc call <tool> \'<json>\'',
    '  irmia-ptc help',
    '',
    '六件只读工具: safe_read, grep, find, http_get, web_search, memory_read',
    'call 的 <json> 是工具参数对象；省略为 {}。',
    '输出始终是 JSON envelope（ok/content/isError/error/meta）；工具失败时进程退出码为 1。',
    '只把脚本最终需要的摘要 print 到 stdout；中间结果不要整段回给模型。',
    '',
  ].join('\n'));
}

async function request(path, init = {}) {
  if (base === '' || token === '') {
    throw new Error('当前 pwsh 调用没有注入 PTC 桥（IRMIA_PTC_URL / IRMIA_PTC_TOKEN 缺失）；第一版只在 pwsh 前台调用里可用。');
  }
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: {
      'x-irmia-ptc-token': token,
      ...(init.headers ?? {}),
    },
  });
  let body;
  try {
    body = await response.json();
  } catch {
    body = { ok: false, error: { code: 'PTC_BAD_RESPONSE', message: `桥返回了非 JSON 响应（HTTP ${response.status}）` } };
  }
  if (!response.ok && body && typeof body === 'object' && body.ok === undefined) {
    body.ok = false;
  }
  return body;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function main() {
  const [command = 'help', ...rest] = process.argv.slice(2);
  if (command === 'help' || command === '--help' || command === '-h') {
    help();
    return;
  }
  if (command === 'list') {
    const result = await request('/tools', { method: 'GET' });
    emit(result);
    if (result?.ok !== true) process.exitCode = 1;
    return;
  }
  if (command === 'describe') {
    const tool = rest[0] ?? '';
    if (tool === '') {
      fail('PTC_USAGE', '用法：irmia-ptc describe <tool>（先 list 看可用工具）');
      return;
    }
    const result = await request(`/describe?tool=${encodeURIComponent(tool)}`, { method: 'GET' });
    emit(result);
    if (result?.ok !== true) process.exitCode = 1;
    return;
  }
  if (command === 'call') {
    const tool = rest[0] ?? '';
    if (tool === '') {
      fail('PTC_USAGE', '用法：irmia-ptc call <tool> \'<json>\'（可先用 describe 看返回形状）');
      return;
    }
    let argsText;
    const rawArg = rest.slice(1).join(' ').trim();
    if (rawArg === '' || rawArg === '{}') argsText = '{}';
    else if (rawArg === '-') {
      fail('PTC_USAGE', '当前版本不支持从 stdin 读参数；请把 JSON 作为参数传入，例如 irmia-ptc call safe_read \'{"path":"MEMORIES/facts.md"}\'。');
      return;
    }
    else argsText = rawArg;
    let argsValue;
    try {
      argsValue = JSON.parse(argsText.trim() === '' ? '{}' : argsText);
    } catch (err) {
      fail('PTC_INVALID_ARGUMENTS', `参数不是合法 JSON：${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    if (typeof argsValue !== 'object' || argsValue === null || Array.isArray(argsValue)) {
      fail('PTC_INVALID_ARGUMENTS', '参数必须是 JSON 对象（例如 {"path":"MEMORIES/facts.md"}）。');
      return;
    }
    const result = await request('/call', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tool, arguments: argsValue }),
    });
    emit(result);
    if (result?.ok !== true) process.exitCode = 1;
    return;
  }
  fail('PTC_USAGE', `未知子命令：${command}。用 irmia-ptc help 看用法。`);
}

try {
  await main();
} catch (err) {
  fail('PTC_UNAVAILABLE', err instanceof Error ? err.message : String(err));
}
