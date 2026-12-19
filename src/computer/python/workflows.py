"""Bounded semantic workflow templates, learned only from a verified execution."""
from __future__ import annotations
import hashlib
import json
import os
from pathlib import Path
import re
import time

_PARAM = re.compile(r'^\$\{([a-zA-Z][a-zA-Z0-9_]{0,31})\}$')
_FORBIDDEN = {'element', 'return_to', 'image_id', 'hwnd', 'x', 'y', 'x1', 'x2', 'y1', 'y2', 'points', '__turn', 'steps'}


def bind(steps, values):
    if not isinstance(steps, list) or not 1 <= len(steps) <= 8 or not isinstance(values, dict):
        raise ValueError('A workflow needs 1–8 semantic steps and a parameter map')
    def replace(value):
        if isinstance(value, str):
            match = _PARAM.fullmatch(value)
            if match:
                name = match.group(1)
                if name not in values or not isinstance(values[name], str) or len(values[name]) > 20_000:
                    raise ValueError('Missing or invalid workflow parameter: ' + name)
                return values[name]
        if isinstance(value, list): return [replace(v) for v in value]
        if isinstance(value, dict): return {k: replace(v) for k, v in value.items()}
        return value
    for step in steps:
        if not isinstance(step, dict) or _FORBIDDEN & step.keys() or any(k.startswith('__') for k in step) or step.get('action') not in {'keys', 'click', 'scroll', 'type', 'append', 'set_value', 'window', 'wait', 'finish_edit'}:
            raise ValueError('Workflows require semantic targets; screenshot coordinates and snapshot identifiers cannot be stored')
        for field in ('text', 'expected'):
            if field in step and (not isinstance(step[field], str) or not _PARAM.fullmatch(step[field])):
                raise ValueError('Typed content and expected values must be parameters, never stored literals')
    return replace(steps)


class WorkflowStore:
    def __init__(self, directory):
        self.path = Path(directory) / 'workflows.json'

    def _read(self):
        if not self.path.exists(): return []
        if self.path.stat().st_size > 256 * 1024: raise ValueError('Workflow store exceeds 256 KiB')
        rows = json.loads(self.path.read_text(encoding='utf-8'))
        if not isinstance(rows, list) or len(rows) > 64: raise ValueError('Invalid workflow store')
        return rows

    def list(self, identity):
        return [{k: row[k] for k in ('id', 'name', 'updated_at')} for row in self._read() if row.get('identity') == identity]

    def remember(self, name, template, values, identity, executed, result):
        if not isinstance(name, str) or not 1 <= len(name) <= 64: raise ValueError('Workflow name must be 1–64 characters')
        if not identity: raise ValueError('Application identity unavailable')
        if not result or not result.get('ok') or not result.get('results') or result['results'][-1].get('verified') is not True:
            raise ValueError('The final condition of the last batch was not independently verified')
        clean = []
        for step in executed:
            step = dict(step)
            chunks = step.pop('__text_chunks', None)
            if chunks is not None: step['text'] = ''.join(chunks)
            step.pop('__turn', None)
            clean.append(step)
        if bind(template, values) != clean:
            raise ValueError('Template does not match the last verified execution')
        # Re-run validation with harmless values, without persisting any run's parameter values.
        row = {'id': hashlib.sha256((identity + '\n' + name).encode()).hexdigest()[:24],
               'identity': identity, 'name': name, 'steps': template, 'updated_at': time.time()}
        rows = [r for r in self._read() if r.get('id') != row['id']]
        rows.append(row); rows = sorted(rows, key=lambda r: r['updated_at'], reverse=True)[:64]
        raw = json.dumps(rows, ensure_ascii=False)
        if len(raw.encode('utf-8')) > 256 * 1024: raise ValueError('Workflow capacity exceeded; shorten the template')
        self.path.parent.mkdir(parents=True, exist_ok=True)
        temporary = self.path.with_suffix('.tmp')
        try:
            with open(temporary, 'w', encoding='utf-8') as file: file.write(raw)
            os.chmod(temporary, 0o600)
            os.replace(temporary, self.path)
        finally:
            temporary.unlink(missing_ok=True)
        return {'ok': True, 'id': row['id'], 'name': name}

    def load(self, ident, identity, values):
        row = next((r for r in self._read() if r.get('id') == ident and r.get('identity') == identity), None)
        if row is None: raise ValueError('Workflow missing or application identity/version changed')
        return bind(row['steps'], values)
