"""用模拟月报测试 AFOL0203 补录，不依赖本地运行台账。"""
import json
import runpy
import tempfile
import unittest
from pathlib import Path

supplement = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'scripts' / 'sync_iplat_overtemperature.py'))['supplement_report']


class SupplementTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.report = self.root / 'report.json'
        self.columns = ['tag', 'start', 'end', 'shift', 'limit', 'peak', 'mean', 'type', 'total_duration']
        self.row = ['DCS1_DEMO', '2001-02-01 00:00:00', '2001-02-01 00:00:05',
                    '模拟班', 10, 12, 11, '越高限', '00:00:05']
        self.data = {'1': {'columns': self.columns, 'rows': []}}
        official = {'month': '2001-01', 'current_month': False, 'rows': [
            {'unit': '1', 'tag': 'DCS1_DEMO', 'shifts': {'模拟班': {'seconds': 5}}}
        ]}
        (self.root / '2001-01.json').write_text(json.dumps(official), encoding='utf-8')

    def apply(self, rows):
        report = {'month': '2001-01', 'columns': self.columns, 'rows': rows}
        self.report.write_text(json.dumps(report), encoding='utf-8')
        return supplement(self.data, self.report, self.root)

    def test_report_month_and_replay(self):
        self.assertEqual(len(self.apply([self.row])), 1)
        self.assertEqual(self.apply([self.row]), {})
        self.assertEqual(self.data['1']['rows'], [self.row])

    def test_reject_invalid_or_incomplete_report_before_appending(self):
        for index, replacement in [(0, 'DCS1_OTHER'), (3, '其他班'), (5, 9), (8, '00:00:04')]:
            with self.subTest(index=index):
                row = self.row.copy()
                row[index] = replacement
                with self.assertRaises(ValueError):
                    self.apply([row])
                self.assertEqual(self.data['1']['rows'], [])
        with self.assertRaises(ValueError):
            self.apply([self.row, self.row])
        self.assertEqual(self.data['1']['rows'], [])

    def test_preserve_conflicting_source(self):
        self.apply([self.row])
        changed = self.row.copy()
        changed[5] = 15
        with self.assertRaises(ValueError):
            self.apply([changed])
        self.assertEqual(self.data['1']['rows'], [self.row])


if __name__ == '__main__':
    unittest.main()
