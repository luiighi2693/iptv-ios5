'use strict';
// YouTube para el iPad 1. yt-dlp busca y resuelve los videos, y el iPad abre /yt/<id>/play, que
// redirige al primer camino que funcione hoy (YouTube va cerrando formatos, ver issue #12482 de
// yt-dlp):
// 1. MP4 progresivo de 360p (formato 18: H.264 Baseline + AAC, el que YouTube les daba a los
//    iPhone viejos), reenviado tal cual con los rangos que pida el iPad para adelantar.
// 2. El HLS que YouTube arma para iOS (video H.264 Main en TS y audio AAC empaquetado, en dos
//    playlists con los mismos cortes). Como no está claro que iOS 5 soporte el audio en pista
//    aparte (EXT-X-MEDIA), cada segmento se arma acá juntando los dos con ffmpeg -c copy.

const { execFile, spawn } = require('child_process');
const https = require('https');
const { pipeline } = require('stream');
const express = require('express');

const ID = /^[\w-]{11}$/;
const CHANNEL_ID = /^UC[\w-]{22}$/;
const SEARCH_RESULTS = 20;
const SEARCH_TTL_MS = 10 * 60 * 1000;
const CATEGORY_TTL_MS = 3 * 3600 * 1000;
const CHANNEL_TTL_MS = 30 * 60 * 1000;
const MAX_AVATARS = 500;
const MAX_QUERY = 100;
const RESOLVE_TIMEOUT_MS = 60000;
const UPSTREAM_TIMEOUT_MS = 20000;
const EXPIRY_MARGIN_MS = 30 * 60 * 1000; // los enlaces de googlevideo duran unas 6 h
const FAILURE_TTL_MS = 60000; // un video que no se pudo resolver no se reintenta en cada recarga del iPad
const MAX_VIDEOS = 20; // videos resueltos en memoria
const MAX_SEGMENTS = 8; // segmentos ya armados, por si el iPad los vuelve a pedir
const UPDATE_EVERY_MS = 24 * 3600 * 1000; // YouTube cambia seguido y yt-dlp viejo deja de andar
const ID3_TIMESTAMP = Buffer.from('com.apple.streaming.transportStreamTimestamp\0');

const CATEGORIES = [
  ['destacados', 'Destacados', null],
  ['noticias', 'Noticias', 'noticias de hoy'],
  ['documentales', 'Documentales', 'documental completo en español'],
  ['musica', 'Música', 'música en español'],
  ['deportes', 'Deportes', 'resumen deportes'],
  ['cocina', 'Cocina', 'recetas de cocina'],
  ['infantil', 'Infantil', 'dibujos animados para niños'],
];
const CATEGORY_LIST = CATEGORIES.map(([key, name]) => [key, name]);

