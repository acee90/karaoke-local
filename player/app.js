import { midiName, prepareNotes, Scorer, foldDiff, FULL_TOL, HALF_TOL } from './pitch.js';
import { estimateLatency, TICK_PERIOD, LEAD_TICKS, COUNT_TICKS } from './latency.js';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
// ?selftest : 마이크 대신 원곡 보컬을 넣어 채점이 제대로 도는지 확인하는 점검 모드
const SELFTEST = params.has('selftest');

const SPAN = 6;          // 노트 화면에 보이는 시간 (초)
const NOW_AT = 0.3;      // 현재 위치 선의 가로 위치 비율
const KEY_MIN = -6, KEY_MAX = 6;
const GAP = 8;           // 줄 사이가 이보다 길면 간주로 본다 (초)
const LEAD = 5;          // 간주 뒤 가사를 미리 띄우는 시간 (초)
const COLORS = { perfect: '#4ade80', good: '#facc15', miss: '#f87171', note: '#5b6cff', dim: '#8b90a3' };

const canvas = $('roll');
const g = canvas.getContext('2d');

let ctx = null, ctxReady = null, instGain, vocGain, pitchNode = null, sink;
let micOn = false, micInputLatency = 0, micSource = null;
let song = null;          // { id, chart, notes, inst, voc, key, lo, hi }
let scorer = null;
let sources = [];
let playing = false, startedAt = 0, pausedAt = 0;
let busy = false;
let trail = [];           // 내가 부른 음 궤적 [{ t, m, hit }]
let loadToken = 0;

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
  sink = ctx.createGain();   // 분석기는 출력까지 이어져 있어야 돈다. 소리는 내지 않는다
  sink.gain.value = 0;
  pitchNode.connect(sink).connect(ctx.destination);
  pitchNode.port.onmessage = (e) => onPitch(e.data);
}

async function fetchStem(id, stem, key) {
  const r = await fetch(`/api/stem?song=${encodeURIComponent(id)}&stem=${stem}&key=${key}`);
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `음원 로드 실패 (${r.status})`);
  return ctx.decodeAudioData(await r.arrayBuffer());
}

const songTime = () => (playing ? ctx.currentTime - startedAt : pausedAt);
const outputLatency = () => (ctx ? (ctx.outputLatency || 0) + (ctx.baseLatency || 0) : 0);
/** 지금 귀에 들리는 곡 위치 */
const heardTime = () => songTime() - (playing ? outputLatency() : 0);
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
  trail = trail.filter((p) => p.t < t);
  if (was) play();
}

function finish() {
  pause();
  pausedAt = song.chart.duration;
  const s = scorer.summary(true);
  $('resScore').textContent = Math.round(s.score);
  $('resPerfect').textContent = s.perfect;
  $('resGood').textContent = s.good;
  $('resMiss').textContent = s.miss;
  $('resCombo').textContent = s.maxCombo;
  const b = Math.round(s.biasCents);
  $('resNote').textContent = !micOn && !SELFTEST ? '마이크가 꺼져 있어 채점되지 않았습니다.'
    : Math.abs(b) < 10 ? '음정이 전체적으로 잘 맞았습니다.'
    : b > 0 ? `전체적으로 약 ${b}센트 높게 불렀습니다.` : `전체적으로 약 ${-b}센트 낮게 불렀습니다.`;
  $('result').showModal();
}

// ---------------------------------------------------------------- 곡 불러오기

function applyNotes(keepScore = false) {
  const old = scorer;
  song.notes = prepareNotes(song.chart.notes, song.key);
  scorer = new Scorer(song.notes, { hop: song.chart.f0.hop, midi: song.chart.f0.midi, key: song.key });
  if (keepScore && old && old.notes.length === song.notes.length) {
    // 키만 바뀐 경우: 노트 순서가 같으므로 지금까지의 판정을 이어받는다
    scorer.result = old.result.slice();
    scorer.credit.set(old.credit);
    Object.assign(scorer, { maxCombo: old.maxCombo, diffSum: old.diffSum, diffN: old.diffN });
  }
  scorer.resetFrom(pausedAt);
  trail = [];
  const mids = song.notes.map((n) => n.midi);
  song.lo = (mids.length ? Math.min(...mids) : 55) - 3;
  song.hi = (mids.length ? Math.max(...mids) : 72) + 3;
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
    const t = l.t + off, e = l.e + off;
    const first = i === 0 || l.t - src[i - 1].e > GAP;   // 간주 뒤 첫 줄은 다시 윗줄부터
    if (first) block = i;
    const segs = song.chart.notes.filter((n) => n.t >= t - 0.15 && n.t < e);
    return { t, e, text: l.text, first, slot: (i - block) % 2, segs, total: segs.reduce((a, n) => a + n.d, 0) };
  });
  $('songTitle').textContent = song.chart.title;
  shown[0] = shown[1] = null;
}

