"""
input.py — win32 键鼠执行器（无任何 UIA/COM 依赖）。

相对 v1 的修正：
- type_text 使用 KEYEVENTF_UNICODE，任意字符（含中文/emoji/符号）不依赖键盘布局；
- press 正确处理 VkKeyScan 的 shift 状态位（v1 会把 "!" 按成 "1"）；
- scroll 水平方向使用 MOUSEEVENTF_HWHEEL（v1 用垂直轮滚水平）。

所有函数均为同步阻塞，约定在 desktop.run() 的专用线程中调用。
"""

from __future__ import annotations

import time
from typing import Optional
from . import interaction

_BTN_DOWN_UP = {}


def _win32():
    import win32api
    import win32con

    return win32api, win32con


# ── 鼠标 ────────────────────────────────────────────────────────

def move_to(x: int, y: int, steps: int = 0) -> None:
    """移动光标。steps>0 时做短暂分段移动（触发 hover 态、避免瞬移被某些 UI 忽略）。"""
    win32api, _ = _win32()
    if steps <= 0:
        _move_pixel(int(x), int(y))
        return
    x0, y0 = win32api.GetCursorPos()
    for i in range(1, steps + 1):
        nx = int(x0 + (x - x0) * i / steps)
        ny = int(y0 + (y - y0) * i / steps)
        _move_pixel(nx, ny)
        time.sleep(0.015)


def click(x: int, y: int, button: str = "left", double: bool = False,
          count: Optional[int] = None, move_settle_ms: int = 50,
          press_ms: int = 40, after_ms: int = 50, move_steps: int = 6) -> dict:
    win32api, win32con = _win32()
    btn_map = {
        "left": (win32con.MOUSEEVENTF_LEFTDOWN, win32con.MOUSEEVENTF_LEFTUP),
        "right": (win32con.MOUSEEVENTF_RIGHTDOWN, win32con.MOUSEEVENTF_RIGHTUP),
        "middle": (win32con.MOUSEEVENTF_MIDDLEDOWN, win32con.MOUSEEVENTF_MIDDLEUP),
    }
    if button not in btn_map:
        raise ValueError(f"未知鼠标按钮: {button}")
    times = (2 if double else 1) if count is None else int(count)
    if times not in (1, 2, 3):
        raise ValueError("count 必须是 1、2 或 3")
    timings = (int(move_settle_ms), int(press_ms), int(after_ms))
    if any(v < 0 or v > 1000 for v in timings):
        raise ValueError("点击时序参数必须在 0–1000ms 内")
    if type(move_steps) is not int or not 0 <= move_steps <= 20:
        raise ValueError('move_steps must be 0–20')
    down, up = btn_map[button]
    move_to(x, y, steps=move_steps)
    time.sleep(timings[0] / 1000)
    for i in range(times):
        button_event(button, True)
        try:
            time.sleep(timings[1] / 1000)
        finally:
            button_event(button, False)
        if i + 1 < times:
            time.sleep(timings[2] / 1000)
    return {"x": x, "y": y, "button": button, "double": times == 2,
            "count": times}


def hover(x: int, y: int) -> None:
    move_to(x, y, steps=6)
    time.sleep(0.1)


def drag_path(points: list, press_ms: int = 100, step_ms: int = 20,
              after_ms: int = 50, should_cancel=None, button: str = 'left') -> dict:
    if not isinstance(points, list) or not 2 <= len(points) <= 1024:
        raise ValueError("points 必须包含 2–1024 个点")
    normalized = []
    for point in points:
        if not isinstance(point, (list, tuple)) or len(point) != 2:
            raise ValueError("每个点都必须是 [x,y]")
        normalized.append((int(point[0]), int(point[1])))
    if len(set(normalized)) < 2:
        raise ValueError("路径至少需要两个不同点")
    press_ms, step_ms, after_ms = int(press_ms), int(step_ms), int(after_ms)
    if not 0 <= press_ms <= 1000 or not 0 <= step_ms <= 100 or not 0 <= after_ms <= 1000:
        raise ValueError("拖拽时序超出允许范围")
    if button not in ('left', 'right', 'middle'):
        raise ValueError('Invalid drag mouse button')
    win32api, win32con = _win32()
    move_to(*normalized[0], steps=5)
    time.sleep(0.05)
    button_event(button, True)
    try:
        time.sleep(press_ms / 1000)
        for x, y in normalized[1:]:
            if should_cancel and should_cancel():
                raise InputCancelled("用户已按 Esc 暂停，停止拖拽")
            _move_pixel(x, y)
            time.sleep(step_ms / 1000)
    finally:
        button_event(button, False)
    time.sleep(after_ms / 1000)
    return {"from": list(normalized[0]), "to": list(normalized[-1]),
            "points": len(normalized)}


