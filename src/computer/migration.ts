import { readFile, writeFile, rename, rm } from 'node:fs/promises';
import { DEFAULT_COMPUTER_CONFIG } from './config.ts';

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function migrateLegacyComputerConfig(input: Record<string, unknown>): { changed: boolean; doc: Record<string, unknown> } {
  const doc = structuredClone(input);
  const mcp = record(doc.mcp);
  if (!Array.isArray(mcp.servers)) return { changed: false, doc };
  const legacy = mcp.servers.filter(server => {
    const row = record(server);
    const command = typeof row.command === 'string' ? row.command.replace(/\\/gu, '/') : '';
    const args = Array.isArray(row.args) ? row.args : [];
    return args.some((arg, index) => arg === '-m' && args[index + 1] === 'deskhand_mcp.server')
      || /(?:^|\/)deskhand-mcp(?:\.exe)?$/iu.test(command)
      || args.some(arg => typeof arg === 'string' && /deskhand_mcp[\\/]server\.py$/iu.test(arg));
  });
  if (!legacy.length) return { changed: false, doc };
  const tools = record(doc.tools);
  if (!Object.hasOwn(tools, 'computer')) {
    const first = record(legacy[0]);
    const python = typeof first.command === 'string' && /(?:^|[\\/])python(?:w|\d+(?:\.\d+)?)?(?:\.exe)?$/iu.test(first.command) ? first.command : '';
    tools.computer = { ...DEFAULT_COMPUTER_CONFIG, enabled: legacy.some(row => record(row).disabled !== true), pythonPath: python };
    const prefixes = legacy.map(server => `mcp__${String(record(server).name)}__`);
    if (Array.isArray(tools.disabled) && tools.disabled.some(name => typeof name === 'string' && prefixes.some(prefix => name.startsWith(prefix)))) {
      tools.disabled = [...new Set([...tools.disabled, 'computer_act'])];
    }
  }
  mcp.servers = mcp.servers.filter(row => !legacy.includes(row));
  doc.mcp = mcp; doc.tools = tools;
  return { changed: true, doc };
}

/** Startup-only migration; the original configuration remains available as a private backup. */
export async function migrateLegacyComputerFile(path: string): Promise<boolean> {
  let raw: string;
  try { raw = await readFile(path, 'utf8'); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
  const migrated = migrateLegacyComputerConfig(record(JSON.parse(raw.replace(/^\uFEFF/u, ''))));
  if (!migrated.changed) return false;
  const backup = `${path}.before-computer-extension.bak`;
  try { await writeFile(backup, raw, { flag: 'wx', mode: 0o600 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  if (await readFile(path, 'utf8') !== raw) throw new Error('配置迁移期间文件发生修改，请重新启动以保留最新配置。');
  const temporary = `${path}.computer-migration.${process.pid}.tmp`;
  try { await writeFile(temporary, JSON.stringify(migrated.doc, null, 2) + '\n', { mode: 0o600 }); await rename(temporary, path); }
  finally { await rm(temporary, { force: true }); }
  return true;
}
