"""노트 만들기와 가사 줄 검사: uv run --only-group test python -m unittest discover tests"""
import unittest

import numpy as np

import align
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


class SpansTest(unittest.TestCase):
    def test_음높이는_노트_만들기가_쓰는_구간을_빠짐없이_잰다(self):
        db = np.full(3000, -80.0)
        for a, b in ((200, 700), (715, 900), (1500, 1560), (2990, 3000)):
            db[a:b] = -20
        spans = convert.active_spans(db)
        seen = np.zeros(len(db), bool)
        for s, e in spans:
            seen[s:e] = True
        self.assertTrue(seen[convert.vocal_activity(db).astype(bool)].all())
        self.assertLess(seen.mean(), 0.35)               # 조용한 곳은 건너뛴다
        self.assertEqual(spans[-1][1], 3000)             # 곡 끝을 넘지 않는다
        self.assertTrue(all(a[1] < b[0] for a, b in zip(spans, spans[1:])))   # 겹치지 않는다
        self.assertEqual(convert.active_spans(np.full(500, -80.0)), [])


def phrases(starts, length=2.0):
    """starts마다 0.25초짜리 음을 이어 부르는 소절. (노트, 음절 시작)"""
    onsets = [round(s + k * 0.25, 2) for s in starts for k in range(int(length / 0.25))]
    return [{"t": t, "d": 0.25} for t in onsets], onsets


