#!/usr/bin/env node
// 차트 품질 자동 평가. 노트 만드는 방식을 고칠 때마다 돌려서 전후를 숫자로 비교한다.
//
//   node evaluate.mjs                 # songs/ 아래 모든 곡
//   node evaluate.mjs songs/<곡폴더>
//   node evaluate.mjs songs/<곡폴더> --chart 백업.json   # 다른 차트 파일로 평가
//   node evaluate.mjs --save 전.json          # 결과를 파일로 남김
//   node evaluate.mjs --compare 전.json       # 남겨 둔 결과와 비교
//
// 지표 (괄호 안은 판단 근거가 되는 자료):
//   덮임      보컬 소리가 나는 시간 중 노트가 있는 비율 (보컬 음량)            높을수록 좋음
//   유령      보컬 소리가 없는데 노트가 있는 시간 (보컬 음량)                  0에 가까울수록 좋음
//   끊김      소리는 이어지는데 노트 사이가 벌어진 횟수 (보컬 음량)             0에 가까울수록 좋음
//   가사밖    가사 줄이 없는 구간에 놓인 노트 시간 (가사 DB)                   낮을수록 좋음
//   빈줄      노트가 하나도 없는 가사 줄 수 (가사 DB)                         0이 좋음
//   글자-노트 음절을 부르기 시작할 때 노트가 있는 비율 (가사·정렬 모델)        높을수록 좋음
//   음계 안   조성의 음계에 속하는 노트 시간 비율 (조성)                       대체로 높을수록 자연스러움
//   도약      이어진 두 노트가 한 옥타브 넘게 뛰는 횟수 (선율 상식)             적을수록 자연스러움
//   16분 격자 노트 시작이 16분음표 격자에 놓인 비율 (박자)                     우연 확률보다 높아야 함
//   자가점수  원곡 보컬을 플레이어의 피치 검출기에 넣었을 때 점수 (별도 알고리즘) 높을수록 좋음
//   노트점수  자가점수와 같지만 원곡 음높이 곡선 없이 노트 높이만으로 채점      높을수록 좋음
//             (자가점수는 곡선에만 맞아도 만점이라, 노트 높이가 틀린 것을 잡지 못한다)
//   대조군    일부러 틀리게 넣었을 때의 자가점수. 올라가면 채점이 너그러워진 것  낮을수록 좋음
//             (3반음 높게 / 0.5초 늦게 / 노래 없이 반주만)
//
// 곡 폴더에 사람이 표시한 정답 구간(truth.json, 형식은 metrics.mjs)이 있으면 노트·줄·음절 시작 오차와
// 박 검출 F값도 잰다. 위 지표와 달리 노트를 만든 방식과 무관한 기준이다.
//
// 자가점수나 노트점수가 98점 미만이거나 대조군이 상한을 넘는 곡이 있으면 종료 코드 1로 끝난다.
import { readFileSync, readdirSync, existsSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analysisWindow, analyzeFrame, rmsDb, prepareNotes, Scorer } from './player/pitch.js';
import { prepareLine } from './player/lyrics.js';
import { truthMetrics } from './metrics.mjs';

const ROOT = dirname(fileURLToPath(import.meta.url));
const SR = 48000, HOP = 0.01, WIN = analysisWindow(SR);
const MIN_SCORE = 98;
// 대조군 상한. 곡마다 점수가 달라서 실제 곡에서 잰 가장 높은 값(6.3 / 56.2 / 19.1)에 조금 여유를 뒀다.
// 넘으면 상한을 올리지 말고 채점이나 노트에서 원인을 찾는다.
const MAX_CONTROL = { shifted: 8, late: 60, inst: 22 };

function decode(path) {
  const b = execFileSync('ffmpeg', ['-v', 'error', '-i', path, '-f', 'f32le', '-ac', '1', '-ar', String(SR), '-'],
    { maxBuffer: 1 << 30 });
  return new Float32Array(b.buffer, b.byteOffset, b.length / 4);
}

/** 프레임(10ms)마다 보컬 소리가 나고 있는지. 주변 2초 최대 음량보다 18dB 넘게 작으면 잔향으로 본다. */
function vocalActivity(audio) {
  const hop = SR * HOP, n = Math.floor(audio.length / hop);
  const db = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, Math.round((i - 0.5) * hop)), b = Math.min(audio.length, a + 2 * hop);
    db[i] = rmsDb(audio.subarray(a, b));
  }
  const act = new Uint8Array(n), R = 100;
  for (let i = 0; i < n; i++) {
    let peak = -200;
    for (let j = Math.max(0, i - R); j < Math.min(n, i + R); j++) if (db[j] > peak) peak = db[j];
    act[i] = db[i] > -45 && db[i] > peak - 18 ? 1 : 0;
  }
  // 60ms 이하의 끊김은 메우고, 60ms 이하의 토막은 지운다
  const runs = (v) => { const out = []; let s = 0; for (let i = 1; i <= n; i++) if (i === n || act[i] !== act[s]) { if (act[s] === v) out.push([s, i]); s = i; } return out; };
  for (const [s, e] of runs(0)) if (e - s <= 6 && s > 0 && e < n) act.fill(1, s, e);
  for (const [s, e] of runs(1)) if (e - s <= 6) act.fill(0, s, e);
  return act;
}

