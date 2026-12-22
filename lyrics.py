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

import numpy as np

API = "https://lrclib.net/api/search"
UA = "karaoke-local/0.1"
MAX_DURATION_DIFF = 15.0   # 곡 길이가 이보다 다르면 다른 버전으로 본다 (초)
_TS = re.compile(r"\[(\d+):(\d+(?:\.\d+)?)\]")


def clean_title(title: str) -> str:
    """영상 제목에서 검색에 방해되는 꾸밈말을 뗀다."""
    t = re.sub(r"[\[\(【（「『<].*?[\]\)】）」』>]", " ", title)
    t = re.sub(r"(?i)\b(official|audio|video|music|lyrics?|m/?v|hd|4k|live)\b|가사|뮤직비디오", " ", t)
    t = re.sub(r"[-–—_|/:]+", " ", t)
    return re.sub(r"\s+", " ", t).strip()


def parse_lrc(text: str) -> list[tuple[float, str]]:
    """LRC -> [(초, 가사)]. 빈 가사 줄도 줄 끝 표시로 남긴다."""
    out = []
    for raw in text.splitlines():
        stamps = list(_TS.finditer(raw))
        if not stamps:
            continue
        body = raw[stamps[-1].end():].strip()
        for m in stamps:
            out.append((int(m.group(1)) * 60 + float(m.group(2)), body))
    out.sort(key=lambda x: x[0])
    return out


def search(query: str, duration: float) -> dict | None:
    """타이밍 가사가 있고 곡 길이가 가장 가까운 후보."""
    url = f"{API}?{urllib.parse.urlencode({'q': query})}"
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=15) as r:
        results = json.load(r)
    cands = [c for c in results if c.get("syncedLyrics")
             and abs((c.get("duration") or 0) - duration) <= MAX_DURATION_DIFF]
    if not cands:
        return None
    return min(cands, key=lambda c: abs(c["duration"] - duration))


def auto_offset(starts: list[float], notes: list[dict], search_s: float = 8.0) -> float:
    """가사 줄 시작이 '쉬었다가 노래가 다시 시작되는 지점'에 가장 잘 맞는 시간 이동량.

    같은 곡이라도 영상마다 앞 여백이 달라서 가사 DB 타이밍과 어긋날 수 있다.
    """
    # 0.4초 이상 쉰 뒤에 나오는 음 = 소절이 시작되는 지점
    onsets, prev_end = [], -10.0
    for n in notes:
        if n["t"] - prev_end >= 0.4:
            onsets.append(n["t"])
        prev_end = n["t"] + n["d"]
    if not onsets or not starts:
        return 0.0
    onsets_a, starts_a = np.array(onsets), np.array(starts)

    best, best_score = 0.0, -1e9
    for off in np.arange(-search_s, search_s + 1e-9, 0.01):
        t = starts_a + off
        i = np.clip(np.searchsorted(onsets_a, t), 1, len(onsets_a) - 1)
        d = np.minimum(np.abs(t - onsets_a[i - 1]), np.abs(t - onsets_a[i]))
        s = float(np.exp(-(d / 0.15) ** 2).sum()) - 0.01 * abs(off) * len(starts)
        if s > best_score:
            best, best_score = float(off), s
    return round(best, 2)


def build_lines(entries: list[tuple[float, str]], notes: list[dict], offset: float) -> list[dict]:
    """줄마다 시작(t)과 끝(e). 끝은 그 줄 마지막 음이 끝나는 곳.

    LRC의 빈 줄(줄 끝 표시)은 앞줄의 stop으로 남긴다. 노트를 다시 만들 때 필요하다.
    """
    lines = []
    for i, (t, text) in enumerate(entries):
        if not text:
            continue
        t += offset
        nxt = entries[i + 1][0] + offset if i + 1 < len(entries) else t + 8.0
        ends = [n["t"] + n["d"] for n in notes if t - 0.15 <= n["t"] < nxt - 0.05]
        e = min(nxt, max(ends) + 0.2) if ends else min(nxt, t + 6.0)
        line = {"t": round(t, 2), "e": round(max(e, t + 0.5), 2), "text": text}
        if i + 1 < len(entries) and not entries[i + 1][1]:
            line["stop"] = round(nxt, 2)
        lines.append(line)
    return lines


def lines_to_entries(lines: list[dict]) -> list[tuple[float, str]]:
    """build_lines의 역: 저장된 줄 -> [(초, 가사)]. stop은 빈 줄로 되돌린다."""
    entries = []
    for l in lines:
        entries.append((l["t"], l["text"]))
        if "stop" in l:
            entries.append((l["stop"], ""))
    return entries


def attach(chart: dict, query: str | None = None, lrc_text: str | None = None,
           offset: float | None = None) -> dict | None:
    """chart에 lyrics를 넣는다. 못 찾으면 None."""
    meta = {"source": "file"}
    if lrc_text is None:
        q = query or clean_title(chart.get("title") or "")
        if not q:
            return None
        hit = search(q, chart["duration"])
        if hit is None:
            return None
        lrc_text = hit["syncedLyrics"]
        meta = {"source": "lrclib", "id": hit["id"],
                "artist": hit.get("artistName"), "track": hit.get("trackName")}
    entries = parse_lrc(lrc_text)
    if not any(text for _, text in entries):
        return None
    if offset is None:
        offset = auto_offset([t for t, text in entries if text], chart["notes"])
    chart["lyrics"] = {**meta, "offset": offset,
                       "lines": build_lines(entries, chart["notes"], offset)}
    return chart["lyrics"]


def main() -> int:
    ap = argparse.ArgumentParser(description="곡 폴더의 chart.json에 타이밍 가사를 붙인다")
    ap.add_argument("song", help="곡 폴더 (songs/<곡이름>)")
    ap.add_argument("--query", help="검색어 (기본: 곡 제목에서 자동 생성)")
    ap.add_argument("--file", help="직접 가진 LRC 파일")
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
    path.write_text(json.dumps(chart, ensure_ascii=False), encoding="utf-8")
    who = f"{ly.get('artist')} - {ly.get('track')}" if ly["source"] == "lrclib" else args.file
    print(f"가사 {len(ly['lines'])}줄 ({who}), 싱크 이동 {ly['offset']:+.2f}초")
    return 0


if __name__ == "__main__":
    sys.exit(main())
