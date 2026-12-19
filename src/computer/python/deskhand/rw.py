"""
rw.py — 精确读写层：UIA Value/Text pattern 读取 + 身份校验 + 安全写入。

设计原则（与 DeskHand 一致）：
- 能走结构化通道的绝不走像素：读取用 ValuePattern / TextPattern，逐字精确；
- 写之前先校验控件身份（名称 / 矩形 IoU），身份不符报 stale 而不是写错地方；
- 默认追加语义（append_text），整篇覆盖必须显式确认（set_value + confirm_overwrite）。

所有函数为同步阻塞，约定在 desktop.run() 的专用 STA 线程中调用。
"""

from __future__ import annotations

from typing import Optional

from .engine import desktop, uia


class RwError(RuntimeError):
    """读写层错误。message 面向调用方（主模型/用户），可直接展示。"""


def _norm(s: Optional[str]) -> str:
    """行尾归一化（RichEdit 会把 \n 存成 \r\n；比较前统一，避免误报不一致）。"""
    return (s or "").replace("\r\n", "\n").replace("\r", "\n")


def _readback_value(ctrl, expected):
    """Read immediately; only wait if the provider has not exposed the new value."""
    import time
    from .engine import interaction
    deadline = time.monotonic() + 0.7
    while True:
        value = ctrl.GetPattern(uia._u().PatternId.ValuePattern).Value
        if _norm(value) == _norm(expected) or time.monotonic() >= deadline:
            return value
        interaction.check()
        time.sleep(0.02)


def _guard_write(win):
    from .engine import interaction
    interaction.check()
    desktop.validate_input_target(win, [])


def _resolve_target(win, element=None, target="", x=None, y=None) -> dict:
    """把 (element | target | x,y) 解析为窗口内一个点 + 期望身份，返回
    {x, y, expect_name, expect_rect} 或抛 RwError。"""
    if element:
        from .engine import scene
        el = scene.resolve(element)
        if el is None:
            raise RwError(f"元素「{element}」不存在或快照已过期（>120s），请重新 look")
        if not scene.matches_window(win["hwnd"]):
            raise RwError("stale：元素快照属于另一个窗口，请对目标窗口重新 look")
        rect = None
        if all(el.get(k) is not None for k in ("left", "top", "right", "bottom")):
            rect = (el["left"], el["top"], el["right"], el["bottom"])
        return {"x": el["x"], "y": el["y"], "expect_name": el.get("name", "") or "",
                "expect_rect": rect, "expect_type": el.get("type", ""),
                "expect_automation_id": el.get("automation_id", ""), "element": el}
    if x is not None and y is not None:
        return {"x": int(x), "y": int(y), "expect_name": target or "",
                "expect_rect": None, "element": None}
    if target:
        # Exact, live accessible names precede the OCR/memory fallback.
        matches = [el for el in uia.list_elements(win['hwnd'], win['rect'], None)
                   if el.get('name', '').casefold() == target.casefold()]
        if len(matches) > 1:
            raise RwError('Ambiguous accessible name; select an element from a fresh look')
        if len(matches) == 1:
            el = matches[0]
            return {'x': el['x'], 'y': el['y'], 'expect_name': el['name'],
                    'expect_rect': (el['left'], el['top'], el['right'], el['bottom']),
                    'expect_type': el['type'], 'expect_automation_id': el.get('automation_id', ''), 'element': None}
        # 确定性两级定位：记忆库 → OCR（不走 VL；找不到就交给主模型看图）
        from .engine import locate, memory as mem, ocr
        app_key = desktop.app_key(win)
        bbox = tuple(win["rect"])
        shot = desktop.screenshot(bbox)
        store = locate.get_memory()
        try:
            if store:
                rec = store.lookup(app_key, target)
                if rec:
                    cx = int(bbox[0] + rec["rel_x"] * (bbox[2] - bbox[0]))
                    cy = int(bbox[1] + rec["rel_y"] * (bbox[3] - bbox[1]))
                    sig = mem.crop_signature(shot, cx - bbox[0], cy - bbox[1])
                    if rec["crop_sig"] and store.validate_sig(rec["crop_sig"], sig):
                        return {"x": cx, "y": cy, "expect_name": target,
                                "expect_rect": None, "element": None}
            if ocr.available():
                hit = ocr.find_text(ocr.recognize(shot), target)
                if hit:
                    return {"x": bbox[0] + hit["cx"], "y": bbox[1] + hit["cy"],
                            "expect_name": target,
                            "expect_rect": (bbox[0] + hit["left"], bbox[1] + hit["top"],
                                            bbox[0] + hit["right"], bbox[1] + hit["bottom"]),
                            "element": None}
        finally:
            shot.close()
        raise RwError(
            f"无法定位「{target}」：记忆未命中、OCR 未找到文字。"
            f"请先 look() 查看标注图，再使用最新元素编号或 click(x, y)。")
    raise RwError("必须提供 element / target / x,y 之一")


