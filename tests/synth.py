#!/usr/bin/env python3
"""저작권 없는 합성 곡을 만든다. 실제 곡을 쓸 수 없는 CI에서 evaluate.mjs를 돌리기 위한 것.

    uv run --only-group test tests/synth.py <곡들이 들어갈 폴더>

정답 노트를 알고 있으므로 노트 만들기도 검사할 수 있다 (test_notes.py).
보컬 분리(Demucs)와 음높이 추출(CREPE)은 느려서 건너뛰고, 그 결과에 해당하는 것을 직접 만든다.
따라서 그 두 단계의 문제는 여기서 잡히지 않는다.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import convert  # noqa: E402
import lyrics  # noqa: E402

SR, HOP = convert.SR, convert.HOP_S
CONSONANT = 0.08   # 소절 안에서 음 사이에 오는 자음 길이 (초)

# (음높이, 길이): 소절마다 한 줄, 소절 사이는 쉰다. G장조.
PHRASES = [
    [(67, .5), (69, .4), (71, .6), (74, .9)],
    [(72, .4), (71, .4), (69, .5), (66, .4), (67, 1.1)],
    [(62, .3), (67, .5), (71, .3), (69, .8)],
    [(76, .7), (74, .4), (71, .5), (67, .4), (69, 1.0)],
    [(64, .4), (66, .3), (67, .6), (71, .4), (62, .9)],
    [(74, .5), (78, .4), (79, 1.2)],
]
REST = 0.7
# 소절마다 노트 수와 음절 수가 같은 가사
WORDS = ["가나다라", "마바 사아자", "차카 타파", "하거너 더러", "머버 서어저", "처커터"]
CHORDS = [(43, 59, 62), (48, 64, 67), (50, 57, 66), (52, 59, 67)]   # G C D Em


def melody() -> list[tuple[float, float, int]]:
    """정답 노트 [(시작, 길이, 음높이)]. 길이에는 앞의 자음을 넣지 않는다."""
    out, t = [], 1.0
    for phrase in PHRASES:
        for midi, d in phrase:
            out.append((t, d, midi))
            t += d + CONSONANT
        t += REST
    return out


def tone(midi: np.ndarray, harmonics: int = 6) -> np.ndarray:
    phase = 2 * np.pi * np.cumsum(440 * 2 ** ((midi - 69) / 12)) / SR
    return sum(np.sin(k * phase) / k for k in range(1, harmonics + 1))


def sing(truth: list[tuple[float, float, int]], consonant: float = CONSONANT, *, voiced: bool = False,
         rough: bool = False) -> tuple[np.ndarray, np.ndarray]:
    """정답 노트대로 부른 (보컬, 10ms 간격 음높이).

    노트 사이가 consonant 이하로 벌어진 곳은 자음(잡음)으로 채운다. 음높이는 자음과 쉼에서
    NaN이다 (crepe_pitch의 출력과 같은 꼴).
    voiced: 자음이 ㄴ, ㄹ, ㅁ처럼 울린다 (음높이가 이어지고 음량만 줄어든다).
    rough: 실제 목소리처럼 음높이를 어긋나게 한다 (음마다 ±0.25반음, 프레임마다 0.1반음,
    음에 들어갈 때 60ms 동안 1반음 아래에서 올라오기, 비브라토를 따라 3dB 흔들리는 음량).
    """
    duration = truth[-1][0] + truth[-1][1] + 1.0
    n = int(duration * SR)
    vocals = np.zeros(n)
    pitch = np.full(int(duration / HOP), np.nan)
    rng = np.random.default_rng(0)
    for i, (t, d, midi) in enumerate(truth):
        x = np.arange(int(d * SR)) / SR
        # 0.2초 뒤부터 비브라토: 노트가 비브라토 때문에 잘게 쪼개지지 않는지 본다
        curve = lambda s: midi + 0.35 * np.clip((s - 0.2) / 0.1, 0, 1) * np.sin(2 * np.pi * 5.5 * s)
        env = np.minimum(1, np.minimum(x, d - x) / 0.01)
        base = np.zeros_like(x)
        if rough:
            off = rng.uniform(-0.25, 0.25)
            slide = lambda s: off - np.clip(1 - s / 0.06, 0, 1)
            base = slide(x)
            env = env * 10 ** (1.5 * np.clip((x - 0.2) / 0.1, 0, 1) * np.sin(2 * np.pi * 5.5 * x) / 20)
        a = int(t * SR)
        vocals[a:a + len(x)] += 0.12 * env * tone(curve(x) + base)
        f0, f1 = round(t / HOP), round((t + d) / HOP)
        s = np.arange(f1 - f0) * HOP
        pitch[f0:f1] = curve(s) + (slide(s) + rng.normal(0, 0.1, len(s)) if rough else 0)
        if i + 1 < len(truth) and truth[i + 1][0] - (t + d) < consonant + 0.01:   # 다음 음 앞의 자음
            b, e = int((t + d) * SR), int(truth[i + 1][0] * SR)
            if voiced:
                vocals[b:e] += 0.05 * tone(np.full(e - b, float(midi)), 2)
                pitch[f1:round(truth[i + 1][0] / HOP)] = midi
            else:
                vocals[b:e] += 0.05 * rng.standard_normal(e - b)
    return np.stack([vocals, vocals], 1), pitch


def render() -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """합성 곡의 (보컬, 반주, 음높이)."""
    vocals, pitch = sing(melody())
    n = len(vocals)
    inst = np.zeros(n)
    bar = int(2.0 * SR)
    for i, a in enumerate(range(0, n, bar)):
        size = min(bar, n - a)
        for midi in CHORDS[i % len(CHORDS)]:
            inst[a:a + size] += 0.05 * tone(np.full(size, float(midi)), 3) * np.exp(-np.arange(size) / SR)
    return vocals, np.stack([inst, inst], 1), pitch


def make_notes(vocals: np.ndarray, pitch: np.ndarray, tempo: dict | None = None) -> tuple[np.ndarray, list[dict], list[float]]:
    """(이어 붙인 음높이, 노트, 음절 시작 후보)"""
    return convert.make_notes(pitch, convert.frame_db(vocals, len(pitch)), tempo)


def main() -> int:
    out = Path(sys.argv[1]) / "합성곡"
    out.mkdir(parents=True, exist_ok=True)
    vocals, inst, pitch = render()
    f0, notes, onsets = make_notes(vocals, pitch)
    convert.save_audio(out / "vocals.ogg", vocals)
    convert.save_audio(out / "instrumental.ogg", inst)
    truth = melody()
    counts = [len(p) for p in PHRASES]
    starts = [truth[sum(counts[:i])][0] for i in range(len(counts))]
    lrc = "\n".join(f"[00:{t:05.2f}]{w}" for t, w in zip(starts, WORDS))
    chart = {
        "version": 1, "title": "합성곡", "duration": round(len(vocals) / SR, 3),
        "key": convert.detect_key(notes), "tempo": None, "range": convert.vocal_range(notes), "notes": notes, "onsets": onsets,
        "lyrics": lyrics.attach({"duration": len(vocals) / SR, "notes": notes}, lrc_text=lrc),
        "f0": {"hop": HOP, "midi": [None if np.isnan(v) else round(float(v), 2) for v in f0]},
    }
    (out / "chart.json").write_text(json.dumps(chart, ensure_ascii=False), encoding="utf-8")
    (out / "truth.json").write_text(json.dumps({
        "segment": [0, round(len(vocals) / SR, 3)], "lines": starts,
        "syllables": [t for t, _, _ in truth],
        "notes": [{"t": t, "d": d, "midi": m} for t, d, m in truth],
    }), encoding="utf-8")
    print(f"합성 곡 -> {out} (노트 {len(notes)}개)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
