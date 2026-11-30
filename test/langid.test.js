'use strict';
// Detección del idioma "de oído": ffmpeg graba unos segundos de audio del canal y whisper.cpp
// dice qué idioma se habla. Más un trabajador que recorre los canales sin etiqueta de a uno y
// guarda lo que escuchó.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseDetectedLanguage, createLangDetector, createHearing } = require('../lib/langid');

const FAKE_CAPTURE = path.join(__dirname, 'fixtures', 'fake-capture.js');
const FAKE_WHISPER = path.join(__dirname, 'fixtures', 'fake-whisper.js');
const lines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

test('parseDetectedLanguage: la línea de whisper.cpp, normalizada', () => {
  const out = 'whisper_init_from_file_with_params_no_state: loading model\nwhisper_full_with_state: auto-detected language: es (p = 0.973284)\n';
  assert.deepEqual(parseDetectedLanguage(out), { lang: 'spa', p: 0.973284 });
  assert.deepEqual(parseDetectedLanguage('auto-detected language: en (p = 0.51)'), { lang: 'eng', p: 0.51 });
  assert.deepEqual(parseDetectedLanguage('auto-detected language: pt (p = 1.000000)'), { lang: 'por', p: 1 });
  assert.equal(parseDetectedLanguage('nada que ver'), null);
  assert.equal(parseDetectedLanguage(''), null);
  assert.equal(parseDetectedLanguage(null), null);
});

function detector(dir) {
  return createLangDetector({ ffmpegPath: FAKE_CAPTURE, whisperPath: FAKE_WHISPER, modelPath: '/modelos/ggml-base.bin', sampleSeconds: 20, threads: 2, tmpDir: dir, log: () => {} });
}

test('detect: graba 20 s en mono a 16 kHz con los headers del canal y pregunta a whisper', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'langid-'));
  process.env.FAKE_CAPTURE_LOG = path.join(dir, 'capture.jsonl');
  process.env.FAKE_WHISPER_LOG = path.join(dir, 'whisper.jsonl');
  process.env.FAKE_WHISPER_SAYS = 'es (p = 0.912000)';
  delete process.env.FAKE_CAPTURE_FAIL;
  const result = await detector(dir).detect({ url: 'http://x/canal.m3u8', headers: { 'user-agent': 'UA/1.0', referer: 'http://sitio/' } });
  assert.deepEqual(result, { lang: 'spa', p: 0.912 });

  const [cap] = lines(process.env.FAKE_CAPTURE_LOG);
  const at = (flag) => cap[cap.indexOf(flag) + 1];
  assert.equal(at('-t'), '20');
  assert.equal(at('-i'), 'http://x/canal.m3u8');
  assert.equal(at('-ac'), '1');
  assert.equal(at('-ar'), '16000');
  assert.equal(at('-user_agent'), 'UA/1.0');
  assert.match(at('-headers'), /^Referer: http:\/\/sitio\/\r\n$/);
  assert.ok(cap.indexOf('-t') < cap.indexOf('-i'), '-t va antes de -i: corta la entrada');
  assert.ok(cap.includes('-vn'));
  const wav = cap[cap.length - 1];
  assert.match(wav, /\.wav$/);
  assert.ok(wav.startsWith(dir), 'el WAV va en tmpDir');

  const [wh] = lines(process.env.FAKE_WHISPER_LOG);
  assert.equal(wh[wh.indexOf('-m') + 1], '/modelos/ggml-base.bin');
  assert.equal(wh[wh.indexOf('-f') + 1], wav);
  assert.ok(wh.includes('-dl'), 'sólo detectar el idioma');
  assert.equal(wh[wh.indexOf('-t') + 1], '2');
  assert.equal(fs.existsSync(wav), false, 'el WAV se borra al terminar');
});

test('detect: sin headers no pasa -user_agent ni -headers; si algo falla, null', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'langid-'));
  process.env.FAKE_CAPTURE_LOG = path.join(dir, 'capture.jsonl');
  process.env.FAKE_WHISPER_LOG = path.join(dir, 'whisper.jsonl');
  process.env.FAKE_WHISPER_SAYS = 'en (p = 0.700000)';
  assert.deepEqual(await detector(dir).detect({ url: 'http://x/a.m3u8' }), { lang: 'eng', p: 0.7 });
  const [cap] = lines(process.env.FAKE_CAPTURE_LOG);
  assert.ok(!cap.includes('-user_agent') && !cap.includes('-headers'));

  process.env.FAKE_WHISPER_SAYS = ''; // whisper no detecta (música, silencio)
  assert.equal(await detector(dir).detect({ url: 'http://x/a.m3u8' }), null);

  process.env.FAKE_CAPTURE_FAIL = '1'; // el canal no responde: ni se llama a whisper
  const before = lines(process.env.FAKE_WHISPER_LOG).length;
  assert.equal(await detector(dir).detect({ url: 'http://x/caido.m3u8' }), null);
  assert.equal(lines(process.env.FAKE_WHISPER_LOG).length, before);
  delete process.env.FAKE_CAPTURE_FAIL;
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.wav')), [], 'no quedan WAV');
});

