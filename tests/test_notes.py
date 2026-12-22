"""노트 만들기와 가사 줄 검사: uv run --only-group test python -m unittest discover tests"""
import unittest

import numpy as np

import synth
import convert
import lyrics


class NotesTest(unittest.TestCase):
    def test_합성곡의_정답_노트를_되찾는다(self):
        vocals, _, pitch = synth.render()
        _, notes = synth.make_notes(vocals, pitch)
        truth = synth.melody()
        self.assertEqual([n["midi"] for n in notes], [m for _, _, m in truth])
        for n, (t, d, _) in zip(notes, truth):
            # 자음은 앞뒤 노트 중 한쪽에 붙으므로 그 길이만큼은 어긋날 수 있다
            self.assertAlmostEqual(n["t"], t, delta=synth.CONSONANT + 0.03)
            self.assertAlmostEqual(n["t"] + n["d"], t + d, delta=synth.CONSONANT + 0.03)

    def test_자음_구간은_노트가_되지_않는다(self):
        # 60 -> (음이 안 잡힌 0.3초를 이은 선) -> 67
        f0 = np.concatenate([np.full(50, 60.0), np.linspace(60, 67, 30), np.full(50, 67.0)])
        reliable = f0.copy()
        reliable[50:80] = np.nan
        notes = convert.segment_notes(f0, reliable=reliable)
        self.assertEqual([n["midi"] for n in notes], [60, 67])


class LyricsTest(unittest.TestCase):
    def test_노트를_다시_만들어도_줄_끝이_유지된다(self):
        # 14초에 줄이 끝난다는 표시가 있고, 20초에는 가사 없는 애드리브가 있다
        notes = [{"t": 10, "d": 3}, {"t": 20, "d": 2}, {"t": 40, "d": 2}]
        entries = lyrics.parse_lrc("[00:10.00]첫 줄\n[00:14.00]\n[00:40.00]둘째 줄")
        lines = lyrics.build_lines(entries, notes, 0.0)
        self.assertEqual(lines[0]["e"], 13.2)
        self.assertEqual(lyrics.build_lines(lyrics.lines_to_entries(lines), notes, 0.0), lines)


if __name__ == "__main__":
    unittest.main()
