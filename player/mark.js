// 정답 표시 화면: 들으면서 음절·줄·박·노트의 시각을 찍어 songs/<곡>/truth.json을 만든다.
//
// 자동으로 찾은 노트 시작은 화면에 보여 주지 않는다. 보면서 찍으면 정답이 자동 결과를 닮아
// 평가의 의미가 없어지기 때문이다.
import { midiName } from './pitch.js';
import { emptyMarks, tap, startRefine, shiftAll, notesFromSyllables, problems, toTruth, fromTruth } from './marks.js';

const $ = (id) => document.getElementById(id);
const canvas = $('view'), g = canvas.getContext('2d');
const SPAN = 4;            // 화면에 보이는 시간 (초)
const PEAK_HZ = 1000;      // 파형 요약의 초당 칸 수
const COLORS = { syllables: '#e9eaf0', line: '#ff5d8f', beats: '#facc15', notes: '#5b6cff' };

let ctx = null, vocGain, instGain;
let song = null;           // { id, chart, voc, inst, peaks }
let marks = null, layer = 'syllables', refine = false, selected = null, lastTap = null;
let dirty = false, history = [], loadToken = 0;
let playing = false, rate = 0.5, startedAt = 0, startPos = 0, pos = 0, sources = [], tickTimer = null, ticked = 0;

function setStatus(text, error = false) {
  $('status').textContent = text;
  $('status').classList.toggle('error', error);
}
const fmt = (t) => `${Math.floor(t / 60)}:${(t % 60).toFixed(2).padStart(5, '0')}`;

// ---------------------------------------------------------------- 재생
// <audio>의 배속은 시각이 거칠어서 버퍼를 직접 느리게 튼다. 대신 음이 낮게 들린다.

// 노래방 화면에서 맞춘 "화면 싱크"도 더한다. 블루투스 이어폰이면 찍은 시각이 그만큼 늦어지기 때문
const latency = () => (ctx.outputLatency || 0) + (ctx.baseLatency || 0) + (+localStorage.getItem('karaoke.heard') || 0) / 1000;
/** 지금 귀에 들리는 곡 위치 */
const heard = () => (playing ? Math.max(startPos, startPos + (ctx.currentTime - latency() - startedAt) * rate) : pos);

async function play() {
  if (!song || playing) return;
  const id = song.id;
  await ctx.resume();
  if (playing || song?.id !== id) return;
  if (pos >= marks.segment[1] - 0.05 || pos < marks.segment[0] - 2) pos = marks.segment[0];
  rate = +$('rate').value;
  startPos = pos;
  startedAt = ctx.currentTime + 0.06;
  sources = [[song.voc, vocGain], [song.inst, instGain]].map(([buffer, out]) => {
    const s = ctx.createBufferSource();
    s.buffer = buffer;
    s.playbackRate.value = rate;
    s.connect(out);
    s.start(startedAt, startPos);
    return s;
  });
  playing = true;
  selected = null;
  ticked = startPos;
  tickTimer = setInterval(scheduleTicks, 50);
  $('play').textContent = '멈춤';
}

function stop() {
  if (!playing) return;
  pos = Math.min(heard(), song.chart.duration);
  playing = false;
  clearInterval(tickTimer);
  for (const s of sources) { s.stop(); s.disconnect(); }
  sources = [];
  $('play').textContent = '재생';
  refresh();
}

/** 표시한 곳에서 나는 딱 소리. 오디오 시계로 미리 예약해서 표시와 정확히 맞는다. */
function scheduleTicks() {
  const until = startPos + (ctx.currentTime + 0.15 - startedAt) * rate;
  if ($('ticks').checked) {
    for (const m of marks[layer]) {
      if (m.t < ticked || m.t >= until) continue;
      const at = Math.max(ctx.currentTime, startedAt + (m.t - startPos) / rate);
      const o = ctx.createOscillator(), v = ctx.createGain();
      o.frequency.value = m.line ? 2400 : 1600;
      v.gain.setValueAtTime(0.4, at);
      v.gain.exponentialRampToValueAtTime(0.001, at + 0.03);
      o.connect(v).connect(ctx.destination);
      o.start(at);
      o.stop(at + 0.04);
    }
  }
  ticked = until;
}