function createYouTube({
  ytdlpPath = 'yt-dlp',
  ffmpegPath = 'ffmpeg',
  maxHeight = 480,
  lang = 'es',
  log = console.log,
  fetchImage = (url) => fetchBuffer(url, {}),
  prewarmMs = 15000,
  now = Date.now,
}) {
  const searches = new Map(); // "v:texto" o "c:texto" → { at, items }
  const categories = new Map(); // clave → { at, promise }
  const channels = new Map(); // channelId → { at, promise }
  const avatars = new Map(); // channelId → url https del avatar
  const videos = new Map(); // id → { promise, expiresAt }
  const segments = new Map(); // "id/n" → TS ya armado
  let missing = false;

  function rememberAvatar(id, url) {
    if (!url || !CHANNEL_ID.test(id)) return;
    const full = url.startsWith('//') ? `https:${url}` : url;
    // Sólo los servidores de imágenes de YouTube: el proxy de avatares no pide cualquier URL.
    if (!/^https:\/\/[\w.-]+\.(googleusercontent|ggpht)\.com\//.test(full)) return;
    avatars.delete(id);
    avatars.set(id, full);
    if (avatars.size > MAX_AVATARS) avatars.delete(avatars.keys().next().value);
  }

  function ytdlp(args, timeout) {
    return new Promise((resolve, reject) => {
      // Node resuelve los desafíos JS de YouTube; sin runtime, yt-dlp no consigue los formatos.
      // Con lang, YouTube no le traduce los títulos al idioma del país del servidor (EE. UU.)
      // y marca como "default" el doblaje a ese idioma.
      const all = ['--js-runtimes', `node:${process.execPath}`, '--no-warnings', ...(lang ? ['--extractor-args', `youtube:lang=${lang}`] : []), ...args];
      execFile(ytdlpPath, all, { timeout, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err && err.code === 'ENOENT') {
          if (!missing) log(`[youtube] no encontré "${ytdlpPath}": instalalo o definí YTDLP_PATH`);
          missing = true;
          return reject(new Error('falta yt-dlp en el servidor'));
        }
        if (err) return reject(new Error(lastLine(stderr) || err.message));
        resolve(stdout);
      });
    });
  }

  async function fetchVideos(text) {
    const found = JSON.parse(await ytdlp(['--flat-playlist', '-J', '--', `ytsearch${SEARCH_RESULTS}:${text}`], RESOLVE_TIMEOUT_MS));
    // Sin duración son transmisiones en vivo: su playlist cambia todo el tiempo y acá no van.
    return (found.entries || [])
      .filter((e) => ID.test(e.id || '') && e.duration > 0)
      .map((e) => [e.id, e.title || '', e.channel || e.uploader || '', Math.round(e.duration), CHANNEL_ID.test(e.channel_id || '') ? e.channel_id : '']);
  }

  async function search(text) {
    const key = `v:${text}`;
    const cached = searches.get(key);
    if (cached && Date.now() - cached.at < SEARCH_TTL_MS) return cached.items;
    const items = await fetchVideos(text);
    searches.delete(key);
    searches.set(key, { at: Date.now(), items });
    if (searches.size > 50) searches.delete(searches.keys().next().value);
    return items;
  }

  async function searchChannels(text) {
    const key = `c:${text}`;
    const cached = searches.get(key);
    if (cached && Date.now() - cached.at < SEARCH_TTL_MS) return cached.items;
    // sp=EgIQAg%253D%253D filtra resultados de YouTube por canales.
    const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(text)}&sp=EgIQAg%253D%253D`;
    const found = JSON.parse(await ytdlp(['--flat-playlist', '-J', '--playlist-end', String(SEARCH_RESULTS), '--', url], RESOLVE_TIMEOUT_MS));
    const items = [];
    for (const e of found.entries || []) {
      if (!CHANNEL_ID.test(e.id || '')) continue;
      const thumb = e.thumbnails && e.thumbnails[0] && e.thumbnails[0].url;
      if (thumb) rememberAvatar(e.id, thumb);
      items.push([e.id, e.title || e.channel || '', e.channel_follower_count || 0]);
    }
    searches.delete(key);
    searches.set(key, { at: Date.now(), items });
    if (searches.size > 50) searches.delete(searches.keys().next().value);
    return items;
  }

  // Vencida, se sirve lo que había y se renueva en segundo plano: nadie espera los ~10 s de
  // yt-dlp salvo la primera vez. Si la renovación falla, sigue lo anterior.
  function categoryItems(key, query) {
    const cached = categories.get(key);
    if (cached && cached.items && now() - cached.at >= CATEGORY_TTL_MS && !cached.refreshing) {
      cached.refreshing = fetchVideos(query)
        .then((items) => categories.set(key, { at: now(), items, promise: Promise.resolve(items) }))
        .catch((err) => log(`[youtube] no pude renovar "${key}": ${err.message}`))
        .finally(() => { cached.refreshing = null; });
    }
    if (cached) return cached.items || cached.promise;
    const entry = { at: now(), promise: fetchVideos(query), items: null, refreshing: null };
    entry.promise.then((items) => { entry.items = items; }, () => categories.get(key) === entry && categories.delete(key));
    categories.set(key, entry);
    return entry.promise;
  }

  async function featured(cat = 'destacados') {
    const entry = CATEGORIES.find(([key]) => key === cat);
    if (!entry) return null;
    if (entry[2]) return categoryItems(entry[0], entry[2]);
    const settled = await Promise.allSettled(CATEGORIES.filter(([, , q]) => q).map(([key, , q]) => categoryItems(key, q)));
    const lists = settled.filter((r) => r.status === 'fulfilled').map((r) => r.value);
    if (!lists.length) {
      const failed = settled.find((r) => r.status === 'rejected');
      if (failed) throw failed.reason;
    }
    return interleave(lists, SEARCH_RESULTS);
  }

  function channelVideos(id) {
    const cached = channels.get(id);
    if (cached && Date.now() - cached.at < CHANNEL_TTL_MS) return cached.promise;
    const promise = (async () => {
      const url = `https://www.youtube.com/channel/${id}/videos`;
      const found = JSON.parse(await ytdlp(['--flat-playlist', '-J', '--playlist-end', String(SEARCH_RESULTS), '--', url], RESOLVE_TIMEOUT_MS));
      const name = found.channel || found.uploader || '';
      const avatar = (found.thumbnails || []).find((t) => t.id === 'avatar_uncropped');
      if (avatar && avatar.url) rememberAvatar(id, avatar.url);
      const items = (found.entries || [])
        .filter((e) => ID.test(e.id || '') && e.duration > 0)
        .map((e) => [e.id, e.title || '', name, Math.round(e.duration), id]);
      return { id, name, items };
    })();
    promise.catch(() => channels.get(id)?.promise === promise && channels.delete(id));
    channels.delete(id);
    channels.set(id, { at: Date.now(), promise });
    if (channels.size > 50) channels.delete(channels.keys().next().value);
    return promise;
  }

  async function resolve(id) {
    // --ignore-no-formats-error: sin eso yt-dlp falla si su selección por defecto no encuentra
    // nada, aunque haya un formato que a nosotros nos sirve.
    const info = JSON.parse(await ytdlp(['-j', '--no-playlist', '--ignore-no-formats-error', '--', `https://www.youtube.com/watch?v=${id}`], RESOLVE_TIMEOUT_MS));
    const expires = (url) => (Number((/expire[/=](\d+)/.exec(url) || [])[1]) * 1000 || Date.now() + 6 * 3600000) - EXPIRY_MARGIN_MS;

    // Hay semanas en que el formato 18 aparece pero googlevideo lo rechaza (403): se prueba un byte.
    const progressive = (info.formats || []).find((f) => f.format_id === '18' && f.url && /^avc1/.test(f.vcodec || '') && /^mp4a/.test(f.acodec || ''));
    if (progressive) {
      const userAgent = (progressive.http_headers || {})['User-Agent'] || 'Mozilla/5.0';
      const status = await probeRange(progressive.url, userAgent).catch(() => 0);
      if (status === 200 || status === 206) {
        log(`[youtube] ${info.title} · MP4 360p (formato 18)`);
        return { title: info.title, mp4: { url: progressive.url, userAgent }, expiresAt: expires(progressive.url) };
      }
      log(`[youtube] ${info.title}: el formato 18 respondió ${status || 'error'}, pruebo con HLS`);
    }

    const hls = (info.formats || []).filter((f) => String(f.protocol).startsWith('m3u8'));
    const video = pickVideo(hls, maxHeight);
    const audio = pickAudio(hls, lang);
    if (!video || !audio) throw new Error('YouTube no ofrece este video en un formato que el iPad lea');

    const headers = { 'user-agent': (video.http_headers || {})['User-Agent'] || 'Mozilla/5.0' };
    const [v, a] = await Promise.all([fetchPlaylist(video.url, headers), fetchPlaylist(audio.url, headers)]);
    if (v.urls.length !== a.urls.length) throw new Error('el video y el audio vienen cortados distinto');
    log(`[youtube] ${info.title} · HLS ${video.height}p (${video.format_id}) + audio ${audio.format_id} (${audio.language || '?'}) · ${v.urls.length} segmentos`);
    return { title: info.title, v, a, headers, expiresAt: expires(video.url) };
  }

  // Un solo yt-dlp por video aunque el iPad pida la playlist y varios segmentos a la vez. Con
  // fresh (enlaces vencidos) también: si otro pedido ya lo renovó hace un rato, sirve ese.
  function getVideo(id, fresh = false) {
    const cached = videos.get(id);
    const usable = cached && (fresh ? Date.now() - cached.createdAt < 60000 : Date.now() < cached.expiresAt);
    if (usable) return cached.promise;
    const entry = { promise: resolve(id), expiresAt: Infinity, createdAt: Date.now() };
    entry.promise.then(
      (video) => (entry.expiresAt = video.expiresAt),
      () => (entry.expiresAt = Date.now() + FAILURE_TTL_MS)
    );
    videos.delete(id);
    videos.set(id, entry);
    if (videos.size > MAX_VIDEOS) videos.delete(videos.keys().next().value);
    return entry.promise;
  }

  // Promesas en el mapa: el segmento que se adelantó y el pedido del iPad comparten el trabajo.
  function segment(id, n) {
    const key = `${id}/${n}`;
    if (!segments.has(key)) {
      const promise = build(id, n);
      promise.catch(() => segments.get(key) === promise && segments.delete(key));
      segments.set(key, promise);
      if (segments.size > MAX_SEGMENTS) segments.delete(segments.keys().next().value);
    }
    return segments.get(key);
  }

  async function build(id, n) {
    let video = await getVideo(id);
    if (!video.v || n >= video.v.urls.length) return null;
    let parts;
    try {
      parts = await Promise.all([fetchBuffer(video.v.urls[n], video.headers), fetchBuffer(video.a.urls[n], video.headers)]);
    } catch (err) {
      if (!err.expired) throw err;
      // Enlaces vencidos o revocados: se resuelve de nuevo (los cortes son los mismos).
      log(`[youtube] ${id}: googlevideo respondió ${err.status}, renuevo los enlaces`);
      video = await getVideo(id, true);
      parts = await Promise.all([fetchBuffer(video.v.urls[n], video.headers), fetchBuffer(video.a.urls[n], video.headers)]);
    }
    const ts = await mux(ffmpegPath, parts[0], parts[1]);
    // Si el anterior está (se mira de corrido), los contadores siguen los suyos. Si no, es un
    // salto: el reproductor descarta todo lo previo y da igual dónde arranquen.
    const previous = n > 0 && segments.get(`${id}/${n - 1}`);
    const before = previous ? await previous.catch(() => null) : null;
    return { ts, counters: continueCounters(ts, before && before.counters) };
  }

  function update() {
    execFile(ytdlpPath, ['-U'], { timeout: 120000 }, (err, stdout, stderr) => {
      if (err && err.code === 'ENOENT') return;
      log(`[youtube] yt-dlp: ${lastLine(stdout) || lastLine(stderr) || (err && err.message)}`);
    });
  }
  setTimeout(update, 10000).unref();
  setInterval(update, UPDATE_EVERY_MS).unref();
  if (prewarmMs != null) {
    setTimeout(() => featured().catch(() => {}), prewarmMs).unref();
    // Y apenas vencen, se renuevan solas aunque nadie entre: el contenido no queda viejo.
    setInterval(() => featured().catch(() => {}), CATEGORY_TTL_MS + 60000).unref();
  }

  const router = express.Router();
  const fail = (res, err) => !res.headersSent && res.status(502).type('text').send(err.message);

  router.get('/featured', async (req, res) => {
    const cat = String(req.query.cat || 'destacados').trim() || 'destacados';
    if (!CATEGORIES.some(([key]) => key === cat)) return res.sendStatus(404);
    try {
      res.set('Cache-Control', 'no-store').json({ cat, categories: CATEGORY_LIST, items: await featured(cat) });
    } catch (err) {
      log(`[youtube] destacados (${cat}): ${err.message}`);
      fail(res, err);
    }
  });

  router.get('/search', async (req, res) => {
    const text = String(req.query.q || '').trim().slice(0, MAX_QUERY);
    if (!text) return res.status(400).type('text').send('falta qué buscar');
    const isChannel = req.query.type === 'channel';
    try {
      const items = isChannel ? await searchChannels(text) : await search(text);
      res.set('Cache-Control', 'no-store').json({ items });
    } catch (err) {
      log(`[youtube] búsqueda "${text}": ${err.message}`);
      fail(res, err);
    }
  });

  router.get('/channel/:id', async (req, res) => {
    const { id } = req.params;
    if (!CHANNEL_ID.test(id)) return res.sendStatus(404);
    try {
      res.set('Cache-Control', 'no-store').json(await channelVideos(id));
    } catch (err) {
      log(`[youtube] canal ${id}: ${err.message}`);
      fail(res, err);
    }
  });

  // Las miniaturas vienen por HTTPS moderno, que el Safari de iOS 5 no siempre negocia.
  router.get('/thumb/:file', async (req, res) => {
    const id = req.params.file.replace(/\.jpg$/, '');
    if (!ID.test(id)) return res.sendStatus(404);
    try {
      const jpg = await fetchImage(`https://i.ytimg.com/vi/${id}/mqdefault.jpg`);
      res.set({ 'Content-Type': 'image/jpeg', 'Cache-Control': 'max-age=86400' }).end(jpg);
    } catch {
      res.sendStatus(404);
    }
  });

  router.get('/avatar/:file', async (req, res) => {
    if (!req.params.file.endsWith('.jpg')) return res.sendStatus(404);
    const id = req.params.file.slice(0, -4);
    const url = CHANNEL_ID.test(id) && avatars.get(id);
    if (!url) return res.sendStatus(404);
    try {
      const jpg = await fetchImage(url);
      res.set({ 'Content-Type': 'image/jpeg', 'Cache-Control': 'max-age=86400' }).end(jpg);
    } catch {
      res.sendStatus(404);
    }
  });

  // Lo que abre el iPad: resuelve y redirige a video.mp4 o a index.m3u8 (misma carpeta, así las
  // rutas relativas de la playlist resuelven igual antes y después de la redirección).
  router.get('/:id/play', async (req, res) => {
    const { id } = req.params;
    if (!ID.test(id)) return res.sendStatus(404);
    try {
      const video = await getVideo(id);
      const here = req.originalUrl.split('?')[0].replace(/play$/, video.mp4 ? 'video.mp4' : 'index.m3u8');
      res.set('Cache-Control', 'no-store').redirect(302, `${req.protocol}://${req.get('host')}${here}`);
    } catch (err) {
      log(`[youtube] ${id}: ${err.message}`);
      fail(res, err);
    }
  });

  router.get('/:id/video.mp4', (req, res) => {
    if (!ID.test(req.params.id)) return res.sendStatus(404);
    proxyMp4(req.params.id, req, res, false, 0);
  });

  // El MP4 se reenvía tal cual, con el rango que pida el iPad (así puede adelantar). Con https y no
  // fetch: googlevideo responde con Connection: close, y el fetch de Node 22 se cae si el origen
  // cierra mientras el iPad lee despacio (ver /s/:file en hls-proxy.js).
  function proxyMp4(id, req, res, fresh, hops, url) {
    getVideo(id, fresh).then((video) => {
      if (!video.mp4) return res.sendStatus(404);
      const headers = { 'user-agent': video.mp4.userAgent };
      if (req.headers.range) headers.range = req.headers.range;
      const up = https.get(url || video.mp4.url, { headers }, (upRes) => {
        const status = upRes.statusCode;
        up.setTimeout(0); // ya respondió: si el iPad lee despacio, la pausa no es un cuelgue
        if (status >= 300 && status < 400 && upRes.headers.location && hops < 3) {
          upRes.resume();
          return proxyMp4(id, req, res, fresh, hops + 1, new URL(upRes.headers.location, url || video.mp4.url).href);
        }
        if ((status === 403 || status === 410) && !fresh) {
          upRes.resume();
          log(`[youtube] ${id}: googlevideo respondió ${status}, renuevo el enlace`);
          return proxyMp4(id, req, res, true, 0);
        }
        if (status >= 400) {
          upRes.resume();
          return res.status(502).type('text').send(`googlevideo respondió ${status}`);
        }
        res.status(status).set({ 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' });
        for (const name of ['content-length', 'content-range']) if (upRes.headers[name]) res.setHeader(name, upRes.headers[name]);
        pipeline(upRes, res, () => {});
      });
      up.setTimeout(UPSTREAM_TIMEOUT_MS, () => up.destroy(new Error('googlevideo no respondió')));
      up.on('error', (err) => (res.headersSent ? res.destroy() : res.status(502).type('text').send(err.message)));
      res.on('close', () => up.destroy());
    }, (err) => fail(res, err));
  }

  router.get('/:id/index.m3u8', async (req, res) => {
    const { id } = req.params;
    if (!ID.test(id)) return res.sendStatus(404);
    try {
      const video = await getVideo(id);
      if (!video.v) return res.sendStatus(404);
      let n = 0;
      // Las líneas de la playlist de video, con cada segmento apuntando al armado local.
      const lines = video.v.lines.map((line) => (line && !line.startsWith('#') ? `s/${n++}.ts` : line));
      res.set({ 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-cache' }).send(lines.join('\n') + '\n');
    } catch (err) {
      log(`[youtube] ${id}: ${err.message}`);
      fail(res, err);
    }
  });

  router.get('/:id/s/:file', async (req, res) => {
    const { id } = req.params;
    const n = Number(req.params.file.replace(/\.ts$/, ''));
    if (!ID.test(id) || !Number.isInteger(n) || n < 0) return res.sendStatus(404);
    try {
      const built = await segment(id, n);
      if (!built) return res.sendStatus(404);
      const { ts } = built;
      res.set({ 'Content-Type': 'video/mp2t', 'Content-Length': ts.length, 'Cache-Control': 'max-age=3600' }).end(ts);
      segment(id, n + 1).catch(() => {}); // el próximo, mientras el iPad mira este
    } catch (err) {
      log(`[youtube] ${id} segmento ${n}: ${err.message}`);
      fail(res, err);
    }
  });

  return { router };
}

// Pide el primer byte: 206 si googlevideo entrega de verdad, 403 si exige un token que no tenemos.
function probeRange(url, userAgent) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'user-agent': userAgent, range: 'bytes=0-0' } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.setTimeout(UPSTREAM_TIMEOUT_MS, () => req.destroy(new Error('sin respuesta')));
    req.on('error', reject);
  });
}