def drag(x1: int, y1: int, x2: int, y2: int, steps: int = 12, button: str = 'left') -> dict:
    points = [(int(x1 + (x2 - x1) * i / steps),
               int(y1 + (y2 - y1) * i / steps)) for i in range(steps + 1)]
    return drag_path(points, button=button)


def scroll(x: int, y: int, direction: str, amount: int = 3) -> dict:
    """滚轮。up/down 用垂直轮，left/right 用水平轮（MOUSEEVENTF_HWHEEL）。"""
    if direction not in ("up", "down", "left", "right"):
        raise ValueError(f"未知滚动方向: {direction}")
    amount = int(amount)
    if amount <= 0 or amount > 100:
        raise ValueError("amount 必须在 1–100 内")
    win32api, win32con = _win32()
    interaction.check()
    move_to(x, y, steps=4)
    time.sleep(0.05)
    delta = amount * 120
    if direction in ("down", "left"):
        delta = -delta
    if direction in ("left", "right"):
        win32api.mouse_event(win32con.MOUSEEVENTF_HWHEEL, 0, 0, delta, 0)
    else:
        win32api.mouse_event(win32con.MOUSEEVENTF_WHEEL, 0, 0, delta, 0)
    return {"direction": direction, "amount": amount}


# ── 键盘 ────────────────────────────────────────────────────────

# ── 文本输入（UNICODE / 剪贴板双通道）─────────────────────────────
#
# 教训：keybd_event + KEYEVENTF_UNICODE 在实测中一个字都打不进去（标准 EDIT 控件
# 回读为空）。唯一可靠的注入 API 是 SendInput。
# 默认全 Unicode 输入，不碰剪贴板；仅显式 clipboard 路径做完整格式备份。

import ctypes
from ctypes import wintypes

_INPUT_KEYBOARD = 1
_KEYEVENTF_UNICODE = 0x4
_KEYEVENTF_KEYUP = 0x2


class _MOUSEINPUT(ctypes.Structure):
    _fields_ = [
        ("dx", wintypes.LONG), ("dy", wintypes.LONG),
        ("mouseData", wintypes.DWORD), ("dwFlags", wintypes.DWORD),
        ("time", wintypes.DWORD), ("dwExtraInfo", ctypes.POINTER(ctypes.c_ulong)),
    ]


class _KEYBDINPUT(ctypes.Structure):
    _fields_ = [
        ("wVk", wintypes.WORD), ("wScan", wintypes.WORD),
        ("dwFlags", wintypes.DWORD), ("time", wintypes.DWORD),
        ("dwExtraInfo", ctypes.POINTER(ctypes.c_ulong)),
    ]


class _HARDWAREINPUT(ctypes.Structure):
    _fields_ = [
        ("uMsg", wintypes.DWORD), ("wParamL", wintypes.WORD), ("wParamH", wintypes.WORD),
    ]


class _INPUT_UNION(ctypes.Union):
    _fields_ = [("mi", _MOUSEINPUT), ("ki", _KEYBDINPUT), ("hi", _HARDWAREINPUT)]


class _INPUT(ctypes.Structure):
    _fields_ = [("type", wintypes.DWORD), ("union", _INPUT_UNION)]


def _send_unicode_char(ch: str) -> None:
    """用 SendInput 发送一个 Unicode 字符（>U+FFFF 自动拆代理对）。

    检查 SendInput 返回值：被 UIPI（目标是提权进程）拦截时会静默丢字，
    必须抛异常让上层报告失败。
    """
    code = ord(ch)
    if code > 0xFFFF:
        code -= 0x10000
        units = [0xD800 + (code >> 10), 0xDC00 + (code & 0x3FF)]
    else:
        units = [code]
    events = []
    for u in units:
        for flags in (_KEYEVENTF_UNICODE, _KEYEVENTF_UNICODE | _KEYEVENTF_KEYUP):
            ev = _INPUT()
            ev.type = _INPUT_KEYBOARD
            ev.union.ki = _KEYBDINPUT(0, u, flags, 0, None)
            events.append(ev)
    arr = (_INPUT * len(events))(*events)
    sent = ctypes.windll.user32.SendInput(len(events), arr, ctypes.sizeof(_INPUT))
    if sent != len(events):
        err = ctypes.get_last_error()
        raise RuntimeError(
            f"SendInput 被拦截（{sent}/{len(events)}，GetLastError={err}）"
            "——目标窗口可能是提权进程（UIPI 隔离）"
        )


