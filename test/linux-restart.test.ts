import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { launchLinuxRestart, linuxManagedService, linuxRestartPlan } from '../src/runtime/linux-restart.ts';
import { parseRestartWorkerArgs } from '../src/runtime/restart-worker.ts';
import { tempDirSync } from './helpers/temp-dirs.ts';

test('Linux 重启保留独立配置、数据和端口，入口取安装位置而不是配置目录', t => {
  const dir = tempDirSync('irmia-linux-restart-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const plan = linuxRestartPlan({ configPath: join(dir, 'user config', 'custom.json'),
    dataDir: join(dir, 'separate data'), port: 17333, oldPid: 1234, host: '127.0.0.1',
    moduleUrl: pathToFileURL(join(dir, 'installed', 'dist', 'runtime', 'linux-restart.js')).href });
  assert.equal(plan.entry, join(dir, 'installed', 'dist', 'main.js'));
  const parsed = parseRestartWorkerArgs(plan.args);
  assert.ok(parsed.ok);
  assert.equal(parsed.options.preserveInstance, true);
  assert.equal(parsed.options.configPath, join(dir, 'user config', 'custom.json'));
  assert.equal(parsed.options.dataDir, join(dir, 'separate data'));
  assert.equal(parsed.options.port, 17333);
  assert.equal(parsed.options.guiExe, '', '后台重启不杀当前界面');
});

test('服务托管和桌面 scope 分开处理，避免抢 systemd 的后台', () => {
  assert.equal(linuxManagedService('0::/system.slice/irmia-agent.service'), true);
  assert.equal(linuxManagedService('0::/user.slice/user@1000.service/app.slice/custom-agent.service'), true);
  assert.equal(linuxManagedService('0::/user.slice/user@1000.service/app.slice/app-gnome-irmia.scope'), false);
  assert.equal(linuxManagedService('0::/user.slice/user-1000.slice/session-5.scope'), false);
});

test('拉起器必须确认启动；入口缺失或提前退出时不能把当前后台停掉', async t => {
  const dir = tempDirSync('irmia-linux-restart-ack-');
  let spawnedPid = 0;
  t.after(async () => {
    for (let attempt = 0; spawnedPid > 0 && attempt < 40; attempt += 1) {
      try { process.kill(spawnedPid, 0); } catch { break; }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  });
  const worker = join(dir, 'worker.cjs');
  const entry = join(dir, 'main.js');
  writeFileSync(entry, '', 'utf8');
  const plan = { worker, entry, cwd: dir, args: [] };
  await assert.rejects(launchLinuxRestart(plan, dir), /missing/);
  writeFileSync(worker, 'process.exit(2);', 'utf8');
  await assert.rejects(launchLinuxRestart(plan, dir), /before acknowledging/);
  writeFileSync(worker, 'process.send({type:"irmia-restart-ready",pid:process.pid}); process.on("disconnect",()=>process.exit(0));', 'utf8');
  spawnedPid = await launchLinuxRestart(plan, dir);
  assert.ok(spawnedPid > 0);
});
