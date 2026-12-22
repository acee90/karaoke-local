// 마이크로 부를 때 쓰는 로직: 분석 시각, 점 표시, 지연 재기, 스피커 소리 감지
import test from 'node:test';
import assert from 'node:assert/strict';
import { analysisWindow, analyzeFrame, detectPitch, freqToMidi } from '../player/pitch.js';
import { PitchTrail, pitchRange } from '../player/trail.js';
import { METHODS, measureDelay } from '../player/latency.js';
import { detectBleed, MIC_S, MAX_LAG_S } from '../player/bleed.js';

const near = (a, b, tol) => assert.ok(Math.abs(a - b) <= tol, `${a} != ${b} (±${tol})`);
/** 되풀이해도 같은 난수 (-1~1) */
const noise = (seed) => () => {   // mulberry32: 씨앗이 다르면 서로 무관하다
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 2 ** 31 - 1;
};

test('음이 바뀐 시각이 한쪽으로 치우치지 않는다', () => {
  const SR = 48000, WIN = analysisWindow(SR), at = 0.5;
  // 올라갈 때와 내려갈 때의 평균을 본다: 판정이 넘어가는 문턱 때문에 한쪽만 보면 몇 ms 어긋난다
  const changeAt = (f1, f2) => {
    let phase = 0;
    const x = Float32Array.from({ length: SR }, (_, i) => 0.3 * Math.sin((phase += (2 * Math.PI * (i / SR < at ? f1 : f2)) / SR)));
    const mid = freqToMidi(Math.sqrt(f1 * f2));
    let change = null;
    for (let p = 0; p + WIN < SR && change == null; p += 48) {
      const r = detectPitch(x.subarray(p, p + WIN), SR);
      if (r && (freqToMidi(r.freq) > mid) === (f2 > f1) && (p + WIN / 2) / SR > at - 0.05) change = (p + WIN / 2) / SR;
    }
    return change;
  };
  for (const [lo, hi] of [[110, 165], [220, 330], [440, 660]]) near((changeAt(lo, hi) + changeAt(hi, lo)) / 2, at, 0.004);
});

test('샘플레이트가 달라도 낮은 음과 높은 음을 잡는다', () => {
  for (const SR of [16000, 24000, 44100, 48000, 88200, 96000, 192000]) {
    const WIN = analysisWindow(SR);
    near(WIN / SR, 0.0427, 0.0002);
    for (const f of [80, 220, 700]) {
      const x = Float32Array.from({ length: WIN }, (_, i) => 0.3 * (Math.sin((2 * Math.PI * f * i) / SR) + 0.5 * Math.sin((4 * Math.PI * f * i) / SR)));
      near(analyzeFrame(x, SR).midi, freqToMidi(f), 0.1);
    }
  }
});

const run = (frames, near_ = 60) => {
  const tr = new PitchTrail();
  return frames.map(([m, alts], i) => tr.push(i / 60, m, alts ?? null, near_)).filter(Boolean).map((p) => p.m);
};

test('점: 틀리게 부르면 틀린 자리에 찍힌다', () => {
  // 후보 중에 정답(60)이 있어도 처음부터 이어 부른 57을 그린다
  assert.ok(run(Array(20).fill([57, [60]])).every((m) => m === 57));
});

test('점: 한 프레임짜리 튐은 빼고, 정말 바뀐 음은 따라간다', () => {
  const f = Array.from({ length: 40 }, (_, i) => (i === 10 ? [67.3] : i < 20 ? [60] : [64]));
  assert.deepEqual([...new Set(run(f))], [60, 64]);
  // 낮은 음으로 잘못 잡힌 프레임(48)에서는 이어지던 60을 고른다
  assert.ok(run(Array.from({ length: 30 }, (_, i) => (i === 9 || i === 10 ? [48, [60]] : [60]))).every((m) => m === 60));
  // 대체 후보로 옛 음이 남아 있어도, 음이 바뀐 채 이어지면 새 음으로 옮긴다
  assert.equal(run(Array.from({ length: 40 }, (_, i) => (i < 10 ? [60] : [55, [60]]))).at(-1), 55);
});

test('점: 한 옥타브 아래로 부르면 노트 옆에 그리되, 잠깐 튄 옥타브는 숨기지 않는다', () => {
  assert.ok(run(Array(90).fill([48])).every((m) => m === 60));
  const out = run(Array.from({ length: 90 }, (_, i) => (i >= 60 && i < 70 ? [72] : [60])));
  assert.ok(out.includes(72));
});

