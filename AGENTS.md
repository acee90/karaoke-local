# AGENTS.md

이 저장소에서 작업하는 코딩 에이전트를 위한 안내. 사용법과 설계 배경은 [README.md](README.md), 할 일은 [ROADMAP.md](ROADMAP.md).

## 무엇인가

개인용 로컬 노래방. 파이프라인은 한 방향이다.

```
convert.py  (Python)  영상/오디오 -> songs/<곡>/{instrumental.ogg, vocals.ogg, chart.json}
serve.py    (Python)  곡 폴더를 127.0.0.1에서 제공, 키 변경 음원 생성
player/     (브라우저) 재생, 마이크 음정 검출, 채점, 가사 화면
evaluate.mjs (Node)   chart.json 품질 평가. player/pitch.js를 그대로 가져다 쓴다
```

## 명령

```bash
uv sync                          # 의존성 설치 (Python 3.11, CPU용 torch)
uv run convert.py <URL|파일>      # 곡 추가 (곡 길이만큼 걸림)
uv run lyrics.py songs/<곡>       # 가사만 다시 붙이기 (글자 시각 재기 포함, 1~2분)
uv run renote.py                 # 저장된 음높이에서 노트만 다시 만들기 (몇 초)
uv run renote.py --no-music      # 음악 규칙 없이 (비교용)
node evaluate.mjs                # 품질 평가
uv run serve.py                  # http://localhost:8766
node --check player/app.js       # 문법 확인
node evaluate.mjs --save 전.json     # 결과 저장. 고친 뒤 --compare 전.json 으로 비교
node rescore.mjs 녹음.wav            # 플레이어에서 저장한 마이크 녹음을 다시 채점
node --test tests/*.test.mjs                                     # 채점·지표·녹음 검사
uv run --only-group test tests/cases.py                          # 노트 만들기가 어려워하는 경우의 표
uv run --only-group test python -m unittest discover tests       # 노트 만들기·가사 줄 검사
```

린터는 아직 없다. PR과 `main`에서는 GitHub Actions(`.github/workflows/ci.yml`)가 위 검사와 합성 곡(`tests/synth.py`) 평가를 돌린다. 합성 곡은 Demucs와 CREPE를 거치지 않고 실제 곡보다 쉬우므로, CI가 통과해도 실제 곡 평가를 대신하지 못한다.

## 곡 데이터

`songs/`는 이 저장소에 없다. 비공개 저장소 `karaoke-songs`에 따로 있고, `songs/` 폴더 자체가 그 저장소의 작업 폴더다.

```bash
scripts/sync-songs.sh         # 내려받기 / 갱신. songs/가 비어 있으면 먼저 실행
scripts/sync-songs.sh push    # 새 곡이나 다시 만든 차트 올리기
```

`songs/`가 없고 내려받기도 실패하면(권한 없음) 곡이 필요한 작업은 할 수 없다. 그 사실을 보고하고, 곡을 지어내거나 다른 곳에서 받아 오지 않는다. 곡 폴더 위치는 `KARAOKE_SONGS` 환경 변수로 바뀔 수 있으니 경로를 하드코딩하지 않는다.

## 반드시 지킬 것

