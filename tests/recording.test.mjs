// 마이크 녹음 저장과 다시 채점 검사
import test from 'node:test';
import assert from 'node:assert/strict';
import { Recorder, encodeWav, decodeWav, rescore } from '../player/recording.js';

const RATE = 48000, CHUNK = 4096;
const MELODY = [60, 62, 64, 65, 67, 65, 64, 62];
const chart = {
  notes: MELODY.map((midi, i) => ({ t: 1 + i, d: 0.8, midi, pitch: midi, v: 0.8 })),
  f0: { hop: 0.01, midi: [] },
};

/** 오디오 시계 clock부터 곡 위치 from~to를 부른다. shift: 음을 이만큼(반음) 옮겨 부름 */
function singInto(rec, clock, from, to, shift = 0) {
  rec.log(clock, 'play', { t: from });
  let phase = 0;
  const total = Math.floor(((to - from) * RATE) / CHUNK);
  for (let c = 0; c < total; c++) {
    const out = new Int16Array(CHUNK);
    for (let i = 0; i < CHUNK; i++) {
      const t = from + (c * CHUNK + i) / RATE;
      const n = chart.notes.find((x) => t >= x.t && t < x.t + x.d);
      if (!n) continue;
      phase += (2 * Math.PI * 440 * 2 ** ((n.midi + shift - 69) / 12)) / RATE;
      out[i] = 8000 * Math.sin(phase);
    }
    rec.add(out, clock + (c * CHUNK) / RATE, RATE, clock - from);
  }
}
const roundtrip = (rec) => decodeWav(encodeWav(rec.samples(), {
  song: '곡', sampleRate: RATE, key: rec.key, runs: rec.runs, ops: rec.ops,
}));

test('WAV에 소리와 정보가 그대로 남는다', () => {
  const { samples, meta } = decodeWav(encodeWav(Int16Array.from([0, 16384, -32768]), { sampleRate: RATE, song: '삭제' }));
  assert.deepEqual([...samples], [0, 0.5, -1]);
  assert.equal(meta.song, '삭제');
  assert.throws(() => decodeWav(new ArrayBuffer(4)), /녹음 파일이 아닙니다/);
});

test('정확히 부른 녹음은 100점, 3반음 틀린 녹음은 0점', () => {
  for (const [shift, lo, hi] of [[0, 99, 100.001], [3, 0, 1]]) {
    const rec = new Recorder();
    singInto(rec, 5, 0, 10, shift);
    const { score } = rescore(roundtrip(rec), chart);
    assert.ok(score >= lo && score <= hi, `${shift}반음: ${score}`);
  }
});

test('일시정지, 되감기, 건너뛰기, 키 변경을 재현한다', () => {
  const rec = new Recorder();
  singInto(rec, 5, 0, 3, 3);          // 앞의 세 음을 틀리게 부르고
  rec.log(8.1, 'reset', { t: 0.5 });  // 되감아서
  singInto(rec, 20, 0.5, 2.9);        // 두 음을 맞게 부른 뒤 멈췄다가
  rec.log(23, 'key', { key: 2, t: 2.9 });
  singInto(rec, 30, 2.9, 4.9, 2);     // 키를 올려 두 음을 부르고
  rec.log(33, 'reset', { t: 6.9 });   // 두 음을 건너뛰고
  singInto(rec, 40, 6.9, 10, 2);
  assert.equal(rec.runs.length, 4);
  const s = rescore(roundtrip(rec), chart);
  assert.ok(s.score > 99, `${s.score}`);
  assert.equal(s.skipped, 2);
});
