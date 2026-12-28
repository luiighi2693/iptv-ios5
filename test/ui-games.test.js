'use strict';
// Juegos para dispositivos modernos: el emulador (EmulatorJS, WebAssembly) corre en el propio
// dispositivo, así que no hay retraso de red al jugar. En un dispositivo viejo (sin WebAssembly,
// como el iPad 1) el botón JUEGOS no aparece y jugar.html lo explica. Y la página para subir juegos.
// Chrome (puppeteer) contra un servidor falso; el CDN de EmulatorJS se reemplaza por un cargador
// falso que anota con qué lo llamaron.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const puppeteer = require('puppeteer');

const PUBLIC = path.join(__dirname, '..', 'public');
const EJS_DATA = 'https://cdn.emulatorjs.org/4.2.3/data/';
// [id, título, año, fabricante, vertical, direcciones, botones, archivo]
const NES_FILE = 'Super Mario Bros. (World).nes';
const GAMES = [
  ['Super Mario Bros. (World)', 'Super Mario Bros. (World)', '', 'NES', 0, 8, 2, NES_FILE],
  ['galaga', 'Galaga (Namco rev. B)', '1981', 'Namco', 1, 2, 1, 'galaga.zip'],
  ['sf2', 'Street Fighter II', '1991', 'Capcom', 0, 8, 2, 'sf2.zip'],
];
const ADMIN_GAMES = [
  { file: 'galaga.zip', id: 'galaga', title: 'Galaga (Namco rev. B)', year: '1981', size: 30000, status: 'ready', problem: null },
  { file: 'pong.zip', id: 'pong', title: 'Pong (Rev E)', year: '1972', size: 22, status: 'unsupported', problem: 'Se maneja con paddle: no aparece en el iPad.' },
];

function fakeServer() {
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = req.url.replace(/([?&])_=\d+/, '').replace(/[?&]$/, '');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      requests.push({ method: req.method, url, body: Buffer.concat(chunks).toString('latin1') });
      const json = (data) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
      let m;
      if (url === '/api/clip') return res.writeHead(204).end();
      if (url === '/api/channels') return json({ active: null, play: '', groups: [] });
      if (url === '/arcade/list') return json({ items: GAMES });
      if (url.startsWith('/arcade/rom/')) return res.writeHead(200, { 'Content-Type': 'application/zip' }).end('ROM');
      if (url === '/arcade/admin/files') return json({ dir: '/srv/juegos', free: 50 * 1024 ** 3, games: ADMIN_GAMES });
      if ((m = url.match(/^\/arcade\/admin\/upload\?name=([^&]+)$/)) && req.method === 'PUT') return json({ file: decodeURIComponent(m[1]).toLowerCase() });
      const file = path.join(PUBLIC, url === '/' ? 'index.html' : url.split('?')[0]);
      if (file.startsWith(PUBLIC) && fs.existsSync(file) && fs.statSync(file).isFile()) return res.end(fs.readFileSync(file));
      res.writeHead(404).end();
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, requests, base: `http://127.0.0.1:${server.address().port}` })));
}

// Página con el CDN de EmulatorJS interceptado: loader.js falso que guarda la configuración.
async function openPage(browser, { old = false } = {}) {
  const page = await browser.newPage();
  const cdn = [];
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  if (old) await page.evaluateOnNewDocument(() => { delete window.WebAssembly; });
  await page.setRequestInterception(true);
  page.on('request', (r) => {
    if (!r.url().startsWith('https://cdn.emulatorjs.org/')) return r.continue();
    cdn.push(r.url());
    if (r.url() === EJS_DATA + 'loader.js') {
      return r.respond({ status: 200, contentType: 'application/javascript', body: 'window.__ejs = { player: EJS_player, core: EJS_core, url: EJS_gameUrl, data: EJS_pathtodata, autoStart: window.EJS_startOnLoaded === true };' +
        // Como el EmulatorJS real: le pisa el atributo style al contenedor del juego.
        ' document.querySelector(EJS_player).setAttribute("style", "--ejs-primary-color: 26,175,255;");' +
        // Y arranca el juego tocado con el dedo: anota qué opciones le cambia la página.
        // Como el real: changeSettingOption sólo actualiza el menú; el que muestra el control es menuOptionChanged.
        ' window.EJS_emulator = { touch: true, changed: [], changeSettingOption: function (k, v) { this.changed.push("menu:" + k + "=" + v); }, menuOptionChanged: function (k, v) { this.changed.push(k + "=" + v); } };' +
        ' if (typeof EJS_onGameStart === "function") EJS_onGameStart();' });
    }
    r.abort();
  });
  await page.setViewport({ width: 1024, height: 768 });
  return { page, cdn, errors };
}

const visible = (page, sel) => page.$eval(sel, (e) => e.getClientRects().length > 0 && e.getBoundingClientRect().width > 0).catch(() => false);
const navs = (page) => page.$$eval('#navs .nav', (els) => els.filter((e) => e.getClientRects().length > 0).map((e) => ({ id: e.id, top: e.offsetTop, right: e.getBoundingClientRect().right })));