def find_control(win, *, element=None, target="", x=None, y=None,
                 want_action=False) -> tuple:
    """按元素/目标/坐标解析出 (ctrl, pats, hit)。身份不符抛 RwError(stale)。

    返回的 ctrl 为 uiautomation Control，pats 为可用 pattern 集合。
    """
    if not uia.available():
        raise RwError("未安装 uiautomation（pip install uiautomation），UIA 通道不可用")
    t = _resolve_target(win, element, target, x, y)
    hwnd, win_rect = win["hwnd"], tuple(win["rect"])
    fast = uia._fast_control(hwnd, t['x'], t['y'], t['expect_name'], t['expect_rect'], want_action,
                             t.get('expect_type', ''), t.get('expect_automation_id', ''))
    if fast:
        return fast
    controls = uia._collect_controls(hwnd, win_rect)["controls"]
    hit = uia._nearest(controls, t["x"], t["y"], require_action=want_action)
    if hit is None:
        raise RwError(
            f"({t['x']},{t['y']}) 附近没有可操作的 UIA 控件。"
            f"该软件可能未暴露控件树（Electron/自绘/游戏），请用 look() 看图后 x,y 直点。")
    if not uia._same_target(
            hit, t["expect_name"], t["expect_rect"],
            t.get("expect_type", ""), t.get("expect_automation_id", "")):
        raise RwError(
            f"stale：该位置现在的控件是「{hit['name'] or hit['type']}」（{hit['type']}），"
            f"与期望的「{t['expect_name'] or '未命名'}」不符。请重新 look 后再操作。")
    ctrl, pats = uia._resolve_action_control(
        hit, hwnd, win_rect, t["expect_name"], t["expect_rect"],
        want_action=want_action, expect_type=t.get("expect_type", ""),
        expect_automation_id=t.get("expect_automation_id", ""))
    if ctrl is None:
        raise RwError("无法取得该位置的可操作控件（点定位与逐节点重扫均未命中）")
    return ctrl, pats, hit


def focus_target(win, *, element=None, target=''):
    """SetFocus without a mouse click, preserving text selection and caret position."""
    import time
    from .engine import focus, interaction
    ctrl, _, _ = find_control(win, element=element, target=target)
    interaction.check()
    desktop.validate_input_target(win, [])
    if ctrl.SetFocus() is False:
        return {'ok': False, 'code': 'FOCUS_TARGET_UNCONFIRMED', 'error': '目标控件拒绝聚焦，未发送按键或文字。'}
    identity = focus.control_token(ctrl)
    deadline = time.monotonic() + .3
    while not focus.matches_token(identity):
        interaction.check()
        if time.monotonic() >= deadline:
            return {'ok': False, 'code': 'FOCUS_TARGET_UNCONFIRMED', 'error': '焦点没有到达目标控件，未发送按键或文字。'}
        time.sleep(.02)
    # A completed edit latch must not survive a verified move to a non-editor.
    # Unknown providers retain the latch: SetFocus alone does not prove safety.
    if identity is not None and focus.inspect(win['hwnd']).get('editable') is False:
        focus.clear(win['hwnd'])
    return {'ok': True, '_focus_token': identity}


