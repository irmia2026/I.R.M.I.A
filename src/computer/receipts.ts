type Receipt = Record<string, unknown>;

function record(value: unknown): Receipt | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Receipt : undefined;
}

function shortenFocus(result: Receipt): void {
  const focus = record(result.focus);
  if (!focus) return;
  const compact = { ...focus };
  if (compact.password === false) delete compact.password;
  if (compact.role === 'unknown') delete compact.role;
  result.focus = compact;
}

function shortenForeground(result: Receipt, target?: Receipt): void {
  const foreground = record(result.foreground);
  if (!foreground || typeof foreground.hwnd !== 'number') return;
  if (result.target_changed !== true && foreground.hwnd === target?.hwnd) {
    delete result.foreground;
  } else {
    result.foreground = { hwnd: foreground.hwnd, title: foreground.title };
  }
}

function compactObservation(result: Receipt): Receipt {
  if (result.ok !== true || !Array.isArray(result.elements)) return result;
  const compact = { ...result };
  const elements = result.elements.map(record);
  if (elements.some(element => element === undefined)) return result;
  const allUiA = elements.length > 0 && elements.every(element => element?.source === 'uia');
  if (allUiA) compact.source = 'uia';
  compact.elements = elements.map(element => {
    const summary = { ...element };
    delete summary.uia_patterns;
    if (allUiA) delete summary.source;
    return summary;
  });
  delete compact.usage;
  delete compact.elapsed_ms;
  if (compact.next_cursor === null) delete compact.next_cursor;
  const target = record(result.target);
  if (target) {
    const summary = { ...target };
    if (summary.title === compact.window) delete summary.title;
    if (summary.scope === compact.scope) delete summary.scope;
    delete summary.app;
    compact.target = summary;
  }
  shortenForeground(compact, target);
  shortenFocus(compact);
  return compact;
}

const INPUT_ACTIONS = new Set(['hold', 'drag', 'drag_path', 'key_down', 'key_up', 'mouse_down', 'mouse_up']);

function compactFind(result: Receipt): Receipt {
  if (result.ok !== true || !Array.isArray(result.candidates)) return result;
  const candidates = result.candidates.map(value => {
    const candidate = record(value);
    if (!candidate) return value;
    const summary = { ...candidate };
    for (const key of ['crop_sig', 'uia_patterns', 'automation_id', 'visible_label', 'uia_container']) delete summary[key];
    return summary;
  });
  const compact: Receipt = { ...result, candidates };
  delete compact.usage;
  delete compact.elapsed_ms;
  return compact;
}

/** Preserve the worker protocol and the detailed view. Only the model's normal receipt is shortened. */
export function compactComputerReceipt(result: Receipt, args: Receipt, op: 'read' | 'act'): Receipt {
  if (args.details === true) return result;
  if (op === 'read') return args.what === 'find' ? compactFind(result) : compactObservation(result);
  const compact = { ...result };
  if (Array.isArray(result.results)) {
    const steps = Array.isArray(args.steps) ? args.steps : [];
    compact.results = result.results.map((child, index) => {
      const step = record(child);
      return step ? compactComputerReceipt(step, record(steps[index]) ?? {}, 'act') : child;
    });
  }
  if (result.ok !== true) return compact;

  const observation = record(result.observation);
  if (observation) compact.observation = compactObservation(observation);
  shortenForeground(compact, record(observation?.foreground) ?? record(observation?.target));
  shortenFocus(compact);
  const observedFocus = record(record(compact.observation)?.focus);
  if (observedFocus && JSON.stringify(compact.focus) === JSON.stringify(observedFocus)) delete compact.focus;

  const input = record(result.input);
  if (input && Array.isArray(input.keys) && Array.isArray(input.buttons)) {
    if (input.keys.length || input.buttons.length || input.needs_observation === true
        || input.paused === true || INPUT_ACTIONS.has(String(args.action)) || Array.isArray(result.results)) {
      compact.input = { keys: input.keys, buttons: input.buttons,
        ...(input.needs_observation === true ? { needs_observation: true } : {}),
        ...(input.paused === true ? { paused: true } : {}) };
    } else {
      delete compact.input;
    }
  }
  delete compact.elapsed_ms;
  if (compact.dispatched === true) delete compact.result_note;
  if (compact.hint === compact.verdict_text) delete compact.hint;
  if (args.verify !== true && compact.dispatched === true && compact.verdict === 'uncertain'
      && compact.effective !== false && compact.verified !== false
      && compact.screen_changed == null && !compact.text_changed && !compact.changed) {
    delete compact.verdict_text;
  }
  for (const key of ['target_changed', 'focus_changed', 'relocated']) {
    if (compact[key] === false) delete compact[key];
  }
  return compact;
}
