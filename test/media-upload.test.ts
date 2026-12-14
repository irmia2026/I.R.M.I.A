import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';

import {
  MAX_IMAGE_UPLOAD_BYTES,
  MAX_TEXT_EXCERPT_CHARS,
  MAX_TEXT_UPLOAD_BYTES,
  handleMediaUploadRequest,
  processMediaUpload,
  validateManualAttachments,
} from '../src/web/media-upload.ts';
import { tempDirSync } from './helpers/temp-dirs.ts';

// 1x1 合法 PNG 字节
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
  'base64',
);

// 最小合法 JPEG 字节（SOI + APP0 + EOI）
const TINY_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
  0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);

test('processMediaUpload：图片魔数校验、SVG/伪装拒绝、大图触发压缩', async (t) => {
  const dataDir = tempDirSync('linre-media-img-');
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));

  const fixedNow = () => new Date('2026-12-09T08:30:00.000Z');

  // 正常小图 PNG（含目录穿越文件名被清理）
  const okPng = await processMediaUpload(
    { filename: '../../evil/my shot.png', contentType: 'image/png', bytes: TINY_PNG },
    { dataDir, now: fixedNow },
  );
  assert.equal(okPng.ok, true);
  if (!okPng.ok) return;
  assert.equal(okPng.status, 201);
  assert.equal(okPng.attachment.kind, 'image');
  assert.equal(okPng.attachment.type, 'image/png');
  assert.equal(okPng.attachment.name, 'my_shot.png');
  assert.ok(okPng.attachment.url.startsWith('/api/media/uploads/2026-12-09/'));
  assert.equal(existsSync(okPng.attachment.localPath), true);
  assert.deepEqual(readFileSync(okPng.attachment.localPath), TINY_PNG);

  // 伪装扩展名：声明 image/png 但正文是纯文本 → 必须拒绝
  const fakePng = await processMediaUpload(
    { filename: 'fake.png', contentType: 'image/png', bytes: Buffer.from('not really a png', 'utf8') },
    { dataDir, now: fixedNow },
  );
  assert.equal(fakePng.ok, false);
  if (!fakePng.ok) {
    assert.equal(fakePng.status, 400);
    assert.equal(fakePng.code, 'invalid-image');
  }

  // SVG 必须拒绝
  const svg = await processMediaUpload(
    {
      filename: 'icon.svg',
      contentType: 'image/svg+xml',
      bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8'),
    },
    { dataDir, now: fixedNow },
  );
  assert.equal(svg.ok, false);
  if (!svg.ok) assert.equal(svg.status, 400);

  // 大图（>400KB，测试用 compressAboveBytes=32）触发压缩生成 .ctx.jpg
  let compressCalled = false;
  const bigPng = await processMediaUpload(
    { filename: 'big.png', contentType: 'image/png', bytes: TINY_PNG },
    {
      dataDir,
      now: fixedNow,
      compressAboveBytes: 16,
      compressImage: async (_src, dest) => {
        compressCalled = true;
        writeFileSync(dest, TINY_JPEG);
        return { ok: true };
      },
    },
  );
  assert.equal(bigPng.ok, true);
  if (!bigPng.ok) return;
  assert.equal(compressCalled, true);
  assert.equal(bigPng.compressed, true);
  assert.equal(existsSync(`${bigPng.attachment.localPath}.ctx.jpg`), true);
});

test('processMediaUpload：文本/代码摘要截断与大小上限 413', async (t) => {
  const dataDir = tempDirSync('linre-media-text-');
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));

  const longText = 'A'.repeat(MAX_TEXT_EXCERPT_CHARS + 500);
  const textRes = await processMediaUpload(
    { filename: 'notes.md', contentType: 'text/markdown', bytes: Buffer.from(longText, 'utf8') },
    { dataDir },
  );
  assert.equal(textRes.ok, true);
  if (!textRes.ok) return;
  assert.equal(textRes.attachment.kind, 'text');
  assert.equal(textRes.attachment.excerpt?.length, MAX_TEXT_EXCERPT_CHARS);
  assert.equal(textRes.attachment.truncated, true);

  // 文本 > 2 MiB → 413
  const tooBigText = await processMediaUpload(
    { filename: 'huge.txt', bytes: Buffer.alloc(MAX_TEXT_UPLOAD_BYTES + 1, 0x61) },
    { dataDir },
  );
  assert.equal(tooBigText.ok, false);
  if (!tooBigText.ok) assert.equal(tooBigText.status, 413);

  // 图片 > 16 MiB → 413
  const oversizedPng = Buffer.concat([TINY_PNG, Buffer.alloc(MAX_IMAGE_UPLOAD_BYTES, 0)]);
  const tooBigImg = await processMediaUpload(
    { filename: 'giant.png', contentType: 'image/png', bytes: oversizedPng },
    { dataDir },
  );
  assert.equal(tooBigImg.ok, false);
  if (!tooBigImg.ok) assert.equal(tooBigImg.status, 413);
});

