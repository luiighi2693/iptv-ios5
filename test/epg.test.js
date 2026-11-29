'use strict';
// Servicio de programación: elige en guides.json de iptv-org las guías de i.mjh.nz para los
// canales de las listas (por tvg-id), las baja, guarda un índice compacto en disco y responde
// qué hay ahora y después. Los de Pluto se piden a su API en el momento, con caché.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { createEpg } = require('../lib/epg');
const { parseM3u } = require('../lib/m3u');

const NOW = Date.parse('2026-11-29T12:30:00Z');
const xmltv = (channel, rows) => rows.map(([start, stop, title]) =>
  `<programme channel="${channel}" start="${start} +0000" stop="${stop} +0000"><title>${title}</title><desc>Sobre ${title}</desc></programme>`).join('\n');

// Falso iptv-org + falso i.mjh.nz. "Cine.es" está en dos guías (la primera que tiene programas
// gana); "Viejo.mx" sólo tiene programas que ya terminaron; "Sin.ar" no tiene guía en i.mjh.nz.
function fakeSources() {
  const hits = [];
  const guides = [
    { channel: 'Cine.es', feed: 'SD', site: 'i.mjh.nz', site_id: 'Plex/es#cine-plex', lang: 'es' },
    { channel: 'Cine.es', feed: 'SD', site: 'i.mjh.nz', site_id: 'PlutoTV/es#cine-pluto', lang: 'es' },
    { channel: 'Cine.es', feed: 'SD', site: 'mi.tv', site_id: 'es#cine', lang: 'es' },
    { channel: 'Viejo.mx', feed: 'SD', site: 'i.mjh.nz', site_id: 'Plex/es#viejo', lang: 'es' },
    { channel: 'Sin.ar', feed: 'SD', site: 'gatotv.com', site_id: 'sin', lang: 'es' },
    { channel: 'Ajeno.us', feed: 'SD', site: 'i.mjh.nz', site_id: 'Plex/us#ajeno', lang: 'en' },
  ];
  const files = {
    '/mjh/Plex/es.xml': `<tv>${xmltv('cine-plex', [
      ['20261129110000', '20261129123000', 'Película de la mañana'],
      ['20261129123000', '20261129141500', 'El Padrino'],
      ['20261129141500', '20261129160000', 'Casablanca'],
      ['20261130090000', '20261130100000', 'Mañana a la mañana'],
    ])}\n${xmltv('viejo', [['20261128100000', '20261128110000', 'Ya pasó']])}</tv>`,
    '/mjh/PlutoTV/es.xml': `<tv>${xmltv('cine-pluto', [['20261129120000', '20261129130000', 'No debería ganar']])}</tv>`,
  };
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    if (req.url === '/api/guides.json') return res.end(JSON.stringify(guides));
    if (files[req.url]) return res.end(files[req.url]);
    res.writeHead(404).end();
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const base = `http://127.0.0.1:${server.address().port}`;
    resolve({ server, hits, guidesUrl: `${base}/api/guides.json`, mjhBase: `${base}/mjh` });
  }));
}

const channels = [
  { id: 'm3u:cine', name: 'Cine', source: { type: 'm3u', url: 'http://x/cine.m3u8', tvgId: 'Cine.es@SD' } },
  { id: 'm3u:viejo', name: 'Viejo', source: { type: 'm3u', url: 'http://x/viejo.m3u8', tvgId: 'Viejo.mx@SD' } },
  { id: 'm3u:sin', name: 'Sin', source: { type: 'm3u', url: 'http://x/sin.m3u8', tvgId: 'Sin.ar@SD' } },
  { id: 'm3u:sinid', name: 'Sin tvg-id', source: { type: 'm3u', url: 'http://x/sinid.m3u8' } },
  { id: 'pluto:comedia', name: 'Comedia', source: { type: 'pluto', slug: 'comedia', plutoId: 'p-comedia' } },
  { id: 'pluto:viejo', name: 'Pluto sin plutoId', source: { type: 'pluto', slug: 'viejo' } },
  { id: 'page:x', name: 'Página', source: { type: 'page', url: 'http://x/' } },
];

function plutoStub() {
  const calls = [];
  const plutoGuide = async (plutoId) => {
    calls.push(plutoId);
    return {
      data: [{
        channelId: plutoId,
        timelines: [
          { start: '2026-11-29T12:00:00.000Z', stop: '2026-11-29T13:00:00.000Z', title: 'Bob Esponja', episode: { name: 'Helado', description: 'Fiesta' } },
          { start: '2026-11-29T13:00:00.000Z', stop: '2026-11-29T14:00:00.000Z', title: 'Los Simpson', episode: { name: 'Los Simpson', description: '' } },
        ],
      }],
    };
  };
  return { calls, plutoGuide };
}

