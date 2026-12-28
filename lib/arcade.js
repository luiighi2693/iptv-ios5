'use strict';
// Juegos de arcade: una carpeta del disco (ROMS_DIR) con los zip que MAME entiende. MAME corre en el
// servidor, sin ventana ni sonido, sólo cuando alguien pide un juego. lib/arcade.lua, adentro de
// MAME, manda la pantalla por una FIFO en BGRA crudo; ffmpeg la gira y la pasa a PNG, y el iPad la
// mira como un stream multipart/x-mixed-replace en un <img>. PNG y no JPEG: el pixel art en JPEG
// pesa 13 veces más (Pac-Man: 41 KB contra 3 KB por cuadro) y eso, en la conexión del iPad, es
// retraso. Los toques llegan por POST y se dejan en un archivo que el Lua lee en cada cuadro. Un
// juego a la vez, y se apaga solo cuando nadie mira.

const { execFile, execFileSync, spawn } = require('child_process');
const express = require('express');
const fs = require('fs');
const path = require('path');

const GAME_FILE = /\.(zip|7z|nes)$/i;
const NES_FILE = /\.nes$/i;
const ID = /^[a-z0-9_]{1,32}$/;
const UPLOAD_NAME = /^[a-z0-9_]{1,32}\.(zip|7z)$/i;
const UPLOAD_ERROR = 'El nombre tiene que ser el de MAME, por ejemplo pacman.zip (letras, números y _), o un ROM de NES (.nes).';
const SCRIPT = path.join(__dirname, 'arcade.lua');
const EXEC_TIMEOUT_MS = 30000;
const SCAN_MS = 10000; // ¿copiaron o sacaron zips a mano?
const KILL_GRACE_MS = 2000; // MAME necesita unos segundos para guardar los récords
const KEYS = ['U', 'D', 'L', 'R', 'A', 'B', 'C', 'S'];
// La imagen de MAME sale sin girar: ffmpeg la gira como el monitor del gabinete.
const ROTATIONS = { 90: 'transpose=1', 180: 'hflip,vflip', 270: 'transpose=2' };
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PROBLEMS = {
  unknown: 'MAME no conoce un juego con este nombre. El archivo tiene que llamarse como en MAME, por ejemplo pacman.zip.',
  support: 'Archivo de apoyo: lo usan otros juegos, no aparece en el iPad.',
  badNes: 'No es un ROM de NES: le falta la firma "NES" del principio.',
  vsNes: 'Es la versión VS System (de fichín: pide monedas y usa otra paleta), no se juega con el control táctil. Buscá la de cartucho, por ejemplo «(Japan)» o «(USA)».',
};

