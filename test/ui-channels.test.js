'use strict';
// Mirando un canal en vivo en el iPad: flechas para pasar al canal anterior o siguiente de la
// lista que se estaba recorriendo (con su idioma), y Volver regresa a esa misma lista (categoría,
// página o búsqueda), no al inicio. Chrome (puppeteer) contra un servidor falso.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const path = require('path');
const puppeteer = require('puppeteer');

const PUBLIC = path.join(__dirname, '..', 'public');
const IPAD_UA = 'Mozilla/5.0 (iPad; CPU OS 5_1_1 like Mac OS X) AppleWebKit/534.46 (KHTML, like Gecko) Version/5.1 Mobile/9B206 Safari/7534.48.3';

// [id, nombre, estado, idiomas]. Película 13 no anda: las flechas la saltean.
const peliculas = Array.from({ length: 20 }, (_, i) => [`p${i + 1}`, `Película ${i + 1}`, i + 1 === 13 ? 'dead' : 'ok', (i + 1) % 2 ? 'spa' : 'eng']);
const CATALOG = {
  active: 'n3',
  play: 'tv/index.m3u8',
  groups: [
    { name: 'Noticias', channels: [['n1', 'Noticias Uno', 'ok', 'spa'], ['n2', 'Noticias Dos', 'dead', ''], ['n3', 'Noticias Tres', 'ok', 'eng']] },
    { name: 'Películas', channels: peliculas },
    { name: 'Deportes', channels: [['d1', 'Deportes Uno', 'ok', '~spa'], ['d2', 'Deportes Dos', 'ok', 'spa']] },
    { name: 'Música', channels: [['r1', 'Radio Uno', 'ok', 'por'], ['r2', 'Radio Dos', 'ok', 'spa'], ['r3', 'Radio Tres', 'ok', 'spa']] },
  ],
};
const MOVIES = { items: [['m1', 'Película de prueba', 5400, 'ready', 100, 0]] };

function fakeServer() {
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = req.url.replace(/([?&])(_|r)=\d+/, '').replace(/[?&]$/, '');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      requests.push({ method: req.method, url, body: Buffer.concat(chunks).toString() });
      if (url === '/api/clip') return res.writeHead(200, { 'Content-Type': 'text/plain' }).end('tv/index.m3u8');
      if (url === '/api/channels') return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(CATALOG));
      if (url === '/api/channel' && req.method === 'POST') return res.writeHead(204).end();
      if (url === '/movies/list') return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(MOVIES));
      const file = path.join(PUBLIC, url === '/' ? 'index.html' : url.split('?')[0]);
      if (file.startsWith(PUBLIC) && fs.existsSync(file) && fs.statSync(file).isFile()) return res.end(fs.readFileSync(file));
      res.writeHead(404).end();
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, requests, base: `http://127.0.0.1:${server.address().port}` })));
}

async function waitFor(what, fn, ms = 10000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('no pasó a tiempo: ' + what);
    await new Promise((r) => setTimeout(r, 50));
  }
}