/** 고른 노트의 음을 들려준다 (음높이를 귀로 확인하기 위해). */
function beep(midi) {
  const o = ctx.createOscillator(), v = ctx.createGain(), at = ctx.currentTime;
  o.type = 'triangle';
  o.frequency.value = 440 * 2 ** ((midi - 69) / 12);
  v.gain.setValueAtTime(0.25, at);
  v.gain.exponentialRampToValueAtTime(0.001, at + 0.5);
  o.connect(v).connect(ctx.destination);
  o.start(at);
  o.stop(at + 0.5);
}

// ---------------------------------------------------------------- 편집

/** 바꾸기 직전에 부른다. */
function remember() {
  history.push(JSON.stringify(marks));
  if (history.length > 200) history.shift();
  dirty = true;
}

function undo() {
  if (!history.length) return;
  marks = JSON.parse(history.pop());
  selected = lastTap = null;
  dirty = true;
  refresh();
}

function tapNow(line) {
  if (layer === 'notes') return;   // 노트는 음절에서 만들고 멈춘 상태에서 고친다
  const t = heard();
  remember();
  lastTap = tap(marks, layer, t, { line, refine });
  if (!lastTap) {
    history.pop();
    setStatus('가까운 표시가 없어 넘어갔습니다. 빠진 것은 "두 번째로 찍기"를 끄고 찍으세요.');
  }
  counts();
}

function remove(mark) {
  remember();
  marks[layer] = marks[layer].filter((m) => m !== mark);
  if (selected === mark) selected = null;
  refresh();
}

function counts() {
  const lines = marks.syllables.filter((s) => s.line).length;
  $('counts').textContent = `음절 ${marks.syllables.length} · 줄 ${lines} · 박 ${marks.beats.length} · 노트 ${marks.notes.length}`;
}

function refresh() {
  if (!marks) return;
  counts();
  [$('segA').value, $('segB').value] = marks.segment;
  for (const b of document.querySelectorAll('[data-layer]')) b.setAttribute('aria-pressed', b.dataset.layer === layer);
  $('refine').setAttribute('aria-pressed', refine);
  $('refine').hidden = layer === 'notes';
  $('fromSyl').hidden = layer !== 'notes';
  const list = problems(marks, song.chart.lyrics?.lines ?? []);
  $('problems').replaceChildren(...(list.length ? list.map(({ t, text }) => {
    const li = document.createElement('li'), b = document.createElement('button');
    b.textContent = `${fmt(t)}  ${text}`;
    b.onclick = () => { stop(); pos = t; };
    li.append(b);
    return li;
  }) : [Object.assign(document.createElement('li'), { textContent: '없음' })]));
}

function setLayer(name) {
  layer = name;
  refine = false;
  selected = lastTap = null;
  refresh();
}

function setSegment(a, b) {
  a = Math.max(0, Math.min(a, song.chart.duration - 1));
  b = Math.max(a + 1, Math.min(b, song.chart.duration));
  if (!Number.isFinite(a) || !Number.isFinite(b)) return refresh();
  remember();
  marks.segment = [Math.round(a * 100) / 100, Math.round(b * 100) / 100];
  refresh();
}

/** 고른 노트를 재생 위치에서 둘로 나눈다 (한 글자를 여러 음으로 부른 곳). */
function splitNote() {
  const n = marks.notes.find((x) => pos > x.t + 0.02 && pos < x.t + x.d - 0.02);
  if (!n) return setStatus('나눌 노트 안을 클릭해 위치를 정한 뒤 S를 누르세요.');
  remember();
  const at = Math.round(pos * 1000) / 1000, end = n.t + n.d;
  n.d = Math.round((at - n.t) * 1000) / 1000;
  selected = { t: at, d: Math.round((end - at) * 1000) / 1000, midi: n.midi };
  marks.notes.push(selected);
  marks.notes.sort((a, b) => a.t - b.t);
  refresh();
}

