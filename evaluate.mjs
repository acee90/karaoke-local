#!/usr/bin/env node
// 차트 품질 자동 평가. 노트 만드는 방식을 고칠 때마다 돌려서 전후를 숫자로 비교한다.
//
//   node evaluate.mjs                 # songs/ 아래 모든 곡
//   node evaluate.mjs songs/<곡폴더>
//   node evaluate.mjs songs/<곡폴더> --chart 백업.json   # 다른 차트 파일로 평가
//
// 지표 (괄호 안은 판단 근거가 되는 자료):
//   덮임      보컬 소리가 나는 시간 중 노트가 있는 비율 (보컬 음량)            높을수록 좋음
//   유령      보컬 소리가 없는데 노트가 있는 시간 (보컬 음량)                  0에 가까울수록 좋음
//   끊김      소리는 이어지는데 노트 사이가 벌어진 횟수 (보컬 음량)             0에 가까울수록 좋음
//   가사밖    가사 줄이 없는 구간에 놓인 노트 시간 (가사 DB)                   낮을수록 좋음
//   빈줄      노트가 하나도 없는 가사 줄 수 (가사 DB)                         0이 좋음
//   음계 안   조성의 음계에 속하는 노트 시간 비율 (조성)                       대체로 높을수록 자연스러움
//   도약      이어진 두 노트가 한 옥타브 넘게 뛰는 횟수 (선율 상식)             적을수록 자연스러움
//   16분 격자 노트 시작이 16분음표 격자에 놓인 비율 (박자)                     우연 확률보다 높아야 함
//   자가점수  원곡 보컬을 플레이어의 피치 검출기에 넣었을 때 점수 (별도 알고리즘) 높을수록 좋음
//   노트점수  자가점수와 같지만 원곡 음높이 곡선 없이 노트 높이만으로 채점      높을수록 좋음
//             (자가점수는 곡선에만 맞아도 만점이라, 노트 높이가 틀린 것을 잡지 못한다)
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectPitch, rmsDb, freqToMidi, prepareNotes, Scorer } from './player/pitch.js';

const ROOT = dirname(fileURLToPath(import.meta.url));
const SR = 48000, HOP = 0.01, WIN = 2048;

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

/** 원곡 보컬을 넣었을 때의 { self: 플레이어와 같은 채점, note: 노트 높이만으로 채점 } */
function selfScore(audio, notes, f0) {
  const prepared = prepareNotes(notes), step = SR / 60;
  const self = new Scorer(prepared, { hop: f0.hop, midi: f0.midi, key: 0 }), note = new Scorer(prepared);
  for (let pos = 0; pos + WIN <= audio.length; pos += step) {
    const p = Math.floor(pos), buf = audio.subarray(p, p + WIN);
    const r = rmsDb(buf) > -50 ? detectPitch(buf, SR) : null;
    const midi = r ? freqToMidi(r.freq) : null, alts = r ? r.alts.map(freqToMidi) : null;
    for (const sc of [self, note]) sc.push((p + WIN / 2) / SR, midi, alts);
  }
  for (const sc of [self, note]) sc.finish();
  return { self: self.summary(), note: note.summary() };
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
  let outside = null, emptyLines = null;
  if (lines) {
    const lineMask = new Uint8Array(n);
    for (const l of lines) lineMask.fill(1, Math.max(0, Math.round((l.t - 0.5) / HOP)), Math.min(n, Math.round((l.e + 0.5) / HOP)));
    outside = 0;
    for (let i = 0; i < n; i++) if (noteMask[i] && !lineMask[i]) outside++;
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
  const { self: s, note: ns } = selfScore(audio, notes, chart.f0);
  return {
    title: chart.title,
    notes: notes.length,
    medianDur: durs.length ? durs[durs.length >> 1] : 0,
    short: notes.filter((x) => x.d < 0.2).length,
    coverage: (100 * covered) / Math.max(1, active),
    ghostSec: ghost * HOP,
    breaks,
    outsideSec: outside == null ? null : outside * HOP,
    emptyLines,
    score: s.score, perfect: s.perfect, good: s.good, miss: s.miss, noteScore: ns.score, noteMiss: ns.miss,
    inScale, leaps, onGrid, gridChance, bpm: chart.tempo?.bpm, key: chart.key,
  };
}

const args = process.argv.slice(2);
// --chart <파일>: 곡 폴더의 chart.json 대신 다른 차트(예: 백업본)를 평가
let chartOverride;
const ci = args.indexOf('--chart');
if (ci >= 0) [, chartOverride] = args.splice(ci, 2);
const songsDir = process.env.KARAOKE_SONGS || join(ROOT, 'songs');
const dirs = args.length ? args
  : readdirSync(songsDir).map((d) => join(songsDir, d)).filter((d) => existsSync(join(d, 'chart.json')));

for (const dir of dirs) {
  const r = evaluate(dir, chartOverride);
  console.log(`\n■ ${r.title}`);
  console.log(`  노트 ${r.notes}개 (중앙 길이 ${r.medianDur.toFixed(2)}초, 0.2초 미만 ${r.short}개)`);
  console.log(`  덮임 ${r.coverage.toFixed(1)}%   유령 ${r.ghostSec.toFixed(1)}초   끊김 ${r.breaks}회`);
  if (r.outsideSec != null) console.log(`  가사밖 ${r.outsideSec.toFixed(1)}초   빈줄 ${r.emptyLines}개`);
  if (r.inScale != null) {
    console.log(`  음계 안 ${r.inScale.toFixed(1)}% (${r.key.tonic} ${r.key.mode})   옥타브 넘는 도약 ${r.leaps}회`
      + (r.onGrid != null ? `   16분 격자 ${r.onGrid.toFixed(0)}% (우연 ${r.gridChance.toFixed(0)}%, BPM ${r.bpm})` : ''));
  }
  console.log(`  자가점수 ${r.score.toFixed(1)}점 (Perfect ${r.perfect} / Good ${r.good} / Miss ${r.miss})`);
  console.log(`  노트점수 ${r.noteScore.toFixed(1)}점 (Miss ${r.noteMiss})`);
}