/** 줄의 색 채움 비율. 글자별 타이밍이 없어서, 그 줄에서 실제 노래가 나오는 구간을 따라 채운다. */
function lineProgress(line, now) {
  if (now <= line.t) return 0;
  if (now >= line.e) return 1;
  if (!line.total) return (now - line.t) / (line.e - line.t);
  let acc = 0;
  for (const n of line.segs) {
    if (now >= n.t + n.d) acc += n.d;
    else if (now > n.t) acc += now - n.t;
  }
  return acc / line.total;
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
    const left = nxt.t - now;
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
    micInputLatency = stream.getAudioTracks()[0].getSettings().latency || 0;
    micSource = ctx.createMediaStreamSource(stream);
    micSource.connect(pitchNode);
    micOn = true;
    $('micBtn').textContent = '마이크 켜짐';
    $('micBtn').classList.add('on');
    $('micBtn').disabled = true;
  } catch (e) {
    setStatus(`마이크를 쓸 수 없습니다: ${e.message}`);
    setTimeout(() => !busy && setStatus(''), 4000);
  }
}

// ---------------------------------------------------------------- 지연 재기

let calRun = null;      // 재는 중이면 { stop }
let calResult = null;   // 적용을 기다리는 값 (ms)

function tickSound(at, dest) {
  const osc = ctx.createOscillator(), env = ctx.createGain();
  osc.frequency.value = 2000;
  env.gain.setValueAtTime(0.7, at);
  env.gain.exponentialRampToValueAtTime(0.001, at + 0.04);
  osc.connect(env).connect(dest);
  osc.start(at);
  osc.stop(at + 0.05);
}

function showCalibration(msg, { running = false, result = null } = {}) {
  calResult = result;
  $('calMsg').textContent = msg;
  $('calStart').disabled = running;
  $('calStart').textContent = result == null ? '시작' : '다시 재기';
  $('calStart').classList.toggle('primary', result == null);
  $('calApply').hidden = result == null;
  if (!running) $('calBeat').textContent = '';
}

