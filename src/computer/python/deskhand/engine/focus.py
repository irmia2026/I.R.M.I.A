"""Control focus and application shortcuts differ from foreground-window activation."""

from __future__ import annotations

from . import desktop

_pending: dict[int, None] = {}
_EDIT_TYPES = {50004}
_NON_EDIT_TYPES = {50000, 50002, 50005, 50007, 50009, 50011, 50013, 50018, 50019, 50024}


def inspect(hwnd=None) -> dict:
    result = {"editable": None, "role": "unknown", "pending_edit": int(hwnd or 0) in _pending}
    try:
        import uiautomation as automation
        control = automation.GetFocusedControl()
        if control is None:
            return result
        kind = int(control.ControlType)
        result.update(role=str(control.ControlTypeName), name=str(control.Name)[:100])
        if kind in _EDIT_TYPES:
            result["editable"] = True
        elif kind in _NON_EDIT_TYPES:
            result["editable"] = False
        else:
            try:
                value = control.GetValuePattern()
                if value is not None:
                    result["editable"] = not bool(value.IsReadOnly)
            except Exception:
                pass
        result["password"] = bool(control.IsPassword)
    except Exception as error:
        result["unavailable"] = type(error).__name__
    return result


def control_token(control):
    try:
        identity = tuple(int(v) for v in control.GetRuntimeId())
        if identity: return ('runtime', *identity)
    except Exception:
        pass
    try:
        native = int(control.NativeWindowHandle or 0)
        if native: return ('native', native)
    except Exception:
        pass
    return None


def matches_token(expected):
    if expected is None: return True
    try:
        import uiautomation as automation
        return control_token(automation.GetFocusedControl()) == tuple(expected)
    except Exception:
        return False


def text_entered(hwnd) -> None:
    key = int(hwnd or 0)
    _pending.pop(key, None)
    _pending[key] = None
    while len(_pending) > 8:
        del _pending[next(iter(_pending))]


def clear(hwnd=None) -> None:
    if hwnd is None:
        _pending.clear()
    else:
        _pending.pop(int(hwnd), None)


def normalize_keys(keys) -> list[str]:
    if isinstance(keys, str):
        if "," in keys or not keys.strip():
            raise ValueError('Use a chord such as "ctrl+s", or an array of key names.')
        keys = keys.split("+")
    if not isinstance(keys, list) or not 1 <= len(keys) <= 12:
        raise ValueError("keys must contain 1–12 key names")
    if any(not isinstance(key, str) or not key.strip() or len(key) > 24 for key in keys):
        raise ValueError("invalid key name")
    return [key.strip().lower() if len(key.strip()) > 1 else key.strip() for key in keys]


def shortcut_risk(keys: list[str], state: dict, scope="auto") -> bool:
    if scope not in ("auto", "application", "control"):
        raise ValueError("scope must be auto, application or control")
    if scope == "control":
        return False
    if all(key.lower() in {'ctrl', 'control', 'alt', 'shift', 'win', 'lwin', 'rwin', 'lctrl', 'rctrl', 'lshift', 'rshift', 'lalt', 'ralt'} for key in keys):
        return False  # Holding a modifier is not itself a text/application shortcut.
    editing = state.get("editable") is True or state.get("pending_edit") is True
    if scope == "application":
        return editing or state.get("editable") is None
    if not editing:
        return False
    names = {key.lower() for key in keys}
    has_command_modifier = bool(names & {"ctrl", "control", "alt", "win", "lwin", "rwin"})
    return not has_command_modifier and any(len(key) == 1 or key.lower() == "space" for key in keys)


def check_shortcut(hwnd, keys, scope="auto") -> dict:
    state = inspect(hwnd)
    if shortcut_risk(keys, state, scope):
        return {"ok": False, "code": "FOCUS_EDITABLE", "focus": state,
                "error": "Text editing may still own the focus. Finish the edit with an explicit method, "
                         "or click the intended non-editable control before sending an application shortcut. "
                         "Use scope=control only for a key intended for the current input field."}
    return {"ok": True, "focus": state}


def focus_element(hwnd, element: dict) -> dict:
    """Click only the explicitly selected scene element, never a guessed blank area."""
    from . import scene, input as inp
    from .. import rw
    if not scene.matches_window(hwnd):
        return {"ok": False, "error": "The element belongs to a different or expired window snapshot."}
    if element.get("type") in ("input", "edit", "combobox"):
        return {"ok": False, "error": "return_to must identify a non-editable control."}
    x, y = int(element["x"]), int(element["y"])
    win = desktop.window_from_hwnd(hwnd)
    desktop.validate_input_target(win, [(x, y)])
    if element.get("source") == "uia":
        control, _, _ = rw.find_control(win, element=element["id"])
        if control.SetFocus() is False:
            return {'ok': False, 'application_ready': False, 'error': '无法确认目标已取得焦点；编辑锁存保留。'}
    else:
        # This click is an explicit caller-selected destination, not a guessed blur.
        inp.click(x, y)
    state = inspect(hwnd)
    if state.get("editable") is True:
        return {"ok": False, "focus": state, "error": "The selected target still has editable focus."}
    if state.get('editable') is False:
        clear(hwnd)
        state['pending_edit'] = False
    return {"ok": True, "focus": state, "target": element["id"],
            'application_ready': state.get('editable') is False,
            'note': None if state.get('editable') is False else 'Focus changed, but editability is unknown. Observe before an application shortcut; an explicit canvas click is required to clear an unresolved edit.'}