/** 플레이어와 같은 간격과 창으로 음정을 검출한다: [{ t, midi, alts }] */
function detectFrames(audio) {
  const frames = [], step = SR / 60;
  for (let pos = 0; pos + WIN <= audio.length; pos += step) {
    const p = Math.floor(pos);
    frames.push({ t: (p + WIN / 2) / SR, ...analyzeFrame(audio.subarray(p, p + WIN), SR) });
  }
  return frames;
}

/** 검출한 음정을 채점한다. curve가 null이면 노트 높이만으로 채점. delay(초)와 shift(반음)는 대조군용. */
function scoreFrames(frames, notes, curve, { delay = 0, shift = 0 } = {}) {
  const sc = new Scorer(prepareNotes(notes), curve);
  for (const { t, midi, alts } of frames) {
    sc.push(t + delay, midi == null ? null : midi + shift, alts && alts.map((m) => m + shift));
  }
  sc.finish();
  return sc.summary();
}

function evaluate(dir, chartPath = join(dir, 'chart.json')) {
  const chart = JSON.parse(readFileSync(chartPath, 'utf8'));
  const audio = decode(join(dir, 'vocals.ogg'));
  const act = vocalActivity(audio), n = act.length;
  const notes = chart.notes;

  const noteMask = new Uint8Array(n);
  for (const x of notes) noteMask.fill(1, Math.round(x.t / HOP), Math.min(n, Math.round((x.t + x.d) / HOP)));
  let active = 0, covered = 0, ghost = 0;
  for (let i = 0; i < n; i++) {
    if (act[i]) { active++; if (noteMask[i]) covered++; } else if (noteMask[i]) ghost++;
  }

  let breaks = 0;
  for (let i = 1; i < notes.length; i++) {
    const a = Math.round((notes[i - 1].t + notes[i - 1].d) / HOP), b = Math.round(notes[i].t / HOP);
    if (b - a < 3) continue;
    let all = true;
    for (let j = a; j < b; j++) if (!act[j]) { all = false; break; }
    if (all) breaks++;
  }

  const lines = chart.lyrics?.lines ?? null;
  let outside = null, emptyLines = null, sungSyllables = null;
  if (lines) {
    const lineMask = new Uint8Array(n);
    for (const l of lines) lineMask.fill(1, Math.max(0, Math.round((l.t - 0.5) / HOP)), Math.min(n, Math.round((l.e + 0.5) / HOP)));
    outside = 0;
    for (let i = 0; i < n; i++) if (noteMask[i] && !lineMask[i]) outside++;
    // 음절 시작이 0.1초 안에서 노트에 걸치는가. 낮으면 노트가 빠졌거나 가사 시각이 틀렸다
    const starts = lines.flatMap((l) => prepareLine(l, chart).syllables);
    sungSyllables = starts.length ? (100 * starts.filter((t) => notes.some((x) => t >= x.t - 0.1 && t <= x.t + x.d + 0.1)).length) / starts.length : null;
    emptyLines = lines.filter((l) => !notes.some((x) => x.t < l.e && x.t + x.d > l.t)).length;
  }

  // 음악적 타당성 (조성·박자 기준)
  const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  let inScale = null, leaps = 0, onGrid = null, gridChance = null;
  if (chart.key) {
    const tonic = NAMES.indexOf(chart.key.tonic);
    const pcs = new Set((chart.key.mode === 'minor' ? [0, 2, 3, 5, 7, 8, 10] : [0, 2, 4, 5, 7, 9, 11]).map((i) => (tonic + i) % 12));
    let inT = 0, allT = 0;
    for (const x of notes) { allT += x.d; if (pcs.has(((x.midi % 12) + 12) % 12)) inT += x.d; }
    inScale = (100 * inT) / Math.max(1e-9, allT);
  }
  for (let i = 1; i < notes.length; i++) {
    if (notes[i].t - (notes[i - 1].t + notes[i - 1].d) < 0.3 && Math.abs(notes[i].midi - notes[i - 1].midi) > 12) leaps++;
  }
  const beats = chart.tempo?.beats;
  if (beats && beats.length > 8) {
    // 16분음표 격자에서 ±40ms 안에 시작하는 노트 비율 (우연히 맞을 확률과 함께 표시)
    const grid = [];
    for (let i = 1; i < beats.length; i++) for (let k = 0; k < 4; k++) grid.push(beats[i - 1] + ((beats[i] - beats[i - 1]) * k) / 4);
    const inside = notes.filter((x) => x.t >= beats[0] && x.t <= beats[beats.length - 1]);
    let hit = 0, gi = 0;
    for (const x of inside) {
      while (gi + 1 < grid.length && Math.abs(grid[gi + 1] - x.t) <= Math.abs(grid[gi] - x.t)) gi++;
      if (Math.abs(grid[gi] - x.t) <= 0.04) hit++;
    }
    onGrid = (100 * hit) / Math.max(1, inside.length);
    gridChance = (100 * 0.08) / ((beats[beats.length - 1] - beats[0]) / (beats.length - 1) / 4);
  }

  const durs = notes.map((x) => x.d).sort((a, b) => a - b);
  const curve = { hop: chart.f0.hop, midi: chart.f0.midi, key: 0 };
  const sung = detectFrames(audio);
  const s = scoreFrames(sung, notes, curve), ns = scoreFrames(sung, notes, null);
  const control = {
    shifted: scoreFrames(sung, notes, curve, { shift: 3 }).score,
    late: scoreFrames(sung, notes, curve, { delay: 0.5 }).score,
    inst: scoreFrames(detectFrames(decode(join(dir, 'instrumental.ogg'))), notes, curve).score,
  };
  const truthPath = join(dir, 'truth.json');
  const truth = existsSync(truthPath) ? truthMetrics(chart, JSON.parse(readFileSync(truthPath, 'utf8'))) : null;
  return {
    title: chart.title, truth,
    notes: notes.length,
    medianDur: durs.length ? durs[durs.length >> 1] : 0,
    short: notes.filter((x) => x.d < 0.2).length,
    coverage: (100 * covered) / Math.max(1, active),
    ghostSec: ghost * HOP,
    breaks,
    outsideSec: outside == null ? null : outside * HOP,
    emptyLines, sungSyllables,
    score: s.score, perfect: s.perfect, good: s.good, miss: s.miss, noteScore: ns.score, noteMiss: ns.miss, control,
    inScale, leaps, onGrid, gridChance, bpm: chart.tempo?.bpm, key: chart.key,
  };
}