class LyricsTest(unittest.TestCase):
    # 간격이 고르지 않은 소절 시작. 고르면 한 소절씩 밀려도 똑같이 맞아 보인다
    STARTS = [10, 13.1, 17.4, 20.2, 24.9, 28.3, 31.2, 45.0, 48.7, 51.5, 56.1, 59.4, 62.2, 66.8]

    def lrc(self, starts):
        return "\n".join(f"[{int(t // 60):02d}:{t % 60:05.2f}]가나다라마바사아" for t in starts)

    def attach(self, starts, **kw):
        notes, onsets = phrases(self.STARTS)
        chart = {"duration": 80, "notes": notes, "onsets": onsets}
        return chart, lyrics.attach(chart, lrc_text=self.lrc(starts), **kw)

    def test_전체_이동과_줄마다의_오차를_함께_맞춘다(self):
        wobble = [0.1, -0.15, 0.05, 0, -0.1, 0.12, 0]
        _, ly = self.attach([t + 2.5 + wobble[i % 7] for i, t in enumerate(self.STARTS)])
        self.assertAlmostEqual(ly["offset"], -2.5, delta=0.2)
        self.assertEqual([l["t"] for l in ly["lines"]], self.STARTS)

    def test_간주_길이가_다른_영상은_간주_뒤를_따로_맞춘다(self):
        _, ly = self.attach([t + (4 if t > 40 else 0) for t in self.STARTS])
        self.assertEqual([i for i, _ in ly["offsets"]], [0, 7])
        self.assertEqual([l["t"] for l in ly["lines"]], self.STARTS)

    def test_노트를_다시_만들면_가사도_처음부터_다시_맞춘다(self):
        chart, ly = self.attach(self.STARTS)
        before = [l["t"] for l in ly["lines"]]
        for n in chart["notes"]:
            n["t"] += 0.7
        chart["onsets"] = [t + 0.7 for t in chart["onsets"]]
        lyrics.replace_lines(chart)
        for a, b in zip(before, chart["lyrics"]["lines"]):
            self.assertAlmostEqual(b["t"], a + 0.7, places=2)

    def test_사람이_정한_이동량은_다시_계산하지_않는다(self):
        chart, ly = self.attach([t - 6 for t in self.STARTS], offset=6.0)
        chart["notes"] = chart["notes"][8:]
        lyrics.replace_lines(chart)
        self.assertEqual(chart["lyrics"]["offset"], 6.0)

    def test_예전_차트도_다시_맞춘다(self):
        chart, ly = self.attach(self.STARTS)
        chart["lyrics"] = {"source": "lrclib", "offset": 0.4,
                           "lines": [{"t": t + 0.4, "e": t + 3, "text": "가나다"} for t in self.STARTS]}
        lyrics.replace_lines(chart)
        self.assertEqual([l["t"] for l in chart["lyrics"]["lines"]], self.STARTS)

    def test_싱크가_맞는_후보를_고르고_틀린_가사는_신뢰도가_낮다(self):
        notes, onsets = phrases(self.STARTS)
        chart = {"duration": 80, "notes": notes, "onsets": onsets}
        wrong = [10, 12, 15.5, 21.8, 23.1, 30, 35, 41.2, 43, 50.1, 53.3, 58, 61, 64.9]
        cand = lambda i, starts, d: {"id": i, "duration": d, "syncedLyrics": self.lrc(starts)}
        # 곡 길이는 틀린 쪽이 더 가깝다
        hit = lyrics.choose([cand(1, wrong, 80), cand(2, self.STARTS, 84)], "노래", chart)
        self.assertEqual(hit["id"], 2)
        fit = lambda starts: lyrics.fit_offsets(lyrics.parse_lrc(self.lrc(starts)), notes)[1]
        self.assertLess(fit(wrong), lyrics.LOW_CONFIDENCE)
        self.assertGreater(fit(self.STARTS), lyrics.LOW_CONFIDENCE)

    def test_간주의_애드리브는_앞줄에_넣지_않는다(self):
        # 다섯 음절을 부르고 1초 쉰 뒤 애드리브
        notes = [{"t": 10 + k * 0.3, "d": 0.3} for k in range(5)] + [{"t": 12.5, "d": 2}, {"t": 20, "d": 1}]
        entries = lyrics.parse_lrc("[00:10.00]가나다라마\n[00:20.00]바")
        lines = lyrics.build_lines(entries, [0, 0], notes, [n["t"] for n in notes])
        self.assertAlmostEqual(lines[0]["e"], 11.7)

    def test_단어_단위_LRC를_읽는다(self):
        e, = lyrics.parse_lrc("[00:10.00] <00:10.00> 가나 <00:11.20> 다라 <00:12.00>")
        self.assertEqual(e.text.split(), ["가나", "다라"])
        self.assertEqual([t for t, _ in e.words], [10.0, 11.2])
        self.assertEqual([e.text[k:].strip()[0] for _, k in e.words], ["가", "다"])
        self.assertEqual(lyrics.parse_lrc("[00:14.00]\n[00:12.50]가"), [(12.5, "가", ()), (14.0, "", ())])

    def test_LRCLIB의_단어_시각은_줄_나눔이_달라도_붙는다(self):
        entries = lyrics.parse_lrc("[00:10.00]가나, 다라\n[00:12.00](마바 사)\n[00:50.00]가나 다라")
        text = ("lines:\n- text: 가나 다라 (마바 사)\n  start_ms: 10100\n  words:\n"
                + "".join(f"  - text: '{w} '\n    start_ms: {ms}\n" for w, ms in
                          (("가나", 10100), ("다라", 11000), ("(마바", 12000), ("사)", 12700))))
        a, b, far = lyrics.with_words(entries, text)
        self.assertEqual(a.words, ((10.1, 0), (11.0, 4)))
        self.assertEqual(b.words, ((12.0, 0), (12.7, 4)))
        self.assertEqual(far.words, ())   # 같은 가사지만 시각이 멀다
        self.assertEqual(lyrics.with_words(entries, "lines: [1, 2]"), entries)
        self.assertEqual(lyrics.with_words(entries, None), entries)

    def test_노래와_안_맞는_단어_시각은_쓰지_않는다(self):
        notes, onsets = phrases(self.STARTS)
        rng = np.random.default_rng(0)
        def words(jitter):   # 줄마다 여덟 음절을 두 글자씩 네 단어로
            return [lyrics.Entry(t, "가나 다라 마바 사아", tuple(
                (t + k * 0.5 + (rng.uniform(-jitter, jitter) if k else 0), k * 3) for k in range(4)))
                for i, t in enumerate(self.STARTS)]
        for jitter, used in ((0.0, True), (1.5, False)):
            lines = lyrics.build_lines(words(jitter), [0.0] * len(self.STARTS), notes, onsets)
            self.assertEqual("words" in lines[0], used, jitter)

    def test_음절_수는_플레이어와_같은_규칙이다(self):   # metrics.test.mjs의 예와 같다
        for text, n in (("헤어진 다음날, 네", 7), ("When the sun comes up", 5),
                        ("loved boxes wanted little like", 8), ("같은 day", 3)):
            self.assertEqual(lyrics.count_syllables(text), n, text)


