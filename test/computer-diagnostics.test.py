import sys
import unittest
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src/computer/python'))
import diagnostics


class DiagnosticsContracts(unittest.TestCase):
    def test_timing_is_opt_in_and_includes_failed_phases_without_leaking_into_next_request(self):
        token = diagnostics.begin(True)
        with patch.object(diagnostics.time, 'perf_counter', side_effect=[1, 1.125]):
            with self.assertRaises(ValueError), diagnostics.span('capture'):
                raise ValueError('failed capture')
        self.assertEqual(diagnostics.finish(token), {'capture': {'ms': 125, 'calls': 1}})
        token = diagnostics.begin(False)
        with diagnostics.span('capture'): pass
        self.assertEqual(diagnostics.finish(token), {})

    def test_unknown_effect_is_not_declared_failure_and_advice_never_replays_actions(self):
        monitor = diagnostics.EffectMonitor()
        for _ in range(3):
            result = monitor.observe({'ok': True, 'dispatched': True, 'effective': None}, 1)
            self.assertNotIn('no_effect_streak', result)
        monitor.observe({'dispatched': True, 'effective': False}, 1)
        result = monitor.observe({'dispatched': True, 'effective': False}, 1)
        self.assertEqual(result['no_effect_streak'], 2)
        self.assertIn('Observe again', result['next_step'])
        result = monitor.observe({'dispatched': True, 'effective': False}, 2)
        self.assertNotIn('no_effect_streak', result)


if __name__ == '__main__': unittest.main()
