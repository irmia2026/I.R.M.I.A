import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { deflateSync } from 'node:zlib';

import { AfterCommitEventBus } from '../src/adapter/event-bus.ts';
import { AdapterSupervisor } from '../src/adapter/supervisor.ts';
import { createMediaDispatcher, type StickerMediaRequest } from '../src/channel/media-poster.ts';
import type { ChannelAdapter } from '../src/channel/qq-official.ts';
import { defaultConfig } from '../src/config/config.ts';
import { EventLog } from '../src/log/event-log.ts';
import { emptyProjection } from '../src/log/types.ts';
import { PluginManager } from '../src/plugin/manager.ts';
import { jsonBodyOf } from './helpers/http.ts';
import {
  checkConfirmHeader,
  requiredConfirmPhrase,
  resolvePluginResponseFilePath,
  sanitizePluginResponseHeaders,
} from '../src/plugin/route-registry.ts';
import { composePluginRuntime } from '../src/plugin/runtime.ts';
import { TimerStore } from '../src/wake/timer-store.ts';
import { startWebServer } from '../src/web/server.ts';
import { tempDirSync } from './helpers/temp-dirs.ts';

const BUILTIN_STICKERS_DIR = resolve('plugins/builtin/linre-stickers');
const BUILTIN_AFFECT_DIR = resolve('plugins/builtin/linre-affect');