// El de mayor resolución que el iPad 1 decodifica: H.264 Baseline o Main (High no), hasta maxHeight.
function pickVideo(formats, maxHeight) {
  return formats
    .filter((f) => /^avc1\.(42|4d)/i.test(f.vcodec || '') && (!f.acodec || f.acodec === 'none') && f.height <= maxHeight)
    .sort((a, b) => b.height - a.height)[0];
}

// Con varias pistas (doblajes): la del idioma pedido, original o doblada; si no hay, la original.
// A igualdad, AAC-LC (234) antes que HE-AAC (233).
function pickAudio(formats, lang) {
  const inLang = (f) => Boolean(lang) && String(f.language || '').toLowerCase().split('-')[0] === lang.toLowerCase().split('-')[0];
  const note = (f) => f.format_note || '';
  const rank = (f) => (inLang(f) ? 0 : /original/i.test(note(f)) ? 1 : /default/i.test(note(f)) ? 2 : 3) * 2 + (f.format_id.startsWith('234') ? 0 : 1);
  return formats.filter((f) => f.vcodec === 'none' && /^23[34](-\d+)?$/.test(f.format_id)).sort((a, b) => rank(a) - rank(b))[0];
}

async function fetchPlaylist(url, headers) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`la playlist respondió ${res.status}`);
  const lines = (await res.text()).split(/\r?\n/).map((l) => l.trim());
  const urls = lines.filter((l) => l && !l.startsWith('#'));
  if (!urls.length || !lines.includes('#EXT-X-ENDLIST')) throw new Error('la playlist no es de un video completo');
  return { lines, urls };
}

