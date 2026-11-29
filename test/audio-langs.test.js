'use strict';
// Idiomas de audio de un canal: tabla PMT del MPEG-TS, pistas EXT-X-MEDIA del HLS, y qué pista
// elegir. Los fixtures son los primeros 4 KB de segmentos: tres de canales reales y el resto
// generados con ffmpeg (el orden esperado es el de ffmpeg -i, que es el que usa "-map 0:a:N").

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { normalizeLang, parseTsAudio, renditionLanguages, audioIndex, languageSummary } = require('../lib/audio-langs');

const fixture = (name) => fs.readFileSync(path.join(__dirname, 'fixtures', name));

test('normalizeLang unifica códigos de 2 y 3 letras, regiones y mayúsculas', () => {
  for (const code of ['es', 'ES', 'spa', 'esp', 'es-419', 'es-MX', 'es_AR', ' spa ', 'esl', 'esn']) assert.equal(normalizeLang(code), 'spa', code);
  for (const code of ['en', 'eng', 'en-US', 'EN']) assert.equal(normalizeLang(code), 'eng', code);
  for (const code of ['pt', 'por', 'pt-BR']) assert.equal(normalizeLang(code), 'por', code);
  for (const code of ['fr', 'fra', 'fre']) assert.equal(normalizeLang(code), 'fra', code);
  for (const code of ['de', 'deu', 'ger']) assert.equal(normalizeLang(code), 'deu', code);
  for (const code of ['it', 'ita']) assert.equal(normalizeLang(code), 'ita', code);
  for (const code of ['ca', 'cat']) assert.equal(normalizeLang(code), 'cat', code);
  for (const code of ['', undefined, null, 'und', 'UND', '   ']) assert.equal(normalizeLang(code), 'und', String(code));
  // Desconocidos: en minúsculas, tal cual (sin la región).
  assert.equal(normalizeLang('QAA'), 'qaa');
  assert.equal(normalizeLang('ja'), 'ja');
  assert.equal(normalizeLang('zh-Hans'), 'zh');
});

test('parseTsAudio: pistas de audio en el orden de la PMT, con su idioma', () => {
  assert.deepEqual(parseTsAudio(fixture('eng-spa-spa.ts')), ['eng', 'spa', 'spa']);
  // AC-3 en modo DVB: stream_type 0x06 con descriptor 0x6a. Es audio y cuenta.
  assert.deepEqual(parseTsAudio(fixture('por-ac3-dvb-spa-aac.ts')), ['por', 'spa']);
  assert.deepEqual(parseTsAudio(fixture('audio-only-spa.ts')), ['spa']);
});

test('parseTsAudio con segmentos reales: audio antes que el video, MPEG audio y sin etiqueta', () => {
  assert.deepEqual(parseTsAudio(fixture('real-spa-aac.ts')), ['spa']); // la PMT lista el audio primero
  assert.deepEqual(parseTsAudio(fixture('real-spa-mp2.ts')), ['spa']); // stream_type 0x04
  assert.deepEqual(parseTsAudio(fixture('real-untagged-mp2.ts')), ['und']); // 0x03 sin descriptor de idioma
});

test('parseTsAudio devuelve null si no hay PMT o no es MPEG-TS', () => {
  assert.equal(parseTsAudio(fixture('truncated.ts')), null);
  assert.equal(parseTsAudio(fixture('not-ts.mp4')), null);
  assert.equal(parseTsAudio(Buffer.alloc(0)), null);
  assert.equal(parseTsAudio(Buffer.alloc(4096, 0x47)), null); // sincronía sin tablas válidas
});

test('parseTsAudio no se rompe con un buffer que corta en mitad de un paquete', () => {
  const buf = fixture('eng-spa-spa.ts');
  assert.deepEqual(parseTsAudio(buf.subarray(0, 4000)), ['eng', 'spa', 'spa']);
});

test('renditionLanguages: pistas TYPE=AUDIO de la master, en orden; ignora subtítulos y video', () => {
  const master = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="es-419",NAME="Español",DEFAULT=YES,URI="a/es.m3u8"',
    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",LANGUAGE="en",NAME="English",URI="s/en.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",URI="a/en.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Sin idioma",URI="a/x.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=1000000,AUDIO="aud"',
    'v.m3u8',
  ].join('\r\n');
  assert.deepEqual(renditionLanguages(master), ['spa', 'eng', 'und']);
  assert.deepEqual(renditionLanguages('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nv.m3u8\n'), []);
  assert.deepEqual(renditionLanguages(''), []);
});

test('audioIndex: la primera pista en el idioma preferido; si no hay, la 0', () => {
  assert.equal(audioIndex(['eng', 'spa', 'spa'], 'spa'), 1);
  assert.equal(audioIndex(['spa', 'eng'], 'es'), 0);
  assert.equal(audioIndex(['eng', 'por'], 'spa'), 0);
  assert.equal(audioIndex(['und', 'spa'], 'es-419'), 1);
  assert.equal(audioIndex([], 'spa'), 0);
  assert.equal(audioIndex(null, 'spa'), 0);
  assert.equal(audioIndex(['eng', 'spa'], ''), 0); // sin preferencia: la primera
});

test('languageSummary: idiomas únicos para el menú, el preferido primero', () => {
  assert.equal(languageSummary(['eng', 'spa', 'spa'], [], 'spa'), 'spa,eng');
  assert.equal(languageSummary(['eng'], ['por', 'eng'], 'spa'), 'eng,por');
  assert.equal(languageSummary(['und'], ['spa'], 'spa'), 'spa');
  assert.equal(languageSummary(['und', 'und'], [], 'spa'), 'und'); // hay audio, pero sin etiqueta
  assert.equal(languageSummary([], [], 'spa'), ''); // sin datos
  assert.equal(languageSummary(null, undefined, 'spa'), '');
  assert.equal(languageSummary(['eng', 'spa'], null, ''), 'eng,spa'); // sin preferencia: orden de aparición
});