test('세로 범위는 튄 노트 하나에 끌려가지 않는다', () => {
  const notes = [{ midi: 60 }, { midi: 67 }, { midi: 91 }];
  const r = pitchRange(notes, { low: 60, high: 72 }, 2);
  assert.deepEqual(r, { lo: 59, hi: 77 });
  assert.ok(pitchRange(notes, null).hi > 91);
});

/** 박마다 delays[i]초 뒤에 소리가 나는 녹음 */
function clicksRecording(method, delays, level = 0.1, rate = 48000) {
  const cfg = METHODS[method], rnd = noise(1), at = 100;
  const clicks = Array.from({ length: cfg.count }, (_, i) => at + 1 + i * cfg.period);
  const x = Float32Array.from({ length: Math.round((cfg.count * cfg.period + 2) * rate) }, () => 0.0005 * rnd());
  clicks.forEach((c, i) => {
    if (delays[i] == null) return;
    const s = Math.round((c + delays[i] - at) * rate);
    for (let k = 0; k < 0.03 * rate; k++) x[s + k] += level * Math.sin((2 * Math.PI * 1500 * k) / rate) * Math.exp(-k / (0.01 * rate));
  });
  return measureDelay(x, rate, at, clicks, method);
}

test('지연 재기: 이어폰을 마이크에 댄 경우', () => {
  for (const d of [0.012, 0.18, 0.55]) {
    const r = clicksRecording('loop', Array(8).fill(d));
    assert.ok(r.ok, r.reason);
    near(r.delay, d, 0.002);
  }
  const some = clicksRecording('loop', [0.1, 0.1, 0.5, 0.1, 0.1, null, 0.1, 0.1]);   // 한 번은 잡음, 한 번은 안 들림
  near(some.delay, 0.1, 0.002);
  assert.equal(clicksRecording('loop', Array(8).fill(null)).reason, 'quiet');
  assert.equal(clicksRecording('loop', [0.1, 0.5, 0.2, 0.7, 0.05, 0.6, 0.3, 0.4]).reason, 'unsteady');
});

test('지연 재기: 박자에 맞춰 소리 낸 경우', () => {
  const human = [0.02, -0.03, 0.01, 0.035, -0.015, 0.005, -0.02, 0.025, 0, -0.01, 0.015, -0.03];
  for (const d of [0, 0.15, 0.4]) {
    const r = clicksRecording('tap', human.map((h) => d + h));
    assert.ok(r.ok, r.reason);
    near(r.delay, d, 0.012);
  }
  assert.equal(clicksRecording('tap', Array(12).fill(0.05)).reason, 'leak');
});

test('스피커 소리: 섞이면 알아채고, 같은 음을 부른 목소리는 섞인 것으로 보지 않는다', () => {
  const rate = 48000, n = Math.round(MIC_S * rate), pre = Math.round(MAX_LAG_S * rate), lag = Math.round(0.12 * rate);
  const rnd = noise(7), hiss = noise(11);
  const tone = (f, ph) => (i) => [1, 2, 3, 4].reduce((s, h) => s + Math.sin((2 * Math.PI * f * h * i) / rate + ph * h) / h, 0);
  const chord = [tone(220, 0), tone(277, 1), tone(330, 2)];
  let env = 0;
  const ref = Float32Array.from({ length: n + pre }, (_, i) => {
    env = i % 12000 === 0 ? 1 : env * 0.9995;   // 화음 위에 0.25초마다 드럼
    return 0.05 * chord.reduce((s, c) => s + c(i), 0) + 0.1 * env * rnd();
  });
  let ph = 0;   // 비브라토가 있는 목소리
  const sung = Float32Array.from({ length: n }, (_, i) => {
    ph += (2 * Math.PI * 220 * 2 ** ((0.3 * Math.sin((2 * Math.PI * 5.5 * i) / rate)) / 12)) / rate;
    return [1, 2, 3, 4, 5].reduce((s, h) => s + Math.sin(h * ph) / h, 0);
  });
  const voice = (i) => sung[i];
  const mic = (speaker, sing) => Float32Array.from({ length: n }, (_, i) => speaker * ref[pre + i - lag] + sing * voice(i) + 0.0003 * hiss());
  for (const [speaker, sing] of [[0.3, 0], [0.3, 0.03]]) {
    const r = detectBleed(mic(speaker, sing), ref, rate);
    assert.ok(r.bleed, JSON.stringify(r));
    near(r.lag, 0.12, 0.001);
  }
  for (const [speaker, sing] of [[0, 0], [0, 0.05], [0.002, 0]]) {
    const r = detectBleed(mic(speaker, sing), ref, rate);
    assert.ok(!r.bleed, JSON.stringify(r));
  }
});