// Entero, no en streaming: ver el comentario de /s/:file en hls-proxy.js (undici + Connection: close).
async function fetchBuffer(url, headers) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
  if (!res.ok) {
    if (res.body) res.body.cancel().catch(() => {});
    throw Object.assign(new Error(`googlevideo respondió ${res.status}`), { status: res.status, expired: res.status === 403 || res.status === 410 });
  }
  return Buffer.from(await res.arrayBuffer());
}

// El audio empaquetado arranca en 0 para ffmpeg; su tiempo real está en un ID3 PRIV de Apple
// (PTS de 33 bits a 90 kHz). Con eso y -copyts, video y audio quedan alineados entre segmentos.
function id3Seconds(aac) {
  const at = aac.indexOf(ID3_TIMESTAMP);
  if (at < 0 || aac.length < at + ID3_TIMESTAMP.length + 8) return 0;
  const pts = aac.subarray(at + ID3_TIMESTAMP.length, at + ID3_TIMESTAMP.length + 8);
  return ((pts[3] & 1) * 2 ** 32 + pts.readUInt32BE(4)) / 90000;
}

function mux(ffmpegPath, videoTs, audioAac) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, [
      '-hide_banner', '-loglevel', 'error', '-copyts',
      '-f', 'mpegts', '-i', 'pipe:0',
      '-itsoffset', String(id3Seconds(audioAac)), '-f', 'aac', '-i', 'pipe:3',
      '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy',
      '-muxdelay', '0', '-muxpreload', '0', '-f', 'mpegts', 'pipe:1',
    ], { stdio: ['pipe', 'pipe', 'pipe', 'pipe'] });
    const out = [];
    let errors = '';
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.on('data', (chunk) => (errors += chunk));
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`ffmpeg no pudo juntar el segmento: ${lastLine(errors) || code}`))));
    // Si ffmpeg termina antes de leer todo, la escritura falla con EPIPE: lo informa 'close'.
    child.stdin.on('error', () => {});
    child.stdio[3].on('error', () => {});
    child.stdin.end(videoTs);
    child.stdio[3].end(audioAac);
  });
}

