/** 子进程冷启动探针：只供 handoff-reset-recovery.test.ts 使用。 */
import { makeRealWakeRig } from './real-wake-rig.ts';
import { fold } from '../../src/state/fold.ts';

const [dataDir, note, mode = ''] = process.argv.slice(2);
if (!dataDir || !note) throw new Error('usage: handoff-reset-child <dataDir> <note> [slash]');
const rig = await makeRealWakeRig({
  stream: Array.from({ length: 4 }, () => ({})),
  patchConfig(config) {
    config.dataDir = dataDir;
    config.persona.owner = 'local-test';
    config.persona.memoryEnabled = true;
    config.persona.recallEnabled = false;
    config.persona.compactionThresholdTokens = 12000;
  },
});
Object.assign(rig.projection, fold(await rig.events()));
try {
  rig.append('wake/manual', { note, person: 'local-test' });
  await rig.tick();
  if (mode === 'slash') {
    rig.append('wake/manual', { note: '/compact', person: 'local-test' });
    await rig.tick();
    rig.append('wake/manual', { note: 'CURRENT_MOSS_519', person: 'local-test' });
    await rig.tick();
  }
  const events = await rig.events();
  process.stdout.write(JSON.stringify({
    requests: rig.requests.length,
    lastInput: rig.requests.at(-1)?.request.input ?? null,
    summaries: events.filter((e) => e.type === 'compaction/summary').map((e) => ({
      seq: e.seq, covered: e.data.coveredUpToSeq, summary: e.data.summary, source: e.data.source,
    })),
    lines: rig.lines,
  }));
} finally {
  rig.dispose();
}