test('createHearing: recorre candidatos, guarda lo que escuchó y respeta los tiempos', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hearing-'));
  const file = path.join(dir, 'heard.json');
  let now = Date.parse('2026-11-29T12:00:00Z');
  const answers = { a: { lang: 'spa', p: 0.95 }, b: { lang: 'eng', p: 0.4 }, c: null };
  const asked = [];
  const channels = ['a', 'b', 'c'].map((id) => ({ id, name: id.toUpperCase(), source: { type: 'm3u', url: `http://x/${id}` } }));
  const opts = {
    file,
    candidates: () => channels,
    sourceOf: async (channel) => ({ url: channel.source.url, headers: {} }),
    detect: async (source) => {
      const id = source.url.slice(-1);
      asked.push(id);
      return answers[id];
    },
    minProbability: 0.6, recheckMs: 30 * 86400000, retryMs: 7 * 86400000, batch: 10,
    now: () => now, log: () => {},
  };
  const hearing = createHearing(opts);
  assert.equal(await hearing.runOnce(), 3);
  assert.deepEqual(asked, ['a', 'b', 'c']);
  assert.equal(hearing.languageOf('a'), 'spa');
  assert.equal(hearing.languageOf('b'), '', 'probabilidad baja: no se afirma');
  assert.equal(hearing.languageOf('c'), '', 'no detectó');
  assert.equal(hearing.languageOf('zzz'), '');

  // Recién escuchados: nada que hacer.
  assert.equal(await hearing.runOnce(), 0);
  // A los 8 días se reintenta sólo el que falló; a los 31, todos.
  now += 8 * 86400000;
  asked.length = 0;
  assert.equal(await hearing.runOnce(), 1);
  assert.deepEqual(asked, ['c']);
  now += 23 * 86400000;
  asked.length = 0;
  await hearing.runOnce();
  assert.deepEqual(asked.sort(), ['a', 'b', 'c']);

  // Queda en disco: otra instancia lo sabe sin escuchar.
  await new Promise((r) => setTimeout(r, 200));
  const again = createHearing({ ...opts, detect: async () => { throw new Error('no debería escuchar'); } });
  assert.equal(again.languageOf('a'), 'spa');
});

test('createHearing: batch limita cuántos escucha por vuelta; un error de sourceOf no corta la vuelta', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hearing-'));
  const channels = Array.from({ length: 5 }, (_, i) => ({ id: `c${i}`, name: `C${i}`, source: { type: 'pluto', slug: `s${i}` } }));
  const hearing = createHearing({
    file: path.join(dir, 'heard.json'),
    candidates: () => channels,
    sourceOf: async (channel) => {
      if (channel.id === 'c0') throw new Error('Pluto no respondió');
      return { url: `http://x/${channel.id}`, headers: {} };
    },
    detect: async () => ({ lang: 'spa', p: 0.9 }),
    batch: 3, now: () => Date.parse('2026-11-29T12:00:00Z'), log: () => {},
  });
  assert.equal(await hearing.runOnce(), 3);
  assert.equal(hearing.languageOf('c0'), '', 'falló: queda para reintentar');
  assert.equal(hearing.languageOf('c1'), 'spa');
  assert.equal(await hearing.runOnce(), 2);
});

test('createHearing: accept descarta idiomas que no son creíbles para el catálogo', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hearing-'));
  const answers = { a: { lang: 'zh', p: 0.79 }, b: { lang: 'por', p: 0.9 } };
  const hearing = createHearing({
    file: path.join(dir, 'heard.json'),
    candidates: () => ['a', 'b'].map((id) => ({ id, name: id, source: { type: 'm3u', url: `http://x/${id}` } })),
    sourceOf: async (channel) => ({ url: channel.source.url, headers: {} }),
    detect: async (source) => answers[source.url.slice(-1)],
    accept: new Set(['spa', 'eng', 'por']),
    now: () => Date.parse('2026-11-29T12:00:00Z'), log: () => {},
  });
  await hearing.runOnce();
  assert.equal(hearing.languageOf('a'), '', 'chino en una placa: no se muestra');
  assert.equal(hearing.languageOf('b'), 'por');
});