const args = process.argv.slice(2);
// --chart <파일>: 곡 폴더의 chart.json 대신 다른 차트(예: 백업본)를 평가
const option = (name) => {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const [, value] = args.splice(i, 2);
  if (!value) { console.error(`${name} 뒤에 파일 이름이 필요합니다.`); process.exit(1); }
  return value;
};
const chartOverride = option('--chart'), savePath = option('--save'), comparePath = option('--compare');
// 오래 걸리는 평가 전에 읽어서, 파일이 없으면 바로 멈춘다
const before = comparePath ? JSON.parse(readFileSync(comparePath, 'utf8')) : null;
const songsDir = process.env.KARAOKE_SONGS || join(ROOT, 'songs');
const dirs = args.length ? args
  : readdirSync(songsDir).map((d) => join(songsDir, d)).filter((d) => existsSync(join(d, 'chart.json')));

if (!dirs.length) {
  console.error('평가할 곡이 없습니다.');
  process.exit(1);
}

// 비교할 지표: [이름, 값 꺼내기, 좋아지는 방향(+1/-1), 소수 자리]
const COMPARED = [
  ['자가점수', (r) => r.score, 1, 2], ['노트점수', (r) => r.noteScore, 1, 2],
  ['덮임 %', (r) => r.coverage, 1, 1], ['유령 초', (r) => r.ghostSec, -1, 1], ['끊김', (r) => r.breaks, -1, 0],
  ['3반음 높게', (r) => r.control.shifted, -1, 1], ['0.5초 늦게', (r) => r.control.late, -1, 1], ['반주만', (r) => r.control.inst, -1, 1],
  ['노트 시작 검출 %', (r) => r.truth?.noteOnset?.recall, 1, 1], ['노트 시작 정밀도 %', (r) => r.truth?.noteOnset?.precision, 1, 1],
  ['음절 후보 검출 %', (r) => r.truth?.onset?.recall, 1, 1], ['음절 후보 정밀도 %', (r) => r.truth?.onset?.precision, 1, 1],
  ['글자-노트 %', (r) => r.sungSyllables, 1, 1],
  ['줄 시작 오차 ms', (r) => r.truth?.line?.errorMs, -1, 0],
  ['음절 시작 오차 ms', (r) => r.truth?.syllable?.errorMs, -1, 0], ['박 F값', (r) => r.truth?.beat?.f, 1, 2],
];
const results = {};
const num = (x, d = 0) => (x == null ? '-' : x.toFixed(d));

