#!/usr/bin/env python3
"""노트 만들기가 어려워하는 경우를 합성 신호로 재는 표.

    uv run --only-group test tests/cases.py

정답(음절마다 모음이 시작되는 시각)을 알고 있으므로 노트 시작이 얼마나 맞는지 잴 수 있다.
"목표"는 이슈 #3(노트 시작점과 분할 고치기)의 완료 기준이고, 아직 못 미치는 경우가 있다.
CI(test_notes.py)는 목표가 아니라 지금보다 나빠지지 않는지를 본다.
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

# 이름: (정답 노트, 자음 길이, BPM, 목표 검출률 %, 목표 시작 오차 ms)
CASES = {
    "같은 음 8분음표 12음절": (steps([64] * 12, 0.25, 0.05), 0.05, 120, 90, 20),
    "자음 30ms": (steps(WALK, 0.5, 0.03), 0.03, 120, 90, 20),
    "자음 80ms": (steps(WALK, 0.5, 0.08), 0.08, 120, 90, 20),
    "자음 140ms": (steps(WALK, 0.5, 0.14), 0.14, 120, 90, 20),
    "반음 간격 8분음표": (steps([60, 61, 62, 63, 62, 61, 60, 61, 62, 61, 60, 61], 0.25, 0.04), 0.04, 120, 90, 20),
    "120BPM 16분음표 16개": (steps([60, 62, 64, 62] * 4, 0.125, 0.03), 0.03, 120, 90, 20),
}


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
    truth, consonant, bpm, *_ = CASES[name]
    vocals, pitch = synth.sing(truth, consonant)
    _, notes = synth.make_notes(vocals, pitch, {"bpm": bpm})
    onsets, found = [t for t, _, _ in truth], [n["t"] for n in notes]
    errors = [f - t for t, f in pair(onsets, found, PAIR_S)]
    return {
        "truth": len(truth), "notes": len(notes),
        "recall": 100 * len(pair(onsets, found, HIT_S)) / len(onsets),
        "error_ms": 1000 * float(np.mean(errors)) if errors else None,   # 음수: 이르다
    }


def main() -> int:
    for name, (*_, goal_recall, goal_ms) in CASES.items():
        r = measure(name)
        ok = r["recall"] >= goal_recall and r["error_ms"] is not None and abs(r["error_ms"]) <= goal_ms
        err = "-" if r["error_ms"] is None else f"{r['error_ms']:+.0f}ms"
        print(f"{'✓' if ok else '✗'} {name}: 음절 {r['truth']} -> 노트 {r['notes']}개, "
              f"시작 검출 {r['recall']:.0f}% (목표 {goal_recall}%), 평균 오차 {err} (목표 ±{goal_ms}ms)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
