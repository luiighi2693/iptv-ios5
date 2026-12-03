'use strict';
// La sección JUEGOS del iPad y la página que administra los juegos, manejadas con Chrome
// (puppeteer) contra un servidor falso: lista, encender un juego, joystick y botones táctiles,
// volver a encender si se apagó, salir; y en la administración, subir y borrar.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const puppeteer = require('puppeteer');

const PUBLIC = path.join(__dirname, '..', 'public');
const IPAD_UA = 'Mozilla/5.0 (iPad; CPU OS 5_1_1 like Mac OS X) AppleWebKit/534.46 (KHTML, like Gecko) Version/5.1 Mobile/9B206 Safari/7534.48.3';
const JPEG = spawnSync(process.env.FFMPEG_PATH || 'ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=64x48', '-frames:v', '1', '-f', 'mjpeg', 'pipe:1']).stdout;
const GAMES = [
  ['galaga', 'Galaga (Namco rev. B)', '1981', 'Namco', 1, 2, 1],
  ['pacman', 'Pac-Man (Midway)', '1980', 'Namco (Midway license)', 1, 4, 0],
  ['roto', 'Juego Roto & Cía', '1999', 'Nadie', 0, 8, 1],
  ['sf2', 'Street Fighter II', '1991', 'Capcom', 0, 8, 2],
];
const ADMIN_GAMES = [
  { file: 'galaga.zip', id: 'galaga', title: 'Galaga (Namco rev. B)', year: '1981', size: 30000, status: 'ready', problem: null },
  { file: 'pacman.zip', id: 'pacman', title: 'Pac-Man (Midway)', year: '1980', size: 20000, status: 'missing', problem: 'Le falta puckman.zip, el juego del que sale este' },
  { file: 'pong.zip', id: 'pong', title: 'Pong (Rev E)', year: '1972', size: 22, status: 'unsupported', problem: 'Se maneja con paddle: no aparece en el iPad' },
];

