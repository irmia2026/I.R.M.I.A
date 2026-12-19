import sys
from types import SimpleNamespace
import unittest
from pathlib import Path
from unittest.mock import patch
from PIL import Image
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src/computer/python'))
from portable import PortableDesktop
from platform_driver import NativeDriver


class Driver:
    def __init__(self):
        self.events = []; self.colour = 'white'; self.pointer_at = [10, 10]
        self.arrangement = [{'display': 1, 'id': 'left', 'rect': [-800, 0, 0, 600], 'scale': 1, 'primary': True}]
    def displays(self): return self.arrangement
    def windows(self): return [{'hwnd': 1, 'title': 'Fixture 中文', 'rect': [-800, 0, 0, 600]}]
    def active(self): return 1
    def window(self, *args): pass
    def capture(self, rect): return Image.new('RGB', (rect[2]-rect[0], rect[3]-rect[1]), self.colour)
    def pointer(self): return self.pointer_at
    def resolve_key(self, key): return key
    def key(self, key, down): self.events.append(('key', key, down))
    def move(self, x, y): self.pointer_at = [x, y]; self.events.append(('move', x, y))
    def button(self, name, down): self.events.append(('button', name, down))
    def scroll(self, dx, dy): self.events.append(('scroll', dx, dy))
    def close(self): pass


class PortableContracts(unittest.TestCase):
    def setUp(self):
        self.driver = Driver()
        self.session = PortableDesktop(self.driver, {'maxImageSize': 512, 'settleMs': 0})
    def tearDown(self): self.session.close()
    def test_scaled_negative_coordinates_and_stale_pixels(self):
        view = self.session.read({'what': 'screen', 'display': 1})
        self.assertEqual(self.session.point({'image_id': view['image_id'], 'x': 256, 'y': 192}), (-400, 300))
        self.driver.colour = 'black'
        with self.assertRaisesRegex(ValueError, 'Pixels'):
            self.session.point({'image_id': view['image_id'], 'x': 256, 'y': 192})
        self.assertEqual(self.driver.events, [])
    def test_layout_change_rejects_click_before_injection(self):
        view = self.session.read({'what': 'screen', 'display': 1})
        self.driver.arrangement[0]['rect'] = [0, 0, 800, 600]
        with self.assertRaisesRegex(ValueError, 'layout'):
            self.session.act({'action': 'click', 'image_id': view['image_id'], 'x': 200, 'y': 100})
        self.assertEqual(self.driver.events, [])
    def test_label_only_click_reports_unavailable_text_targeting(self):
        result = self.session.act({'action': 'click', 'target': '保存'})
        self.assertEqual(result['code'], 'UNSUPPORTED_CAPABILITY')
        self.assertFalse(result['dispatched'])
        self.assertEqual(self.driver.events, [])
    def test_repeated_zoom_never_reuses_a_view_identifier(self):
        self.session.read({'what': 'screen', 'display': 1})
        identifiers = []
        for _ in range(70):
            result = self.session.read({'what': 'inspect', 'cell': 'A1', 'live': False})
            identifiers.append(result['image_id'])
        self.assertEqual(len(set(identifiers)), 70)
        self.assertLessEqual(len(self.session.views), 64)
    def test_live_zoom_captures_new_pixels_and_invalidates_old_views(self):
        base = self.session.read({'what': 'screen', 'display': 1})
        old = self.session.read({'what': 'inspect', 'cell': 'A1', 'live': False})
        self.driver.colour = 'black'
        new = self.session.read({'what': 'inspect', 'cell': 'A1', 'live': True})
        self.assertNotEqual(old['_image'], new['_image'])
        self.assertNotIn(base['image_id'], self.session.views)
    def test_release_works_while_paused_and_only_releases_owned_keys(self):
        self.session.read({'what': 'screen', 'display': 1})
        self.session.act({'action': 'key_down', 'keys': 'control'})
        self.session.paused = True
        self.session.act({'action': 'key_up', 'keys': 'ctrl'})
        self.assertEqual(self.driver.events, [('key', 'ctrl', True), ('key', 'ctrl', False)])
        self.assertEqual(self.session.held_keys, {})
    def test_image_false_does_not_attach_a_picture(self):
        self.assertNotIn('_image', self.session.read({'what': 'screen', 'display': 1, 'image': False}))

    def test_atomic_modifier_middle_drag_releases_only_its_owned_inputs(self):
        self.session.read({'what': 'screen', 'display': 1})
        self.session.act({'action': 'key_down', 'keys': 'ctrl'})
        result = self.session.act({'action': 'drag', 'x1': -600, 'y1': 200, 'x2': -400, 'y2': 200, 'button': 'middle', 'keys': 'shift'})
        self.assertTrue(result['ok'])
        self.assertEqual(set(self.session.held_keys), {'ctrl'})
        self.assertEqual(self.session.held_buttons, {})
        for event in [('key', 'shift', True), ('key', 'shift', False), ('button', 'middle', True), ('button', 'middle', False)]:
            self.assertIn(event, self.driver.events)

    def test_failed_batch_releases_its_completed_modifier_prefix(self):
        self.session.read({'what': 'screen', 'display': 1})
        result = self.session.act({'steps': [{'action': 'key_down', 'keys': 'shift'}, {'action': 'unknown'}]})
        self.assertFalse(result['ok'])
        self.assertEqual(result['completed'], 1)
        self.assertEqual(self.session.held_keys, {})
        self.assertEqual(self.driver.events, [('key', 'shift', True), ('key', 'shift', False)])

    def test_failed_release_keeps_ownership_pauses_and_retries_without_skipping_other_inputs(self):
        self.session.read({'what': 'screen', 'display': 1})
        self.session.act({'action': 'key_down', 'keys': 'shift'})
        self.session.held_buttons['middle'] = float('inf')
        original = self.driver.key
        def fail(key, down):
            if not down: raise RuntimeError('input rejected')
            original(key, down)
        self.driver.key = fail
        result = self.session.release()
        self.assertFalse(result['ok'])
        self.assertTrue(result['paused'])
        self.assertIn('shift', self.session.held_keys)
        self.assertEqual(self.session.held_buttons, {})
        self.driver.key = original
        self.assertTrue(self.session.release()['ok'])
        self.assertEqual(self.session.held_keys, {})

    def test_invalid_input_parameters_do_not_move_or_press_before_rejection(self):
        self.session.read({'what': 'screen', 'display': 1})
        for extra in ({'seconds': float('nan')}, {'button': 'unknown'}, {'count': 8}):
            with self.assertRaises(ValueError):
                self.session.act({'action': 'click', 'x': -100, 'y': 100, **extra})
        self.assertEqual(self.driver.events, [])
    def test_typing_stops_after_completed_prefix_and_needs_fresh_observation(self):
        self.session.read({'what': 'screen', 'display': 1})
        def key(k, down):
            self.driver.events.append((k, down))
            if k == 'c' and not down: self.session.activity('move', (3, 4))
        self.driver.key = key
        result = self.session.act({'action': 'type', '__text_chunks': ['abc', '后续']})
        self.assertEqual(result['typed'], 3)
        self.assertTrue(result['partial'])
        self.assertTrue(self.session.status()['needs_observation'])


