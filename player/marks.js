// 정답 표시(truth.json)를 다루는 순수 로직. 화면(mark.js)과 검사에서 함께 쓴다.
//
// marks = { segment: [시작, 끝], syllables: [{ t, line, taps }], beats: [{ t, taps }], notes: [{ t, d, midi }] }
//   line: 가사 줄의 첫 음절인지, taps: 이번에 찍은 횟수 (저장하지 않는다)
import { syllableStarts } from './lyrics.js';

const PAIR_S = 0.2;          // 두 번째로 찍을 때 같은 것으로 보는 거리
const SPREAD_S = 0.08;       // 두 번 찍은 것이 이보다 벌어지면 다시 볼 것
const round = (x) => Math.round(x * 1000) / 1000;
const byTime = (a, b) => a.t - b.t;

export const emptyMarks = (segment) => ({ segment, syllables: [], beats: [], notes: [] });

/**
 * layer('syllables' | 'beats')에 t를 찍는다. refine이면 새로 만들지 않고, 가까운 표시와 평균을 낸다.
 * 반환: 찍힌 표시. refine인데 가까운 것이 없으면 null.
 */
export function tap(marks, layer, t, { line = false, refine = false } = {}) {
  const list = marks[layer];
  if (!refine) {
    const mark = { t: round(t), taps: 1, ...(layer === 'syllables' ? { line } : {}) };
    list.push(mark);
    list.sort(byTime);
    return mark;
  }
  let best = null;
  for (const m of list) {
    const d = Math.abs(m.t - t);
    // 이미 평균을 낸 표시는 건너뛴다: 빠른 곡에서 옆 음절이 두 번 찍히지 않게
    if (d <= PAIR_S && !m.refined && (!best || d < Math.abs(best.t - t))) best = m;
  }
  if (!best) return null;
  best.spread = Math.abs(best.t - t);
  best.t = round((best.t + t) / 2);
  best.refined = true;
  list.sort(byTime);
  return best;
}

/** 두 번째 찍기를 새로 시작할 때 부른다. */
export function startRefine(marks, layer) {
  for (const m of marks[layer]) { delete m.refined; delete m.spread; }
}

/** 한 층 전체를 dt초 민다. 사람은 늘 비슷하게 이르거나 늦게 누르므로 한꺼번에 고칠 수 있다. */
export function shiftAll(marks, layer, dt) {
  for (const m of marks[layer]) m.t = round(m.t + dt);
}

/**
 * 음절마다 노트 하나를 만든다. 끝은 다음 음절이나 소리가 끊기는 곳, 음높이는 원곡 음높이 곡선의 중앙값.
 * 음높이는 자동으로 뽑은 값이므로 사람이 듣고 고쳐야 정답이 된다.
 */
export function notesFromSyllables(marks, f0, maxGap = 0.15) {
  const { hop, midi } = f0, out = [];
  marks.syllables.forEach((s, i) => {
    const limit = marks.syllables[i + 1]?.t ?? Math.min(s.t + 8, midi.length * hop);
    let last = null;
    const pitches = [];
    for (let k = Math.max(0, Math.round(s.t / hop)); k * hop < limit; k++) {
      if (midi[k] == null) {
        if (k * hop - (last ?? s.t) > maxGap) break;
        continue;
      }
      last = k * hop;
      pitches.push(midi[k]);
    }
    if (!pitches.length) return;   // 음이 없는 음절 (속삭임, 랩)
    pitches.sort((a, b) => a - b);
    out.push({ t: s.t, d: round(Math.max(0.03, Math.min(limit, last + hop) - s.t)), midi: Math.round(pitches[pitches.length >> 1]) });
  });
  return out;
}

/** 저장하기 전에 사람이 다시 볼 곳: [{ t, text }] */
export function problems(marks, lyricLines = []) {
  const out = [];
  const [a, b] = marks.segment;
  for (const [layer, name] of [['syllables', '음절'], ['beats', '박'], ['notes', '노트']]) {
    const list = marks[layer];
    const outside = list.filter((m) => m.t < a || m.t > b);
    if (outside.length) out.push({ t: outside[0].t, text: `구간 밖의 ${name} ${outside.length}개 (평가에서 빠집니다)` });
    list.forEach((m, i) => {
      if (i && m.t - list[i - 1].t < 0.04) out.push({ t: m.t, text: `${name} 두 개가 겹쳐 있습니다` });
      if (m.spread > SPREAD_S) out.push({ t: m.t, text: `${name}: 두 번 찍은 것이 ${Math.round(m.spread * 1000)}ms 다릅니다` });
    });
  }
  const { syllables } = marks;
  if (syllables.length && !syllables[0].line) out.push({ t: syllables[0].t, text: '첫 음절이 줄의 시작이 아닙니다 (줄 첫 음절은 Enter)' });
  const starts = syllables.filter((s) => s.line);
  starts.forEach((s, i) => {
    const count = syllables.filter((x) => x.t >= s.t && x.t < (starts[i + 1]?.t ?? Infinity)).length;
    let near = null;
    for (const l of lyricLines) if (!near || Math.abs(l.t - s.t) < Math.abs(near.t - s.t)) near = l;
    if (!near || Math.abs(near.t - s.t) > 3) return;
    const want = syllableStarts(near.text).length;
    if (count !== want) out.push({ t: s.t, text: `"${near.text}": 찍은 음절 ${count}개, 가사 ${want}개` });
  });
  return out.sort(byTime);
}

export function toTruth(marks) {
  const times = (list) => list.map((m) => m.t);
  const truth = { segment: marks.segment };
  if (marks.syllables.length) truth.syllables = times(marks.syllables);
  const lines = times(marks.syllables.filter((s) => s.line));
  if (lines.length) truth.lines = lines;
  if (marks.beats.length) truth.beats = times(marks.beats);
  if (marks.notes.length) truth.notes = marks.notes.map(({ t, d, midi }) => ({ t, d, midi }));
  return truth;
}

export function fromTruth(truth) {
  const lines = new Set(truth.lines ?? []);
  const times = new Set([...(truth.syllables ?? []), ...lines]);   // 줄 시작만 적힌 파일도 읽는다
  return {
    segment: [...truth.segment],
    syllables: [...times].map((t) => ({ t, line: lines.has(t), taps: 1 })).sort(byTime),
    beats: (truth.beats ?? []).map((t) => ({ t, taps: 1 })).sort(byTime),
    notes: (truth.notes ?? []).map(({ t, d, midi }) => ({ t, d, midi })).sort(byTime),
  };
}