def read_value(win, *, element=None, target="", x=None, y=None) -> dict:
    """ValuePattern 精确读取控件值（输入框/文档等）。返回 {value, source, control}。"""
    ctrl, pats, hit = find_control(win, element=element, target=target, x=x, y=y)
    if "value" not in pats:
        raise RwError(f"控件「{hit['name'] or hit['type']}」不支持 ValuePattern"
                      f"（可用 pattern: {sorted(pats) or '无'}），请改用 read_document")
    v = ctrl.GetPattern(uia._u().PatternId.ValuePattern).Value
    return {"ok": True, "value": v, "source": "value_pattern",
            "control": {"name": hit["name"], "type": hit["type"]},
            "char_len": len(v or "")}


def read_selection(win, *, element=None, target="", x=None, y=None) -> dict:
    """通过 TextPattern 精确读取当前选区，不触碰系统剪贴板。"""
    ctrl, pats, hit = find_control(win, element=element, target=target, x=x, y=y)
    name = hit["name"] or hit["type"]
    try:
        pattern = ctrl.GetPattern(uia._u().PatternId.TextPattern)
        ranges = pattern.GetSelection()
        if hasattr(ranges, "Length"):
            ranges = [ranges.GetElement(index) for index in range(ranges.Length)]
        parts = [item.GetText(-1) for item in ranges]
        text = "".join(parts)
        return {"ok": True, "text": text, "source": "text_pattern_selection",
                "exact": True, "char_len": len(text),
                "control": {"name": name, "type": hit["type"]}}
    except Exception as exc:
        raise RwError(f"控件「{name}」不支持 TextPattern 选区读取: {exc}")


def read_document(win, *, element=None, target="", x=None, y=None) -> dict:
    """TextPattern 读取文档全文（DocumentRange.GetText(-1)），逐级降级：
    TextPattern → ValuePattern → OCR（如实标注 source，OCR 结果不保真）。
    """
    ctrl, pats, hit = find_control(win, element=element, target=target, x=x, y=y)
    name = hit["name"] or hit["type"]
    # 1) TextPattern（纯文本全文，逐字精确）
    try:
        _U = uia._u()
        pattern = ctrl.GetPattern(_U.PatternId.TextPattern)
        if pattern:
            text = pattern.DocumentRange.GetText(-1)
            return {"ok": True, "text": text, "source": "text_pattern", "exact": True,
                    "control": {"name": name, "type": hit["type"]},
                    "char_len": len(text or "")}
    except Exception:
        pass
    # 2) ValuePattern
    if "value" in pats:
        v = ctrl.GetPattern(uia._u().PatternId.ValuePattern).Value
        return {"ok": True, "text": v, "source": "value_pattern", "exact": True,
                "control": {"name": name, "type": hit["type"]},
                "char_len": len(v or "")}
    # 3) OCR 兜底（不保真，如实告知）
    from .engine import ocr
    if not ocr.available():
        raise RwError(f"控件「{name}」既无 TextPattern/ValuePattern，本地 OCR 也未安装，无法读取")
    rect = hit.get("rect")
    shot = desktop.screenshot(rect)
    try:
        items = ocr.recognize(shot)
        text = " ".join(str(it["text"]) for it in items if not it.get("line"))
    finally:
        shot.close()
    return {"ok": True, "text": text, "source": "ocr_fallback", "exact": False,
            "warning": "OCR 读取不保真（实测中文混合串字符准确率约 63%），关键数据请勿直接采信",
            "control": {"name": name, "type": hit["type"]},
            "char_len": len(text or "")}


