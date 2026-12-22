// 정답 구간 지표와 가사 음절 검사
import test from 'node:test';
import assert from 'node:assert/strict';
import { pair, onsetScore, beatScore, truthMetrics } from '../metrics.mjs';
import { syllableStarts, syllableTimes, withNotes } from '../player/lyrics.js';

const near = (a, b, tol = 1e-6) => assert.ok(Math.abs(a - b) <= tol, `${a} != ${b}`);

test('짝짓기: 하나를 두 번 쓰지 않는다', () => {
  assert.deepEqual(pair([1, 1.04], [1.03], 0.05), [[1.04, 1.03]]);
});

test('노트 시작: 검출률, 정밀도, 이른 방향의 오차', () => {
  const s = onsetScore([1, 2, 3, 4], [0.98, 1.98, 2.9, 5]);
  near(s.recall, 50);
  near(s.precision, 50);
  near(s.errorMs, (-20 - 20 - 100) / 3);   // 100ms 이른 것은 검출은 아니지만 오차에는 들어간다
});

test('박: 두 배 빠르기로 센 것을 알아본다', () => {
  const truth = [0, 1, 2, 3, 4].map((x) => x * 0.5);
  near(beatScore(truth, truth).f, 1);
  const double = Array.from({ length: 9 }, (_, i) => i * 0.25);
  near(beatScore(truth, double).ratio, 2);
  assert.ok(beatScore(truth, double).f < 0.8);
});

test('음절 수: 한글은 글자, 영어는 모음 덩어리', () => {
  assert.equal(syllableStarts('헤어진 다음날, 네').length, 7);
  assert.equal(syllableStarts('When the sun comes up').length, 5);
  assert.equal(syllableStarts('loved boxes wanted little like').length, 1 + 2 + 2 + 2 + 1);
  assert.equal(syllableStarts('같은 day').length, 3);
});

test('음절 시각: 색 채움이 그 글자에 닿는 때', () => {
  // 0.5초짜리 노트 네 개에 네 글자
  const notes = [0, 1, 2, 3].map((i) => ({ t: 10 + i * 0.5, d: 0.5 }));
  const times = syllableTimes(withNotes({ t: 10, e: 12, text: '가나다라' }, notes));
  times.forEach((t, i) => near(t, 10 + i * 0.5, 0.011));
});

test('truthMetrics: 정답 구간 밖은 보지 않고, 없는 지표는 내지 않는다', () => {
  const notes = [0, 1, 2, 3].map((i) => ({ t: 10 + i * 0.5, d: 0.5, midi: 60 }));
  const chart = { onsets: [1, 10, 10.5, 11, 11.3], notes: [{ t: 1, d: 1, midi: 60 }, ...notes], tempo: null, lyrics: { lines: [{ t: 10.1, e: 12, text: '가나다라' }] } };
  const m = truthMetrics(chart, { segment: [9, 13], notes, lines: [10], syllables: notes.map((n) => n.t) });
  near(m.noteOnset.recall, 100);
  near(m.noteOnset.precision, 100);
  near(m.onset.recall, 75);
  near(m.onset.precision, 75);
  near(m.line.errorMs, 100, 1e-3);
  assert.equal(m.syllable.lines, 1);
  assert.ok(m.syllable.errorMs < 120);
  assert.equal(m.beat, undefined);
  assert.throws(() => truthMetrics(chart, {}), /segment/);
});
