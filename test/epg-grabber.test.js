'use strict';
// El grabber de iptv-org/epg completa la guía de los canales que i.mjh.nz no cubre: el servicio
// le arma un channels.xml con una fuente por canal, lo corre como mucho cada 12 h y mezcla su
// salida en el índice. Si falla, se queda con lo que tenía.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { createEpg } = require('../lib/epg');

const NOW = Date.parse('2026-11-29T12:30:00Z');
const prog = (channel, start, stop, title) =>
  `<programme channel="${channel}" start="${start} +0000" stop="${stop} +0000"><title>${title}</title></programme>`;

// guides.json: "Cine.es" tiene i.mjh.nz (gana) y también gatotv; "Noticias.ar" sólo mi.tv y
// gatotv (va al grabber con la primera, mi.tv); "Raro.uy" sólo un sitio con comillas y & en el id;
// "Nada.cl" no tiene ninguna fuente; "Ajeno.us" no está en las listas.
function fakeSources() {
  const guides = [
    { channel: 'Cine', feed: 'SD', site: 'gatotv.com', site_id: 'cine_gato', lang: 'es' },
    { channel: 'Cine', feed: 'SD', site: 'i.mjh.nz', site_id: 'Plex/es#cine-plex', lang: 'es' },
    { channel: 'Noticias.ar', feed: 'SD', site: 'mi.tv', site_id: 'ar#noticias', lang: 'es' },
    { channel: 'Noticias.ar', feed: 'SD', site: 'gatotv.com', site_id: 'noticias_gato', lang: 'es' },
    { channel: 'Raro.uy', feed: 'HD', site: 'directv.com.uy', site_id: 'a&b"c', lang: 'es' },
    { channel: 'Ajeno.us', feed: 'SD', site: 'tvguide.com', site_id: 'ajeno', lang: 'en' },
  ];
  const files = {
    '/mjh/Plex/es.xml': `<tv>${prog('cine-plex', '20261129120000', '20261129140000', 'Película por i.mjh.nz')}</tv>`,
  };
  const server = http.createServer((req, res) => {
    if (req.url === '/api/guides.json') return res.end(JSON.stringify(guides));
    if (files[req.url]) return res.end(files[req.url]);
    res.writeHead(404).end();
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const base = `http://127.0.0.1:${server.address().port}`;
    resolve({ server, guidesUrl: `${base}/api/guides.json`, mjhBase: `${base}/mjh` });
  }));
}

const channels = [
  { id: 'm3u:cine', name: 'Cine', source: { type: 'm3u', url: 'http://x/1', tvgId: 'Cine@SD' } },
  { id: 'm3u:noticias', name: 'Noticias & más', source: { type: 'm3u', url: 'http://x/2', tvgId: 'Noticias.ar@SD' } },
  { id: 'm3u:raro', name: 'Raro <HD>', source: { type: 'm3u', url: 'http://x/3', tvgId: 'Raro.uy@HD' } },
  { id: 'm3u:nada', name: 'Nada', source: { type: 'm3u', url: 'http://x/4', tvgId: 'Nada.cl@SD' } },
];

// Grabber falso: guarda el channels.xml que recibe y escribe una guía en la salida.
function fakeGrabber(guideXml) {
  const runs = [];
  const runGrabber = async (channelsFile, outputFile) => {
    runs.push(fs.readFileSync(channelsFile, 'utf8'));
    fs.writeFileSync(outputFile, guideXml);
  };
  return { runs, runGrabber };
}

const GRABBED = `<tv>
${prog('Noticias.ar@SD', '20261129120000', '20261129130000', 'Noticiero por el grabber')}
${prog('Noticias.ar@SD', '20261129130000', '20261129140000', 'Deportes')}
${prog('Raro.uy@HD', '20261129123000', '20261129133000', 'Programa raro')}
${prog('Cine@SD', '20261129120000', '20261129140000', 'No debería pisar a i.mjh.nz')}
</tv>`;

test('arma el channels.xml para el grabber y mezcla su guía en el índice', async () => {
  const src = await fakeSources();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'epg-grab-'));
  const grabber = fakeGrabber(GRABBED);
  const epg = createEpg({ dataDir, guidesUrl: src.guidesUrl, mjhBase: src.mjhBase, plutoGuide: async () => ({}), runGrabber: grabber.runGrabber, now: () => NOW, log: () => {} });
  try {
    await epg.refresh(channels);
    assert.equal(grabber.runs.length, 1);
    const xml = grabber.runs[0];
    assert.match(xml, /^<\?xml version="1.0" encoding="UTF-8"\?>\s*<channels>/);
    // Sólo los que i.mjh.nz no cubre y tienen otra fuente; la primera en el orden de guides.json.
    assert.match(xml, /<channel site="mi.tv" site_id="ar#noticias" lang="es" xmltv_id="Noticias.ar@SD">Noticias &amp; más<\/channel>/);
    assert.match(xml, /<channel site="directv.com.uy" site_id="a&amp;b&quot;c" lang="es" xmltv_id="Raro.uy@HD">Raro &lt;HD&gt;<\/channel>/);
    assert.ok(!xml.includes('gatotv.com'), 'Cine ya tiene i.mjh.nz y Noticias usa mi.tv');
    assert.ok(!xml.includes('Nada.cl') && !xml.includes('Ajeno.us'));

    assert.deepEqual((await epg.programmes(channels[0])).map((p) => p.title), ['Película por i.mjh.nz']);
    assert.deepEqual((await epg.programmes(channels[1])).map((p) => p.title), ['Noticiero por el grabber', 'Deportes']);
    assert.equal(epg.has(channels[2]), true);
    assert.equal(epg.has(channels[3]), false);
  } finally {
    src.server.close();
  }
});

test('el grabber corre como mucho cada 12 h; si falla, se conserva lo anterior', async () => {
  const src = await fakeSources();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'epg-grab-'));
  let now = NOW;
  let fail = false;
  const grabber = fakeGrabber(GRABBED);
  const runGrabber = async (channelsFile, outputFile) => {
    if (fail) throw new Error('el grabber se cayó');
    return grabber.runGrabber(channelsFile, outputFile);
  };
  const epg = createEpg({ dataDir, guidesUrl: src.guidesUrl, mjhBase: src.mjhBase, plutoGuide: async () => ({}), runGrabber, now: () => now, log: () => {} });
  try {
    await epg.refresh(channels);
    now += 6 * 3600 * 1000;
    await epg.refresh(channels);
    assert.equal(grabber.runs.length, 1, 'a las 6 h no vuelve a correr');
    now += 7 * 3600 * 1000;
    fail = true;
    await epg.refresh(channels); // corre, falla, no tira
    now = NOW + 30 * 60 * 1000; // dentro de la ventana de lo que ya se había bajado
    assert.equal(epg.has(channels[1]), true, 'conserva la guía del grabber anterior');
  } finally {
    src.server.close();
  }
});

test('sin runGrabber, sólo i.mjh.nz (como antes)', async () => {
  const src = await fakeSources();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'epg-grab-'));
  const epg = createEpg({ dataDir, guidesUrl: src.guidesUrl, mjhBase: src.mjhBase, plutoGuide: async () => ({}), now: () => NOW, log: () => {} });
  try {
    await epg.refresh(channels);
    assert.equal(epg.has(channels[0]), true);
    assert.equal(epg.has(channels[1]), false);
  } finally {
    src.server.close();
  }
});
