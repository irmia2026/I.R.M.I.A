import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';

/** Conservative peak CNY rates verified from official pricing on 2026-11-20. */
export const FLASH_PEAK = { input: 2, cached: 0.04, output: 8 } as const;
export class BenchmarkBudget {
  private rows: Array<{ id: number; reserved: number; charged: number; settled: boolean; usage?: { inputTokens: number; outputTokens: number; cachedTokens: number } }>;
  readonly path: string;
  readonly limit: number;
  constructor(path: string, limit = 3) {
    if (!Number.isFinite(limit) || limit <= 0 || limit > 10) throw new Error('Invalid budget limit');
    this.path = path; this.limit = limit;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path + '.lock', String(process.pid), { flag: 'wx', mode: 0o600 });
    try {
      const saved = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
      if (saved && !Number.isFinite(saved.limitCny)) throw new Error('Invalid budget journal');
      if (saved && saved.limitCny !== limit) throw new Error('Budget journal limit differs; use a separate authorized campaign');
      this.rows = saved?.rows ?? [];
      if (!Array.isArray(this.rows) || this.rows.some((r, i) => r.id !== i || !Number.isFinite(r.charged) || r.charged < 0 || !Number.isFinite(r.reserved) || r.reserved < r.charged || typeof r.settled !== 'boolean')) throw new Error('Invalid budget journal');
    }
    catch (error) { unlinkSync(path + '.lock'); throw error; }
  }
  close(): void { unlinkSync(this.path + '.lock'); }
  get charged(): number { return this.rows.reduce((sum, row) => sum + row.charged, 0); }
  reserve(textBytes: number, images: number, maxOutput: number): number {
    if (![textBytes, images, maxOutput].every(n => Number.isSafeInteger(n) && n >= 0)) throw new Error('Invalid request bound');
    const amount = ((textBytes + 8192 + images * 1024) * FLASH_PEAK.input + maxOutput * FLASH_PEAK.output) / 1e6;
    if (this.charged + amount > this.limit) throw new Error('BENCHMARK_BUDGET_EXHAUSTED');
    const id = this.rows.length;
    this.rows.push({ id, reserved: amount, charged: amount, settled: false }); this.save(); return id;
  }
  settle(id: number, usage: { inputTokens: number; outputTokens: number; cachedTokens: number } | null): void {
    const row = this.rows[id];
    if (!row || row.settled) throw new Error('Invalid budget settlement');
    if (usage === null) return; // Unknown billing retains the full reservation, including after restart.
    if (!Object.values(usage).every(n => Number.isSafeInteger(n) && n >= 0) || usage.cachedTokens > usage.inputTokens) throw new Error('Invalid usage');
    const charged = ((usage.inputTokens - usage.cachedTokens) * FLASH_PEAK.input + usage.cachedTokens * FLASH_PEAK.cached + usage.outputTokens * FLASH_PEAK.output) / 1e6;
    if (charged > row.reserved) throw new Error('USAGE_EXCEEDED_RESERVED_BOUND');
    Object.assign(row, { charged, settled: true, usage }); this.save();
  }
  private save(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(this.path + '.tmp', JSON.stringify({ limitCny: this.limit, peakRates: FLASH_PEAK, chargedCny: this.charged, rows: this.rows }, null, 2), { mode: 0o600 });
    renameSync(this.path + '.tmp', this.path);
  }
}
