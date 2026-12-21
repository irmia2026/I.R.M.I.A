"""Unit contracts without sending input to the operator's desktop."""
import sys
from pathlib import Path
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src/computer/python"))
from deskhand.engine import focus, input as keyboard, scene
from deskhand.engine import uia
import importlib.util
spec = importlib.util.spec_from_file_location("computer_worker", Path(__file__).resolve().parents[1] / "src/computer/python/worker.py")
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


class FocusContracts(unittest.TestCase):
    def tearDown(self):
        focus.clear()
        scene.clear()

    def test_editing_blocks_unmodified_application_shortcuts(self):
        for keys in (["v"], ["T"], ["shift", "a"], ["space"]):
            self.assertTrue(focus.shortcut_risk(keys, {"editable": True}))
        for keys in (["ctrl", "s"], ["ctrl", "a"], ["left"], ["backspace"]):
            self.assertFalse(focus.shortcut_risk(keys, {"editable": True}))
        self.assertFalse(focus.shortcut_risk(["v"], {"editable": True}, "control"))

    def test_application_scope_fails_closed_when_focus_is_unknown(self):
        self.assertTrue(focus.shortcut_risk(["ctrl", "s"], {"editable": None}, "application"))
        self.assertFalse(focus.shortcut_risk(["v"], {"editable": False}, "application"))
        self.assertTrue(focus.shortcut_risk(["v"], {"editable": None, "pending_edit": True}))
        self.assertFalse(focus.shortcut_risk(['shift'], {'editable': True}, 'application'))
        self.assertFalse(focus.shortcut_risk(['ctrl', 'shift'], {'editable': None}, 'application'))

    def test_typing_latch_survives_a_provider_without_edit_metadata(self):
        focus.text_entered(123)
        with patch.dict(sys.modules, {"uiautomation": None}):
            state = focus.inspect(123)
            self.assertTrue(state["pending_edit"])
            self.assertTrue(focus.shortcut_risk(["v"], state))
            focus.clear(123)
            self.assertFalse(focus.inspect(123)["pending_edit"])

    def test_chords_and_invalid_keys(self):
        self.assertEqual(focus.normalize_keys("ctrl+s"), ["ctrl", "s"])
        self.assertEqual(focus.normalize_keys([" CTRL ", "A"]), ["ctrl", "A"])
        for value in ([], "", "ctrl,s", [None], ["x"] * 13):
            with self.assertRaises(ValueError):
                focus.normalize_keys(value)

    def test_unknown_editability_after_focus_does_not_erase_the_pending_edit_latch(self):
        from deskhand import rw
        from deskhand.engine import desktop
        from types import SimpleNamespace
        focus.text_entered(123)
        target = {'id': 'e1', 'type': 'control', 'source': 'uia', 'x': 10, 'y': 20}
        control = SimpleNamespace(SetFocus=lambda: None)
        with patch.object(scene, 'matches_window', return_value=True), patch.object(desktop, 'window_from_hwnd', return_value={'hwnd': 123}), patch.object(desktop, 'validate_input_target'), patch.object(rw, 'find_control', return_value=(control, {}, {})), patch.object(focus, 'inspect', side_effect=lambda hwnd: {'editable': None, 'pending_edit': hwnd in focus._pending}):
            result = focus.focus_element(123, target)
            self.assertFalse(result['application_ready'])
            self.assertTrue(result['focus']['pending_edit'])
            self.assertFalse(focus.check_shortcut(123, ['v'])['ok'])

    def test_full_desktop_editing_is_protected_and_latch_retention_is_ordered(self):
        focus.text_entered(None)
        with patch.dict(sys.modules, {"uiautomation": None}):
            self.assertTrue(focus.inspect(None)["pending_edit"])
            for hwnd in range(1, 10):
                focus.text_entered(hwnd)
            self.assertFalse(focus.inspect(None)["pending_edit"])
            self.assertTrue(focus.inspect(9)["pending_edit"])

    def test_inherited_modifiers_are_not_released_in_the_middle_of_a_chord(self):
        events = []
        def resolve(key):
            return (16, [16]) if key == "shift" else (65, [16])
        with patch.object(keyboard, "_resolve_key", side_effect=resolve), patch.object(keyboard, "_key_event", side_effect=lambda vk, keyup=False: events.append((vk, keyup))), patch.object(keyboard.time, "sleep"):
            keyboard.press(["shift", "A", "A"])
        self.assertEqual(events, [(16, False), (65, False), (65, True), (65, False), (65, True), (16, True)])

    def test_keys_are_released_when_dispatch_fails(self):
        events = []
        failed = False
        def send(vk, keyup=False):
            nonlocal failed
            events.append((vk, keyup))
            if vk == 65 and keyup and not failed:
                failed = True
                raise RuntimeError("test failure")
        with patch.object(keyboard, "_resolve_key", side_effect=lambda key: (17, []) if key == "ctrl" else (65, [])), patch.object(keyboard, "_key_event", side_effect=send), patch.object(keyboard.time, "sleep"):
            with self.assertRaises(RuntimeError):
                keyboard.press(["ctrl", "a"])
        self.assertEqual(events[-2:], [(65, True), (17, True)])

    def test_zoom_and_normalized_grid_coordinates_keep_their_own_space(self):
        scene.register([], window_title="fixture", origin=(-1920, 0), window_hwnd=123)
        normalized = scene.register_view([-1920, 0, 0, 1080], [1280, 720], "normalized_0_1000")
        self.assertEqual(scene.image_point(normalized["image_id"], 500, 500), (-960, 540))
        zoomed = scene.register_view([-1700, 200, -1500, 400], [600, 600])
        self.assertEqual(scene.image_point(zoomed["image_id"], 300, 300), (-1600, 300))
        scene.register([], window_title="new", window_hwnd=123)
        with self.assertRaises(ValueError):
            scene.image_point(zoomed["image_id"], 300, 300)

    def test_provider_cycles_are_bounded_and_focusable_canvases_remain_visible(self):
        from types import SimpleNamespace
        class Control:
            Name = 'Canvas'
            AutomationId = 'canvas'
            ControlType = 50033
            IsKeyboardFocusable = True
            IsOffscreen = False
            BoundingRectangle = (10, 50, 300, 250)
            def GetRuntimeId(self): return (1, 2, 3)
            def GetChildren(self): return [self]
        root = Control()
        with patch.object(uia, '_u', return_value=SimpleNamespace(ControlType=SimpleNamespace())), patch.object(uia, '_roots_for', return_value=[root, root]), patch.object(uia, '_patterns_of', return_value={}):
            result = uia._collect_controls_per_node(123)
        self.assertEqual(len(result['controls']), 1)
        self.assertEqual(result['controls'][0]['name'], 'Canvas')
        self.assertLessEqual(result['visited'], 3)


