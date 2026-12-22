// 정답 표시 화면의 로직 검사
import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyMarks, tap, startRefine, shiftAll, notesFromSyllables, problems, toTruth, fromTruth } from '../player/marks.js';

test('두 번째로 찍으면 평균이 되고, 새 표시는 생기지 않는다', () => {
  const m = emptyMarks([0, 10]);
  for (const t of [1, 1.15, 2]) tap(m, 'syllables', t, { line: t === 1 });
  startRefine(m, 'syllables');
  for (const t of [1.04, 1.13, 2.1]) assert.ok(tap(m, 'syllables', t, { refine: true }));
  assert.equal(tap(m, 'syllables', 5, { refine: true }), null);
  assert.deepEqual(m.syllables.map((s) => s.t), [1.02, 1.14, 2.05]);
  assert.ok(problems(m).some((p) => p.text.includes('100ms 다릅니다')));
});

test('저장했다가 불러와도 같다', () => {
  const m = emptyMarks([5, 65]);
  tap(m, 'syllables', 6.5);
  tap(m, 'syllables', 6, { line: true });
  tap(m, 'beats', 7);
  shiftAll(m, 'beats', -0.01);
  m.notes.push({ t: 6, d: 0.4, midi: 64 });
  const truth = toTruth(m);
  assert.deepEqual(truth, { segment: [5, 65], syllables: [6, 6.5], lines: [6], beats: [6.99], notes: [{ t: 6, d: 0.4, midi: 64 }] });
  assert.deepEqual(toTruth(fromTruth(truth)), truth);
});

test('음절에서 노트를 만든다: 다음 음절이나 소리가 끊기는 곳에서 끝난다', () => {
  const midi = Array(300).fill(null);
  for (let k = 100; k < 200; k++) midi[k] = k < 150 ? 60.1 : 64.2;
  const m = emptyMarks([0, 3]);
  for (const t of [1, 1.5, 2.5]) tap(m, 'syllables', t);
  assert.deepEqual(notesFromSyllables(m, { hop: 0.01, midi }), [{ t: 1, d: 0.5, midi: 60 }, { t: 1.5, d: 0.5, midi: 64 }]);
});

test('가사와 음절 수가 다른 줄을 알려 준다', () => {
  const m = emptyMarks([0, 10]);
  [1, 1.5, 2].forEach((t, i) => tap(m, 'syllables', t, { line: i === 0 }));
  const lines = [{ t: 1.2, e: 3, text: '가나다라' }];
  assert.ok(problems(m, lines).some((p) => p.text.includes('찍은 음절 3개, 가사 4개')));
  tap(m, 'syllables', 2.5);
  assert.deepEqual(problems(m, lines), []);
});
