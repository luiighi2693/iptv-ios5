'use strict';
// Puente: mantiene el enlace vigente del canal elegido, lo expone por /api/clip, sirve el
// stream al iPad por HTTP plano (/live, o /tv si se transcodifica), el catálogo de canales
// para el menú (/api/channels) y la web app.

try {
  process.loadEnvFile();
} catch {
  // sin .env: se usan las variables del entorno
}

const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { createHlsProxy, FORWARD_HEADERS, PLAYLIST_TYPE } = require('./lib/hls-proxy');
const { createTranscoder } = require('./lib/transcoder');
const { createCatalog, createSource, channelFromUrl } = require('./lib/channels');
const { createEpg } = require('./lib/epg');
const { fetchPlutoTimelines } = require('./lib/pluto');
const { audioIndex, languageSummary, normalizeLang } = require('./lib/audio-langs');
const { createLangDetector, createHearing } = require('./lib/langid');
const { createYouTube } = require('./lib/youtube');
const { createMovies } = require('./lib/movies');
const { createArcade } = require('./lib/arcade');
const { readConfig, startRefresher } = require('./scraper');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const CLIP_SECRET = process.env.CLIP_SECRET || '';
const TRANSCODE = process.env.TRANSCODE === '1';
const TRANSCODE_REMOTE = (process.env.TRANSCODE_REMOTE || '')
  .split(',')
  .map((h) => h.trim())
  .filter(Boolean);
const TRANSCODE_REMOTE_PORT = Number(process.env.TRANSCODE_REMOTE_PORT) || 13000;
const TRANSCODE_REMOTE_FFMPEG = (process.env.TRANSCODE_REMOTE_FFMPEG || '').trim() || 'ffmpeg';
const CHANNELS = process.env.SCRAPER !== '0';
const YOUTUBE = process.env.YOUTUBE !== '0';
const LANGID = process.env.LANGID !== '0';
const MOVIES_DIR = process.env.MOVIES === '0' ? null : process.env.MOVIES_DIR || path.join(__dirname, 'peliculas');
// Juegos: experimento apagado por defecto (con internet de por medio, el retraso no deja jugar).
const ARCADE = process.env.ARCADE === '1';
const ROMS_DIR = process.env.ROMS_DIR || path.join(__dirname, 'juegos');
const TARGET_URL = process.env.TARGET_URL || '';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const CLIP_FILE = path.join(DATA_DIR, 'clip.json');
const CHANNEL_FILE = path.join(DATA_DIR, 'channel.json');
const CATALOG_FILE = path.join(DATA_DIR, 'catalog.json');
const HEALTH_FILE = path.join(DATA_DIR, 'health.json');
const HEARD_FILE = path.join(DATA_DIR, 'heard.json');
const ACCESS_KEY_FILE = path.join(DATA_DIR, 'access-key.txt');
// Todo vive bajo /<clave>/: sin la clave no hay página, ni API, ni video.
const ACCESS_KEY = accessKey();
const BASE = ACCESS_KEY ? `/${ACCESS_KEY}` : '';
const PLAY_PATH = TRANSCODE ? '/tv/index.m3u8' : '/live/index.m3u8';
// Validaciones a mano por minuto: cada una abre conexiones contra la fuente.
const VALIDATE_PER_MINUTE = 20;
// Fuentes del menú: "pluto" (su API) y URLs de listas M3U, separadas por coma.
const PROVIDERS = (process.env.PROVIDERS ?? legacyProviders())
  .split(',')
  .map((p) => p.trim())
  .filter(Boolean);
