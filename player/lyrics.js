// 가사 줄의 색 채움과 음절 계산. 플레이어 화면과 Node(평가)에서 함께 쓰는 순수 로직.

const HANGUL = /[가-힣]/;

/**
 * 음절마다 줄에서 시작하는 가로 위치(0~1). 한글은 글자가 음절이고, 영어는 모음 덩어리로 센다(근사).
 * 글자 폭은 한글 1, 나머지 0.5로 본다.
 */
export function syllableStarts(text) {
  const width = (c) => (HANGUL.test(c) ? 1 : 0.5);
  const total = [...text].reduce((a, c) => a + width(c), 0);
  const out = [];
  let x = 0;
  for (const [token] of text.matchAll(/[가-힣]|[A-Za-z']+|[^가-힣A-Za-z']+/g)) {
    if (HANGUL.test(token)) out.push(x / total);
    else if (/[A-Za-z]/.test(token)) {
      // 묵음 e: like, comes, loved (boxes, wanted, little은 소리가 난다)
      const silentE = /([^aeiouy]e|[^aeiouysxzcgh]es|[^aeiouytd]ed)$/i.test(token) && !/[^aeiouy]le$/i.test(token);
      let vowels = [...token.matchAll(/[aeiouy]+/gi)].map((m) => m.index);
      if (silentE && vowels.length > 1) vowels = vowels.slice(0, -1);
      const count = Math.max(1, vowels.length);
      for (let i = 0; i < count; i++) out.push((x + (token.length * 0.5 * i) / count) / total);
    }
    for (const c of token) x += width(c);
  }
  return out;
}

const width = (s) => [...s].reduce((a, c) => a + (HANGUL.test(c) ? 1 : 0.5), 0);

/**
 * 음절 count개를 시작 후보 marks(초)에 순서대로 놓는다. 첫 음절은 marks[0]이다.
 *
 * 수가 같으면 일대일이다. 다르면 두 가지를 비용이 가장 적게 섞는다:
 *   - 후보를 건너뛴다: 한 글자를 여러 음으로 부른 곳. 사이가 짧은 후보부터 버린다.
 *   - 한 칸에 음절을 여럿 넣는다: 시작을 못 찾은 음절. 긴 칸에 넣되, 줄의 마지막 칸은 길게 끄는
 *     음일 때가 많으므로 뒤로 미룬다.
 */
export function assignSyllables(count, marks, end) {
  if (!count || !marks.length) return [];
  const m = marks.length, at = (i) => (i < m ? marks[i] : end);
  if (m === count) return marks.slice();
  const typical = Math.max(0.12, Math.min(0.4, (end - marks[0]) / count));   // 음절 하나의 보통 길이
  const span = (i, j, c) => {
    const each = (at(j) - at(i)) / c;
    return 1.0 * (j - i - 1) + 1.0 * (c - 1) + (c > 1 && j === m ? 0.5 : 0)
      + 0.7 * Math.max(0, Math.log(typical / Math.max(0.01, each)));
  };
  // best[i][k]: 앞 k음절이 marks[i] 앞까지를 채웠을 때의 비용
  const best = Array.from({ length: m + 1 }, () => new Array(count + 1).fill(Infinity));
  const from = Array.from({ length: m + 1 }, () => new Array(count + 1).fill(null));
  best[0][0] = 0;
  for (let i = 0; i < m; i++) {
    for (let k = 0; k < count; k++) {
      if (best[i][k] === Infinity) continue;
      for (let j = i + 1; j <= m; j++) {
        for (let c = 1; k + c <= count; c++) {
          const v = best[i][k] + span(i, j, c);
          if (v < best[j][k + c]) { best[j][k + c] = v; from[j][k + c] = [i, k]; }
        }
      }
    }
  }
  const out = [];
  for (let j = m, k = count; k > 0;) {
    const [i, p] = from[j][k], c = k - p;
    // 긴 칸을 고르게 나누면 끄는 음의 앞 글자까지 늦어진다. 앞은 보통 길이로 부르고 마지막을 끈다고 본다
    const each = Math.min((at(j) - at(i)) / c, typical * 1.2);
    for (let q = c - 1; q >= 0; q--) out.unshift(at(i) + q * each);
    j = i; k = p;
  }
  return out;
}

/**
 * 화면에 그릴 가사 줄. off: 사용자가 정한 가사 싱크(초).
 * keys = [[초, 줄에서의 가로 위치 0~1], ...]: 색 채움이 이 점들을 차례로 지난다.
 * sung = 음절이 불린 시각. syllables와 달리 가사 싱크를 조금 민 만큼은 넣지 않는다 (노트와 견줄 때 쓴다).
 */
