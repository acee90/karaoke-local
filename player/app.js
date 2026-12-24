import { midiName, prepareNotes, Scorer, FULL_TOL, HALF_TOL } from './pitch.js';
import { prepareLine, lineProgress, splitNotes } from './lyrics.js';
import { Recorder, encodeWav } from './recording.js';
import { PitchTrail, pitchRange } from './trail.js';
import { METHODS, measureDelay } from './latency.js';
import { detectBleed, MIC_S, MAX_LAG_S } from './bleed.js';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
// ?selftest : 마이크 대신 원곡 보컬을 넣어 채점이 제대로 도는지 확인하는 점검 모드
const SELFTEST = params.has('selftest');

const SPAN = 6;          // 노트 화면에 보이는 시간 (초)
const NOW_AT = 0.3;      // 현재 위치 선의 가로 위치 비율
const KEY_MIN = -6, KEY_MAX = 6;
const GAP = 8;           // 줄 사이가 이보다 길면 간주로 본다 (초)
const LEAD = 5;          // 간주 뒤 가사를 미리 띄우는 시간 (초)
const COLORS = { perfect: '#4ade80', good: '#facc15', miss: '#f87171', note: '#5b6cff', dim: '#8b90a3', split: '#181a22' };

const canvas = $('roll');
const g = canvas.getContext('2d');

let ctx = null, ctxReady = null, instGain, vocGain, pitchNode = null;
let micOn = false, micInputLatency = 0;
let song = null;          // { id, chart, notes, inst, voc, key, lo, hi }
let scorer = null;
let sources = [];
let playing = false, startedAt = 0, pausedAt = 0;
let busy = false;
let trail = [];           // 내가 부른 음 궤적 [{ t, m, hit }]
const tracker = new PitchTrail();
let loadToken = 0;
const recorder = new Recorder();   // 부른 소리. 메모리에만 두고, 저장을 눌러야 파일이 된다

// ---------------------------------------------------------------- 상태 표시

function setStatus(text) {
  $('status').hidden = !text;
  $('status').textContent = text || '';
}