function enableBuiltin(manager: PluginManager, sourceDir: string): { id: string; contentHash: string } {
  const pkg = manager.install(sourceDir);
  manager.confirm(pkg.manifest.id, pkg.contentHash);
  manager.setEnabled(pkg.manifest.id, pkg.contentHash, true);
  manager.markApplied();
  return { id: pkg.manifest.id, contentHash: pkg.contentHash };
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

/** 生成合法且视觉指纹不同的 64x64 RGB PNG，保证通过 magic bytes、尺寸与防重校验 */
function makeDistinctPng(seed: number, width = 64, height = 64): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 3;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y += 1) {
    const row = y * (stride + 1);
    raw[row] = 0; // filter none
    for (let x = 0; x < width; x += 1) {
      const idx = row + 1 + x * 3;
      const pattern = ((x * (seed * 7 + 3) + y * (seed * 11 + 5)) ^ ((x >> 2) * seed * 19)) & 0xff;
      raw[idx] = (pattern + seed * 41) & 0xff;
      raw[idx + 1] = ((255 - pattern) + seed * 17) & 0xff;
      raw[idx + 2] = ((x * 3 + y * 5 + seed * 73) & 0xff);
    }
  }
  const idat = deflateSync(raw);
  return Buffer.concat([
    sig,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', idat),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

test('linre-stickers 声明式路由、分页筛选计数、图片 filePath、审核回收区、命令、情绪联动与熔断全链路', async (t) => {
  const root = tempDirSync('linre-stickers-route-');
  const pluginsDir = join(root, 'plugins');
  const hostDataDir = join(root, 'data');
  const pluginDataDir = join(hostDataDir, 'plugin-data', 'linre-stickers');
  const manager = new PluginManager(pluginsDir);
  enableBuiltin(manager, BUILTIN_STICKERS_DIR);

  const composed = composePluginRuntime(manager);
  assert.deepEqual(composed.routes.warnings, []);

  // 路由与命令注册断言
  const listMatch = composed.routes.matchRoute('/api/stickers', 'GET');
  assert.equal(listMatch.kind, 'matched');
  assert.equal(listMatch.entry.pluginId, 'linre-stickers');
  assert.equal(listMatch.entry.maxBodyBytes, 16 * 1024 * 1024);
  assert.equal(listMatch.entry.bodyKind, 'any');

  const delMatch = composed.routes.matchRoute('/api/stickers/abc123', 'DELETE');
  assert.equal(delMatch.kind, 'matched');
  assert.equal(requiredConfirmPhrase(delMatch.entry, 'DELETE'), 'sticker-delete');
  assert.equal(checkConfirmHeader('sticker-delete', undefined).ok, false);
  assert.equal(checkConfirmHeader('sticker-delete', 'sticker-delete').ok, true);

  const purgeCmd = composed.routes.matchCommand('stickers-purge', 'DELETE');
  assert.equal(purgeCmd.kind, 'matched');
  assert.equal(purgeCmd.entry.confirm, 'stickers-purge');

  const harvestCmd = composed.routes.matchCommand('sticker-harvest', 'POST');
  assert.equal(harvestCmd.kind, 'matched');
  assert.equal(harvestCmd.entry.confirm, null);

  const adapter = composed.adapters.find((a) => a.pluginId === 'linre-stickers');
  assert.ok(adapter);
  assert.ok(adapter.capabilities.includes('core.route'));

  const eventBus = new AfterCommitEventBus();
  const appendedEvents: Array<Record<string, unknown>> = [];
  let vlmMode: 'reject' | 'approve' = 'reject';
  const supervisor = new AdapterSupervisor({
    eventBus,
    onModelRequest: async () => {
      if (vlmMode === 'reject') {
        return { text: JSON.stringify({ isSticker: false }) };
      }
      return {
        text: JSON.stringify({
          isSticker: true,
          emotion: '开心',
          tags: ['开心', '好耶'],
          caption: '开心撒花',
          intensity: 4,
          confidence: 0.92,
        }),
      };
    },
    onEventAppend: (_pluginId, _hash, payload) => {
      appendedEvents.push(payload as Record<string, unknown>);
      return null;
    },
  });
  t.after(async () => {
    await supervisor.stop();
  });

  await supervisor.start([{
    id: adapter.pluginId,
    version: adapter.version,
    contentHash: adapter.contentHash,
    worker: adapter.worker,
    capabilities: adapter.capabilities,
    env: { LINRE_STICKERS_VLM_GAP_MS: '0' },
    config: { dataDir: pluginDataDir, ownerIds: ['owner-1'] },
  }]);

  // 1. POST /api/stickers 非表情包返回 400 not-sticker
  const png1 = makeDistinctPng(1);
  const rejectRes = await supervisor.handleHttp('linre-stickers', {
    method: 'POST',
    path: '/api/stickers',
    route: '/api/stickers',
    relativePath: '',
    query: {},
    body: { mime: 'image/png', data: png1.toString('base64') },
  });
  assert.equal(rejectRes.kind, 'json');
  assert.equal(rejectRes.status, 400);
  assert.equal((rejectRes.body as Record<string, unknown>)['code'], 'not-sticker');

  // 2. POST /api/stickers 正常 VLM 打标入 pending + 重复上传去重
  vlmMode = 'approve';
  const upload1 = await supervisor.handleHttp('linre-stickers', {
    method: 'POST',
    path: '/api/stickers',
    route: '/api/stickers',
    relativePath: '',
    query: {},
    body: { mime: 'image/png', data: png1.toString('base64') },
  });
  assert.equal(upload1.kind, 'json');
  assert.equal(upload1.status, 201);
  const entry1 = (upload1.body as Record<string, unknown>)['entry'] as Record<string, unknown>;
  const id1 = String(entry1['id']);
  assert.equal(entry1['status'], 'pending');
  assert.equal(entry1['emotion'], '开心');
  assert.equal(entry1['intensity'], 'strong');
  assert.equal(entry1['imageUrl'], `/api/stickers/${id1}/image`);

  const dupUpload = await supervisor.handleHttp('linre-stickers', {
    method: 'POST',
    path: '/api/stickers',
    route: '/api/stickers',
    relativePath: '',
    query: {},
    body: { mime: 'image/png', data: png1.toString('base64') },
  });
  assert.equal(dupUpload.kind, 'json');
  assert.equal(dupUpload.status, 200);
  assert.equal((dupUpload.body as Record<string, unknown>)['duplicate'], true);

  // 上传另外两张不同图（手动标签 难过 / 得意）
  const png2 = makeDistinctPng(2);
  const upload2 = await supervisor.handleHttp('linre-stickers', {
    method: 'POST',
    path: '/api/stickers',
    route: '/api/stickers',
    relativePath: '',
    query: {},
    body: { mime: 'image/png', data: png2.toString('base64'), emotion: '难过', tags: ['难过', '委屈'], skipVlm: true },
  });
  assert.equal(upload2.status, 201);
  const id2 = String((jsonBodyOf(upload2)['entry'] as Record<string, unknown>)['id']);

  const png3 = makeDistinctPng(3);
  const upload3 = await supervisor.handleHttp('linre-stickers', {
    method: 'POST',
    path: '/api/stickers',
    route: '/api/stickers',
    relativePath: '',
    query: {},
    body: { mime: 'image/png', data: png3.toString('base64'), emotion: '得意', tags: ['得意'], skipVlm: true },
  });
  assert.equal(upload3.status, 201);
  const id3 = String((jsonBodyOf(upload3)['entry'] as Record<string, unknown>)['id']);

  // 3. GET /api/stickers/:id/image 受控 filePath 响应 + 沙箱校验 + nosniff
  const imgRes = await supervisor.handleHttp('linre-stickers', {
    method: 'GET',
    path: `/api/stickers/${id1}/image`,
    route: '/api/stickers/',
    relativePath: `${id1}/image`,
    query: {},
  });
  assert.equal(imgRes.kind, 'file');
  assert.equal(imgRes.status, 200);
  assert.equal(imgRes.contentType, 'image/png');
  const safePath = resolvePluginResponseFilePath(imgRes.filePath, {
    dataDir: hostDataDir,
    pluginId: 'linre-stickers',
    pluginDataDir,
  });
  assert.deepEqual(readFileSync(safePath), png1);
  const safeHeaders = sanitizePluginResponseHeaders(imgRes.headers);
  assert.equal(safeHeaders['x-content-type-options'], 'nosniff');

  // 4. PATCH 审核：空标签批准被拒，合法批准后验证分页/筛选/整库计数
  const badApprove = await supervisor.handleHttp('linre-stickers', {
    method: 'PATCH',
    path: `/api/stickers/${id1}`,
    route: '/api/stickers/',
    relativePath: id1,
    query: {},
    body: { status: 'approved', tags: [] },
  });
  assert.equal(badApprove.status, 400);
  assert.equal(jsonBodyOf(badApprove)['code'], 'tags-required');

  const okApprove1 = await supervisor.handleHttp('linre-stickers', {
    method: 'PATCH',
    path: `/api/stickers/${id1}`,
    route: '/api/stickers/',
    relativePath: id1,
    query: {},
    body: { status: 'approved', note: '很可爱' },
  });
  assert.equal(okApprove1.status, 200);

  const okApprove2 = await supervisor.handleHttp('linre-stickers', {
    method: 'PATCH',
    path: `/api/stickers/${id2}`,
    route: '/api/stickers/',
    relativePath: id2,
    query: {},
    body: { status: 'approved' },
  });
  assert.equal(okApprove2.status, 200);

  // 分页 & 整库 counts / tags
  const page1Res = await supervisor.handleHttp('linre-stickers', {
    method: 'GET',
    path: '/api/stickers',
    route: '/api/stickers',
    relativePath: '',
    query: { status: 'approved', page: '1', pageSize: '1' },
  });
  assert.equal(page1Res.kind, 'json');
  const page1Body = page1Res.body as Record<string, unknown>;
  assert.equal((page1Body['items'] as unknown[]).length, 1);
  assert.equal(page1Body['total'], 2);
  assert.equal(page1Body['totalPages'], 2);
  const counts = page1Body['counts'] as Record<string, number>;
  assert.equal(counts['approved'], 2);
  assert.equal(counts['pending'], 1);
  const tags = page1Body['tags'] as Record<string, number>;
  assert.equal(tags['开心'], 1);
  assert.equal(tags['难过'], 1);
  assert.equal(tags['得意'], 0);

  // 按标签筛选
  const tagFilterRes = await supervisor.handleHttp('linre-stickers', {
    method: 'GET',
    path: '/api/stickers',
    route: '/api/stickers',
    relativePath: '',
    query: { tag: '难过' },
  });
  const tagItems = jsonBodyOf(tagFilterRes)['items'] as Array<Record<string, unknown>>;
  assert.equal(tagItems.length, 1);
  assert.equal(tagItems[0]!['id'], id2);

  // 5. 回收区 DELETE + stickers-purge + sticker-harvest 命令
  const delRes = await supervisor.handleHttp('linre-stickers', {
    method: 'DELETE',
    path: `/api/stickers/${id3}`,
    route: '/api/stickers/',
    relativePath: id3,
    query: {},
  });
  assert.equal(delRes.status, 200);
  assert.equal(jsonBodyOf(delRes)['status'], 'rejected');

  const purgeRes = await supervisor.runCommand('linre-stickers', {
    command: 'stickers-purge',
    method: 'DELETE',
    payload: { all: true },
  });
  assert.equal(purgeRes.status, 200);
  assert.equal(jsonBodyOf(purgeRes)['purgedCount'], 1);

  const harvestRes = await supervisor.runCommand('linre-stickers', {
    command: 'sticker-harvest',
    method: 'POST',
    payload: { enabled: false },
  });
  assert.equal(harvestRes.status, 200);
  assert.equal(jsonBodyOf(harvestRes)['harvestEnabled'], false);

  // 6. 事件倒序与 plugin/linre-stickers/* 合法格式校验
  const eventsRes = await supervisor.handleHttp('linre-stickers', {
    method: 'GET',
    path: '/api/stickers/events',
    route: '/api/stickers/events',
    relativePath: '',
    query: { limit: '20' },
  });
  const eventItems = jsonBodyOf(eventsRes)['items'] as Array<Record<string, unknown>>;
  assert.ok(eventItems.length >= 4);
  assert.equal(eventItems[0]!['type'], 'sticker/harvest', '最新事件应排在首位（倒序）');
  assert.ok(appendedEvents.length >= 4);
  for (const ev of appendedEvents) {
    assert.ok(String(ev['type']).startsWith('plugin/linre-stickers/'), `非法事件名: ${String(ev['type'])}`);
    const data = ev['data'] as Record<string, unknown>;
    assert.equal(typeof data['text'], 'string');
    assert.ok((data['text'] as string).trim().length > 0);
  }

  // 7. 情绪联动（plugin/linre-affect/appraised）+ 6 道门禁 + 全局冷却不预扣 + 5 轮兜底 + 严肃避让
  const baseNow = Date.now();
  await supervisor.handleHttp('linre-stickers', {
    method: 'PATCH',
    path: '/api/stickers/settings',
    route: '/api/stickers/settings',
    relativePath: '',
    query: {},
    body: { cooldownSeconds: 60, passiveProbability: 0.5, minTurnsBetween: 1, fallbackAfterSpeaks: 5 },
  });

  // 推送 internal 情绪事件（验证 adapterEventView 放行 + 监听名修复）
  eventBus.publishAfterCommit({
    seq: 20,
    ts: new Date(baseNow).toISOString(),
    type: 'plugin/linre-affect/appraised',
    visibility: 'internal',
    data: { text: '心绪：有点低落', dominant: 'sadness', reasonCode: 'calm_chat' },
  });
  await new Promise((r) => setTimeout(r, 80));

  // 被动选图命中「难过」，且未 commit 时不预扣冷却
  const sel1 = await supervisor.request('linre-stickers', 'sticker/select', {
    mode: 'passive',
    turn: 1,
    nowMs: baseNow,
    rng: 0.1,
  }) as Record<string, unknown>;
  assert.equal(sel1['send'], true);
  assert.equal(sel1['id'], id2);

  const selAgainNoCommit = await supervisor.request('linre-stickers', 'sticker/select', {
    mode: 'passive',
    turn: 1,
    nowMs: baseNow + 1_000,
    rng: 0.1,
  }) as Record<string, unknown>;
  assert.equal(selAgainNoCommit['send'], true, '未 commit 前不应预扣全局冷却');

  // commit 后触发全局冷却熔断 & 单轮上限
  const commitRes = await supervisor.request('linre-stickers', 'sticker/commit', {
    id: id2,
    turn: 1,
    mode: 'passive',
    nowMs: baseNow + 1_000,
  }) as Record<string, unknown>;
  assert.equal(commitRes['ok'], true);
  assert.equal(commitRes['useCount'], 1);

  const blockedByCooldown = await supervisor.request('linre-stickers', 'sticker/select', {
    mode: 'active',
    tag: '开心',
    turn: 2,
    nowMs: baseNow + 10_000,
    rng: 0.0,
  }) as Record<string, unknown>;
  assert.equal(blockedByCooldown['send'], false);
  assert.equal(blockedByCooldown['reason'], 'cooldown');

  const blockedByTurn = await supervisor.request('linre-stickers', 'sticker/select', {
    mode: 'active',
    tag: '开心',
    turn: 1,
    nowMs: baseNow + 120_000,
    rng: 0.0,
  }) as Record<string, unknown>;
  assert.equal(blockedByTurn['send'], false);
  assert.equal(blockedByTurn['reason'], 'turn-limit');

  // 主动模式 before:开心 + 未知标签
  const activeBefore = await supervisor.request('linre-stickers', 'sticker/select', {
    mode: 'active',
    tag: 'before:开心',
    turn: 3,
    nowMs: baseNow + 120_000,
    rng: 0.0,
  }) as Record<string, unknown>;
  assert.equal(activeBefore['send'], true);
  assert.equal(activeBefore['position'], 'before');
  assert.equal(activeBefore['id'], id1);

  const unknownTag = await supervisor.request('linre-stickers', 'sticker/select', {
    mode: 'active',
    tag: '不存在的情绪标签xyz',
    turn: 3,
    nowMs: baseNow + 120_000,
    rng: 0.0,
  }) as Record<string, unknown>;
  assert.equal(unknownTag['send'], false);
  assert.equal(unknownTag['reason'], 'unknown-tag');

  // 严肃语境避让
  const seriousSkip = await supervisor.request('linre-stickers', 'sticker/select', {
    mode: 'passive',
    turn: 4,
    nowMs: baseNow + 200_000,
    rng: 0.0,
    recentToolFailure: true,
  }) as Record<string, unknown>;
  assert.equal(seriousSkip['send'], false);
  assert.equal(seriousSkip['reason'], 'serious-context');

  // 连续 5 次 speak/sent 触发 5 轮兜底（即使 rng=0.99 超过 passiveProbability）
  for (let i = 0; i < 5; i += 1) {
    eventBus.publishAfterCommit({
      seq: 30 + i,
      ts: new Date(baseNow + 210_000 + i * 1000).toISOString(),
      type: 'speak/sent',
      visibility: 'internal',
      data: { text: `纯文字第 ${i + 1} 轮` },
    });
  }
  await new Promise((r) => setTimeout(r, 80));

  const fallbackPick = await supervisor.request('linre-stickers', 'sticker/select', {
    mode: 'passive',
    turn: 10,
    nowMs: baseNow + 300_000,
    rng: 0.99,
  }) as Record<string, unknown>;
  assert.equal(fallbackPick['send'], true);
  assert.equal(fallbackPick['fallback'], true);

  // 8. 兼容既有 /ui/stickers
  const uiRes = await supervisor.request('linre-stickers', 'ui/handle', {
    path: '/ui/stickers',
    query: { tab: 'approved' },
  }) as { title: string; blocks: unknown[] };
  assert.equal(uiRes.title, '表情包');
  assert.ok(Array.isArray(uiRes.blocks) && uiRes.blocks.length >= 2);
});

test('createMediaDispatcher 对 OneBot 通道透传表情包 isSticker 与 sub_type=1 标记', async () => {
  const captured: Array<Record<string, unknown>> = [];
  const fakeOneBot: ChannelAdapter & {
    sendMediaTo: (
      chatType: string,
      chatId: string,
      media: Record<string, unknown>,
    ) => Promise<{ ok: true; messageId: string }>;
  } = {
    name: 'onebot',
    async start() {},
    async stop() {},
    async sendText() {
      return { ok: true as const, messageId: 'm-text-stub', passive: false, msgSeq: 0 };
    },
    async sendMediaTo(_chatType, _chatId, media) {
      captured.push(media);
      return { ok: true, messageId: 'm-sticker-1' };
    },
  };

  const dispatcher = createMediaDispatcher(new Map([['onebot', fakeOneBot]]));
  const req: StickerMediaRequest = {
    fileType: 1,
    data: new Uint8Array([1, 2, 3, 4]),
    name: 'happy.png',
    isSticker: true,
  };
  const outcome = await dispatcher.post(
    { url: 'onebot:group:123456', idempotencyKey: 'k-1' },
    req,
  );
  assert.equal(outcome.ok, true);
  assert.equal(captured.length, 1);
  assert.equal(captured[0]!['isSticker'], true);
  assert.equal(captured[0]!['subType'], 1);
  assert.equal(captured[0]!['sub_type'], 1);
});

test('config-update 自动转发 stickers.* 与 affect.* 到插件热更新，且采收 VLM 携带聊天上文并拒脏标题', async (t) => {
  const root = tempDirSync('linre-plugin-settings-ctx-');
  const dataDir = join(root, 'data');
  const personaRoot = join(dataDir, 'persona');
  const pluginsDir = join(dataDir, 'plugins');
  const stickersDataDir = join(dataDir, 'plugin-data', 'linre-stickers');
  const affectDataDir = join(dataDir, 'plugin-data', 'linre-affect');
  const configPath = join(root, 'config.json');
  mkdirSync(personaRoot, { recursive: true });
  const initialConfigJson = `${JSON.stringify({ schemaVersion: 1 }, null, 2)}\n`;
  writeFileSync(configPath, initialConfigJson, 'utf8');

  const manager = new PluginManager(pluginsDir);
  enableBuiltin(manager, BUILTIN_STICKERS_DIR);
  enableBuiltin(manager, BUILTIN_AFFECT_DIR);
  const composed = composePluginRuntime(manager);

  const pngBytes = makeDistinctPng(77);
  const seenPrompts: string[] = [];
  let returnFakeUnread = true;

  const eventBus = new AfterCommitEventBus();
  const supervisor = new AdapterSupervisor({
    eventBus,
    onAssetResolve: async () => ({
      ok: true,
      mimeType: 'image/png',
      dataBase64: pngBytes.toString('base64'),
    }),
    onModelRequest: async (_spec, params) => {
      const rec = params as Record<string, unknown>;
      const prompt = String(rec['input'] ?? rec['prompt'] ?? '');
      seenPrompts.push(prompt);
      if (returnFakeUnread) {
        return {
          text: JSON.stringify({
            isSticker: true,
            emotion: '好奇',
            tags: ['动图'],
            caption: 'GIF动图(文本车道未附原图)',
            intensity: 3,
            confidence: 0.7,
          }),
        };
      }
      return {
        text: JSON.stringify({
          isSticker: true,
          emotion: '得意',
          tags: ['以撒', '血赚'],
          caption: '假博士换伤害笑麻了',
          intensity: 4,
          confidence: 0.92,
        }),
      };
    },
  });

  const stickerAdapter = composed.adapters.find((a) => a.pluginId === 'linre-stickers')!;
  const affectAdapter = composed.adapters.find((a) => a.pluginId === 'linre-affect')!;
  await supervisor.start([
    {
      id: stickerAdapter.pluginId,
      version: stickerAdapter.version,
      contentHash: stickerAdapter.contentHash,
      worker: stickerAdapter.worker,
      capabilities: stickerAdapter.capabilities,
      config: { dataDir: stickersDataDir, ownerIds: ['owner-1'] },
    },
    {
      id: affectAdapter.pluginId,
      version: affectAdapter.version,
      contentHash: affectAdapter.contentHash,
      worker: affectAdapter.worker,
      capabilities: affectAdapter.capabilities,
      config: { dataDir: affectDataDir, ownerIds: ['owner-1'] },
    },
  ]);

  const log = await EventLog.open(join(dataDir, 'events'));
  const server = await startWebServer({
    log,
    projection: emptyProjection(),
    config: defaultConfig(root),
    personaRoot,
    dataDir,
    timers: new TimerStore(join(dataDir, 'timers.json')),
    now: () => new Date(),
    uiToken: 'test-token',
    configPath,
    port: 0,
    pluginRoutes: () => composed.routes,
    adapterSupervisor: supervisor,
  });

  t.after(async () => {
    await server.close();
    log.close();
    await supervisor.stop();
  });

  const baseUrl = server.url();
  const authHeaders = {
    Authorization: 'Bearer test-token',
    'Content-Type': 'application/json',
    'X-Confirm': 'config-update',
  };

  // 1. config-update 修改 stickers.tagging.enabled / harvest.probability / cooldownSeconds 等，全部热生效且不动 config.json
  const rSticker = await fetch(`${baseUrl}/api/commands/config-update`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      fields: {
        'stickers.enabled': true,
        'stickers.tagging.enabled': false,
        'stickers.harvest.probability': 0.25,
        'stickers.activeProbability': 0.6,
        'stickers.cooldownSeconds': 90,
      },
    }),
  });
  assert.equal(rSticker.status, 200);
  const stickerResp = (await rSticker.json()) as Record<string, unknown>;
  assert.equal(stickerResp['ok'], true);
  assert.equal(stickerResp['requiresRestart'], false);
  assert.equal(readFileSync(configPath, 'utf8'), initialConfigJson, '不应向 config.json 写入插件字段');

  const listAfter = await fetch(`${baseUrl}/api/stickers`, { headers: { Authorization: 'Bearer test-token' } });
  assert.equal(listAfter.status, 200);
  const listJson = (await listAfter.json()) as { settings: Record<string, unknown> };
  assert.equal(listJson.settings['taggingEnabled'], false);
  assert.equal(listJson.settings['harvestProbability'], 0.25);
  assert.equal(listJson.settings['activeProbability'], 0.6);
  assert.equal(listJson.settings['cooldownSeconds'], 90);

  // 2. config-update 修改 affect.enabled & affect.evaluatorEnabled，立即在 GET /api/affect 生效
  const rAffect = await fetch(`${baseUrl}/api/commands/config-update`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      fields: { 'affect.enabled': false, 'affect.evaluatorEnabled': false },
    }),
  });
  assert.equal(rAffect.status, 200);
  const affectResp = (await rAffect.json()) as Record<string, unknown>;
  assert.equal(affectResp['ok'], true);
  assert.equal(affectResp['requiresRestart'], false);

  const affectGet = await fetch(`${baseUrl}/api/affect`, { headers: { Authorization: 'Bearer test-token' } });
  const affectView = (await affectGet.json()) as Record<string, unknown>;
  assert.equal(affectView['enabled'], false);
  assert.equal(affectView['evaluatorEnabled'], false);

  // 3. 重新打开自动打标并调回 100% 采收概率，验证采收携带同会话上文 + 拦截「文本车道未附原图」假响应
  await fetch(`${baseUrl}/api/commands/config-update`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      fields: { 'stickers.tagging.enabled': true, 'stickers.harvest.probability': 1 },
    }),
  });

  // 先往群 1082285662 灌两条聊天上文
  eventBus.publishAfterCommit({
    seq: 101,
    ts: new Date().toISOString(),
    type: 'channel/message',
    visibility: 'model',
    data: { chatId: '1082285662', person: 'u1', nickname: '妈', text: '这把以撒出了假博士' },
  });
  eventBus.publishAfterCommit({
    seq: 102,
    ts: new Date().toISOString(),
    type: 'channel/message',
    visibility: 'model',
    data: { chatId: '1082285662', person: 'u2', nickname: '群友A', text: '血赚啊直接吃' },
  });
  // 第 1 次发图：VLM 返回脏标题「GIF动图(文本车道未附原图)」→ 必须被拦截、不入库
  eventBus.publishAfterCommit({
    seq: 103,
    ts: new Date().toISOString(),
    type: 'channel/message',
    visibility: 'model',
    data: {
      chatId: '1082285662',
      person: 'u2',
      nickname: '群友A',
      text: '笑死',
      attachments: [{ type: 'image', url: 'https://example.test/dirty.png', isSticker: true, name: 'x.png' }],
    },
  });
  await new Promise((r) => setTimeout(r, 350));
  assert.ok(seenPrompts.length >= 1);
  assert.match(seenPrompts[0]!, /这把以撒出了假博士/u, 'VLM 提示词必须带上该群最近聊天上文');
  assert.match(seenPrompts[0]!, /血赚啊直接吃/u);
  const afterDirty = (await (await fetch(`${baseUrl}/api/stickers`, { headers: { Authorization: 'Bearer test-token' } })).json()) as { items: unknown[] };
  assert.equal(afterDirty.items.length, 0, '含「文本车道未附原图」的假识图结果不得污染图库');

  // 第 2 次发图：正常 VLM 响应 → 成功入库并把 sourceContext 落盘，供后续 AI 重识复用
  returnFakeUnread = false;
  eventBus.publishAfterCommit({
    seq: 104,
    ts: new Date().toISOString(),
    type: 'channel/message',
    visibility: 'model',
    data: {
      chatId: '1082285662',
      person: 'u2',
      nickname: '群友A',
      text: '再来一张',
      attachments: [{ type: 'image', url: 'https://example.test/good.png', isSticker: true, name: 'good.png' }],
    },
  });
  // 等 VLM_MIN_GAP_MS（默认 3s）+ 异步处理
  const deadline = Date.now() + 8000;
  let storedItems: Array<Record<string, unknown>> = [];
  while (Date.now() < deadline) {
    const cur = (await (await fetch(`${baseUrl}/api/stickers`, { headers: { Authorization: 'Bearer test-token' } })).json()) as {
      items: Array<Record<string, unknown>>;
    };
    if (cur.items.length > 0) {
      storedItems = cur.items;
      break;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.equal(storedItems.length, 1, '正常 VLM 识别后应成功入库');
  assert.equal(storedItems[0]!['caption'], '假博士换伤害笑麻了');
  assert.match(String(storedItems[0]!['sourceContext'] ?? ''), /这把以撒出了假博士/u);
});
