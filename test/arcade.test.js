'use strict';
// Contrato de lib/arcade.js, la sección de juegos: la lista del iPad, la administración (subir y
// borrar), y la partida: MAME bajo demanda → ffmpeg → PNG en multipart, los controles por POST y el apagado
// cuando nadie mira. MAME es falso (test/fixtures/fake-mame.js); ffmpeg es el de verdad.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const express = require('express');
const { createArcade } = require('../lib/arcade');

const FAKE_MAME = path.join(__dirname, 'fixtures', 'fake-mame.js');
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const LUA = path.join(__dirname, '..', 'lib', 'arcade.lua');

async function setup(t, { files = {}, ...options } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'arcade-'));
  const dir = path.join(root, 'juegos');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dir);
  fs.mkdirSync(dataDir);
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content);
  const logFile = path.join(root, 'mame.log');
  process.env.FAKE_MAME_LOG = logFile;
  const arcade = createArcade({ dir, dataDir, mamePath: FAKE_MAME, ffmpegPath: FFMPEG, fps: 30, log: () => {}, ...options });
  const app = express();
  app.use('/arcade', arcade.router);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  arcade.start();
  t.after(async () => {
    await arcade.stop();
    server.closeAllConnections();
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const mameLog = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean) : []);
  return { base: `http://127.0.0.1:${server.address().port}/arcade`, dir, dataDir, arcade, mameLog };
}

async function waitFor(what, fn, ms = 15000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('no pasó a tiempo: ' + what);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const getJson = async (url) => (await fetch(url, { cache: 'no-store' })).json();
const post = (url, body = '') => fetch(url, { method: 'POST', body, headers: { 'Content-Type': 'text/plain' } });
const put = (url, body) => fetch(url, { method: 'PUT', body, headers: { 'Content-Type': 'application/octet-stream' } });
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
// "start <juego> <pid> <args>" del MAME falso → { name, pid, args }
const starts = (lines) =>
  lines.filter((l) => l.startsWith('start ')).map((l) => {
    const [, name, pid, ...rest] = l.split(' ');
    return { name, pid: Number(pid), args: JSON.parse(rest.join(' ')) };
  });

// Lee `count` cuadros PNG de un stream multipart y corta la conexión.
function readFrames(url, count) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return resolve({ status: res.statusCode, frames: [] });
      }
      let raw = Buffer.alloc(0);
      let rest = Buffer.alloc(0);
      const frames = [];
      const timer = setTimeout(() => {
        req.destroy();
        reject(new Error(`sólo llegaron ${frames.length} cuadros`));
      }, 15000);
      res.on('data', (chunk) => {
        if (raw.length < 4096) raw = Buffer.concat([raw, chunk]);
        let found;
        [found, rest] = takePngs(Buffer.concat([rest, chunk]));
        frames.push(...found);
        if (frames.length >= count) {
          clearTimeout(timer);
          req.destroy();
          resolve({ status: 200, type: res.headers['content-type'], head: raw.toString('latin1'), frames });
        }
      });
      res.on('error', () => {});
    });
    req.on('error', () => {});
  });
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// Separa los PNG completos (recorriendo sus chunks hasta IEND) de lo que todavía no terminó de llegar.
function takePngs(buf) {
  const found = [];
  for (;;) {
    const start = buf.indexOf(PNG_SIGNATURE);
    if (start < 0) return [found, Buffer.alloc(0)];
    let i = start + 8;
    let end = -1;
    while (i + 8 <= buf.length) {
      const type = buf.toString('latin1', i + 4, i + 8);
      i += 12 + buf.readUInt32BE(i);
      if (type === 'IEND') {
        end = i;
        break;
      }
    }
    if (end < 0 || end > buf.length) return [found, buf.subarray(start)];
    found.push(buf.subarray(start, end));
    buf = buf.subarray(end);
  }
}

const pngSize = (png) => ({ width: png.readUInt32BE(16), height: png.readUInt32BE(20) });

