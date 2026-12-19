"""Guarded desktop primitives; releases never depend on foreground ownership."""
from __future__ import annotations
import math
import time
from . import tools
from .engine import desktop, scene, input as inp, focus as guard, interaction
from .engine import verify, uia


async def move(x=None, y=None, image_id="", element="", window="", focus="auto", seconds=0):
    if not isinstance(seconds, (int, float)) or not math.isfinite(seconds) or not 0 <= seconds <= 5:
        raise ValueError("hover seconds must be between 0 and 5")
    if element:
        if image_id or x is not None or y is not None:
            raise ValueError("Choose an element or image coordinates")
        el = scene.resolve(element)
        if not el:
            return {"ok": False, "stale": True, "error": "Element expired; observe again"}
        x, y = el["x"], el["y"]
    elif image_id:
        x, y = scene.image_point(image_id, float(x), float(y))
    if x is None or y is None:
        raise ValueError("move needs x/y or an element")
    win = await tools._window_for_action(window)
    win, _, error = await tools._focus_real_input(win, focus)
    if error:
        return {"ok": False, "error": error}
    def execute():
        inp.move_to(int(x), int(y))
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            interaction.check()
            time.sleep(min(0.02, max(0, deadline - time.monotonic())))
    await tools._dispatch_real(win, execute, points=[(int(x), int(y))], image_id=image_id)
    return {"ok": True, "dispatched": True, "verified": None, "action": "move", "x": x, "y": y}


async def mouse_down(x=None, y=None, image_id="", element="", window="", focus="auto", button="left", seconds=30):
    if button not in ("left", "right", "middle") or not 0.1 <= float(seconds) <= 30:
        raise ValueError("Invalid mouse button or lease (0.1–30 seconds)")
    result = await move(x, y, image_id, element, window, focus)
    if not result.get("ok"):
        return result
    win = await tools._window_for_action(window)
    await tools._dispatch_real(win, inp.button_event, button, True, seconds, points=[(int(result['x']), int(result['y']))])
    return {"ok": True, "dispatched": True, "action": "mouse_down", "input": interaction.status()}


async def mouse_up(button="left"):
    await desktop.run(inp.button_event, button, False)
    return {"ok": True, "action": "mouse_up", "input": interaction.status()}


def chord(keys):
    names = guard.normalize_keys(keys)
    if sum(name.lower() not in inp._MODIFIERS for name in names) > 1:
        raise ValueError("Held keys must be one chord; use steps for sequential chords")
    vks = []
    for name in names:
        vk, extra = inp._resolve_key(name)
        for value in [*extra, vk]:
            if value not in vks:
                vks.append(value)
    return names, vks


async def key_down(keys, window="", focus="auto", scope="auto", seconds=30):
    if not math.isfinite(float(seconds)) or not 0.1 <= float(seconds) <= 30:
        raise ValueError("Key lease must be 0.1–30 seconds")
    names, vks = chord(keys)
    win = await tools._window_for_action(window)
    win, _, error = await tools._focus_real_input(win, focus)
    if error:
        return {"ok": False, "error": error}
    def execute():
        checked = guard.check_shortcut(win.get("hwnd") if win else None, names, scope)
        if not checked["ok"]:
            return checked
        old = interaction.keys()
        try:
            for vk in vks:
                inp._key_event(vk)
            # Leases belong to this call only, borrowed modifiers keep their own deadline.
            with interaction._lock:
                for vk in set(vks) - old:
                    interaction._keys[vk] = time.monotonic() + float(seconds)
        except Exception:
            for vk in reversed(vks):
                if vk not in old:
                    inp._key_event(vk, keyup=True)
            raise
        return {"ok": True, "dispatched": True, "action": "key_down", "input": interaction.status()}
    return await tools._dispatch_real(win, execute)


async def key_up(keys):
    _, vks = chord(keys)
    for vk in reversed(vks):
        await desktop.run(inp._key_event, vk, True)
    return {"ok": True, "action": "key_up", "input": interaction.status()}


