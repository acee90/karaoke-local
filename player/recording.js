// 마이크 녹음 파일. 브라우저(저장)와 Node(다시 채점)에서 함께 쓰는 순수 로직.
//
// 16비트 모노 WAV이고, 채점을 똑같이 재현하는 데 필요한 정보(meta)를 'kara' 청크에 JSON으로 넣는다.
// 일반 재생기는 모르는 청크를 건너뛰므로 보통 WAV처럼 들을 수 있다.
//
// meta = { version, song, title, noteCount, sampleRate, key, score,
//          runs: [{ n, at }],    n번째 샘플의 오디오 시계 시각. 일시정지로 끊긴 곳마다 하나씩
//          ops:  [{ at, op, ... }] }  채점에 영향을 준 조작 (오디오 시계 시각 순)
//   op: 'play'  { t }      곡 위치 t부터 재생
//       'shift' { shift }  곡 위치 = 오디오 시계 - shift (재생 위치와 지연 보정을 합친 값)
//       'reset' { t }      t로 탐색
//       'key'   { key, t } 키 변경
import { detectPitch, rmsDb, freqToMidi, prepareNotes, Scorer } from './pitch.js';

const MAX_SECONDS = 15 * 60;   // 메모리에 쌓으므로 상한을 둔다 (48kHz에서 약 86MB)

export class Recorder {
  constructor() { this.clear(); }

  /** 처음부터 다시 부를 때. key: 지금 키 */
  clear(key = 0) {
    this.key = key;
    this.chunks = [];
    this.length = 0;
    this.runs = [];
    this.ops = [];
    this.nextAt = null;
    this.shift = null;
    this.truncated = false;
  }

  log(at, op, data) {
    if (op === 'play') this.shift = null;   // 재생을 다시 시작하면 반드시 새 기준을 적는다
    this.ops.push({ at, op, ...data });
  }

  /** samples: Int16Array, at: 첫 샘플의 오디오 시계 시각, shift: 그때의 (오디오 시계 - 곡 위치) */
  add(samples, at, sampleRate, shift) {
    if (this.length + samples.length > MAX_SECONDS * sampleRate) { this.truncated = true; return; }
    if (this.nextAt == null || Math.abs(at - this.nextAt) > 0.002) this.runs.push({ n: this.length, at });
    // 브라우저가 보고하는 출력 지연은 조금씩 흔들린다. 1ms 넘게 바뀔 때만 적는다
    if (this.shift == null || Math.abs(shift - this.shift) > 0.001) {
      this.log(at, 'shift', { shift });
      this.shift = shift;
    }
    this.chunks.push(samples);
    this.length += samples.length;
    this.nextAt = at + samples.length / sampleRate;
  }

  samples() {
    const out = new Int16Array(this.length);
    let n = 0;
    for (const c of this.chunks) { out.set(c, n); n += c.length; }
    return out;
  }
}

export function encodeWav(samples, meta) {
  const json = new TextEncoder().encode(JSON.stringify(meta));
  const jsonSize = json.length + (json.length % 2);   // 청크는 짝수 길이여야 한다
  const size = 12 + 24 + 8 + jsonSize + 8 + samples.length * 2;
  const buf = new ArrayBuffer(size), v = new DataView(buf);
  const tag = (o, s) => { for (let i = 0; i < 4; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  tag(0, 'RIFF'); v.setUint32(4, size - 8, true); tag(8, 'WAVE');
  tag(12, 'fmt '); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, meta.sampleRate, true); v.setUint32(28, meta.sampleRate * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  tag(36, 'kara'); v.setUint32(40, jsonSize, true);
  new Uint8Array(buf, 44, jsonSize).fill(32).set(json);
  const o = 44 + jsonSize;
  tag(o, 'data'); v.setUint32(o + 4, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) v.setInt16(o + 8 + i * 2, samples[i], true);
  return buf;
}

/** -> { samples: Float32Array, meta } */
export function decodeWav(buf) {
  const v = new DataView(buf);
  const tag = (o) => String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));
  let meta = null, samples = null;
  if (buf.byteLength >= 12 && tag(0) === 'RIFF' && tag(8) === 'WAVE') {
    for (let o = 12; o + 8 <= buf.byteLength;) {
      const id = tag(o), size = v.getUint32(o + 4, true);
      if (id === 'kara') meta = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, o + 8, size)));
      if (id === 'data') {
        samples = new Float32Array(size >> 1);
        for (let i = 0; i < samples.length; i++) samples[i] = v.getInt16(o + 8 + i * 2, true) / 32768;
      }
      o += 8 + size + (size % 2);
    }
  }
  if (!meta || !samples) throw new Error('노래방에서 저장한 녹음 파일이 아닙니다.');
  return { samples, meta };
}

/** 녹음을 처음부터 다시 검출하고 채점한다. -> Scorer.summary() */
export function rescore({ samples, meta }, chart) {
  const WIN = 2048, rate = meta.sampleRate, hop = rate / 60;
  const curve = (key) => ({ hop: chart.f0.hop, midi: chart.f0.midi, key });
  const make = (key) => new Scorer(prepareNotes(chart.notes, key), curve(key));
  let scorer = make(meta.key), shift = null, from = 0, k = 0;

  const apply = (o) => {
    if (o.op === 'play') from = o.t;
    else if (o.op === 'shift') shift = o.shift;
    else if (o.op === 'reset') { scorer.resetFrom(o.t); from = o.t; }
    else if (o.op === 'key') {
      const next = make(o.key);
      next.copyFrom(scorer);
      next.resetFrom(o.t);
      scorer = next;
    }
  };

  meta.runs.forEach((run, r) => {
    const end = meta.runs[r + 1]?.n ?? samples.length;
    for (let p = run.n; p + WIN <= end; p += hop) {
      const s = Math.floor(p), at = run.at + (s - run.n) / rate;
      // 조작은 그 뒤에 녹음된 소리부터 적용된다
      while (k < meta.ops.length && meta.ops[k].at <= at + WIN / rate) apply(meta.ops[k++]);
      if (shift == null) continue;
      const t = at + WIN / 2 / rate - shift;
      if (t < from - 0.5) continue;   // 플레이어의 onPitch와 같은 조건
      const buf = samples.subarray(s, s + WIN);
      const f = rmsDb(buf) > -50 ? detectPitch(buf, rate) : null;
      scorer.push(t, f ? freqToMidi(f.freq) : null, f && f.alts.length ? f.alts.map(freqToMidi) : null);
    }
  });
  while (k < meta.ops.length) apply(meta.ops[k++]);
  scorer.finish();
  return scorer.summary();
}
