// 피치 검출(YIN)과 채점. 브라우저와 Node 양쪽에서 쓰는 순수 로직.

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

export const freqToMidi = (f) => 69 + 12 * Math.log2(f / 440);
export const midiName = (m) => {
  const r = Math.round(m);
  return NOTE_NAMES[((r % 12) + 12) % 12] + (Math.floor(r / 12) - 1);
};

/** 옥타브를 무시한 음정 차이(반음). 남녀 키 차이로 한 옥타브 위/아래로 불러도 맞게 본다. */
export const foldDiff = (midi, target) => {
  const d = (((midi - target) % 12) + 12) % 12;
  return d > 6 ? d - 12 : d;
};

export function rmsDb(buf) {
  let s = 0;
  for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
  return 10 * Math.log10(s / buf.length + 1e-12);
}

/**
 * YIN 피치 검출. buf 길이의 절반을 적분 구간으로 쓴다. 비교하는 두 구간을 늘 buf의 가운데에
 * 맞추므로, 결과는 buf 가운데 시각의 음높이다 (앞에서부터 쓰면 5~10ms 이른 소리를 재게 된다).
 * 반환: { freq, clarity, alts } 또는 null(무성/불확실).
 *
 * - 뚜렷한 주기(threshold 미만)가 있으면 그중 가장 짧은 것을 고른다 (표준 YIN).
 * - 없더라도 가장 깊은 골짜기가 weak 미만이면 숨 섞인 소리로 보고 받아들인다.
 * - alts: 고른 주기보다 짧은 다른 후보들. 화음이 섞이면 긴 주기(낮은 음)를 잘못 고르기 쉬워서,
 *   채점할 때 이 후보들도 함께 본다.
 */
export function detectPitch(buf, sampleRate, { fmin = 70, fmax = 1000, threshold = 0.2, weak = 0.45, altWeak = weak } = {}) {
  const W = buf.length >> 1;
  const tauMin = Math.max(2, Math.floor(sampleRate / fmax));
  const tauMax = Math.min(W - 1, Math.ceil(sampleRate / fmin));
  if (tauMax <= tauMin) return null;

  const d = new Float32Array(tauMax + 2);
  for (let tau = 1; tau <= tauMax + 1; tau++) {
    let s = 0;
    const from = (buf.length - W - tau) >> 1;
    for (let i = from; i < from + W; i++) {
      const x = buf[i] - buf[i + tau];
      s += x * x;
    }
    d[tau] = s;
  }
  // 누적 평균 정규화 차이 함수
  let run = 0;
  d[0] = 1;
  for (let tau = 1; tau <= tauMax + 1; tau++) {
    run += d[tau];
    d[tau] = run > 0 ? (d[tau] * tau) / run : 1;
  }

  // 골짜기(극소점) 모으기
  const dips = [];
  let best = 1;
  for (let t = tauMin; t <= tauMax; t++) {
    if (d[t] < weak && d[t] < d[t - 1] && d[t] <= d[t + 1]) {
      dips.push(t);
      if (d[t] < best) best = d[t];
    }
  }
  if (!dips.length) return null;

  const limit = Math.max(threshold, best + 0.1);
  const tau = dips.find((t) => d[t] <= limit);

  // 포물선 보간으로 샘플 사이 주기를 추정
  const refine = (t) => {
    const a = d[t - 1], b = d[t], c = d[t + 1];
    const denom = a - 2 * b + c;
    const shift = denom !== 0 ? (0.5 * (a - c)) / denom : 0;
    return sampleRate / (t + (Math.abs(shift) < 1 ? shift : 0));
  };
  return {
    freq: refine(tau),
    clarity: 1 - d[tau],
    alts: dips.filter((t) => t < tau && d[t] < altWeak).map(refine),
  };
}

/**
 * 분석 창 길이(샘플). 장치마다 샘플레이트가 달라도 같은 시간(약 43ms)을 보게 한다.
 * 샘플 수를 고정하면 96kHz에서는 낮은 음을 못 잡고, 16kHz에서는 음이 뭉개진다.
 */
export const analysisWindow = (sampleRate) => 2 * Math.round((sampleRate * 1024) / 48000);

/** 창 하나를 분석한다. 플레이어, 재채점, 평가가 모두 이것을 쓴다. -> { db, midi, alts } */
export function analyzeFrame(buf, sampleRate) {
  const db = rmsDb(buf);
  if (db <= -50) return { db, midi: null, alts: null };
  // 88.2kHz 이상은 이웃 샘플을 평균해 줄인다. 계산량이 제곱으로 늘어 오디오 스레드가 밀리기 때문
  const k = Math.max(1, Math.round(sampleRate / 48000));
  let x = buf;
  if (k > 1) {
    x = new Float32Array(Math.floor(buf.length / k));
    for (let i = 0; i < x.length; i++) {
      for (let j = 0; j < k; j++) x[i] += buf[i * k + j] / k;
    }
  }
  const p = detectPitch(x, sampleRate / k);
  return { db, midi: p ? freqToMidi(p.freq) : null, alts: p && p.alts.length ? p.alts.map(freqToMidi) : null };
}

/** 채점에 쓸 노트만 추린다: 키만큼 옮기고, 너무 짧아 맞추기 불가능한 노트는 뺀다. */
export function prepareNotes(notes, key = 0, minDur = 0.12) {
  return notes.filter((n) => n.d >= minDur).map((n) => ({
    t: n.t,
    d: n.d,
    midi: (n.pitch ?? n.midi) + key,   // 반올림하지 않은 실제 높이 (곡이 표준음에서 살짝 벗어난 경우 대비)
    v: n.v ?? n.d,                     // 원곡에서 음이 뚜렷했던 시간
  }));
}

