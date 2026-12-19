import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src/computer/python'))
from deskhand import rw
from deskhand.engine import desktop, input as inp, interaction


class SelectionContracts(unittest.TestCase):
    def run_selection(self, missing=False, duplicate=False, held=False):
        events = []
        selected = [0]
        def message(hwnd, msg, start=0, address=0):
            if msg == 0x146: return 3
            if msg == 0x158: return -1 if missing else (1 if duplicate and start == 2 else 2)
            if msg == 0x147: return selected[0]
            if msg == 0x157: return 0
            self.fail('Unexpected message')
        control = SimpleNamespace(NativeWindowHandle=101, SetFocus=lambda: events.append('focus'))
        def press(keys, **kwargs):
            events.append(keys)
            selected[0] = keys.count('down')
        native = SimpleNamespace(user32=SimpleNamespace(GetAsyncKeyState=lambda vk: 0x8000 if held else 0))
        with patch.object(rw, 'find_control', return_value=(control, {}, {'type': 'combobox'})), patch.object(rw, '_combo_message', side_effect=message), patch.dict(sys.modules, {'win32gui': SimpleNamespace(GetClassName=lambda h: 'ComboBox', GetWindowLong=lambda h, i: 3)}), patch.object(inp, 'press', side_effect=press), patch.object(inp.ctypes, 'windll', native, create=True), patch.object(desktop, 'validate_input_target'), patch.object(desktop, 'same_window_family', return_value=True), patch.object(interaction, 'keys', return_value=set()):
            result = rw.select_option({'hwnd': 1}, 'Gamma', element='e1')
        return result, events

    def test_selection_uses_real_control_keys_and_verifies_the_index(self):
        result, events = self.run_selection()
        self.assertTrue(result['verified'])
        self.assertEqual(events, ['focus', ['home', 'down', 'down']])
        self.assertEqual(result['selected_index'], 2)

    def test_missing_or_ambiguous_names_never_inject_input(self):
        for arguments in ({'missing': True}, {'duplicate': True}):
            result, events = self.run_selection(**arguments)
            self.assertFalse(result['dispatched'])
            self.assertEqual(events, [])

    def test_physical_modifiers_are_not_borrowed_or_released_for_selection(self):
        with self.assertRaisesRegex(rw.RwError, '修饰键'):
            self.run_selection(held=True)


class ButtonContracts(unittest.TestCase):
    def run_button(self, enabled=True, family=True, name='Button'):
        posted = []
        native = SimpleNamespace(GetClassName=lambda h: name, IsWindowEnabled=lambda h: enabled,
                                 PostMessage=lambda *args: posted.append(args))
        control = SimpleNamespace(NativeWindowHandle=101)
        with patch.object(rw, 'find_control', return_value=(control, {}, {'type': 'button'})), patch.dict(sys.modules, {'win32gui': native}), patch.object(desktop, 'validate_input_target'), patch.object(desktop, 'same_window_family', return_value=family):
            try:
                result = rw.invoke_button({'hwnd': 1}, element='e1')
            except rw.RwError:
                result = {'ok': False, 'dispatched': False}
        return result, posted

    def test_queue_acceptance_is_not_claimed_as_task_verification(self):
        result, posted = self.run_button()
        self.assertEqual(posted, [(101, 0xF5, 0, 0)])
        self.assertTrue(result['queued'])
        self.assertIsNone(result['verified'])

    def test_unsupported_disabled_and_unrelated_buttons_are_never_posted(self):
        for options in ({'enabled': False}, {'family': False}, {'name': 'CustomButtonProvider'}):
            result, posted = self.run_button(**options)
            self.assertFalse(result['dispatched'])
            self.assertEqual(posted, [])