class PlatformDriverContracts(unittest.TestCase):
    def test_macos_uses_the_focused_window_title_instead_of_the_first_window_of_a_pid(self):
        driver = NativeDriver.__new__(NativeDriver)
        driver.windows = lambda: [{'pid': 8, 'hwnd': 1, 'title': 'first'}, {'pid': 8, 'hwnd': 2, 'title': 'active'}]
        workspace = SimpleNamespace(sharedWorkspace=lambda: SimpleNamespace(frontmostApplication=lambda: SimpleNamespace(processIdentifier=lambda: 8)))
        with patch('platform_driver.sys.platform', 'darwin'), patch.dict(sys.modules, {'AppKit': SimpleNamespace(NSWorkspace=workspace)}), patch('platform_driver.run', return_value='active\n'):
            self.assertEqual(driver.active(), 2)
            driver.windows = lambda: [{'pid': 8, 'hwnd': 1, 'title': 'active'}, {'pid': 8, 'hwnd': 2, 'title': 'active'}]
            self.assertIsNone(driver.active())

    def test_x11_display_layout_keeps_negative_origins_and_primary_identity(self):
        driver = NativeDriver.__new__(NativeDriver)
        text = 'Monitors: 2\n 0: +*DP-1 1920/500x1080/300+0+0 DP-1\n 1: +HDMI-1 1280/400x720/220-1280+0 HDMI-1\n'
        with patch('platform_driver.sys.platform', 'linux'), patch('platform_driver.run', return_value=text):
            displays = driver.displays()
        self.assertEqual(displays[0]['rect'], [-1280, 0, 0, 720])
        self.assertFalse(displays[0]['primary'])
        self.assertTrue(displays[1]['primary'])


if __name__ == '__main__': unittest.main()