/** 틱을 내고, 마이크에 들어온 박수(또는 틱 자체)와의 시간 차이로 싱크 보정값을 구한다. */
async function calibrate() {
  if (calRun) return;
  let stopped = false, cleanup = () => {};
  const run = calRun = { stop() { stopped = true; cleanup(); if (calRun === run) calRun = null; } };
  showCalibration('마이크를 준비하는 중...', { running: true });
  try {
    pause();
    await enableMic();
    if (stopped) return;
    if (!micOn) return showCalibration('마이크를 쓸 수 없습니다. 브라우저의 마이크 권한을 확인하세요.');

    const out = ctx.createGain();
    out.connect(ctx.destination);
    const node = new AudioWorkletNode(ctx, 'onset-processor');
    micSource.connect(node);
    node.connect(sink);
    const onsets = [];
    node.port.onmessage = (e) => onsets.push(e.data);
    cleanup = () => { out.disconnect(); micSource.disconnect(node); node.disconnect(); node.port.close(); };

    const start = ctx.currentTime + 0.8;
    const ticks = Array.from({ length: LEAD_TICKS + COUNT_TICKS }, (_, i) => start + i * TICK_PERIOD);
    for (const t of ticks) tickSound(t, out);
    showCalibration('소리에 맞춰 박수를 치세요.', { running: true });

    // 마지막 틱에 대한 박수까지 기다린다. 끝은 오디오 시계로 판단한다 (탭이 가려져도 어긋나지 않게)
    const end = ticks[ticks.length - 1] + TICK_PERIOD + outputLatency() + micInputLatency;
    while (!stopped && ctx.currentTime < end) {
      const n = ticks.filter((t) => t + outputLatency() <= ctx.currentTime).length;
      $('calBeat').textContent = n === 0 ? '' : n <= LEAD_TICKS ? '듣기' : `${n - LEAD_TICKS} / ${COUNT_TICKS}`;
      await new Promise((r) => setTimeout(r, 30));
    }
    if (stopped) return;

    // 채점(sungTime)이 이미 빼는 지연은 여기서도 빼고, 남는 만큼만 싱크 보정으로 쓴다
    const known = outputLatency() + micInputLatency;
    const r = estimateLatency(ticks.slice(LEAD_TICKS), onsets.map((t) => t - known),
      { min: +sync.min / 1000, max: +sync.max / 1000 });
    if (r.error === 'silent') return showCalibration('소리가 들어오지 않았습니다. 마이크 가까이에서 더 크게 쳐 주세요.');
    if (r.error) return showCalibration('박자가 고르지 않아 재지 못했습니다. 조용한 곳에서 다시 해 보세요.');
    const ms = Math.round((r.offset * 1000) / +sync.step) * +sync.step;
    showCalibration(`싱크 보정 ${ms}ms (지금 ${sync.value}ms) · ${COUNT_TICKS}번 중 ${r.hits}번 맞음, 흔들림 ±${Math.round(r.spread * 1000)}ms`,
      { result: ms });
  } catch (e) {
    if (!stopped) showCalibration(`재지 못했습니다: ${e.message}`);
  } finally {
    if (!stopped) run.stop();
  }
}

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
  if (midi != null) {
    // 화면에는 가장 가까운 노트와 같은 옥타브로 접어서 표시
    const near = r.target ?? nearestNoteMidi(t) ?? (song.lo + song.hi) / 2;
    const m = near + foldDiff(r.matched ?? midi, near);
    const a = r.target == null ? null : Math.abs(r.diff);
    trail.push({ t, m, hit: a == null ? -1 : a <= FULL_TOL ? 1 : a <= HALF_TOL ? 0.5 : 0 });
  }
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
  const y = (m) => H - (m - song.lo) * semi;

  // 반음 격자, C음에는 이름 표시
  g.font = `${11 * dpr}px system-ui`;
  g.textBaseline = 'middle';
  for (let m = Math.ceil(song.lo); m <= song.hi; m++) {
    const isC = ((m % 12) + 12) % 12 === 0;
    g.fillStyle = isC ? 'rgba(255,255,255,.10)' : 'rgba(255,255,255,.035)';
    g.fillRect(0, Math.round(y(m)), W, 1);
    if (isC) { g.fillStyle = COLORS.dim; g.fillText(midiName(m), 6 * dpr, y(m) - 8 * dpr); }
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
  });
  g.globalAlpha = 1;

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
      const s = scorer.summary(false);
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
$('songSelect').onchange = (e) => loadSong(e.target.value);
$('instVol').oninput = (e) => { if (instGain) instGain.gain.value = +e.target.value; };
$('vocVol').oninput = (e) => { if (vocGain) vocGain.gain.value = +e.target.value; };

const sync = $('sync');
sync.value = localStorage.getItem('karaoke.sync') ?? 0;
const showSync = () => { $('syncVal').textContent = `${sync.value}ms`; };
sync.oninput = () => { showSync(); localStorage.setItem('karaoke.sync', sync.value); };
showSync();

$('calOpen').onclick = () => { pause(); showCalibration(''); $('calibrate').showModal(); };
$('calStart').onclick = calibrate;
$('calApply').onclick = () => {
  sync.value = calResult;
  sync.oninput();
  $('calibrate').close();
};
$('calClose').onclick = () => $('calibrate').close();
$('calibrate').addEventListener('close', () => calRun?.stop());   // Esc로 닫아도 멈춘다

$('lyricSync').oninput = (e) => {
  if (!song) return;
  localStorage.setItem(`karaoke.lyricOffset.${song.id}`, e.target.value);
  prepareLyrics();
};

$('seek').oninput = () => { tick.seeking = true; };
$('seek').onchange = (e) => { tick.seeking = false; seekTo(+e.target.value); };
$('resClose').onclick = () => { $('result').close(); seekTo(0); };

document.addEventListener('keydown', (e) => {
  if (e.target.matches('input, select') || (e.target.matches('button') && e.code === 'Space')) return;
  if (document.querySelector('dialog[open]') || !song) return;
  if (e.code === 'Space') { e.preventDefault(); playing ? pause() : play(); }
  else if (e.code === 'ArrowLeft') seekTo(songTime() - 5);
  else if (e.code === 'ArrowRight') seekTo(songTime() + 5);
});

if (SELFTEST) {
  $('micBtn').textContent = '점검 모드 (원곡 보컬 입력)';
  $('micBtn').disabled = true;
  $('calOpen').disabled = true;
}

loadSongList();
requestAnimationFrame(tick);
