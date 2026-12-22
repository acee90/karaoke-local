// 가사 줄의 색 채움과 음절 계산. 플레이어 화면과 Node(평가)에서 함께 쓰는 순수 로직.

const HANGUL = /[가-힣]/;

/** 가사 줄에 그 줄에서 부르는 노트를 붙인다. off: 가사를 늦추는 시간(초). */
export function withNotes(line, notes, off = 0) {
  const t = line.t + off, e = line.e + off;
  const segs = notes.filter((n) => n.t >= t - 0.15 && n.t < e);
  return { t, e, text: line.text, segs, total: segs.reduce((a, n) => a + n.d, 0) };
}

/** 줄의 색 채움 비율. 글자별 타이밍이 없어서, 그 줄에서 실제 노래가 나오는 구간을 따라 채운다. */
export function lineProgress(line, now) {
  if (now <= line.t) return 0;
  if (now >= line.e) return 1;
  if (!line.total) return (now - line.t) / (line.e - line.t);
  let acc = 0;
  for (const n of line.segs) {
    if (now >= n.t + n.d) acc += n.d;
    else if (now > n.t) acc += now - n.t;
  }
  return acc / line.total;
}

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

/** 화면의 색 채움이 각 음절에 닿는 시각(초). line은 withNotes의 결과. */
export function syllableTimes(line) {
  const times = [];
  let now = line.t;
  for (const x of syllableStarts(line.text)) {
    while (now < line.e && lineProgress(line, now) <= x) now += 0.005;
    times.push(now);
  }
  return times;
}