class InputCancelled(RuntimeError):
    pass


def _mouse_event(flags, x=0, y=0, data=0):
    if not flags & (0x0004 | 0x0010 | 0x0040):
        interaction.check()
    event = _INPUT()
    event.type = 0
    event.union.mi = _MOUSEINPUT(x, y, data & 0xFFFFFFFF, flags, 0, ctypes.cast(ctypes.c_void_p(interaction.OWN_TAG), ctypes.POINTER(ctypes.c_ulong)))
    if ctypes.windll.user32.SendInput(1, ctypes.byref(event), ctypes.sizeof(_INPUT)) != 1:
        raise RuntimeError("SendInput rejected a mouse event")


def _move_pixel(x, y):
    from .desktop import screen_bounds
    left, top, right, bottom = screen_bounds()
    if not left <= x < right or not top <= y < bottom:
        raise ValueError("Mouse coordinate outside the virtual desktop")
    # Aim at the centre of the pixel's normalized interval, including negative-origin monitors.
    nx = min(65535, int((x - left + 0.5) * 65536 / (right - left)))
    ny = min(65535, int((y - top + 0.5) * 65536 / (bottom - top)))
    _mouse_event(0x8000 | 0x4000 | 0x0001, nx, ny)


def button_event(button, down=True, lease=30):
    # The lease sweeper must not release between recording ownership and dispatch.
    with interaction._lock:
        return _button_event_locked(button, down, lease)


def _button_event_locked(button, down=True, lease=30):
    flags = {"left": (2, 4), "right": (8, 16), "middle": (32, 64)}
    if button not in flags:
        raise ValueError("Unknown mouse button")
    if down:
        win32api, win32con = _win32()
        vk = {"left": 1, "right": 2, "middle": 4}[button]
        if ctypes.windll.user32.GetAsyncKeyState(vk) & 0x8000:
            raise interaction.Interrupted("Mouse button already held; no new button-down sent")
        interaction.own_button(button, True, lease)
    elif button not in interaction.status()["buttons"]:
        return
    try:
        _mouse_event(flags[button][0 if down else 1])
        if not down:
            interaction.own_button(button, False)
    except Exception:
        if down:
            interaction.own_button(button, False)
        raise


def _send_unicode_chunk(text: str) -> None:
    events = []
    boundaries = []
    for ch in text:
        code = ord(ch)
        if code > 0xFFFF:
            code -= 0x10000
            units = [0xD800 + (code >> 10), 0xDC00 + (code & 0x3FF)]
        else:
            units = [code]
        for unit in units:
            for flags in (_KEYEVENTF_UNICODE, _KEYEVENTF_UNICODE | _KEYEVENTF_KEYUP):
                event = _INPUT()
                event.type = _INPUT_KEYBOARD
                event.union.ki = _KEYBDINPUT(0, unit, flags, 0, None)
                events.append(event)
        boundaries.append(len(events))
    arr = (_INPUT * len(events))(*events)
    sent = ctypes.windll.user32.SendInput(len(events), arr, ctypes.sizeof(_INPUT))
    if sent != len(events):
        err = ctypes.get_last_error()
        raise interaction.Interrupted(
            f"SendInput 部分派发或被拦截（{sent}/{len(events)}，GetLastError={err}）；请读回确认，不能重发整段。",
            chunk_typed=sum(boundary <= sent for boundary in boundaries),
            partial=sent > 0, uncertain=sent not in (0, *boundaries))


