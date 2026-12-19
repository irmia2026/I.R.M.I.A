import sys
import unittest
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src/computer/python'))
from deskhand.engine import interaction as state, input as inp, scene


class InteractionContracts(unittest.TestCase):
    def setUp(self):
        state._keys.clear(); state._buttons.clear()
        state._epoch = state._observed = 0
        state._last_human = float('-inf')
        state.enable(True); state.stop(False)

    def tearDown(self):
        state.enable(False); state.stop(False)
        state._keys.clear(); state._buttons.clear()
        state.observed(); scene.clear()

    def test_injected_events_do_not_block_our_own_actions(self):
        state.human_input(injected=True)
        state.check()
        self.assertEqual(state.epoch(), 0)

    def test_human_input_requires_both_idle_and_a_new_observation(self):
        with patch.object(state.time, 'monotonic', return_value=100):
            state.human_input()
            with self.assertRaises(state.Interrupted): state.check()
            state.observed()
            with self.assertRaises(state.Interrupted): state.check()
        with patch.object(state.time, 'monotonic', return_value=103):
            state.check()
            state.human_input()
        with patch.object(state.time, 'monotonic', return_value=106):
            with self.assertRaises(state.Interrupted): state.check()
            with state.refresh(): state.check()
            state.observed()
            state.check()

    def test_observation_during_human_input_cannot_clear_the_new_activity(self):
        epoch = state.epoch()
        state.human_input()
        state.observed(epoch)
        self.assertTrue(state.status()['needs_observation'])

    def test_lease_and_turn_release_only_owned_inputs(self):
        events = []
        def key(vk, keyup=False):
            events.append(('key', vk)); state.own_key(vk, not keyup)
        def button(name, down=True):
            events.append(('button', name)); state.own_button(name, down)
        with patch.object(state.time, 'monotonic', return_value=100):
            state.set_turn(1); state.own_key(16, True, 1); state.own_button('middle', True, 2)
        with patch.object(inp, '_key_event', side_effect=key), patch.object(inp, 'button_event', side_effect=button):
            with patch.object(state.time, 'monotonic', return_value=101.5):
                state.release_all(turn=2)
                self.assertEqual(events, [])
                state.release_all(expired_only=True)
                self.assertEqual(events, [('key', 16)])
            state.set_turn(2)
            self.assertEqual(events[-1], ('button', 'middle'))
            self.assertFalse(state.keys())

    def test_typing_interruption_reports_only_the_dispatched_prefix(self):
        writes = []
        def send(chunk):
            writes.append(chunk)
            state.human_input()
        with patch.object(inp, '_win32', return_value=(None, None)), patch.object(inp, '_send_unicode_chunk', side_effect=send), patch.object(inp.time, 'sleep'):
            with self.assertRaises(state.Interrupted) as caught:
                inp._type_unicode('abc后续', 0, chunks=['abc', '后续'])
        self.assertEqual(writes, ['abc'])
        self.assertEqual(caught.exception.progress['typed'], 3)
        self.assertTrue(caught.exception.progress['partial'])

    def test_a_failed_release_keeps_ownership_for_the_next_cleanup_attempt(self):
        state.own_key(16, True)
        with patch.object(inp, '_key_event', side_effect=RuntimeError('blocked release')):
            self.assertFalse(state.release_all()['ok'])
            self.assertEqual(state.keys(), {16})
        with patch.object(inp, '_key_event', side_effect=lambda vk, keyup=False: state.own_key(vk, not keyup)):
            self.assertTrue(state.release_all()['ok'])
            self.assertEqual(state.keys(), set())

    def test_partial_unicode_injection_retains_prefix_and_reports_uncertain_surrogate(self):
        from types import SimpleNamespace
        calls = []
        def send(count, events, size):
            calls.append(count)
            return count if len(calls) == 1 else 5
        native = SimpleNamespace(user32=SimpleNamespace(SendInput=send))
        with patch.object(inp, '_win32', return_value=(None, None)), patch.object(inp.ctypes, 'windll', native, create=True), patch.object(inp.ctypes, 'get_last_error', return_value=5, create=True), patch.object(inp.time, 'sleep'):
            with self.assertRaises(state.Interrupted) as caught:
                inp._type_unicode('prefixA😀b', 0, chunks=['prefix', 'A😀b'])
        self.assertEqual(caught.exception.progress['typed'], 7)
        self.assertTrue(caught.exception.progress['partial'])
        self.assertTrue(caught.exception.progress['uncertain'])

    def test_changed_monitor_layout_rejects_old_image_coordinates(self):
        from deskhand.engine import desktop
        with patch.object(desktop, 'display_layout', return_value=(('monitor-a', 0, 0, 1000, 1000, 1),)):
            scene.register([], window_hwnd=1)
            view = scene.register_view([0, 0, 1000, 1000], [500, 500])
        with patch.object(desktop, 'display_layout', return_value=(('monitor-a', -1000, 0, 0, 1000, 1),)):
            with self.assertRaisesRegex(ValueError, 'arrangement'):
                scene.image_point(view['image_id'], 10, 10)


if __name__ == '__main__': unittest.main()
