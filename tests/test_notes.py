"""노트 만들기와 가사 줄 검사: uv run --only-group test python -m unittest discover tests"""
import unittest

import numpy as np

import cases
import synth
import convert
import lyrics


class NotesTest(unittest.TestCase):
    def test_합성곡의_정답_노트를_되찾는다(self):
        vocals, _, pitch = synth.render()
        _, notes, _ = synth.make_notes(vocals, pitch)
        truth = synth.melody()
        self.assertEqual([n["midi"] for n in notes], [m for _, _, m in truth])
        for n, (t, d, _) in zip(notes, truth):
            self.assertAlmostEqual(n["t"], t, delta=0.02)
            # 자음은 앞 노트에 붙으므로 끝은 그 길이만큼 늦을 수 있다
            self.assertAlmostEqual(n["t"] + n["d"], t + d, delta=synth.CONSONANT + 0.03)

    def test_자음_구간은_노트가_되지_않는다(self):
        # 60 -> (음이 안 잡힌 0.3초를 이은 선) -> 67
        f0 = np.concatenate([np.full(50, 60.0), np.linspace(60, 67, 30), np.full(50, 67.0)])
        reliable = f0.copy()
        reliable[50:80] = np.nan
        notes = convert.segment_notes(f0, reliable=reliable)
        self.assertEqual([n["midi"] for n in notes], [60, 67])


class CasesTest(unittest.TestCase):
    def test_어려운_경우도_목표에_닿는다(self):
        for name in cases.CASES:
            for kind, r in cases.measure(name).items():
                with self.subTest(name, kind=kind):
                    self.assertTrue(cases.reached(r), r)


class RulesTest(unittest.TestCase):
    def test_조율이_벗어난_곡도_같은_노트가_된다(self):
        vocals, _, pitch = synth.render()
        want = [m for _, _, m in synth.melody()]
        for shift in (-0.4, 0.4):
            _, notes, _ = synth.make_notes(vocals, pitch + shift)
            self.assertEqual([n["midi"] for n in notes], want, shift)

    def test_조성이_불확실하면_경과음을_지우지_않는다(self):
        note = lambda t, d, m: {"t": t, "d": d, "midi": m, "pitch": float(m), "v": d}
        notes = [note(0, 0.5, 60), note(0.5, 0.15, 61), note(0.65, 0.5, 62)]
        for confidence, want in ((0.9, 2), (0.5, 3)):
            key = {"tonic": "C", "mode": "major", "confidence": confidence}
            self.assertEqual(len(convert.apply_music_rules(notes, {"bpm": 120}, key)), want)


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
