// 음정 검출과 채점 검사: node --test tests/pitch.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { detectPitch, freqToMidi, foldDiff, prepareNotes, Scorer } from '../player/pitch.js';

const SR = 48000;
const midiToFreq = (m) => 440 * 2 ** ((m - 69) / 12);
const MELODY = [60, 62, 64, 65, 67, 65, 64, 62];
const NOTES = prepareNotes(MELODY.map((midi, i) => ({ t: 1 + i, d: 0.8, midi, pitch: midi, v: 0.8 })));
const target = (t) => NOTES.find((n) => t >= n.t && t < n.t + n.d)?.midi ?? null;

/** from초부터 끝까지 sing(t)대로 부른다. */
function sing(sc, voice, from = 0) {
  for (let t = from; t < 10; t += 1 / 60) sc.push(t, voice(t));
  sc.finish();
  return sc.summary();
}
const off = (semi) => (t) => (target(t) == null ? null : target(t) + semi);

test('검출기: 배음 섞인 소리의 음높이를 0.1반음 안에서 찾는다', () => {
  for (const midi of [45, 57, 69, 81]) {
    const f = midiToFreq(midi);
    const buf = Float32Array.from({ length: 2048 }, (_, i) =>
      [1, 2, 3, 4].reduce((s, k) => s + Math.sin((2 * Math.PI * k * f * i) / SR) / k, 0) * 0.2);
    assert.ok(Math.abs(freqToMidi(detectPitch(buf, SR).freq) - midi) < 0.1, `midi ${midi}`);
  }
  assert.equal(detectPitch(new Float32Array(2048), SR), null);
});

test('foldDiff: 옥타브 차이는 무시한다', () => {
  assert.equal(foldDiff(72, 60), 0);
  assert.equal(foldDiff(59, 72), -1);
  assert.equal(foldDiff(61, 72), 1);
});

test('채점: 정확하면 100점, 한 옥타브 아래도 100점', () => {
  assert.ok(sing(new Scorer(NOTES), off(0)).score > 99.9);
  assert.ok(sing(new Scorer(NOTES), off(-12)).score > 99.9);
});

test('채점: 허용 범위가 넓어지지 않았다', () => {
  // 0.6반음까지 정확, 1.1반음까지 절반. 그 바로 바깥을 확인한다
  const half = sing(new Scorer(NOTES), off(0.7)).score;
  assert.ok(half > 60 && half < 80, `0.7반음: ${half}`);
  assert.equal(sing(new Scorer(NOTES), off(1.2)).score, 0);
  assert.equal(sing(new Scorer(NOTES), () => null).score, 0);
});

test('채점: 노트의 절반만 부르면 만점이 아니다', () => {
  const { score } = sing(new Scorer(NOTES), (t) => (t % 1 < 0.4 ? target(t) : null));
  assert.ok(score > 60 && score < 80, `${score}`);
});

test('건너뛴 노트는 점수에서 빼고 따로 센다', () => {
  const sc = new Scorer(NOTES);
  sc.resetFrom(4.9);
  const s = sing(sc, off(0), 4.9);
  assert.ok(s.score > 99.9);
  assert.equal(s.skipped, 4);
});

test('처음으로 되감으면 콤보와 음정 편향도 지워진다', () => {
  const sc = new Scorer(NOTES);
  assert.equal(sing(sc, off(0.5)).maxCombo, NOTES.length);
  sc.resetFrom(0);
  const s = sing(sc, () => null);
  assert.deepEqual([s.score, s.maxCombo, s.biasCents], [0, 0, 0]);
});
