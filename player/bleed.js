// 스피커로 튼 소리가 마이크로 들어오는지 알아낸다. 순수 로직.
//
// 마이크 소리와 지금 틀고 있는 음원을 견줘, 어떤 시간차에서 파형이 뚜렷이 겹치면 섞인 것이다.
// 사람 목소리는 같은 음을 불러도 파형까지 겹치지는 않으므로, 부르는 중에도 구분할 수 있다.

export const MIC_S = 0.68;       // 한 번에 보는 마이크 소리 길이
export const MAX_LAG_S = 0.6;    // 소리가 나가서 돌아오기까지의 최대 시간
const RATE = 12000;              // 이 정도로 줄여서 본다 (계산량)
// 봉우리가 나머지의 몇 배여야 겹친 것으로 보는가. 실제 두 곡에 방 울림을 흉내 내 섞어 보니
// 안 섞인 노래는 99%가 6.9 이하, 섞인 것은 중앙값이 17~23이었다.
const PEAK_MIN = 9;
const LEVEL_MIN = -56;           // 섞인 소리가 이보다 작으면 음정 검출에 영향이 없다 (dB, 검출은 -50부터)

/** 제자리 FFT. 길이는 2의 거듭제곱. */
function fft(re, im, inverse = false) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((inverse ? 2 : -2) * Math.PI) / len, half = len >> 1;
    for (let k = 0; k < half; k++) {
      const c = Math.cos(ang * k), s = Math.sin(ang * k);
      for (let i = k; i < n; i += len) {
        const j = i + half, xr = re[j] * c - im[j] * s, xi = re[j] * s + im[j] * c;
        re[j] = re[i] - xr; im[j] = im[i] - xi;
        re[i] += xr; im[i] += xi;
      }
    }
  }
}

function shrink(x, k, size) {
  const out = new Float64Array(size), n = Math.min(size, Math.floor(x.length / k));
  let mean = 0;
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let j = 0; j < k; j++) s += x[i * k + j];
    out[i] = s / k;
    mean += out[i] / n;
  }
  for (let i = 0; i < n; i++) out[i] -= mean;
  return [out, n];
}

/**
 * mic: 마이크 소리, ref: 틀고 있는 소리. ref는 mic보다 MAX_LAG_S 앞에서 시작해 같은 때 끝난다.
 * 반환: { bleed, peak, lag, level } - lag는 소리가 돌아오는 데 걸린 시간(초), level은 섞인 소리 크기(dB)의 하한.
 */
export function detectBleed(mic, ref, rate) {
  const k = Math.max(1, Math.round(rate / RATE)), r = rate / k;
  let size = 1;
  while (size < Math.ceil((mic.length + ref.length) / k)) size <<= 1;
  const [a, na] = shrink(mic, k, size), [b, nb] = shrink(ref, k, size);
  const none = { bleed: false, peak: 0, lag: null, level: -120 };
  let ea = 0, eb = 0;
  for (let i = 0; i < na; i++) ea += a[i] * a[i];
  for (let i = 0; i < nb; i++) eb += b[i] * b[i];
  if (ea / na < 1e-7 || eb / nb < 1e-8) return none;   // 한쪽이 거의 조용하다
  const ma = a.slice(), mb = b.slice();
  // 양끝을 부드럽게 줄인다: 뚝 잘린 자리가 겹친 것처럼 보이지 않게
  for (let i = 0; i < na; i++) a[i] *= 0.5 - 0.5 * Math.cos((2 * Math.PI * (i + 0.5)) / na);
  const ai = new Float64Array(size), bi = new Float64Array(size);
  fft(a, ai); fft(b, bi);
  // 주파수마다 크기를 고르게 해서(PHAT) 방의 울림이나 음악의 반복에 덜 속게 한다
  const cr = new Float64Array(size), ci = new Float64Array(size);
  for (let i = 0; i < size; i++) {
    const x = b[i] * a[i] + bi[i] * ai[i], y = bi[i] * a[i] - b[i] * ai[i];
    const m = Math.hypot(x, y) + 1e-12;
    cr[i] = x / m; ci[i] = y / m;
  }
  fft(cr, ci, true);
  // mic[i]가 ref[i + shift]와 겹친다. 시간차 = (nb - na - shift) / r
  const maxShift = nb - na;
  let best = 0, sum = 0;
  for (let s = 0; s <= maxShift; s++) { sum += cr[s] * cr[s]; if (Math.abs(cr[s]) > Math.abs(cr[best])) best = s; }
  const peak = Math.abs(cr[best]) / (Math.sqrt(sum / (maxShift + 1)) + 1e-12);
  let dot = 0, er = 0;
  for (let i = 0; i < na; i++) { dot += ma[i] * mb[i + best]; er += mb[i + best] * mb[i + best]; }
  const level = 10 * Math.log10((dot * dot) / (er + 1e-12) / na + 1e-12);
  return { bleed: peak >= PEAK_MIN && level >= LEVEL_MIN, peak, lag: (maxShift - best) / r, level };
}