function createArcade({
  dir,
  dataDir,
  mamePath = 'mame',
  ffmpegPath = 'ffmpeg',
  fps = 30,
  idleMs = 60000,
  startTimeoutMs = 30000,
  maxUpload = 512 * 1024 * 1024,
  log = console.log,
}) {
  dir = path.resolve(dir);
  const arcadeDir = path.join(path.resolve(dataDir), 'arcade');
  const cfgDir = path.join(arcadeDir, 'cfg');
  const nvramDir = path.join(arcadeDir, 'nvram');
  const runRoot = path.join(arcadeDir, 'run');

  const entries = new Map(); // archivo → { file, id, title, year, size, status, problem }
  const metas = new Map(); // id → metadatos de MAME (o null si no lo conoce); no cambian
  const reviewChildren = new Set();
  const uploading = new Set();
  let signature = '';
  let reviewing = false;
  let dirty = false;
  let warnedMissing = false;
  let scanTimer = null;
  let stopped = false;
  let stopping = null;

  let current = null; // la partida (encendida o arrancando)
  let closing = Promise.resolve(); // apagados en curso: una partida nueva espera a que terminen
  let counter = 0;

  // ---- La carpeta de juegos

  // Qué archivos hay ahora. Los nuevos quedan "sin revisar" (status null) hasta que les toque.
  function syncFiles() {
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch (err) {
      // Carpeta inexistente o disco sin montar: no se toca nada, se reintenta en el próximo.
      if (!warnedMissing) log(`[juegos] no puedo leer ${dir}: ${err.code || err.message}`);
      warnedMissing = true;
      return;
    }
    warnedMissing = false;
    const seen = new Set();
    const stamps = [];
    for (const file of names) {
      if (file.startsWith('.') || !GAME_FILE.test(file)) continue;
      let stat;
      try {
        stat = fs.statSync(path.join(dir, file));
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      seen.add(file);
      stamps.push(`${file}:${stat.size}:${Math.round(stat.mtimeMs)}`);
      const known = entries.get(file);
      if (known) known.size = stat.size;
      else entries.set(file, { file, id: file.replace(GAME_FILE, ''), title: null, year: null, size: stat.size, status: null, problem: null });
    }
    for (const file of entries.keys()) if (!seen.has(file)) entries.delete(file);
    signature = stamps.sort().join('|');
  }

  // Nunca dos revisiones a la vez: si piden una mientras corre otra, se marca y se repite al terminar.
  async function review() {
    if (stopped) return;
    if (reviewing) {
      dirty = true;
      return;
    }
    reviewing = true;
    try {
      do {
        dirty = false;
        syncFiles();
        for (const file of [...entries.keys()]) {
          if (stopped || dirty) break; // con algo nuevo en la carpeta, se empieza de cero
          const result = await check(file);
          if (result && entries.has(file)) entries.set(file, result);
        }
      } while (dirty && !stopped);
    } catch (err) {
      log(`[juegos] la revisión de la carpeta falló: ${err.message}`);
    } finally {
      reviewing = false;
    }
  }

  async function check(file) {
    const entry = entries.get(file);
    if (!entry) return null;
    const { id, size } = entry;
    const result = (fields) => ({ file, id, title: null, year: null, size, status: null, problem: null, ...fields });
    // NES no pasa por MAME: alcanza con la firma iNES ("NES" + 0x1A) del principio del archivo. El bit 0
    // del byte 7 marca la versión VS System (de fichín), que pide monedas: no va con el control táctil.
    if (NES_FILE.test(file)) {
      const title = file.replace(NES_FILE, '');
      const head = readHead(path.join(dir, file));
      if (!head.startsWith('NES\x1a')) return result({ title, status: 'unknown', problem: PROBLEMS.badNes });
      if (head.charCodeAt(7) & 1) return result({ title, status: 'unsupported', problem: PROBLEMS.vsNes });
      return result({ title, status: 'ready' });
    }
    if (!ID.test(id)) return result({ status: 'unknown', problem: PROBLEMS.unknown });
    const meta = await metaOf(id);
    if (!meta) return result({ status: 'unknown', problem: PROBLEMS.unknown });
    const named = { title: meta.title, year: meta.year };
    if (meta.support) return result({ ...named, status: 'support', problem: PROBLEMS.support });

    // El juego padre cuenta: subir puckman.zip arregla a pacman.zip, por eso se verifica siempre.
    const out = await run(mamePath, ['-rompath', dir, '-verifyroms', id]);
    const text = `${out.stdout}\n${out.stderr}`;
    if (!new RegExp(`romset ${id}(?: \\[[^\\]]*\\])? is (?:good|best available)`).test(text)) {
      if (meta.romof && !hasGame(meta.romof)) {
        return result({ ...named, status: 'missing', problem: `Le falta ${meta.romof}.zip, el juego del que sale este. Subilo también.` });
      }
      const detail = text.split('\n').find((line) => /NOT FOUND|INCORRECT/.test(line));
      return result({ ...named, status: 'missing', problem: `Faltan archivos o están dañados${detail ? `: ${detail.trim()}` : ''}` });
    }
    const odd = meta.controls.find((c) => c.type !== 'joy' && c.type !== 'only_buttons');
    if (odd) return result({ ...named, status: 'unsupported', problem: `Se maneja con ${odd.type}: no aparece en el iPad.` });
    return result({ ...named, status: 'ready' });
  }

  function hasGame(id) {
    return [...entries.keys()].some((f) => f.toLowerCase() === `${id}.zip` || f.toLowerCase() === `${id}.7z`);
  }

  // Qué es el juego según MAME. Si no se pudo preguntar (timeout, MAME sin instalar) no se recuerda.
  async function metaOf(id) {
    if (metas.has(id)) return metas.get(id);
    const out = await run(mamePath, ['-listxml', id]);
    if (out.err && typeof out.err.code !== 'number') {
      log(`[juegos] no pude preguntarle a MAME por ${id}: ${out.err.code || out.err.message}`);
      return null;
    }
    const meta = parseMachine(out.stdout, id);
    metas.set(id, meta);
    return meta;
  }

  // Un execFile a la vez (los llama sólo la revisión), con timeout. Nunca rechaza.
  function run(command, args) {
    return new Promise((resolve) => {
      const child = execFile(command, args, { timeout: EXEC_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
        reviewChildren.delete(child);
        resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') });
      });
      reviewChildren.add(child);
    });
  }

  // ---- La partida

  // Pide el juego: el que ya corre (o está arrancando) se comparte; cualquier otro se apaga.
  function acquire(id) {
    if (current && current.id === id && !current.dead) return current;
    if (current) shutdown(current);
    const meta = metas.get(id);
    const n = ++counter;
    const runDir = path.join(runRoot, String(n));
    const g = {
      id,
      meta,
      runDir,
      fifo: path.join(runDir, 'out.fifo'),
      metaFile: path.join(runDir, 'meta.txt'),
      inFile: path.join(runDir, 'input.txt'),
      keys: Object.fromEntries(KEYS.map((k) => [k, 0])),
      lastPage: null,
      lastOrder: -1,
      mame: null,
      ffmpeg: null,
      mameGone: false,
      ffmpegGone: false,
      spawnError: null,
      mameExit: null,
      ffmpegExit: null,
      mameErr: '',
      ffmpegErr: '',
      clients: new Set(),
      last: null,
      up: false,
      dead: false,
      idle: null,
      down: null,
      ready: null,
    };
    g.deadSignal = new Promise((resolve) => (g.signalDead = resolve));
    current = g;
    g.ready = boot(g);
    g.ready.catch(() => {}); // lo esperan los pedidos; que no quede sin atender si nadie lo espera
    return g;
  }

  async function boot(g) {
    const deadline = Date.now() + startTimeoutMs;
    const cancelled = () => new Error('se pidió otro juego');
    try {
      await closing;
      if (g.dead) throw cancelled();
      fs.rmSync(g.runDir, { recursive: true, force: true });
      for (const d of [g.runDir, cfgDir, nvramDir]) fs.mkdirSync(d, { recursive: true });
      execFileSync('mkfifo', [g.fifo]);
      fs.writeFileSync(g.inFile, inputLine(g.keys));

      const { rotate, refresh } = g.meta;
      const every = Math.max(1, Math.round(refresh / fps));
      // cwd en la carpeta de la partida: lo que MAME suelte por ahí se va con ella.
      g.mame = spawn('nice', ['-n', '5', mamePath, g.id, '-rompath', dir, '-noreadconfig', '-video', 'none', '-sound', 'none', '-skip_gameinfo',
        '-cfg_directory', cfgDir, '-nvram_directory', nvramDir, '-autoboot_script', SCRIPT], {
        cwd: g.runDir,
        stdio: ['ignore', 'ignore', 'pipe'],
        env: { ...process.env, ARCADE_META: g.metaFile, ARCADE_OUT: g.fifo, ARCADE_IN: g.inFile, ARCADE_EVERY: String(every) },
      });
      g.mameExit = exitOf(g.mame, (err) => (g.spawnError = err), () => (g.mameGone = true));
      g.mame.stderr.on('data', (chunk) => (g.mameErr = (g.mameErr + chunk).slice(-4000)));
      g.mameExit.then(() => {
        if (g.up && !g.dead) {
          log(`[juegos] MAME se cerró solo (${g.id}): ${lastLine(g.mameErr) || 'sin mensaje'}`);
          shutdown(g);
        }
      });

      // MAME avisa el tamaño de la pantalla (ancho y alto) cuando tiene el primer cuadro.
      let size = null;
      while (!size) {
        if (g.dead) throw cancelled();
        if (g.mameGone) throw new Error(mameReason(g));
        size = /^(\d+) (\d+)/.exec(readText(g.metaFile) || '');
        if (size) break;
        if (Date.now() > deadline) throw new Error(`MAME no mostró imagen en ${Math.round(startTimeoutMs / 1000)} s`);
        await sleep(50);
      }
      if (g.dead) throw cancelled();

      const [w, h] = [Number(size[1]), Number(size[2])];
      const out = outputSize(w, h);
      const filters = [];
      if (out.w !== w || out.h !== h) filters.push(`scale=${out.w}:${out.h}`);
      if (ROTATIONS[rotate]) filters.push(ROTATIONS[rotate]);
      filters.push('format=rgb24'); // sin alfa: MAME lo deja en 0 y el PNG saldría transparente
      g.ffmpeg = spawn(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'bgra', '-s', `${w}x${h}`,
        '-r', String(refresh / every), '-i', g.fifo, '-vf', filters.join(','), '-c:v', 'png', '-compression_level', '6',
        '-flush_packets', '1', '-f', 'image2pipe', 'pipe:1'], { cwd: g.runDir, stdio: ['ignore', 'pipe', 'pipe'] });
      g.ffmpegExit = exitOf(g.ffmpeg, (err) => (g.spawnError = err), () => (g.ffmpegGone = true));
      g.ffmpeg.stderr.on('data', (chunk) => (g.ffmpegErr = (g.ffmpegErr + chunk).slice(-4000)));
      const firstFrame = new Promise((resolve) => (g.signalFrame = resolve));
      splitPng(g.ffmpeg.stdout, (png) => onFrame(g, png));
      g.ffmpegExit.then(() => {
        if (g.up && !g.dead) {
          log(`[juegos] ffmpeg se cerró solo (${g.id}): ${lastLine(g.ffmpegErr) || 'sin mensaje'}`);
          shutdown(g);
        }
      });

      let timer;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no llegó la primera imagen en ${Math.round(startTimeoutMs / 1000)} s`)), Math.max(0, deadline - Date.now()));
      });
      try {
        await Promise.race([
          firstFrame,
          timeout,
          g.mameExit.then(() => Promise.reject(new Error(mameReason(g)))),
          g.ffmpegExit.then(() => Promise.reject(new Error(lastLine(g.ffmpegErr) || lastLine(g.mameErr) || 'ffmpeg se cerró'))),
          g.deadSignal.then(() => Promise.reject(cancelled())),
        ]);
      } finally {
        clearTimeout(timer);
      }
      if (g.dead) throw cancelled();

      const vertical = rotate === 90 || rotate === 270;
      log(`[juegos] corriendo ${g.id}`);
      armIdle(g);
      return { id: g.id, vertical, width: vertical ? out.h : out.w, height: vertical ? out.w : out.h };
    } catch (err) {
      log(`[juegos] no pude arrancar ${g.id}: ${err.message}`);
      await shutdown(g);
      throw new Error(`No pude arrancar el juego: ${err.message}`);
    }
  }

  function onFrame(g, png) {
    if (g.dead) return;
    g.last = png;
    if (!g.up) {
      g.up = true;
      g.signalFrame();
    }
    if (!g.clients.size) return;
    const frame = frameOf(png);
    for (const res of g.clients) {
      // Si todavía no se llevó el cuadro anterior, éste se saltea: cada cuadro en cola es retraso.
      if (!res.writableLength) res.write(frame);
    }
  }

  // Sin nadie mirando, a los idleMs se apaga solo.
  function armIdle(g) {
    clearTimeout(g.idle);
    if (g.dead || g.clients.size) return;
    g.idle = setTimeout(() => {
      log(`[juegos] apago ${g.id}: nadie lo mira`);
      shutdown(g);
    }, idleMs);
  }

  // Apaga todo y devuelve una Promise que se cumple cuando MAME y ffmpeg salieron. Se puede llamar
  // las veces que sea: siempre es el mismo apagado.
  function shutdown(g) {
    if (g.down) return g.down;
    g.dead = true;
    if (current === g) current = null;
    clearTimeout(g.idle);
    g.signalDead();
    for (const res of g.clients) res.end();
    g.clients.clear();
    g.down = (async () => {
      // SIGTERM a MAME para que guarde los récords, con ffmpeg todavía leyendo; si no sale, SIGKILL.
      if (g.mame && !g.mameGone) {
        g.mame.kill('SIGTERM');
        if (!(await exitedWithin(g.mameExit, KILL_GRACE_MS))) {
          g.mame.kill('SIGKILL');
          await g.mameExit;
        }
      }
      // ffmpeg se va solo al cerrarse la FIFO; si estaba esperando a MAME, se lo corta.
      if (g.ffmpeg && !g.ffmpegGone && !(await exitedWithin(g.ffmpegExit, 1000))) {
        g.ffmpeg.kill('SIGKILL');
        await g.ffmpegExit;
      }
      fs.rmSync(g.runDir, { recursive: true, force: true });
    })().catch((err) => log(`[juegos] error al apagar ${g.id}: ${err.message}`));
    closing = closing.then(() => g.down);
    return g.down;
  }

  function running(id) {
    return current && current.id === id && current.up && !current.dead ? current : null;
  }

  // ---- Rutas

  const router = express.Router();

  router.use((req, res, next) => {
    if (!req.path.endsWith('/stream.mjpg')) res.set('Cache-Control', 'no-store');
    next();
  });

  router.get('/list', (req, res) => {
    const seen = new Set();
    const items = [];
    for (const e of entries.values()) {
      if (e.status !== 'ready' || seen.has(e.id)) continue;
      const nes = NES_FILE.test(e.file);
      const meta = nes ? null : metas.get(e.id);
      if (!nes && !meta) continue;
      seen.add(e.id);
      if (nes) items.push([e.id, e.title, '', 'NES', 0, 8, 2, e.file]);
      else items.push([e.id, e.title, e.year, meta.manufacturer, meta.rotate === 90 || meta.rotate === 270 ? 1 : 0, meta.ways, meta.buttons, e.file]);
    }
    // NES primero, después arcade; cada grupo por título.
    items.sort((a, b) => (b[3] === 'NES') - (a[3] === 'NES') || a[1].localeCompare(b[1], 'es'));
    res.json({ items });
  });

  // El archivo de un juego listo, para el emulador que corre en el navegador (public/jugar.html).
  // Sólo nombres que ya están en la lista: nada de rutas armadas con lo que llega.
  router.get('/rom/:file', (req, res) => {
    const entry = entries.get(req.params.file);
    if (!entry || entry.status !== 'ready') return res.sendStatus(404);
    res.set('Cache-Control', 'max-age=86400');
    res.sendFile(path.join(dir, entry.file), (err) => err && !res.headersSent && res.sendStatus(404));
  });

  // ---- Administración (public/juegos.html): listar, subir y borrar. Van antes de /:id/…

  router.get('/admin/files', (req, res) => {
    const games = [...entries.values()].map((e) => ({ ...e })).sort((a, b) => a.file.localeCompare(b.file, 'es'));
    res.json({ dir, free: freeBytes(dir), games });
  });

  // El archivo crudo en el cuerpo. Se escribe a un oculto de la misma carpeta y se renombra al final:
  // la revisión nunca ve un zip a medias.
  router.put('/admin/upload', async (req, res) => {
    const name = uploadName(req.query.name);
    if (!name) {
      req.resume();
      return res.status(400).json({ error: UPLOAD_ERROR });
    }
    const target = path.join(dir, name);
    const part = path.join(dir, `.${name}.part`);
    if (fs.existsSync(target) || uploading.has(name)) {
      req.resume();
      return res.status(409).json({ error: 'Ya hay un juego con ese nombre. Borralo primero si querés reemplazarlo.' });
    }
    if (Number(req.headers['content-length']) > maxUpload) {
      req.resume();
      return res.status(413).json({ error: 'El archivo es demasiado grande.' });
    }
    uploading.add(name);
    try {
      const result = await receive(req, part, maxUpload);
      if (result === 'toolarge') return res.status(413).json({ error: 'El archivo es demasiado grande.' });
      if (result === 'aborted') return;
      if (result === 'busy') return res.status(409).json({ error: 'Ese archivo ya se está subiendo.' });
      if (result instanceof Error) throw result;
      if (fs.existsSync(target)) {
        fs.rmSync(part, { force: true });
        return res.status(409).json({ error: 'Ya hay un juego con ese nombre. Borralo primero si querés reemplazarlo.' });
      }
      fs.renameSync(part, target);
      log(`[juegos] subido: ${name}`);
      syncFiles();
      review();
      res.json({ file: name });
    } catch (err) {
      fs.rmSync(part, { force: true });
      log(`[juegos] no pude guardar ${name}: ${err.message}`);
      if (!res.headersSent) res.status(500).json({ error: 'No pude guardar el archivo.' });
    } finally {
      uploading.delete(name);
    }
  });

  router.delete('/admin/files', async (req, res) => {
    const name = String(req.query.name || '');
    const simple = name === path.basename(name) && !/[\x00-\x1f\\/]/.test(name) && !name.startsWith('.') && GAME_FILE.test(name);
    const file = path.join(dir, name);
    if (!simple || !fs.existsSync(file) || !fs.statSync(file).isFile()) return res.sendStatus(404);
    const id = name.replace(GAME_FILE, '');
    if (current && current.id === id) await shutdown(current);
    fs.rmSync(file, { force: true });
    log(`[juegos] borrado desde la administración: ${name}`);
    syncFiles();
    review();
    res.sendStatus(204);
  });

  router.post('/stop', async (req, res) => {
    if (current) await shutdown(current);
    res.sendStatus(204);
  });

  router.post('/:id/start', async (req, res) => {
    const { id } = req.params;
    const playable = ID.test(id) && [...entries.values()].some((e) => e.id === id && (e.status === 'ready' || e.status === 'unsupported'));
    if (!playable || !metas.get(id)) return res.status(404).json({ error: 'Ese juego no está disponible.' });
    if (stopped) return res.status(503).json({ error: 'El servidor se está cerrando.' });
    try {
      res.json(await acquire(id).ready);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.get('/:id/stream.mjpg', (req, res) => {
    const g = running(req.params.id);
    if (!g) return res.status(409).json({ error: 'Ese juego no está corriendo.' });
    res.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace; boundary=frame', 'Cache-Control': 'no-cache', Connection: 'close' });
    res.socket.setNoDelay(true);
    g.clients.add(res);
    clearTimeout(g.idle);
    res.on('close', () => {
      g.clients.delete(res);
      armIdle(g);
    });
    if (g.last) res.write(frameOf(g.last));
  });

  router.post('/:id/input', express.text({ type: () => true, limit: '1kb' }), (req, res) => {
    const g = running(req.params.id);
    if (!g) return res.status(409).json({ error: 'Ese juego no está corriendo.' });
    const body = typeof req.body === 'string' ? req.body : '';
    // c es la página y n el número de mensaje: lo viejo que llega tarde (las peticiones se cruzan) se descarta.
    const page = /\bc=(\S+)/.exec(body);
    const order = /\bn=(\d+)/.exec(body);
    if (page) {
      const n = order ? Number(order[1]) : null;
      if (page[1] === g.lastPage && n !== null && n <= g.lastOrder) return res.sendStatus(204);
      if (page[1] !== g.lastPage || n !== null) g.lastOrder = n === null ? -1 : n;
      g.lastPage = page[1];
    }
    for (const [, key, value] of body.matchAll(/\b([UDLRABCS])=([01])\b/g)) g.keys[key] = Number(value);
    try {
      fs.writeFileSync(`${g.inFile}.tmp`, inputLine(g.keys));
      fs.renameSync(`${g.inFile}.tmp`, g.inFile);
    } catch (err) {
      log(`[juegos] no pude escribir los controles: ${err.message}`);
    }
    res.sendStatus(204);
  });

  return {
    router,
    start() {
      try {
        for (const d of [cfgDir, nvramDir]) fs.mkdirSync(d, { recursive: true });
        fs.rmSync(runRoot, { recursive: true, force: true }); // restos de una partida que no se cerró bien
        fs.mkdirSync(runRoot, { recursive: true });
        for (const f of fs.readdirSync(dir)) if (/^\..*\.part$/.test(f)) fs.rmSync(path.join(dir, f), { force: true });
      } catch (err) {
        log(`[juegos] no pude preparar las carpetas: ${err.message}`);
      }
      syncFiles();
      review();
      scanTimer = setInterval(() => {
        const before = signature;
        syncFiles();
        if (signature !== before) review();
      }, SCAN_MS);
      scanTimer.unref();
    },
    stop() {
      if (!stopping) {
        stopping = (async () => {
          stopped = true;
          clearInterval(scanTimer);
          for (const child of reviewChildren) child.kill('SIGKILL');
          if (current) shutdown(current);
          await closing;
        })();
      }
      return stopping;
    },
  };
}

// ---- Helpers

// Recibe el cuerpo en un archivo nuevo. 'ok', 'toolarge', 'aborted', 'busy' (ya existe) o un Error.
// No usa pipeline: si destruyera req se cortaría el socket y el iPad no vería la respuesta.
function receive(req, file, limit) {
  return new Promise((resolve) => {
    const out = fs.createWriteStream(file, { flags: 'wx' });
    let opened = false;
    let bytes = 0;
    let settled = false;
    const settle = (result) => {
      if (settled) return;
      settled = true;
      if (result !== 'ok') {
        out.destroy();
        // Sólo se borra lo que creamos nosotros: con 'busy' el archivo es de otra subida.
        out.once('close', () => opened && fs.rm(file, { force: true }, () => {}));
        req.resume(); // se vacía lo que falte para no dejar la conexión colgada
      }
      resolve(result);
    };
    out.on('open', () => (opened = true));
    out.on('error', (err) => settle(err.code === 'EEXIST' ? 'busy' : err));
    out.on('finish', () => settle('ok'));
    req.on('data', (chunk) => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > limit) return settle('toolarge');
      if (!out.write(chunk)) {
        req.pause();
        out.once('drain', () => req.resume());
      }
    });
    req.on('end', () => !settled && out.end());
    req.on('close', () => !req.complete && settle('aborted'));
  });
}

// Un nombre de archivo de MAME (se guarda en minúsculas) o un ROM de NES con su nombre de siempre
// ("Super Mario Bros. (World).nes"): un nombre simple, sin carpetas ni ocultos.
function uploadName(value) {
  const name = String(value || '').normalize('NFC').trim();
  if (UPLOAD_NAME.test(name)) return name.toLowerCase();
  const simple = name.length <= 120 && name === path.basename(name) && !name.startsWith('.') && !/[\x00-\x1f\\/:]/.test(name);
  return simple && NES_FILE.test(name) ? name : null;
}

// Los primeros 8 bytes de un archivo, como texto ('' si no se puede leer).
function readHead(file) {
  try {
    const fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(8);
    fs.readSync(fd, head, 0, 8, 0);
    fs.closeSync(fd);
    return head.toString('latin1');
  } catch {
    return '';
  }
}

// De `-listxml <id>` sale el juego pedido y también las máquinas que usa: se toma sólo su bloque.
function parseMachine(xml, id) {
  const block = new RegExp(`<machine\\s+name="${id}"([^>]*)>([\\s\\S]*?)</machine>`).exec(xml);
  if (!block) return null;
  const [, attrs, body] = block;
  const text = (tag) => {
    const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(body);
    return m ? decodeEntities(m[1]).trim() : null;
  };
  const display = /<display\b[^>]*>/.exec(body);
  const displayAttrs = display ? attributes(display[0]) : {};
  const controls = [...body.matchAll(/<control\b[^>]*>/g)].map((m) => attributes(m[0])).filter((c) => c.player === '1');
  const joy = controls.find((c) => c.type === 'joy');
  const refresh = Number(displayAttrs.refresh);
  const machine = attributes(`<machine ${attrs}>`);
  return {
    title: text('description'),
    year: text('year'),
    manufacturer: text('manufacturer'),
    romof: machine.romof || null,
    support: machine.isdevice === 'yes' || machine.isbios === 'yes' || machine.runnable === 'no',
    rotate: Number(displayAttrs.rotate) || 0,
    refresh: refresh > 0 ? refresh : 60,
    controls,
    ways: joy ? parseInt(joy.ways, 10) || 8 : 0,
    buttons: Math.min(2, Math.max(0, ...controls.map((c) => parseInt(c.buttons, 10) || 0))),
  };
}

function attributes(tag) {
  const found = {};
  for (const m of tag.matchAll(/([\w:-]+)="([^"]*)"/g)) found[m[1]] = decodeEntities(m[2]);
  return found;
}

function decodeEntities(text) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  return text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (all, code) => {
    if (code[0] !== '#') return named[code.toLowerCase()];
    const point = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
    return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : all;
  });
}

// El tamaño que sale: el nativo del juego (el iPad lo agranda; escalar acá sólo suma bytes), salvo
// que sus píxeles estén lejos de la proporción del monitor (4:3) o sea enorme, como los circuitos
// simulados (Pong: 1552x240). Ahí, 4:3 con su alto.
function outputSize(w, h) {
  if (Math.abs(w / h / (4 / 3) - 1) < 0.1 && w <= 512 && h <= 512) return { w, h };
  const height = Math.min(h, 384);
  return { w: Math.round((height * 4) / 3 / 2) * 2, h: height };
}

// Separa los PNG de la salida de ffmpeg recorriendo sus chunks (largo, tipo, datos, CRC) hasta IEND.
function splitPng(stream, onPng) {
  let buf = Buffer.alloc(0);
  stream.on('data', (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    for (;;) {
      const start = buf.indexOf(PNG_SIGNATURE);
      if (start < 0) {
        buf = Buffer.alloc(0);
        return;
      }
      let i = start + PNG_SIGNATURE.length;
      let end = -1;
      while (i + 8 <= buf.length) {
        const type = buf.toString('latin1', i + 4, i + 8);
        i += 12 + buf.readUInt32BE(i);
        if (type === 'IEND') {
          end = i;
          break;
        }
      }
      if (end < 0 || end > buf.length) {
        buf = buf.subarray(start);
        if (buf.length > 8 * 1024 * 1024) buf = Buffer.alloc(0); // basura: ffmpeg no manda PNG así de grandes
        return;
      }
      onPng(Buffer.from(buf.subarray(start, end)));
      buf = buf.subarray(end);
    }
  });
}

// Cada parte en un solo write: así no se mezclan ni se parten en dos paquetes.
function frameOf(png) {
  return Buffer.concat([Buffer.from(`--frame\r\nContent-Type: image/png\r\nContent-Length: ${png.length}\r\n\r\n`), png, Buffer.from('\r\n')]);
}

function inputLine(keys) {
  return KEYS.map((k) => `${k}=${keys[k]}`).join(' ') + '\n';
}

// Se cumple cuando el proceso salió (o ni siquiera pudo arrancar).
function exitOf(child, onError, onExit) {
  return new Promise((resolve) => {
    child.once('error', (err) => {
      onError(err);
      onExit();
      resolve();
    });
    // 'close' y no 'exit': así ya llegó todo el stderr, que es lo que explica por qué se cayó.
    child.once('close', () => {
      onExit();
      resolve();
    });
  });
}

function exitedWithin(exit, ms) {
  let timer;
  return Promise.race([exit.then(() => true), new Promise((resolve) => (timer = setTimeout(() => resolve(false), ms)))]).finally(() => clearTimeout(timer));
}

function mameReason(g) {
  return lastLine(g.mameErr) || (g.spawnError && g.spawnError.message) || 'MAME se cerró sin decir por qué';
}

function lastLine(text) {
  return text.split('\n').map((l) => l.trim()).filter(Boolean).pop() || '';
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function freeBytes(dir) {
  try {
    const stats = fs.statfsSync(dir);
    return stats.bavail * stats.bsize;
  } catch {
    return 0;
  }
}

module.exports = { createArcade, parseMachine };
