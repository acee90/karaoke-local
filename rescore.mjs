#!/usr/bin/env node
// 플레이어에서 저장한 마이크 녹음을 다시 채점해 실시간 점수와 비교한다.
//
//   node rescore.mjs 녹음.wav [...]
//
// 2점 넘게 다르면 실시간 분석이 끊겼거나 시각이 틀어진 것이다 (종료 코드 1).
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeWav, rescore } from './player/recording.js';

const MAX_DIFF = 2;
const songs = process.env.KARAOKE_SONGS || join(dirname(fileURLToPath(import.meta.url)), 'songs');
const files = process.argv.slice(2);
if (!files.length) {
  console.error('사용법: node rescore.mjs 녹음.wav [...]');
  process.exit(1);
}
for (const file of files) {
  try {
    const b = readFileSync(file);
    const rec = decodeWav(b.buffer.slice(b.byteOffset, b.byteOffset + b.length));
    const { meta } = rec;
    if (/[\\/]|^\.\.?$/.test(meta.song)) throw new Error(`곡 이름이 이상합니다: ${meta.song}`);
    const chart = JSON.parse(readFileSync(join(songs, meta.song, 'chart.json'), 'utf8'));
    const s = rescore(rec, chart), diff = s.score - meta.score;
    console.log(`\n■ ${meta.title} (${(rec.samples.length / meta.sampleRate).toFixed(0)}초 녹음)`);
    if (chart.notes.length !== meta.noteCount) console.log('  주의: 녹음한 뒤에 노트가 다시 만들어져서 점수가 다를 수 있습니다.');
    if (meta.truncated) console.log('  주의: 녹음이 너무 길어 뒷부분이 저장되지 않았습니다.');
    console.log(`  실시간 ${meta.score.toFixed(1)}점   다시 채점 ${s.score.toFixed(1)}점   차이 ${diff >= 0 ? '+' : ''}${diff.toFixed(1)}`
      + (Math.abs(diff) <= MAX_DIFF ? '' : `   ✗ ${MAX_DIFF}점 넘게 다름`));
    if (!(Math.abs(diff) <= MAX_DIFF)) process.exitCode = 1;
  } catch (e) {
    console.error(`${file}: ${e.message}`);
    process.exitCode = 1;
  }
}
