"""Optional macOS / X11 driver. No shell interpretation or model/network access."""
from __future__ import annotations
import os
import re
import shutil
import subprocess
import sys


def run(*args):
    return subprocess.run(args, check=True, capture_output=True, text=True, encoding='utf-8', timeout=5).stdout


def platform_missing():
    import importlib.util
    from importlib.metadata import version, PackageNotFoundError
    missing = [name for name in ('PIL', 'pynput') if importlib.util.find_spec(name) is None]
    if 'pynput' not in missing:
        try:
            if tuple(int(p) for p in version('pynput').split('.')[:3]) < (1, 8, 2):
                missing.append('pynput>=1.8.2')
        except (ValueError, PackageNotFoundError):
            missing.append('pynput>=1.8.2 (version unavailable)')
    if sys.platform == 'linux':
        missing += [name for name in ('xdotool', 'wmctrl', 'xrandr') if not shutil.which(name)]
        if os.environ.get('XDG_SESSION_TYPE', '').lower() == 'wayland':
            missing.append('native Wayland input backend (XWayland is not full desktop support)')
        elif not os.environ.get('DISPLAY'):
            missing.append('active X11 DISPLAY')
    elif sys.platform == 'darwin':
        for module in ('Quartz', 'AppKit'):
            if importlib.util.find_spec(module) is None:
                missing.append(module)
    return missing