const M3U_URLS = PROVIDERS.filter((p) => /^https?:\/\//i.test(p));
const M3U_ALLOW = process.env.M3U_ALLOW ? new RegExp(process.env.M3U_ALLOW, 'i') : null;
const AUDIO_LANG = process.env.AUDIO_LANG || 'es';
// ~/.local/bin primero: whisper.cpp se compila solo con CMake (Homebrew arrastra LLVM y Rust).
const WHISPER_BINS = [path.join(os.homedir(), '.local/bin/whisper-cli'), '/usr/local/bin/whisper-cli', '/opt/homebrew/bin/whisper-cli'];
const WHISPER_PATH = process.env.WHISPER_PATH
  ? process.env.WHISPER_PATH.replace(/^~(?=\/|$)/, os.homedir())
  : WHISPER_BINS.find((p) => fs.existsSync(p)) || '';
const WHISPER_MODEL = process.env.WHISPER_MODEL
  ? process.env.WHISPER_MODEL.replace(/^~(?=\/|$)/, os.homedir())
  : path.join(os.homedir(), '.local/share/whisper/ggml-base.bin');
const EPG_GRABBER_DIR = process.env.EPG_GRABBER_DIR ?? path.join(os.homedir(), '.local/share/iptv-org-epg');
const EPG_GRABBER_TIMEOUT_MS = 30 * 60 * 1000;

// Antes de PROVIDERS se configuraban por separado: PLUTO_CATALOG y M3U_URLS.
function legacyProviders() {
  const lists = process.env.M3U_URLS ?? 'https://iptv-org.github.io/iptv/languages/spa.m3u';
  return [process.env.PLUTO_CATALOG === '0' ? '' : 'pluto', lists].filter(Boolean).join(',');
}

// ACCESS_KEY del .env; si no está, la que se generó en el primer arranque (queda en DATA_DIR
// para que el ícono del iPad siga andando). ACCESS_KEY=off la apaga.
function accessKey() {
  const valid = (key) => /^[\w-]{16,}$/.test(key);
  const given = (process.env.ACCESS_KEY || '').trim();
  if (given === 'off') return '';
  if (given) {
    if (!valid(given)) throw new Error('ACCESS_KEY: usá 16 caracteres o más, sólo letras, números, "-" y "_" (o "off")');
    return given;
  }
  const saved = (readText(ACCESS_KEY_FILE) || '').trim();
  if (valid(saved)) return saved;
  const key = crypto.randomBytes(18).toString('base64url');
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(ACCESS_KEY_FILE, key + '\n', { mode: 0o600 });
  return key;
}

const log = (...args) => console.log(new Date().toISOString().slice(11, 19), ...args);

// ---- Estado: canal elegido y su último enlace (RAM + copia en disco para sobrevivir reinicios)

let clip = readJson(CLIP_FILE);
// La versión es la clave de las cachés del proxy: tiene que crecer siempre, también al
// cambiar de canal, o el proxy podría servir la master del canal anterior.
let clipVersion = clip ? clip.version : 0;
let channel = null;
let refresher = null;

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function readJson(file) {
  try {
    return JSON.parse(readText(file));
  } catch {
    return null;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFile(file, JSON.stringify(value, null, 2), (err) => err && log('[store] no pude guardar:', err.message));
}

function setClip(input, channelId = null) {
  const url = String(input.url || '').trim();
  if (!/^https?:\/\//i.test(url)) throw new Error('url inválida: tiene que empezar con http:// o https://');

  const given = Object.fromEntries(Object.entries(input.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
  const headers = {};
  for (const name of FORWARD_HEADERS) if (given[name]) headers[name] = String(given[name]);

  clip = { url, headers, channelId, updatedAt: Date.now(), version: ++clipVersion };
  writeJson(CLIP_FILE, clip);
  log(`[store] enlace actualizado (v${clip.version}) → ${new URL(url).host}`);
  if (transcoder) transcoder.kick();
}

function clipAgeSeconds() {
  return Math.round((Date.now() - clip.updatedAt) / 1000);
}

function selectChannel(next, reason) {
  if (refresher) refresher.stop();
  channel = next;
  writeJson(CHANNEL_FILE, { channel, targetUrl: TARGET_URL || null });
  log(`[canal] ${channel.name} (${reason})`);

  // Sin señal hasta que llegue el enlace del canal nuevo: el proxy responde 503 y /tv espera.
  if (clip && clip.channelId !== channel.id) {
    clip = null;
    if (transcoder) transcoder.reset();
  }

  const config = readConfig();
  refresher = startRefresher({
    capture: createSource(next, log),
    onClip: (found) => channel === next && setClip(found, next.id),
    log,
    refreshMs: config.refreshMs,
    retryMs: config.retryMs,
    minForcedGapMs: config.minForcedGapMs,
  });
}

// Si cambiaste TARGET_URL en el .env, manda el .env; si no, sigue el último canal elegido.
function initialChannel() {
  const target = TARGET_URL ? channelFromUrl(TARGET_URL) : null;
  const saved = readJson(CHANNEL_FILE);
  if (target && (!saved || saved.targetUrl !== TARGET_URL)) return target;
  return (saved && saved.channel) || target;
}

// ---- Servicios

const transcoder = TRANSCODE
  ? createTranscoder({
      // Primero sólo la playlist de la variante: en casi todos los canales trae el audio muxeado,
      // y con dos playlists ffmpeg se desincroniza en los cortes y pierde la ventana en vivo
      // (25 s). La master, con la pista de audio aparte, sólo si la variante viene sin audio.
      input: `http://127.0.0.1:${PORT}${BASE}/live/media.m3u8`,
      audioInput: `http://127.0.0.1:${PORT}${BASE}/live/index.m3u8`,
      outDir: path.join(os.tmpdir(), 'iptv-ipad-hls'),
      height: Number(process.env.TRANSCODE_HEIGHT) || 480,
      videoKbps: Number(process.env.TRANSCODE_KBPS) || 1200,
      ffmpegPath: process.env.FFMPEG_PATH || 'ffmpeg',
      remote: TRANSCODE_REMOTE.length
        ? {
            hosts: TRANSCODE_REMOTE,
            forward: `127.0.0.1:${TRANSCODE_REMOTE_PORT}:127.0.0.1:${PORT}`,
            uploadUrl: `http://127.0.0.1:${TRANSCODE_REMOTE_PORT}${BASE}/tv-in`,
            input: `http://127.0.0.1:${TRANSCODE_REMOTE_PORT}${BASE}/live/media.m3u8`,
            audioInput: `http://127.0.0.1:${TRANSCODE_REMOTE_PORT}${BASE}/live/index.m3u8`,
            command: TRANSCODE_REMOTE_FFMPEG,
          }
        : null,
      hasInput: () => Boolean(clip),
      audioTrack: (separate) => {
        const a = catalog && channel ? catalog.audioOf(channel.id) : null;
        return audioIndex(a && (separate ? a.renditions : a.audio), AUDIO_LANG);
      },
      log,
    })
  : null;

const EPG_REFRESH_MS = 6 * 3600 * 1000;
let activeGrabber = null;

function createEpgGrabber(dir) {
  if (!dir) return undefined;
  if (!fs.existsSync(path.join(dir, 'scripts/commands/epg/grab.ts'))) {
    log(`[epg] sin grabber de iptv-org en ${dir}: sólo Pluto e i.mjh.nz`);
    return undefined;
  }
  return (channelsFile, outputFile) => new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/nice', [
      '-n', '15',
      process.execPath,
      '-r', '@swc-node/register',
      'scripts/commands/epg/grab.ts',
      `--channels=${path.resolve(channelsFile)}`,
      `--output=${path.resolve(outputFile)}`,
      '--days=2',
      '--maxConnections=5',
    ], {
      cwd: dir,
      // stdout se ignora para no llenar el buffer del pipe con el progreso del grabber.
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    activeGrabber = child;

    const tail = [];
    let stderrBuf = '';
    let timedOut = false;
    let settled = false;

    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (activeGrabber === child) activeGrabber = null;
      if (err) reject(err);
      else resolve();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, EPG_GRABBER_TIMEOUT_MS);
    timer.unref();

    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
      const lines = stderrBuf.split(/\r?\n/);
      stderrBuf = lines.pop();
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed) {
          tail.push(trimmed);
          if (tail.length > 10) tail.shift();
        }
      }
    });

    child.on('error', (err) => finish(err));

    child.on('close', (code, signal) => {
      const last = stderrBuf.trim();
      if (last) {
        tail.push(last);
        if (tail.length > 10) tail.shift();
      }
      if (code === 0) return finish();
      const detail = tail.slice(-5).join(' | ');
      if (timedOut) {
        return finish(new Error(`timeout tras 30 min${detail ? `: ${detail}` : ''}`));
      }
      const reason = signal ? `señal ${signal}` : `código ${code}`;
      finish(new Error(detail ? `${reason}: ${detail}` : reason));
    });
  });
}