export const FULL_TOL = 0.6;   // 이 반음 이내면 정확
export const HALF_TOL = 1.1;   // 이 반음 이내면 절반 인정
const COVERAGE_FOR_FULL = 0.7; // 노트 길이의 70%를 맞추면 만점 (시작이 조금 늦어도 봐줌)

export class Scorer {
  /**
   * curve: 원곡 가수의 실제 음높이 곡선 { hop, midi[], key }. 주면 노트 중심음뿐 아니라
   * 원곡의 비브라토/꺾는 음을 따라 불러도 맞은 것으로 본다.
   */
  constructor(notes, curve = null) {
    this.curve = curve;
    this.setNotes(notes);
  }

  setNotes(notes) {
    this.notes = notes;
    // 기록은 모두 노트별로 둔다. 되감으면 그 뒤 노트의 기록만 지우면 되기 때문
    this.credit = new Float32Array(notes.length);
    this.result = new Array(notes.length).fill(null);   // null: 아직 안 지나갔거나 건너뛴 노트
    this.combos = new Uint32Array(notes.length);        // 그 노트까지 이어진 콤보
    this.diffSum = new Float32Array(notes.length);
    this.diffN = new Float32Array(notes.length);
    this.idx = 0;
    this.lastT = null;
    this.combo = 0;
  }

  /** 노트 구성이 같은 다른 채점기의 기록을 이어받는다 (키만 바꿨을 때). */
  copyFrom(old) {
    this.result = old.result.slice();
    for (const k of ['credit', 'combos', 'diffSum', 'diffN']) this[k].set(old[k]);
  }

  /** t 이후 구간의 채점을 지운다 (탐색했을 때). */
  resetFrom(t) {
    const { notes } = this;
    let i = 0;
    while (i < notes.length && notes[i].t + notes[i].d <= t) i++;
    for (let j = i; j < notes.length; j++) {
      this.credit[j] = this.combos[j] = this.diffSum[j] = this.diffN[j] = 0;
      this.result[j] = null;
    }
    this.idx = i;
    this.lastT = null;
    this.combo = 0;
  }

  /**
   * 곡 시간 t에 부른 음(midi, 무성이면 null)을 넣는다. alts는 검출기가 낸 다른 후보 음들.
   * 반환: { target, diff, hit, matched, events } - matched는 정답에 가장 가까웠던 후보,
   * events는 방금 끝난 노트들의 판정.
   */
  push(t, midi, alts = null) {
    const { notes } = this;
    const dt = this.lastT == null ? 0 : Math.max(0, Math.min(0.1, t - this.lastT));
    this.lastT = t;

    const events = [];
    while (this.idx < notes.length && notes[this.idx].t + notes[this.idx].d <= t) {
      events.push(this.finalize(this.idx));
      this.idx++;
    }

    let target = null, diff = null, hit = 0, matched = midi;
    const n = notes[this.idx];
    if (n && n.t <= t) {
      target = n.midi;
      if (midi != null) {
        const ref = this.curve ? this.curve.midi[Math.round(t / this.curve.hop)] : null;
        const refs = ref != null ? [target, ref + (this.curve.key || 0)] : [target];
        diff = Infinity;
        for (const m of alts ? [midi, ...alts] : [midi]) {
          for (const r of refs) {
            const x = foldDiff(m, r);
            if (Math.abs(x) < Math.abs(diff)) { diff = x; matched = m; }
          }
        }
        const a = Math.abs(diff);
        hit = a <= FULL_TOL ? 1 : a <= HALF_TOL ? 0.5 : 0;
        this.credit[this.idx] += dt * hit;
        if (a <= 2) {
          this.diffSum[this.idx] += diff * dt;
          this.diffN[this.idx] += dt;
        }
      }
    }
    return { target, diff, hit, matched, events };
  }

  finalize(i) {
    const n = this.notes[i];
    const s = Math.min(1, this.credit[i] / (Math.max(0.08, Math.min(n.d, n.v)) * COVERAGE_FOR_FULL));
    this.result[i] = s;
    const grade = s >= 0.85 ? 'perfect' : s >= 0.4 ? 'good' : 'miss';
    this.combo = grade === 'miss' ? 0 : this.combo + 1;
    this.combos[i] = this.combo;
    return { index: i, score: s, grade };
  }

  /** 곡이 끝났을 때: 지연 때문에 아직 판정하지 못한 마지막 노트들을 마저 판정한다. */
  finish() {
    while (this.idx < this.notes.length) this.finalize(this.idx++);
  }

  /**
   * 판정이 끝난 노트 기준 요약. 탐색으로 건너뛴 노트는 부를 기회가 없었으므로 점수에서 빼고,
   * 일부만 부른 점수임을 알 수 있게 skipped로 센다.
   */
  summary() {
    let num = 0, den = 0, perfect = 0, good = 0, miss = 0, skipped = 0;
    let maxCombo = 0, diffSum = 0, diffN = 0;
    this.notes.forEach((n, i) => {
      const s = this.result[i];
      if (s == null) {
        if (i < this.idx) skipped++;
        return;
      }
      maxCombo = Math.max(maxCombo, this.combos[i]);
      diffSum += this.diffSum[i];
      diffN += this.diffN[i];
      num += s * n.d;
      den += n.d;
      if (s >= 0.85) perfect++;
      else if (s >= 0.4) good++;
      else miss++;
    });
    return {
      score: den > 0 ? (100 * num) / den : 0,
      perfect, good, miss, skipped, maxCombo,
      // 양수면 전체적으로 높게, 음수면 낮게 부름 (센트)
      biasCents: diffN > 0 ? (100 * diffSum) / diffN : 0,
    };
  }
}
