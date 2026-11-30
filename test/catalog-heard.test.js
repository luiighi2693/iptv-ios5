'use strict';
// Lo que declara el stream manda; si no declara nada (o sólo "und"), el menú muestra el idioma
// escuchado con "~" adelante, para que el iPad lo distinga.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { createCatalog } = require('../lib/channels');

const fixture = (name) => fs.readFileSync(path.join(__dirname, 'fixtures', name));
const SEGMENTS = { tagged: fixture('eng-spa-spa.ts'), untagged: fixture('real-untagged-mp2.ts'), notts: Buffer.alloc(4096, 0) };

function fakeProvider() {
  let base = '';
  const server = http.createServer((req, res) => {
    if (req.url === '/list.m3u') {
      return res.end('#EXTM3U\n' + Object.keys(SEGMENTS).map((k) => `#EXTINF:-1 group-title="Movies",Canal ${k}\n${base}/${k}/media.m3u8`).join('\n') + '\n');
    }
    const m = /^\/(\w+)\/(media\.m3u8|seg\.ts)$/.exec(req.url);
    if (m && SEGMENTS[m[1]]) return res.end(m[2] === 'seg.ts' ? SEGMENTS[m[1]] : '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nseg.ts\n');
    res.writeHead(404).end();
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    base = `http://127.0.0.1:${server.address().port}`;
    resolve({ server, base });
  }));
}

test('heardLanguage completa el idioma de los canales sin etiqueta', async () => {
  const { server, base } = await fakeProvider();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-heard-'));
  const catalog = createCatalog({
    file: path.join(dir, 'catalog.json'), healthFile: path.join(dir, 'health.json'), m3uUrls: [`${base}/list.m3u`],
    pluto: false, log: () => {}, idleMs: 60000, heardLanguage: () => 'eng',
  });
  try {
    catalog.start();
    const deadline = Date.now() + 20000;
    let rows = [];
    while (Date.now() < deadline) {
      rows = catalog.groups().flatMap((g) => g.channels);
      if (rows.length === 3 && rows.every((r) => r[2] === 'ok')) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const by = Object.fromEntries(rows.map((r) => [r[1], r[3]]));
    assert.equal(by['Canal tagged'], 'spa,eng', 'declarado: manda el stream');
    assert.equal(by['Canal untagged'], '~eng', 'sólo "und": lo escuchado');
    assert.equal(by['Canal notts'], '~eng', 'sin datos: lo escuchado');
  } finally {
    catalog.stop();
    server.close();
    server.closeAllConnections();
  }
});

test('sin heardLanguage (o si devuelve vacío), como antes', async () => {
  const { server, base } = await fakeProvider();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-heard-'));
  const catalog = createCatalog({
    file: path.join(dir, 'catalog.json'), healthFile: path.join(dir, 'health.json'), m3uUrls: [`${base}/list.m3u`],
    pluto: false, log: () => {}, idleMs: 60000, heardLanguage: () => '',
  });
  try {
    catalog.start();
    const deadline = Date.now() + 20000;
    let rows = [];
    while (Date.now() < deadline) {
      rows = catalog.groups().flatMap((g) => g.channels);
      if (rows.length === 3 && rows.every((r) => r[2] === 'ok')) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const by = Object.fromEntries(rows.map((r) => [r[1], r[3]]));
    assert.equal(by['Canal untagged'], 'und');
    assert.equal(by['Canal notts'], '');
  } finally {
    catalog.stop();
    server.close();
    server.closeAllConnections();
  }
});