const failures = [];
// 98점에 조금 못 미치는 점수가 반올림되어 98.0으로 보이지 않게 버림한다
const floor1 = (x) => (Math.floor(x * 10) / 10).toFixed(1);
for (const dir of dirs) {
  const r = evaluate(dir, chartOverride);
  results[basename(dir)] = r;
  console.log(`\n■ ${r.title}`);
  console.log(`  노트 ${r.notes}개 (중앙 길이 ${r.medianDur.toFixed(2)}초, 0.2초 미만 ${r.short}개)`);
  console.log(`  덮임 ${r.coverage.toFixed(1)}%   유령 ${r.ghostSec.toFixed(1)}초   끊김 ${r.breaks}회`);
  if (r.outsideSec != null) console.log(`  가사밖 ${r.outsideSec.toFixed(1)}초   빈줄 ${r.emptyLines}개   글자-노트 ${r.sungSyllables?.toFixed(1) ?? '-'}%`);
  if (r.inScale != null) {
    console.log(`  음계 안 ${r.inScale.toFixed(1)}% (${r.key.tonic} ${r.key.mode})   옥타브 넘는 도약 ${r.leaps}회`
      + (r.onGrid != null ? `   16분 격자 ${r.onGrid.toFixed(0)}% (우연 ${r.gridChance.toFixed(0)}%, BPM ${r.bpm})` : ''));
  }
  console.log(`  자가점수 ${floor1(r.score)}점 (Perfect ${r.perfect} / Good ${r.good} / Miss ${r.miss})`);
  console.log(`  노트점수 ${floor1(r.noteScore)}점 (Miss ${r.noteMiss})`);
  const c = r.control;
  console.log(`  대조군   3반음 높게 ${c.shifted.toFixed(1)}   0.5초 늦게 ${c.late.toFixed(1)}   반주만 ${c.inst.toFixed(1)}`
    + `   (상한 ${MAX_CONTROL.shifted} / ${MAX_CONTROL.late} / ${MAX_CONTROL.inst})`);

  if (r.truth) {
    const { noteOnset: n, onset: o, line, syllable: y, beat } = r.truth;
    if (n) console.log(`  [정답 구간] 노트 시작 검출 ${num(n.recall)}% (정밀도 ${num(n.precision)}%), 평균 오차 ${num(n.errorMs)}ms`);
    if (o) console.log(`  [정답 구간] 음절 시작 후보 검출 ${num(o.recall)}% (정밀도 ${num(o.precision)}%), 평균 오차 ${num(o.errorMs)}ms`);
    if (line) console.log(`  [정답 구간] 줄 시작 오차 중앙값 ${num(line.errorMs)}ms (${line.matched}/${line.total}줄)`);
    if (y) {
      console.log(`  [정답 구간] 음절 시작 오차 중앙값 ${num(y.errorMs)}ms, 100ms 이내 ${num(y.within100)}%, 300ms 이내 ${num(y.within300)}%`
        + ` (음절 수가 맞는 ${y.lines}/${y.totalLines}줄)`);
    }
    if (beat) console.log(`  [정답 구간] 박 F값 ${num(beat.f, 2)}, 빠르기 배율 ${num(beat.ratio, 2)}`);
  }

  if (before) {
    const old = before[basename(dir)];
    if (!old) console.log('  [비교] 이전 결과에 없는 곡');
    else {
      const changes = COMPARED.flatMap(([name, get, dir_, d]) => {
        const a = get(old), b = get(r);
        if (a == null || b == null || a.toFixed(d) === b.toFixed(d)) return [];
        return [`    ${(b - a) * dir_ > 0 ? '좋아짐' : '나빠짐'}  ${name} ${a.toFixed(d)} -> ${b.toFixed(d)}`];
      });
      console.log(changes.length ? `  [비교]\n${changes.join('\n')}` : '  [비교] 달라진 지표 없음');
    }
  }

  // !(a >= b) 꼴: 점수가 NaN이어도 실패로 잡는다
  for (const [name, x] of [['자가점수', r.score], ['노트점수', r.noteScore]]) {
    if (!(x >= MIN_SCORE)) failures.push(`${r.title}: ${name} ${floor1(x)}점 (${MIN_SCORE}점 이상이어야 함)`);
  }
  for (const [k, name] of [['shifted', '3반음 높게'], ['late', '0.5초 늦게'], ['inst', '반주만']]) {
    if (!(c[k] <= MAX_CONTROL[k])) failures.push(`${r.title}: 대조군 "${name}" ${c[k].toFixed(1)}점 (상한 ${MAX_CONTROL[k]}점)`);
  }
}

if (savePath) writeFileSync(savePath, `${JSON.stringify(results, null, 2)}\n`);

if (failures.length) {
  console.error(`\n기준 미달 ${failures.length}건`);
  for (const f of failures) console.error(`  ✗ ${f}`);
  process.exitCode = 1;
}
