import sys
import tempfile
import unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src/computer/python'))
from workflows import WorkflowStore


class WorkflowContracts(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix='irmia-workflow-')
        self.store = WorkflowStore(self.directory.name)
        self.template = [{'action': 'type', 'text': '${content}'}, {'action': 'wait', 'until': 'value', 'target': 'Editor', 'expected': '${content}'}]
        self.values = {'content': 'private content not to persist'}
        self.executed = [{'action': 'type', '__text_chunks': ['private content not to persist']}, {'action': 'wait', 'until': 'value', 'target': 'Editor', 'expected': self.values['content']}]
        self.result = {'ok': True, 'results': [{'ok': True}, {'ok': True, 'verified': True}]}
    def tearDown(self): self.directory.cleanup()
    def test_verified_templates_store_no_input_values_and_invalidate_on_app_update(self):
        result = self.store.remember('edit', self.template, self.values, 'app-v1', self.executed, self.result)
        raw = self.store.path.read_text(encoding='utf-8')
        self.assertNotIn(self.values['content'], raw)
        self.assertEqual(self.store.load(result['id'], 'app-v1', {'content': 'new'})[0]['text'], 'new')
        with self.assertRaises(ValueError): self.store.load(result['id'], 'app-v2', self.values)
    def test_unverified_or_changed_execution_cannot_be_learned(self):
        for result in ({'ok': False}, {'ok': True, 'results': [{'verified': None}]}):
            with self.assertRaises(ValueError): self.store.remember('bad', self.template, self.values, 'app', self.executed, result)
        with self.assertRaises(ValueError): self.store.remember('bad', self.template, {'content': 'different'}, 'app', self.executed, self.result)
    def test_literal_text_and_stale_identifiers_are_never_persisted(self):
        for template in ([{'action': 'type', 'text': 'secret'}], [{'action': 'click', 'element': 'e1_1'}], [{'action': 'click', 'x': 1, 'y': 2}], [{'action': 'type', '__text_chunks': ['secret']}]):
            with self.assertRaises(ValueError): self.store.remember('bad', template, {}, 'app', [], self.result)
        self.assertFalse(self.store.path.exists())


if __name__ == '__main__': unittest.main()