// Cada segmento sale de un ffmpeg nuevo, con los contadores de continuidad del TS desde cero: en
// cada corte el reproductor vería un salto y podría descartar paquetes. Se renumeran (en el lugar)
// para seguir los del segmento anterior; devuelve en qué quedó cada PID.
function continueCounters(ts, from) {
  const counters = { ...from };
  for (let at = 0; at + 188 <= ts.length; at += 188) {
    if (ts[at] !== 0x47) continue;
    const pid = ((ts[at + 1] & 0x1f) << 8) | ts[at + 2];
    if (pid === 0x1fff) continue; // relleno: no lleva contador
    const last = counters[pid];
    const hasPayload = (ts[at + 3] & 0x10) !== 0; // sólo los paquetes con datos avanzan el contador
    const cc = last === undefined ? ts[at + 3] & 0x0f : hasPayload ? (last + 1) & 0x0f : last;
    ts[at + 3] = (ts[at + 3] & 0xf0) | cc;
    counters[pid] = cc;
  }
  return counters;
}

function interleave(lists, limit) {
  const items = [];
  const seen = new Set();
  const max = Math.max(0, ...lists.map((l) => l.length));
  for (let i = 0; i < max && items.length < limit; i++) {
    for (const list of lists) {
      const item = list[i];
      if (!item || seen.has(item[0])) continue;
      seen.add(item[0]);
      items.push(item);
      if (items.length >= limit) break;
    }
  }
  return items;
}

function lastLine(text) {
  return String(text || '').trim().split('\n').pop().replace(/^ERROR:\s*/, '');
}

module.exports = { createYouTube, pickVideo, pickAudio, id3Seconds, continueCounters };