const epgGrabber = CHANNELS ? createEpgGrabber(EPG_GRABBER_DIR) : undefined;
const epg = CHANNELS
  ? createEpg({
      dataDir: DATA_DIR,
      plutoGuide: (id) => fetchPlutoTimelines(id),
      ...(epgGrabber ? { runGrabber: epgGrabber } : {}),
      log,
    })
  : null;
let epgRefreshing = null;
let epgCatalogAt = 0;
let epgTimer = null;

function refreshEpg() {
  if (!epg || !catalog || epgRefreshing) return;
  epgRefreshing = epg.refresh(catalog.channels()).finally(() => {
    epgRefreshing = null;
  });
}

let hearing = null;

const catalog = CHANNELS
  ? createCatalog({
      file: CATALOG_FILE,
      healthFile: HEALTH_FILE,
      targetUrl: TARGET_URL,
      m3uUrls: M3U_URLS,
      m3uAllow: M3U_ALLOW,
      pluto: PROVIDERS.includes('pluto'),
      plutoCategories: process.env.PLUTO_CATEGORIES ? new RegExp(process.env.PLUTO_CATEGORIES, 'i') : null,
      audioLang: AUDIO_LANG,
      hasGuide: (ch) => Boolean(epg && epg.has(ch)),
      heardLanguage: (id) => (hearing ? hearing.languageOf(id) : ''),
      log,
      onBuilt() {
        const fresh = channel && catalog.get(channel.id);
        if (fresh && fresh.name !== channel.name) {
          channel.name = fresh.name; // el de TARGET_URL arranca con el slug como nombre
          writeJson(CHANNEL_FILE, { channel, targetUrl: TARGET_URL || null });
        }
        if (!channel && catalog.first()) selectChannel(catalog.first(), 'primer canal del catálogo');
        // onBuilt corre también tras cada tanda del validador; refrescamos sólo al rearmar el catálogo.
        if (catalog.updatedAt && catalog.updatedAt !== epgCatalogAt) {
          epgCatalogAt = catalog.updatedAt;
          refreshEpg();
        }
      },
    })
  : null;

