"""Exercise Windows action routing with fake providers; never touch the real desktop."""
import sys
import unittest
from pathlib import Path
from unittest.mock import patch, AsyncMock, Mock
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src/computer/python'))


class DetectionGeometry(unittest.TestCase):
    @staticmethod
    def box(left, top, name):
        return {'left': left, 'top': top, 'right': left + 80, 'bottom': top + 28,
                'x': left + 40, 'y': top + 14, 'area': 80 * 28, 'name': name}

    def test_ocr_keeps_distant_columns_separate_and_merges_near_words_in_reading_order(self):
        from deskhand import tools
        left = self.box(60, 101, 'Save')
        right = self.box(931, 100, 'Delete')
        self.assertEqual(tools._consolidate_ocr_elements([left, right]),
                         [{**right, 'cy': right['y']}, {**left, 'cy': left['y']}])
        nearby = self.box(149, 100, 'as')
        grouped = tools._consolidate_ocr_elements([left, nearby])
        self.assertEqual([(el['name'], el['left'], el['right']) for el in grouped],
                         [('Save as', 60, 229)])

    def test_cv_merges_only_contours_with_a_small_horizontal_gap(self):
        from deskhand.engine import detect
        left = self.box(60, 101, '')
        right = self.box(931, 100, '')
        self.assertEqual(detect._merge_text_contours([left, right]), [right, left])
        nearby = self.box(149, 100, '')
        grouped = detect._merge_text_contours([left, nearby])
        self.assertEqual([(el['left'], el['right']) for el in grouped], [(60, 229)])

    def test_selective_view_marks_icons_and_keeps_text_targets_and_full_view_ids(self):
        from PIL import Image
        from deskhand import tools
        from deskhand.engine import desktop, scene
        from worker import compact_observation

        labels = [
            ('Save', True, 'uia', 'button'),
            ('Back', False, 'uia', 'button'),
            ('Open', True, 'uia', 'button'),
            ('Status', False, 'ocr', 'text'),
            ('Open', True, 'uia', 'button'),
        ]
        elements = [
            {**self.box(10, 15 + position * 35, name), 'source': source, 'type': kind,
             'visible_label': visible}
            for position, (name, visible, source, kind) in enumerate(labels)
        ]
        with patch.object(desktop, 'display_layout', return_value='test-layout'), \
                Image.new('RGB', (200, 200)) as image:
            try:
                registered = scene.register(elements, 'Fixture', shot=image)
                ids = [el['id'] for el in registered]
                page = scene.page(4)  # The second Open is outside the visible page.
                with patch.object(tools.locate, 'annotate_elements', wraps=tools.locate.annotate_elements) as render:
                    selective = tools._present_look_page(
                        {'ok': True}, page, image, (0, 0), True, 'selective')
                    self.assertEqual([el['id'] for el in render.call_args.args[1]], [ids[1], ids[2]])
                    full = tools._present_look_page(
                        {'ok': True}, page, image, (0, 0), True, 'annotated')
                    self.assertEqual([el['id'] for el in render.call_args.args[1]], ids[:4])
                reply = compact_observation(selective)
                self.assertEqual(reply['view'], 'selective')
                self.assertEqual([el['id'] for el in reply['elements']], ids[:4])
                self.assertEqual([el['name'] for el in reply['elements'] if el.get('text_target')], ['Save'])
                self.assertEqual([el['id'] for el in full['elements']], ids[:4])
            finally:
                scene.clear()


