'use strict';
// La pantalla de YouTube del iPad, manejada con Chrome (puppeteer) contra un servidor falso:
// destacados al abrir, categorías, el botón Canal de cada video, buscar canales y volver.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const path = require('path');
const puppeteer = require('puppeteer');

const PUBLIC = path.join(__dirname, '..', 'public');
const chId = (name) => 'UC' + (name + 'x'.repeat(30)).slice(0, 22);
const CH_N = chId('noticias');
const CH_R1 = chId('rtve1');
const CH_R2 = chId('rtve2');
const CATS = [['destacados', 'Destacados'], ['noticias', 'Noticias'], ['documentales', 'Documentales'], ['musica', 'Música'], ['deportes', 'Deportes'], ['cocina', 'Cocina'], ['infantil', 'Infantil']];
const vid = (prefix, i) => (prefix + '0000000' + i).slice(0, 11 - String(i).length) + i;
const videos = (prefix, title, channel, channelId, n) =>
  Array.from({ length: n }, (_, i) => [vid(prefix, i + 1), `${title} ${i + 1}`, channel, 600 + i, channelId]);

const API = {
  '/yt/featured': { cat: 'destacados', categories: CATS, items: videos('dest', 'Destacado', 'Canal Varios', chId('varios'), 20) },
  '/yt/featured?cat=noticias': { cat: 'noticias', categories: CATS, items: videos('noti', 'Noticia', 'Canal Noticias', CH_N, 20) },
  [`/yt/channel/${CH_N}`]: { id: CH_N, name: 'Canal Noticias', items: videos('chan', 'Del canal', 'Canal Noticias', CH_N, 3) },
  [`/yt/channel/${CH_R1}`]: { id: CH_R1, name: 'RTVE Noticias', items: videos('rtve', 'De RTVE', 'RTVE Noticias', CH_R1, 2) },
  '/yt/search?q=rtve&type=channel': { items: [[CH_R1, 'RTVE Noticias', 1234567], [CH_R2, 'RTVE Play', 500]] },
  '/yt/search?q=gatos': { items: videos('gato', 'Gatos', 'Canal Gatos', chId('gatos'), 20) },
};
const PIXEL = Buffer.from('R0lGODlhAQABAAAAACw=', 'base64');

function fakeServer() {
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = req.url.replace(/([?&])_=\d+/, '').replace(/[?&]$/, '');
    requests.push(url);
    if (url === '/api/clip') return res.writeHead(204).end();
    if (url === '/api/channels') return res.end(JSON.stringify({ active: null, play: '', groups: [] }));
    if (API[url]) return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(API[url]));
    if (/^\/yt\/(thumb|avatar)\//.test(url)) return res.writeHead(200, { 'Content-Type': 'image/gif' }).end(PIXEL);
    if (/^\/yt\/\w/.test(url)) return res.writeHead(404).end();
    const file = path.join(PUBLIC, url === '/' ? 'index.html' : url.split('?')[0]);
    if (file.startsWith(PUBLIC) && fs.existsSync(file) && fs.statSync(file).isFile()) return res.end(fs.readFileSync(file));
    res.writeHead(404).end();
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, requests, base: `http://127.0.0.1:${server.address().port}` })));
}

