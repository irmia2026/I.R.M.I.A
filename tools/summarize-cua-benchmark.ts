import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export function summarizeCuaTrials(rows: any[], starts: Record<string, number> = { initial: 0 }) {
  const groups = new Map<string, any[]>();
  const seen = new Set<string>();
  const pairs = new Map<string, any[]>();
  const charged = new Map(Object.entries(starts));
  for (const raw of rows) {
    const row = { ...raw };
    if (!['irmia', 'irmia-baseline', 'coopanion'].includes(row.project) || typeof row.verified !== 'boolean' || !Number.isFinite(row.elapsedMs)) throw new Error('Invalid trial record');
    const identity = [row.runId ?? 'initial', row.model, row.reasoning, row.fixtureHash ?? 'initial', row.caseId, row.round].join(':');
    if (seen.has(identity + ':' + row.project)) throw new Error('Duplicate trial record');
    seen.add(identity + ':' + row.project);
    for (const key of ['elapsedMs', 'calls', 'imageReads', 'inputTokens', 'outputTokens', 'cachedTokens']) {
      if (!Number.isFinite(row[key]) || row[key] < 0) throw new Error('Invalid trial metric: ' + key);
    }
    if (row.cachedTokens > row.inputTokens) throw new Error('Invalid cached usage');
    const run = row.runId ?? 'initial';
    if (Number.isFinite(row.chargedCnyCumulative)) {
      const previous = charged.get(run);
      if (previous !== undefined && row.chargedCnyCumulative < previous - 1e-8) throw new Error('Budget chronology is inconsistent');
      row.trialUpperCny = previous === undefined ? null : Math.max(0, row.chargedCnyCumulative - previous);
      charged.set(run, row.chargedCnyCumulative);
    }
    const pair = pairs.get(identity) ?? []; pair.push(row); pairs.set(identity, pair);
    const key = [row.runId ?? 'initial', row.model, row.reasoning, row.project].join(':');
    const group = groups.get(key) ?? []; group.push(row); groups.set(key, group);
  }
  const percentile = (values: number[], q: number) => {
    values.sort((a, b) => a - b); return values.length ? values[Math.max(0, Math.ceil(values.length * q)-1)] : null;
  };
  const summarize = (group: string, trials: any[]) => {
    const successes = trials.filter(t => t.verified).length;
    const sum = (key: string) => trials.reduce((n, r) => n + (r[key] ?? 0), 0);
    const attemptedImages = trials.reduce((n, r) => n + (r.attemptedImageReads ?? r.imageReads), 0);
    const failures: Record<string, number> = {};
    for (const row of trials) if (!row.verified) failures[row.reason] = (failures[row.reason] ?? 0) + 1;
    return { group, trials: trials.length, successes, successRate: successes / trials.length,
      medianMs: percentile(trials.map(t => t.elapsedMs), .5), p95Ms: percentile(trials.map(t => t.elapsedMs), .95),
      successfulMedianMs: percentile(trials.filter(t => t.verified).map(t => t.elapsedMs), .5),
      inputTokens: sum('inputTokens'), outputTokens: sum('outputTokens'), cachedTokens: sum('cachedTokens'),
      imageReads: attemptedImages, completedResponseImageReads: sum('imageReads'), normalizedImageTokens: attemptedImages * 1024,
      calls: sum('calls'), tokensPerVerifiedTaskIncludingFailures: successes ? (sum('inputTokens') + sum('outputTokens')) / successes : null,
      attemptedCalls: trials.reduce((n, r) => n + (r.attemptedCalls ?? r.calls), 0),
      chargedUpperCny: trials.length && trials.every(t => Number.isFinite(t.trialUpperCny)) ? sum('trialUpperCny') : null,
      modelMs: sum('modelMs'), toolMs: sum('toolMs'),
      peakEstimatedCny: ((sum('inputTokens') - sum('cachedTokens')) * 2 + sum('cachedTokens') * .04 + sum('outputTokens') * 8) / 1e6,
      failures };
  };
  const summaries = [...groups].map(([group, trials]) => summarize(group, trials));
  const infrastructure = (t: any) => t.calls === 0 && /^(winSetCursorPos |INPUT_DESKTOP_UNAVAILABLE|FIXTURE_LOST_FOREGROUND$)/u.test(t.reason);
  const valid = (t: any) => !/BUDGET|RESERVED|USER_CANCELLED|INVALID_INITIAL_STATE/u.test(t.reason) && !infrastructure(t);
  const cohort = (t: any) => JSON.stringify([t.runId ?? 'initial', t.model, t.reasoning]);
  const projects = new Map<string, Set<string>>();
  for (const t of rows) { const found = projects.get(cohort(t)) ?? new Set(); found.add(t.project); projects.set(cohort(t), found); }
  const matchedCases = [...pairs.values()].filter(pair => pair.length >= 2 && pair.length === projects.get(cohort(pair[0]))!.size && pair.every(valid));
  const matched = new Set(matchedCases.flat());
  const comparisonRows = new Map<string, any[]>();
  for (const caseRows of pairs.values()) for (let a = 0; a < caseRows.length; a++) for (let b = a + 1; b < caseRows.length; b++) {
    const pair = [caseRows[a], caseRows[b]].sort((x, y) => x.project.localeCompare(y.project));
    if (!pair.every(valid)) continue;
    const key = [pair[0].runId ?? 'initial', pair[0].model, pair[0].reasoning, pair[0].project, pair[1].project].join(':');
    const found = comparisonRows.get(key) ?? []; found.push(...pair); comparisonRows.set(key, found);
  }
  const comparisons = [...comparisonRows].map(([group, trials]) => ({ group, pairedTrials: trials.length / 2,
    summaries: [...new Set(trials.map(t => t.project))].map(project => summarize(group + ':' + project, trials.filter(t => t.project === project))) }));
  const pairedSummaries = [...groups].map(([group, trials]) => summarize(group, trials.filter(t => matched.has(t)))).filter(s => s.trials > 0);
  const byCase = [...groups].flatMap(([group, trials]) => [...new Set(trials.map(t => t.caseId))].map(caseId => summarize(group + ':case-' + caseId, trials.filter(t => t.caseId === caseId))));
  return { summaries, pairedSummaries, comparisons, byCase, pairedTrials: matchedCases.length, unpairedAttempts: rows.length - matched.size,
    infrastructureAttempts: rows.filter(infrastructure).length,
    limitations: ['Component comparison in an isolated WinForms fixture; not the full products or PhotoCraft', 'All attempts, including failures, are included in the totals', 'Only pairedSummaries exclude unmatched, budget-truncated, cancelled or invalid-initial-state pairs; those costs remain in the global totals', 'calls and token totals count completed responses; attemptedCalls/imageReads include failed requests from v3 onwards, older runs provide lower bounds only', 'chargedUpperCny includes unknown reservations; peakEstimatedCny includes known usage only; interrupted trials without rows remain in the global journal', 'Peak CNY estimates use 2026-11-19 official flash prices; actual invoices may be lower', 'These samples do not establish universal superiority'] };
}

if (process.argv[1]?.replaceAll('\\', '/').endsWith('/summarize-cua-benchmark.ts')) {
  const root = process.argv[2];
  if (!root) throw new Error('Usage: summarize-cua-benchmark.ts <model-results directory>');
  const rows = readFileSync(join(root, 'results.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(x => JSON.parse(x));
  const starts: Record<string, number> = { initial: 0 };
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name, 'protocol.json');
    if (entry.isDirectory() && existsSync(path)) {
      const protocol = JSON.parse(readFileSync(path, 'utf8'));
      if (typeof protocol.runId === 'string' && Number.isFinite(protocol.startBudgetCny)) starts[protocol.runId] = protocol.startBudgetCny;
    }
  }
  const report = summarizeCuaTrials(rows, starts);
  if (existsSync(join(root, 'budget.json'))) (report as any).budget = JSON.parse(readFileSync(join(root, 'budget.json'), 'utf8'));
  writeFileSync(join(root, 'summary.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report.summaries, null, 2));
}
