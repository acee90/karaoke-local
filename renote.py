#!/usr/bin/env python3
"""이미 변환한 곡의 노트를 저장된 피치 곡선에서 다시 만든다 (보컬 분리를 다시 하지 않음).

    uv run renote.py                 # songs/ 아래 모든 곡
    uv run renote.py songs/<곡폴더>   # 한 곡만
    uv run renote.py --no-music      # 박자/조성 규칙 없이 (비교용)
    uv run renote.py --pitch         # 저장해 둔 피치를 버리고 vocals.ogg에서 다시 뽑음 (곡당 3~4분)

노트 묶는 방식(convert.py의 segment_notes)을 고친 뒤 기존 곡에 반영할 때 쓴다.
"""
from __future__ import annotations

import json
import os
import sys
from pathlib import Path

import numpy as np

import convert
import lyrics


def renote(song_dir: Path, repitch: bool = False, ask_missing: bool = True,
           music: bool = True) -> None:
    path = song_dir / "chart.json"
    chart = json.loads(path.read_text(encoding="utf-8"))
    raw_path = song_dir / "cache" / "pitch_raw.npy"
    vocals = None
    if repitch or (not raw_path.is_file() and ask_missing):
        vocals = convert.load_audio(song_dir / "vocals.ogg")
        raw_path.parent.mkdir(exist_ok=True)
        np.save(raw_path, convert.crepe_pitch(vocals).astype(np.float32))
    reliable = None
    if raw_path.is_file():
        # 저장해 둔 피치에 '소리가 이어지는가' 판정만 다시 적용 (빠름)
        reliable = np.load(raw_path).astype(float)
        if vocals is None:
            vocals = convert.load_audio(song_dir / "vocals.ogg")
        f0 = convert.voiced_pitch(reliable, convert.frame_db(vocals, len(reliable)))
        chart["f0"]["midi"] = [None if np.isnan(v) else round(float(v), 2) for v in f0]
    f0 = np.array([np.nan if v is None else v for v in chart["f0"]["midi"]], dtype=float)
    before = len(chart["notes"])
    notes = convert.segment_notes(f0, reliable=reliable)
    if "tempo" not in chart:
        chart["tempo"] = convert.detect_beats(convert.load_audio(song_dir / "instrumental.ogg"))
    raw_count = len(notes)
    if music:
        notes = convert.apply_music_rules(notes, chart["tempo"], convert.detect_key(notes))
    chart["notes"] = notes
    chart["key"] = convert.detect_key(notes)
    chart["range"] = convert.vocal_range(notes)
    ly = chart.get("lyrics")
    if ly:   # 줄이 끝나는 시각은 노트에서 정하므로 다시 계산
        entries = [(l["t"], l["text"]) for l in ly["lines"]]
        ly["lines"] = lyrics.build_lines(entries, notes, 0.0)
    path.write_text(json.dumps(chart, ensure_ascii=False), encoding="utf-8")
    bpm = (chart.get("tempo") or {}).get("bpm")
    print(f"{chart.get('title')}: 노트 {before} -> {len(notes)}개 "
          f"(음악 규칙 적용 전 {raw_count}개, BPM {bpm})")


def main() -> int:
    flags = {"--pitch", "--no-music"}
    args = [a for a in sys.argv[1:] if a not in flags]
    repitch = "--pitch" in sys.argv[1:]
    music = "--no-music" not in sys.argv[1:]
    dirs = [Path(a) for a in args] or sorted(
        d for d in Path(os.environ.get("KARAOKE_SONGS") or "songs").iterdir()
        if (d / "chart.json").is_file())
    for d in dirs:
        renote(d, repitch, music=music)
    return 0


if __name__ == "__main__":
    sys.exit(main())
