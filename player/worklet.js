// 오디오 스레드에서 도는 피치 분석기. 화면 갱신과 무관하게 초당 60번 결과를 보낸다.
import { detectPitch, rmsDb, freqToMidi } from './pitch.js';

const WIN = 2048;
const CHUNK = 4096;   // 녹음을 메인 스레드로 넘기는 단위 (샘플)

class PitchProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Float32Array(WIN);
    this.count = 0;
    this.since = 0;
    this.hop = Math.round(sampleRate / 60);
    this.rec = new Int16Array(CHUNK);
    this.recN = 0;
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    const n = ch.length;
    this.record(ch);
    this.buf.copyWithin(0, n);
    this.buf.set(ch, WIN - n);
    this.count += n;
    this.since += n;
    if (this.since >= this.hop && this.count >= WIN) {
      this.since -= this.hop;
      const db = rmsDb(this.buf);
      const p = db > -50 ? detectPitch(this.buf, sampleRate) : null;
      // t: 분석 창 가운데의 오디오 시계 시각
      const t = currentTime + n / sampleRate - WIN / 2 / sampleRate;
      this.port.postMessage({
        t, db,
        midi: p ? freqToMidi(p.freq) : null,
        alts: p && p.alts.length ? p.alts.map(freqToMidi) : null,
      });
    }
    return true;
  }

  /** 들어온 소리를 모아 보낸다. 재생 중인 것만 남기는 일은 받는 쪽이 한다. */
  record(ch) {
    for (let i = 0; i < ch.length; i++) {
      this.rec[this.recN++] = Math.max(-32768, Math.min(32767, Math.round(ch[i] * 32768)));
      if (this.recN === CHUNK) {
        const at = currentTime + (i + 1 - CHUNK) / sampleRate;   // 첫 샘플의 오디오 시계 시각
        this.port.postMessage({ rec: this.rec, at }, [this.rec.buffer]);
        this.rec = new Int16Array(CHUNK);
        this.recN = 0;
      }
    }
  }
}

registerProcessor('pitch-processor', PitchProcessor);
