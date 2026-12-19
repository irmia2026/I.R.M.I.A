"""Opt-in, bounded operation timing and conservative no-effect advice. No input is replayed."""
from contextlib import contextmanager
from contextvars import ContextVar
import time

_trace = ContextVar('computer_trace', default=None)


def begin(enabled):
    return _trace.set({} if enabled else None)


def finish(token):
    values = _trace.get()
    _trace.reset(token)
    return {name: {'ms': round(item[0] * 1000, 2), 'calls': item[1]} for name, item in (values or {}).items()}


@contextmanager
def span(name):
    trace = _trace.get()
    if trace is None:
        yield
        return
    started = time.perf_counter()
    try:
        yield
    finally:
        elapsed, count = trace.get(name, (0, 0))
        trace[name] = (elapsed + time.perf_counter() - started, count + 1)


def category(fn):
    name = fn.__name__
    if name in ('screenshot', 'capture_window_ex', 'capture_window'): return 'capture'
    if fn.__module__.endswith(('.uia', '.rw')): return 'accessibility'
    if name == 'sleep': return 'settle'
    if fn.__module__.endswith('.input') or name in ('dispatch', 'guarded', 'execute', 'guarded_press'): return 'dispatch'
    return 'target_and_metadata'


class EffectMonitor:
    def __init__(self):
        self.generation = None
        self.streak = 0

    def observe(self, result, generation):
        if generation != self.generation:
            self.streak = 0
            self.generation = generation
        state = result.get('effective', result.get('verified'))
        if result.get('dispatched') is True and state is False:
            self.streak += 1
        elif state is True:
            self.streak = 0
        if self.streak >= 2:
            result['next_step'] = 'Repeated actions have no confirmed effect. Observe again and change the target or method; do not replay a submit/save action.'
            result['no_effect_streak'] = self.streak
        return result