export function prepareLine(line, chart, off = 0) {
  // 0.5초 안쪽은 자리는 맞고 취향이나 기기 차이로 미는 것으로 보고 통째로 옮긴다.
  // 그보다 크면 자동으로 맞춘 자리가 틀렸다는 뜻이므로 옮긴 곳의 음절에 다시 맞춘다.
  const again = Math.abs(off) > 0.5 ? off : 0, slide = off - again;
  const t = line.t + again, e = line.e + again;
  const xs = syllableStarts(line.text);
  const notes = chart.notes.filter((n) => n.t + n.d > t && n.t < e);
  const marks = (chart.onsets ?? chart.notes.map((n) => n.t)).filter((o) => o >= t - 0.05 && o < e - 0.05);
  // 줄 첫머리의 소리를 놓쳤어도(후보가 늦게 시작해도) 첫 음절은 줄 시작이나 첫 노트에 놓는다
  const first = Math.max(t, notes[0]?.t ?? t);
  if (!marks.length || marks[0] > first + 0.15) marks.unshift(first);

  // 단어 단위 싱크가 있으면 단어마다 따로 배정해서, 어긋남이 다음 단어로 번지지 않게 한다
  let times = [];
  const words = (line.words ?? []).map(([w, k]) => [w + again, width(line.text.slice(0, k)) / width(line.text)]);
  if (words.length > 1) {
    words.forEach(([w, x], i) => {
      const until = words[i + 1]?.[0] ?? e, upto = words[i + 1]?.[1] ?? Infinity;
      const inside = marks.filter((o) => o > w + 0.08 && o < until - 0.08);
      times.push(...assignSyllables(xs.filter((s) => s >= x - 1e-6 && s < upto - 1e-6).length, [w, ...inside], until));
    });
  }
  if (times.length !== xs.length) times = assignSyllables(xs.length, marks, e);

  // 한 글자는 다음 글자 전까지, 그 사이에 쉬면 소리가 끝나는 데까지 채운다
  const keys = [];
  times.forEach((s, i) => {
    const next = times[i + 1] ?? e;
    let stop = s;
    for (const n of notes) if (n.t < next - 0.02 && n.t + n.d > s) stop = Math.max(stop, Math.min(next, n.t + n.d));
    if (stop - s < 0.05) stop = next;
    keys.push([s, xs[i]], [stop, xs[i + 1] ?? 1]);
  });
  if (!keys.length) keys.push([t, 0], [e, 1]);
  return {
    t: line.t + off, e: line.e + off, text: line.text,
    start: (times[0] ?? t) + slide,   // 첫 음절. 카운트다운이 여기에 맞춘다
    syllables: times.map((s) => s + slide),
    sung: times, from: t, to: e,
    keys: keys.map(([s, x]) => [s + slide, x]),
  };
}

/** 줄의 색 채움 비율 (0~1). line은 prepareLine의 결과. */
export function lineProgress(line, now) {
  const { keys } = line;
  if (now <= keys[0][0]) return 0;
  for (let i = 1; i < keys.length; i++) {
    const [t0, x0] = keys[i - 1], [t1, x1] = keys[i];
    if (now < t1) return x0 + ((x1 - x0) * (now - t0)) / (t1 - t0);
  }
  return 1;
}

const EDGE_S = 0.08;   // 막대 끝에서 이 안쪽이면 이 막대나 다음 막대의 시작과 같은 음절로 본다

/**
 * 노트 막대마다 그 안에서 새로 시작하는 음절의 시각: [[초, ...], ...] (notes와 같은 순서).
 *
 * 같은 음이 이어지는 음절은 채점 때문에 노트 하나로 합쳐 두므로, 화면에서만 나눠 보여 주는 데 쓴다.
 * 가사가 있는 곳은 가사의 음절을 따른다: onsets만 보면 길게 끄는 음이 흔들린 곳에도 선이 생기고,
 * 소리가 이어져 시작점을 못 찾은 음절에는 선이 없다. 가사가 없는 곳은 onsets가 유일한 단서다.
 * lines는 prepareLine의 결과. onsets가 없는 옛 차트에서는 가사만 쓴다.
 */
export function splitNotes(notes, lines, onsets = []) {
  const loose = onsets.filter((o) => !lines.some((l) => o >= l.from - 0.05 && o < l.to));
  const starts = [...lines.flatMap((l) => l.sung), ...loose].sort((a, b) => a - b);
  return notes.map((n) => {
    const out = [];
    for (const s of starts) {
      if (s < n.t + EDGE_S || s > n.t + n.d - EDGE_S) continue;
      if (!out.length || s - out[out.length - 1] > 0.05) out.push(s);
    }
    return out;
  });
}