if (catalog && LANGID) {
  if (!WHISPER_PATH || !fs.existsSync(WHISPER_PATH) || !fs.existsSync(WHISPER_MODEL)) {
    log('[idioma] sin whisper.cpp o sin modelo: no se detecta de oído');
  } else {
    const detector = createLangDetector({
      ffmpegPath: process.env.FFMPEG_PATH || 'ffmpeg',
      whisperPath: WHISPER_PATH,
      modelPath: WHISPER_MODEL,
      log,
    });
    hearing = createHearing({
      file: HEARD_FILE,
      candidates() {
        const m3u = [];
        const pluto = [];
        const seen = new Set();
        for (const group of catalog.groups()) {
          for (const [id, , status] of group.channels) {
            if (status !== 'ok' || id.startsWith('page:') || seen.has(id)) continue;
            seen.add(id);
            const ch = catalog.get(id);
            if (!ch || !ch.source || ch.source.type === 'page') continue;
            const audio = catalog.audioOf(id);
            const streamLangs = languageSummary(audio && audio.audio, audio && audio.renditions, AUDIO_LANG);
            if (streamLangs !== '' && streamLangs !== 'und') continue;
            if (ch.source.type === 'm3u') m3u.push(ch);
            else if (ch.source.type === 'pluto') pluto.push(ch);
          }
        }
        return [...m3u, ...pluto];
      },
      sourceOf: async (ch) => {
        const { source } = ch;
        if (source.type === 'm3u') return { url: source.url, headers: source.headers || {} };
        if (source.type === 'pluto') return await createSource(ch, log)();
        throw new Error(`fuente no soportada: ${source.type}`);
      },
      detect: (source) => detector.detect(source),
      accept: new Set(['spa', 'eng', 'por', 'fra', 'ita', 'deu', 'cat', normalizeLang(AUDIO_LANG)]),
      log,
    });
  }
}