class FocusTargetContracts(unittest.TestCase):
    def test_only_confirmed_noneditable_focus_clears_the_pending_edit_latch(self):
        from deskhand.engine import focus
        control = SimpleNamespace(SetFocus=lambda: True)
        for editable in (False, True, None):
            with self.subTest(editable=editable), patch.object(rw, 'find_control', return_value=(control, {}, {})), patch.object(desktop, 'validate_input_target'), patch.object(focus, 'control_token', return_value=('native', 12)), patch.object(focus, 'matches_token', return_value=True), patch.object(focus, 'inspect', return_value={'editable': editable}), patch.object(focus, 'clear') as clear:
                result = rw.focus_target({'hwnd': 1}, element='e1')
                self.assertTrue(result['ok'])
                if editable is False: clear.assert_called_once_with(1)
                else: clear.assert_not_called()


class FamilyContracts(unittest.TestCase):
    def test_a_point_control_in_a_different_owned_dialog_cannot_replace_the_observed_control(self):
        from deskhand.engine import uia
        control = SimpleNamespace(NativeWindowHandle=112, Name='Editor', ControlType=50004, AutomationId='edit')
        native = SimpleNamespace(GetAncestor=lambda h, flags: 111 if h in (111, 112) else 222)
        with patch.object(uia, '_control_at_point', return_value=(control, {'value': True})), patch.object(uia, '_rect_of', return_value=(0, 0, 100, 20)), patch.object(uia, '_type_name_by_id', return_value='input'), patch.dict(sys.modules, {'win32gui': native}):
            self.assertIsNotNone(uia._fast_control(111, 50, 10, 'Editor', (0, 0, 100, 20), False, 'input', 'edit'))
            control.NativeWindowHandle = 223
            self.assertIsNone(uia._fast_control(111, 50, 10, 'Editor', (0, 0, 100, 20), False, 'input', 'edit'))

    def test_library_delay_is_disabled_before_dispatch_and_provider_errors_are_never_retried(self):
        from deskhand.engine import uia
        calls = []
        def method(value, waitTime=.5):
            calls.append((value, waitTime))
            raise TypeError('provider failed after dispatch')
        with self.assertRaisesRegex(TypeError, 'after dispatch'): uia._call_pattern(method, 'value')
        self.assertEqual(calls, [('value', 0)])
        self.assertEqual(uia._call_pattern(lambda text: text, 'unchanged wrapper'), 'unchanged wrapper')

    def test_value_readback_waits_only_for_missing_evidence_and_preserves_line_endings(self):
        from deskhand.engine import uia
        import time
        pattern_type = SimpleNamespace(PatternId=SimpleNamespace(ValuePattern=1))
        class Values:
            def __init__(self, values): self.values = iter(values)
            @property
            def Value(self): return next(self.values)
        with patch.object(uia, '_u', return_value=pattern_type), patch.object(time, 'sleep') as sleep:
            control = SimpleNamespace(GetPattern=lambda p: Values(['a\r\nb']))
            self.assertEqual(rw._readback_value(control, 'a\nb'), 'a\r\nb')
            sleep.assert_not_called()
            values = Values(['old', 'expected'])
            control.GetPattern = lambda p: values
            self.assertEqual(rw._readback_value(control, 'expected'), 'expected')
            sleep.assert_called_once_with(.02)

    def test_owner_family_does_not_expand_to_other_windows_in_the_same_process(self):
        owners = {20: 10, 40: 50, 50: 40}
        native = SimpleNamespace(IsWindow=lambda h: h in (10, 20, 30, 40, 50),
                                 GetAncestor=lambda h, flags: h,
                                 GetWindow=lambda h, flags: owners.get(h, 0),
                                 GetClassName=lambda h: 'OwnedFixture')
        process = SimpleNamespace(GetWindowThreadProcessId=lambda h: (1, 77))
        with patch.dict(sys.modules, {'win32gui': native, 'win32process': process}):
            self.assertEqual(desktop.window_family(20), desktop.window_family(10))
            self.assertTrue(desktop.same_window_family(10, 20))
            self.assertFalse(desktop.same_window_family(10, 30))
            self.assertIsNone(desktop.window_family(999))
            self.assertFalse(desktop.same_window_family(40, 50), 'cyclic ownership fails closed')
            self.assertFalse(desktop.same_window_family(999, 999))


if __name__ == '__main__': unittest.main()