// Color en puntos relativos ([0..1, 0..1]) de un PNG, decodificado con ffmpeg.
function colorsAt(png, points) {
  const { width, height } = pngSize(png);
  const raw = spawnSync(FFMPEG, ['-v', 'error', '-f', 'png_pipe', '-i', 'pipe:0', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { input: png }).stdout;
  return points.map(([fx, fy]) => {
    const o = (Math.floor(height * fy) * width + Math.floor(width * fx)) * 3;
    const [r, g, b] = raw.subarray(o, o + 3);
    if (r > 180 && b < 80) return 'rojo';
    if (b > 180 && r < 80) return 'azul';
    return `otro(${r},${g},${b})`;
  });
}

test('lista del iPad: sólo lo que se puede jugar con la pantalla táctil, con su nombre real, orientación y controles', async (t) => {
  const { base } = await setup(t, {
    files: {
      'galaga.zip': 'ok',
      'pacman.zip': 'SPLIT', // le falta puckman.zip
      'sf2.zip': 'ok',
      'roto.zip': 'ok', // verifica bien (sólo se cae al arrancar)
      'pong.zip': 'ok', // se maneja con paddle
      'namco51.zip': 'ok', // dispositivo
      'neogeo.zip': 'ok', // BIOS
      'noexiste.zip': 'ok',
      'Pac Man.zip': 'ok', // no es un nombre de MAME
      'LEEME.txt': 'no es un juego',
    },
  });
  const expected = [
    ['galaga', 'Galaga (Namco rev. B)', '1981', 'Namco', 1, 2, 1, 'galaga.zip'],
    ['roto', 'Juego Roto & Cía', '1999', 'Nadie', 0, 8, 1, 'roto.zip'],
    ['sf2', 'Street Fighter II: The World Warrior (World 910522)', '1991', 'Capcom', 0, 8, 2, 'sf2.zip'],
  ];
  const list = await waitFor('la lista del iPad', async () => {
    const body = await getJson(`${base}/list`);
    return body.items.length === expected.length && body;
  });
  // [id, título, año, fabricante, vertical (1/0), direcciones del joystick, botones (hasta 2), archivo]
  assert.deepEqual(list.items, expected);

  // El archivo, para el emulador del navegador: sólo de juegos listos, nunca una ruta armada.
  let rom = await fetch(`${base}/rom/galaga.zip`);
  assert.equal(rom.status, 200);
  assert.equal(await rom.text(), 'ok');
  for (const bad of ['pacman.zip', 'namco51.zip', 'noexiste.zip', '..%2Fjuegos%2Fgalaga.zip', 'LEEME.txt']) {
    rom = await fetch(`${base}/rom/${bad}`);
    assert.equal(rom.status, 404, bad);
  }

  const admin = await waitFor('la lista de la administración', async () => {
    const body = await getJson(`${base}/admin/files`);
    return body.games.length === 9 && body.games.every((g) => g.status) && body;
  });
  assert.equal(typeof admin.dir, 'string');
  assert.equal(typeof admin.free, 'number');
  const byFile = Object.fromEntries(admin.games.map((g) => [g.file, g]));
  assert.deepEqual(admin.games.map((g) => g.file), ['galaga.zip', 'namco51.zip', 'neogeo.zip', 'noexiste.zip', 'Pac Man.zip', 'pacman.zip', 'pong.zip', 'roto.zip', 'sf2.zip'].sort((a, b) => a.localeCompare(b, 'es')));
  assert.deepEqual(
    { ...byFile['galaga.zip'] },
    { file: 'galaga.zip', id: 'galaga', title: 'Galaga (Namco rev. B)', year: '1981', size: 2, status: 'ready', problem: null }
  );
  assert.equal(byFile['pacman.zip'].status, 'missing');
  assert.match(byFile['pacman.zip'].problem, /puckman\.zip/);
  assert.equal(byFile['pong.zip'].status, 'unsupported');
  assert.match(byFile['pong.zip'].problem, /paddle/);
  for (const f of ['namco51.zip', 'neogeo.zip']) {
    assert.equal(byFile[f].status, 'support', f);
    assert.match(byFile[f].problem, /apoyo/, f);
  }
  for (const f of ['noexiste.zip', 'Pac Man.zip']) {
    assert.equal(byFile[f].status, 'unknown', f);
    assert.equal(byFile[f].title, null, f);
    assert.match(byFile[f].problem, /MAME/, f);
  }
});

test('administración: subir (con el nombre de MAME), revisar de nuevo los que dependen de otro, y borrar', async (t) => {
  const { base, dir } = await setup(t, { files: { 'pacman.zip': 'SPLIT', 'galaga.zip': 'ok' }, maxUpload: 1024 });
  const status = async (file) => ((await getJson(`${base}/admin/files`)).games.find((g) => g.file === file) || {}).status;
  await waitFor('pacman revisado', async () => (await status('pacman.zip')) === 'missing');

  // El nombre se guarda en minúsculas; subir puckman.zip arregla pacman.zip (es su juego padre).
  let res = await put(`${base}/admin/upload?name=PUCKMAN.ZIP`, 'ok');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { file: 'puckman.zip' });
  assert.equal(fs.readFileSync(path.join(dir, 'puckman.zip'), 'utf8'), 'ok');
  await waitFor('pacman listo después de subir puckman', async () => (await status('pacman.zip')) === 'ready' && (await status('puckman.zip')) === 'ready');
  const ids = (await getJson(`${base}/list`)).items.map((i) => i[0]);
  assert.deepEqual(ids, ['galaga', 'pacman', 'puckman']);

  res = await put(`${base}/admin/upload?name=puckman.zip`, 'otra vez');
  assert.equal(res.status, 409);
  assert.equal(fs.readFileSync(path.join(dir, 'puckman.zip'), 'utf8'), 'ok');

  for (const name of ['../x.zip', 'pac man.zip', '.oculto.zip', 'juego.txt', 'a/b.zip', '']) {
    res = await put(`${base}/admin/upload?name=${encodeURIComponent(name)}`, 'ok');
    assert.equal(res.status, 400, name);
    assert.ok((await res.json()).error, name);
  }
  res = await put(`${base}/admin/upload?name=grande.zip`, Buffer.alloc(2000));
  assert.equal(res.status, 413);
  assert.deepEqual(fs.readdirSync(dir).filter((f) => !f.startsWith('.')).sort(), ['galaga.zip', 'pacman.zip', 'puckman.zip']);

  // Borrar: sin puckman.zip, pacman vuelve a faltar.
  res = await fetch(`${base}/admin/files?name=puckman.zip`, { method: 'DELETE' });
  assert.equal(res.status, 204);
  assert.ok(!fs.existsSync(path.join(dir, 'puckman.zip')));
  await waitFor('pacman otra vez incompleto', async () => (await status('pacman.zip')) === 'missing' && !(await status('puckman.zip')));
  for (const name of ['puckman.zip', '../juegos/galaga.zip', 'nada.zip']) {
    res = await fetch(`${base}/admin/files?name=${encodeURIComponent(name)}`, { method: 'DELETE' });
    assert.equal(res.status, 404, name);
  }
  assert.ok(fs.existsSync(path.join(dir, 'galaga.zip')));
});

