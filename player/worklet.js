// 오디오 스레드에서 도는 피치 분석기. 화면 갱신과 무관하게 초당 60번 결과를 보낸다.
import { detectPitch, rmsDb, freqToMidi } from './pitch.js';
import { OnsetDetector } from './latency.js';

const WIN = 2048;

class PitchProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Float32Array(WIN);
    this.count = 0;
    this.since = 0;
    this.hop = Math.round(sampleRate / 60);
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    const n = ch.length;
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
}

registerProcessor('pitch-processor', PitchProcessor);

/** 지연 재기용: 소리가 시작된 오디오 시계 시각을 보낸다. 피치 분석 창(43ms)보다 촘촘하게 재려고 따로 둔다. */
class OnsetProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.detector = new OnsetDetector();
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    const t = ch ? this.detector.push(ch, currentTime, sampleRate) : null;
    if (t != null) this.port.postMessage(t);
    return true;
  }
}

registerProcessor('onset-processor', OnsetProcessor);