class NativeDriver:
    def __init__(self, activity):
        from pynput import keyboard, mouse
        self.keyboard, self.mouse = keyboard.Controller(), mouse.Controller()
        self.Key, self.Button = keyboard.Key, mouse.Button
        self.listeners = []
        self._own = []
        import threading
        self._lock = threading.RLock()
        # Not every Xorg event backend reports injection; match our bounded outstanding events too.
        def event(kind, value, injected=False):
            import time
            with self._lock:
                now = time.monotonic()
                self._own = [(k, v, t) for k, v, t in self._own if now - t < 0.5]
                for i, (k, v, _) in enumerate(self._own):
                    if k == kind and v == value:
                        self._own.pop(i)
                        return
            if not injected:
                activity(kind, value)
        self.listeners = [
            keyboard.Listener(on_press=lambda key, injected=False: event('key_down', str(key), injected),
                              on_release=lambda key, injected=False: event('key_up', str(key), injected)),
            mouse.Listener(on_move=lambda x, y, injected=False: event('move', (x, y), injected),
                           on_click=lambda x, y, b, down, injected=False: event('button_down' if down else 'button_up', str(b), injected),
                           on_scroll=lambda x, y, dx, dy, injected=False: event('scroll', (dx, dy), injected)),
        ]
        if sys.platform == 'darwin' and any(not listener.IS_TRUSTED for listener in self.listeners):
            raise RuntimeError('Allow the selected Python runtime in macOS Accessibility / Input Monitoring settings')
        for listener in self.listeners:
            listener.start()

    def mark(self, kind, value):
        import time
        with self._lock:
            self._own.append((kind, value, time.monotonic()))
            self._own = self._own[-128:]

    def resolve_key(self, name):
        aliases = {'control': 'ctrl', 'win': 'cmd', 'command': 'cmd', 'escape': 'esc', 'return': 'enter', 'pageup': 'page_up', 'pagedown': 'page_down'}
        name = aliases.get(name.lower(), name.lower()) if len(name) > 1 else name
        if len(name) == 1:
            return name
        key = getattr(self.Key, name, None)
        if key is None:
            raise ValueError('Unknown key: ' + name)
        return key

    def key(self, name, down):
        key = self.resolve_key(name)
        # Listener key labels use KeyCode repr for printable characters.
        label = repr(key) if isinstance(key, str) else str(key)
        self.mark('key_down' if down else 'key_up', label)
        (self.keyboard.press if down else self.keyboard.release)(key)

    def move(self, x, y):
        self.mark('move', (int(x), int(y)))
        self.mouse.position = (int(x), int(y))

    def button(self, name, down):
        if name not in ('left', 'right', 'middle'):
            raise ValueError('Unknown mouse button')
        button = getattr(self.Button, name)
        self.mark('button_down' if down else 'button_up', str(button))
        (self.mouse.press if down else self.mouse.release)(button)

    def scroll(self, dx, dy):
        self.mark('scroll', (dx, dy))
        self.mouse.scroll(dx, dy)

    def pointer(self):
        return list(self.mouse.position)

    def displays(self):
        if sys.platform == 'linux':
            result = []
            for line in run('xrandr', '--listmonitors').splitlines()[1:]:
                match = re.search(r'(\d+)/\d+x(\d+)/\d+([+-]\d+)([+-]\d+)', line)
                if match:
                    w, h, x, y = map(int, match.groups())
                    result.append({'id': line.split()[-1], 'rect': [x, y, x + w, y + h], 'scale': 1, 'primary': '*' in line})
        else:
            import Quartz as q
            error, ids, count = q.CGGetActiveDisplayList(32, None, None)
            if error:
                raise RuntimeError('Cannot enumerate macOS displays')
            result = []
            for display in list(ids)[:count]:
                rect = q.CGDisplayBounds(display)
                x, y, w, h = rect.origin.x, rect.origin.y, rect.size.width, rect.size.height
                result.append({'id': str(display), 'rect': [int(x), int(y), int(x + w), int(y + h)], 'scale': q.CGDisplayPixelsWide(display) / w, 'primary': display == q.CGMainDisplayID()})
        result.sort(key=lambda d: (d['rect'][0], d['rect'][1], d['id']))
        return [{'display': i + 1, **d} for i, d in enumerate(result)]

    def windows(self):
        if sys.platform == 'linux':
            result = []
            for line in run('wmctrl', '-lGp').splitlines()[:128]:
                parts = line.split(None, 8)
                if len(parts) == 9:
                    handle, desk, pid, x, y, w, h, host, title = parts
                    result.append({'hwnd': int(handle, 16), 'title': title, 'pid': int(pid),
                                   'rect': [int(x), int(y), int(x) + int(w), int(y) + int(h)]})
            return result
        import Quartz as q
        result = []
        for window in q.CGWindowListCopyWindowInfo(q.kCGWindowListOptionOnScreenOnly | q.kCGWindowListExcludeDesktopElements, q.kCGNullWindowID):
            if window.get(q.kCGWindowLayer) != 0 or not window.get(q.kCGWindowName):
                continue
            b = window[q.kCGWindowBounds]
            result.append({'hwnd': int(window[q.kCGWindowNumber]), 'pid': int(window[q.kCGWindowOwnerPID]),
                           'title': window[q.kCGWindowName], 'rect': [int(b['X']), int(b['Y']), int(b['X'] + b['Width']), int(b['Y'] + b['Height'])]})
        return result[:128]

    def active(self):
        if sys.platform == 'linux':
            return int(run('xdotool', 'getactivewindow').strip())
        from AppKit import NSWorkspace
        pid = NSWorkspace.sharedWorkspace().frontmostApplication().processIdentifier()
        # One application may own many document windows; PID/order is not focus identity.
        script = '''on run argv
tell application "System Events"
 set p to first process whose unix id is (item 1 of argv as integer)
 return name of (value of attribute "AXFocusedWindow" of p)
end tell
end run'''
        title = run('osascript', '-e', script, str(pid)).strip()
        matches = [w for w in self.windows() if w['pid'] == pid and w['title'] == title]
        return matches[0]['hwnd'] if len(matches) == 1 else None

    def window(self, window, operation='focus'):
        if sys.platform == 'linux':
            handle = str(window['hwnd'])
            if operation in ('focus', 'restore'):
                run('xdotool', 'windowmap', handle)
                run('xdotool', 'windowactivate', '--sync', handle)
            elif operation == 'min':
                run('xdotool', 'windowminimize', handle)
            elif operation == 'max':
                run('wmctrl', '-ir', hex(window['hwnd']), '-b', 'add,maximized_vert,maximized_horz')
            else:
                raise ValueError('Unsupported X11 window operation')
            return
        if operation not in ('focus', 'restore', 'min'):
            raise ValueError('Unsupported macOS window operation')
        # All user values are argv data, never interpolated AppleScript.
        script = '''on run argv
tell application "System Events"
 set p to first process whose unix id is (item 1 of argv as integer)
 set frontmost of p to true
 set matches to every window of p whose name is item 2 of argv
 if (count of matches) is not 1 then error "Ambiguous window title"
 set targetWindow to item 1 of matches
 if item 3 of argv is "min" then
  set value of attribute "AXMinimized" of targetWindow to true
 else
  set value of attribute "AXMinimized" of targetWindow to false
  perform action "AXRaise" of targetWindow
  set value of attribute "AXMain" of targetWindow to true
 end if
end tell
end run'''
        run('osascript', '-e', script, str(window['pid']), window['title'], operation)

    def capture(self, rect):
        from PIL import ImageGrab
        if sys.platform == 'linux':
            return ImageGrab.grab(bbox=tuple(rect), xdisplay=os.environ['DISPLAY'])
        import Quartz as q
        if hasattr(q, 'CGPreflightScreenCaptureAccess') and not q.CGPreflightScreenCaptureAccess():
            raise RuntimeError('Allow the selected Python runtime in macOS Screen Recording settings')
        return ImageGrab.grab(bbox=tuple(rect))

    def close(self):
        for listener in self.listeners:
            listener.stop()