test('partida: encender bajo demanda, imagen girada y escalada, controles, cambiar de juego y apagar', async (t) => {
  const { base, dir, dataDir, mameLog } = await setup(t, {
    files: { 'pacman.zip': 'ok', 'galaga.zip': 'ok', 'pong.zip': 'ok', 'roto.zip': 'ok', 'namco51.zip': 'ok' },
  });
  await waitFor('juegos revisados', async () => (await getJson(`${base}/admin/files`)).games.every((g) => g.status));

  // Nada corre hasta que se pide.
  assert.equal(starts(mameLog()).length, 0);
  assert.equal((await readFrames(`${base}/pacman/stream.mjpg`, 1)).status, 409);
  assert.equal((await post(`${base}/pacman/input`, 'C=1')).status, 409);
  for (const id of ['nada', 'namco51', 'NADA', 'x.y']) assert.equal((await post(`${base}/${id}/start`)).status, 404, id);

  // Pac-Man: pantalla vertical (rotate=90), 288x224 sin girar. Sale en su tamaño nativo, girada: el
  // iPad la agranda; escalar en el servidor sólo agrega bytes. Responde cuando ya hay imagen.
  let res = await post(`${base}/pacman/start`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { id: 'pacman', vertical: true, width: 224, height: 288 });
  const [pacman] = starts(mameLog());
  assert.equal(pacman.name, 'pacman');
  assert.equal(pacman.args[0], 'pacman', 'el juego va primero');
  const arg = (name) => pacman.args[pacman.args.indexOf(name) + 1];
  assert.equal(arg('-video'), 'none');
  assert.equal(arg('-sound'), 'none');
  assert.equal(arg('-rompath'), dir);
  assert.equal(arg('-autoboot_script'), LUA);
  assert.ok(arg('-nvram_directory').startsWith(dataDir), 'los récords quedan en la carpeta de datos');
  assert.ok(arg('-cfg_directory').startsWith(dataDir));
  assert.ok(mameLog().includes('env 2'), '60 Hz a 30 cuadros por segundo: 1 de cada 2');

  const stream = await readFrames(`${base}/pacman/stream.mjpg`, 3);
  assert.match(stream.type, /^multipart\/x-mixed-replace;\s*boundary=/);
  assert.match(stream.head, /content-type: image\/png/i);
  assert.deepEqual(pngSize(stream.frames[2]), { width: 224, height: 288 });
  // Girada 90° a la derecha: la mitad izquierda (roja) del juego queda arriba.
  assert.deepEqual(colorsAt(stream.frames[2], [[0.5, 0.2], [0.5, 0.8]]), ['rojo', 'azul']);

  // Controles: el servidor junta lo que llega y deja siempre la línea completa.
  const inputs = () => mameLog().filter((l) => l.startsWith('in '));
  assert.equal((await post(`${base}/pacman/input`, 'U=1 C=1')).status, 204);
  await waitFor('U y C apretados', () => inputs().includes('in U=1 D=0 L=0 R=0 A=0 B=0 C=1 S=0'));
  assert.equal((await post(`${base}/pacman/input`, 'C=0')).status, 204);
  await waitFor('C suelto', () => inputs().includes('in U=1 D=0 L=0 R=0 A=0 B=0 C=0 S=0'));
  assert.equal((await post(`${base}/pacman/input`, 'X=1 U=7 ; rm -rf /')).status, 204);
  assert.equal((await post(`${base}/pacman/input`, 'U=0 S=1')).status, 204);
  await waitFor('U suelto y S apretado', () => inputs().includes('in U=0 D=0 L=0 R=0 A=0 B=0 C=0 S=1'));
  // Con c (la página) y n (el orden): lo viejo que llega tarde se descarta; otra página empieza de cero.
  assert.equal((await post(`${base}/pacman/input`, 'c=pag1 n=5 L=1')).status, 204);
  assert.equal((await post(`${base}/pacman/input`, 'c=pag1 n=4 L=0')).status, 204);
  assert.equal((await post(`${base}/pacman/input`, 'c=pag1 n=6 S=0')).status, 204);
  await waitFor('L sigue apretado (n=4 llegó tarde)', () => inputs().includes('in U=0 D=0 L=1 R=0 A=0 B=0 C=0 S=0'));
  assert.equal((await post(`${base}/pacman/input`, 'c=pag2 n=1 L=0')).status, 204);
  await waitFor('otra página', () => inputs().at(-1) === 'in U=0 D=0 L=0 R=0 A=0 B=0 C=0 S=0');
  assert.ok(inputs().every((l) => /^in U=[01] D=[01] L=[01] R=[01] A=[01] B=[01] C=[01] S=[01]$/.test(l)), inputs().join(' | '));

  // Pedir el mismo juego otra vez no lo reinicia.
  assert.equal((await post(`${base}/pacman/start`)).status, 200);
  assert.equal(starts(mameLog()).length, 1);

  // Cambiar de juego apaga el anterior y corta a quien lo miraba.
  const watching = await new Promise((resolve) => {
    const req = http.get(`${base}/pacman/stream.mjpg`, (r) => r.once('data', () => resolve({ req, res: r })));
  });
  const cut = new Promise((resolve) => {
    watching.res.on('end', resolve);
    watching.res.on('close', resolve);
    watching.res.on('error', resolve);
  });
  assert.equal((await post(`${base}/galaga/start`)).status, 200);
  await Promise.race([cut, new Promise((_, reject) => setTimeout(() => reject(new Error('el stream de pacman siguió abierto')), 5000))]);
  await waitFor('pacman apagado', () => !alive(pacman.pid));
  assert.equal((await post(`${base}/pacman/input`, 'C=1')).status, 409);
  assert.equal((await readFrames(`${base}/pacman/stream.mjpg`, 1)).status, 409);

  // Pong: horizontal (rotate=0), y se puede encender aunque el iPad no lo liste (paddle). Sus 1552x240
  // están lejos de 4:3 (píxeles muy angostos): ahí sí se escala, a 4:3 con su alto.
  res = await post(`${base}/pong/start`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { id: 'pong', vertical: false, width: 320, height: 240 });
  const pong = await readFrames(`${base}/pong/stream.mjpg`, 2);
  assert.deepEqual(pngSize(pong.frames[1]), { width: 320, height: 240 });
  assert.deepEqual(colorsAt(pong.frames[1], [[0.2, 0.5], [0.8, 0.5]]), ['rojo', 'azul']);

  // Salir apaga todo.
  const pongPid = starts(mameLog()).find((s) => s.name === 'pong').pid;
  assert.equal((await post(`${base}/stop`)).status, 204);
  await waitFor('pong apagado', () => !alive(pongPid));
  assert.equal((await post(`${base}/pong/input`, 'C=1')).status, 409);

  // Un juego que se cae al arrancar: error con el motivo, y nada queda prendido.
  res = await post(`${base}/roto/start`);
  assert.equal(res.status, 500);
  const { error } = await res.json();
  assert.ok(typeof error === 'string' && error.length > 0);
  assert.equal((await post(`${base}/roto/input`, 'C=1')).status, 409);
});

