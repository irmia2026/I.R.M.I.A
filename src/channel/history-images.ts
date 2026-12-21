import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');

/** 仅保存已经选定的 data URL。原附件重压缩、文件被覆盖或下载链接失效都不能改变历史。 */
export class HistoryImages {
  private readonly dir: string;
  private covered = 0;
  private readonly cache = new Map<string, string>();

  private readonly warn: (message: string) => void;

  constructor(dataDir: string, warn: (message: string) => void) {
    this.warn = warn;
    this.dir = join(dataDir, 'blobs', 'history-images');
  }

  noteLimit(seq: number): void {
    this.warn('历史图片达到容量限制，新图只保留文字引用 #' + seq);
  }

  save(seq: number, url: string): string | null {
    const hash = digest(url);
    const file = join(this.dir, seq + '-' + hash);
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      try {
        writeFileSync(file, url, { flag: 'wx', mode: 0o600 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || readFileSync(file, 'utf8') !== url) throw error;
      }
      this.cache.set(file, url);
      return hash;
    } catch {
      this.warn('无法保存历史图片，保留文字引用 #' + seq);
      return null;
    }
  }

  read(seq: number, hash: string): string | null {
    if (!/^[a-f0-9]{64}$/.test(hash)) return null;
    const file = join(this.dir, seq + '-' + hash);
    const cached = this.cache.get(file);
    if (cached !== undefined) return cached;
    try {
      const url = readFileSync(file, 'utf8');
      if (digest(url) === hash) {
        this.cache.set(file, url);
        return url;
      }
    } catch { /* 不用可能已变更的原件回填 */ }
    this.warn('历史图片缺失或损坏 #' + seq);
    return null;
  }

  /** 只回收压缩或 reset 已覆盖的专用副本，原附件不动。 */
  retire(through: number): void {
    if (through <= this.covered) return;
    this.covered = through;
    this.cache.clear();
    try {
      for (const name of readdirSync(this.dir)) {
        const match = /^(\d+)-[a-f0-9]{64}$/.exec(name);
        if (match && Number(match[1]) <= through) unlinkSync(join(this.dir, name));
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.warn('历史图片清理未完成');
    }
  }
}