def append_text(win, text: str, *, element=None, target="", x=None, y=None,
                separator: str = "\n") -> dict:
    """安全追加：读旧值 → 校验身份 → 旧值 + separator + text → SetValue → 回读逐字验证。

    绝不覆盖已有内容；任何一步身份不符都会报 stale 而中止。
    """
    if not text:
        raise RwError("text 不能为空")
    ctrl, pats, hit = find_control(win, element=element, target=target, x=x, y=y)
    if "value" not in pats:
        raise RwError(f"控件「{hit['name'] or hit['type']}」不支持 ValuePattern，无法后台追加；"
                      f"可用 pattern: {sorted(pats) or '无'}")
    vp = ctrl.GetPattern(uia._u().PatternId.ValuePattern)
    _check_text_write(hit, vp)
    old = vp.Value or ""
    sep = "" if not old or old.endswith("\n") else separator
    expected = old + sep + text
    focus_before = uia._foreground_hwnd()
    _guard_write(win)
    uia._call_pattern(vp.SetValue, expected)
    after = _readback_value(ctrl, expected)
    focus_after = uia._foreground_hwnd()
    return {"ok": True, "appended": len(text), "old_len": len(old),
            "new_len": len(after or ""),
            # 行尾归一化后比较：RichEdit 会把 \n 存成 \r\n，属框架行为不是数据损坏
            "verified": _norm(after) == _norm(expected),
            "value_tail": (after or "")[-80:],
            "focus_changed": focus_before is not None and focus_after is not None
                             and focus_before != focus_after}


def set_value(win, text: str, *, confirm_overwrite: bool = False,
              element=None, target="", x=None, y=None) -> dict:
    """整篇覆盖写入。必须 confirm_overwrite=True 显式确认，否则拒绝执行。

    覆盖是危险操作（DeskHand 实测过 SetValue 会静默清空原文）：默认关闭，
    追加请用 append_text。
    """
    if not confirm_overwrite:
        raise RwError(
            "拒绝整篇覆盖：SetValue 会替换控件全部内容。如需追加请用 append_text；"
            "确认要覆盖请传 confirm_overwrite=true。")
    if not text:
        raise RwError("text 不能为空")
    ctrl, pats, hit = find_control(win, element=element, target=target, x=x, y=y)
    if "value" not in pats:
        raise RwError(f"控件「{hit['name'] or hit['type']}」不支持 ValuePattern"
                      f"（可用 pattern: {sorted(pats) or '无'}）")
    focus_before = uia._foreground_hwnd()
    vp = ctrl.GetPattern(uia._u().PatternId.ValuePattern)
    _check_text_write(hit, vp)
    old_len = len(vp.Value or "")
    _guard_write(win)
    uia._call_pattern(vp.SetValue, text)
    after = _readback_value(ctrl, text)
    focus_after = uia._foreground_hwnd()
    return {"ok": True, "overwritten": True, "old_len": old_len,
            "new_len": len(after or ""),
            "verified": _norm(after) == _norm(text),
            "focus_changed": focus_before is not None and focus_after is not None
                             and focus_before != focus_after}


def _check_text_write(hit, pattern):
    if hit.get('type') == 'combobox':
        raise RwError('下拉框的文字值不等于选中项。请使用 keys(element=控件编号,scope=control) 切换选项，或展开后选择；不要用 set_value/append 伪造选择结果。')
    if pattern.IsReadOnly:
        raise RwError('该控件只读，未写入任何文字。')


def invoke_button(win, *, element):
    """Queue one native button activation; never block on a modal UIA Invoke."""
    import win32gui
    from .engine import interaction
    ctrl, _, hit = find_control(win, element=element)
    hwnd = int(ctrl.NativeWindowHandle or 0)
    name = win32gui.GetClassName(hwnd).lower() if hwnd else ''
    if hit['type'] != 'button' or not (name == 'button' or '.button.' in name):
        return {'ok': False, 'dispatched': False, 'error': '此按钮不支持安全的异步原生激活，请使用 click(element)。'}
    if not win32gui.IsWindowEnabled(hwnd):
        return {'ok': False, 'dispatched': False, 'error': '按钮当前不可用，未派发操作。'}
    if not desktop.same_window_family(win['hwnd'], hwnd):
        raise RwError('按钮已不属于目标窗口，未派发操作。')
    # BM_CLICK has no pointer payload. PostMessage acceptance is not completion;
    # the caller must observe the resulting dialog/value before declaring success.
    with interaction._lock:
        interaction.check()
        desktop.validate_input_target(win, [])
        win32gui.PostMessage(hwnd, 0xF5, 0, 0)
    return {'ok': True, 'dispatched': True, 'queued': True, 'verified': None,
            'effective': None, 'source': 'native_button_post'}