function fmtTime(t) {
  t = Math.max(0, t);
  return `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
}

function flashGrade(grade) {
  const el = $('grade');
  el.textContent = { perfect: 'PERFECT', good: 'GOOD', miss: 'MISS' }[grade];
  el.style.color = COLORS[grade];
  el.classList.add('show');
  clearTimeout(flashGrade.timer);
  flashGrade.timer = setTimeout(() => el.classList.remove('show'), 350);
}

// ---------------------------------------------------------------- 오디오

function ensureCtx() {
  ctxReady ??= initAudio();
  return ctxReady;
}

async function initAudio() {
  ctx = new AudioContext({ latencyHint: 'interactive' });
  instGain = ctx.createGain();
  vocGain = ctx.createGain();
  instGain.gain.value = +$('instVol').value;
  vocGain.gain.value = +$('vocVol').value;
  instGain.connect(ctx.destination);
  vocGain.connect(ctx.destination);
  // 피치 분석은 오디오 스레드에서: 탭이 가려져도 끊기지 않고 시각도 정확하다
  await ctx.audioWorklet.addModule('/player/worklet.js');
  pitchNode = new AudioWorkletNode(ctx, 'pitch-processor', { numberOfInputs: 1, numberOfOutputs: 1 });
  const sink = ctx.createGain();
  sink.gain.value = 0;
  pitchNode.connect(sink).connect(ctx.destination);
  pitchNode.port.onmessage = (e) => (e.data.rec ? onRecorded(e.data) : onPitch(e.data));
}

async function fetchStem(id, stem, key) {
  const r = await fetch(`/api/stem?song=${encodeURIComponent(id)}&stem=${stem}&key=${key}`);
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `음원 로드 실패 (${r.status})`);
  return ctx.decodeAudioData(await r.arrayBuffer());
}

const songTime = () => (playing ? ctx.currentTime - startedAt : pausedAt);
const outputLatency = () => (ctx ? (ctx.outputLatency || 0) + (ctx.baseLatency || 0) : 0);
/**
 * 지금 귀에 들리는 곡 위치. 가사와 현재 위치 선이 따른다.
 * "화면 싱크"는 브라우저가 알려 주지 않는 출력 지연(블루투스 등)이다. 채점에는 넣지 않는다:
 * "마이크 지연"이 출력과 입력 지연을 합쳐 잰 값이라, 여기에 또 더하면 두 번 빼게 된다.
 */
const heardTime = () => songTime() - (playing ? outputLatency() + (+$('heard').value) / 1000 : 0);
/** 오디오 시계 t에 마이크로 들어온 목소리가 불린 곡 위치 */
function sungTime(t) {
  if (SELFTEST) return t - startedAt;
  return t - startedAt - outputLatency() - micInputLatency - (+$('sync').value) / 1000;
}

function startSources(offset) {
  const when = ctx.currentTime + 0.06;
  const make = (buffer, dest) => {
    const s = ctx.createBufferSource();
    s.buffer = buffer;
    s.connect(dest);
    s.start(when, offset);
    return s;
  };
  sources = [make(song.inst, instGain), make(song.voc, vocGain)];
  if (SELFTEST) sources.push(make(song.voc, pitchNode));
  startedAt = when - offset;
}

function stopSources() {
  for (const s of sources) { try { s.stop(); } catch { /* 이미 끝남 */ } s.disconnect(); }
  sources = [];
}

async function play() {
  if (!song || busy || playing) return;
  await ensureCtx();
  await ctx.resume();
  if (playing) return;
  if (pausedAt >= song.chart.duration - 0.05) seekTo(0);
  startSources(pausedAt);
  recorder.log(ctx.currentTime, 'play', { t: pausedAt });
  playing = true;
  $('playBtn').textContent = '일시정지';
}

function pause() {
  if (!playing) return;
  pausedAt = Math.min(songTime(), song.chart.duration);
  playing = false;
  stopSources();
  $('playBtn').textContent = '재생';
}

function seekTo(t) {
  if (!song) return;
  t = Math.max(0, Math.min(song.chart.duration, t));
  const was = playing;
  if (was) pause();
  pausedAt = t;
  scorer.resetFrom(t);
  if (t === 0) { recorder.clear(song.key); clearBleed(); }   // 처음부터 다시 부르면 앞의 기록은 모두 지워진다
  else if (ctx) recorder.log(ctx.currentTime, 'reset', { t });
  trail = trail.filter((p) => p.t < t);
  tracker.breakLine();
  if (was) play();
}

function finish() {
  pause();
  pausedAt = song.chart.duration;
  scorer.finish();
  const s = scorer.summary();
  $('resScore').textContent = Math.round(s.score);
  $('resPerfect').textContent = s.perfect;
  $('resGood').textContent = s.good;
  $('resMiss').textContent = s.miss;
  $('resCombo').textContent = s.maxCombo;
  const b = Math.round(s.biasCents);
  const judged = s.perfect + s.good + s.miss;
  const note = !micOn && !SELFTEST ? '마이크가 꺼져 있어 채점되지 않았습니다.'
    : !judged ? '채점한 노트가 없습니다.'
    : Math.abs(b) < 10 ? '음정이 전체적으로 잘 맞았습니다.'
    : b > 0 ? `전체적으로 약 ${b}센트 높게 불렀습니다.` : `전체적으로 약 ${-b}센트 낮게 불렀습니다.`;
  $('resNote').textContent = note
    + (judged && s.skipped ? ` 건너뛴 노트 ${s.skipped}개는 점수에서 뺐습니다.` : '')
    + (bleed.seen ? ' 스피커 소리가 마이크에 섞여 점수가 정확하지 않을 수 있습니다.' : '');
  $('resSave').hidden = !recorder.length;
  recorder.score = s.score;
  $('result').showModal();
}

/** 부른 소리를 채점 정보와 함께 WAV로 내려받는다. 서버나 외부로는 보내지 않는다. */
function saveRecording() {
  const meta = {
    version: 1, song: song.id, title: song.chart.title, noteCount: song.chart.notes.length,
    sampleRate: ctx.sampleRate, key: recorder.key, score: recorder.score,
    runs: recorder.runs, ops: recorder.ops, truncated: recorder.truncated,
  };
  const url = URL.createObjectURL(new Blob([encodeWav(recorder.samples(), meta)], { type: 'audio/wav' }));
  const a = document.createElement('a');
  const now = new Date(), two = (n) => String(n).padStart(2, '0');
  a.href = url;
  a.download = `${song.id}_${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}_${two(now.getHours())}${two(now.getMinutes())}.wav`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

// ---------------------------------------------------------------- 곡 불러오기

function applyNotes(keepScore = false) {
  const old = scorer;
  song.notes = prepareNotes(song.chart.notes, song.key);
  scorer = new Scorer(song.notes, { hop: song.chart.f0.hop, midi: song.chart.f0.midi, key: song.key });
  if (keepScore && old && old.notes.length === song.notes.length) {
    // 키만 바뀐 경우: 노트 순서가 같으므로 지금까지의 판정을 이어받는다
    scorer.copyFrom(old);
  }
  scorer.resetFrom(pausedAt);
  trail = [];
  tracker.clear();
  Object.assign(song, pitchRange(song.notes, song.chart.range, song.key));
}

function updateSongInfo() {
  const c = song.chart;
  const parts = [];
  if (c.key) {
    const names = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
    const tonic = names[(((names.indexOf(c.key.tonic) + song.key) % 12) + 12) % 12];
    parts.push(`${tonic} ${c.key.mode === 'minor' ? '단조' : '장조'}`);
  }
  if (c.range) parts.push(`음역 ${midiName(c.range.low + song.key)}~${midiName(c.range.high + song.key)}`);
  $('songInfo').textContent = parts.join(' · ');
  $('keyVal').textContent = song.key > 0 ? `+${song.key}` : `${song.key}`;
  $('keyDown').disabled = busy || song.key <= KEY_MIN;
  $('keyUp').disabled = busy || song.key >= KEY_MAX;
}

function setBusy(on, text) {
  busy = on;
  $('playBtn').disabled = on || !song;
  setStatus(on ? text : '');
  if (song) updateSongInfo();
}

async function loadSong(id) {
  const token = ++loadToken;
  if (playing) pause();
  await ensureCtx();
  song = null;
  pausedAt = 0;
  setBusy(true, '곡을 불러오는 중...');
  try {
    const chart = await (await fetch(`/songs/${encodeURIComponent(id)}/chart.json`, { cache: 'no-store' })).json();
    const [inst, voc] = await Promise.all([fetchStem(id, 'instrumental', 0), fetchStem(id, 'vocals', 0)]);
    if (token !== loadToken) return;
    song = { id, chart, inst, voc, key: 0 };
    applyNotes();
    recorder.clear();
    clearBleed();
    $('lyricSync').value = localStorage.getItem(`karaoke.lyricOffset.${id}`) ?? 0;
    prepareLyrics();
    $('seek').max = chart.duration;
    $('seek').value = 0;
    localStorage.setItem('karaoke.lastSong', id);
    setBusy(false);
  } catch (e) {
    if (token === loadToken) { busy = false; setStatus(`곡을 불러오지 못했습니다: ${e.message}`); }
  }
}

async function changeKey(delta) {
  if (!song || busy) return;
  const key = Math.max(KEY_MIN, Math.min(KEY_MAX, song.key + delta));
  if (key === song.key) return;
  const was = playing;
  if (was) pause();
  const token = loadToken;
  setBusy(true, '키를 바꾸는 중... (처음 쓰는 키는 10초쯤 걸립니다)');
  try {
    const [inst, voc] = await Promise.all([
      fetchStem(song.id, 'instrumental', key), fetchStem(song.id, 'vocals', key)]);
    if (token !== loadToken) return;
    Object.assign(song, { inst, voc, key });
    applyNotes(true);
    recorder.log(ctx.currentTime, 'key', { key, t: pausedAt });
    setBusy(false);
    if (was) play();
  } catch (e) {
    if (token === loadToken) { busy = false; updateSongInfo(); setStatus(`키 변경 실패: ${e.message}`); }
  }
}

async function loadSongList() {
  const sel = $('songSelect');
  try {
    const songs = await (await fetch('/api/songs')).json();
    if (!songs.length) {
      setStatus('곡이 없습니다. 먼저 uv run convert.py "유튜브 URL" 로 곡을 추가하세요.');
      return;
    }
    sel.replaceChildren(...songs.map((s) => {
      const o = document.createElement('option');
      o.value = s.id;
      o.textContent = `${s.title} (${fmtTime(s.duration || 0)})`;
      return o;
    }));
    const last = localStorage.getItem('karaoke.lastSong');
    if (songs.some((s) => s.id === last)) sel.value = last;
    await loadSong(sel.value);
  } catch (e) {
    setStatus(`곡 목록을 불러오지 못했습니다: ${e.message}`);
  }
}

// ---------------------------------------------------------------- 가사 화면

const lineEls = [$('lineA'), $('lineB')];
const shown = [null, null];

/** 가사 줄마다 화면 위치(위/아래)와 색 채움 속도에 쓸 음 구간을 준비한다. */
function prepareLyrics() {
  const off = +$('lyricSync').value;
  $('lyricSyncVal').textContent = `${off >= 0 ? '+' : ''}${off.toFixed(2)}s`;
  const src = song.chart.lyrics?.lines || [];
  let block = 0;
  song.lines = src.map((l, i) => {
    const first = i === 0 || l.t - src[i - 1].e > GAP;   // 간주 뒤 첫 줄은 다시 윗줄부터
    if (first) block = i;
    return { ...prepareLine(l, song.chart, off), first, slot: (i - block) % 2 };
  });
  // 시각만 담으므로 키를 바꿔 song.notes를 새로 만들어도 그대로 맞는다
  song.splits = splitNotes(song.notes, song.lines, song.chart.onsets);
  $('songTitle').textContent = song.chart.title;
  shown[0] = shown[1] = null;
}

function setLine(slot, idx, progress) {
  const el = lineEls[slot];
  if (shown[slot] !== idx) {
    shown[slot] = idx;
    el.classList.toggle('on', idx != null);
    if (idx != null) {
      for (const span of el.children) span.textContent = song.lines[idx].text;
      // 긴 줄은 화면 폭에 맞게 줄인다
      el.style.fontSize = '';
      const max = $('stage').clientWidth * 0.9;
      if (el.offsetWidth > max) {
        el.style.fontSize = `${(parseFloat(getComputedStyle(el).fontSize) * max) / el.offsetWidth}px`;
      }
    }
  }
  if (idx != null) {
    el.style.setProperty('--p', `${(progress * 100).toFixed(1)}%`);
    el.lastElementChild.style.visibility = progress > 0 ? '' : 'hidden';   // 0%일 때 테두리가 비치지 않게
  }
}

function renderLyrics(now) {
  const L = song.lines;
  let c = -1;
  while (c + 1 < L.length && L[c + 1].t <= now) c++;
  const cur = L[c], nxt = L[c + 1];
  const show = [null, null], prog = [0, 0];
  let count = 0, msg = '';

  if (!L.length) {
    msg = '가사가 없습니다';
  } else if (cur && (now < cur.e + 1 || (nxt && !nxt.first))) {
    // 부르는 중: 지금 줄과 다음 줄을 위아래로
    show[cur.slot] = c;
    prog[cur.slot] = lineProgress(cur, now);
    if (nxt && !nxt.first) show[nxt.slot] = c + 1;
  } else if (nxt) {
    // 전주/간주: 시작 5초 전에 가사를 미리 띄우고 카운트다운
    const left = nxt.start - now;   // 줄이 뜨는 시각이 아니라 첫 음에 맞춰 센다
    if (left <= LEAD) {
      show[0] = c + 1;
      if (L[c + 2] && !L[c + 2].first) show[1] = c + 2;
      count = Math.min(4, Math.ceil(left));
    } else {
      msg = `${c < 0 ? '전주' : '간주'} 중 · ${Math.ceil(left)}초`;
    }
  }
  setLine(0, show[0], prog[0]);
  setLine(1, show[1], prog[1]);
  $('count').textContent = '●'.repeat(count);
  $('interlude').textContent = msg;
}

// ---------------------------------------------------------------- 마이크

async function enableMic() {
  if (micOn) return;
  await ensureCtx();
  await ctx.resume();
  try {
    // 브라우저의 통화용 보정은 노래 음정을 망가뜨리므로 모두 끈다
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    const track = stream.getAudioTracks()[0];
    micInputLatency = track.getSettings().latency || 0;
    micLabel = track.label;
    ctx.createMediaStreamSource(stream).connect(pitchNode);
    micOn = true;
    $('micBtn').textContent = '마이크 켜짐';
    $('micBtn').classList.add('on');
    $('micBtn').disabled = true;
    await loadLatency();
    if (localStorage.getItem(latencyKey('sync')) == null) $('hint').textContent = '이 이어폰과 마이크는 처음입니다. "지연 재기"로 한 번 재 두면 채점이 정확해집니다.';
  } catch (e) {
    setStatus(`마이크를 쓸 수 없습니다: ${e.message}`);
    setTimeout(() => !busy && setStatus(''), 4000);
  }
}

// ---------------------------------------------------------------- 지연

// 지연은 곡이 아니라 이어폰과 마이크에 달려 있으므로 장치 조합마다 저장한다.
// 장치 이름은 마이크를 허용한 뒤에만 알 수 있어서, 그 전에는 마지막에 쓰던 값을 쓴다.
let micLabel = '', outLabel = '';
const HINT = $('hint').textContent;
const latencyKey = (id) => `karaoke.${id}${micLabel ? `:${micLabel}|${outLabel}` : ''}`;

async function loadLatency() {
  if (micLabel) {
    try {
      const outs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audiooutput');
      outLabel = (outs.find((d) => d.deviceId === 'default') ?? outs[0])?.label ?? '';
    } catch { outLabel = ''; }
  }
  for (const id of ['sync', 'heard']) {
    $(id).value = localStorage.getItem(latencyKey(id)) ?? localStorage.getItem(`karaoke.${id}`) ?? 0;
    $(`${id}Val`).textContent = `${$(id).value}ms`;
  }
}

function saveLatency(id) {
  $(`${id}Val`).textContent = `${$(id).value}ms`;
  localStorage.setItem(latencyKey(id), $(id).value);
  localStorage.setItem(`karaoke.${id}`, $(id).value);
}

let cal = null;        // 재는 중: { chunks, nodes, timer }
let calValue = null;   // 잰 결과 (ms)

function click(at, accent) {
  const o = ctx.createOscillator(), v = ctx.createGain();
  o.frequency.value = accent ? 2000 : 1500;
  v.gain.setValueAtTime(0.6, at);
  v.gain.exponentialRampToValueAtTime(0.001, at + 0.03);
  o.connect(v).connect(ctx.destination);
  o.start(at);
  o.stop(at + 0.03);
  return o;
}

async function calibrate(method) {
  if (cal) return;
  const say = (t) => { $('calStatus').textContent = t; };
  $('calApply').hidden = true;
  await enableMic();
  if (!micOn) return say('마이크를 쓸 수 없어 재지 못했습니다.');
  if (!$('calib').open || cal) return;   // 마이크 허용을 묻는 동안 닫았거나 두 번 눌렀다
  const { period, skip, count, hi } = METHODS[method];
  const t0 = ctx.currentTime + 0.8;
  const all = Array.from({ length: skip + count }, (_, i) => t0 + i * period);
  const run = cal = { chunks: [], nodes: all.map((t, i) => click(t, i < skip)), timer: null };
  $('calLoop').disabled = $('calTap').disabled = true;
  run.timer = setInterval(() => {
    const i = Math.floor((ctx.currentTime - t0) / period);
    if (i < skip) say(`듣기만 하세요 (${Math.max(0, skip - Math.max(0, i))})`);
    else if (i < skip + count) say(method === 'tap' ? `삑 소리에 맞춰 "타" (${i - skip + 1}/${count})` : `이어폰을 마이크에 대고 계세요 (${i + 1}/${count})`);
    if (ctx.currentTime < all.at(-1) + hi + 0.3) return;
    const chunks = run.chunks, rate = ctx.sampleRate;
    stopCalibration();
    // 끊긴 곳이 있어도 시각이 맞도록 조각마다 제자리에 놓는다
    const at = chunks[0]?.at ?? 0, n = chunks.length ? Math.round((chunks.at(-1).at - at) * rate) + chunks.at(-1).rec.length : 0;
    const x = new Float32Array(n);
    for (const c of chunks) {
      const o = Math.round((c.at - at) * rate);
      for (let k = 0; k < c.rec.length && o + k < n; k++) x[o + k] = c.rec[k] / 32768;
    }
    const r = measureDelay(x, rate, at, all.slice(skip), method);
    if (!r.ok) {
      return say({
        quiet: `소리가 ${r.total}번 중 ${r.hits}번만 잡혔습니다. ${method === 'tap' ? '더 크게 소리 내' : '이어폰을 마이크에 더 가까이 대거나 소리를 키우고'} 다시 재세요.`,
        unsteady: '잴 때마다 값이 많이 다릅니다. 주변을 조용히 하고 다시 재세요.',
        leak: '삑 소리가 마이크로 직접 들어왔습니다. 이어폰을 귀에 끼거나, "이어폰을 마이크에 대고 재기"를 쓰세요.',
      }[r.reason]);
    }
    // 슬라이더 값은 브라우저가 이미 알고 빼는 지연에 더하는 것이다
    const known = outputLatency() + micInputLatency;
    calValue = Math.round((r.delay - known) * 200) * 5;
    if (calValue < +$('sync').min || calValue > +$('sync').max) return say(`지연이 너무 큽니다 (${Math.round(r.delay * 1000)}ms). 다시 재 보세요.`);
    say(`전체 지연 ${Math.round(r.delay * 1000)}ms (${r.total}번 중 ${r.hits}번 잡힘). 마이크 지연을 ${$('sync').value}ms에서 ${calValue}ms로 바꿀까요?`);
    $('calApply').hidden = false;
  }, 100);
}

function stopCalibration() {
  if (!cal) return;
  clearInterval(cal.timer);
  for (const o of cal.nodes) { try { o.stop(); } catch { /* 이미 끝남 */ } o.disconnect(); }
  cal = null;
  $('calLoop').disabled = $('calTap').disabled = false;
}

$('calBtn').onclick = () => { pause(); $('calStatus').textContent = ''; $('calApply').hidden = true; $('calib').showModal(); };
$('calLoop').onclick = () => calibrate('loop');
$('calTap').onclick = () => calibrate('tap');
$('calApply').onclick = () => { $('sync').value = calValue; saveLatency('sync'); $('hint').textContent = HINT; $('calib').close(); };
$('calClose').onclick = () => $('calib').close();
$('calib').addEventListener('close', stopCalibration);

// ---------------------------------------------------------------- 분석 + 그리기

let live = { db: -120, midi: null };   // 화면 표시용 최신 값

function showLive() {
  const { db, midi } = live;
  $('meterFill').style.width = `${Math.max(0, Math.min(100, ((db + 60) / 60) * 100))}%`;
  $('dbText').textContent = db > -90 ? `${db.toFixed(0)} dB` : '';
  if (midi != null) {
    const cents = Math.round((midi - Math.round(midi)) * 100);
    $('pitchName').textContent = midiName(midi);
    $('pitchCents').textContent = `${cents >= 0 ? '+' : ''}${cents}¢`;
  } else {
    $('pitchName').textContent = '--';
    $('pitchCents').textContent = '';
  }
}

/** 분석기에서 온 한 프레임 { t: 오디오 시계, db, midi } 를 채점한다. */
function onPitch({ t: at, db, midi, alts }) {
  if (!(micOn || SELFTEST)) return;
  live = { db, midi };
  if (!playing || !song) return;
  const t = sungTime(at);
  if (t < pausedAt - 0.5) return;   // 탐색/일시정지 전에 분석된 늦은 프레임
  const r = scorer.push(t, midi, alts);
  for (const ev of r.events) flashGrade(ev.grade);
  // 점의 위치는 부른 그대로, 색은 채점 결과를 보여 준다
  const a = r.target == null || midi == null ? null : Math.abs(r.diff);
  const p = tracker.push(t, midi, alts, r.target ?? nearestNoteMidi(t),
    { hit: a == null ? -1 : a <= FULL_TOL ? 1 : a <= HALF_TOL ? 0.5 : 0 });
  if (p) trail.push(p);
}

/** 분석기에서 온 소리 조각. 채점하는 동안의 것만 남긴다. */
function onRecorded({ rec, at }) {
  if (cal) { cal.chunks.push({ rec, at }); return; }
  if (!(micOn || SELFTEST) || !playing || !song) return;
  recorder.add(rec, at, ctx.sampleRate, at - sungTime(at));
  if (!SELFTEST) checkBleed(rec, at);
}

// ---------------------------------------------------------------- 스피커 소리 감지

const BLEED_EVERY = 2;   // 검사 간격 (초). 한 번에 10ms쯤 걸린다
const bleed = { chunks: [], n: 0, next: 0, lag: null, seen: false };

function clearBleed() {
  Object.assign(bleed, { chunks: [], n: 0, next: 0, lag: null, seen: false });
  $('warn').hidden = true;
}

/** 틀고 있는 소리가 마이크로 들어오면 경고한다. 반주만 들어와도 10~18점이 나와 점수를 믿을 수 없다. */
function checkBleed(rec, at) {
  const rate = ctx.sampleRate, need = Math.round(MIC_S * rate);
  const last = bleed.chunks.at(-1);
  // 재생을 멈췄다 이은 곳을 붙여서 보면 안 된다
  if (at < Math.max(startedAt + pausedAt, bleed.next)) return;
  if (last && Math.abs(last.at + last.rec.length / rate - at) > 0.002) { bleed.chunks = []; bleed.n = 0; }
  bleed.chunks.push({ rec, at });
  bleed.n += rec.length;
  if (bleed.n < need) return;
  const mic = new Float32Array(need), start = bleed.chunks[0].at;
  let o = 0;
  for (const c of bleed.chunks) for (let i = 0; i < c.rec.length && o < need; i++) mic[o++] = c.rec[i] / 32768;
  bleed.chunks = []; bleed.n = 0;
  bleed.next = at + BLEED_EVERY;

  const lead = Math.round(MAX_LAG_S * rate), from = Math.round((start - startedAt) * rate) - lead;
  const ref = new Float32Array(need + lead);
  for (const [buffer, gain] of [[song.inst, instGain.gain.value], [song.voc, vocGain.gain.value]]) {
    for (let c = 0; c < buffer.numberOfChannels; c++) {
      const x = buffer.getChannelData(c), k = gain / buffer.numberOfChannels;
      for (let i = Math.max(0, -from); i < ref.length && from + i < x.length; i++) ref[i] += k * x[from + i];
    }
  }
  const r = detectBleed(mic, ref, rate);
  // 같은 시간차로 두 번 이어서 나올 때만: 우연히 겹친 것을 걸러낸다
  const again = r.bleed && bleed.lag != null && Math.abs(r.lag - bleed.lag) < 0.003;
  bleed.lag = r.bleed ? r.lag : null;
  if (!again) return;
  bleed.seen = true;
  $('warn').hidden = false;
  $('warn').textContent = '스피커 소리가 마이크에 섞이고 있습니다. 이어폰을 쓰거나 소리를 줄이면 점수가 정확해집니다.';
  clearTimeout(checkBleed.timer);
  checkBleed.timer = setTimeout(() => { $('warn').hidden = true; }, 10000);
}

function nearestNoteMidi(t) {
  const { notes } = scorer;
  const next = notes[scorer.idx], prev = notes[scorer.idx - 1];
  const dn = next ? next.t - t : Infinity;
  const dp = prev ? t - (prev.t + prev.d) : Infinity;
  if (Math.min(dn, dp) > 3) return null;
  return dn <= dp ? next.midi : prev.midi;
}

function resizeCanvas() {
  const dpr = window.devicePixelRatio || 1;
  const w = Math.round(canvas.clientWidth * dpr), h = Math.round(canvas.clientHeight * dpr);
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  return dpr;
}

function draw() {
  const dpr = resizeCanvas();
  const W = canvas.width, H = canvas.height;
  g.clearRect(0, 0, W, H);
  if (!song) return;

  const now = heardTime();
  const tL = now - SPAN * NOW_AT;
  const x = (t) => ((t - tL) / SPAN) * W;
  const semi = H / (song.hi - song.lo);
  // 화면 범위를 벗어난 음은 가장자리에 붙여 그려서, 있다는 것은 보이게 한다
  const y = (m) => H - (Math.max(song.lo + 0.5, Math.min(song.hi - 0.5, m)) - song.lo) * semi;

  // 반음 격자, C음에는 이름 표시
  g.font = `${11 * dpr}px system-ui`;
  g.textBaseline = 'middle';
  for (let m = Math.ceil(song.lo); m <= song.hi; m++) {
    const isC = ((m % 12) + 12) % 12 === 0;
    g.fillStyle = isC ? 'rgba(255,255,255,.10)' : 'rgba(255,255,255,.035)';
    g.fillRect(0, Math.round(y(m)), W, 1);
    if (isC) { g.fillStyle = COLORS.dim; g.fillText(midiName(m), 6 * dpr, y(m) - 8 * dpr); }
  }

  // 원곡 가수의 음높이. 채점은 이 선을 따라 불러도 맞은 것으로 본다
  const f0 = song.chart.f0;
  const line = new Path2D();
  let pen = null;
  for (let k = Math.max(0, Math.floor(tL / f0.hop)); k * f0.hop < tL + SPAN && k < f0.midi.length; k++) {
    const m = f0.midi[k];
    if (m == null) { pen = null; continue; }
    if (pen == null || Math.abs(m - pen) > 1.5) line.moveTo(x(k * f0.hop), y(m + song.key));   // 음이 뛰는 곳은 잇지 않는다
    else line.lineTo(x(k * f0.hop), y(m + song.key));
    pen = m;
  }

  // 노트
  const h = Math.max(6 * dpr, semi * 0.9);
  song.notes.forEach((n, i) => {
    if (n.t + n.d < tL || n.t > tL + SPAN) return;
    const r = scorer.result[i];
    g.fillStyle = r == null ? COLORS.note : r >= 0.85 ? COLORS.perfect : r >= 0.4 ? COLORS.good : COLORS.miss;
    g.globalAlpha = r == null ? 0.9 : 0.55;
    g.beginPath();
    g.roundRect(x(n.t), y(n.midi) - h / 2, Math.max(3, x(n.t + n.d) - x(n.t) - 1), h, h / 3);
    g.fill();
    // 합쳐진 음절의 시작. 배경색으로 그어서, 채점 뒤 막대 색이 바뀌어도 잘 보이게 한다
    g.globalAlpha = 1;
    g.fillStyle = COLORS.split;
    for (const s of song.splits[i]) g.fillRect(x(s) - dpr, y(n.midi) - h / 2, 2 * dpr, h);
  });
  g.globalAlpha = 1;
  // 막대 뒤에 두면 가려져서 안 보이므로 위에 얇게 겹친다
  g.strokeStyle = 'rgba(255,216,77,.6)';
  g.lineWidth = 1.5 * dpr;
  g.stroke(line);

  // 내 목소리 궤적
  while (trail.length && trail[0].t < tL - 1) trail.shift();
  const r = 2.6 * dpr;
  for (const p of trail) {
    g.fillStyle = p.hit === 1 ? '#fff' : p.hit === 0.5 ? COLORS.good : p.hit === 0 ? COLORS.miss : COLORS.dim;
    g.beginPath();
    g.arc(x(p.t), y(p.m), r, 0, Math.PI * 2);
    g.fill();
  }

  // 현재 위치 선
  g.fillStyle = '#ff5d8f';
  g.fillRect(Math.round(W * NOW_AT), 0, 2 * dpr, H);
}

function tick() {
  showLive();
  if (song) {
    const t = Math.min(songTime(), song.chart.duration);
    if (playing && t >= song.chart.duration) finish();
    if (!tick.seeking) $('seek').value = t;
    $('time').textContent = `${fmtTime(t)} / ${fmtTime(song.chart.duration)}`;
    if (scorer) {
      const s = scorer.summary();
      const any = s.perfect + s.good + s.miss > 0;
      $('score').textContent = any ? s.score.toFixed(0) : '--';
      $('combo').textContent = scorer.combo;
    }
    renderLyrics(heardTime());
  }
  draw();
  requestAnimationFrame(tick);
}

// ---------------------------------------------------------------- 조작

$('playBtn').onclick = () => (playing ? pause() : play());
$('micBtn').onclick = enableMic;
$('keyDown').onclick = () => changeKey(-1);
$('keyUp').onclick = () => changeKey(1);
$('songSelect').onchange = (e) => {
  e.target.blur();   // 포커스가 남으면 스페이스는 목록을 열고 화살표는 곡을 바꿔 버린다
  loadSong(e.target.value);
};
$('instVol').oninput = (e) => { if (instGain) instGain.gain.value = +e.target.value; };
$('vocVol').oninput = (e) => { if (vocGain) vocGain.gain.value = +e.target.value; };

for (const id of ['sync', 'heard']) $(id).oninput = () => saveLatency(id);
loadLatency();
navigator.mediaDevices?.addEventListener?.('devicechange', loadLatency);

$('lyricSync').oninput = (e) => {
  if (!song) return;
  localStorage.setItem(`karaoke.lyricOffset.${song.id}`, e.target.value);
  prepareLyrics();
};

$('seek').oninput = () => { tick.seeking = true; };
$('seek').onchange = (e) => { tick.seeking = false; seekTo(+e.target.value); };
$('resSave').onclick = saveRecording;
$('resClose').onclick = () => { $('result').close(); seekTo(0); };

document.addEventListener('keydown', (e) => {
  // 포커스된 조작 요소가 스스로 쓰는 키는 넘겨준다. 슬라이더는 스페이스를 쓰지 않고,
  // 재생 위치 슬라이더의 화살표는 0.1초씩이라 5초 이동으로 바꾼다.
  const el = e.target;
  if (el.matches('select') || (el.matches('button') && e.code === 'Space')) return;
  if (el.matches('input') && el !== $('seek') && e.code !== 'Space') return;
  if ($('result').open || $('calib').open || !song) return;
  if (e.code === 'Space') { e.preventDefault(); playing ? pause() : play(); }
  else if (e.code === 'ArrowLeft') { e.preventDefault(); seekTo(songTime() - 5); }
  else if (e.code === 'ArrowRight') { e.preventDefault(); seekTo(songTime() + 5); }
});

if (SELFTEST) {
  $('micBtn').textContent = '점검 모드 (원곡 보컬 입력)';
  $('calBtn').disabled = true;
  $('micBtn').disabled = true;
}

loadSongList();
requestAnimationFrame(tick);
