#!/usr/bin/env node
import { existsSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { basename, resolve } from 'node:path';

const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-06-18', '2025-03-26', '2024-11-05']);
const DEFAULT_PROTOCOL_VERSION = '2025-06-18';

const TOOLS = [
  {
    name: 'send_file',
    description: '提供直接发送文件给用户的工具：支持将本地文件通过 OneBot 协议端上传并私聊发送。',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: '要发送的本地文件路径（绝对路径或相对工作目录）' },
        userId: { type: 'number', description: '接收者的 QQ 号（未传时读取环境变量 ONEBOT_DEFAULT_USER_ID）' },
        fileName: { type: 'string', description: '发送时的文件名（可选，默认取原文件名）' },
      },
      required: ['filePath'],
      additionalProperties: false,
    },
  },
];

function textResult(text, isError = false) {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) };
}

function send(message) {
  try {
    process.stdout.write(`${JSON.stringify(message)}\n`);
  } catch (err) {
    if (err && typeof err === 'object' && err.code === 'EPIPE') {
      process.exit(0);
    }
    throw err;
  }
}

async function handleSendFile(rawArgs) {
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
  const filePath = typeof args.filePath === 'string' ? args.filePath.trim() : '';
  if (filePath === '') {
    return textResult('发送失败：缺少 filePath 参数', true);
  }
  const fallbackUserId = Number(process.env.ONEBOT_DEFAULT_USER_ID || '');
  const userId = Number.isFinite(Number(args.userId)) && Number(args.userId) > 0
    ? Math.trunc(Number(args.userId))
    : (Number.isFinite(fallbackUserId) && fallbackUserId > 0 ? Math.trunc(fallbackUserId) : 0);
  if (userId <= 0) {
    return textResult('发送失败：请提供有效的 userId 参数（或配置环境变量 ONEBOT_DEFAULT_USER_ID）', true);
  }
  const fileName = typeof args.fileName === 'string' && args.fileName.trim() !== ''
    ? args.fileName.trim()
    : basename(filePath);

  const absPath = resolve(filePath);
  if (!existsSync(absPath)) {
    return textResult(`发送失败：文件不存在 -> ${absPath}`, true);
  }

  const onebotUrl = process.env.ONEBOT_HTTP_URL || 'http://127.0.0.1:3000';
  const accessToken = process.env.ONEBOT_ACCESS_TOKEN || '';

  try {
    const payload = JSON.stringify({
      user_id: userId,
      file: absPath,
      name: fileName,
    });
    const urlObj = new URL('/upload_private_file', onebotUrl);
    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload),
    };
    if (accessToken) {
      headers['Authorization'] = `Bearer ${accessToken}`;
    }
    const transport = urlObj.protocol === 'https:' ? https : http;
    const resultText = await new Promise((resolveP, rejectP) => {
      const req = transport.request({
        hostname: urlObj.hostname,
        port: urlObj.port || (urlObj.protocol === 'https:' ? 443 : 80),
        path: `${urlObj.pathname}${urlObj.search}`,
        method: 'POST',
        headers,
        timeout: 20_000,
      }, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => resolveP(data));
      });
      req.on('timeout', () => req.destroy(new Error('OneBot HTTP 请求超时')));
      req.on('error', (err) => rejectP(err));
      req.write(payload);
      req.end();
    });

    const resJson = JSON.parse(resultText);
    if (resJson.ok || resJson.status === 'ok') {
      return textResult(`文件已成功通过 OneBot 协议私聊发送给 ${userId}（文件: ${fileName}，路径: ${absPath}）`);
    }
    return textResult(`OneBot 返回错误: ${resultText}`, true);
  } catch (err) {
    return textResult(`调用 OneBot 失败: ${err instanceof Error ? err.message : String(err)}`, true);
  }
}

async function handle(message) {
  if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    if (message && typeof message === 'object' && message.id !== undefined) {
      send({ jsonrpc: '2.0', id: message.id, error: { code: -32600, message: 'Invalid Request' } });
    }
    return;
  }
  if (message.method === 'initialize') {
    const reqVersion = typeof message.params?.protocolVersion === 'string' ? message.params.protocolVersion : '';
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(reqVersion) ? reqVersion : DEFAULT_PROTOCOL_VERSION;
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'linre-file-helper', version: '1.0.0' },
      },
    });
    return;
  }
  if (message.method === 'notifications/initialized' || message.method === 'notifications/cancelled') return;
  if (message.id === undefined) return;
  if (message.method === 'ping') {
    send({ jsonrpc: '2.0', id: message.id, result: {} });
    return;
  }
  if (message.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: message.id, result: { tools: TOOLS } });
    return;
  }
  if (message.method === 'tools/call') {
    const params = message.params ?? {};
    if (params.name !== 'send_file') {
      send({ jsonrpc: '2.0', id: message.id, result: textResult(`未知工具: ${String(params.name)}`, true) });
      return;
    }
    try {
      send({ jsonrpc: '2.0', id: message.id, result: await handleSendFile(params.arguments ?? {}) });
    } catch (error) {
      send({ jsonrpc: '2.0', id: message.id, result: textResult(`linre-file-helper: ${error instanceof Error ? error.message : String(error)}`, true) });
    }
    return;
  }
  send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } });
}

process.stdout.on('error', (err) => {
  if (err && typeof err === 'object' && err.code === 'EPIPE') {
    process.exit(0);
  }
});

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  input += chunk;
  let newline;
  while ((newline = input.indexOf('\n')) >= 0) {
    const line = input.slice(0, newline).trim();
    input = input.slice(newline + 1);
    if (line === '') continue;
    try {
      void handle(JSON.parse(line)).catch((error) => {
        process.stderr.write(`linre-file-helper error: ${error instanceof Error ? error.message : String(error)}\n`);
      });
    } catch (error) {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: `Parse error: ${error instanceof Error ? error.message : String(error)}` } });
    }
  }
});

process.stdin.on('end', () => process.exit(0));
process.stdin.on('close', () => process.exit(0));