test('se apaga solo cuando nadie mira, pero no mientras alguien juega', async (t) => {
  const { base, arcade, mameLog } = await setup(t, { files: { 'galaga.zip': 'ok' }, idleMs: 400 });
  await waitFor('galaga en la lista', async () => (await getJson(`${base}/list`)).items.length === 1);
  const lastPid = () => starts(mameLog()).pop().pid;

  // Encendido y nunca mirado.
  assert.equal((await post(`${base}/galaga/start`)).status, 200);
  const first = lastPid();
  await waitFor('apagado sin nadie mirando', () => !alive(first), 5000);

  // Mirando más de tres veces idleMs: sigue prendido. Al cortar, se apaga.
  assert.equal((await post(`${base}/galaga/start`)).status, 200);
  const second = lastPid();
  assert.notEqual(second, first);
  const viewer = await new Promise((resolve) => {
    const req = http.get(`${base}/galaga/stream.mjpg`, (r) => {
      r.on('data', () => {});
      resolve(req);
    });
  });
  await new Promise((r) => setTimeout(r, 1300));
  assert.ok(alive(second), 'se apagó con alguien mirando');
  assert.equal((await post(`${base}/galaga/input`, 'A=1')).status, 204);
  viewer.destroy();
  await waitFor('apagado al dejar de mirar', () => !alive(second), 5000);
  assert.equal((await post(`${base}/galaga/input`, 'A=0')).status, 409);

  // stop() del módulo (al cerrar el servidor) apaga lo que esté corriendo.
  assert.equal((await post(`${base}/galaga/start`)).status, 200);
  const third = lastPid();
  await arcade.stop();
  await waitFor('apagado con stop()', () => !alive(third), 5000);
});

