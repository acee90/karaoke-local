// 지연 재기 로직 확인: node --test latency.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { OnsetDetector, estimateLatency, TICK_PERIOD } from './player/latency.js';

const SR = 48000;
const ticks = Array.from({ length: 8 }, (_, i) => 1 + i * TICK_PERIOD);

/** 잡음과 50Hz 험 위에 times 시각마다 박수(감쇠하는 잡음)를 넣어 검출기에 흘린다. */
function detect(times, { gain = 0.3, noise = 0.001, hum = 0.02 } = {}) {
  let seed = 1;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
  const x = Float32Array.from({ length: SR * 8 }, (_, i) => noise * rnd() + hum * Math.sin((2 * Math.PI * 50 * i) / SR));
  for (const t of times) for (let i = 0; i < SR * 0.1; i++) x[Math.round(t * SR) + i] += gain * rnd() * Math.exp(-i / (SR * 0.015));
  const det = new OnsetDetector(), out = [];
  for (let p = 0; p + 128 <= x.length; p += 128) {
    const o = det.push(x.subarray(p, p + 128), p / SR, SR);
    if (o != null) out.push(o);
  }
  return out;
}

test('여러 지연을 5ms 안쪽으로 잰다', () => {
  for (const d of [-0.1, 0, 0.12, 0.35]) {
    const onsets = detect(ticks.map((t) => t + d));
    assert.equal(onsets.length, 8);
    assert.ok(Math.abs(estimateLatency(ticks, onsets).offset - d) < 0.005, `${d}`);
  }
});

test('박수가 흔들리고 빠지고 엉뚱한 소리가 섞여도 잰다', () => {
  const jitter = [0.02, -0.025, 0.01, -0.01, 0.03, -0.02, 0.005, 0];
  const claps = ticks.map((t, i) => t + 0.15 + jitter[i]).filter((_, i) => i !== 3);
  const r = estimateLatency(ticks, detect([...claps, 0.5, ticks[3] + 0.38]));
  assert.ok(Math.abs(r.offset - 0.15) < 0.02);
  assert.equal(r.hits, 7);
});

test('소리가 없거나 박자와 무관하면 값을 내지 않는다', () => {
  assert.deepEqual(estimateLatency(ticks, detect([])), { error: 'silent' });
  assert.deepEqual(estimateLatency(ticks, detect([1.1, 2.3, 3.0, 4.6, 5.1, 6.6])), { error: 'scattered' });
  // 범위를 벗어난 지연
  assert.deepEqual(estimateLatency(ticks, ticks.map((t) => t + 0.47)), { error: 'scattered' });
});