test('YouTube en el iPad: destacados, categorías, canal, buscar canales y volver', async () => {
  const { server, requests, base } = await fakeServer();
  const browser = await puppeteer.launch({ headless: true });
  const errors = [];
  try {
    const page = await browser.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    await page.setUserAgent('Mozilla/5.0 (iPad; CPU OS 5_1_1 like Mac OS X) AppleWebKit/534.46 (KHTML, like Gecko) Version/5.1 Mobile/9B206 Safari/7534.48.3');
    await page.setViewport({ width: 1024, height: 768 });
    await page.goto(base + '/', { waitUntil: 'networkidle2' });
    const text = (sel) => page.$eval(sel, (e) => e.textContent.trim());
    const rows = () => page.$$eval('#ytList a[data-key]', (as) => as.map((a) => a.textContent));
    const waitRequest = async (url) => {
      const deadline = Date.now() + 10000;
      while (!requests.includes(url)) {
        if (Date.now() > deadline) throw new Error('no se pidió ' + url + ' · pedidos: ' + requests.join(' '));
        await new Promise((r) => setTimeout(r, 50));
      }
    };
    const waitTitle = (title) => page.waitForFunction((t) => document.getElementById('ytTitle').textContent.trim() === t, { timeout: 10000 }, title);

    // Al abrir: destacados, sin escribir nada.
    await page.click('#youtube');
    await waitRequest('/yt/featured');
    await waitTitle('Destacados');
    await page.waitForSelector('#ytList a[data-key]');
    assert.ok((await rows()).length >= 3);
    assert.match(await text('#ytPageInfo'), /^1 \/ \d+$/);
    const chips = await page.$$eval('#ytCats a[data-cat]', (as) => as.map((a) => [a.getAttribute('data-cat'), a.textContent.trim(), /\bon\b/.test(a.className)]));
    assert.deepEqual(chips.map((c) => c[0]), ['destacados', 'noticias', 'documentales', 'musica', 'deportes', 'cocina', 'infantil', 'canales']);
    assert.deepEqual(chips.map((c) => c[1]), ['Destacados', 'Noticias', 'Documentales', 'Música', 'Deportes', 'Cocina', 'Infantil', 'Canales']);
    assert.deepEqual(chips.map((c) => c[2]), [true, false, false, false, false, false, false, false]);
    assert.ok(await page.$('#ytList a[data-key] [data-c]'), 'cada video tiene su botón Canal');

    // Categoría: cambia la lista (no apila).
    await page.click('#ytCats a[data-cat="noticias"]');
    await waitRequest('/yt/featured?cat=noticias');
    await waitTitle('Noticias');
    assert.match((await rows())[0], /Noticia 1/);

    // Botón Canal: la página del canal, sin botón Canal adentro; Volver regresa a Noticias.
    await page.click('#ytList a[data-key] [data-c]');
    await waitRequest(`/yt/channel/${CH_N}`);
    await waitTitle('Canal Noticias');
    assert.deepEqual((await rows()).map((r) => /Del canal \d/.exec(r)[0]), ['Del canal 1', 'Del canal 2', 'Del canal 3']);
    assert.equal(await page.$('#ytList a[data-key] [data-c]'), null);
    await page.click('#ytBack');
    await waitTitle('Noticias');
    assert.match((await rows())[0], /Noticia 1/);

    // Buscar videos (fuera de "Canales"): /yt/search sin type.
    await page.type('#ytq', 'gatos');
    await page.$eval('#ytForm', (f) => f.dispatchEvent(new Event('submit', { cancelable: true })));
    await waitRequest('/yt/search?q=gatos');
    await waitTitle('20 videos');

    // Canales: el buscador pasa a buscar canales.
    await page.click('#ytCats a[data-cat="canales"]');
    await page.waitForFunction(() => document.getElementById('ytq').getAttribute('placeholder') === 'Buscar canales');
    assert.ok(await page.$('#ytList .note'), 'invita a buscar');
    await page.$eval('#ytq', (i) => { i.value = ''; });
    await page.type('#ytq', 'rtve');
    await page.$eval('#ytForm', (f) => f.dispatchEvent(new Event('submit', { cancelable: true })));
    await waitRequest('/yt/search?q=rtve&type=channel');
    await waitTitle('2 canales');
    const channelRows = await page.$$eval('#ytList a[data-key]', (as) => as.map((a) => [a.textContent, a.querySelector('img') && a.querySelector('img').getAttribute('src')]));
    assert.equal(channelRows.length, 2);
    assert.match(channelRows[0][0], /RTVE Noticias/);
    assert.match(channelRows[0][0], /1,2 M suscriptores/);
    assert.match(channelRows[1][0], /500 suscriptores/);
    assert.equal(channelRows[0][1], `yt/avatar/${CH_R1}.jpg`);
    await page.click('#ytList a[data-key]');
    await waitRequest(`/yt/channel/${CH_R1}`);
    await waitTitle('RTVE Noticias');
    await page.click('#ytBack');
    await waitTitle('2 canales');
    await page.click('#ytBack');
    await page.waitForFunction(() => document.getElementById('home').style.display === 'block');

    // Reabrir y mirar un video: tocar la fila (no el botón Canal) abre el reproductor.
    await page.click('#youtube');
    await page.waitForSelector('#ytCats a[data-cat="noticias"]');
    await page.click('#ytCats a[data-cat="noticias"]');
    await waitTitle('Noticias');
    await page.click('#ytList a[data-key] .t');
    await page.waitForFunction(() => document.getElementById('player').style.display === 'block');
    assert.match(await page.$eval('#video', (v) => v.getAttribute('src')), /^yt\/noti0000001\/play/);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    server.close();
    server.closeAllConnections();
  }
});