test('dispositivo moderno: botón JUEGOS, lista y el emulador corriendo en el dispositivo con el juego elegido', async () => {
  const { server, requests, base } = await fakeServer();
  const browser = await puppeteer.launch({ headless: true });
  try {
    const { page, cdn, errors } = await openPage(browser);
    await page.goto(base + '/', { waitUntil: 'networkidle2' });
    assert.ok(await visible(page, '#games'), 'un dispositivo moderno ve JUEGOS');
    assert.equal(await page.$eval('#games', (e) => e.getAttribute('href')), 'jugar.html');
    const row = await navs(page);
    assert.deepEqual(row.map((n) => n.id), ['channels', 'youtube', 'movies', 'games']);
    assert.ok(row.every((n) => n.top === row[0].top && n.right <= 1024), JSON.stringify(row));

    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle2' }), page.click('#games')]);
    await page.waitForSelector('#list a[data-key]');
    const titles = await page.$$eval('#list a[data-key]', (as) => as.map((a) => a.textContent));
    assert.equal(titles.length, 3);
    assert.ok(titles[0].includes('Super Mario Bros. (World)') && titles[0].includes('NES') && !titles[0].includes('·'), titles[0]);
    assert.ok(titles[1].includes('Galaga (Namco rev. B)') && titles[1].includes('1981'), titles[1]);

    await page.click('#list a[data-key="1"]');
    const ejs = await page.waitForFunction(() => window.__ejs, { timeout: 10000 }).then((h) => h.jsonValue());
    assert.equal(ejs.core, 'arcade');
    assert.equal(ejs.player, '#game');
    assert.equal(ejs.data, EJS_DATA);
    // Sin arranque automático: EmulatorJS sólo muestra el control virtual si el "Start Game" se tocó
    // con el dedo (así detecta la pantalla táctil). Arrancando solo, el control quedaba oculto.
    assert.equal(ejs.autoStart, false);
    // Arrancado con el dedo: el control virtual se prende aunque EmulatorJS no crea que es un celular
    // (un iPad moderno se presenta como Mac y quedaba sin control).
    await page.waitForFunction(() => window.EJS_emulator.changed.includes('virtual-gamepad=enabled'), { timeout: 3000 }); // menuOptionChanged lo prende
    assert.match(ejs.url, /(^|\/)arcade\/rom\/galaga\.zip$/);
    assert.ok(cdn.includes(EJS_DATA + 'loader.js'));
    assert.ok(await visible(page, '#game'));
    assert.ok(!(await visible(page, '#list')), 'mientras se juega, la lista no está');
    // Galaga es vertical: el juego se ve más alto que ancho, entero en la pantalla.
    const box = await page.$eval('#game', (e) => { const r = e.getBoundingClientRect(); return { w: r.width, h: r.height, b: r.bottom }; });
    assert.ok(box.h > box.w && box.b <= 768 + 1, JSON.stringify(box));
    assert.ok(requests.some((r) => r.url === '/arcade/list'));

    // Un juego de NES abre el núcleo de NES, con su archivo y su pantalla horizontal.
    await page.goto(base + '/jugar.html', { waitUntil: 'networkidle2' });
    await page.waitForSelector('#list a[data-key]');
    await page.click('#list a[data-key="0"]');
    const nes = await page.waitForFunction(() => window.__ejs, { timeout: 10000 }).then((h) => h.jsonValue());
    assert.equal(nes.core, 'nes');
    assert.equal(decodeURIComponent(nes.url.split('/').pop()), NES_FILE);
    const nesBox = await page.$eval('#game', (e) => { const r = e.getBoundingClientRect(); return { w: r.width, h: r.height }; });
    assert.ok(nesBox.w > nesBox.h, JSON.stringify(nesBox));
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    server.closeAllConnections();
    server.close();
  }
});

test('dispositivo viejo (sin WebAssembly, como el iPad 1): sin botón JUEGOS y jugar.html explica por qué', async () => {
  const { server, requests, base } = await fakeServer();
  const browser = await puppeteer.launch({ headless: true });
  try {
    const { page, cdn, errors } = await openPage(browser, { old: true });
    await page.goto(base + '/', { waitUntil: 'networkidle2' });
    assert.ok(!(await visible(page, '#games')), 'un dispositivo viejo no ve JUEGOS');
    const row = await navs(page);
    assert.deepEqual(row.map((n) => n.id), ['channels', 'youtube', 'movies']);
    assert.ok(row.every((n) => n.top === row[0].top && n.right <= 1024), JSON.stringify(row));

    await page.goto(base + '/jugar.html', { waitUntil: 'networkidle2' });
    assert.ok(await visible(page, '#old'));
    assert.match(await page.$eval('#old', (e) => e.textContent), /viejo/i);
    assert.ok(!requests.some((r) => r.url === '/arcade/list'), 'ni siquiera pide la lista');
    assert.deepEqual(cdn, [], 'ni carga el emulador');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    server.closeAllConnections();
    server.close();
  }
});

test('subir juegos: la administración enlaza la página, que lista los juegos y sube el archivo crudo', async () => {
  const { server, requests, base } = await fakeServer();
  const browser = await puppeteer.launch({ headless: true });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'roms-'));
  try {
    const { page, errors } = await openPage(browser);
    await page.goto(base + '/admin.html', { waitUntil: 'networkidle2' });
    assert.ok(await page.$('a[href="juegos.html"]'), 'admin.html enlaza a juegos.html');
    await page.goto(base + '/juegos.html', { waitUntil: 'networkidle2' });
    await page.waitForFunction(() => /Galaga \(Namco rev\. B\)/.test(document.body.innerText), { timeout: 10000 });
    fs.writeFileSync(path.join(tmp, 'puckman.zip'), 'PUCKDATA');
    await (await page.$('#pick')).uploadFile(path.join(tmp, 'puckman.zip'));
    const url = '/arcade/admin/upload?name=puckman.zip';
    for (let i = 0; i < 100 && !requests.some((r) => r.method === 'PUT' && r.url === url); i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal((requests.find((r) => r.method === 'PUT' && r.url === url) || {}).body, 'PUCKDATA');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    server.closeAllConnections();
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