async def hold(keys, seconds=1, window="", focus="auto", scope="auto"):
    before = interaction.keys()
    result = await key_down(keys, window, focus, scope, seconds)
    if not result.get("ok"):
        return result
    started = time.monotonic()
    win = await tools._window_for_action(window)
    try:
        def wait():
            while time.monotonic() - started < seconds:
                interaction.check()
                desktop.validate_input_target(win, [])
                time.sleep(min(0.02, max(0, seconds - (time.monotonic() - started))))
        await desktop.run(wait)
        return {"ok": True, "dispatched": True, "action": "hold", "held_ms": round((time.monotonic() - started) * 1000)}
    finally:
        for vk in interaction.keys() - before:
            await desktop.run(inp._key_event, vk, True)


async def wait(until='stable', timeout=5, window='', element='', target='', query='', expected='', match='exact', region=None):
    import asyncio
    if until not in ('stable', 'changed', 'value', 'element', 'window') or match not in ('exact', 'contains'):
        raise ValueError('Unknown wait condition')
    if not math.isfinite(float(timeout)) or not 0.1 <= float(timeout) <= 10:
        raise ValueError('Wait timeout must be 0.1–10 seconds')
    win = None if until == 'window' else await tools._window_for_action(window)
    if win is not None and 'error' in win:
        return win
    bbox = tuple(win['rect']) if win else None
    if region is not None:
        if len(region) != 4 or region[2] <= 0 or region[3] <= 0:
            raise ValueError('region must be physical [x,y,width,height]')
        bbox = (region[0], region[1], region[0] + region[2], region[1] + region[3])
    if until in ('value', 'element') and not (element or target or query):
        raise ValueError('A control selector is required')
    if until == 'window' and not (query or window):
        raise ValueError('A window title query is required')
    previous = None
    stable_since = None
    started = time.monotonic()
    try:
        while True:
            interaction.check()
            matched = False
            evidence = None
            if until in ('stable', 'changed'):
                current = await desktop.run(desktop.screenshot, bbox)
                if previous is not None:
                    diff = verify.diff_images(previous, current)
                    previous.close()
                    previous = None
                    if until == 'changed':
                        matched = bool(diff['changed'])
                    elif not diff['changed'] or (diff['percent'] is not None and diff['percent'] < 0.05):
                        stable_since = stable_since or time.monotonic()
                        matched = time.monotonic() - stable_since >= 0.3
                    else:
                        stable_since = None
                    evidence = diff
                previous = current
            elif until == 'window':
                windows = await desktop.run(desktop.enum_windows)
                hits = [w for w in windows if (query or window).casefold() in w['title'].casefold()]
                matched = len(hits) == 1
                evidence = {'count': len(hits), 'hwnd': hits[0]['hwnd'] if len(hits) == 1 else None}
            elif until == 'value':
                if element:
                    value = await tools.read_value(window=window, element=element, focus='never')
                else:
                    elements = await desktop.run(uia.list_elements, win['hwnd'], win['rect'], None)
                    hits = [el for el in elements if el.get('name') == (target or query)]
                    if len(hits) == 1:
                        from . import rw
                        value = await desktop.run(rw.read_value, win, x=hits[0]['x'], y=hits[0]['y'])
                    else:
                        value = {'ok': False}
                actual = str(value.get('value', ''))
                matched = value.get('ok') and (actual == expected if match == 'exact' else expected in actual)
                evidence = {'read_ok': value.get('ok'), 'matched': bool(matched)}
            else:
                elements = await desktop.run(uia.list_elements, win['hwnd'], win['rect'], None)
                if element:
                    old = scene.resolve(element)
                    wanted = old.get('name') if old else None
                else:
                    wanted = target or query
                hits = [el for el in elements if wanted and (el['name'] == wanted if match == 'exact' else wanted in el['name'])]
                matched = len(hits) == 1
                evidence = {'count': len(hits)}
            elapsed = time.monotonic() - started
            if matched:
                return {'ok': True, 'verified': True, 'condition': until, 'elapsed_ms': round(elapsed * 1000), 'evidence': evidence}
            if elapsed >= timeout:
                return {'ok': False, 'code': 'CONDITION_TIMEOUT', 'dispatched': False, 'verified': False, 'condition': until, 'elapsed_ms': round(elapsed * 1000), 'evidence': evidence}
            await asyncio.sleep(min(0.1, timeout - elapsed))
    finally:
        if previous is not None:
            previous.close()
