// 지연 재기: 소리 시작점 검출과 지연 추정. 오디오 스레드와 Node 양쪽에서 쓰는 순수 로직.
import { rmsDb } from './pitch.js';

export const TICK_PERIOD = 0.75;  // 틱 간격 (초). 잴 수 있는 범위(슬라이더 폭 0.6초)보다 길어야 어느 틱에 친 것인지 헷갈리지 않는다
export const LEAD_TICKS = 2;      // 박자를 잡는 동안의 틱. 계산에서 뺀다
export const COUNT_TICKS = 8;     // 계산에 쓰는 틱
export const MIN_TICKS = 5;       // 이만큼은 같은 간격으로 맞아야 믿는다

const CLUSTER = 0.1;              // 사람이 친 박수가 흔들리는 폭 (초)

/** 박수나 틱처럼 갑자기 커지는 소리의 시작 시각을 찾는다. */
export class OnsetDetector {
  constructor({ minDb = -50, rise = 15, refractory = 0.25 } = {}) {
    Object.assign(this, { minDb, rise, refractory });
    this.floor = null;
    this.last = -Infinity;
    this.prev = 0;
  }

  /** t0에 시작하는 짧은 블록(128샘플)을 넣는다. 소리가 시작됐으면 그 시각, 아니면 null. */
  push(block, t0, sampleRate) {
    // 이웃 샘플의 차이만 본다: 전원 험이나 방의 낮은 울림에 반응하지 않게
    const diff = new Float32Array(block.length);
    for (let i = 0; i < block.length; i++) {
      diff[i] = block[i] - this.prev;
      this.prev = block[i];
    }
    const db = Math.max(-100, rmsDb(diff));
    this.floor ??= db;
    if (t0 - this.last < this.refractory) return null;   // 같은 소리의 울림
    if (db > this.minDb && db > this.floor + this.rise) {
      this.last = t0;
      return t0;
    }
    this.floor += (db - this.floor) * Math.min(1, block.length / sampleRate / 0.2);
    return null;
  }
}

/**
 * 틱을 낸 시각들과 소리가 들어온 시각들에서 지연(초)을 추정한다.
 * 빗나간 박수나 잡음이 섞여도 되도록, 가장 많은 틱이 모인 구간의 중앙값을 쓴다.
 * 반환: { offset, spread, hits } 또는 { error: 'silent' | 'scattered' }
 */
export function estimateLatency(ticks, onsets, { min = -0.2, max = 0.4 } = {}) {
  if (!onsets.length) return { error: 'silent' };
  const pairs = [];
  ticks.forEach((tick, i) => {
    for (const o of onsets) if (o - tick >= min && o - tick <= max) pairs.push({ i, d: o - tick });
  });
  pairs.sort((a, b) => a.d - b.d);

  let best = [], hits = 0;
  for (let s = 0; s < pairs.length; s++) {
    const group = pairs.slice(s).filter((p) => p.d - pairs[s].d <= CLUSTER);
    const n = new Set(group.map((p) => p.i)).size;
    if (n > hits) { hits = n; best = group; }
  }
  if (hits < MIN_TICKS) return { error: 'scattered' };

  const median = (v) => {
    const a = [...v].sort((x, y) => x - y), h = a.length >> 1;
    return a.length % 2 ? a[h] : (a[h - 1] + a[h]) / 2;
  };
  const offset = median(best.map((p) => p.d));
  return { offset, spread: median(best.map((p) => Math.abs(p.d - offset))), hits };
}