class AlignTest(unittest.TestCase):
    """정렬 모델의 결과를 다루는 부분. 모델 자체는 무거워서 CI에서 돌리지 않는다."""

    def test_언어를_고른다(self):
        self.assertEqual(align.language(["사랑해 baby", "너를"]), "ko")
        self.assertEqual(align.language(["When spring comes"]), "en")
        self.assertIsNone(align.language(["さくら さくら"]))
        self.assertIsNone(align.language(["...", "123"]))

    def test_한글은_글자마다_영어는_단어마다_남긴다(self):
        text = "가나 the sun"
        chars = [(0, k, t, 0.5) for k, t in
                 ((0, 1.0), (1, 1.5), (3, 2.0), (4, 2.02), (5, 3.0), (7, 3.4), (8, 3.5), (9, 4.5))]
        a, none = align.anchors([text, "!!"], chars)
        # the의 t, h는 앞의 빈 곳에 일찍 붙은 것이다. sun의 u는 길게 끈 모음이라 그대로 둔다
        self.assertEqual(a["at"], [[1.0, 0], [1.5, 1], [2.96, 3], [3.4, 7]])
        self.assertEqual(a["last"], 4.5)
        self.assertIsNone(none)

    def lines(self, db, model, p=0.1, manual=False):
        """db: 가사 DB 줄 시각, model: 모델이 낸 줄 시각. 네 글자를 0.3초씩 부른다."""
        onsets = sorted(round(t + k * 0.3, 2) for t in set(model) | set(db) for k in range(4))
        notes = [{"t": t, "d": 0.3} for t in onsets]
        entries = [lyrics.Entry(t, "가나다라") for t in db]
        aligned = [{"p": p, "last": t + 0.9, "at": [[t + k * 0.3 + 0.03, k] for k in range(4)]} for t in model]
        return lyrics.build_lines(entries, [0.0] * len(db), notes, onsets, aligned, manual)

    def test_이어서_틀린_가사_DB는_모델로_고친다(self):
        truth = [10, 15, 20, 25, 30, 35, 40, 45]
        lines = self.lines([10, 15, 20, 25, 30, 41, 46, 51], truth)
        self.assertEqual([l["t"] for l in lines], truth)
        self.assertEqual([t for t, _ in lines[5]["words"]], [35, 35.3, 35.6, 35.9])

    def test_모델이_한_줄만_다르고_확률도_낮으면_가사_DB를_따른다(self):
        db = [10, 15, 20, 25, 30]
        self.assertEqual([l["t"] for l in self.lines(db, [10, 15, 22, 25, 30])], db)
        self.assertEqual(self.lines(db, [10, 15, 22, 25, 30], p=0.6)[2]["t"], 22)
        # 사람이 싱크를 정한 곡은 크게 옮기지 않는다
        self.assertEqual(self.lines(db, [10, 15, 22, 25, 30], p=0.6, manual=True)[2]["t"], 20)

    def test_대부분의_줄이_다르면_모델을_쓰지_않는다(self):
        db = [10, 15, 20, 25, 30]
        lines = self.lines(db, [10, 17, 22, 27, 32], p=0.9)
        self.assertEqual([l["t"] for l in lines], db)
        self.assertFalse(any("words" in l for l in lines))


if __name__ == "__main__":
    unittest.main()
