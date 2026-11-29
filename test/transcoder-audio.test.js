'use strict';
// El transcodificador mapea la pista de audio que le indica audioTrack(separateAudio), tanto con
// la playlist de la variante como cuando pasa a la master porque la variante vino sin audio.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createTranscoder, ffmpegArgs } = require('../lib/transcoder');

const FAKE = path.join(__dirname, 'fixtures', 'fake-ffmpeg.js');

const audioMap = (args) => {
  const maps = args.map((a, i) => (a === '-map' ? args[i + 1] : null)).filter(Boolean);
  return maps.find((m) => m.startsWith('0:a'));
};
const inputOf = (args) => args[args.indexOf('-i') + 1];

async function until(check, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timeout esperando: ${label}`);
}

test('ffmpegArgs: -map 0:a:N con la pista pedida, opcional si no se exige audio', () => {
  const args = (o) => ffmpegArgs({ input: 'in.m3u8', outDir: '/tmp/x', ...o });
  assert.equal(audioMap(args({ requireAudio: true })), '0:a:0');
  assert.equal(audioMap(args({ requireAudio: false })), '0:a:0?');
  assert.equal(audioMap(args({ requireAudio: true, audioIndex: 2 })), '0:a:2');
  assert.equal(audioMap(args({ requireAudio: false, audioIndex: 1 })), '0:a:1?');
  assert.ok(args({}).includes('0:v:0'), 'el video sigue siendo 0:v:0');
});

test('createTranscoder pide la pista a audioTrack, con la variante y con la master', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'transcoder-audio-'));
  const calls = path.join(dir, 'calls.jsonl');
  process.env.FAKE_FFMPEG_LOG = calls;
  process.env.FAKE_FFMPEG_NO_AUDIO_ON = 'media.m3u8'; // la variante viene sin audio
  const asked = [];
  const transcoder = createTranscoder({
    input: 'http://127.0.0.1:1/live/media.m3u8',
    audioInput: 'http://127.0.0.1:1/live/index.m3u8',
    outDir: path.join(dir, 'out'),
    ffmpegPath: FAKE,
    log: () => {},
    audioTrack: (separate) => {
      asked.push(separate);
      return separate ? 5 : 2;
    },
  });
  try {
    transcoder.touch();
    const runs = await until(() => {
      const lines = fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean) : [];
      return lines.length >= 2 && lines.map((l) => JSON.parse(l));
    }, 15000, 'dos arranques de ffmpeg');
    assert.equal(inputOf(runs[0]), 'http://127.0.0.1:1/live/media.m3u8');
    assert.equal(audioMap(runs[0]), '0:a:2');
    assert.equal(inputOf(runs[1]), 'http://127.0.0.1:1/live/index.m3u8');
    assert.equal(audioMap(runs[1]), '0:a:5');
    assert.deepEqual(asked.slice(0, 2), [false, true]);
  } finally {
    await transcoder.stop();
    delete process.env.FAKE_FFMPEG_NO_AUDIO_ON;
  }
});

test('sin audioTrack (o si devuelve null) se usa la pista 0, como antes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'transcoder-audio-'));
  const calls = path.join(dir, 'calls.jsonl');
  process.env.FAKE_FFMPEG_LOG = calls;
  for (const audioTrack of [undefined, () => null]) {
    fs.rmSync(calls, { force: true });
    const transcoder = createTranscoder({ input: 'http://127.0.0.1:1/live/media.m3u8', outDir: path.join(dir, 'out'), ffmpegPath: FAKE, log: () => {}, audioTrack });
    try {
      transcoder.touch();
      const run = await until(() => fs.existsSync(calls) && JSON.parse(fs.readFileSync(calls, 'utf8').split('\n')[0]), 10000, 'un arranque');
      assert.equal(audioMap(run), '0:a:0');
    } finally {
      await transcoder.stop();
    }
  }
});
