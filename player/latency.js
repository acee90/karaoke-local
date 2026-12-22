// 지연 재기의 계산. 박자 소리를 낸 시각과 마이크 녹음을 비교해, 소리가 나가서 마이크로
// 돌아오기까지(출력 지연 + 입력 지연) 걸린 시간을 구한다. 순수 로직.

const HOP_S = 0.001;

/** 방식별 설정. 시각은 초. */
export const METHODS = {
  // 이어폰(또는 스피커) 소리를 마이크가 직접 듣는다: 사람의 박자 오차가 없다
  loop: { period: 0.9, skip: 0, count: 8, lo: 0.002, hi: 0.8, minHits: 6, maxSpread: 0.015 },
  // 박자에 맞춰 사람이 소리를 낸다. 사람은 박보다 조금 이르게도 내므로 앞쪽도 본다
  tap: { period: 1.0, skip: 4, count: 12, lo: -0.25, hi: 0.7, minHits: 8, maxSpread: 0.06 },
};

/** 1ms마다의 소리 크기 (2ms 창 RMS) */
function envelope(samples, rate) {
  const hop = rate * HOP_S, n = Math.floor(samples.length / hop) - 2;
  const out = new Float32Array(Math.max(0, n));
  for (let i = 0; i < n; i++) {
    const a = Math.round(i * hop), b = Math.round((i + 2) * hop);
    let s = 0;
    for (let k = a; k < b; k++) s += samples[k] * samples[k];
    out[i] = Math.sqrt(s / (b - a));
  }
  return out;
}

const quantile = (a, q) => a.slice().sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * q))];

/**
 * samples: 이어진 마이크 소리, at: 첫 샘플의 오디오 시계 시각, clicks: 박자 소리를 낸 시각들.
 * 반환: { ok, delay, spread, hits, total, reason }. delay는 초.
 */
export function measureDelay(samples, rate, at, clicks, method) {
  const cfg = METHODS[method];
  const env = envelope(samples, rate);
  const floor = quantile([...env], 0.3) + 1e-5;
  const delays = [];
  for (const c of clicks) {
    const a = Math.max(0, Math.round((c + cfg.lo - at) / HOP_S)), b = Math.min(env.length, Math.round((c + cfg.hi - at) / HOP_S));
    let peak = 0;
    for (let i = a; i < b; i++) peak = Math.max(peak, env[i]);
    if (peak < floor * 5 || peak < 0.002) continue;   // 이 박에는 소리가 없었다
    let i = a;
    while (env[i] < peak * 0.25) i++;
    if (i === a && a > 0 && env[a - 1] >= peak * 0.25) continue;   // 앞에서부터 이어지던 소리
    delays.push(at + i * HOP_S + HOP_S - c);
  }
  const out = { ok: false, delay: null, spread: null, hits: delays.length, total: clicks.length, reason: null };
  if (delays.length < cfg.minHits) return { ...out, reason: 'quiet' };
  const mid = quantile(delays, 0.5);
  const near = delays.filter((d) => Math.abs(d - mid) <= cfg.maxSpread * 2);
  const spread = quantile(near.map((d) => Math.abs(d - mid)), 0.5);
  Object.assign(out, { delay: mid, spread });
  if (near.length < cfg.minHits || spread > cfg.maxSpread) return { ...out, reason: 'unsteady' };
  // 사람은 이렇게 고르게 칠 수 없다: 박자 소리 자체가 마이크로 들어온 것
  if (method === 'tap' && spread < 0.003) return { ...out, reason: 'leak' };
  return { ...out, ok: true };
}