class BatchContracts(unittest.IsolatedAsyncioTestCase):
    async def test_partial_failure_retains_receipts_without_replaying_completed_steps(self):
        calls = []
        async def execute(step):
            calls.append(step["action"])
            if step["action"] == "fail":
                raise ValueError("invalid later action")
            return {"ok": True}
        result = await worker.run_batch([{"action": "type"}, {"action": "fail"}, {"action": "click"}], execute, lambda: False)
        self.assertFalse(result["ok"])
        self.assertEqual(result["completed"], 1)
        self.assertEqual(calls, ["type", "fail"])

    async def test_invalid_batch_is_rejected_before_any_input(self):
        async def unexpected(step):
            self.fail("No action should be dispatched")
        for steps in ([], [{"steps": []}], [{"action": "keys", "screenshot": True}, {"action": "type"}]):
            with self.assertRaises(ValueError):
                await worker.run_batch(steps, unexpected, lambda: False)
        result = await worker.run_batch([{"action": "type"}], unexpected, lambda: True)
        self.assertEqual(result["completed"], 0)
        self.assertTrue(result["paused"])

    async def test_final_frame_survives_a_batch(self):
        async def execute(step):
            return {"ok": True, "_image": b"fixture image"}
        result = await worker.run_batch([{"action": "read", "screenshot": True}], execute, lambda: False)
        self.assertEqual(result["_image"], b"fixture image")
        self.assertNotIn("_image", result["results"][0])


class ScreenshotContracts(unittest.TestCase):
    def test_lossless_ui_and_mixed_cache(self):
        from PIL import Image, features
        from screenshot_codec import encode_screen
        from tempfile import TemporaryDirectory
        if not features.check("webp"):
            self.skipTest("WebP codec unavailable")
        with TemporaryDirectory() as root, Image.new("RGB", (1600, 900), "white") as screen:
            screen.putpixel((233, 421), (21, 85, 213))
            directory = Path(root)
            for i in range(64):
                (directory / ("%064x.jpg" % i)).write_bytes(b"old")
            data = encode_screen(screen)
            result = worker.save_image(data, directory)
            self.assertEqual(result["mime"], "image/webp")
            self.assertTrue(result["key"].endswith(".webp"))
            self.assertEqual(len(list(directory.iterdir())), 64)
            with Image.open(directory / Path(result["key"]).name) as decoded:
                self.assertEqual(screen.size, decoded.size)
                self.assertEqual(screen.tobytes(), decoded.convert("RGB").tobytes())

    def test_jpeg_fallback_keeps_grid(self):
        from PIL import Image
        import io
        from screenshot_codec import encode_screen
        with patch("screenshot_codec.features.check", return_value=False):
            with Image.new("RGB", (1600, 900), "white") as screen:
                data = encode_screen(screen)
            with Image.open(io.BytesIO(data)) as decoded:
                self.assertEqual(decoded.format, "JPEG")
                self.assertEqual(decoded.size, (1600, 900))


if __name__ == "__main__":
    unittest.main()
