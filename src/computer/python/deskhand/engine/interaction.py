"""Physical-input arbitration and bounded ownership of injected keys/buttons."""
from __future__ import annotations

import threading
import time
from contextlib import contextmanager

OWN_TAG = 0x49524D49
_lock = threading.RLock()
_enabled = False
_last_human = float('-inf')
_epoch = 0
_observed = 0
_stopped = False
_keys: dict[int, float] = {}
_buttons: dict[str, float] = {}
_owner_turn = None
_refreshing = False
_guard = threading.local()


class Interrupted(RuntimeError):
    def __init__(self, reason="User input interrupted the operation; observe again before continuing.", **progress):
        super().__init__(reason)
        self.progress = progress


def enable(value=True, seed=False):
    global _enabled, _last_human
    _enabled = value
    if value and seed:
        import ctypes
        from ctypes import wintypes
        class LastInput(ctypes.Structure):
            _fields_ = [('cbSize', wintypes.UINT), ('dwTime', wintypes.DWORD)]
        record = LastInput(ctypes.sizeof(LastInput), 0)
        if ctypes.windll.user32.GetLastInputInfo(ctypes.byref(record)):
            age = (ctypes.windll.kernel32.GetTickCount() - record.dwTime) & 0xFFFFFFFF
            if age < 2000:
                _last_human = time.monotonic() - age / 1000


def human_input(injected=False):
    global _last_human, _epoch
    if injected:
        return
    with _lock:
        _last_human = time.monotonic()
        _epoch += 1


def stop(value=True):
    global _stopped
    _stopped = value


def observed(at_epoch=None):
    global _observed
    with _lock:
        _observed = _epoch if at_epoch is None else at_epoch


def epoch():
    return _epoch


def idle_ms():
    return (time.monotonic() - _last_human) * 1000


def check(require_observation=True):
    if _enabled and (_stopped or idle_ms() < 2000 or (require_observation and not _refreshing and _observed != _epoch)):
        raise Interrupted()
    target_check = getattr(_guard, 'check', None)
    if target_check:
        target_check()


@contextmanager
def target_guard(check_target):
    old = getattr(_guard, 'check', None)
    _guard.check = check_target
    try:
        yield
    finally:
        _guard.check = old


@contextmanager
def refresh():
    global _refreshing
    _refreshing = True
    try:
        yield
    finally:
        _refreshing = False


def own_key(vk, down, lease=30):
    with _lock:
        if down:
            check()
            if vk in _keys:
                return False
            _keys[vk] = time.monotonic() + min(max(float(lease), 0.1), 30)
        else:
            if vk not in _keys:
                return False
            del _keys[vk]
        return True


def own_button(button, down, lease=30):
    with _lock:
        if down:
            check()
            if button in _buttons:
                raise ValueError("This mouse button is already held; release it first.")
            _buttons[button] = time.monotonic() + min(max(float(lease), 0.1), 30)
        else:
            if button not in _buttons:
                return False
            del _buttons[button]
        return True


def keys():
    with _lock:
        return set(_keys)


def status():
    with _lock:
        return {"keys": sorted(_keys), "buttons": sorted(_buttons), "human_epoch": _epoch,
                "needs_observation": _observed != _epoch,
                "user_idle_ms": None if _last_human == float('-inf') else round(idle_ms()),
                "lease_limit_ms": 30_000, "owner_turn": _owner_turn}


def set_turn(turn):
    global _owner_turn
    if turn != _owner_turn and (_keys or _buttons):
        release_all()
    _owner_turn = turn


def release_all(turn=None, expired_only=False):
    from . import input as inp
    with _lock:
        if turn is not None and turn != _owner_turn:
            return
        now = time.monotonic()
        unsafe = _stopped or (_enabled and _observed != _epoch)
        errors = []
        for vk, deadline in list(_keys.items()):
            if not expired_only or unsafe or now >= deadline:
                try:
                    inp._key_event(vk, keyup=True)
                except Exception as error:
                    errors.append(str(error)[:200])
        for button, deadline in list(_buttons.items()):
            if not expired_only or unsafe or now >= deadline:
                try:
                    inp.button_event(button, down=False)
                except Exception as error:
                    errors.append(str(error)[:200])
        return {'ok': not errors, 'errors': errors}


async def wait_idle(is_paused, max_wait=15):
    import asyncio
    started = time.monotonic()
    while _enabled and idle_ms() < 2000:
        if is_paused() or time.monotonic() - started >= max_wait:
            return {"ok": False, "code": "USER_ACTIVE", "dispatched": False,
                    "error": "User is operating the desktop; no input was sent.", "waited_ms": round((time.monotonic() - started) * 1000)}
        await asyncio.sleep(0.05)
    return None