test('NES: se suben con su nombre de siempre, no pasan por MAME, se validan por su firma y van primero en la lista', async (t) => {
  const NES = Buffer.concat([Buffer.from('NES\x1a', 'latin1'), Buffer.alloc(12), Buffer.from('juego')]);
  // Byte 7, bit 0 del encabezado iNES: la versión VS System (de fichín, con monedas y otra paleta).
  const VS = Buffer.concat([Buffer.from('NES\x1a\x02\x02\x30\x61', 'latin1'), Buffer.alloc(8), Buffer.from('vs')]);
  const { base } = await setup(t, { files: { 'galaga.zip': 'ok', 'Roto.nes': 'no soy un ROM de NES', 'Battle City (VS).nes': VS } });
  const name = 'Super Mario Bros. (World).nes';
  let res = await put(`${base}/admin/upload?name=${encodeURIComponent(name)}`, NES);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { file: name }, 'el nombre se respeta tal cual');

  const list = await waitFor('NES y arcade en la lista', async () => {
    const body = await getJson(`${base}/list`);
    return body.items.length === 2 && body;
  });
  // [id, título, año, fabricante, vertical, direcciones, botones, archivo]: NES primero.
  assert.deepEqual(list.items[0], ['Super Mario Bros. (World)', 'Super Mario Bros. (World)', '', 'NES', 0, 8, 2, name]);
  assert.equal(list.items[1][0], 'galaga');

  // Sin la firma "NES\x1A" no es un ROM de NES: no aparece y la administración dice por qué.
  const roto = (await getJson(`${base}/admin/files`)).games.find((g) => g.file === 'Roto.nes');
  assert.equal(roto.status, 'unknown');
  assert.match(roto.problem, /NES/);

  // La versión VS System no se juega con el control táctil (pide monedas): aparece en la
  // administración con el motivo, no en la lista.
  const vs = (await getJson(`${base}/admin/files`)).games.find((g) => g.file === 'Battle City (VS).nes');
  assert.equal(vs.status, 'unsupported');
  assert.match(vs.problem, /VS System/);

  const rom = await fetch(`${base}/rom/${encodeURIComponent(name)}`);
  assert.equal(rom.status, 200);
  assert.deepEqual(Buffer.from(await rom.arrayBuffer()), NES);
  assert.equal((await fetch(`${base}/rom/Roto.nes`)).status, 404);

  for (const bad of ['../x.nes', '.oculto.nes', 'a/b.nes', 'x'.repeat(130) + '.nes']) {
    res = await put(`${base}/admin/upload?name=${encodeURIComponent(bad)}`, NES);
    assert.equal(res.status, 400, bad);
  }
});
