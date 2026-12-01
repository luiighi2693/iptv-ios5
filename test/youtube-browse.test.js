'use strict';
// YouTube para pasear: categorías con destacados, búsqueda de canales, la página de un canal con
// sus últimos videos y el avatar de cada canal. yt-dlp es falso (test/fixtures/fake-ytdlp.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createYouTube } = require('../lib/youtube');

const FAKE = path.join(__dirname, 'fixtures', 'fake-ytdlp.js');
const calls = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

async function server(extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-browse-'));
  const log = path.join(dir, 'ytdlp.jsonl');
  process.env.FAKE_YTDLP_LOG = log;
  const images = [];
  const youtube = createYouTube({
    ytdlpPath: FAKE, ffmpegPath: 'ffmpeg', log: () => {}, prewarmMs: null,
    fetchImage: async (url) => {
      images.push(url);
      return Buffer.from('JPEG');
    },
    ...extra,
  });
  const app = express();
  app.use('/yt', youtube.router);
  const http = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${http.address().port}/yt`;
  const get = async (p) => {
    const r = await fetch(base + p);
    return { status: r.status, type: r.headers.get('content-type') || '', body: r.headers.get('content-type')?.includes('json') ? await r.json() : await r.text() };
  };
  return { get, log, images, close: () => { http.close(); http.closeAllConnections(); } };
}

// Como en el yt-dlp falso: 'UC' + 22 caracteres.
const chId = (name) => 'UC' + (name + 'x'.repeat(30)).slice(0, 22);

const CATS = [['destacados', 'Destacados'], ['noticias', 'Noticias'], ['documentales', 'Documentales'], ['musica', 'Música'], ['deportes', 'Deportes'], ['cocina', 'Cocina'], ['infantil', 'Infantil']];

test('featured: categorías y una por búsqueda, con el canal de cada video', async () => {
  const s = await server();
  try {
    const r = await s.get('/featured?cat=noticias');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.categories, CATS);
    assert.equal(r.body.cat, 'noticias');
    const q = calls(s.log).map((a) => a[a.length - 1]);
    assert.deepEqual(q, ['ytsearch20:noticias de hoy']);
    // [id, título, canal, segundos, channelId]; sin las transmisiones en vivo.
    assert.deepEqual(r.body.items[0], ['noticiasd01', 'noticias de hoy 1', 'Canal noticias de hoy', 601, chId('noticiasdehoy')]);
    assert.equal(r.body.items.length, 3);
    assert.equal(r.body.items[0].length, 5);

    // Cacheado: la segunda vez no llama a yt-dlp.
    await s.get('/featured?cat=noticias');
    assert.equal(calls(s.log).length, 1);
    assert.equal((await s.get('/featured?cat=no-existe')).status, 404);
  } finally {
    s.close();
  }
});

test('featured sin categoría: destacados mezclando todas, sin repetir, hasta 20', async () => {
  const s = await server();
  try {
    const r = await s.get('/featured');
    assert.equal(r.status, 200);
    assert.equal(r.body.cat, 'destacados');
    const queries = calls(s.log).map((a) => a[a.length - 1]).sort();
    assert.deepEqual(queries, ['ytsearch20:dibujos animados para niños', 'ytsearch20:documental completo en español', 'ytsearch20:música en español', 'ytsearch20:noticias de hoy', 'ytsearch20:recetas de cocina', 'ytsearch20:resumen deportes'].sort());
    const items = r.body.items;
    assert.equal(items.length, 18); // 6 categorías × 3 (el falso devuelve 3 por búsqueda)
    assert.equal(new Set(items.map((x) => x[0])).size, items.length);
    // Mezcla de a uno por categoría: los primeros seis son de seis canales distintos.
    assert.equal(new Set(items.slice(0, 6).map((x) => x[4])).size, 6);
  } finally {
    s.close();
  }
});

test('search: videos traen channelId; type=channel busca canales', async () => {
  const s = await server();
  try {
    const v = await s.get('/search?q=rtve');
    assert.equal(v.body.items[0].length, 5);
    const c = await s.get('/search?q=rtve&type=channel');
    assert.equal(c.status, 200);
    assert.deepEqual(c.body.items, [[chId('rtve1'), 'Canal rtve 1', 1000], [chId('rtve2'), 'Canal rtve 2', 2000]]);
    const last = calls(s.log).pop();
    assert.match(last[last.length - 1], /^https:\/\/www\.youtube\.com\/results\?search_query=rtve&sp=EgIQAg%253D%253D$/);
    assert.ok(last.includes('--playlist-end'), 'acota la búsqueda de canales');
  } finally {
    s.close();
  }
});

test('channel: últimos videos del canal, sin los en vivo, con su nombre', async () => {
  const s = await server();
  const id = 'UCabcdefghijklmnopqrstuv';
  try {
    const r = await s.get(`/channel/${id}`);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, {
      id, name: `Canal ${id}`,
      items: [['canalvideo1', 'Último video', `Canal ${id}`, 125, id], ['canalvideo2', 'Anterior', `Canal ${id}`, 3601, id]],
    });
    const args = calls(s.log).pop();
    assert.equal(args[args.length - 1], `https://www.youtube.com/channel/${id}/videos`);
    assert.equal(args[args.indexOf('--playlist-end') + 1], '20');
    await s.get(`/channel/${id}`);
    assert.equal(calls(s.log).length, 1, 'cacheado');
    assert.equal((await s.get('/channel/no-es-un-id')).status, 404);
    assert.equal((await s.get(`/channel/${chId('roto')}`)).status, 502);
  } finally {
    s.close();
  }
});

test('avatar: sólo de canales ya vistos, por https y como JPEG', async () => {
  const s = await server();
  try {
    assert.equal((await s.get(`/avatar/${chId('rtve1')}.jpg`)).status, 404, 'todavía no se vio');
    await s.get('/search?q=rtve&type=channel');
    const a = await s.get(`/avatar/${chId('rtve1')}.jpg`);
    assert.equal(a.status, 200);
    assert.match(a.type, /^image\/jpeg/);
    assert.deepEqual(s.images, ['https://yt3.ggpht.com/avatar-rtve-1']);
    const id = 'UCabcdefghijklmnopqrstuv';
    await s.get(`/channel/${id}`);
    await s.get(`/avatar/${id}.jpg`);
    assert.equal(s.images[1], `https://yt3.googleusercontent.com/avatar-${id}`, 'el avatar, no el banner');
    assert.equal((await s.get('/avatar/../../etc.jpg')).status, 404);
  } finally {
    s.close();
  }
});

test('featured vencido: responde al instante con lo anterior y renueva en segundo plano', async () => {
  let clock = Date.parse('2026-11-30T12:00:00Z');
  const s = await server({ now: () => clock });
  try {
    await s.get('/featured?cat=cocina');
    assert.equal(calls(s.log).length, 1);
    clock += 3 * 3600 * 1000 + 1; // venció
    const t0 = Date.now();
    const stale = await s.get('/featured?cat=cocina');
    assert.equal(stale.status, 200);
    assert.equal(stale.body.items.length, 3, 'lo anterior, sin esperar');
    assert.ok(Date.now() - t0 < 1000);
    const deadline = Date.now() + 5000;
    while (calls(s.log).length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    assert.equal(calls(s.log).length, 2, 'renovó en segundo plano');
    await new Promise((r) => setTimeout(r, 100));
    await s.get('/featured?cat=cocina');
    assert.equal(calls(s.log).length, 2, 'ya renovado: no vuelve a llamar');
  } finally {
    s.close();
  }
});
