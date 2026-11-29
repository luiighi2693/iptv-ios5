'use strict';
// El validador guarda los idiomas de audio de cada canal (PMT del segmento + pistas EXT-X-MEDIA
// de la master), los muestra en el menú y no los pierde cuando un chequeo falla.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { createCatalog } = require('../lib/channels');

const SEGMENT = fs.readFileSync(path.join(__dirname, 'fixtures', 'eng-spa-spa.ts'));

// Proveedor falso: una lista con dos canales. "Doble" tiene master con una pista de audio en
// español aparte y segmentos con eng/spa/spa; "Mudo" responde una playlist sin master y un
// segmento que no es MPEG-TS. El servidor ignora Range y además agrega 2 MB de relleno al
// segmento, como hacen algunos CDNs.
// La dirección se calcula una vez: el validador del catálogo puede seguir pidiendo por una
// conexión abierta después de que el test cierra el servidor, y address() ya da null.
function fakeProvider() {
  const state = { segmentStatus: 200, ranges: [] };
  let base = '';
  const server = http.createServer((req, res) => {
    if (req.url === '/list.m3u') {
      return res.end(`#EXTM3U\n#EXTINF:-1 tvg-id="Doble.us@SD" group-title="Movies",Canal Doble\n${base}/doble/master.m3u8\n` +
        `#EXTINF:-1 tvg-id="Mudo.us@SD" group-title="Movies",Canal Mudo\n${base}/mudo/media.m3u8\n`);
    }
    if (req.url === '/doble/master.m3u8') {
      return res.end('#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",LANGUAGE="es",NAME="Español",URI="audio.m3u8"\n' +
        '#EXT-X-STREAM-INF:BANDWIDTH=1000,AUDIO="a"\nvariant.m3u8\n');
    }
    if (req.url === '/doble/variant.m3u8' || req.url === '/mudo/media.m3u8') return res.end('#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nseg.ts\n');
    if (req.url === '/doble/seg.ts') {
      state.ranges.push(req.headers.range || null);
      if (state.segmentStatus !== 200) return res.writeHead(state.segmentStatus).end();
      return res.end(Buffer.concat([SEGMENT, Buffer.alloc(2 * 1024 * 1024, 0xff)]));
    }
    if (req.url === '/mudo/seg.ts') return res.end(Buffer.alloc(8192, 0x00));
    res.writeHead(404).end();
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    base = `http://127.0.0.1:${server.address().port}`;
    resolve({ base, server, state });
  }));
}

function closeServer(server) {
  server.close();
  server.closeAllConnections();
}

async function until(check, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timeout esperando: ${label}`);
}

const rowOf = (catalog, name) => catalog.groups().flatMap((g) => g.channels).find((c) => c[1] === name);

test('el validador guarda los idiomas, el menú los muestra y una falla no los borra', async () => {
  const { base, server, state } = await fakeProvider();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-audio-'));
  const healthFile = path.join(dir, 'health.json');
  const catalog = createCatalog({ file: path.join(dir, 'catalog.json'), healthFile, m3uUrls: [`${base}/list.m3u`], pluto: false, log: () => {}, idleMs: 50 });
  try {
    catalog.start();
    const doble = await until(() => { const r = rowOf(catalog, 'Canal Doble'); return r && r[2] === 'ok' && r; }, 20000, 'Canal Doble validado');
    assert.equal(doble.length, 5, 'fila [id, nombre, estado, idiomas, guía]');
    assert.equal(doble[3], 'spa,eng');
    assert.deepEqual(catalog.audioOf(doble[0]), { audio: ['eng', 'spa', 'spa'], renditions: ['spa'] });
    assert.ok(state.ranges.every((r) => r === 'bytes=0-4095'), 'pide los primeros 4 KB: ' + state.ranges.join(' '));

    // Segmento que no es MPEG-TS: el canal anda, pero sin datos de idioma.
    const mudo = await until(() => { const r = rowOf(catalog, 'Canal Mudo'); return r && r[2] === 'ok' && r; }, 20000, 'Canal Mudo validado');
    assert.equal(mudo[3], '');
    assert.deepEqual(catalog.audioOf(mudo[0]), { audio: null, renditions: [] });

    // Se guardan en health.json.
    await until(() => { try { return JSON.parse(fs.readFileSync(healthFile, 'utf8'))[doble[0]].audio; } catch { return null; } }, 5000, 'health.json con audio');
    assert.deepEqual(JSON.parse(fs.readFileSync(healthFile, 'utf8'))[doble[0]].audio, ['eng', 'spa', 'spa']);

    // Un chequeo fallido (a mano) lo da por caído pero conserva lo que se sabía del audio.
    state.segmentStatus = 404;
    assert.equal(await catalog.validate(doble[0]), 'dead');
    assert.deepEqual(catalog.audioOf(doble[0]), { audio: ['eng', 'spa', 'spa'], renditions: ['spa'] });
    assert.equal(rowOf(catalog, 'Canal Doble')[3], 'spa,eng');

    assert.equal(catalog.audioOf('m3u:no-existe'), null);
  } finally {
    catalog.stop();
    closeServer(server);
  }
});

test('audioLang cambia el idioma preferido del resumen', async () => {
  const { base, server } = await fakeProvider();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-audio-'));
  const catalog = createCatalog({ file: path.join(dir, 'catalog.json'), healthFile: path.join(dir, 'health.json'), m3uUrls: [`${base}/list.m3u`], pluto: false, log: () => {}, idleMs: 50, audioLang: 'en' });
  try {
    catalog.start();
    const doble = await until(() => { const r = rowOf(catalog, 'Canal Doble'); return r && r[2] === 'ok' && r; }, 20000, 'Canal Doble validado');
    assert.equal(doble[3], 'eng,spa');
  } finally {
    catalog.stop();
    closeServer(server);
  }
});
