#!/usr/bin/env python3
"""보컬과 가사를 맞대어 글자마다 부르는 시각을 찾는다 (강제 정렬).

가사 DB의 시각은 줄 단위이고 틀린 줄도 있다. 음성 인식 모델은 "이 순간에 어떤 글자가 들리는가"를
내므로, 가사를 아는 채로 맞추면 글자마다 시각이 나온다. 가사 DB의 시각은 전혀 보지 않는다.
그래야 lyrics.py가 둘을 서로 견주어 볼 수 있다.

모델은 처음 한 번 Hugging Face에서 받는다 (한국어 1.3GB, 영어 0.4GB). 음원은 밖으로 나가지 않는다.
"""
from __future__ import annotations

import os
import re
from pathlib import Path

import numpy as np

SR = 16000
HOP = 320          # 모델이 한 칸(20ms)에 보는 샘플 간격
CHUNK_S, OVERLAP_S = 20, 2   # 나눠서 돌리되 앞뒤를 겹쳐 보고 겹친 부분은 버린다
# 판이 바뀌어 결과가 달라지지 않게 리비전을 고정한다. 둘 다 Apache-2.0
MODELS = {
    "ko": ("kresnik/wav2vec2-large-xlsr-korean", "629c9a3501c10ba128bf3fa1eebb12af3be03f61"),
    "en": ("facebook/wav2vec2-base-960h", "22aad52d435eb6dbaf354bdad9b0da84ce7d6156"),
}


def language(texts: list[str]) -> str | None:
    """가사에 맞는 모델. 한글이 섞여 있으면 한국어로 보고, 한글도 로마자도 거의 없으면 None."""
    joined = "".join(texts)
    hangul = len(re.findall(r"[가-힣]", joined))
    latin = len(re.findall(r"[A-Za-z]", joined))
    letters = len(re.findall(r"[^\W\d_]", joined))
    if not letters or (hangul + latin) / letters < 0.5:
        return None
    return "ko" if hangul >= 0.15 * letters else "en"


def tokens(texts: list[str], vocab: dict[str, int]) -> tuple[list[int], list[tuple[int, int]]]:
    """모델이 아는 글자만 순서대로: (번호들, [(줄, 줄 안의 자리)])."""
    upper = "A" in vocab
    toks, refs = [], []
    for i, text in enumerate(texts):
        for k, ch in enumerate(text):
            q = ch.upper() if upper else ch
            if re.match(r"[\w']", ch) and q in vocab:
                toks.append(vocab[q])
                refs.append((i, k))
    return toks, refs


def anchors(texts: list[str], chars: list[tuple[int, int, float, float]]) -> list[dict | None]:
    """글자 시각 [(줄, 자리, 초, 확률)] -> 줄마다 {"p", "last", "at": [[초, 자리], ...]}.

    한글은 글자마다, 로마자는 단어 첫 글자만 남긴다 (철자는 소리와 하나씩 대응하지 않는다).
    """
    by_line: dict[int, list] = {}
    for i, k, t, p in chars:
        by_line.setdefault(i, []).append((k, t, p))
    out: list[dict | None] = []
    for i, text in enumerate(texts):
        got = by_line.get(i)
        if not got:
            out.append(None)
            continue
        time = {k: t for k, t, _ in got}
        at = []
        for m in re.finditer(r"[가-힣]|[A-Za-z']+", text):
            ks = [k for k in range(m.start(), m.end()) if k in time]
            if not ks:
                continue
            t = time[ks[0]]
            # 단어 첫 자음이 앞의 빈 곳에 일찍 붙는 일이 있다. 자음을 길게 끌 수는 없으므로
            # 첫 모음 전에 벌어진 틈이 있으면 틈 뒤에서 시작한 것으로 본다
            for a, b in zip(ks, ks[1:]):
                if text[a].lower() in "aeiouy" or "가" <= text[a] <= "힣":
                    break
                if time[b] - time[a] > 0.4:
                    t = time[b] - 0.04
            at.append([round(t, 2), m.start()])
        if not at:
            out.append(None)
            continue
        out.append({"p": round(float(np.mean([p for _, _, p in got])), 2),
                    "last": round(got[-1][1], 2), "at": at})
    return out


def emissions(audio: np.ndarray, model) -> "torch.Tensor":  # noqa: F821
    """20ms마다 글자별 로그 확률."""
    import torch
    size, over = CHUNK_S * SR, OVERLAP_S * SR
    out = []
    with torch.inference_mode():
        for s in range(0, len(audio), size):
            b = max(0, s - over)
            x = audio[b:s + size + over]
            if len(x) < 800:   # 모델이 볼 수 있는 가장 짧은 길이에 가깝다
                break
            x = (x - x.mean()) / np.sqrt(x.var() + 1e-7)
            logp = model(torch.from_numpy(x)[None]).logits[0].log_softmax(-1)
            out.append(logp[(s - b) // HOP:(s - b + size) // HOP])
    return torch.cat(out)


def align(vocals: Path, texts: list[str]) -> list[dict | None] | None:
    """줄마다의 글자 시각 (anchors 참고). 맞는 모델이 없는 언어면 None."""
    lang = language(texts)
    if lang is None:
        return None
    os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
    import torchaudio
    from transformers import Wav2Vec2ForCTC, Wav2Vec2CTCTokenizer
    from transformers.utils import logging

    import convert
    logging.set_verbosity_error()
    name, revision = MODELS[lang]
    vocab_of = Wav2Vec2CTCTokenizer.from_pretrained(name, revision=revision)
    model = Wav2Vec2ForCTC.from_pretrained(name, revision=revision, use_safetensors=True).eval()
    toks, refs = tokens(texts, vocab_of.get_vocab())
    logp = emissions(convert.load_audio(vocals, SR).mean(axis=1), model)
    # 같은 글자가 이어지면 사이에 빈칸이 하나씩 더 든다
    if not toks or len(logp) < len(toks) + sum(a == b for a, b in zip(toks, toks[1:])):
        return None
    import torch
    blank = vocab_of.pad_token_id
    path, score = torchaudio.functional.forced_align(logp[None], torch.tensor([toks]), blank=blank)
    spans = torchaudio.functional.merge_tokens(path[0], score[0].exp(), blank=blank)
    return anchors(texts, [(i, k, s.start * HOP / SR, float(s.score)) for (i, k), s in zip(refs, spans)])
