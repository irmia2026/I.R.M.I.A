"""Visual desktop session for optional X11/macOS runtimes, using the same owned protocol."""
from __future__ import annotations
import asyncio
import hashlib
import json
import math
import queue
import subprocess
import sys
import threading
import time
from collections import deque


class PortableDesktop:
    def __init__(self, driver, config):
        self.driver, self.config = driver, config
        self.lock = threading.RLock()
        self.paused = False
        self.last_human = float('-inf')
        self.epoch = self.observed_epoch = 0
        self.generation = 0
        self.view_seq = 0
        self.image = None
        self.views = {}
        self.bound = None
        self.pending_edit = False
        self.held_keys, self.held_buttons = {}, {}
        self.turn = None

    def activity(self, kind, value):
        with self.lock:
            self.last_human = time.monotonic()
            self.epoch += 1
            if kind == 'key_down' and value == 'Key.esc':
                self.paused = True

    def status(self):
        return {'ok': True, 'paused': self.paused, 'keys': list(self.held_keys), 'buttons': list(self.held_buttons),
                'needs_observation': self.epoch != self.observed_epoch, 'owner_turn': self.turn,
                'platform': sys.platform, 'capabilities': {'visual': True, 'uia': False, 'physical_activity': True, 'max_hold_seconds': 30}}

    def release(self, turn=None, expired_only=False):
        with self.lock:
            if turn is not None and turn != self.turn:
                return self.status()
            now = time.monotonic()
            force = self.paused or self.epoch != self.observed_epoch
            errors = []
            for key, deadline in list(self.held_keys.items()):
                if not expired_only or force or now >= deadline:
                    try:
                        self.driver.key(key, False)
                        del self.held_keys[key]
                    except Exception as error:
                        errors.append(str(error)[:200])
            for button, deadline in list(self.held_buttons.items()):
                if not expired_only or force or now >= deadline:
                    try:
                        self.driver.button(button, False)
                        del self.held_buttons[button]
                    except Exception as error:
                        errors.append(str(error)[:200])
            if errors:
                self.paused = True
            return {**self.status(), 'ok': not errors, 'errors': errors}

    def check(self, refresh=False):
        if self.paused:
            raise RuntimeError('Paused; resume from the official extension UI')
        if time.monotonic() - self.last_human < 2 or (not refresh and self.observed_epoch != self.epoch):
            raise RuntimeError('USER_ACTIVE: wait for the person, then observe again')
        if hasattr(self.driver, 'listeners') and any(not l.is_alive() for l in self.driver.listeners):
            raise RuntimeError('Input monitoring stopped; no further input will be sent')

    def idle(self):
        started = time.monotonic()
        while time.monotonic() - self.last_human < 2 and time.monotonic() - started < 15:
            if self.paused:
                break
            time.sleep(0.05)
        self.check(refresh=True)

    def layout(self):
        return tuple((d['id'], *d['rect'], d['scale']) for d in self.driver.displays())

    def select_window(self, args):
        windows = self.driver.windows()
        if args.get('hwnd') is not None:
            hits = [w for w in windows if w['hwnd'] == args['hwnd']]
        elif args.get('window'):
            title = args['window'].casefold()
            hits = [w for w in windows if w['title'].casefold() == title]
            if not hits:
                hits = [w for w in windows if title in w['title'].casefold()]
        else:
            active = self.driver.active()
            hits = [w for w in windows if w['hwnd'] == active]
        if len(hits) != 1:
            raise ValueError('Select a unique window from computer_read windows')
        return hits[0]

    def screenshot(self, rect, bound=None, attach=True):
        epoch = self.epoch
        image = self.driver.capture(rect)
        if self.image is not None:
            self.image.close()
        self.image = image
        self.rect, self.bound = list(rect), bound
        self.generation += 1
        self.views.clear()
        self.observed_epoch = epoch
        return self.present(image, rect, attach=attach)

    def present(self, image, rect, zoom=1, attach=True):
        size = (max(1, round(image.width * zoom)), max(1, round(image.height * zoom)))
        with image.resize(size) as out:
            out.thumbnail((self.config.get('maxImageSize', 1600),) * 2)
            data = None
            if attach:
                from screenshot_codec import encode_screen
                with out.convert('RGB') as rgb:
                    data = encode_screen(rgb)
            self.view_seq += 1
            ident = f'p{self.generation}v{self.view_seq}'
            self.views[ident] = {'rect': list(rect), 'size': list(out.size), 'layout': self.layout()}
            self.views[ident]['created'] = time.monotonic()
            if len(self.views) > 64:
                del self.views[next(iter(self.views))]
            return {'ok': True, 'image_id': ident, 'image_size': list(out.size), 'coordinates': 'image_pixels',
                    'window': (self.bound or {}).get('title'), 'pointer': self.driver.pointer(),
                    'elements': [], 'capabilities': {'uia': False}, '_image': data}

    def point(self, args, x='x', y='y'):
        px, py = float(args[x]), float(args[y])
        if not math.isfinite(px) or not math.isfinite(py):
            raise ValueError('Coordinates must be finite')
        if args.get('image_id'):
            view = self.views.get(args['image_id'])
            if not view or time.monotonic() - view['created'] > 120 or view['layout'] != self.layout():
                raise ValueError('Stale image or changed display layout; observe again')
            w, h = view['size']; l, t, r, b = view['rect']
            if not 0 <= px < w or not 0 <= py < h:
                raise ValueError('Image coordinate out of bounds')
            px, py = l + px * (r - l) / w, t + py * (b - t) / h
            # A current window can still contain a changed dialog/control at the old location.
            from deskhand.engine.verify import diff_images
            box = [max(self.rect[0], int(px)-16), max(self.rect[1], int(py)-16), min(self.rect[2], int(px)+16), min(self.rect[3], int(py)+16)]
            with self.driver.capture(box) as current, self.image.crop((box[0]-self.rect[0], box[1]-self.rect[1], box[2]-self.rect[0], box[3]-self.rect[1])) as before:
                diff = diff_images(before, current)
                if diff['changed'] and (diff['percent'] is None or diff['percent'] >= 20):
                    raise ValueError('Pixels at the old target changed; observe again')
        if not any(d['rect'][0] <= px < d['rect'][2] and d['rect'][1] <= py < d['rect'][3] for d in self.driver.displays()):
            raise ValueError('Coordinate outside active displays')
        self.target_check()
        return int(px), int(py)

    def target_check(self):
        self.check()
        if self.bound:
            current = self.select_window({'hwnd': self.bound['hwnd']})
            if current['rect'] != self.bound['rect'] or self.driver.active() != current['hwnd']:
                raise ValueError('Target changed; observe the foreground window again')

    def read(self, args):
        what = args.get('what', 'look')
        if what == 'displays': return {'ok': True, 'displays': self.driver.displays()}
        if what == 'windows': return {'ok': True, 'windows': self.driver.windows()}
        if what in ('focus', 'capabilities'): return self.status()
        if what == 'apps': return {'ok': True, 'apps': sorted({w['title'] for w in self.driver.windows()})}
        if what == 'inspect':
            view = self.views.get(args.get('image_id'))
            if self.image is None or (args.get('image_id') and not view):
                raise ValueError('Observe before zooming')
            if view and view['layout'] != self.layout():
                raise ValueError('Display layout changed')
            rect = view['rect'] if view else self.rect
            size = view['size'] if view else self.image.size
            if args.get('cell'):
                cell = args['cell'].upper()
                if cell not in {c + r for c in 'ABC' for r in '123'}: raise ValueError('Invalid grid cell')
                x, y = 'ABC'.index(cell[0]), int(cell[1]) - 1
                region = [size[0] * x / 3, size[1] * y / 3, size[0] / 3, size[1] / 3]
            else:
                region = args.get('region')
            if not region or len(region) != 4 or min(region[:2]) < 0 or min(region[2:]) <= 0 or region[0] + region[2] > size[0] or region[1] + region[3] > size[1]:
                raise ValueError('Invalid zoom region')
            x, y, w, h = region; l, t, r, b = rect
            area = [int(l + x * (r-l)/size[0]), int(t + y * (b-t)/size[1]), int(l + (x+w) * (r-l)/size[0]), int(t + (y+h) * (b-t)/size[1])]
            zoom = float(args.get('zoom', 2))
            if not math.isfinite(zoom) or not 1 <= zoom <= 4: raise ValueError('Invalid zoom')
            if args.get('live', True):
                self.idle(); self.target_check()
                self.screenshot(self.rect, self.bound, attach=False)
            with self.image.crop((area[0]-self.rect[0], area[1]-self.rect[1], area[2]-self.rect[0], area[3]-self.rect[1])) as crop:
                return {**self.present(crop, area, zoom), 'live': args.get('live', True)}
        if what not in ('look', 'screen'):
            return {'ok': False, 'code': 'UNSUPPORTED_CAPABILITY', 'error': 'This platform has visual control; Windows UIA reading is unavailable. Use screenshots or browser structure.'}
        self.idle()
        if args.get('display') is not None or args.get('scope') == 'screen':
            monitors = self.driver.displays()
            selected = next((d for d in monitors if d['display'] == args.get('display', 1)), None)
            if not selected: raise ValueError('Unknown display')
            result = self.screenshot(selected['rect'], attach=args.get('image') is not False)
            if args.get('image') is False: result.pop('_image', None)
            return result
        window = self.select_window(args)
        if args.get('focus', 'auto') != 'never':
            self.driver.window(window)
        result = self.screenshot(window['rect'], window, attach=args.get('image') is not False)
        if args.get('image') is False: result.pop('_image', None)
        return result

    def chord(self, keys):
        from deskhand.engine.focus import normalize_keys
        names = normalize_keys(keys)
        aliases = {'control': 'ctrl', 'win': 'cmd', 'command': 'cmd', 'escape': 'esc', 'return': 'enter'}
        names = [aliases.get(k, k) for k in names]
        for key in names: self.driver.resolve_key(key)
        return sorted(names, key=lambda k: k not in ('ctrl', 'control', 'alt', 'shift', 'cmd', 'win', 'command'))

    def key_down(self, key, seconds=30):
        self.target_check()
        with self.lock:
            if key not in self.held_keys:
                self.driver.key(key, True)
                self.held_keys[key] = time.monotonic() + seconds

    def key_up(self, key):
        with self.lock:
            if key in self.held_keys:
                self.driver.key(key, False)
                del self.held_keys[key]

    def button_down(self, button, seconds=30):
        self.target_check()
        with self.lock:
            if button in self.held_buttons:
                raise ValueError('Button already held')
            self.driver.button(button, True)
            self.held_buttons[button] = time.monotonic() + seconds

    def button_up(self, button):
        with self.lock:
            if button in self.held_buttons:
                self.driver.button(button, False)
                del self.held_buttons[button]

    def act(self, args):
        action = args.get('action')
        if args.get('pace') not in (None, 'normal'):
            raise ValueError('Compatible pacing is a Windows capability; use explicit hold primitives here')
        if args.get('__turn') is not None:
            if self.turn != args['__turn']: self.release()
            self.turn = args['__turn']
        if args.get('steps') is not None:
            steps = args['steps']
            if not isinstance(steps, list) or not 1 <= len(steps) <= 8 or any('steps' in s for s in steps) or any(s.get('screenshot') for s in steps[:-1]):
                raise ValueError('Invalid batch')
            results = []
            for step in steps:
                try: result = self.act(step)
                except Exception as error: result = {'ok': False, 'error': str(error)}
                results.append(result)
                if not result.get('ok'):
                    self.release()
                    return {'ok': False, 'completed': len(results)-1, 'results': results}
            return {'ok': True, 'completed': len(results), 'results': results, '_image': results[-1].pop('_image', None)}
        if action == 'mouse_up':
            b = args.get('button', 'left')
            self.button_up(b)
            return self.status()
        if action == 'key_up':
            for key in reversed(self.chord(args['keys'])): self.key_up(key)
            return self.status()
        self.idle(); self.check()
        if action == 'launch':
            app = args.get('app')
            if not isinstance(app, str) or not app: raise ValueError('app required')
            command = ['open', '-a', app, '--args', *args.get('args', [])] if sys.platform == 'darwin' else [app, *args.get('args', [])]
            subprocess.Popen(command, start_new_session=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            result = {'ok': True, 'dispatched': True}
        elif action == 'window':
            self.driver.window(self.select_window(args), args.get('operation', 'focus'))
            result = {'ok': True, 'dispatched': True}
        elif action in ('move', 'click', 'mouse_down'):
            if action == 'click' and args.get('target') and not ('x' in args and 'y' in args):
                return {'ok': False, 'code': 'UNSUPPORTED_CAPABILITY', 'dispatched': False,
                        'error': 'Desktop text targeting requires Windows. Use computer_read(what=look) and click with image_id and x/y.'}
            x, y = self.point(args)
            b = args.get('button', 'left')
            if b not in ('left', 'right', 'middle'): raise ValueError('Invalid mouse button')
            seconds = float(args.get('seconds', 0 if action == 'move' else 30))
            if not math.isfinite(seconds) or not (0 <= seconds <= 5 if action == 'move' else 0.1 <= seconds <= 30): raise ValueError('Invalid lease')
            count = args.get('count', 1)
            if type(count) is not int or not 1 <= count <= 3: raise ValueError('Invalid click count')
            if action != 'move' and b in self.held_buttons: raise ValueError('Button already held')
            self.driver.move(x, y)
            if action != 'move':
                for _ in range(count if action == 'click' else 1):
                    self.button_down(b, seconds)
                    if action == 'click':
                        try: time.sleep(0.04)
                        finally: self.button_up(b)
            if args.get('focus_target') == 'application': self.pending_edit = False
            if action == 'move':
                deadline = time.monotonic() + seconds
                while time.monotonic() < deadline: self.target_check(); time.sleep(0.02)
            result = {'ok': True, 'dispatched': True, 'verified': None}
        elif action in ('keys', 'key_down', 'hold', 'finish_edit'):
            keys = self.chord(args.get('keys', {'enter': 'enter', 'tab': 'tab', 'ctrl+enter': 'ctrl+enter', 'escape': 'esc'}.get(args.get('method'), '')))
            if action != 'finish_edit' and (args.get('scope') == 'application' or (self.pending_edit and args.get('scope', 'auto') != 'control' and not set(keys) & {'ctrl','control','alt','cmd','win'} and any(len(k) == 1 or k == 'space' for k in keys))):
                return {'ok': False, 'code': 'FOCUS_EDITABLE', 'dispatched': False, 'error': 'Unknown editable focus: finish editing and explicitly select the canvas; then use auto scope'}
            seconds = float(args.get('seconds', 1 if action == 'hold' else 30))
            if not math.isfinite(seconds) or not 0.1 <= seconds <= 30: raise ValueError('Invalid hold duration')
            old = set(self.held_keys)
            try:
                for key in keys: self.key_down(key, seconds)
                deadline = time.monotonic() + (seconds if action == 'hold' else 0.04)
                while time.monotonic() < deadline: self.target_check(); time.sleep(0.02)
            finally:
                if action != 'key_down':
                    for key in reversed(keys):
                        if key not in old: self.key_up(key)
            result = {'ok': True, 'dispatched': True, 'verified': None}
        elif action == 'type':
            self.target_check()
            if args.get('scope', 'auto') not in ('auto', 'control'): raise ValueError('Text scope must be auto/control')
            chunks = args.get('__text_chunks')
            text = ''.join(chunks) if chunks is not None else args.get('text', '')
            if not isinstance(text, str) or len(text) > 20_000: raise ValueError('Invalid text length')
            typed = 0
            self.pending_edit = True
            try:
                for chunk in chunks if chunks is not None else text:
                    self.target_check()
                    for char in chunk:
                        key = {'\n':'enter', '\t':'tab'}.get(char, char)
                        self.key_down(key)
                        self.key_up(key)
                        typed += 1
                    time.sleep(0.005 * len(chunk))
            except Exception as error:
                return {'ok': False, 'code': 'INPUT_INTERRUPTED', 'typed': typed, 'total': len(text), 'partial': typed > 0, 'error': str(error)}
            result = {'ok': True, 'dispatched': True, 'typed': typed, 'verified': None}
        elif action == 'wait':
            condition = args.get('until', 'stable'); timeout = float(args.get('timeout', 5))
            if condition not in ('stable', 'changed', 'window'):
                return {'ok': False, 'code': 'UNSUPPORTED_CAPABILITY', 'dispatched': False, 'error': 'This platform supports visual/window wait conditions; exact UIA value waits require Windows'}
            if not math.isfinite(timeout) or not 0.1 <= timeout <= 10: raise ValueError('Invalid timeout')
            start = time.monotonic(); stable_since = None; previous = None
            try:
                while time.monotonic() - start < timeout:
                    self.check()
                    if condition == 'window':
                        query = args.get('query') or args.get('window')
                        if not query: raise ValueError('Window query required')
                        if len([w for w in self.driver.windows() if query.casefold() in w['title'].casefold()]) == 1:
                            return {'ok': True, 'verified': True, 'condition': condition}
                    else:
                        from deskhand.engine.verify import diff_images
                        current = self.driver.capture(self.rect)
                        if previous is not None:
                            diff = diff_images(previous, current); previous.close(); previous = None
                            if condition == 'changed' and diff['changed']:
                                current.close(); return {'ok': True, 'verified': True, 'condition': condition}
                            if not diff['changed']:
                                stable_since = stable_since or time.monotonic()
                                if time.monotonic() - stable_since >= .3:
                                    current.close(); return {'ok': True, 'verified': True, 'condition': condition}
                            else: stable_since = None
                        previous = current
                    time.sleep(.1)
                return {'ok': False, 'code': 'CONDITION_TIMEOUT', 'verified': False}
            finally:
                if previous is not None: previous.close()
        elif action == 'scroll':
            self.target_check()
            amount = int(args.get('amount', 3))
            if not 1 <= amount <= 100: raise ValueError('Invalid scroll amount')
            dx, dy = {'up': (0, amount), 'down': (0, -amount), 'left': (-amount, 0), 'right': (amount, 0)}[args['direction']]
            if 'x' in args and 'y' in args: self.driver.move(*self.point(args))
            self.driver.scroll(dx, dy); result = {'ok': True, 'dispatched': True}
        elif action in ('drag', 'drag_path'):
            button = args.get('button', 'left')
            if button not in ('left', 'right', 'middle'): raise ValueError('Invalid drag button')
            modifiers = self.chord(args['keys']) if args.get('keys') is not None else []
            if any(k not in ('ctrl', 'shift', 'alt') for k in modifiers): raise ValueError('drag keys only accepts ctrl/shift/alt')
            points = args.get('points') if action == 'drag_path' else [[args['x1'], args['y1']], [args['x2'], args['y2']]]
            if not isinstance(points, list) or not 2 <= len(points) <= 1024: raise ValueError('Invalid drag path')
            points = [self.point({**args, 'x': p[0], 'y': p[1]}) for p in points]
            if button in self.held_buttons: raise ValueError('Button already held')
            borrowed = set(self.held_keys)
            try:
                for key in modifiers:
                    if key not in borrowed: self.key_down(key)
                self.driver.move(*points[0]); self.button_down(button)
                for point in points[1:]: self.target_check(); self.driver.move(*point); time.sleep(0.02)
            finally:
                self.button_up(button)
                for key in reversed(modifiers):
                    if key not in borrowed: self.key_up(key)
            result = {'ok': True, 'dispatched': True, 'verified': None}
        else:
            return {'ok': False, 'code': 'UNSUPPORTED_CAPABILITY', 'dispatched': False, 'error': 'Operation unavailable on this platform; use visual primitives'}
        if args.get('screenshot') and not self.paused:
            time.sleep(self.config.get('settleMs', 150) / 1000)
            try:
                observation = self.read({'what': 'screen', **({'hwnd': self.bound['hwnd']} if self.bound else {'scope': 'screen'})})
                result['_image'] = observation.pop('_image')
                result['observation'] = observation
            except Exception as error:
                result['observation_error'] = str(error)
        return {**result, 'input': self.status()}

    def close(self):
        self.paused = True
        self.release()
        if self.image is not None: self.image.close()
        self.driver.close()


async def serve(options, save_image, bounded):
    from pathlib import Path
    from platform_driver import NativeDriver, platform_missing
    missing = platform_missing()
    print(json.dumps({'ready': {'supported': sys.platform in ('linux', 'darwin'), 'missing': missing}}), flush=True)
    if missing: return
    desktop = None
    driver = NativeDriver(lambda kind, value: desktop.activity(kind, value) if desktop else None)
    desktop = PortableDesktop(driver, json.loads(options.config))
    directory = Path(options.data_dir) / 'workspace/attachments/computer'
    directory.mkdir(parents=True, exist_ok=True)
    inbox = queue.Queue(maxsize=16)
    def receive():
        try:
            while True:
                line = sys.stdin.buffer.readline(128*1024 + 1)
                if not line or len(line) > 128*1024: break
                request = json.loads(line)
                if request.get('op') in ('cancel', 'shutdown'): desktop.paused = True
                if request.get('op') == 'cancel': continue
                inbox.put(request)
                if request.get('op') == 'shutdown': break
        finally: inbox.put(None)
    threading.Thread(target=receive, daemon=True).start()
    async def sweep():
        previous = desktop.paused
        while True:
            await asyncio.sleep(0.05)
            desktop.release(expired_only=True)
            if previous != desktop.paused:
                previous = desktop.paused
                print(json.dumps({'state': {'paused': previous}}), flush=True)
    task = asyncio.create_task(sweep())
    try:
        while True:
            request = await asyncio.to_thread(inbox.get)
            if request is None or request.get('op') == 'shutdown': break
            started = time.monotonic(); image = None
            try:
                args = request.get('args', {}); op = request.get('op')
                if op == 'control':
                    action = args.get('action', 'status')
                    if action == 'release': result = desktop.release(args.get('turn'))
                    elif action == 'pause': desktop.paused = True; desktop.release()
                    elif action == 'resume': desktop.paused = False
                    elif action != 'status': raise ValueError('Unknown control')
                    if action != 'release': result = desktop.status()
                elif op in ('read', 'act'):
                    result = await asyncio.to_thread(desktop.read if op == 'read' else desktop.act, args)
                else: raise ValueError('Unknown operation')
                raw = result.pop('_image', None)
                if raw:
                    try: image = save_image(raw, directory)
                    except Exception as error: result['image_error'] = str(error)
            except Exception as error:
                desktop.release()
                result = {'ok': False, 'error': str(error), 'code': 'COMPUTER_ACTION'}
            if op == 'act' and not result.get('ok'):
                desktop.release()
            if desktop.paused: result['paused'] = True
            result['elapsed_ms'] = round((time.monotonic() - started) * 1000)
            response = json.dumps({'id': request.get('id'), 'result': bounded(result), 'image': image}, ensure_ascii=False)
            if len(response.encode('utf-8')) > 384*1024:
                response = json.dumps({'id': request.get('id'), 'result': {'ok': False, 'error': 'Output limit exceeded'}})
            print(response, flush=True)
    finally:
        task.cancel(); desktop.close()