def _type_unicode(text: str, interval: float, should_cancel=None, chunks=None) -> None:
    win32api, win32con = _win32()
    pending = []
    typed = 0

    def flush() -> None:
        nonlocal typed
        if pending:
            try:
                interaction.check()
            except interaction.Interrupted as error:
                error.progress.update(typed=typed, total=len(text), partial=typed > 0)
                raise
            chunk = "".join(pending)
            pending.clear()
            try:
                _send_unicode_chunk(chunk)
            except Exception as error:
                progress = getattr(error, 'progress', {})
                completed = typed + int(progress.get('chunk_typed', 0))
                raise interaction.Interrupted(str(error), typed=completed, total=len(text),
                    partial=completed > 0 or progress.get('partial', False),
                    uncertain=progress.get('uncertain', not isinstance(error, interaction.Interrupted))) from error
            typed += len(chunk)
            time.sleep(interval * len(chunk))

    for ch in (chunks if chunks is not None else text):
        if should_cancel and should_cancel():
            raise interaction.Interrupted("Text input stopped; do not replay the completed prefix.", typed=typed, total=len(text), partial=typed > 0)
        try:
            interaction.check()
        except interaction.Interrupted as error:
            error.progress.update(typed=typed, total=len(text), partial=typed > 0)
            raise
        if ch in ("\n", "\r\n", "\t"):
            flush()
            vk = win32con.VK_RETURN if '\n' in ch else win32con.VK_TAB
            _key_event(vk)
            _key_event(vk, keyup=True)
            typed += len(ch)
            time.sleep(interval)
        else:
            pending.append(ch)
            if chunks is not None or len(pending) >= 8:
                flush()
    flush()


def _clipboard_paste(text: str, should_cancel=None) -> dict:
    import win32clipboard

    from .clipboard import ClipboardBackup

    if should_cancel and should_cancel():
        raise InputCancelled("用户已按 Esc 暂停，取消剪贴板输入")
    with ClipboardBackup() as backup:
        win32clipboard.OpenClipboard()
        try:
            win32clipboard.EmptyClipboard()
            win32clipboard.SetClipboardData(win32clipboard.CF_UNICODETEXT, text)
        finally:
            win32clipboard.CloseClipboard()
        time.sleep(0.05)
        press(["ctrl", "v"])
        time.sleep(0.3)
    return {"restored": backup.restored, "formats": backup.formats_after}


def type_text(text: str, interval: float = 0.02, method: str = "auto",
              should_cancel=None, text_chunks=None) -> dict:
    """输入文本；auto/unicode 不修改剪贴板，clipboard 先完整备份再粘贴。"""
    if method not in ("auto", "unicode", "clipboard"):
        raise ValueError(f"未知输入方式: {method}")
    if method == "clipboard":
        result = _clipboard_paste(text, should_cancel)
        return {"len": len(text), "method": "clipboard",
                "clipboard_restored": result["restored"],
                "clipboard_formats": result["formats"]}
    _type_unicode(text, interval, should_cancel, text_chunks)
    return {"len": len(text), "method": "unicode", "clipboard_restored": None}


_NAMED_KEYS = {
    "enter": "VK_RETURN", "return": "VK_RETURN", "tab": "VK_TAB",
    "esc": "VK_ESCAPE", "escape": "VK_ESCAPE", "space": "VK_SPACE",
    "backspace": "VK_BACK", "delete": "VK_DELETE", "insert": "VK_INSERT",
    "up": "VK_UP", "down": "VK_DOWN", "left": "VK_LEFT", "right": "VK_RIGHT",
    "home": "VK_HOME", "end": "VK_END",
    "pageup": "VK_PRIOR", "pagedown": "VK_NEXT",
    "f1": "VK_F1", "f2": "VK_F2", "f3": "VK_F3", "f4": "VK_F4",
    "f5": "VK_F5", "f6": "VK_F6", "f7": "VK_F7", "f8": "VK_F8",
    "f9": "VK_F9", "f10": "VK_F10", "f11": "VK_F11", "f12": "VK_F12",
}

_MODIFIERS = {
    "ctrl": "VK_CONTROL", "control": "VK_CONTROL",
    "alt": "VK_MENU", "shift": "VK_SHIFT", "win": "VK_LWIN",
}


def _resolve_key(key: str) -> tuple[int, list[int]]:
    """把按键名解析为 (vk, 额外需要的修饰 vk 列表)。正确处理 shift 状态位。"""
    win32api, win32con = _win32()
    kl = key.strip().lower()
    if kl in _MODIFIERS:
        vk = getattr(win32con, _MODIFIERS[kl])
        return vk, [vk]
    if kl in _NAMED_KEYS:
        return getattr(win32con, _NAMED_KEYS[kl]), []
    if len(key) == 1:
        v = win32api.VkKeyScan(key)
        if v != -1:
            vk = v & 0xFF
            state = (v >> 8) & 0xFF
            extra = []
            if state & 1:
                extra.append(win32con.VK_SHIFT)
            if state & 2:
                extra.append(win32con.VK_CONTROL)
            if state & 4:
                extra.append(win32con.VK_MENU)
            return vk, extra
        # VkKeyScan 无法映射时不能静默发废键，与多字符分支一致地报错
        raise ValueError(f"未知按键: {key}")
    raise ValueError(f"未知按键: {key}")


