// 화면에 찍을 "내 음정" 점. 채점과 달리 정답에 맞춰 고르지 않는다: 정답 쪽으로 붙여 그리면
// 틀리게 불러도 맞은 것처럼 보이기 때문이다. DOM에 의존하지 않는 순수 로직.

const GAP_S = 0.1;        // 이보다 오래 끊기면 새로 시작한 소리로 본다
const ALT_COST = 2;       // 대체 후보는 주 후보보다 이만큼(반음) 더 가까워야 고른다
const ALT_MAX = 3;        // 대체 후보가 이만큼 이어지면 검출이 튄 것이 아니라 음이 정말 바뀐 것이다
const OCTAVE_N = 60;      // 옥타브 차이를 정할 때 돌아보는 프레임 수 (약 1초)

const median = (a) => a.slice().sort((x, y) => x - y)[a.length >> 1];

export class PitchTrail {
  constructor() { this.clear(); }

  clear() {
    this.octaves = [];
    this.octave = 0;
    this.breakLine();
  }

  breakLine() {
    this.recent = [];
    this.prev = null;
    this.altRun = 0;
  }

  /**
   * 한 프레임을 넣는다. near: 그 무렵 노트의 음높이 (옥타브를 맞추는 데만 쓴다).
   * 반환: 그릴 점 { t, m, ...data } 또는 null. 앞뒤를 보고 튄 값을 빼므로 한 프레임 늦게 나온다.
   */
  push(t, midi, alts, near, data = {}) {
    if (midi == null) return null;
    if (this.prev && t - this.prev.t > GAP_S) this.breakLine();

    let m = midi;
    if (this.prev && alts) {
      const cost = (x) => Math.abs(x - this.prev.m) + (x === midi ? 0 : ALT_COST);
      for (const a of alts) if (cost(a) < cost(m)) m = a;
    }
    this.altRun = m === midi ? 0 : this.altRun + 1;
    if (this.altRun > ALT_MAX) { m = midi; this.altRun = 0; }
    this.prev = { t, m };

    // 한 옥타브 위나 아래로 부르는 사람은 점 전체를 노트 옆으로 옮겨 그린다. 프레임마다 접으면
    // 옥타브가 튄 것이 가려지므로, 최근 1초의 대다수가 어긋나 있을 때만 옮긴다.
    if (near != null) {
      this.octaves.push(12 * Math.round((near - m) / 12));
      if (this.octaves.length > OCTAVE_N) this.octaves.shift();
      this.octave = median(this.octaves);
    }

    this.recent.push({ t, m, data });
    if (this.recent.length < 3) return null;
    const mid = this.recent[1];
    const point = { t: mid.t, m: median(this.recent.map((x) => x.m)) + this.octave, ...mid.data };
    this.recent.shift();
    return point;
  }
}

/** 노트 화면의 세로 범위. 옥타브가 튄 노트 하나가 그래프를 누르지 않게 음역(5~95백분위)으로 잡는다. */
export function pitchRange(notes, range, key = 0) {
  const mids = notes.map((n) => n.midi);
  const lo = range ? range.low + key : mids.length ? Math.min(...mids) : 55;
  const hi = range ? range.high + key : mids.length ? Math.max(...mids) : 72;
  const pad = Math.max(3, (14 - (hi - lo)) / 2);   // 음역이 좁은 곡도 최소 14반음은 보이게
  return { lo: lo - pad, hi: hi + pad };
}