- **노트 만들기나 채점을 고치면 `node evaluate.mjs`를 전후로 돌려 숫자를 비교한다.** 눈으로 보고 판단하지 않는다.
- **자가점수(원곡 보컬을 넣었을 때 점수)는 모든 곡에서 98점 이상이어야 한다.** 노트를 제대로 만들어서 원곡 보컬이 98점 이상 나오게 하라는 뜻이다. 채점이나 평가 기준을 고쳐서 맞추지 않는다.
- 자가점수는 원곡 음높이 곡선에만 맞아도 만점이라 노트 높이가 틀려도 떨어지지 않는다. 노트가 맞는지는 노트 높이만으로 채점하는 **노트점수**로 보고, 이것도 모든 곡에서 98점 이상이어야 한다 (미달이면 `evaluate.mjs`가 실패로 끝난다). 미달이면 노트를 고친다.
- **채점을 너그럽게 만들어서 자가점수를 올리지 않는다.** 채점이나 검출기를 고치면 대조군도 확인한다: 3반음 틀리게 부른 경우, 0.5초 늦게 부른 경우, 반주만 넣은 경우. `evaluate.mjs`가 함께 재며, 2026-12-22 기준 각각 약 3~6점, 35~55점, 9~18점이다. 상한(8 / 60 / 22점)을 넘으면 실패로 끝난다. 상한 안이라도 전보다 올랐으면 원인을 확인하고, 통과시키려고 상한을 올리지 않는다.
- `songs/`는 저작물이라 이 (공개) 저장소에 커밋하지 않는다 (`.gitignore`에 있음). 테스트용 음원도 넣지 않는다. 곡 저장소는 비공개로 유지한다.
- 유튜브에서 받은 음원을 외부 서비스로 보내지 않는다. 외부로 나가는 것은 가사 검색어(곡 제목)뿐이다. 모델은 내려받아 로컬에서 돌린다.
- 서버는 `127.0.0.1`에만 바인딩한다. 브라우저 요청으로 곡 폴더에 쓰는 것은 정답 표시(`/api/truth` -> `truth.json`)뿐이다.
- `truth.json`은 사람이 듣고 찍은 정답이다. 에이전트가 자동 결과로 만들거나 평가에 맞춰 고치지 않는다.

## 구조에서 알아둘 것