const app = express();
app.disable('x-powered-by');

// Registro de accesos remotos: cada dispositivo nuevo y cada pedido fallido. Los pedidos
// locales (ffmpeg) y los exitosos (segmentos, sondeos) no se registran para no inundar el log.
const seenClients = new Set();
app.use((req, res, next) => {
  // Se lee al entrar: en 'finish' el socket puede estar ya desconectado y remoteAddress vacío.
  const ip = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  if (ip === '127.0.0.1' || ip === '::1') return next();
  res.on('finish', () => {
    if (!seenClients.has(ip)) {
      seenClients.add(ip);
      log(`[acceso] dispositivo nuevo ${ip} · ${req.get('user-agent') || 'sin user-agent'}`);
    }
    if (res.statusCode >= 400) log(`[acceso] ${ip} ${req.method} ${req.originalUrl.slice(0, 80)} → ${res.statusCode}`);
  });
  next();
});

// Sin la clave, 404 a todo (no 401: que no se note que acá hay algo). Con la clave, el resto
// de las rutas la ven ya recortada, y la página usa rutas relativas.
if (BASE) {
  app.use((req, res, next) => {
    if (req.path === BASE) return res.redirect(`${BASE}/`);
    if (!req.path.startsWith(`${BASE}/`)) return res.sendStatus(404);
    req.url = req.url.slice(BASE.length);
    next();
  });
}

function playUrl(req) {
  return `http://${req.get('host') || `localhost:${PORT}`}${BASE}${PLAY_PATH}`;
}

const validations = [];

function validateAllowed() {
  const now = Date.now();
  while (validations.length && now - validations[0] > 60000) validations.shift();
  if (validations.length >= VALIDATE_PER_MINUTE) return false;
  validations.push(now);
  return true;
}

app.post('/api/clip', express.json({ limit: '64kb' }), express.text({ limit: '64kb' }), (req, res) => {
  if (CLIP_SECRET && req.get('x-clip-secret') !== CLIP_SECRET) return res.sendStatus(401);
  const body = typeof req.body === 'string' ? { url: req.body } : req.body || {};
  try {
    setClip(body);
    res.sendStatus(204);
  } catch (err) {
    res.status(400).type('text').send(err.message);
  }
});

// Devuelve el enlace que el iPad tiene que abrir. Es siempre el mismo (el proxy local);
// X-Clip-Age dice hace cuántos segundos se renovó el token detrás y X-Channel, qué canal es
// (URI-encoded: los headers no admiten acentos).
app.get('/api/clip', (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (channel) res.set('X-Channel', encodeURIComponent(channel.name));
  if (!clip) return res.sendStatus(204);
  res.set('X-Clip-Age', String(clipAgeSeconds()));
  res.type('text').send(playUrl(req));
});

app.get('/api/channels', (req, res) => {
  res.set('Cache-Control', 'no-store').json({
    active: channel ? channel.id : null,
    play: playUrl(req),
    groups: catalog ? catalog.groups() : [],
  });
});

app.post('/api/channel', express.json({ limit: '4kb' }), express.text({ limit: '4kb' }), (req, res) => {
  if (!catalog) return res.status(404).type('text').send('el menú de canales está apagado (SCRAPER=0)');
  const id = String((typeof req.body === 'string' ? req.body : (req.body || {}).id) || '').trim();
  const next = catalog.get(id) || (channel && channel.id === id ? channel : null);
  if (!next) return res.status(404).type('text').send('canal desconocido');
  if (!channel || channel.id !== next.id) selectChannel(next, 'elegido en el menú');
  res.sendStatus(204);
});