test('elige guías de i.mjh.nz por tvg-id, responde lo que está al aire y lo que sigue', async () => {
  const src = await fakeSources();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'epg-'));
  const pluto = plutoStub();
  const epg = createEpg({ dataDir, guidesUrl: src.guidesUrl, mjhBase: src.mjhBase, plutoGuide: pluto.plutoGuide, now: () => NOW, log: () => {} });
  try {
    await epg.refresh(channels);
    // Sólo bajó las guías de i.mjh.nz que necesita (Plex/us es de un canal que no está en las listas).
    assert.ok(src.hits.includes('/mjh/Plex/es.xml') && src.hits.includes('/mjh/PlutoTV/es.xml'));
    assert.ok(!src.hits.some((h) => h.includes('Plex/us')), 'no baja guías de canales ajenos: ' + src.hits.join(' '));

    assert.equal(epg.has(channels[0]), true);
    assert.equal(epg.has(channels[1]), false, 'sólo programas viejos');
    assert.equal(epg.has(channels[2]), false, 'sin guía en i.mjh.nz');
    assert.equal(epg.has(channels[3]), false, 'sin tvg-id');
    assert.equal(epg.has(channels[4]), true, 'Pluto con plutoId siempre tiene guía');
    assert.equal(epg.has(channels[5]), false, 'Pluto sin plutoId');
    assert.equal(epg.has(channels[6]), false, 'la página configurada no tiene guía');

    const cine = await epg.programmes(channels[0]);
    assert.deepEqual(cine.map((p) => p.title), ['El Padrino', 'Casablanca']); // 12 h desde ahora
    assert.equal(cine[0].start, Date.parse('2026-11-29T12:30:00Z'));
    assert.equal(cine[0].desc, 'Sobre El Padrino');
    assert.deepEqual(await epg.programmes(channels[1]), []);
    assert.deepEqual(await epg.programmes(channels[2]), []);
    assert.deepEqual(await epg.programmes(channels[6]), []);
  } finally {
    src.server.close();
  }
});

test('Pluto: pide la grilla de ese canal y la guarda 15 minutos', async () => {
  const src = await fakeSources();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'epg-'));
  const pluto = plutoStub();
  let now = NOW;
  const epg = createEpg({ dataDir, guidesUrl: src.guidesUrl, mjhBase: src.mjhBase, plutoGuide: pluto.plutoGuide, now: () => now, log: () => {} });
  try {
    const first = await epg.programmes(channels[4]);
    assert.deepEqual(first.map((p) => [p.title, p.subtitle]), [['Bob Esponja', 'Helado'], ['Los Simpson', '']]);
    await epg.programmes(channels[4]);
    assert.deepEqual(pluto.calls, ['p-comedia'], 'segunda consulta desde la caché');
    now += 16 * 60 * 1000;
    await epg.programmes(channels[4]);
    assert.deepEqual(pluto.calls, ['p-comedia', 'p-comedia'], 'pasados 15 min, de nuevo');
    // Si la API de Pluto falla, no se cae: devuelve [].
    const failing = createEpg({ dataDir, guidesUrl: src.guidesUrl, mjhBase: src.mjhBase, plutoGuide: async () => { throw new Error('sin red'); }, now: () => NOW, log: () => {} });
    assert.deepEqual(await failing.programmes(channels[4]), []);
  } finally {
    src.server.close();
  }
});

test('el índice queda en disco: otra instancia responde sin red', async () => {
  const src = await fakeSources();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'epg-'));
  const epg = createEpg({ dataDir, guidesUrl: src.guidesUrl, mjhBase: src.mjhBase, plutoGuide: async () => ({}), now: () => NOW, log: () => {} });
  await epg.refresh(channels);
  src.server.close();
  await new Promise((r) => setTimeout(r, 300)); // writeAtomic es asíncrono
  const again = createEpg({ dataDir, guidesUrl: 'http://127.0.0.1:1/no', mjhBase: 'http://127.0.0.1:1/no', plutoGuide: async () => ({}), now: () => NOW, log: () => {} });
  assert.equal(again.has(channels[0]), true);
  assert.deepEqual((await again.programmes(channels[0])).map((p) => p.title), ['El Padrino', 'Casablanca']);
});

test('si guides.json o una guía no responden, refresh no tira y conserva lo anterior', async () => {
  const src = await fakeSources();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'epg-'));
  const epg = createEpg({ dataDir, guidesUrl: src.guidesUrl, mjhBase: src.mjhBase, plutoGuide: async () => ({}), now: () => NOW, log: () => {} });
  await epg.refresh(channels);
  src.server.close();
  await epg.refresh(channels); // sin red: no tira
  assert.equal(epg.has(channels[0]), true);
});

test('parseM3u guarda el tvg-id de cada canal', () => {
  const list = parseM3u('#EXTM3U\n#EXTINF:-1 tvg-id="Cine.es@SD" group-title="Movies",Cine\nhttp://x/cine.m3u8\n#EXTINF:-1 group-title="News",Sin id\nhttp://x/sin.m3u8\n');
  assert.equal(list[0].tvgId, 'Cine.es@SD');
  assert.equal(list[1].tvgId, '');
});