@unittest.skipUnless(sys.platform == 'win32', 'Windows tool module; portable backend has its own contracts')
class ActionContracts(unittest.IsolatedAsyncioTestCase):
    async def test_exact_find_uses_the_element_id_without_attaching_an_unnecessary_image(self):
        from PIL import Image
        from deskhand import tools
        from deskhand.engine import desktop, scene

        save = {**DetectionGeometry.box(10, 15, 'Save'), 'type': 'button', 'source': 'uia'}
        with patch.object(desktop, 'display_layout', return_value='fixture'), Image.new('RGB', (200, 200)) as shot:
            try:
                entries = scene.register([save], 'Fixture', shot=shot)
                exact = await tools.find_element(query='Save')
                self.assertEqual(exact['suggested_click'], {'element': entries[0]['id']})
                self.assertNotIn('_image', exact)
                self.assertIn('_image', await tools.find_element(query='Save', image=True))
                self.assertIn('_image', await tools.find_element(query='Sav'))
                second = {**DetectionGeometry.box(10, 75, 'Save'), 'type': 'button', 'source': 'uia'}
                scene.register([save, second], 'Fixture', shot=shot)
                ambiguous = await tools.find_element(query='Save')
                self.assertTrue(ambiguous['ambiguous'])
                self.assertIn('_image', ambiguous)
            finally:
                scene.clear()

    def test_visible_text_requires_a_native_caption_or_text_inside_the_control(self):
        from deskhand.engine import desktop, uia

        controls = [
            {'name': 'Save', 'rect': (10, 10, 110, 50), 'native_hwnd': 2},
            {'name': 'Apply', 'rect': (10, 60, 110, 100)},
            {'name': 'Back', 'rect': (120, 60, 160, 100)},
            {'name': 'Open', 'rect': (10, 110, 110, 150), 'native_hwnd': 3},
        ]
        result = {'controls': [{**c, 'type': 'button', 'pats': {}} for c in controls],
                  'text_regions': {'apply': [(15, 65, 60, 95)], 'back': [(161, 65, 195, 95)]},
                  'truncated': False}
        with patch.object(uia, 'available', return_value=True), \
                patch.object(uia, '_is_minimized', return_value=False), \
                patch.object(uia, '_cache_key', return_value=('fixture', 1)), \
                patch.object(uia, '_collect_controls', return_value=result), \
                patch.object(desktop, 'screen_bounds', return_value=(0, 0, 200, 200)), \
                patch.object(uia, '_has_native_caption', side_effect=lambda hwnd, _: hwnd == 2):
            elements = uia.list_elements(123, (0, 0, 200, 200))
        self.assertEqual([el['name'] for el in elements if el.get('visible_label')], ['Save', 'Apply'])

    async def test_click_uses_a_live_control_name_without_capturing_pixels(self):
        from deskhand import tools
        win = {'hwnd': 123, 'rect': [0, 0, 500, 500]}
        controls = [{'name': '保存', 'x': 25, 'y': 50}, {'name': '另存为', 'x': 75, 'y': 50}]

        async def run(fn, *args):
            if fn is tools.uia.list_elements:
                return controls
            self.fail(f'Unexpected desktop operation: {fn}')

        with patch.object(tools, '_find_window_or_error', new=AsyncMock(return_value=win)), \
                patch.object(tools, '_apply_focus', new=AsyncMock(return_value=(win, False, None))), \
                patch.object(tools.uia, 'available', return_value=True), \
                patch.object(tools.locate, 'get_memory', return_value=None), \
                patch.object(tools.desktop, 'run', side_effect=run), \
                patch.object(tools, '_dispatch_real', new=AsyncMock(return_value={'double': False, 'count': 1})) as dispatch:
            result = await tools.click(target='保存', window='Fixture', verify_pixels=False)
        self.assertTrue(result['ok'])
        self.assertEqual(result['locate_source'], 'uia')
        self.assertEqual(dispatch.await_args.kwargs['points'], [(25, 50)])

    async def test_click_names_report_missing_ocr_and_reject_ambiguous_controls(self):
        from deskhand import tools
        win = {'hwnd': 123, 'rect': [0, 0, 500, 500]}
        duplicate = [{'name': '保存', 'x': x, 'y': 50} for x in (25, 75)]
        for controls, code in (([], 'TEXT_OCR_UNAVAILABLE'), (duplicate, 'TEXT_TARGET_AMBIGUOUS')):
            async def run(fn, *args):
                return controls if fn is tools.uia.list_elements else Mock()
            with self.subTest(code=code), \
                    patch.object(tools, '_find_window_or_error', new=AsyncMock(return_value=win)), \
                    patch.object(tools.locate, 'get_memory', return_value=None), \
                    patch.object(tools.uia, 'available', return_value=True), \
                    patch.object(tools.ocr, 'available', return_value=False), \
                    patch.object(tools.desktop, 'run', side_effect=run), \
                    patch.object(tools, '_dispatch_real', new=AsyncMock()) as dispatch:
                result = await tools.click(target='保存', window='Fixture', verify_pixels=False)
                self.assertEqual(result.get('code'), code)
                self.assertFalse(result['dispatched'])
                dispatch.assert_not_awaited()

    async def test_click_falls_back_to_ocr_after_focusing_the_window(self):
        from deskhand import tools
        win = {'hwnd': 123, 'rect': [0, 0, 500, 500]}
        focused = {**win, 'rect': [100, 200, 600, 700]}
        shot = Mock()
        focus = AsyncMock(side_effect=[(focused, True, None), (focused, False, None)])

        async def run(fn, *args):
            if fn is tools.desktop.screenshot:
                focus.assert_awaited_once()
                self.assertEqual(args, (tuple(focused['rect']),))
                return shot
            if fn is tools.ocr.recognize:
                return [{'text': '保存', 'cx': 25, 'cy': 50}]
            self.fail(f'Unexpected desktop operation: {fn}')

        with patch.object(tools, '_find_window_or_error', new=AsyncMock(return_value=win)), \
                patch.object(tools, '_apply_focus', new=focus), \
                patch.object(tools.uia, 'available', return_value=False), \
                patch.object(tools.ocr, 'available', return_value=True), \
                patch.object(tools.desktop, 'run', side_effect=run), \
                patch.object(tools, '_dispatch_real', new=AsyncMock(return_value={'double': False, 'count': 1})) as dispatch:
            result = await tools.click(target='保存', window='Fixture', verify_pixels=False)
        self.assertTrue(result['ok'])
        self.assertEqual(result['locate_source'], 'ocr')
        self.assertTrue(result['focus_changed'])
        self.assertEqual(dispatch.await_args.kwargs['points'], [(125, 250)])
        shot.close.assert_called_once()

    async def test_automatic_click_pacing_uses_only_standard_controls_observed_in_the_same_window(self):
        from deskhand import tools
        win = {'hwnd': 123, 'rect': [0, 0, 500, 500]}
        standard = {'source': 'uia', 'type': 'button', 'left': 10, 'right': 50, 'top': 10, 'bottom': 50}
        for same, element, explicit, expected in (
            (True, standard, None, (20, 20, 60, 0)),
            (False, standard, None, (50, 40, 50, 6)),
            (True, {**standard, 'type': 'pane'}, None, (50, 40, 50, 6)),
            (True, standard, 'compatible', (50, 40, 50, 6)),
            (False, standard, 'normal', (20, 20, 60, 0)),
        ):
            with self.subTest(same=same, kind=element['type'], pace=explicit), patch.object(tools, '_window_for_action', new=AsyncMock(return_value=win)), patch.object(tools, '_apply_focus', new=AsyncMock(return_value=(win, False, None))), patch.object(tools.scene, 'matches_window', return_value=same), patch.object(tools.scene, 'elements', return_value=[element]), patch.object(tools, '_dispatch_real', new=AsyncMock(return_value={'double': False, 'count': 1})) as dispatch:
                result = await tools.click(x=25, y=25, pace=explicit, verify_pixels=False)
                self.assertTrue(result['ok'])
                self.assertEqual(dispatch.await_args.args[-4:], expected)

    async def test_a_known_button_name_is_rejected_as_a_text_target_before_any_click(self):
        from deskhand import tools
        element = {'id': 'e1', 'name': 'opens a dialog', 'type': 'button', 'source': 'uia'}
        with patch.object(tools.scene, 'elements', return_value=[element]), patch.object(tools.scene, 'resolve', return_value=element), patch.object(tools, 'click', new=AsyncMock()) as click:
            result = await tools.type_text('must not be typed', target=element['name'], verify_pixels=False)
        self.assertEqual(result['code'], 'TARGET_NOT_EDITABLE')
        self.assertEqual(result['typed'], 0)
        click.assert_not_called()

    async def test_atomic_drag_modifiers_release_new_keys_after_failure_and_keep_borrowed_keys(self):
        from deskhand import tools
        from deskhand.engine import interaction
        owned, events = {16}, []
        def key(vk, up=False):
            events.append((vk, up))
            if up: owned.discard(vk)
            else: owned.add(vk)
        with patch.object(interaction, 'keys', side_effect=lambda: set(owned)), patch.object(tools.inp, '_key_event', side_effect=key):
            with self.assertRaisesRegex(RuntimeError, 'stopped'):
                tools._with_modifiers([16, 17], lambda: (_ for _ in ()).throw(RuntimeError('stopped')))
        self.assertEqual(owned, {16})
        self.assertEqual(events, [(17, False), (17, True)])

    async def test_text_dispatch_refuses_a_different_owned_dialog_even_if_the_family_matches(self):
        from deskhand import tools
        from deskhand.engine import interaction, overlay
        from types import SimpleNamespace
        win = {'hwnd': 123, 'rect': [0, 0, 500, 500]}
        async def run(fn, *args): return fn(*args)
        with patch.object(tools.desktop, 'run', new=run), patch.object(tools.desktop, 'validate_input_target'), patch.object(tools.desktop, 'window_from_hwnd', return_value=win), patch.object(tools.desktop, 'foreground_window', return_value={'hwnd': 456}), patch.object(tools.desktop, 'same_window_family', return_value=True), patch.object(overlay, 'get_overlay', return_value=SimpleNamespace(should_cancel=lambda: False)):
            with self.assertRaisesRegex(interaction.Interrupted, 'Target window changed'):
                await tools._dispatch_real(win, interaction.check, exact_foreground=True)
            await tools._dispatch_real(win, interaction.check)

    async def test_typing_never_continues_into_a_dialog_opened_by_the_focus_click(self):
        from deskhand import tools
        win = {'hwnd': 123, 'rect': [0, 0, 500, 500]}
        with patch.object(tools, 'click', new=AsyncMock(return_value={'ok': True})), patch.object(tools, '_window_for_action', new=AsyncMock(return_value=win)), patch.object(tools, '_focus_real_input', new=AsyncMock(return_value=(win, False, None))), patch.object(tools.desktop, 'run', new=AsyncMock(return_value={'hwnd': 456})), patch.object(tools, '_dispatch_real', new=AsyncMock()) as dispatch:
            result = await tools.type_text('must not be typed', target='opens a dialog', verify_pixels=False)
        self.assertEqual(result['code'], 'TARGET_CHANGED')
        self.assertTrue(result['focus_click_dispatched'])
        self.assertEqual(result['typed'], 0)
        dispatch.assert_not_called()

    async def test_default_element_action_uses_the_providers_pattern_and_accepts_its_bound_window(self):
        from deskhand import tools
        win = {'hwnd': 123, 'rect': [0, 0, 500, 500]}
        calls = []
        async def run(fn, *args, **kwargs):
            if fn is tools.desktop.window_from_hwnd: return win
            self.assertIs(fn, tools.uia.invoke_at)
            calls.append(kwargs)
            return {'ok': True, 'pattern': 'toggle', 'state_changed': True, 'state_after': {'toggle': 1}}
        element = {'id': 'e1', 'name': 'check', 'type': 'checkbox', 'source': 'uia', 'x': 10, 'y': 20}
        with patch.object(tools.scene, 'resolve', return_value=element), patch.object(tools.scene, 'current_hwnd', return_value=123), patch.object(tools.desktop, 'run', new=run), patch.object(tools, '_find_window_or_error', new=AsyncMock(return_value=win)), patch.object(tools, '_apply_focus', new=AsyncMock(return_value=(win, False, None))), patch.object(tools, '_update_memory'):
            result = await tools.element_action('e1', window='owned fixture')
        self.assertTrue(result['verified'])
        self.assertEqual(result['action'], 'toggle')
        self.assertEqual(calls[0]['action'], '')

    async def test_button_invoke_queues_one_guarded_action_without_calling_uia_invoke(self):
        from deskhand import tools
        win = {'hwnd': 123, 'rect': [0, 0, 500, 500]}
        element = {'type': 'button', 'source': 'uia', 'x': 10, 'y': 20}
        async def run(fn, *args, **kwargs):
            if fn is tools.desktop.window_from_hwnd: return win
            self.assertIs(fn, tools.desktop.sleep)
        with patch.object(tools.scene, 'resolve', return_value=element), patch.object(tools.scene, 'current_hwnd', return_value=123), patch.object(tools.desktop, 'run', new=run), patch.object(tools, '_focus_real_input', new=AsyncMock(return_value=(win, False, None))), patch.object(tools, '_dispatch_real', new=AsyncMock(return_value={'ok': True, 'queued': True, 'verified': None})) as dispatch, patch.object(tools.uia, 'invoke_at') as invoke:
            result = await tools.element_action('e1', action='invoke')
        dispatch.assert_awaited_once()
        invoke.assert_not_called()
        self.assertTrue(result['queued'])
        self.assertIsNone(result['verified'])

    async def test_scroll_converts_the_image_point_and_validates_the_same_image_before_input(self):
        from deskhand import tools
        win = {'hwnd': 123, 'rect': [0, 0, 500, 500]}
        async def run(fn, *args):
            self.assertIs(fn, tools.desktop.screenshot)
            return type('Image', (), {'close': lambda self: None})()
        with patch.object(tools.scene, 'image_point', return_value=(100, 200)) as convert, patch.object(tools, '_window_for_action', new=AsyncMock(return_value=win)), patch.object(tools, '_focus_real_input', new=AsyncMock(return_value=(win, False, None))), patch.object(tools.desktop, 'run', new=run), patch.object(tools, '_dispatch_real', new=AsyncMock()) as dispatch, patch.object(tools, '_post_action_diff', new=AsyncMock(return_value={'meaningful': False})), patch.object(tools, '_verdict', return_value=('unknown', '')):
            result = await tools.scroll('down', x=10, y=20, image_id='g1v1')
        convert.assert_called_once_with('g1v1', 10.0, 20.0)
        self.assertEqual(dispatch.await_args.kwargs, {'points': [(100, 200)], 'image_id': 'g1v1'})
        self.assertEqual((result['x'], result['y']), (100, 200))


if __name__ == '__main__': unittest.main()
