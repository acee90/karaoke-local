// 사람이 표시한 정답 구간(songs/<곡>/truth.json)과 차트를 비교하는 지표. evaluate.mjs가 쓴다.
//
// truth.json (시각은 모두 곡 기준 초. segment 말고는 있는 것만 적어도 된다):
//   { "segment": [시작, 끝],
//     "notes": [{ "t", "d", "midi" }],
//     "lines": [가사 줄 시작...],
//     "syllables": [음절 시작...],
//     "beats": [박...] }
import { withNotes, syllableTimes } from './player/lyrics.js';

const median = (a) => {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const percent = (n, d) => (d ? (100 * n) / d : null);

/** tol초 안에서 가까운 것부터 일대일로 짝짓는다: [[정답, 찾은 것]] */
export function pair(truth, found, tol) {
  const cands = [];
  truth.forEach((t, i) => found.forEach((f, j) => { if (Math.abs(f - t) <= tol) cands.push([Math.abs(f - t), i, j]); }));
  cands.sort((a, b) => a[0] - b[0]);
  const usedT = new Set(), usedF = new Set(), out = [];
  for (const [, i, j] of cands) {
    if (usedT.has(i) || usedF.has(j)) continue;
    usedT.add(i); usedF.add(j);
    out.push([truth[i], found[j]]);
  }
  return out;
}

/** 시작 시각 비교. 검출률은 ±hit초, 오차는 ±0.15초 안에서 짝지은 것으로 잰다 (음수면 이르다). */
export function onsetScore(truth, found, hit = 0.05) {
  const hits = pair(truth, found, hit).length;
  const errors = pair(truth, found, Math.max(hit, 0.15)).map(([t, f]) => 1000 * (f - t));
  return {
    recall: percent(hits, truth.length),
    precision: percent(hits, found.length),
    errorMs: errors.length ? errors.reduce((a, b) => a + b, 0) / errors.length : null,
  };
}

/** 박 검출 F값(0~1)과, 정답 대비 빠르기 배율 (2면 두 배로, 0.5면 절반으로 센 것). */
export function beatScore(truth, found, tol = 0.07) {
  const hits = pair(truth, found, tol).length;
  const gaps = (a) => median(a.slice(1).map((x, i) => x - a[i]));
  const t = gaps(truth), f = gaps(found);
  return { f: truth.length + found.length ? (2 * hits) / (truth.length + found.length) : null, ratio: t && f ? t / f : null };
}

export function truthMetrics(chart, truth) {
  const [a, b] = truth.segment ?? [];
  if (!(a < b)) throw new Error('truth.json의 segment가 [시작, 끝] 꼴이 아닙니다.');
  const inside = (list) => list.filter((t) => t >= a && t <= b);
  // 구간 경계에 걸친 것이 헛것으로 세어지지 않게, 찾은 쪽은 정답이 있는 범위에서만 센다
  const near = (list, ref, tol) => list.filter((t) => t >= ref[0] - tol && t <= ref[ref.length - 1] + tol);
  const out = {};

  const notes = inside((truth.notes ?? []).map((n) => n.t));
  if (notes.length) out.noteOnset = onsetScore(notes, near(chart.notes.map((n) => n.t), notes, 0.05));

  // 음절 시작 후보(onsets): 같은 음이 이어져 노트로는 합쳐진 음절도 나뉘어 있는지
  const marks = inside(truth.syllables ?? []);
  if (marks.length && chart.onsets) out.onset = onsetScore(marks, near(chart.onsets, marks, 0.05));

  const beats = inside(truth.beats ?? []);
  if (beats.length > 1) out.beat = beatScore(beats, near(chart.tempo?.beats ?? [], beats, 0.07));

  const starts = inside(truth.lines ?? []);
  const lines = chart.lyrics?.lines ?? [];
  if (starts.length && lines.length) {
    // 줄은 3초까지 어긋날 수 있다고 보고 짝짓는다. 그보다 멀면 못 찾은 줄로 센다
    const pairs = pair(starts, lines.map((l) => l.t), 3);
    out.line = { matched: pairs.length, total: starts.length, errorMs: median(pairs.map(([t, f]) => 1000 * Math.abs(f - t))) };

    const syllables = inside(truth.syllables ?? []);
    if (syllables.length) {
      const errors = [];
      let compared = 0, counted = 0;
      starts.forEach((s, i) => {
        const real = syllables.filter((t) => t >= s - 0.05 && t < (starts[i + 1] ?? Infinity) - 0.05);
        if (real.length) counted++;
        const hit = pairs.find(([t]) => t === s);
        if (!real.length || !hit) return;
        const shown = syllableTimes(withNotes(lines.find((l) => l.t === hit[1]), chart.notes));
        if (shown.length !== real.length) return;   // 음절 수가 다르면 어느 글자인지 알 수 없다
        compared++;
        real.forEach((t, k) => errors.push(1000 * Math.abs(shown[k] - t)));
      });
      const within = (ms) => percent(errors.filter((e) => e <= ms).length, errors.length);
      out.syllable = { lines: compared, totalLines: counted, errorMs: median(errors), within100: within(100), within300: within(300) };
    }
  }
  return out;
}
