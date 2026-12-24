// 정답 구간 지표와 가사 음절 검사
import test from 'node:test';
import assert from 'node:assert/strict';
import { pair, onsetScore, beatScore, truthMetrics } from '../metrics.mjs';
import { syllableStarts, prepareLine, lineProgress, assignSyllables, splitNotes } from '../player/lyrics.js';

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

test('색 채움: 길게 끄는 끝 음은 한 글자만 차지한다', () => {
  // 앞 7음절은 0.2초씩, 마지막은 2초. 예전에는 마지막 글자가 시작될 때 41%만 차 있었다
  const notes = Array.from({ length: 8 }, (_, i) => ({ t: 10 + i * 0.2, d: i === 7 ? 2 : 0.2 }));
  const line = prepareLine({ t: 10, e: 13.6, text: '가나다라마바사아' }, { notes, onsets: notes.map((n) => n.t) });
  line.syllables.forEach((t, i) => near(t, 10 + i * 0.2));
  near(lineProgress(line, 11.4), 7 / 8);
  near(lineProgress(line, 12.4), 7.5 / 8);
  near(lineProgress(line, 9), 0);
  near(lineProgress(line, 13.5), 1);
});

test('색 채움: 쉬는 동안에는 멈추고, 가사 싱크를 조금 밀면 통째로 옮긴다', () => {
  const chart = { notes: [{ t: 10, d: 0.5 }, { t: 12, d: 0.5 }], onsets: [10, 12] };
  const line = prepareLine({ t: 10, e: 12.7, text: '가나' }, chart);
  near(lineProgress(line, 10.6), 0.5);
  near(lineProgress(line, 11.9), 0.5);
  assert.deepEqual(prepareLine({ t: 10, e: 12.7, text: '가나' }, chart, 0.25).syllables, [10.25, 12.25]);
  // 크게 옮기면 자동으로 맞춘 자리가 틀렸다는 뜻이므로 그 자리의 음절에 다시 맞춘다
  near(prepareLine({ t: 8.1, e: 10.8, text: '가나' }, chart, 1.9).syllables[1], 12);
});

test('음절 배정: 놓친 시작점과 헛것이 있어도 순서대로 놓는다', () => {
  // 가-나-(다 놓침)-라: 두 배로 긴 칸에 두 글자가 들어간다
  const t = assignSyllables(4, [0, 0.3, 0.9], 1.2);
  [0, 0.3, 0.6, 0.9].forEach((x, i) => near(t[i], x, 0.07));
  // 한 글자를 세 음으로 꺾은 곳(0.3~0.46): 그 안에 한 글자만 놓고 양쪽은 지킨다
  const bent = assignSyllables(3, [0, 0.3, 0.38, 0.46, 0.9], 1.2);
  assert.ok(bent[0] === 0 && bent[1] >= 0.3 && bent[1] <= 0.46 && bent[2] === 0.9, `${bent}`);
  assert.equal(assignSyllables(9, [5], 5.1).length, 9);
  assert.deepEqual(assignSyllables(0, [1], 2), []);
});

test('색 채움: 단어 시각이 있으면 단어마다 따로 맞춘다', () => {
  const notes = [{ t: 10, d: 2 }];
  const line = prepareLine({ t: 10, e: 12, text: '가나 다라', words: [[10, 0], [11, 3]] }, { notes, onsets: [10] });
  near(line.syllables[2], 11);
  assert.equal(line.syllables.length, 4);
  assert.ok(line.syllables[1] < 11 && line.syllables[3] > 11);
});

test('음절 선: 합쳐진 막대 안에서 시작하는 음절만, 가사가 없으면 onsets로', () => {
  const notes = [{ t: 10, d: 1.2 }, { t: 11.2, d: 2 }, { t: 20, d: 1 }];
  // 다의 시작은 못 찾았고(10.8), 끄는 라가 흔들려 헛것(12.2)이 있다. 20초부터는 가사가 없다
  const chart = { notes, onsets: [10, 10.4, 11.2, 12.2, 20, 20.5] };
  const src = { t: 10, e: 13.2, text: '가나다라', words: [[10, 0], [10.4, 1], [10.8, 2], [11.2, 3]] };
  const want = [[10.4, 10.8], [], [20.5]];
  const split = (off) => splitNotes(notes, [prepareLine(src, chart, off)], chart.onsets);
  assert.deepEqual(split(0), want);
  assert.deepEqual(split(0.3), want);   // 가사만 조금 밀어도 선은 막대에 붙어 있다
  assert.deepEqual(splitNotes(notes, [], chart.onsets), [[10.4], [12.2], [20.5]]);
  assert.deepEqual(splitNotes(notes, []), [[], [], []]);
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