// ---------------------------------------------------------------- 불러오기와 저장

function makePeaks(buffer) {
  const x = buffer.getChannelData(0), step = buffer.sampleRate / PEAK_HZ;
  const out = new Float32Array(Math.floor(x.length / step));
  let max = 0.01;
  for (let i = 0; i < out.length; i++) {
    let p = 0;
    for (let k = Math.floor(i * step), e = Math.floor((i + 1) * step); k < e; k++) p = Math.max(p, Math.abs(x[k]));
    out[i] = p;
    if (p > max) max = p;
  }
  return out.map((p) => p / max);
}

async function loadSong(id) {
  const token = ++loadToken;
  stop();
  song = marks = null;
  $('play').disabled = $('save').disabled = true;
  setStatus('곡을 불러오는 중...');
  try {
    if (!ctx) {
      ctx = new AudioContext({ latencyHint: 'interactive' });
      vocGain = ctx.createGain(); instGain = ctx.createGain();
      vocGain.gain.value = +$('vocVol').value; instGain.gain.value = +$('instVol').value;
      vocGain.connect(ctx.destination); instGain.connect(ctx.destination);
    }
    const base = `/songs/${encodeURIComponent(id)}`;
    const get = async (url) => {
      const r = await fetch(url, { cache: 'no-store' });
      if (!r.ok) throw new Error(`${url} (${r.status})`);
      return r;
    };
    const stem = async (s) => ctx.decodeAudioData(await (await get(`/api/stem?song=${encodeURIComponent(id)}&stem=${s}`)).arrayBuffer());
    const [chart, voc, inst, old] = await Promise.all([
      get(`${base}/chart.json`).then((r) => r.json()), stem('vocals'), stem('instrumental'),
      fetch(`/api/truth?song=${encodeURIComponent(id)}`, { cache: 'no-store' }).then((r) => {
        if (!r.ok) throw new Error('저장된 정답을 읽지 못했습니다');   // 못 읽은 채 저장하면 덮어쓰게 된다
        return r.json();
      })]);
    if (token !== loadToken) return;
    song = { id, chart, voc, inst, peaks: makePeaks(voc) };
    const first = Math.max(0, (chart.lyrics?.lines?.[0]?.t ?? chart.notes[0]?.t ?? 0) - 1);
    marks = old ? fromTruth(old) : emptyMarks([Math.round(first * 10) / 10, Math.round(Math.min(chart.duration, first + 60) * 10) / 10]);
    pos = marks.segment[0];
    history = []; dirty = false; selected = lastTap = null; refine = false;
    $('play').disabled = $('save').disabled = false;
    setStatus(old ? '저장해 둔 정답을 불러왔습니다.' : '새로 표시합니다.');
    refresh();
  } catch (e) {
    if (token === loadToken) setStatus(`불러오지 못했습니다: ${e.message}`, true);
  }
}