// Valida un canal en el momento (botón del menú): { id, status: 'ok' | 'dead' }.
app.post('/api/validate', express.json({ limit: '4kb' }), express.text({ limit: '4kb' }), async (req, res) => {
  if (!catalog) return res.status(404).type('text').send('el menú de canales está apagado (SCRAPER=0)');
  if (!validateAllowed()) return res.status(429).type('text').send(`más de ${VALIDATE_PER_MINUTE} validaciones por minuto: esperá un poco`);
  const id = String((typeof req.body === 'string' ? req.body : (req.body || {}).id) || '').trim();
  const status = await catalog.validate(id);
  if (!status) return res.status(404).type('text').send('canal desconocido o que no se puede validar');
  res.set('Cache-Control', 'no-store').json({ id, status });
});

app.get('/api/guide', async (req, res) => {
  if (!catalog || !epg) return res.status(404).type('text').send('el menú de canales está apagado (SCRAPER=0)');
  const id = typeof req.query.id === 'string' ? req.query.id.trim() : '';
  const ch = catalog.get(id);
  if (!ch) return res.status(404).type('text').send('canal desconocido');
  const programmes = await epg.programmes(ch);
  if (!programmes.length) return res.status(404).type('text').send('sin programación para este canal');
  res.set('Cache-Control', 'no-store').json({ id: ch.id, name: ch.name, programmes });
});

app.get('/api/status', (req, res) => {
  res.set('Cache-Control', 'no-store').json({
    mode: TRANSCODE ? 'transcode' : 'proxy',
    channel: channel ? { id: channel.id, name: channel.name } : null,
    catalog: catalog ? { channels: catalog.size, updatedAt: catalog.updatedAt, pending: catalog.pending } : null,
    hasClip: Boolean(clip),
    version: clip ? clip.version : 0,
    ageSeconds: clip ? clipAgeSeconds() : null,
    upstreamHost: clip ? new URL(clip.url).host : null,
    transcoding: transcoder ? transcoder.running : false,
    youtube: YOUTUBE,
  });
});

app.use(
  '/live',
  createHlsProxy({
    getClip: () => clip,
    onAuthError: (reason) => refresher && refresher.refreshNow(reason),
    maxHeight: Number(process.env.MAX_HEIGHT) || 720,
    maxBandwidth: Number(process.env.MAX_BANDWIDTH) || 4000000,
    transcoding: TRANSCODE,
    log,
  })
);

if (YOUTUBE) {
  const youtube = createYouTube({
    ytdlpPath: process.env.YTDLP_PATH || 'yt-dlp',
    ffmpegPath: process.env.FFMPEG_PATH || 'ffmpeg',
    maxHeight: Number(process.env.YT_MAX_HEIGHT) || 480,
    lang: process.env.YT_LANG ?? 'es',
    log,
  });
  app.use('/yt', youtube.router);
}

const movies = MOVIES_DIR
  ? createMovies({
      dir: MOVIES_DIR,
      dataDir: DATA_DIR,
      ffmpegPath: process.env.FFMPEG_PATH || 'ffmpeg',
      maxHeight: Number(process.env.MOVIES_HEIGHT) || 480,
      log,
    })
  : null;
if (movies) app.use('/movies', movies.router);

const arcade = ARCADE
  ? createArcade({
      dir: ROMS_DIR,
      dataDir: DATA_DIR,
      mamePath: process.env.MAME_PATH || 'mame',
      ffmpegPath: process.env.FFMPEG_PATH || 'ffmpeg',
      fps: Number(process.env.ARCADE_FPS) || 30,
      idleMs: Number(process.env.ARCADE_IDLE_MS) || 60000,
      log,
    })
  : null;
if (arcade) app.use('/arcade', arcade.router);

