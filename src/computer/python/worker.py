"""Owned, bounded JSON-lines desktop worker. No MCP runtime or model credentials."""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import importlib.util
import inspect
import io
import json
import os
from pathlib import Path
import queue
import sys
import threading
import time

# -I deliberately ignores PYTHONIOENCODING; the owned protocol is always UTF-8.
sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

sys.path.insert(0, str(Path(__file__).resolve().parent))

MAX_LINE = 128 * 1024


def environment():
    if sys.platform in ('linux', 'darwin'):
        from platform_driver import platform_missing
        return {'supported': True, 'missing': platform_missing(), 'platform': sys.platform, 'experimental': True}
    required = ("PIL", "win32api", "uiautomation")
    missing = [name for name in required if importlib.util.find_spec(name) is None]
    return {"supported": sys.platform == "win32", "missing": missing,
            "python": sys.version.split()[0], "engine": "irmia-deskhand-native"}


def bounded(value, depth=0):
    if depth > 10:
        return "[nested content omitted]"
    if isinstance(value, str) and len(value) > 24_000:
        return value[:24_000] + f"\n[truncated: {len(value)} characters]"
    if isinstance(value, list):
        return [bounded(item, depth + 1) for item in value[:200]]
    if isinstance(value, dict):
        return {str(key): bounded(item, depth + 1) for key, item in value.items() if not str(key).startswith("_")}
    return value


def compact_observation(result):
    if not result.get("ok") or "elements" not in result:
        return result
    page = result.get("page", {})
    output = {key: result[key] for key in ("ok", "window", "scope", "view", "image_id", "image_size", "target", "occlusion_warning", "uia_error", "ocr_error", "cv_error", "foreground", "pointer", "display") if key in result}
    output["elements"] = [{key: element[key] for key in ("id", "type", "source", "uia_patterns", "text_target", "enabled") if key in element}
                          | {"name": str(element.get("name", ""))[:200]} for element in result["elements"]]
    output["total"] = page.get("total", len(output["elements"]))
    output["next_cursor"] = page.get("next_cursor")
    mapping = result.get("image_mapping", {})
    if mapping:
        output["coordinates"] = mapping.get("coordinate_space")
    output["usage"] = 'For text_target=true use click(target=exact name); otherwise use element or image_id + coordinates. Use look(view="annotated") for all badges on a page, or look(cursor=...) to page.'
    if result.get("uia_detail", {}).get("truncated"):
        output["warning"] = "The accessibility tree was truncated; use screen or a closer region for omitted controls."
    if "_image" in result:
        output["_image"] = result["_image"]
    return output


def save_image(raw, directory):
    from PIL import Image
    from screenshot_codec import MAX_BYTES, encode_screen
    with Image.open(io.BytesIO(raw)) as original:
        if original.format in ('JPEG', 'WEBP'):
            original.verify()
            data = raw
        else:
            with original.convert("RGB") as image:
                data = encode_screen(image)
    if len(data) > MAX_BYTES:
        raise ValueError("screenshot exceeds the 1,500,000 byte image limit; choose a smaller view")
    webp = data[:4] == b"RIFF" and data[8:12] == b"WEBP"
    name = hashlib.sha256(data).hexdigest() + (".webp" if webp else ".jpg")
    file = directory / name
    if not file.exists():
        file.write_bytes(data)
    os.utime(file, None)
    files = sorted((p for p in directory.iterdir() if p.suffix in (".jpg", ".webp")
                    and len(p.stem) == 64 and all(c in "0123456789abcdef" for c in p.stem)
                    and p.is_file()), key=lambda p: (p == file, p.stat().st_mtime), reverse=True)
    total = 0
    for i, candidate in enumerate(files):
        total += candidate.stat().st_size
        if i >= 64 or total > 32 * 1024 * 1024:
            candidate.unlink(missing_ok=True)
    return {"key": "attachments/computer/" + name, "mime": "image/webp" if webp else "image/jpeg", "bytes": len(data)}