def _combo_message(hwnd, message, wparam=0, lparam=0):
    import ctypes
    from ctypes import wintypes
    send = ctypes.windll.user32.SendMessageTimeoutW
    send.argtypes = [wintypes.HWND, wintypes.UINT, ctypes.c_size_t, ctypes.c_ssize_t,
                     wintypes.UINT, wintypes.UINT, ctypes.POINTER(ctypes.c_size_t)]
    send.restype = ctypes.c_ssize_t
    result = ctypes.c_size_t()
    if not send(hwnd, message, wparam, lparam, 0x22, 500, ctypes.byref(result)):
        raise RwError('下拉控件读取超时或不可用；未自动重试。')
    return ctypes.c_ssize_t(result.value).value


def select_option(win, text, *, element='', target=''):
    """Select a classic string dropdown through guarded real keys, never SetValue."""
    import ctypes
    import win32gui
    from .engine import input as inp, interaction
    ctrl, pats, hit = find_control(win, element=element, target=target)
    if not isinstance(text, str) or not 1 <= len(text) <= 2000:
        raise RwError('选项文字必须为 1–2000 字符')
    if hit['type'] != 'combobox':
        raise RwError('text 选项仅用于下拉框；列表项请直接 element(operation=select)')
    hwnd = int(ctrl.NativeWindowHandle or 0)
    name = win32gui.GetClassName(hwnd).lower() if hwnd else ''
    if not (name == 'combobox' or '.combobox.' in name):
        raise RwError('此下拉框不是标准 Windows 控件；请展开后重新观察，选择目标列表项。')
    style = win32gui.GetWindowLong(hwnd, -16)
    if style & 3 != 3 or (style & 0x30 and not style & 0x200):
        raise RwError('此下拉框不支持可靠的原生文字选项定位；请展开后选择列表项。')
    count = _combo_message(hwnd, 0x146)  # CB_GETCOUNT
    if not 1 <= count <= 200:
        raise RwError('选项数量超出原生选择预算；请展开后定位具体列表项。')
    text_buffer = ctypes.create_unicode_buffer(text)
    address = ctypes.addressof(text_buffer)
    start = ctypes.c_size_t(-1).value
    index = _combo_message(hwnd, 0x158, start, address)  # CB_FINDSTRINGEXACT
    if index < 0 or index >= count:
        return {'ok': False, 'dispatched': False, 'verified': False, 'error': '没有找到该选项，未改变选择。'}
    if _combo_message(hwnd, 0x158, index, address) != index:
        return {'ok': False, 'dispatched': False, 'verified': False, 'ambiguous': True,
                'error': '同名选项不唯一，请展开后选择明确的列表项。'}
    before = _combo_message(hwnd, 0x147)  # CB_GETCURSEL
    if before == index:
        return {'ok': True, 'dispatched': False, 'verified': True, 'selected_index': index}
    if interaction.keys() or any(ctypes.windll.user32.GetAsyncKeyState(vk) & 0x8000 for vk in (16, 17, 18, 91, 92)):
        raise RwError('请先松开修饰键，再选择下拉选项；未改变选择。')
    interaction.check()
    desktop.validate_input_target(win, [])
    if not desktop.same_window_family(win['hwnd'], hwnd):
        raise RwError('下拉框已不属于目标窗口，未派发输入。')
    if ctrl.SetFocus() is False:
        raise RwError('下拉框拒绝聚焦，未发送选项按键。')
    if _combo_message(hwnd, 0x157):  # CB_GETDROPPEDSTATE; close this control only.
        _combo_message(hwnd, 0x14F, 0)  # CB_SHOWDROPDOWN
    inp.press(['home'] + ['down'] * index, interval=0.015)
    after = _combo_message(hwnd, 0x147)
    return {'ok': after == index, 'dispatched': True, 'verified': after == index,
            'selected_index': after, 'expected_index': index, 'source': 'native_dropdown_keys'}