function fakeServer() {
  const state = { games: [], admin: ADMIN_GAMES.slice(), inputFails: 0 };
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = req.url.replace(/([?&])_=\d+/, '').replace(/[?&]$/, '');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('latin1');
      requests.push({ method: req.method, url, body });
      const json = (code, data) => res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
      let m;
      if (url === '/api/clip') return res.writeHead(204).end();
      if (url === '/api/channels') return json(200, { active: null, play: '', groups: [] });
      if (url === '/arcade/list') return json(200, { items: state.games });
      if ((m = url.match(/^\/arcade\/(\w+)\/start$/)) && req.method === 'POST') {
        const game = GAMES.find((g) => g[0] === m[1]);
        if (!game) return json(404, { error: 'no está' });
        if (game[0] === 'roto') return json(500, { error: 'Fatal error: se cayó al arrancar' });
        return json(200, { id: game[0], vertical: game[4] === 1, width: game[4] ? 384 : 512, height: game[4] ? 512 : 384 });
      }
      if (/^\/arcade\/\w+\/stream\.mjpg/.test(url)) {
        res.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace; boundary=frame' });
        return res.write(Buffer.concat([Buffer.from(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${JPEG.length}\r\n\r\n`), JPEG, Buffer.from('\r\n')]));
      }
      if (/^\/arcade\/\w+\/input$/.test(url) && req.method === 'POST') {
        if (state.inputFails > 0) {
          state.inputFails--;
          return res.writeHead(409).end();
        }
        return res.writeHead(204).end();
      }
      if (url === '/arcade/stop' && req.method === 'POST') return res.writeHead(204).end();
      if (url === '/arcade/admin/files' && req.method === 'GET') return json(200, { dir: '/srv/juegos', free: 50 * 1024 ** 3, games: state.admin });
      if ((m = url.match(/^\/arcade\/admin\/upload\?name=([^&]+)$/)) && req.method === 'PUT') {
        const name = decodeURIComponent(m[1]);
        if (!/^[a-z0-9_]+\.zip$/i.test(name)) return json(400, { error: 'El nombre tiene que ser el de MAME, por ejemplo pacman.zip' });
        state.admin.push({ file: name.toLowerCase(), id: name.slice(0, -4).toLowerCase(), title: null, year: null, size: body.length, status: 'unknown', problem: 'MAME no conoce un juego llamado así' });
        return json(200, { file: name.toLowerCase() });
      }
      if ((m = url.match(/^\/arcade\/admin\/files\?name=([^&]+)$/)) && req.method === 'DELETE') {
        const name = decodeURIComponent(m[1]);
        state.admin = state.admin.filter((g) => g.file !== name);
        return res.writeHead(204).end();
      }
      const file = path.join(PUBLIC, url === '/' ? 'index.html' : url.split('?')[0]);
      if (file.startsWith(PUBLIC) && fs.existsSync(file) && fs.statSync(file).isFile()) return res.end(fs.readFileSync(file));
      res.writeHead(404).end();
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, state, requests, base: `http://127.0.0.1:${server.address().port}` })));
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

// Estado de los controles que resulta de todos los POST a arcade/<id>/input, en orden.
function inputState(requests, id) {
  const state = { U: 0, D: 0, L: 0, R: 0, A: 0, B: 0, C: 0, S: 0 };
  for (const r of requests) {
    if (r.method !== 'POST' || r.url !== `/arcade/${id}/input`) continue;
    for (const [, k, v] of r.body.matchAll(/([UDLRABCS])=([01])/g)) state[k] = Number(v);
  }
  return Object.keys(state).filter((k) => state[k]).join('') || '-';
}

test('JUEGOS en el iPad: lista, encender, joystick y botones táctiles, volver a encender, salir', async () => {
  const { server, state, requests, base } = await fakeServer();
  const browser = await puppeteer.launch({ headless: true });
  const errors = [];
  try {
    const page = await browser.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    await page.setUserAgent(IPAD_UA);
    await page.setViewport({ width: 1024, height: 768, hasTouch: true });
    await page.goto(base + '/', { waitUntil: 'networkidle2' });
    const seen = (method, url) => requests.some((r) => r.method === method && r.url === url);
    const count = (method, url) => requests.filter((r) => r.method === method && r.url === url).length;
    const visible = (sel) => page.$eval(sel, (e) => { const r = e.getBoundingClientRect(); return e.getClientRects().length > 0 && r.width > 0 && r.height > 0; }).catch(() => false);
    const rect = (sel) => page.$eval(sel, (e) => { const r = e.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; });
    const keys = () => page.$$eval('#arcade [data-k]', (els) => els.filter((e) => e.getClientRects().length > 0 && e.getBoundingClientRect().width > 0).map((e) => e.getAttribute('data-k')).sort().join(''));
    const waitInput = (id, expected) => waitFor(`controles ${expected}`, () => inputState(requests, id) === expected).catch(() => {
      throw new Error(`esperaba ${expected}, quedó ${inputState(requests, id)}`);
    });
    // Dedo en un punto del joystick, relativo a su centro (-0.5..0.5 de su ancho y alto).
    const padPoint = async (fx, fy) => {
      const r = await rect('#arcadePad');
      return [r.x + r.w / 2 + fx * r.w, r.y + r.h / 2 + fy * r.h];
    };
    const tap = async (key, id, expectedDown) => {
      const r = await rect(`#arcade [data-k="${key}"]`);
      await page.touchscreen.touchStart(r.x + r.w / 2, r.y + r.h / 2);
      await waitInput(id, expectedDown);
      await page.touchscreen.touchEnd();
      await waitInput(id, '-');
    };
    // Todo adentro de la pantalla, el juego entero a la vista y los controles sin taparlo.
    const checkLayout = async (label, vertical) => {
      const vp = page.viewport();
      const screen = await rect('#arcadeScreen');
      const inside = (r) => r.x >= -1 && r.y >= -1 && r.x + r.w <= vp.width + 1 && r.y + r.h <= vp.height + 1;
      const overlap = (a, b) => a.x < b.x + b.w - 1 && b.x < a.x + a.w - 1 && a.y < b.y + b.h - 1 && b.y < a.y + a.h - 1;
      assert.ok(inside(screen), `${label}: el juego se sale de la pantalla ${JSON.stringify(screen)}`);
      const ratio = screen.w / screen.h;
      assert.ok(Math.abs(ratio - (vertical ? 3 / 4 : 4 / 3)) < 0.05, `${label}: proporción ${ratio.toFixed(2)}`);
      assert.ok(screen.w * screen.h > 0.3 * vp.width * vp.height, `${label}: el juego quedó chico`);
      const controls = ['#arcadePad'].concat((await keys()).split('').map((k) => `#arcade [data-k="${k}"]`));
      for (const sel of controls) {
        const r = await rect(sel);
        assert.ok(inside(r), `${label}: ${sel} se sale de la pantalla`);
        assert.ok(!overlap(r, screen), `${label}: ${sel} tapa el juego`);
        assert.ok(r.w >= 70 && r.h >= 70, `${label}: ${sel} es chico para un dedo (${r.w}x${r.h})`);
      }
      const pad = await rect('#arcadePad');
      assert.ok(pad.w >= 200 && pad.h >= 200, `${label}: el joystick es chico (${pad.w}x${pad.h})`);
    };
    const openGame = async (id) => {
      const before = count('POST', `/arcade/${id}/start`);
      await page.click(`#gmList a[data-key="${GAMES.findIndex((g) => g[0] === id)}"]`);
      await waitFor(`encender ${id}`, () => count('POST', `/arcade/${id}/start`) > before);
      await page.waitForFunction((src) => document.getElementById('arcadeScreen').src.indexOf(src) >= 0, { timeout: 10000 }, `arcade/${id}/stream.mjpg`);
      assert.ok(await visible('#arcade'));
      assert.ok(!(await visible('#gm')));
    };
    const leave = async () => {
      const before = count('POST', '/arcade/stop');
      await page.click('#arcadeBack');
      await waitFor('apagar al salir', () => count('POST', '/arcade/stop') > before);
      await page.waitForFunction(() => document.getElementById('arcadeScreen').src.indexOf('stream.mjpg') < 0, { timeout: 5000 });
      assert.ok(await visible('#gm'));
      assert.ok(!(await visible('#arcade')));
    };

    // Cuatro botones en una fila en el inicio, JUEGOS el último.
    const navs = await page.$$eval('#navs .nav', (els) => els.map((e) => ({ id: e.id, text: e.textContent.trim(), top: e.offsetTop, right: e.getBoundingClientRect().right })));
    assert.deepEqual(navs.map((n) => n.id), ['channels', 'youtube', 'movies', 'games']);
    assert.equal(navs[3].text, 'JUEGOS');
    assert.ok(navs.every((n) => n.top === navs[0].top && n.right <= 1024), JSON.stringify(navs));

    // Sin juegos: lo dice y explica dónde se suben.
    await page.click('#games');
    await waitFor('pedir la lista', () => seen('GET', '/arcade/list'));
    await page.waitForFunction(() => /administraci/i.test(document.getElementById('gmList').textContent), { timeout: 10000 });
    await page.click('#gmBack');
    assert.ok(await visible('#home'));

    // Con juegos: nombre real, año y fabricante.
    state.games = GAMES;
    await page.click('#games');
    await page.waitForSelector('#gmList a[data-key]');
    const rows = await page.$$eval('#gmList a[data-key]', (as) => as.map((a) => a.textContent));
    assert.equal(rows.length, 4);
    assert.ok(rows[0].includes('Galaga (Namco rev. B)') && rows[0].includes('1981') && rows[0].includes('Namco'), rows[0]);
    assert.ok(rows[2].includes('Juego Roto & Cía'), rows[2]);

    // Pac-Man: vertical, joystick de 4 direcciones, sin botones de disparo.
    await openGame('pacman');
    await checkLayout('pacman con el iPad acostado', true);
    assert.equal(await keys(), 'CS');
    let [x, y] = await padPoint(-0.35, -0.1);
    await page.touchscreen.touchStart(x, y);
    await waitInput('pacman', 'L');
    [x, y] = await padPoint(0, -0.35);
    await page.touchscreen.touchMove(x, y);
    await waitInput('pacman', 'U');
    [x, y] = await padPoint(0.35, -0.1);
    await page.touchscreen.touchMove(x, y);
    await waitInput('pacman', 'R');
    await page.touchscreen.touchEnd();
    await waitInput('pacman', '-');
    // El centro no mueve nada.
    [x, y] = await padPoint(0.02, 0.02);
    await page.touchscreen.touchStart(x, y);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(inputState(requests, 'pacman'), '-');
    await page.touchscreen.touchEnd();
    await tap('C', 'pacman', 'C');
    await tap('S', 'pacman', 'S');
    await leave();

    // Street Fighter II: horizontal, 8 direcciones (diagonales) y dos botones.
    await openGame('sf2');
    await checkLayout('sf2 con el iPad acostado', false);
    assert.equal(await keys(), 'ABCS');
    [x, y] = await padPoint(-0.3, -0.3);
    await page.touchscreen.touchStart(x, y);
    await waitInput('sf2', 'UL');
    await page.touchscreen.touchEnd();
    await waitInput('sf2', '-');
    await tap('B', 'sf2', 'B');
    // Si el servidor lo apagó (409 a los controles), lo vuelve a encender y reconecta la imagen.
    const src = await page.$eval('#arcadeScreen', (e) => e.src);
    const starts = count('POST', '/arcade/sf2/start');
    state.inputFails = 1;
    const r = await rect('#arcade [data-k="A"]');
    await page.touchscreen.touchStart(r.x + r.w / 2, r.y + r.h / 2);
    await page.touchscreen.touchEnd();
    await waitFor('volver a encender', () => count('POST', '/arcade/sf2/start') > starts);
    await page.waitForFunction((old) => { const s = document.getElementById('arcadeScreen').src; return s !== old && s.indexOf('arcade/sf2/stream.mjpg') >= 0; }, { timeout: 10000 }, src);
    await leave();

    // Galaga en el iPad parado: vertical, sólo izquierda y derecha, un botón.
    await page.setViewport({ width: 768, height: 1024, hasTouch: true });
    await openGame('galaga');
    await checkLayout('galaga parado', true);
    assert.equal(await keys(), 'ACS');
    [x, y] = await padPoint(0, -0.4);
    await page.touchscreen.touchStart(x, y);
    await new Promise((r2) => setTimeout(r2, 300));
    assert.equal(inputState(requests, 'galaga'), '-', 'arriba no existe en un joystick de 2 direcciones');
    [x, y] = await padPoint(0.4, -0.1);
    await page.touchscreen.touchMove(x, y);
    await waitInput('galaga', 'R');
    await page.touchscreen.touchEnd();
    await waitInput('galaga', '-');
    await tap('A', 'galaga', 'A');
    await leave();

    // Un juego que no arranca: el motivo a la vista, y se puede volver.
    await page.setViewport({ width: 1024, height: 768, hasTouch: true });
    await page.click(`#gmList a[data-key="2"]`);
    await page.waitForFunction(() => /se cayó al arrancar/.test(document.getElementById('arcade').textContent), { timeout: 10000 });
    assert.ok((await page.$eval('#arcadeScreen', (e) => e.src)).indexOf('stream.mjpg') < 0);
    await page.click('#arcadeBack');
    assert.ok(await visible('#gm'));
    await page.click('#gmBack');
    assert.ok(await visible('#home'));

    // Cada envío lleva el estado completo, la página (c) y un número de orden (n) que sólo crece:
    // los XHR pueden llegar desordenados y el servidor descarta lo viejo.
    const sent = requests.filter((r) => r.method === 'POST' && /^\/arcade\/\w+\/input$/.test(r.url)).map((r) => r.body);
    assert.ok(sent.length > 10);
    let last = null;
    for (const b of sent) {
      assert.match(b, /^(?=.*\bU=[01]\b)(?=.*\bD=[01]\b)(?=.*\bL=[01]\b)(?=.*\bR=[01]\b)(?=.*\bA=[01]\b)(?=.*\bB=[01]\b)(?=.*\bC=[01]\b)(?=.*\bS=[01]\b)/, b);
      const c = (b.match(/\bc=(\w{1,16})\b/) || [])[1];
      const n = Number((b.match(/\bn=(\d{1,15})\b/) || [])[1]);
      assert.ok(c && n >= 0, `falta c= o n= en "${b}"`);
      if (last && last.c === c) assert.ok(n > last.n, `n no crece: ${last.n} → ${n}`);
      last = { c, n };
    }

    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    server.closeAllConnections();
    server.close();
  }
});

test('administración de juegos: lista con problemas, subir varios, error de nombre y borrar', async () => {
  const { server, state, requests, base } = await fakeServer();
  const browser = await puppeteer.launch({ headless: true });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'roms-'));
  const errors = [];
  try {
    const page = await browser.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('dialog', (d) => d.accept());
    await page.setViewport({ width: 1280, height: 900 });

    // Las dos páginas de administración se enlazan entre sí.
    await page.goto(base + '/admin.html', { waitUntil: 'networkidle2' });
    assert.ok(await page.$('a[href="juegos.html"]'), 'admin.html no enlaza a juegos.html');
    await page.goto(base + '/juegos.html', { waitUntil: 'networkidle2' });
    assert.ok(await page.$('a[href="admin.html"]'), 'juegos.html no enlaza a admin.html');

    const body = () => page.$eval('body', (b) => b.innerText);
    await page.waitForFunction(() => /Galaga \(Namco rev\. B\)/.test(document.body.innerText), { timeout: 10000 });
    const text = await body();
    for (const s of ['galaga.zip', 'Pac-Man (Midway)', 'Le falta puckman.zip', 'Se maneja con paddle']) assert.ok(text.includes(s), `falta "${s}"`);

    // Subir varios de una: cada uno con PUT y el archivo crudo; el que tiene mal nombre muestra el error.
    const files = { 'puckman.zip': 'PUCKDATA', 'mspacman.zip': 'MSDATA', 'Pac Man.zip': 'X' };
    for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(tmp, name), content);
    const input = await page.$('#pick');
    await input.uploadFile(...Object.keys(files).map((n) => path.join(tmp, n)));
    for (const name of ['puckman.zip', 'mspacman.zip']) {
      const url = `/arcade/admin/upload?name=${encodeURIComponent(name)}`;
      await waitFor(`subir ${name}`, () => requests.some((r) => r.method === 'PUT' && r.url === url));
      assert.equal(requests.find((r) => r.method === 'PUT' && r.url === url).body, files[name]);
    }
    await page.waitForFunction(() => /El nombre tiene que ser el de MAME/.test(document.body.innerText), { timeout: 10000 });
    await page.waitForFunction(() => /puckman\.zip/.test(document.body.innerText) && /mspacman\.zip/.test(document.body.innerText), { timeout: 10000 });

    // Borrar (con confirmación).
    await page.click('button[data-file="galaga.zip"]');
    await waitFor('borrar galaga.zip', () => requests.some((r) => r.method === 'DELETE' && r.url === '/arcade/admin/files?name=galaga.zip'));
    await page.waitForFunction(() => !/galaga\.zip/.test(document.body.innerText), { timeout: 10000 });
    assert.ok(!state.admin.some((g) => g.file === 'galaga.zip'));

    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    server.closeAllConnections();
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