async function save() {
  if (!song) return;
  const body = JSON.stringify(toTruth(marks)), id = song.id, saved = history.length;
  try {
    const r = await fetch(`/api/truth?song=${encodeURIComponent(id)}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.status);
    if (song?.id === id && history.length === saved) dirty = false;
    setStatus('저장했습니다. node evaluate.mjs 로 평가할 수 있습니다.');
  } catch (e) {
    setStatus(`저장하지 못했습니다: ${e.message}`, true);
  }
}

// ---------------------------------------------------------------- 그리기

let viewL = 0;
const xOf = (t) => ((t - viewL) / SPAN) * canvas.width;
const tOf = (x) => viewL + (x / canvas.clientWidth) * SPAN;

/** 노트 세로 위치: 구간 안 노트의 음역에 맞춘다. */
function noteY(H) {
  const m = marks.notes.map((n) => n.midi);
  const lo = (m.length ? Math.min(...m) : 55) - 2, hi = (m.length ? Math.max(...m) : 72) + 2;
  return { y: (v) => H - ((v - lo + 0.5) / (hi - lo + 1)) * H, h: H / (hi - lo + 1) };
}

function draw() {
  const dpr = window.devicePixelRatio || 1;
  const W = Math.round(canvas.clientWidth * dpr), H = Math.round(canvas.clientHeight * dpr);
  if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; }
  g.clearRect(0, 0, W, H);
  if (!song) return;
  const now = heard();
  viewL = now - SPAN * 0.4;

  g.fillStyle = 'rgba(255,255,255,.04)';
  g.fillRect(xOf(marks.segment[0]), 0, xOf(marks.segment[1]) - xOf(marks.segment[0]), H);
  g.fillStyle = '#4a4f66';
  for (let x = 0; x < W; x += dpr) {
    const a = Math.floor((viewL + (x / W) * SPAN) * PEAK_HZ), b = Math.max(a + 1, Math.floor((viewL + ((x + dpr) / W) * SPAN) * PEAK_HZ));
    let p = 0;
    for (let i = Math.max(0, a); i < b && i < song.peaks.length; i++) p = Math.max(p, song.peaks[i]);
    g.fillRect(x, H / 2 - (p * H) / 2.2, dpr, Math.max(1, (p * H) / 1.1));
  }

  g.font = `${11 * dpr}px system-ui`;
  if (layer === 'notes') {
    const { y, h } = noteY(H), { hop, midi } = song.chart.f0;
    g.fillStyle = 'rgba(250,204,21,.6)';   // 음높이를 고칠 때 참고할 원곡 음높이 곡선
    for (let k = Math.max(0, Math.floor(viewL / hop)); k * hop < viewL + SPAN && k < midi.length; k++) {
      if (midi[k] != null) g.fillRect(xOf(k * hop), y(midi[k]) - dpr, 2 * dpr, 2 * dpr);
    }
    for (const n of marks.notes) {
      if (n.t + n.d < viewL || n.t > viewL + SPAN) continue;
      g.fillStyle = n === selected ? COLORS.line : COLORS.notes;
      g.globalAlpha = 0.75;
      g.fillRect(xOf(n.t), y(n.midi) - h / 2, xOf(n.t + n.d) - xOf(n.t) - dpr, h);
      g.globalAlpha = 1;
      g.fillStyle = '#fff';
      g.fillText(midiName(n.midi), xOf(n.t) + 3 * dpr, y(n.midi) + 4 * dpr);
    }
  } else {
    for (const m of marks[layer]) {
      if (m.t < viewL || m.t > viewL + SPAN) continue;
      g.fillStyle = m.line ? COLORS.line : COLORS[layer];
      const w = (m === selected ? 4 : 2) * dpr;
      g.fillRect(xOf(m.t) - w / 2, m.line ? 0 : H * 0.12, w, H);
      if (m.line) g.fillText('줄', xOf(m.t) + 5 * dpr, 13 * dpr);
      if (m.refined) g.fillText('×2', xOf(m.t) + 5 * dpr, H - 6 * dpr);
    }
  }
  g.fillStyle = '#4ade80';
  g.fillRect(xOf(now), 0, dpr, H);
}

function showLyrics(now) {
  const L = song.chart.lyrics?.lines ?? [];
  let c = -1;
  while (c + 1 < L.length && L[c + 1].t - 0.3 <= now) c++;
  $('prev').textContent = L[c - 1]?.text ?? '';
  $('now').textContent = L.length ? L[c]?.text ?? '' : '가사가 없습니다';
  $('next').textContent = L[c + 1]?.text ?? '';
}

function frame() {
  if (song) {
    const now = heard();
    if (playing && now >= marks.segment[1]) stop();
    $('time').textContent = fmt(heard());
    showLyrics(now);
  }
  draw();
  requestAnimationFrame(frame);
}

// ---------------------------------------------------------------- 조작

let drag = null;
canvas.onpointerdown = (e) => {
  if (!song || playing) return;
  const t = tOf(e.offsetX), near = (8 / canvas.clientWidth) * SPAN;
  let hit = null;
  if (layer === 'notes') {
    const { y, h } = noteY(canvas.clientHeight);
    hit = marks.notes.find((n) => t >= n.t && t < n.t + n.d && Math.abs(e.offsetY - y(n.midi)) <= Math.max(6, h / 2)) ?? null;
    if (hit) beep(hit.midi);
  } else {
    for (const m of marks[layer]) if (Math.abs(m.t - t) <= near && (!hit || Math.abs(m.t - t) < Math.abs(hit.t - t))) hit = m;
  }
  selected = hit;
  canvas.setPointerCapture(e.pointerId);
  // 빈 곳(또는 노트)을 클릭만 하면 재생 위치를 옮기고, 빈 곳을 끌면 화면을 민다
  drag = { x: e.offsetX, t0: hit ? hit.t : pos, hit, moved: false, at: t };
};
canvas.onpointermove = (e) => {
  if (!drag) return;
  const dt = ((e.offsetX - drag.x) / canvas.clientWidth) * SPAN;
  if (!drag.moved && Math.abs(e.offsetX - drag.x) < 3) return;
  if (drag.hit) {
    if (!drag.moved) remember();
    drag.hit.t = Math.max(0, Math.round((drag.t0 + dt) * 1000) / 1000);
  } else pos = Math.max(0, Math.min(song.chart.duration, drag.t0 - dt));
  drag.moved = true;
};
canvas.onpointerup = canvas.onpointercancel = () => {
  if (!drag) return;
  if (!drag.moved && (!drag.hit || layer === 'notes')) pos = Math.max(0, Math.min(song.chart.duration, drag.at));
  if (drag.moved && drag.hit) { marks[layer].sort((a, b) => a.t - b.t); refresh(); }
  drag = null;
};
canvas.addEventListener('wheel', (e) => {
  if (!song || playing) return;
  e.preventDefault();
  pos = Math.max(0, Math.min(song.chart.duration, pos + ((e.deltaX || e.deltaY) / canvas.clientWidth) * SPAN));
}, { passive: false });

document.addEventListener('keydown', (e) => {
  if (!song) return;
  if ((e.ctrlKey || e.metaKey) && e.code === 'KeyS') { e.preventDefault(); return void save(); }
  if (e.target.matches('select, input[type=number]')) return;
  if ((e.ctrlKey || e.metaKey) && e.code === 'KeyZ') { e.preventDefault(); return undo(); }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const key = e.code;
  const handled = ['Space', 'Enter', 'Escape', 'Backspace', 'Delete', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'KeyL', 'KeyS', 'Home'];
  if (!handled.includes(key)) return;
  // 멈춘 상태에서 버튼에 있는 포커스는 버튼이 쓴다. 재생 중에는 언제나 찍기가 우선이다
  if (!playing && e.target.matches('button, a, input') && (key === 'Space' || key === 'Enter')) return;
  e.preventDefault();
  if (key === 'Home') { stop(); pos = marks.segment[0]; return; }
  if (playing) {
    if (e.repeat) return;
    if (key === 'Space' || key === 'Enter') tapNow(key === 'Enter');
    else if (key === 'Escape') stop();
    else if (key === 'Backspace' && lastTap) { undo(); }
    return;
  }
  if (key === 'Space') return void play();
  if (key === 'KeyS' && layer === 'notes') return splitNote();
  if (!selected) {
    if (key === 'ArrowLeft') pos = Math.max(0, pos - 0.1);
    if (key === 'ArrowRight') pos = Math.min(song.chart.duration, pos + 0.1);
    return;
  }
  if (key === 'Delete' || key === 'Backspace') return remove(selected);
  if (key === 'Escape') { selected = null; return; }
  if (key === 'ArrowLeft' || key === 'ArrowRight') {
    remember();
    selected.t = Math.max(0, Math.round((selected.t + (key === 'ArrowLeft' ? -0.005 : 0.005)) * 1000) / 1000);
    marks[layer].sort((a, b) => a.t - b.t);
  } else if (layer === 'notes' && (key === 'ArrowUp' || key === 'ArrowDown')) {
    remember();
    selected.midi += key === 'ArrowUp' ? 1 : -1;
    beep(selected.midi);
  } else if (layer === 'syllables' && key === 'KeyL') {
    remember();
    selected.line = !selected.line;
  } else return;
  refresh();
});
// 재생 중 Space를 떼면 포커스된 버튼이 눌리는 것을 막는다
document.addEventListener('keyup', (e) => { if (playing && e.code === 'Space') e.preventDefault(); });

$('play').onclick = () => { $('play').blur(); if (playing) stop(); else play(); };
$('home').onclick = () => { stop(); pos = marks?.segment[0] ?? 0; $('home').blur(); };
$('save').onclick = () => { $('save').blur(); save(); };
$('rate').onchange = () => { $('rate').blur(); stop(); };
$('vocVol').oninput = (e) => { if (vocGain) vocGain.gain.value = +e.target.value; };
$('instVol').oninput = (e) => { if (instGain) instGain.gain.value = +e.target.value; };
$('segA').onchange = $('segB').onchange = () => { if (song) { stop(); setSegment(+$('segA').value, +$('segB').value); } };
$('segHere').onclick = () => { if (song) { stop(); setSegment(pos, pos + 60); $('segHere').blur(); } };
for (const b of document.querySelectorAll('[data-layer]')) b.onclick = () => { if (song) { stop(); setLayer(b.dataset.layer); b.blur(); } };
$('refine').onclick = () => {
  if (!song) return;
  stop();
  refine = !refine;
  if (refine) { startRefine(marks, layer); pos = marks.segment[0]; }
  $('refine').blur();
  refresh();
};
$('fromSyl').onclick = () => {
  if (!song) return;
  $('fromSyl').blur();
  if (!marks.syllables.length) return setStatus('먼저 음절을 찍으세요.');
  if (marks.notes.length && !confirm(`지금 있는 노트 ${marks.notes.length}개를 지우고 새로 만들까요?`)) return;
  remember();
  marks.notes = notesFromSyllables(marks, song.chart.f0);
  selected = null;
  setStatus('음높이는 자동으로 뽑은 값입니다. 듣고 틀린 곳을 고치세요.');
  refresh();
};
for (const [id, dt] of [['shiftL', -0.01], ['shiftR', 0.01]]) {
  $(id).onclick = () => { if (song) { stop(); remember(); shiftAll(marks, layer, dt); refresh(); } };
}
$('song').onchange = (e) => {
  if (dirty && !confirm('저장하지 않은 표시가 있습니다. 버리고 다른 곡을 열까요?')) { e.target.value = song?.id ?? ''; return; }
  e.target.blur();
  loadSong(e.target.value);
};
window.addEventListener('beforeunload', (e) => { if (dirty) e.preventDefault(); });

async function init() {
  requestAnimationFrame(frame);
  try {
    const songs = await (await fetch('/api/songs')).json();
    if (!songs.length) return setStatus('곡이 없습니다.', true);
    $('song').replaceChildren(...songs.map((s) => Object.assign(document.createElement('option'), { value: s.id, textContent: s.title })));
    await loadSong($('song').value);
  } catch (e) {
    setStatus(`곡 목록을 불러오지 못했습니다: ${e.message}`, true);
  }
}
init();