# 扩展键集合：这些键的扫描码需要 KEYEVENTF_EXTENDEDKEY
# （方向键/Home/End/PgUp/PgDn/Ins/Del/Win/右Ctrl/右Alt/小键盘除号）
_EXTENDED_VKS = {
    0x21, 0x22, 0x23, 0x24,  # PRIOR NEXT END HOME
    0x25, 0x26, 0x27, 0x28,  # LEFT UP RIGHT DOWN
    0x2D, 0x2E,              # INSERT DELETE
    0x5B, 0x5C,              # LWIN RWIN
    0x6F,                    # DIVIDE
    0xA3, 0xA5,              # RCONTROL RMENU
}


def _key_event(vk: int, keyup: bool = False) -> None:
    with interaction._lock:
        return _key_event_locked(vk, keyup)


def _key_event_locked(vk: int, keyup: bool = False) -> None:
    """以扫描码方式发送按键（KEYEVENTF_SCANCODE）。

    实测依据：SDL2/pygame/DirectInput 类游戏只认扫描码——
    keybd_event(vk, 0, ...) 画面差异 0.16%（没收到），
    keybd_event(0, scancode, SCANCODE) 差异 28.93%（收到了）。
    """
    win32api, win32con = _win32()
    if not keyup and vk not in interaction.keys() and ctypes.windll.user32.GetAsyncKeyState(vk) & 0x8000:
        raise interaction.Interrupted("A key is already held outside this engine; no key-down was sent.")
    if keyup:
        if vk not in interaction.keys():
            return
    elif not interaction.own_key(vk, True):
        return
    sc = win32api.MapVirtualKey(vk, 0)  # MAPVK_VK_TO_VSC
    flags = win32con.KEYEVENTF_SCANCODE
    if vk in _EXTENDED_VKS:
        flags |= win32con.KEYEVENTF_EXTENDEDKEY
    if keyup:
        flags |= win32con.KEYEVENTF_KEYUP
    event = _INPUT()
    event.type = _INPUT_KEYBOARD
    event.union.ki = _KEYBDINPUT(0, sc, flags, 0, None)
    if ctypes.windll.user32.SendInput(1, ctypes.byref(event), ctypes.sizeof(_INPUT)) != 1:
        if not keyup:
            interaction.own_key(vk, False)
        raise RuntimeError("SendInput rejected a key event; the target may have higher privileges")
    if keyup:
        interaction.own_key(vk, False)


def press(keys: list[str], interval: float = 0.03) -> dict:
    """组合键：修饰键按住 → 普通键依次点按（含其自身需要的 shift 等）→ 修饰键释放。

    全部走扫描码通道，对游戏/模拟器/远程桌面同样有效。
    """
    if not keys:
        raise ValueError("keys 不能为空")

    mods: list[int] = []
    normals: list[tuple[int, list[int]]] = []
    for k in keys:
        kl = k.strip().lower()
        vk, extra = _resolve_key(k)
        if kl in _MODIFIERS:
            if vk not in mods:
                mods.append(vk)
        else:
            normals.append((vk, extra))

    held = []
    borrowed = interaction.keys()
    try:
        for vk in mods:
            if vk in borrowed:
                continue
            _key_event(vk)
            held.append(vk)
            time.sleep(interval)
        for vk, extra in normals:
            if vk in borrowed:
                raise ValueError("Release this held key before pressing it again")
            extras = [evk for evk in extra if evk not in held and evk not in borrowed]
            for evk in extras:
                _key_event(evk)
                held.append(evk)
                time.sleep(0.01)
            _key_event(vk)
            held.append(vk)
            time.sleep(interval)
            _key_event(vk, keyup=True)
            held.remove(vk)
            for evk in reversed(extras):
                _key_event(evk, keyup=True)
                held.remove(evk)
        time.sleep(interval)
    finally:
        for vk in reversed(held):
            try:
                _key_event(vk, keyup=True)
            except Exception:
                pass
    return {"keys": keys}