if (transcoder) {
  if (TRANSCODE_REMOTE.length) {
    // El worker sube la salida HLS por el túnel -R: sólo entra desde loopback.
    app.all('/tv-in/:run/:file', (req, res) => {
      const ip = req.socket.remoteAddress || '';
      if (ip !== '127.0.0.1' && ip !== '::1' && ip !== '::ffff:127.0.0.1') {
        req.resume();
        return res.sendStatus(404);
      }
      transcoder.receive(req, res, req.params.run, req.params.file);
    });
  }

  app.get('/tv/:file', async (req, res) => {
    const { file } = req.params;
    if (!/^[\w-]+\.(m3u8|ts)$/.test(file)) return res.sendStatus(404);

    // Tras un cambio de canal, waitReady también espera a que llegue el enlace nuevo.
    transcoder.touch();
    const isPlaylist = file.endsWith('.m3u8');
    if (isPlaylist && !(await transcoder.waitReady())) {
      return res.status(503).type('text').send(clip ? 'El transcodificador no arrancó a tiempo' : 'Sin señal');
    }
    res.set({
      'Content-Type': isPlaylist ? PLAYLIST_TYPE : 'video/mp2t',
      'Cache-Control': isPlaylist ? 'no-cache, no-store' : 'max-age=60',
    });
    res.sendFile(file, { root: transcoder.outDir }, (err) => err && !res.headersSent && res.sendStatus(404));
  });
}

app.use(
  express.static(path.join(__dirname, 'public'), {
    setHeaders: (res, file) => file.endsWith('.html') && res.setHeader('Cache-Control', 'no-cache'),
  })
);

const server = app.listen(PORT, HOST, () => {
  const mode = !TRANSCODE
    ? 'proxy'
    : TRANSCODE_REMOTE.length
      ? `transcodificación en ${TRANSCODE_REMOTE.join(', ')}; respaldo: este servidor`
      : 'transcodificación';
  log(`Puente escuchando en ${HOST}:${PORT} (modo ${mode})`);
  for (const ip of lanAddresses()) log(`  → En el iPad abrí: http://${ip}:${PORT}${BASE}/`);
  if (!BASE) log('AVISO: ACCESS_KEY=off: cualquiera que llegue a este puerto ve y maneja todo.');
  else if (!process.env.ACCESS_KEY) log(`  (clave generada y guardada en ${ACCESS_KEY_FILE}; para elegir otra, ACCESS_KEY en el .env)`);
  if (movies) {
    log(`[películas] carpeta: ${MOVIES_DIR}`);
    movies.start();
  }
  if (arcade) {
    log(`[juegos] carpeta: ${ROMS_DIR}`);
    try {
      fs.mkdirSync(ROMS_DIR, { recursive: true });
    } catch (err) {
      log(`[juegos] no pude crear ${ROMS_DIR}: ${err.message}`);
    }
    arcade.start();
  }

  if (!catalog) return log('Capturador apagado (SCRAPER=0): mandá enlaces a POST /api/clip');
  const unknown = PROVIDERS.filter((p) => p !== 'pluto' && !M3U_URLS.includes(p));
  log(`[catálogo] proveedores: ${PROVIDERS.filter((p) => !unknown.includes(p)).join(', ') || 'ninguno'} · filtro M3U_ALLOW: ${M3U_ALLOW ? M3U_ALLOW.source : 'ninguno'}`);
  if (unknown.length) log(`[catálogo] ignoro proveedores que no entiendo: ${unknown.join(', ')} (usá "pluto" o la URL de una lista M3U)`);
  const first = initialChannel();
  if (first) selectChannel(first, 'inicio');
  catalog.start();
  if (hearing) hearing.start();
  epgTimer = setInterval(refreshEpg, EPG_REFRESH_MS);
});

// 65 s y no los 5 de Node: con TRANSCODE_REMOTE, el ffmpeg del worker sube por una conexión que
// queda quieta mientras espera la próxima ráfaga de la fuente (segmentos de 6 s o más). Si el
// servidor la cierra, la próxima subida muere con "Broken pipe" y ffmpeg se reinicia.
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

function lanAddresses() {
  return Object.values(os.networkInterfaces())
    .flat()
    .filter((a) => a && a.family === 'IPv4' && !a.internal)
    .map((a) => a.address);
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    log('Cerrando…');
    const transcoding = transcoder ? transcoder.stop() : null;
    if (catalog) catalog.stop();
    if (hearing) hearing.stop();
    if (epgTimer) clearInterval(epgTimer);
    if (activeGrabber) activeGrabber.kill('SIGKILL');
    if (movies) movies.stop();
    const arcadeStopping = arcade ? arcade.stop() : null;
    if (refresher) await refresher.stop();
    await transcoding;
    await arcadeStopping;
    process.exit(0);
  });
}