test('Canales en el iPad: flechas de anterior y siguiente con su idioma, y Volver a la misma lista', async () => {
  const { server, requests, base } = await fakeServer();
  const browser = await puppeteer.launch({ headless: true });
  const errors = [];
  try {
    const page = await browser.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    await page.setUserAgent(IPAD_UA);
    await page.setViewport({ width: 1024, height: 768 });
    await page.goto(base + '/', { waitUntil: 'networkidle2' });

    const visible = (sel) => page.$eval(sel, (e) => e.getClientRects().length > 0 && e.getBoundingClientRect().width > 0).catch(() => false);
    const text = (sel) => page.$eval(sel, (e) => e.textContent.replace(/\s+/g, ' ').trim());
    const chosen = () => requests.filter((r) => r.method === 'POST' && r.url === '/api/channel').map((r) => r.body);
    const choose = async (sel, id) => {
      const before = chosen().length;
      await page.click(sel);
      await waitFor(`elegir ${id}`, () => chosen().length > before);
      assert.equal(chosen()[chosen().length - 1], id);
      await waitFor('el reproductor', () => visible('#player'));
    };
    // Las flechas: a la vista en la barra, del tamaño de un dedo, sin tapar Volver, con el nombre
    // del canal al que llevan y su idioma.
    const arrows = async (label, prev, next) => {
      const vp = page.viewport();
      const box = (sel) => page.$eval(sel, (e) => { const r = e.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; });
      const back = await box('#back');
      for (const [sel, expected] of [['#chPrev', prev], ['#chNext', next]]) {
        assert.ok(await visible(sel), `${label}: ${sel} no se ve`);
        const r = await box(sel);
        assert.ok(r.x >= 0 && r.y >= 0 && r.x + r.w <= vp.width && r.y + r.h <= vp.height, `${label}: ${sel} se sale de la pantalla`);
        assert.ok(r.h >= 40 && r.w >= 80, `${label}: ${sel} es chico para un dedo (${r.w}x${r.h})`);
        assert.ok(r.x >= back.x + back.w || r.x + r.w <= back.x, `${label}: ${sel} tapa Volver`);
        const t = await text(sel);
        for (const part of expected) assert.ok(t.includes(part), `${label}: ${sel} dice "${t}", esperaba "${part}"`);
      }
    };

    // Categoría Películas, página 2, Película 12.
    await page.click('#channels');
    await page.waitForSelector('#list a[data-key]');
    await page.click('#list a[data-key="1"]');
    await waitFor('categoría Películas', async () => (await text('#menuTitle')) === 'Películas');
    await page.click('#next');
    await waitFor('página 2', async () => (await text('#pageInfo')) === '2 / 3');
    await choose('#list a[data-key="11"]', 'p12');
    await arrows('Película 12', ['Película 11', 'ES'], ['Película 14', 'EN']); // la 13 no anda

    // Siguiente: cambia de canal sin salir del reproductor.
    await choose('#chNext', 'p14');
    assert.ok(await visible('#player'));
    assert.ok(!(await visible('#menu')));
    await arrows('Película 14', ['Película 12', 'EN'], ['Película 15', 'ES']);

    // Volver: a la categoría, en la página del canal que quedó, marcado.
    await page.click('#back');
    await waitFor('el menú', () => visible('#menu'));
    assert.ok(!(await visible('#home')), 'Volver no tiene que ir al inicio');
    assert.equal(await text('#menuTitle'), 'Películas');
    assert.equal(await text('#pageInfo'), '2 / 3');
    assert.match(await page.$eval('#list a.on', (e) => e.textContent), /Película 14/);

    // En una búsqueda, las flechas recorren los resultados (y dan la vuelta en los extremos).
    await page.click('#menuBack');
    await page.type('#q', 'uno');
    await waitFor('resultados', async () => (await text('#menuTitle')) === '3 canales');
    await choose('#list a[data-key="0"]', 'n1');
    await arrows('Noticias Uno', ['Radio Uno', 'PT'], ['Deportes Uno', 'ES']);
    await choose('#chPrev', 'r1');
    await page.click('#back');
    await waitFor('el menú', () => visible('#menu'));
    assert.equal(await page.$eval('#q', (e) => e.value), 'uno');
    assert.equal(await text('#menuTitle'), '3 canales');
    assert.match(await page.$eval('#list a.on', (e) => e.textContent), /Radio Uno/);

    // Desde el botón grande del inicio: las flechas usan la primera categoría con el canal activo,
    // y Volver va al inicio, como siempre.
    await page.click('#menuBack'); // borra la búsqueda
    await page.click('#menuBack'); // al inicio
    await waitFor('el inicio', () => visible('#home'));
    await page.waitForFunction(() => !/\boff\b/.test(document.getElementById('play').className), { timeout: 15000 });
    await page.click('#play');
    await waitFor('el reproductor', () => visible('#player'));
    await arrows('Radio Uno desde el inicio', ['Radio Tres', 'ES'], ['Radio Dos', 'ES']);
    await page.click('#back');
    await waitFor('el inicio', () => visible('#home'));

    // Parado: las flechas también entran.
    await page.setViewport({ width: 768, height: 1024 });
    await page.click('#play');
    await waitFor('el reproductor', () => visible('#player'));
    await arrows('parado', ['Radio Tres'], ['Radio Dos']);
    await page.click('#back');
    await page.setViewport({ width: 1024, height: 768 });

    // Películas y YouTube no son canales: sin flechas.
    await page.click('#movies');
    await page.waitForSelector('#mvList a[data-key]');
    await page.click('#mvList a[data-key="0"]');
    await waitFor('el reproductor', () => visible('#player'));
    assert.ok(!(await visible('#chPrev')) && !(await visible('#chNext')), 'una película no tiene canal anterior ni siguiente');
    await page.click('#back');
    await waitFor('las películas', () => visible('#mv'));

    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    server.closeAllConnections();
    server.close();
  }
});