- **음높이 추출은 느리다**(CPU에서 곡당 1~3분). 소리가 나는 구간만(`active_spans`) ONNX Runtime으로 잰다. 결과를 `songs/<곡>/cache/pitch_raw.npy`에 저장하고, `renote.py`는 이것을 재사용한다. 노트 만드는 방식을 실험할 때는 `--pitch` 없이 돌린다.
- **노트의 이어짐은 음높이가 아니라 보컬 음량으로 정한다** (`convert.py`의 `vocal_activity`, `voiced_pitch`). 음높이만 보고 자르면 비브라토와 자음에서 노트가 잘게 끊긴다.
- `chart.json`의 `onsets`는 음절 시작 후보(초)다. 같은 음이 이어지는 음절은 `notes`에서는 합치고 `onsets`에만 나뉘어 있다. 노트를 음절마다 쪼개면 채점 분모가 바뀌므로 합친 채로 둔다. 화면의 음절 선은 `splitNotes`(player/lyrics.js)가 따로 정한다.
- `chart.json`의 `f0.midi`는 자음 구간을 이어 붙인 곡선이고, 노트의 `v`는 원곡에서 음이 뚜렷했던 시간이다. 채점은 `v`를 분모로 쓴다.
- **실시간 음정 분석은 AudioWorklet에서 한다** (`player/worklet.js`). 화면 갱신(requestAnimationFrame)에 묶으면 탭이 가려졌을 때 분석이 끊겨 점수가 틀어진다. 분석 결과에는 오디오 시계 시각이 붙어 있고, 채점은 그 시각으로 한다.
- `player/pitch.js`, `player/lyrics.js`(음절 배정·색 채움·음절 선), `player/recording.js`(녹음·재채점), `player/marks.js`(정답 표시), `player/trail.js`(점), `player/latency.js`(지연 재기), `player/bleed.js`(스피커 소리 감지)는 브라우저와 Node(평가)에서 함께 쓰는 순수 로직이다. DOM이나 Web Audio에 의존하는 코드를 넣지 않는다.
- 검출기(`detectPitch`)는 주 후보 외에 더 짧은 주기의 대체 후보(`alts`)를 함께 낸다. 화음이 섞인 소리에서 낮은 음을 잘못 고르는 경우 때문이며, 채점은 후보 중 정답에 가장 가까운 것을 쓴다.
- **재채점(`rescore`)은 플레이어의 채점 과정을 그대로 재현한다.** `app.js`에서 채점기에 영향을 주는 동작(재생, 탐색, 키 변경, 지연 보정, 버리는 프레임 조건)을 고치면 `recording.js`도 함께 고친다.
- 채점은 옥타브를 접어서 비교한다 (`foldDiff`). 화면의 점(`trail.js`)은 정답이 아니라 직전 음과의 이어짐으로 후보를 고르고, 최근 1초의 대다수가 어긋날 때만 옥타브를 옮긴다. 정답 쪽으로 붙여 그리지 않는다.
- **지연은 둘로 나뉜다.** `sungTime`(채점, "마이크 지연" = 출력+입력 지연을 잰 값)과 `heardTime`(가사·현재 위치 선, "화면 싱크" = 브라우저가 모르는 출력 지연). 서로 더하지 않는다.
- 분석 창은 시간(약 43ms)으로 정한다 (`analysisWindow`). 분석은 `analyzeFrame` 하나를 워클릿, 재채점, 평가가 함께 쓴다.
- 키 변경은 서버가 ffmpeg rubberband로 음원을 만들어 `songs/<곡>/cache/`에 저장한다. 차트의 음높이는 플레이어가 반음 수만큼 더해서 쓴다.
- 가사는 `lyrics.source_lines`에 가사 DB 시각 그대로, `lyrics.lines`에 노래에 맞춘 결과로 둘 다 남긴다. 맞추는 순서는 전체 이동(`fit_offsets`, 간주에서만 바뀔 수 있음) → 줄 시작을 음절 시작점에(`snap_lines`) → 글자·단어다. 글자 시각은 정렬 모델(`align.py`)이 1순위이고, 없으면 가사 DB의 단어 시각(`words_fit`가 기준을 넘는 곡만)을 쓴다. `renote.py`는 `source_lines`와 `aligned`에서 처음부터 다시 맞춘다.
- 정렬 모델은 가사 DB의 시각을 보지 않고 곡 전체를 한 번에 맞춘다. 그래야 둘을 서로 견줄 수 있다(`trust_aligned`). 결과는 노트와 무관하므로 `lyrics.aligned`에 남기고, 노트를 다시 만들 때 모델을 다시 돌리지 않는다. 모델은 CI에서 돌지 않으므로 `align.py`의 모델 쪽을 고치면 실제 곡에 `lyrics.py`를 돌려 본다.
- 가사 DB의 단어 시각(`lyricsfile`)은 자동으로 만든 것이 많아 그대로 믿지 않는다. 음절마다의 시각은 `prepareLine`(player/lyrics.js)이 정하고 화면과 평가가 함께 쓴다.
- `chart.json`은 가사를 다시 붙이면 바뀌므로 서버가 캐시하지 않게 한다. 음원은 캐시한다.
- 기본 포트는 8766 (이 PC에서 8765는 다른 앱이 쓴다).

## 코드 스타일

- 주석, 로그, 화면 문구는 한국어.
- 주석은 "왜 이렇게 하는가"를 쓴다.
- 플레이어는 빌드 단계 없이 브라우저가 ES 모듈을 직접 읽는다. 번들러나 프레임워크를 넣지 않는다.
- Python 의존성은 `pyproject.toml`에 추가하고 `uv lock`.

## 검증 방법

- 차트: `node evaluate.mjs`.
- 플레이어: `uv run serve.py` 후 `http://localhost:8766/?selftest`. 마이크 대신 원곡 보컬이 입력으로 들어간다. 점수가 98점 이상이고 콘솔 오류가 없어야 한다.
- 노트 만들기: `tests/cases.py`로 전후를 비교한다. 곡에 사람이 표시한 정답 구간(`truth.json`, 형식은 `metrics.mjs`)이 있으면 `evaluate.mjs`가 시작 오차도 잰다.
- 실제 마이크 입력은 자동으로 검증할 방법이 아직 없다. 사람이 부른 뒤 결과 화면의 "녹음 저장"으로 받은 파일을 `rescore.mjs`로 다시 채점해 2점 이내인지 본다. 마이크 경로를 고쳤으면 그 사실을 보고에 적는다.
