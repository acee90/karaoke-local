#!/usr/bin/env python3
"""영상/오디오 -> 노래방 곡 폴더 변환기 (개인용 로컬).

사용법:
    uv run convert.py <유튜브 URL 또는 로컬 파일> [--title 제목] [--out songs]

출력 (songs/<곡이름>/):
    instrumental.ogg  보컬 제거 반주
    vocals.ogg        분리된 보컬 (가이드용)
    chart.json        채점용 차트 (노트, 피치 곡선, 키, 음역, 타이밍 가사)
    video.mp4         영상 (--video 를 줬을 때만)
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import numpy as np

SR = 44100          # 분리/저장 샘플레이트
PITCH_SR = 16000    # 피치 추출 샘플레이트
HOP_S = 0.01        # 피치 프레임 간격 (10ms)

NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]


def log(msg: str) -> None:
    print(f"[convert] {msg}", flush=True)


# ---------------------------------------------------------------- 입출력

def download(url: str, workdir: Path, want_video: bool = False) -> tuple[Path, dict]:
    """yt-dlp로 오디오만(또는 720p 이하 mp4까지) 받는다."""
    import yt_dlp

    opts = {
        "format": ("bv*[height<=720][ext=mp4]+ba[ext=m4a]/b[height<=720]/b"
                   if want_video else "ba/b"),
        **({"merge_output_format": "mp4"} if want_video else {}),
        "outtmpl": str(workdir / "source.%(ext)s"),
        "noplaylist": True,
        "quiet": True,
        "no_warnings": True,
    }
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(url, download=True)
    files = sorted(workdir.glob("source.*"))
    if not files:
        raise RuntimeError("다운로드된 파일을 찾지 못했습니다.")
    meta = {
        "title": info.get("title"),
        "uploader": info.get("uploader"),
        "source": info.get("webpage_url", url),
    }
    return files[0], meta


def load_audio(path: Path, sr: int = SR) -> np.ndarray:
    """ffmpeg로 디코드 -> float32 (n, 2)."""
    cmd = ["ffmpeg", "-v", "error", "-i", str(path), "-vn",
           "-f", "f32le", "-ac", "2", "-ar", str(sr), "-"]
    raw = subprocess.run(cmd, capture_output=True, check=True).stdout
    audio = np.frombuffer(raw, dtype=np.float32).reshape(-1, 2)
    if len(audio) == 0:
        raise RuntimeError(f"오디오를 읽지 못했습니다: {path}")
    return audio


def save_audio(path: Path, audio: np.ndarray, sr: int = SR) -> None:
    """float32 (n, 2) -> Opus(ogg). 브라우저에서 샘플 단위로 정확히 디코드된다."""
    audio = np.clip(audio, -1.0, 1.0).astype(np.float32)
    cmd = ["ffmpeg", "-v", "error", "-y", "-f", "f32le", "-ac", "2", "-ar", str(sr),
           "-i", "-", "-c:a", "libopus", "-b:a", "160k", str(path)]
    subprocess.run(cmd, input=audio.tobytes(), check=True)


def extract_video(src: Path, dst: Path) -> bool:
    """영상 트랙만 복사한다. 영상이 없거나 mp4에 못 담는 코덱이면 False."""
    probe = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0",
         "-show_entries", "stream=codec_name,avg_frame_rate", "-of", "csv=p=0", str(src)],
        capture_output=True, text=True)
    line = probe.stdout.strip()
    if not line or line.split(",")[0] in ("mjpeg", "png"):  # 앨범 커버는 영상이 아님
        return False
    r = subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(src), "-an",
                        "-c:v", "copy", "-movflags", "+faststart", str(dst)])
    if r.returncode != 0:
        dst.unlink(missing_ok=True)
        return False
    return True


# ---------------------------------------------------------------- 보컬 분리

def separate(audio: np.ndarray, model_name: str = "htdemucs") -> tuple[np.ndarray, np.ndarray]:
    """(vocals, instrumental) 각 (n, 2)."""
    import torch
    from demucs.apply import apply_model
    from demucs.pretrained import get_model

    model = get_model(model_name)
    model.eval()
    wav = torch.from_numpy(audio.T.copy())           # (2, n)
    ref = wav.mean(0)
    mean, std = ref.mean(), ref.std() + 1e-8
    with torch.no_grad():
        out = apply_model(model, ((wav - mean) / std)[None], device="cpu",
                          shifts=0, split=True, overlap=0.25, progress=True)[0]
    out = out * std + mean                            # (stems, 2, n)
    vi = model.sources.index("vocals")
    vocals = out[vi]
    inst = out.sum(0) - vocals
    return vocals.T.numpy(), inst.T.numpy()


# ---------------------------------------------------------------- 피치 추출

def _mono16(vocals: np.ndarray, sr: int) -> np.ndarray:
    from scipy.signal import resample_poly

    mono = vocals.mean(axis=1) if vocals.ndim == 2 else vocals
    g = np.gcd(sr, PITCH_SR)
    return resample_poly(mono, PITCH_SR // g, sr // g).astype(np.float32)


def active_spans(db: np.ndarray, pad_s: float = 0.1) -> list[tuple[int, int]]:
    """보컬 소리가 나는 구간 [(시작, 끝) 프레임]. 앞뒤에 pad_s씩 여유를 두고, 닿으면 합친다."""
    act = vocal_activity(db)
    pad = int(round(pad_s / HOP_S))
    edges = np.flatnonzero(np.diff(np.concatenate([[0], act.astype(int), [0]])))
    spans: list[tuple[int, int]] = []
    for s, e in zip(edges[::2], edges[1::2]):
        s, e = max(0, int(s) - pad), min(len(act), int(e) + pad)
        if spans and s <= spans[-1][1]:
            spans[-1] = (spans[-1][0], e)
        else:
            spans.append((s, e))
    return spans


def crepe_session(model: str):
    """CREPE를 ONNX Runtime으로 옮긴 것. 결과는 torch와 같고 CPU에서 두 배쯤 빠르다."""
    import io

    import onnxruntime
    import torch
    import torchcrepe

    torchcrepe.load.model("cpu", model)
    buf = io.BytesIO()
    torch.onnx.export(torchcrepe.infer.model.eval(), torch.zeros(1, torchcrepe.WINDOW_SIZE), buf,
                      input_names=["x"], output_names=["y"], dynamic_axes={"x": {0: "n"}, "y": {0: "n"}})
    return onnxruntime.InferenceSession(buf.getvalue(), providers=["CPUExecutionProvider"])


def crepe_pitch(vocals: np.ndarray, sr: int = SR, model: str = "full",
                periodicity_min: float = 0.5) -> np.ndarray:
    """보컬 -> 10ms 간격 MIDI 음높이. 음이 뚜렷하지 않은 프레임은 NaN. (느린 단계)

    소리가 나는 구간만 본다. 노트 만들기는 그 밖의 음높이를 쓰지 않는다
    (voiced_pitch와 syllable_onsets가 vocal_activity로 거른다).
    """
    import torch
    import torchcrepe

    hop = int(PITCH_SR * HOP_S)
    audio = torch.from_numpy(_mono16(vocals, sr))[None]
    n = 1 + audio.shape[1] // hop
    midi = np.full(n, np.nan)
    spans = active_spans(frame_db(vocals, n, sr))
    if not spans:
        return midi
    session = crepe_session(model)
    with torch.inference_mode():
        for s, e in spans:
            # 조각의 양 끝에서도 분석 창이 실제 소리로 차도록 앞뒤 5칸(50ms)을 더 읽고 버린다
            a, b = max(0, s - 5), min(n, e + 5)
            part = audio[:, a * hop:(b - 1) * hop + 1]
            prob = [torch.from_numpy(session.run(None, {"x": x.numpy()})[0])
                    for x in torchcrepe.preprocess(part, PITCH_SR, hop, batch_size=256, device="cpu")]
            f0, per = torchcrepe.postprocess(
                torch.cat(prob).T[None], fmin=60.0, fmax=1100.0,
                decoder=torchcrepe.decode.viterbi, return_periodicity=True)
            per = torchcrepe.filter.median(per, 3)
            f0, per = f0[0].numpy(), per[0].numpy()
            got = 69 + 12 * np.log2(np.maximum(f0, 1e-6) / 440.0)
            got[per < periodicity_min] = np.nan
            midi[s:e] = got[s - a:e - a]
    return midi


def frame_db(vocals: np.ndarray, n: int, sr: int = SR) -> np.ndarray:
    """프레임(10ms)별 보컬 음량 (dBFS)."""
    mono16 = _mono16(vocals, sr)
    hop = int(PITCH_SR * HOP_S)
    pad = np.pad(mono16, (hop, hop * 2 + max(0, n * hop - len(mono16))))
    sq = np.concatenate([[0.0], np.cumsum(pad.astype(np.float64) ** 2)])
    i = np.arange(n) * hop
    return 10 * np.log10((sq[i + hop * 2] - sq[i]) / (hop * 2) + 1e-12)


def vocal_activity(db: np.ndarray, db_min: float = -45.0, tail_db: float = 18.0,
                   close_s: float = 0.06, open_s: float = 0.06) -> np.ndarray:
    """프레임마다 '보컬 소리가 나고 있는가'. 노트가 이어질지 끊길지는 이것으로 정한다.

    주변 2초에서 가장 큰 소리보다 tail_db 넘게 작으면 노래가 아니라 잔향/숨소리로 본다.
    상대 기준이라 원래 작게 부르는 구간은 그대로 남는다.
    """
    from scipy.ndimage import binary_closing, binary_opening, maximum_filter1d

    peak = maximum_filter1d(db, size=int(2.0 / HOP_S), mode="nearest")
    act = (db > db_min) & (db > peak - tail_db)
    act = np.pad(act, 20)   # 가장자리에서 닫기/열기가 어긋나지 않게
    act = binary_closing(act, np.ones(int(round(close_s / HOP_S)) + 1))   # 자음으로 잠깐 끊긴 곳 메움
    act = binary_opening(act, np.ones(int(round(open_s / HOP_S)) + 1))    # 토막 소리 제거
    return act[20:-20]


def voiced_pitch(reliable: np.ndarray, db: np.ndarray, max_hold: float = 0.15,
                 max_gap: float = 0.4) -> np.ndarray:
    """소리가 이어지는 동안은 음높이도 이어지게 한다.

    음이 뚜렷이 잡힌 프레임(reliable) 사이의 빈 곳(자음, 거친 소리)은 앞 음을 유지하다가
    다음 음이 잡히는 프레임에서 바꾼다. 직선으로 이으면 원곡에 없는 음을 지나고, 노트 시작이
    자음 길이의 절반쯤 앞당겨진다. 소리가 없는 곳의 음(잔향)은 버린다.
    """
    act = vocal_activity(db)
    out = np.full(len(reliable), np.nan)
    hold, gap = int(round(max_hold / HOP_S)), int(round(max_gap / HOP_S))
    edges = np.flatnonzero(np.diff(np.concatenate([[0], act.astype(int), [0]])))
    for s, e in zip(edges[::2], edges[1::2]):
        idx = s + np.flatnonzero(~np.isnan(reliable[s:e]))
        if len(idx) < 3:        # 음이 없는 소리(숨, ㅅ 소리)뿐인 구간
            continue
        x = np.arange(s, e)
        pos = np.searchsorted(idx, x)
        prev = idx[np.clip(np.searchsorted(idx, x, side="right") - 1, 0, len(idx) - 1)]
        y = reliable[prev].astype(float)
        # 음이 잡힌 곳에서 너무 먼 프레임은 잇지 않는다
        nxt = idx[np.clip(pos, 0, len(idx) - 1)]
        inside = (x >= idx[0]) & (x <= idx[-1])
        far_inside = inside & (nxt - prev > gap)
        before = x < idx[0]                       # 첫 자음은 아직 음이 아니다
        far_after = x - idx[-1] > hold
        y[far_inside | before | far_after] = np.nan
        out[s:e] = y
    return out


def extract_f0(vocals: np.ndarray, sr: int = SR, model: str = "full",
               raw_path: Path | None = None) -> np.ndarray:
    """보컬 -> 뚜렷이 잡힌 음높이. 10ms 간격 MIDI, 없는 곳은 NaN.

    raw_path를 주면 느린 단계의 결과를 저장해, 나중에 renote.py가 다시 쓸 수 있게 한다.
    """
    reliable = crepe_pitch(vocals, sr, model)
    if raw_path is not None:
        raw_path.parent.mkdir(parents=True, exist_ok=True)
        np.save(raw_path, reliable.astype(np.float32))
    return reliable


# ---------------------------------------------------------------- 노트화

def syllable_onsets(reliable: np.ndarray, db: np.ndarray, dip_db: float = 4.0,
                    voiced_dip_db: float = 4.0) -> np.ndarray:
    """음절이 시작되는(자음이 끝나고 모음이 울리는) 프레임 후보.

    같은 음이 이어지는 음절은 음높이로는 나눌 수 없으므로 소리로 찾는다:
    1) 음이 끊겼다 다시 잡힌 곳. 짧게 끊긴 곳은 음량도 패였을 때만 (목이 잠긴 소리와 구분)
    2) ㄴ, ㄹ, ㅁ처럼 음이 끊기지 않는 자음: 음량이 뚜렷이 패였다 돌아온 곳
    기준(dB)은 실제 두 곡에서 가사 줄마다 음절 수와 후보 수의 차이가 작은 값으로 골랐다.
    """
    from scipy.signal import find_peaks

    act = vocal_activity(db)
    ok = act & ~np.isnan(reliable)   # 잔향 끝에 새 음이 이어 붙어도 소리가 커지는 곳을 시작으로 본다
    n, near = len(ok), int(round(0.1 / HOP_S))
    edges = np.flatnonzero(np.diff(np.concatenate([[0], ok.astype(int), [0]])))
    starts, ends = edges[::2], edges[1::2]
    # 앞뒤가 모두 끊긴 토막(3프레임 미만)은 음절이 아니라 잡음으로 본다
    keep = ends - starts >= 3
    starts, ends = starts[keep], ends[keep]
    found = []
    for i, s in enumerate(starts):
        gap = s - ends[i - 1] if i else n
        if gap < 5:
            e = s - gap
            sides = min(db[max(0, e - near):e].max(), db[s:s + near].max())
            if gap < 2 or sides - db[max(0, e - 1):s + 1].min() < dip_db:
                continue
        found.append(int(s))
    dips, _ = find_peaks(-db, height=(None, 60), prominence=voiced_dip_db, wlen=2 * near + 1)
    for k in dips:
        if not ok[max(0, k - 2):k + 3].all():
            continue
        top = db[k:k + near].max()
        found.append(int(k + np.argmax(db[k:k + near] >= top - 3)))
    out: list[int] = []
    for f in sorted(found):
        if not out or f - out[-1] >= int(round(0.06 / HOP_S)):   # 이보다 촘촘한 음절은 없다
            out.append(f)
    return np.array(out, dtype=int)


def tuning_offset(pitch: np.ndarray) -> float:
    """곡 전체가 표준음(A=440)에서 벗어난 정도 (반음, -0.5~0.5). 반올림하기 전에 뺀다."""
    p = pitch[~np.isnan(pitch)]
    if not len(p):
        return 0.0
    z = np.exp(2j * np.pi * p).mean()
    # 음이 고르게 퍼져 있으면(미끄러지는 창법) 방향에 뜻이 없다
    return float(np.angle(z) / (2 * np.pi)) if abs(z) > 0.1 else 0.0


def _steady_cuts(m: np.ndarray, weight: np.ndarray, onset: np.ndarray, offset: float,
                 switch: float = 5.0, switch_onset: float = 1.5, cap: float = 2.0) -> list[int]:
    """음이 머무는 구간의 경계. 반음 눈금 위를 걷는 가장 싼 길을 찾는다 (비터비).

    비용은 눈금에서 벗어난 거리의 합 + 음을 바꿀 때마다 switch. 비브라토는 반 주기(약 90ms)
    동안 벗어났다 돌아오므로 두 번 바꾸는 값보다 싸서 한 음으로 남고, 반음이라도 머무르면
    잘린다. 음절이 시작되는 곳에서는 음이 바뀌기 쉬우므로 switch_onset만 받는다.
    """
    levels = np.arange(np.floor(m.min() - offset), np.ceil(m.max() - offset) + 1) + offset
    cost = np.minimum(np.abs(m[:, None] - levels[None, :]), cap) * weight[:, None]
    total = cost[0].copy()
    back = np.zeros(cost.shape, dtype=np.int32)
    stay = np.arange(len(levels))
    for i in range(1, len(m)):
        best = int(np.argmin(total))
        move = total[best] + (switch_onset if onset[i] else switch)
        moved = move < total
        back[i] = np.where(moved, best, stay)
        total = np.where(moved, move, total) + cost[i]
    path = np.empty(len(m), dtype=int)
    path[-1] = int(np.argmin(total))
    for i in range(len(m) - 1, 0, -1):
        path[i - 1] = back[i, path[i]]
    return [0, *(np.flatnonzero(np.diff(path)) + 1).tolist(), len(m)]


def sixteenth_s(tempo: dict | None) -> float | None:
    """16분음표 길이(초). 빠르기를 절반이나 두 배로 잡았을 때를 위해 범위를 둔다."""
    return float(np.clip(60.0 / tempo["bpm"] / 4, 0.09, 0.22)) if tempo else None


def _refine_boundaries(region: list[list], m: np.ndarray, reach: int = 12) -> None:
    """중심선으로 정한 경계는 몇 프레임 밀릴 수 있어, 실제 음높이가 바뀌는 지점으로 옮긴다."""
    for a, b in zip(region[:-1], region[1:]):
        lo = max(a[0] + 2, a[1] - reach)
        hi = min(b[1] - 2, a[1] + reach)
        if hi <= lo:
            continue
        x = m[lo:hi]
        closer_to_b = (np.abs(x - b[2]) < np.abs(x - a[2])).astype(int)
        # 경계를 j에 두면: 앞쪽에서 b에 가까운 프레임 + 뒤쪽에서 a에 가까운 프레임이 오류
        left = np.concatenate([[0], np.cumsum(closer_to_b)])
        right = np.concatenate([np.cumsum((1 - closer_to_b)[::-1])[::-1], [0]])
        j = lo + int(np.argmin(left + right))
        a[1] = b[0] = j
    for seg in region:
        seg[2] = float(np.median(m[seg[0]:seg[1]]))


def segment_notes(midi: np.ndarray, hop_s: float = HOP_S,
                  min_dur: float | None = None, bridge: float = 0.08,
                  merge_gap: float = 0.15, min_clear: float = 0.06,
                  reliable: np.ndarray | None = None, onsets: np.ndarray | None = None,
                  tempo: dict | None = None) -> list[dict]:
    """피치 곡선을 노트(시작, 길이, 음높이)로 자른다.

    사람 목소리는 한 음 안에서도 흔들리고(비브라토) 음 사이를 미끄러지므로,
    음이 머무는 구간으로 경계를 정하고, 너무 짧은 조각은 버리지 않고 이웃 음에 붙인다.
    onsets(음절 시작 프레임)는 경계를 정할 때 참고만 한다. 같은 음이 이어지는 음절은 여기서
    나누지 않는다: 노트는 채점용이고, 음절 시작은 chart.json의 onsets에 따로 남는다.
    """
    if min_dur is None:
        # 빠른 곡의 16분음표는 남기고, 그보다 짧은 꾸밈음은 붙인다
        min_dur = float(np.clip((sixteenth_s(tempo) or 0.2) * 0.6, 0.07, 0.12))
    m = np.asarray(midi, dtype=float).copy()
    voiced_idx = np.flatnonzero(~np.isnan(m))
    if len(voiced_idx) == 0:
        return []

    # 1) 자음/숨 때문에 잠깐 끊긴 곳은 이어 붙인다
    max_gap = int(round(bridge / hop_s))
    for a, b in zip(voiced_idx[:-1], voiced_idx[1:]):
        if 1 < b - a <= max_gap + 1 and abs(m[b] - m[a]) < 2:
            m[a:b] = m[a]

    # 2) 소리가 이어지는 구간마다 음이 머무는 구간을 찾아 자른다
    min_frames = int(round(min_dur / hop_s))
    clear_frames = int(round(min_clear / hop_s))

    def too_weak(seg: list) -> bool:
        """독립된 음으로 볼 수 없는 조각: 너무 짧거나, 원곡에서 음이 거의 잡히지 않은 곳.

        뒤의 것은 자음 구간을 앞뒤 음으로 이은 선일 뿐이라, 노트로 두면 원곡에 없는 음이 생긴다.
        """
        return seg[1] - seg[0] < min_frames or (
            reliable is not None
            and np.count_nonzero(~np.isnan(reliable[seg[0]:seg[1]])) < clear_frames)

    # 음이 뚜렷하지 않은 프레임은 앞 음을 유지한 값일 뿐이라 가볍게 본다
    weight = np.ones(len(m)) if reliable is None else np.where(np.isnan(reliable), 0.2, 1.0)
    is_onset = np.zeros(len(m), dtype=bool)
    if onsets is not None:
        is_onset[onsets] = True
    offset = tuning_offset(m if reliable is None else reliable)

    segs: list[list] = []                       # [시작 프레임, 끝 프레임(제외), 음높이]
    voiced = ~np.isnan(m)
    edges = np.flatnonzero(np.diff(np.concatenate([[0], voiced.astype(int), [0]])))
    for rs, re_ in zip(edges[::2], edges[1::2]):
        cuts = _steady_cuts(m[rs:re_], weight[rs:re_], is_onset[rs:re_], offset)
        region = []
        for a, b in zip(cuts[:-1], cuts[1:]):
            p = float(np.median(m[rs + a:rs + b]))
            # 두 눈금 사이에 걸친 음이 천천히 밀린 것은 한 음이다
            if region and abs(region[-1][2] - p) < 0.5:
                region[-1][1] = rs + b
                region[-1][2] = float(np.median(m[region[-1][0]:rs + b]))
            else:
                region.append([rs + a, rs + b, p])

        # 3) 약한 조각(음 사이를 미끄러지는 부분, 자음)은 음높이가 더 가까운 이웃에 붙인다
        while len(region) > 1:
            weak = [i for i in range(len(region)) if too_weak(region[i])]
            if not weak:
                break
            k = min(weak, key=lambda i: region[i][1] - region[i][0])
            left = region[k - 1] if k > 0 else None
            right = region[k + 1] if k + 1 < len(region) else None
            into_left = right is None or (
                left is not None and abs(left[2] - region[k][2]) <= abs(right[2] - region[k][2]))
            if into_left:
                left[1] = region[k][1]
            else:
                right[0] = region[k][0]
            del region[k]
        for seg in region:
            seg[2] = float(np.median(m[seg[0]:seg[1]]))
        _refine_boundaries(region, m)
        segs.extend(region)

    # 4) 같은 음이 짧은 쉼으로 갈라졌으면 하나로
    merged: list[list] = []
    for s, e, p in segs:
        if merged:
            ps, pe, pp = merged[-1]
            if (s - pe) * hop_s <= merge_gap and round(p - offset) == round(pp - offset):
                merged[-1] = [ps, e, float(np.nanmedian(m[ps:e]))]
                continue
        merged.append([s, e, p])

    notes = []
    for s, e, p in merged:
        dur = (e - s) * hop_s
        if dur >= min_dur:
            note = {"t": round(s * hop_s, 3), "d": round(dur, 3),
                    "midi": int(round(p - offset)), "pitch": round(p, 2)}
            if reliable is not None:
                # v: 원곡에서 음이 뚜렷했던 시간. 자음/숨 구간까지 맞추라고 요구하지 않기 위함
                note["v"] = round(float(np.count_nonzero(~np.isnan(reliable[s:e])) * hop_s), 3)
            notes.append(note)
    return notes


# ---------------------------------------------------------------- 키/음역

_KS_MAJOR = np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88])
_KS_MINOR = np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17])


def detect_key(notes: list[dict]) -> dict | None:
    """멜로디 음 분포로 조성을 추정한다 (Krumhansl-Schmuckler)."""
    if not notes:
        return None
    hist = np.zeros(12)
    for n in notes:
        hist[n["midi"] % 12] += n["d"]
    best = (-2.0, 0, "major")
    for tonic in range(12):
        for mode, prof in (("major", _KS_MAJOR), ("minor", _KS_MINOR)):
            c = np.corrcoef(hist, np.roll(prof, tonic))[0, 1]
            if c > best[0]:
                best = (c, tonic, mode)
    return {"tonic": NOTE_NAMES[best[1]], "mode": best[2], "confidence": round(float(best[0]), 3)}


_SCALE = {"major": (0, 2, 4, 5, 7, 9, 11), "minor": (0, 2, 3, 5, 7, 8, 10)}


def scale_pitch_classes(key: dict | None) -> set[int] | None:
    if not key:
        return None
    tonic = NOTE_NAMES.index(key["tonic"])
    return {(tonic + i) % 12 for i in _SCALE[key["mode"]]}


def detect_beats(inst: np.ndarray, sr: int = SR) -> dict | None:
    """반주에서 빠르기(BPM)와 박 위치를 찾는다."""
    import librosa

    y = librosa.resample(inst.mean(axis=1).astype(np.float32), orig_sr=sr, target_sr=22050)
    tempo, beats = librosa.beat.beat_track(y=y, sr=22050, units="time")
    bpm = float(np.atleast_1d(tempo)[0])
    if not bpm or len(beats) < 8:
        return None
    return {"bpm": round(bpm, 1), "beats": [round(float(b), 3) for b in beats]}


KEY_CONFIDENCE_MIN = 0.7   # 이보다 낮으면 조성을 믿지 않는다 (아무 음이나 늘어놓아도 0.5~0.6은 나온다)


def apply_music_rules(notes: list[dict], tempo: dict | None, key: dict | None,
                      onsets: list[float] | None = None) -> list[dict]:
    """음악 규칙으로 노트를 다듬는다. 시간이나 음높이를 새로 지어내지는 않고,
    '독립된 음으로 보기 어려운 조각'을 이웃 음에 붙이는 판단에만 쓴다.

    1) 앞뒤 음과 거의 한 옥타브씩 튀는 짧은 음 -> 옥타브 오검출로 보고 되돌린다
       (선율은 대부분 좁은 음정으로 움직이고, 한 음만 옥타브를 뛰었다 돌아오는 일은 드물다)
    2) 16분음표보다 짧은 음 -> 꾸밈/미끄러짐으로 보고 이어진 이웃 음에 붙인다.
       단, 제 음절을 가진 음(onsets에서 시작)은 빠른 노래이므로 남긴다
    3) 음계 밖의 짧은 음(8분음표 미만)이 반음 옆 음계 음에 이어져 있으면 -> 경과음으로 보고 붙인다.
       조성이 불확실하면 멀쩡한 음을 지우게 되므로 건너뛴다
    """
    if not notes:
        return notes
    notes = [dict(n) for n in notes]
    sixteenth = sixteenth_s(tempo) or 0.12
    scale = scale_pitch_classes(key) if key and key["confidence"] >= KEY_CONFIDENCE_MIN else None
    syllables = np.asarray(onsets if onsets is not None else [], dtype=float)
    own_syllable = lambda n: len(syllables) > 0 and np.abs(syllables - n["t"]).min() < 0.025
    touching = lambda a, b: b["t"] - (a["t"] + a["d"]) < 0.03

    # 1) 옥타브 오검출
    for i in range(1, len(notes) - 1):
        a, n, b = notes[i - 1], notes[i], notes[i + 1]
        if n["d"] > 0.35 or not (touching(a, n) or touching(n, b)):
            continue
        for shift in (-12, 12):
            was = min(abs(n["pitch"] - a["pitch"]), abs(n["pitch"] - b["pitch"]))
            now = max(abs(n["pitch"] + shift - a["pitch"]), abs(n["pitch"] + shift - b["pitch"]))
            if was >= 9 and now <= 4:
                n["pitch"] = round(n["pitch"] + shift, 2)
                n["midi"] += shift
                break

    def absorb(i: int) -> bool:
        """i번 노트를 이어진 이웃(음높이가 더 가까운 쪽)에 붙인다."""
        n = notes[i]
        left = notes[i - 1] if i > 0 and touching(notes[i - 1], n) else None
        right = notes[i + 1] if i + 1 < len(notes) and touching(n, notes[i + 1]) else None
        if left is None and right is None:
            return False
        into_left = right is None or (
            left is not None and abs(left["pitch"] - n["pitch"]) <= abs(right["pitch"] - n["pitch"]))
        if into_left:
            left["d"] = round(n["t"] + n["d"] - left["t"], 3)
            tgt = left
        else:
            right["d"] = round(right["t"] + right["d"] - n["t"], 3)
            right["t"] = n["t"]
            tgt = right
        if "v" in n and "v" in tgt:
            tgt["v"] = round(tgt["v"] + n["v"], 3)
        del notes[i]
        return True

    def sweep(should_absorb) -> None:
        i = 0
        while i < len(notes):
            if not (should_absorb(i) and absorb(i)):
                i += 1

    # 2) 16분음표보다 짧은 음
    sweep(lambda i: notes[i]["d"] < sixteenth * 0.8 and not own_syllable(notes[i]))

    # 3) 음계 밖의 짧은 경과음
    if scale is not None:
        def passing(i: int) -> bool:
            n = notes[i]
            if n["d"] >= sixteenth * 2 or n["midi"] % 12 in scale:
                return False
            near = [m for m in (notes[i - 1] if i > 0 else None,
                                notes[i + 1] if i + 1 < len(notes) else None)
                    if m is not None and abs(m["pitch"] - n["pitch"]) <= 1.3 and m["midi"] % 12 in scale]
            return bool(near)
        sweep(passing)
    return notes


def make_notes(reliable: np.ndarray, db: np.ndarray, tempo: dict | None,
               music: bool = True) -> tuple[np.ndarray, list[dict], list[float]]:
    """뚜렷한 음높이와 음량 -> (이어 붙인 음높이, 노트, 음절 시작 후보(초)).

    convert.py, renote.py, 테스트가 모두 이 순서를 쓴다.
    """
    f0 = voiced_pitch(reliable, db)
    frames = syllable_onsets(reliable, db)
    onsets = [round(float(i) * HOP_S, 3) for i in frames]
    notes = segment_notes(f0, reliable=reliable, onsets=frames, tempo=tempo)
    if music:
        notes = apply_music_rules(notes, tempo, detect_key(notes), onsets)
    return f0, notes, onsets


def midi_name(m: int) -> str:
    return f"{NOTE_NAMES[m % 12]}{m // 12 - 1}"


def vocal_range(notes: list[dict]) -> dict | None:
    if not notes:
        return None
    # 길이 가중 5~95 백분위: 순간적인 오검출에 음역이 끌려가지 않게
    pitches = np.repeat([n["midi"] for n in notes],
                        [max(1, int(n["d"] / HOP_S)) for n in notes])
    lo, hi = int(np.percentile(pitches, 5)), int(np.percentile(pitches, 95))
    return {"low": lo, "high": hi, "lowName": midi_name(lo), "highName": midi_name(hi)}


# ---------------------------------------------------------------- 메인

def slugify(name: str) -> str:
    s = re.sub(r"[\\/:*?\"<>|\x00-\x1f]", "", name).strip()
    s = re.sub(r"\s+", "_", s)
    return s[:80] or "song"


def is_url(s: str) -> bool:
    return bool(re.match(r"^https?://", s))


def main() -> int:
    ap = argparse.ArgumentParser(description="영상/오디오 -> 반주 + 채점 차트")
    ap.add_argument("source", help="유튜브 URL 또는 로컬 영상/오디오 파일")
    ap.add_argument("--title", help="곡 제목 (기본: 영상 제목/파일 이름)")
    ap.add_argument("--out", default=os.environ.get("KARAOKE_SONGS") or "songs",
                    help="곡 폴더들이 들어갈 위치 (기본: KARAOKE_SONGS 환경 변수 또는 songs)")
    ap.add_argument("--overwrite", action="store_true", help="같은 제목의 곡이 있으면 덮어씀")
    ap.add_argument("--separator", default="htdemucs",
                    help="보컬 분리 모델 (htdemucs | htdemucs_ft: 더 깨끗하지만 4배 느림)")
    ap.add_argument("--pitch-model", default="full", choices=["full", "tiny"],
                    help="피치 모델 (tiny: 빠르지만 덜 정확)")
    ap.add_argument("--video", action="store_true", help="영상도 저장 (플레이어는 쓰지 않음)")
    ap.add_argument("--lyrics-query", help="가사 검색어 (기본: 제목에서 자동 생성)")
    ap.add_argument("--no-lyrics", action="store_true", help="가사를 찾지 않음")
    ap.add_argument("--no-align", action="store_true", help="정렬 모델로 글자 시각을 재지 않음")
    args = ap.parse_args()

    for tool in ("ffmpeg", "ffprobe"):
        if not shutil.which(tool):
            print(f"{tool}가 필요합니다.", file=sys.stderr)
            return 1

    # zsh는 붙여넣은 URL의 ?, =, & 앞에 백슬래시를 넣는다. 따옴표 안이면 그대로 들어오므로 제거.
    if is_url(args.source):
        args.source = args.source.replace("\\", "")

    t0 = time.time()
    with tempfile.TemporaryDirectory() as tmp:
        tmpdir = Path(tmp)
        if is_url(args.source):
            log("영상 받는 중...")
            try:
                src, meta = download(args.source, tmpdir, args.video)
            except Exception as e:  # yt-dlp 오류는 긴 트레이스백 대신 한 줄로
                print(f"영상을 받지 못했습니다: {e}", file=sys.stderr)
                return 1
        else:
            src = Path(args.source).expanduser()
            if not src.is_file():
                print(f"파일이 없습니다: {src}", file=sys.stderr)
                return 1
            meta = {"title": src.stem, "uploader": None, "source": src.name}

        title = args.title or meta["title"] or "song"
        outdir = Path(args.out) / slugify(title)
        # 제목만 같은 다른 곡(라이브, 커버 등)을 지우지 않도록, 오래 걸리는 분리 전에 멈춘다
        old = outdir / "chart.json"
        if old.is_file() and not args.overwrite:
            try:
                old_source = json.loads(old.read_text(encoding="utf-8")).get("source")
            except ValueError:
                old_source = None
            print(f"같은 제목의 곡이 이미 있습니다: {outdir} (출처: {old_source or '알 수 없음'})\n"
                  "다시 변환하려면 --overwrite, 다른 곡이면 --title 로 다른 제목을 지정하세요.",
                  file=sys.stderr)
            return 1
        outdir.mkdir(parents=True, exist_ok=True)

        log("오디오 디코드 중...")
        audio = load_audio(src)
        duration = len(audio) / SR

        log(f"보컬/반주 분리 중... ({duration:.0f}초 분량, CPU라 몇 분 걸립니다)")
        vocals, inst = separate(audio, args.separator)
        save_audio(outdir / "vocals.ogg", vocals)
        save_audio(outdir / "instrumental.ogg", inst)

        has_video = False
        if args.video:
            has_video = extract_video(src, outdir / "video.mp4")

    log("보컬 피치 추출 중...")
    reliable = extract_f0(vocals, model=args.pitch_model,
                          raw_path=outdir / "cache" / "pitch_raw.npy")
    log("박자 찾는 중...")
    tempo = detect_beats(inst)
    f0, notes, onsets = make_notes(reliable, frame_db(vocals, len(reliable)), tempo)

    chart = {
        "version": 1,
        "title": title,
        "uploader": meta["uploader"],
        "source": meta["source"],
        "duration": round(duration, 3),
        "files": {
            "instrumental": "instrumental.ogg",
            "vocals": "vocals.ogg",
            "video": "video.mp4" if has_video else None,
        },
        "key": detect_key(notes),
        "tempo": tempo,
        "range": vocal_range(notes),
        "notes": notes,
        "onsets": onsets,   # 음절 시작 후보 (초). 같은 음이 이어지는 음절도 나뉘어 있다
        "f0": {"hop": HOP_S,
               "midi": [None if np.isnan(v) else round(float(v), 2) for v in f0]},
    }
    lyric_msg = "가사 건너뜀"
    if not args.no_lyrics:
        import lyrics
        log("타이밍 가사 찾는 중...")
        try:
            ly = lyrics.attach(chart, args.lyrics_query)
            lyric_msg = (lyrics.describe(ly) if ly
                         else "가사 못 찾음 (uv run lyrics.py 곡폴더 --query \"가수 제목\" 으로 다시 시도)")
            if ly and not args.no_align:
                log("글자 시각 재는 중...")
                lyric_msg += "\n  " + lyrics.add_alignment(chart, outdir / "vocals.ogg")
        except OSError as e:
            lyric_msg = f"가사 검색 실패: {e}"

    (outdir / "chart.json").write_text(json.dumps(chart, ensure_ascii=False), encoding="utf-8")

    key = chart["key"]
    rng = chart["range"]
    log(f"완료 ({time.time() - t0:.0f}초) -> {outdir}")
    log(f"  노트 {len(notes)}개"
        + (f", 키 {key['tonic']} {key['mode']}" if key else "")
        + (f", 음역 {rng['lowName']}~{rng['highName']}" if rng else "")
        + (", 영상 포함" if has_video else ""))
    log(f"  {lyric_msg}")
    if not notes:
        log("  경고: 보컬 노트를 찾지 못했습니다. 연주곡이거나 분리가 실패했을 수 있습니다.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
