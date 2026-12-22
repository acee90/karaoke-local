#!/usr/bin/env python3
"""노트 만들기가 어려워하는 경우를 합성 신호로 재는 표.

    uv run --only-group test tests/cases.py

정답(음절마다 모음이 시작되는 시각)을 알고 있으므로 노트 시작이 얼마나 맞는지 잴 수 있다.
목표는 이슈 #3(노트 시작점과 분할 고치기)의 완료 기준이고, CI(test_notes.py)가 지키는지 본다.
"""
from __future__ import annotations

import sys

import numpy as np

import synth

HIT_S = 0.05      # 이 안에 있으면 시작을 검출한 것으로 본다
PAIR_S = 0.15     # 시작 오차를 잴 때 같은 음절로 보는 최대 거리 (자음 길이만큼 밀린 것도 재려고 넓게)


def steps(midis: list[int], period: float, consonant: float) -> list[tuple[float, float, int]]:
    """period초마다 한 음절. 음절은 모음에서 시작하고, 다음 음절의 자음 앞에서 끝난다."""
    return [(1 + i * period, period - consonant, m) for i, m in enumerate(midis)]


WALK = [60, 62, 64, 62, 65, 67, 65, 64, 62, 64, 60, 62]

HALF = [60, 61, 62, 63, 62, 61, 60, 61, 62, 61, 60, 61]
ROUGH = {"rough": True}

# 이름: (정답 노트, 자음 길이, BPM, 부르는 방식). 앞의 여섯은 이슈 #3에 적힌 경우다.
CASES = {
    "같은 음 8분음표 12음절": (steps([64] * 12, 0.25, 0.05), 0.05, 120, {}),
    "자음 30ms": (steps(WALK, 0.5, 0.03), 0.03, 120, {}),
    "자음 80ms": (steps(WALK, 0.5, 0.08), 0.08, 120, {}),
    "자음 140ms": (steps(WALK, 0.5, 0.14), 0.14, 120, {}),
    "반음 간격 8분음표": (steps(HALF, 0.25, 0.04), 0.04, 120, {}),
    "120BPM 16분음표 16개": (steps([60, 62, 64, 62] * 4, 0.125, 0.03), 0.03, 120, {}),
    "같은 음, 울리는 자음": (steps([64] * 12, 0.25, 0.05), 0.05, 120, {"voiced": True}),
    "거친 목소리, 같은 음": (steps([64] * 12, 0.25, 0.05), 0.05, 120, ROUGH),
    "거친 목소리, 자음 80ms": (steps(WALK, 0.5, 0.08), 0.08, 120, ROUGH),
    "거친 목소리, 반음 간격": (steps(HALF, 0.25, 0.04), 0.04, 120, ROUGH),
    "거친 목소리, 16분음표": (steps([60, 62, 64, 62] * 4, 0.125, 0.03), 0.03, 120, ROUGH),
    "거친 목소리, 2초 긴 음": (steps([60, 64, 62, 65], 2.0, 0.08), 0.08, 120, ROUGH),
}
GOAL_RECALL, GOAL_MS = 90, 20


def pair(truth: list[float], found: list[float], tol: float) -> list[tuple[float, float]]:
    """tol 안에서 가까운 것부터 일대일로 짝짓는다."""
    cands = sorted((abs(f - t), i, j) for i, t in enumerate(truth) for j, f in enumerate(found) if abs(f - t) <= tol)
    used_t, used_f, out = set(), set(), []
    for _, i, j in cands:
        if i not in used_t and j not in used_f:
            used_t.add(i)
            used_f.add(j)
            out.append((truth[i], found[j]))
    return out


def measure(name: str) -> dict:
    """음절 시작 후보(onsets)와 노트 시작을 각각 정답과 비교한다.

    같은 음이 이어지는 음절은 노트로는 합쳐지는 것이 맞으므로(채점용), 노트의 정답은
    음이 바뀌는 음절만 센다.
    """
    truth, consonant, bpm, style = CASES[name]
    vocals, pitch = synth.sing(truth, consonant, **style)
    _, notes, onsets = synth.make_notes(vocals, pitch, {"bpm": bpm})
    syllables = [t for t, _, _ in truth]
    changes = [t for i, (t, _, m) in enumerate(truth) if i == 0 or m != truth[i - 1][2]]
    return {"onsets": compare(syllables, onsets), "notes": compare(changes, [n["t"] for n in notes])}


def compare(truth: list[float], found: list[float]) -> dict:
    errors = [f - t for t, f in pair(truth, found, PAIR_S)]
    return {
        "truth": len(truth), "found": len(found),
        "recall": 100 * len(pair(truth, found, HIT_S)) / len(truth),
        "error_ms": 1000 * float(np.mean(np.abs(errors))) if errors else float("inf"),
    }


def reached(r: dict) -> bool:
    """목표에 닿았는가. 없는 시작을 지어낸 것도 10%까지만 봐준다."""
    return r["recall"] >= GOAL_RECALL and r["error_ms"] <= GOAL_MS and r["found"] <= r["truth"] * 1.1


def main() -> int:
    print(f"목표: 시작 검출 {GOAL_RECALL}% 이상, 평균 오차 {GOAL_MS}ms 이내, 군더더기 10% 이내")
    for name in CASES:
        r = measure(name)
        show = lambda x: f"{x['truth']} -> {x['found']}개 {x['recall']:.0f}% {x['error_ms']:.0f}ms {'✓' if reached(x) else '✗'}"
        print(f"{name}: 음절 시작 {show(r['onsets'])}   노트 {show(r['notes'])}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
