#!/usr/bin/env python3
"""타이밍 가사를 가져와 곡 차트에 붙인다.

convert.py가 변환 끝에 자동으로 부르지만, 이미 변환한 곡에 따로 붙일 수도 있다:
    uv run lyrics.py songs/<곡폴더>                  # 제목으로 자동 검색
    uv run lyrics.py songs/<곡폴더> --query "가수 제목"  # 검색어 직접 지정
    uv run lyrics.py songs/<곡폴더> --file 가사.lrc     # 가지고 있는 LRC 파일 사용
    uv run lyrics.py songs/<곡폴더> --offset 0.5       # 자동 싱크 대신 직접 지정(초)

가사 출처: LRCLIB (https://lrclib.net) 공개 가사 DB. 검색어(곡 제목)만 전송된다.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
import urllib.parse
import urllib.request
from pathlib import Path
from typing import NamedTuple

import numpy as np

API = "https://lrclib.net/api/search"
UA = "karaoke-local/0.1"
MAX_DURATION_DIFF = 15.0   # 곡 길이가 이보다 다르면 다른 버전으로 본다 (초)
INTERLUDE_S = 8.0          # 줄 시작이 이만큼 떨어져 있으면 사이에 간주가 있을 수 있다고 본다 (초)
SWITCH_COST = 4.0          # 간주에서 이동량을 바꾸려면 소절 시작에 맞는 줄이 이만큼은 늘어야 한다
SNAP_S = 0.5               # 줄 시작을 옮기는 범위 (초)
# 신뢰도가 이보다 낮으면 경고한다. 실제 두 곡에서 맞는 가사는 6.7과 7.7, 줄 간격을 섞은
# 틀린 가사 122개는 5.2 이하였다.
LOW_CONFIDENCE = 6.0
# 단어 시각을 쓰는 기준. 가사 DB에 단어 시각이 있는 두 곡을 재 보니 하나는 0.4쯤이고, 하나는 0.1 남짓이었다(단어가 몇 초씩 어긋난 줄이 있다).
WORDS_FIT = 0.3
SURE_P = 0.25              # 정렬 모델이 가사 DB와 혼자 크게 다를 때, 글자 확률 평균이 이보다 높으면 모델을 믿는다
_TS = re.compile(r"\[(\d+):(\d+(?:\.\d+)?)\]")
_WORD_TS = re.compile(r"<(\d+):(\d+(?:\.\d+)?)>")


def clean_title(title: str) -> str:
    """영상 제목에서 검색에 방해되는 꾸밈말을 뗀다."""
    t = re.sub(r"[\[\(【（「『<].*?[\]\)】）」』>]", " ", title)
    t = re.sub(r"(?i)\b(official|audio|video|music|lyrics?|m/?v|hd|4k|live)\b|가사|뮤직비디오", " ", t)
    t = re.sub(r"[-–—_|/:]+", " ", t)
    return re.sub(r"\s+", " ", t).strip()


class Entry(NamedTuple):
    """가사 DB의 한 줄. t는 DB 시각이고, 빈 줄(text가 "")은 앞줄이 끝나는 표시다."""
    t: float
    text: str
    words: tuple = ()   # 단어 단위 LRC일 때: ((초, 그 단어가 시작하는 글자 위치), ...)


def parse_lrc(text: str) -> list[Entry]:
    """LRC -> 줄 목록. 줄 안에 단어 시각 <분:초>이 있으면(Enhanced LRC) 함께 읽는다."""
    out = []
    for raw in text.splitlines():
        stamps = list(_TS.finditer(raw))
        if not stamps:
            continue
        body, words, pos = "", [], stamps[-1].end()
        for m in _WORD_TS.finditer(raw, pos):
            body += raw[pos:m.start()]
            words.append((_seconds(m), body))
            pos = m.end()
        body += raw[pos:]
        lead = len(body) - len(body.lstrip())
        body = body.strip()
        # 단어 앞 공백까지 센 자리. 줄 끝에 붙는 시각은 글자가 없으므로 버린다
        at = [(t, max(0, len(b) - lead)) for t, b in words]
        first = _seconds(stamps[0])
        for m in stamps:   # 같은 가사가 여러 번 나오는 줄이면 단어 시각도 함께 옮긴다
            t = _seconds(m)
            out.append(Entry(t, body, tuple((round(w + t - first, 3), k) for w, k in at if k < len(body))))
    out.sort(key=lambda e: e.t)
    return out


def with_words(entries: list[Entry], lyricsfile: str | None) -> list[Entry]:
    """LRCLIB 응답의 lyricsfile(YAML)에 있는 단어 시각을 붙인다.

    LRC와 줄 나눔이나 문장부호가 다를 때가 많아서, 줄이 아니라 이어진 단어들로 짝짓는다.
    """
    import yaml
    plain = lambda w: re.sub(r"\W", "", w).lower()
    try:
        src = (yaml.safe_load(lyricsfile or "") or {}).get("lines") or []
        flat = [(w["start_ms"] / 1000, plain(w["text"])) for l in src for w in l.get("words") or []]
    except (yaml.YAMLError, AttributeError, KeyError, TypeError):
        return entries   # 형식이 바뀌었으면 줄 단위로만 쓴다
    flat = [(t, w) for t, w in flat if w]
    names = [w for _, w in flat]
    out = []
    for e in entries:
        spans = [(plain(m.group()), m.start()) for m in re.finditer(r"\S+", e.text)]
        spans = [(w, k) for w, k in spans if w]
        want = [w for w, _ in spans]
        # 후렴처럼 같은 줄이 되풀이되므로 시각이 가까운 것만
        hits = [i for i in range(len(flat) - len(want) + 1)
                if want and abs(flat[i][0] - e.t) <= 1.5 and names[i:i + len(want)] == want]
        if hits and not e.words:
            i = min(hits, key=lambda i: abs(flat[i][0] - e.t))
            e = e._replace(words=tuple((flat[i + n][0], k) for n, (_, k) in enumerate(spans)))
        out.append(e)
    return out


def _seconds(m: re.Match) -> float:
    return int(m.group(1)) * 60 + float(m.group(2))


def count_syllables(text: str) -> int:
    """player/lyrics.js의 syllableStarts와 같은 규칙: 한글은 글자, 영어는 모음 덩어리(근사)."""
    n = len(re.findall(r"[가-힣]", text))
    for w in re.findall(r"[A-Za-z']+", text):
        silent = re.search(r"([^aeiouy]e|[^aeiouysxzcgh]es|[^aeiouytd]ed)$", w, re.I) \
            and not re.search(r"[^aeiouy]le$", w, re.I)
        vowels = len(re.findall(r"[aeiouy]+", w, re.I))
        n += max(1, vowels - 1 if silent and vowels > 1 else vowels)
    return n


# ---------------------------------------------------------------- 후보 찾기

def search(query: str, duration: float) -> list[dict]:
    """타이밍 가사가 있고 곡 길이가 비슷한 후보들."""
    url = f"{API}?{urllib.parse.urlencode({'q': query})}"
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=15) as r:
        results = json.load(r)
    return [c for c in results if c.get("syncedLyrics")
            and abs((c.get("duration") or 0) - duration) <= MAX_DURATION_DIFF]


def name_match(query: str, cand: dict) -> float:
    """후보의 가수·제목 단어 중 검색어에도 있는 비율 (0~1)."""
    words = re.findall(r"\w+", f"{cand.get('artistName') or ''} {cand.get('trackName') or ''}".lower())
    q = query.lower()
    return sum(w in q for w in words) / len(words) if words else 0.0


def choose(cands: list[dict], query: str, chart: dict) -> dict | None:
    """노래와 싱크가 가장 잘 맞는 후보. 싱크가 비슷하면 이름과 곡 길이가 가까운 것."""
    best, best_score = None, -1e9
    for c in cands:
        entries = parse_lrc(c["syncedLyrics"])
        if not any(e.text for e in entries):
            continue
        sync = fit_offsets(entries, chart["notes"])[1]
        s = sync + name_match(query, c) - 0.05 * abs(c["duration"] - chart["duration"])
        if s > best_score:
            best, best_score = c, s
    return best


# ---------------------------------------------------------------- 시각 맞추기

def phrase_starts(notes: list[dict], rest: float = 0.4) -> np.ndarray:
    """rest초 이상 쉰 뒤에 나오는 음 = 소절이 시작되는 지점."""
    out, prev_end = [], -10.0
    for n in notes:
        if n["t"] - prev_end >= rest:
            out.append(n["t"])
        prev_end = n["t"] + n["d"]
    return np.array(out)


def _distance(t: np.ndarray, marks: np.ndarray) -> np.ndarray:
    """t마다 가장 가까운 mark까지의 거리."""
    i = np.searchsorted(marks, t)
    left = np.where(i > 0, np.abs(t - marks[np.maximum(i - 1, 0)]), np.inf)
    right = np.where(i < len(marks), np.abs(t - marks[np.minimum(i, len(marks) - 1)]), np.inf)
    return np.minimum(left, right)


def fit_offsets(entries: list[Entry], notes: list[dict], center: float = 0.0,
                search_s: float = 8.0) -> tuple[list[float], float]:
    """줄마다의 시간 이동량과 신뢰도.

    같은 곡이라도 영상마다 앞 여백이 달라서 가사 DB 시각과 어긋난다. 줄 시작이 소절 시작에
    가장 많이 맞는 이동량을 고른다. 간주 길이가 다른 영상도 있으므로 간주에서는 이동량이
    바뀔 수 있게 하되, 여러 줄이 함께 좋아질 때만 바꾼다(SWITCH_COST).
    신뢰도는 고른 이동량이 다른 이동량들보다 얼마나 두드러지는지(표준편차의 몇 배)다. 맞은 줄의
    비율로 재면 쉬지 않고 이어 부르는 곡은 가사가 맞아도 틀린 가사와 구별되지 않는다.
    """
    lines = [e for e in entries if e.text]
    marks = phrase_starts(notes)
    if not lines or not len(marks):
        return [center] * len(lines), 0.0
    starts = np.array([e.t for e in lines])
    around = np.arange(-8.0, 8.0 + 1e-9, 0.02)   # 신뢰도를 재려고 넓게 본다
    offs = center + around
    whole = np.exp(-(_distance(starts[:, None] + offs[None, :], marks) / 0.1) ** 2)
    keep = np.abs(around) <= search_s + 1e-9
    offs, fit = offs[keep], whole[:, keep]
    prefer = 0.002 * np.abs(offs - center)   # 비슷하면 덜 옮긴다

    score = fit[0] - prefer
    back = []
    for i in range(1, len(lines)):
        stay = np.arange(len(offs))
        if starts[i] - starts[i - 1] >= INTERLUDE_S:
            k = int(score.argmax())
            jump = score[k] - SWITCH_COST > score
            stay = np.where(jump, k, stay)
            score = np.where(jump, score[k] - SWITCH_COST, score)
        back.append(stay)
        score = score + fit[i] - prefer
    k = int(score.argmax())
    path = [k]
    for stay in reversed(back):
        k = int(stay[k])
        path.append(k)
    path.reverse()
    flat = whole.sum(0)
    sharp = (score.max() - flat.mean()) / flat.std() if flat.std() > 0 else 0.0
    return [round(float(offs[k]), 2) for k in path], round(float(sharp), 1)


def snap_lines(times: list[float], notes: list[dict], onsets: list[float]) -> list[float]:
    """줄 시작을 ±0.5초 안의 음절 시작점에 붙인다. 순서는 유지한다.

    쉬었다가 시작하는 음절을 먼저 고르고, 그런 곳이 없으면 가까운 음절을 고른다.
    근처에 음절이 없으면 원래 시각에 둔다. (다음 줄까지의 음절 수가 가사와 맞는지도 넣어 봤지만
    실제 두 곡에서 나아지지 않아 뺐다.)
    """
    if not times or not onsets:
        return list(times)
    marks = np.array(sorted(onsets))
    ends = np.array([n["t"] + n["d"] for n in notes])
    starts = np.array([n["t"] for n in notes])

    def rest_before(t: float) -> float:
        i = int(np.searchsorted(starts, t + 0.03)) - 1   # t에서 시작하거나 t를 품은 노트
        if i < 0 or starts[i] < t - 0.03:
            return 0.0
        return t - ends[i - 1] if i else 10.0

    cands = []
    for t in times:
        near = marks[np.abs(marks - t) <= SNAP_S]
        # 붙이지 않는 것도 후보에 둔다: 근처 음절이 다 앞뒤 줄 것일 수 있다
        cands.append([(float(o), abs(o - t) / 0.25 - 1.5 * min(1.0, max(0.0, rest_before(o)) / 0.4))
                      for o in near] + [(t, 1.5)])

    cost = [c for _, c in cands[0]]
    back = []
    for i in range(1, len(times)):
        new, prev = [], []
        for o, c in cands[i]:
            options = [pc if o > p + 0.1 else np.inf for (p, _), pc in zip(cands[i - 1], cost)]
            k = int(np.argmin(options))
            new.append(options[k] + c)
            prev.append(k)
        cost = new
        back.append(prev)
    if not np.isfinite(min(cost)):   # DB 시각이 0.1초 안에 겹쳐 있어 순서를 지킬 수 없는 경우
        return list(times)
    k = int(np.argmin(cost))
    path = [k]
    for prev in reversed(back):
        k = prev[k]
        path.append(k)
    return [cands[i][k][0] for i, k in enumerate(reversed(path))]


def words_fit(entries: list[Entry], offsets: list[float], onsets: list[float]) -> float:
    """단어 시각이 노래와 맞는 정도 (0 = 우연 수준, 1 = 모두 맞음).

    가사 DB의 단어 시각은 자동으로 만든 것이 많아 곡에 따라 몇 초씩 틀린다. 줄 시작은 맞는데
    단어만 틀린 곡도 있어서, 줄의 둘째 단어부터 음절 시작점과 비교한다.
    """
    lines = [e for e in entries if e.text]
    t = np.array([w + off for e, off in zip(lines, offsets) for w, _ in e.words[1:]])
    if len(t) < 40 or not len(onsets):
        return 0.0
    marks = np.array(sorted(onsets))   # 단어가 적으면 틀린 시각도 우연히 맞아 보여서 위에서 40개를 요구한다
    hits = [float(np.mean(_distance(t + d, marks) <= 0.07)) for d in np.arange(-4, 4.001, 0.02)]
    near = max(hits[195:206])   # 이동량은 줄 시작으로 정한 것이라 0.1초쯤 다를 수 있다
    chance = float(np.mean(hits))
    return round((near - chance) / (1 - chance), 2) if chance < 1 else 0.0


def snap_words(words: tuple, offset: float, start: float, end: float, onsets: list[float]) -> list:
    """단어 시각을 0.15초 안의 음절 시작점에 붙인다. 첫 단어는 줄 시작이다."""
    out = [[round(start, 2), words[0][1]]]
    for w, at in words[1:]:
        t = w + offset
        near = min(onsets, key=lambda o: abs(o - t), default=t)
        t = near if abs(near - t) <= 0.15 else t
        if out[-1][0] + 0.05 < t < end:   # 앞 단어와 겹치면 앞 단어에 이어서 배정한다
            out.append([round(t, 2), at])
    return out


def line_end(t: float, nxt: float, count: int, notes: list[dict], onsets: list[float]) -> float:
    """줄의 마지막 음이 끝나는 곳. 가사만큼 부른 뒤 길게 쉬었다 나오는 소리(애드리브)는 넣지 않는다."""
    end = None
    for n in notes:
        if n["t"] < t - 0.05:
            continue
        if n["t"] >= nxt - 0.05:
            break
        rest = n["t"] - end if end is not None else 0.0
        if rest >= 2.5:   # 한 줄 안에서 이만큼 쉬지는 않는다. 줄 뒷부분의 노트를 못 찾았거나 애드리브다
            break
        if rest >= 0.3:
            # 음절 시작은 놓치기도 하고 더 잡기도 하므로, 쉼이 길면 가사의 60%만 불렀어도 끝난 것으로,
            # 짧으면 가사보다 확실히 많이 불렀을 때만 끝난 것으로 본다
            sung = sum(t - 0.05 <= o < n["t"] - 0.02 for o in onsets)
            if sung >= (0.6 if rest >= 1.0 else 1.3) * count:
                break
        end = n["t"] + n["d"]
    if end is None:
        return min(nxt, t + 6.0)
    # 노트를 일부만 찾은 줄이 번쩍 지나가지 않게, 음절마다 0.2초는 준다
    return min(nxt, max(end + 0.2, t + 0.2 * count))


def trust_aligned(starts: list[float], aligned: list[dict | None], manual: bool) -> list[bool]:
    """줄마다 정렬 모델(align.py)의 시각을 쓸지.

    가사 DB와 모델은 서로 모르는 채로 시각을 낸다. 절반 넘는 줄에서 둘이 맞으면 가사와 노래가 맞는
    것이므로 더 세밀한 모델을 쓴다. 1초 넘게 다른 줄은 둘 중 하나가 틀린 것이다: 모델은 코러스가
    겹친 줄에서 가끔 한 줄씩 틀리고, 가사 DB는 어느 지점부터 이어서 틀린다.
    """
    gap = [a["at"][0][0] - t if a else None for a, t in zip(aligned, starts)]
    known = [abs(g) for g in gap if g is not None]
    if not known or sum(g <= 0.5 for g in known) < 0.5 * len(known):
        return [False] * len(starts)
    use = []
    for i, g in enumerate(gap):
        if g is None or abs(g) <= 1.0:
            use.append(g is not None)
            continue
        near = [gap[j] for j in (i - 1, i + 1) if 0 <= j < len(gap) and gap[j] is not None]
        together = any(abs(x) > 1.0 and (x > 0) == (g > 0) for x in near)
        use.append(not manual and (together or aligned[i]["p"] >= SURE_P))
    # 섞어 쓰다 앞뒤가 뒤바뀐 곳은 모델을 따른다. 모델의 시각끼리는 늘 순서가 맞는다
    if not manual:
        for _ in use:
            t = [a["at"][0][0] if u else x for a, u, x in zip(aligned, use, starts)]
            bad = next((j for i in range(1, len(t)) if t[i] <= t[i - 1] + 0.1
                        for j in (i, i - 1) if not use[j] and aligned[j]), None)
            if bad is None:
                break
            use[bad] = True
    return use


def snap_anchors(at: list, onsets: list[float]) -> list:
    """글자 시각을 0.15초 안의 음절 시작점에 붙인다.

    모델은 어느 글자인지는 알지만 시각이 20ms 칸이고 조금씩 흔들린다. 음절 시작점은 그 반대다.
    """
    out = []
    for t, k in at:
        near = min(onsets, key=lambda o: abs(o - t), default=t)
        for x in (near if abs(near - t) <= 0.15 else t, t):
            if not out or x > out[-1][0] + 0.04:
                out.append([round(x, 2), k])
                break
    return out


def sung_end(last: float, nxt: float, notes: list[dict]) -> float:
    """마지막 글자의 소리가 이어지다 끝나는 곳."""
    end = last + 0.3
    for n in notes:
        if n["t"] + n["d"] <= last or n["t"] >= nxt - 0.05:
            continue
        if n["t"] > end + 0.05:
            break
        end = max(end, n["t"] + n["d"])
    return min(nxt, end + 0.2)


def build_lines(entries: list[Entry], offsets: list[float], notes: list[dict], onsets: list[float],
                aligned: list[dict | None] | None = None, manual: bool = False) -> list[dict]:
    """화면에 띄울 줄: 시작(t), 끝(e), 가사, 있으면 단어(한글은 글자) 시각 words."""
    idx = [i for i, e in enumerate(entries) if e.text]
    raw = [entries[i].t + off for i, off in zip(idx, offsets)]
    starts = snap_lines(raw, notes, onsets)
    use_words = words_fit(entries, offsets, onsets) >= WORDS_FIT
    aligned = aligned or [None] * len(idx)
    use = trust_aligned(starts, aligned, manual)
    marks = [snap_anchors(a["at"], onsets) if u else None for a, u in zip(aligned, use)]
    starts = [m[0][0] if m else t for m, t in zip(marks, starts)]
    lines = []
    for k, i in enumerate(idx):
        t = starts[k]
        nxt = starts[k + 1] if k + 1 < len(idx) else t + 8.0
        if marks[k]:
            e = sung_end(aligned[k]["last"], nxt, notes)
            line = {"t": round(t, 2), "e": round(max(e, t + 0.5), 2), "text": entries[i].text}
            line["words"] = [[t, 0], *marks[k][1:]]   # 첫 글자를 못 읽었어도 줄 처음부터
            lines.append(line)
            continue
        if i + 1 < len(entries) and not entries[i + 1].text:   # 빈 줄 = 여기서 줄이 끝난다
            nxt = min(nxt, max(t + 0.5, entries[i + 1].t + offsets[k]))
        e = line_end(t, nxt, count_syllables(entries[i].text), notes, onsets)
        line = {"t": round(t, 2), "e": round(max(e, t + 0.5), 2), "text": entries[i].text}
        if use_words and len(entries[i].words) > 1:
            line["words"] = snap_words(entries[i].words, offsets[k], t, line["e"], onsets)
        lines.append(line)
    return lines


def place(ly: dict, chart: dict, offset: float | None = None) -> None:
    """ly["source_lines"](가사 DB 시각)를 노래에 맞춰 ly["lines"]를 만든다.

    DB 시각을 함께 남겨 두므로 노트를 다시 만들었을 때 처음부터 다시 맞출 수 있다(renote.py).
    offset을 주면 사람이 정한 값으로 보고, 다음에도 자동으로 바꾸지 않는다.
    """
    entries = [Entry(e[0], e[1], tuple(map(tuple, e[2])) if len(e) > 2 else ())
               for e in ly["source_lines"]]
    if offset is not None:
        ly["manual"] = True
        ly["offset"] = offset
    n = sum(bool(e.text) for e in entries)
    if ly.get("manual"):
        offsets = [ly["offset"]] * n
        # 신뢰도는 정해 준 이동량에서 잰다
        ly["confidence"] = fit_offsets(entries, chart["notes"], ly["offset"], 0.0)[1]
    else:
        offsets, ly["confidence"] = fit_offsets(entries, chart["notes"])
        ly["offset"] = offsets[0] if offsets else 0.0
    ly.pop("offsets", None)
    if len(set(offsets)) > 1:   # 중간에 이동량이 바뀐 곡: 몇 번째 줄부터 얼마
        ly["offsets"] = [[i, o] for i, o in enumerate(offsets) if i == 0 or o != offsets[i - 1]]
    ly["lines"] = build_lines(entries, offsets, chart["notes"],
                              chart.get("onsets") or [x["t"] for x in chart["notes"]],
                              ly.get("aligned"), bool(ly.get("manual")))


def add_alignment(chart: dict, vocals: Path) -> str:
    """정렬 모델로 글자 시각을 재서 가사에 반영한다. 기록에 남길 말을 돌려준다.

    잰 값은 노트와 무관하므로 chart에 그대로 남겨, renote.py가 모델을 다시 돌리지 않게 한다.
    """
    import align
    ly = chart["lyrics"]
    texts = [e[1] for e in ly["source_lines"] if e[1]]
    try:
        got = align.align(vocals, texts)
    except (OSError, ImportError) as e:   # 모델을 못 받아도 줄 단위 가사는 쓸 수 있다
        return f"글자 시각 못 잼 (정렬 모델을 쓸 수 없음: {e})"
    if got is None:
        return "글자 시각 없음 (한국어와 영어 가사만 잴 수 있음)"
    ly["aligned"] = got
    place(ly, chart)
    used = sum(bool(a) and "words" in l for a, l in zip(got, ly["lines"]))
    return f"글자 시각 {used}/{len(texts)}줄"


def replace_lines(chart: dict) -> None:
    """노트가 바뀐 뒤 가사를 다시 맞춘다."""
    ly = chart["lyrics"]
    if "source_lines" not in ly:   # 예전 차트: 줄 시각이 DB 시각 + 이동량이었다
        off = ly.get("offset") or 0.0
        src = []
        for l in ly["lines"]:
            src.append([round(l["t"] - off, 2), l["text"]])
            if "stop" in l:
                src.append([round(l["stop"] - off, 2), ""])
        ly["source_lines"] = src
    place(ly, chart)


def attach(chart: dict, query: str | None = None, lrc_text: str | None = None,
           offset: float | None = None) -> dict | None:
    """chart에 lyrics를 넣는다. 못 찾으면 None."""
    meta, hit = {"source": "file"}, None
    if lrc_text is None:
        q = query or clean_title(chart.get("title") or "")
        if not q:
            return None
        hit = choose(search(q, chart["duration"]), q, chart)
        if hit is None:
            return None
        lrc_text = hit["syncedLyrics"]
        meta = {"source": "lrclib", "id": hit["id"],
                "artist": hit.get("artistName"), "track": hit.get("trackName")}
    entries = with_words(parse_lrc(lrc_text), hit.get("lyricsfile") if hit else None)
    if not any(e.text for e in entries):
        return None
    chart["lyrics"] = {**meta, "source_lines": [
        [e.t, e.text, [list(w) for w in e.words]] if e.words else [e.t, e.text] for e in entries]}
    place(chart["lyrics"], chart, offset)
    return chart["lyrics"]


def describe(ly: dict) -> str:
    """변환 기록에 남길 한 줄. 싱크가 미덥지 않으면 알려 준다."""
    msg = f"가사 {len(ly['lines'])}줄, 싱크 이동 {ly['offset']:+.2f}초"
    if ly.get("offsets"):
        msg += f" (중간에 {len(ly['offsets']) - 1}번 바뀜)"
    if ly["confidence"] < LOW_CONFIDENCE:
        msg += (f"\n  주의: 가사가 이 노래와 맞지 않을 수 있습니다 (신뢰도 {ly['confidence']}, 기준 {LOW_CONFIDENCE}). "
                "화면에서 확인하고, 틀리면 --query, --offset, --file 로 다시 붙이세요.")
    return msg


def main() -> int:
    ap = argparse.ArgumentParser(description="곡 폴더의 chart.json에 타이밍 가사를 붙인다")
    ap.add_argument("song", help="곡 폴더 (songs/<곡이름>)")
    ap.add_argument("--query", help="검색어 (기본: 곡 제목에서 자동 생성)")
    ap.add_argument("--file", help="직접 가진 LRC 파일")
    ap.add_argument("--no-align", action="store_true", help="정렬 모델로 글자 시각을 재지 않음")
    ap.add_argument("--offset", type=float, help="가사를 이만큼(초) 늦춘다. 생략하면 자동 싱크")
    args = ap.parse_args()

    path = Path(args.song) / "chart.json"
    if not path.is_file():
        print(f"chart.json이 없습니다: {path}", file=sys.stderr)
        return 1
    chart = json.loads(path.read_text(encoding="utf-8"))
    lrc = Path(args.file).read_text(encoding="utf-8") if args.file else None
    try:
        ly = attach(chart, args.query, lrc, args.offset)
    except OSError as e:
        print(f"가사 검색 실패: {e}", file=sys.stderr)
        return 1
    if ly is None:
        q = args.query or clean_title(chart.get("title") or "")
        print(f"타이밍 가사를 찾지 못했습니다 (검색어: {q!r}). "
              "--query \"가수 제목\" 으로 다시 시도하거나 --file 로 LRC 파일을 지정하세요.",
              file=sys.stderr)
        return 1
    timing = ""
    if not args.no_align:
        print("글자 시각 재는 중 (1~2분, 처음에는 모델도 받음)...")
        timing = "\n  " + add_alignment(chart, path.parent / "vocals.ogg")
    path.write_text(json.dumps(chart, ensure_ascii=False), encoding="utf-8")
    who = f"{ly.get('artist')} - {ly.get('track')}" if ly["source"] == "lrclib" else args.file
    print(f"{who}: {describe(ly)}{timing}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