test('handleMediaUploadRequest：HTTP multipart/form-data 与 JSON 上传', async (t) => {
  const dataDir = tempDirSync('linre-media-http-');
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));

  const server = createServer(async (req, res) => {
    const result = await handleMediaUploadRequest(req, {
      dataDir,
      now: () => new Date('2026-12-09T10:00:00.000Z'),
    });
    res.statusCode = result.status;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(result.ok ? { ok: true, attachment: result.attachment } : { ok: false, error: result.code, message: result.message }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  assert.ok(addr !== null && typeof addr !== 'string');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  // 1. multipart/form-data 上传 JPEG
  const boundary = '----LinreTestBoundary12345';
  const multipartBody = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\n`
      + 'Content-Disposition: form-data; name="file"; filename="photo.jpg"\r\n'
      + 'Content-Type: image/jpeg\r\n\r\n',
      'utf8',
    ),
    TINY_JPEG,
    Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'),
  ]);
  const mpRes = await fetch(`${baseUrl}/api/media/upload`, {
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary="${boundary}"` },
    body: multipartBody,
  });
  assert.equal(mpRes.status, 201);
  const mpJson = await mpRes.json() as { ok: boolean; attachment: { kind: string; type: string; localPath: string } };
  assert.equal(mpJson.ok, true);
  assert.equal(mpJson.attachment.kind, 'image');
  assert.equal(mpJson.attachment.type, 'image/jpeg');
  assert.equal(existsSync(mpJson.attachment.localPath), true);

  // 2. JSON base64 上传代码文件
  const code = 'export const answer = 42;\n';
  const jsonRes = await fetch(`${baseUrl}/api/media/upload`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      filename: 'answer.ts',
      contentType: 'text/typescript',
      dataBase64: Buffer.from(code, 'utf8').toString('base64'),
    }),
  });
  assert.equal(jsonRes.status, 201);
  const jsonBody = await jsonRes.json() as { ok: boolean; attachment: { kind: string; excerpt: string; truncated: boolean } };
  assert.equal(jsonBody.ok, true);
  assert.equal(jsonBody.attachment.kind, 'text');
  assert.equal(jsonBody.attachment.excerpt, code);
  assert.equal(jsonBody.attachment.truncated, false);
});

test('validateManualAttachments：合法放行与越界/伪造拦截', async (t) => {
  const dataDir = tempDirSync('linre-media-validate-');
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));

  const uploaded = await processMediaUpload(
    { filename: 'ok.png', contentType: 'image/png', bytes: TINY_PNG },
    { dataDir },
  );
  assert.equal(uploaded.ok, true);
  if (!uploaded.ok) return;

  // 合法附件通过
  const valid = validateManualAttachments(dataDir, [uploaded.attachment]);
  assert.equal(valid.ok, true);
  if (valid.ok) assert.equal(valid.attachments.length, 1);

  // 越界文件（真实存在，但不在 media/uploads/ 内）必须拒绝
  const secretFile = join(dataDir, 'secret.txt');
  writeFileSync(secretFile, 'top-secret', 'utf8');
  const outside = validateManualAttachments(dataDir, [
    { ...uploaded.attachment, localPath: secretFile },
  ]);
  assert.equal(outside.ok, false);
  if (!outside.ok) assert.equal(outside.code, 'attachment-path-outside-uploads');

  // 相对路径穿越到 uploads 外必须拒绝
  const traversal = validateManualAttachments(dataDir, [
    { ...uploaded.attachment, localPath: join(dataDir, 'media', 'uploads', '..', '..', 'secret.txt') },
  ]);
  assert.equal(traversal.ok, false);

  // 不存在的路径必须拒绝
  const missing = validateManualAttachments(dataDir, [
    { ...uploaded.attachment, localPath: join(dataDir, 'media', 'uploads', '2026-12-09', 'missing.png') },
  ]);
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.code, 'attachment-not-found');

  // 目录而非文件必须拒绝
  const dirPath = join(dataDir, 'media', 'uploads', 'subdir');
  mkdirSync(dirPath, { recursive: true });
  const isDir = validateManualAttachments(dataDir, [
    { ...uploaded.attachment, localPath: dirPath },
  ]);
  assert.equal(isDir.ok, false);
});