async def run_batch(steps, execute, is_paused):
    if not isinstance(steps, list) or not 1 <= len(steps) <= 8:
        raise ValueError("steps must contain 1–8 actions")
    if any(not isinstance(step, dict) or "steps" in step for step in steps):
        raise ValueError("nested batches are not supported")
    if any(step.get("screenshot") for step in steps[:-1]):
        raise ValueError("request a screenshot only on the last batch step")
    results = []
    for step in steps:
        if is_paused():
            return {"ok": False, "paused": True, "completed": len(results), "results": results}
        try:
            result = await execute(step)
        except Exception as error:
            result = {"ok": False, "error": f"{type(error).__name__}: {error}"}
        results.append(result)
        if not result.get("ok"):
            return {"ok": False, "completed": len(results) - 1, "results": results,
                    "_image": result.pop("_image", None),
                    "error": "Batch stopped; completed actions must not be replayed."}
    return {"ok": True, "completed": len(results), "results": results,
            "_image": results[-1].pop("_image", None)}


async def serve(options):
    info = environment()
    print(json.dumps({"ready": info}), flush=True)
    if not info["supported"] or info["missing"]:
        return
    from deskhand import tools, advanced
    from deskhand.engine import desktop, focus, overlay, scene, wgc, memory, locate, interaction
    interaction.enable(seed=True)

    cfg = json.loads(options.config)
    tools.setup({"post_action_wait": cfg.get("settleMs", 150) / 1000,
                 "ocr_enabled": True, "ocr_on_diff": False, "wgc_enabled": False, "input_method": "auto", "image_encoding": "jpeg"})
    directory = Path(options.data_dir) / "workspace" / "attachments" / "computer"
    directory.mkdir(parents=True, exist_ok=True)
    store = memory.ElementMemory(str(Path(options.data_dir) / "computer" / "element-memory.db"))
    locate.set_memory(store)
    controller = overlay.get_overlay()
    from workflows import WorkflowStore
    import diagnostics
    effects = diagnostics.EffectMonitor()
    workflows = WorkflowStore(Path(options.data_dir) / 'computer')
    last_batch = None
    bound_family = None
    inbox = queue.Queue(maxsize=16)

    async def watch_state():
        previous = controller.is_paused()
        while True:
            await asyncio.sleep(0.05)
            released = interaction.release_all(expired_only=True)
            if released and not released['ok']:
                controller.pause()
            current = controller.is_paused()
            if current != previous:
                print(json.dumps({"state": {"paused": current}}), flush=True)
                previous = current

    watcher = asyncio.create_task(watch_state())

    def receive():
        try:
            while True:
                line = sys.stdin.buffer.readline(MAX_LINE + 1)
                if not line:
                    break
                if len(line) > MAX_LINE:
                    break
                request = json.loads(line)
                if request.get("op") in ("cancel", "shutdown"):
                    controller.pause()
                    if request["op"] == "cancel":
                        continue
                inbox.put(request)
                if request.get("op") == "shutdown":
                    return
        finally:
            inbox.put(None)

    threading.Thread(target=receive, name="computer-input", daemon=True).start()

    async def read(args):
        nonlocal bound_family
        what = args.get("what", "look")
        details = args.get("details") is True
        fields = {key: value for key, value in args.items() if key not in ("what", "details")}
        if what == 'windows':
            result = await tools.list_windows()
            matches = result['windows']
            if args.get('hwnd') is not None:
                matches = [w for w in matches if w['hwnd'] == args['hwnd']]
            wanted = args.get('window') or args.get('query')
            if wanted:
                matches = [w for w in matches if str(wanted).casefold() in w['title'].casefold()]
            limit = args.get('limit', 128)
            if type(limit) is not int or not 1 <= limit <= 200:
                raise ValueError('limit must be 1–200')
            return {**result, 'count': len(matches), 'windows': matches[:limit], 'truncated': len(matches) > limit}
        if what == 'workflows':
            win = await desktop.run(desktop.window_from_hwnd, scene.current_hwnd())
            identity = await desktop.run(desktop.application_identity, win) if win else None
            return {'ok': True, 'workflows': workflows.list(identity)}
        if what == 'displays':
            return {"ok": True, "displays": await desktop.run(desktop.displays)}
        chosen_display = fields.pop('display', None)
        if chosen_display is not None:
            monitors = await desktop.run(desktop.displays)
            found = next((d for d in monitors if d['display'] == chosen_display), None)
            if what not in ('look', 'screen') or not found or 'hwnd' in fields or 'window' in fields:
                raise ValueError('Select an existing display for look/screen without a window target')
            fields.update(scope='screen', screen_region=found['rect'])
        if what == "focus":
            return {"ok": True, "focus": await desktop.run(focus.inspect, scene.current_hwnd())}
        reads = {"windows": tools.list_windows, "apps": tools.list_apps,
                 "find": tools.find_element, "inspect": tools.inspect_region,
                 "value": tools.read_value, "selection": tools.read_selection, "document": tools.read_document}
        if what in reads:
            if "hwnd" in fields:
                if fields.pop("hwnd") != scene.current_hwnd():
                    raise ValueError("Use look(hwnd=...) to bind this window before reading its controls.")
            if what in ('find', 'inspect') and 'window' in fields:
                selected = await tools._find_window_or_error(fields.pop('window'))
                if not selected.get('hwnd') or selected['hwnd'] != scene.current_hwnd():
                    return {'ok': False, 'code': 'TARGET_CHANGED', 'dispatched': False,
                            'error': 'The selector belongs to a different window; use look to bind it before inspecting.'}
            if what == 'inspect':
                attach = fields.pop('image', True)
                result = await reads[what](**fields)
                if attach is False:
                    result.pop('_image', None)
                return result
            if what in ('value', 'selection', 'document'):
                fields.pop('image', None)
                if fields.get('image_id'):
                    fields['x'], fields['y'] = scene.image_point(fields.pop('image_id'), fields['x'], fields['y'])
            return await reads[what](**fields)
        if what == "screen":
            what = "look"
            fields.update(view="raw", source="all", use_uia=False, use_ocr=False, use_cv=False, image=True)
        if what != "look":
            raise ValueError("unknown observation")
        source = fields.get("source", "uia")
        fields.setdefault("use_ocr", source in ("ocr", "all"))
        fields.setdefault("use_cv", source in ("cv", "all"))
        fields.setdefault("image", True)
        fields.setdefault("limit", 16)
        fields.setdefault("max_image_size", cfg.get("maxImageSize", 1600))
        if fields.get("focus", "auto") != "never":
            blocked = await interaction.wait_idle(controller.is_paused)
            if blocked:
                return blocked
        if (bound_family and scene.current_hwnd()
                and not any(key in fields for key in ('window', 'hwnd', 'cursor', 'screen_region'))
                and fields.get('scope', 'window') == 'window'):
            current = await desktop.run(desktop.foreground_window)
            family = await desktop.run(desktop.window_family, (current or {}).get('hwnd'))
            # The last observed dialog may already have been destroyed. Compare
            # its recorded owner root/class/process, never an arbitrary foreground.
            if current and family == bound_family:
                fields['hwnd'] = current['hwnd']
        observation_epoch = interaction.epoch()
        with interaction.refresh():
            result = await tools.look(**fields)
        if result.get("ok"):
            interaction.observed(observation_epoch)
            bound_family = await desktop.run(desktop.window_family, scene.current_hwnd())
        result["focus"] = await desktop.run(focus.inspect, scene.current_hwnd())
        result['foreground'] = await desktop.run(desktop.foreground_window)
        result['pointer'] = list(await desktop.run(desktop.cursor_pos))
        if chosen_display is not None:
            result['display'] = chosen_display
        if details:
            return result
        compact = compact_observation(result)
        compact["focus"] = result["focus"]
        return compact

    actions = {"launch": tools.launch_app, "window": tools.window_action, "click": tools.click,
               "element": tools.element_action, "type": tools.type_text, "keys": tools.press_key,
               "scroll": tools.scroll, "drag": tools.drag, "drag_path": tools.drag_path,
               "finish_edit": tools.finish_edit, "append": tools.append_text, "set_value": tools.set_value,
               "wait": advanced.wait, "move": advanced.move, "mouse_down": advanced.mouse_down,
               "mouse_up": advanced.mouse_up, "key_down": advanced.key_down,
               "key_up": advanced.key_up, "hold": advanced.hold}

    async def act(args, brief=False):
        nonlocal last_batch
        args = dict(args)
        turn = args.pop("__turn", None)
        chunks = args.pop('__text_chunks', None)
        if chunks is not None:
            if not isinstance(chunks, list) or any(not isinstance(c, str) for c in chunks):
                raise ValueError('Invalid text chunks')
            args['text'] = ''.join(chunks)
            args['text_chunks'] = chunks
        if turn is not None:
            interaction.set_turn(turn)
        steps = args.get("steps")
        if steps is not None:
            result = await run_batch(steps, lambda step: act(step, brief=True), controller.is_paused)
            tail = result.get('results', [{}])[-1] if result.get('results') else {}
            result['focus'] = tail.get('observation', {}).get('focus') or await desktop.run(focus.inspect, scene.current_hwnd())
            result['foreground'] = tail.get('foreground')
            result['input'] = interaction.status()
            result['target_changed'] = any(step.get('target_changed') for step in result.get('results', []))
            last_batch = None
            win = await desktop.run(desktop.window_from_hwnd, scene.current_hwnd())
            if win and result.get('ok') and tail.get('verified') is True:
                try:
                    last_batch = (steps, result, await desktop.run(desktop.application_identity, win))
                except Exception:
                    last_batch = None
                    result['workflow_note'] = 'Application identity unavailable; execution receipt is preserved, but this batch cannot be learned.'
            return result
        action = args.get("action")
        if action in ('remember', 'run_workflow'):
            win = await desktop.run(desktop.window_from_hwnd, scene.current_hwnd())
            if not win: raise ValueError('Observe the target application first')
            identity = await desktop.run(desktop.application_identity, win)
            if action == 'remember':
                if not last_batch or last_batch[2] != identity: raise ValueError('No verified batch for this application')
                return workflows.remember(args.get('name'), args.get('template'), args.get('values', {}), identity, last_batch[0], last_batch[1])
            steps = workflows.load(args.get('workflow'), identity, args.get('values', {}))
            for step in steps:
                if step.get('action') == 'type':
                    for key, value in args.get('values', {}).items():
                        if step.get('text') == value and key in args.get('__value_chunks', {}):
                            step['__text_chunks'] = args['__value_chunks'][key]
                            del step['text']
                            break
            return await act({'steps': steps})
        if action not in actions:
            raise ValueError("unknown action")
        observation = args.get("observation", "look")
        if observation not in ("look", "screen"):
            raise ValueError("observation must be look or screen")
        focus_target = args.get("focus_target", "auto")
        if focus_target not in ("auto", "application", "control"):
            raise ValueError("focus_target must be auto, application or control")
        params = {key: value for key, value in args.items() if key not in ("action", "screenshot", "focus_target", "observation", "verify", "details")}
        if action in ("keys", "type", "click", "scroll", "drag", "drag_path", "element"):
            params["verify_pixels"] = args.get("verify") is True
        if action == "element":
            params["action"] = params.pop("operation", "")
        if action == "window":
            params["action"] = params.pop("operation", "focus")
            if "window" in params:
                params["title"] = params.pop("window")
        elif "hwnd" in params:
            if params.pop("hwnd") != scene.current_hwnd():
                raise ValueError("Use look(hwnd=...) to bind this window before acting on it.")
        if "text" in params and (not isinstance(params["text"], str) or len(params["text"]) > 20_000):
            raise ValueError("text must contain at most 20,000 characters")
        inspect.signature(actions[action]).bind(**params)
        before_foreground = await desktop.run(desktop.foreground_window)
        if action not in ("mouse_up", "key_up", "wait"):
            blocked = await interaction.wait_idle(controller.is_paused)
            if blocked:
                return blocked
            try:
                interaction.check()
            except interaction.Interrupted as error:
                return {"ok": False, "code": "USER_ACTIVITY_REFRESH", "dispatched": False,
                        "error": str(error), "input": interaction.status()}
        if action == 'type' and not (params.get('element') or params.get('target') or params.get('window')):
            current = await desktop.run(desktop.foreground_window)
            if scene.current_hwnd() and current and current['hwnd'] != scene.current_hwnd():
                return {'ok': False, 'code': 'TARGET_CHANGED', 'dispatched': False,
                        'error': 'Foreground window changed; observe the new target before typing.', 'foreground': current}
        try:
            result = await actions[action](**params)
        except interaction.Interrupted as error:
            interaction.release_all()
            return {"ok": False, "code": "INPUT_INTERRUPTED", "error": str(error),
                    "dispatched": None, "verified": False, **error.progress, "input": interaction.status()}
        state = None
        if result.get("ok") and action == "click":
            state = await desktop.run(focus.inspect, scene.current_hwnd())
            if state.get("editable") is True and focus_target == "application":
                return {"ok": False, "code": "FOCUS_EDITABLE", "click_dispatched": True,
                        "focus": state, "error": "The selected application target is still an input field."}
            if state.get("editable") is False or focus_target == "application":
                focus.clear(scene.current_hwnd())
                state['pending_edit'] = False
        if state is not None or not brief:
            result["focus"] = state if state is not None else await desktop.run(focus.inspect, scene.current_hwnd())
        after_foreground = await desktop.run(desktop.foreground_window)
        result['foreground'] = after_foreground
        result['target_changed'] = (before_foreground or {}).get('hwnd') != (after_foreground or {}).get('hwnd')
        if result['target_changed']:
            result['next_step'] = 'The foreground target changed. Observe the new window before typing or using old coordinates.'
        result["input"] = interaction.status()
        effects.observe(result, scene.current_generation())
        if args.get("screenshot") is True and not controller.is_paused():
            if action in ("keys", "type", "click", "scroll", "drag", "drag_path") and not params.get("verify_pixels"):
                await desktop.run(desktop.sleep, cfg.get("settleMs", 150) / 1000)
            try:
                result["observation"] = await read({"what": observation, "source": "uia"})
                result["_image"] = result["observation"].pop("_image", None)
            except Exception as error:
                result["observation"] = {"ok": False, "error": f"{type(error).__name__}: {error}"}
                result["observation_note"] = "Action receipt is preserved; observe again instead of replaying the action."
        return result

    try:
        while True:
            request = await asyncio.to_thread(inbox.get)
            if request is None or request.get("op") == "shutdown":
                break
            started = time.monotonic()
            event = -1
            image = None
            trace_token = diagnostics.begin(request.get('args', {}).get('details') is True)
            try:
                op, args = request.get("op"), request.get("args", {})
                if op == "control":
                    action = args.get("action", "status")
                    if action == "pause":
                        controller.pause()
                    elif action == "resume":
                        controller.resume()
                    elif action == "release":
                        released = interaction.release_all(turn=args.get("turn"))
                        result = {**(released or {'ok': True}), "input": interaction.status()}
                        if not result.get('ok'):
                            controller.pause()
                        elif not result['input']['keys'] and not result['input']['buttons']:
                            controller.quiet()
                    elif action != "status":
                        raise ValueError("unknown control action")
                    if action != "release":
                        result = {**controller.status(), "input": interaction.status()}
                elif controller.is_paused():
                    result = {"ok": False, "paused": True, "error": "Computer operation is paused."}
                elif op in ("read", "act"):
                    event = controller.begin(args.get("action", args.get("what", op)), args)
                    if op == 'act' and not controller.status().get('input_hooks_ready'):
                        interaction.release_all()
                        result = {'ok': False, 'code': 'INPUT_MONITOR_UNAVAILABLE', 'dispatched': False,
                                  'error': 'Keyboard/mouse takeover monitoring is unavailable; reopen the computer extension.'}
                    else:
                        result = await (read(args) if op == "read" else act(args))
                else:
                    raise ValueError("unknown worker operation")
                raw = result.pop("_image", None)
                if raw:
                    try:
                        with diagnostics.span('persist_image'):
                            image = save_image(raw, directory)
                    except Exception as error:
                        result["image_error"] = f"{type(error).__name__}: {error}"
                        result["image_note"] = "Screenshot saving failed; completed actions must not be replayed."
            except Exception as error:
                result = {"ok": False, "error": f"{type(error).__name__}: {error}"}
            if op == 'act' and not result.get('ok'):
                released = interaction.release_all()
                result['input'] = interaction.status()
                if released and not released['ok']:
                    result['release'] = released
                    controller.pause()
            if event >= 0:
                controller.end(event, bool(result.get("ok")), time.monotonic() - started)
            timings = diagnostics.finish(trace_token)
            if timings:
                result['timings'] = timings
            if controller.is_paused():
                result["paused"] = True
            result["elapsed_ms"] = round((time.monotonic() - started) * 1000)
            response = {"id": request.get("id"), "result": bounded(result), "image": image}
            text = json.dumps(response, ensure_ascii=False, default=str)
            if len(text.encode("utf-8")) > 384 * 1024:
                text = json.dumps({"id": request.get("id"), "result": {"ok": False, "error": "Result exceeds the output limit; request fewer elements or a smaller region."}})
            print(text, flush=True)
    finally:
        watcher.cancel()
        interaction.release_all()
        controller.close()
        scene.clear()
        focus.clear()
        locate.set_memory(None)
        store.close()
        if hasattr(wgc, "shutdown"):
            wgc.shutdown()
        desktop.shutdown()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--probe", action="store_true")
    parser.add_argument("--data-dir", default=".")
    parser.add_argument("--config", default="{}")
    args = parser.parse_args()
    if args.probe:
        print(json.dumps(environment()), flush=True)
    else:
        if sys.platform in ('linux', 'darwin'):
            from portable import serve as serve_portable
            asyncio.run(serve_portable(args, save_image, bounded))
        else:
            asyncio.run(serve(args))
