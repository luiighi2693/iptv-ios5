'use strict';
// El catálogo guarda el tvg-id de los canales de las listas, los expone para la guía y marca en
// cada fila del menú si el canal tiene programación (lo decide hasGuide).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { createCatalog } = require('../lib/channels');

// La dirección se calcula una vez: el validador del catálogo puede seguir pidiendo por una
// conexión abierta después de que el test cierra el servidor, y address() ya da null.
function fakeList() {
  let base = '';
  const server = http.createServer((req, res) => {
    if (req.url === '/list.m3u') {
      return res.end(`#EXTM3U\n#EXTINF:-1 tvg-id="Cine.es@SD" group-title="Movies",Cine\n${base}/cine.m3u8\n` +
        `#EXTINF:-1 group-title="Movies",Sin id\n${base}/sin.m3u8\n`);
    }
    res.writeHead(404).end();
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    base = `http://127.0.0.1:${server.address().port}`;
    resolve({ server, base });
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

test('tvg-id en la fuente, channels() para la guía y la marca de guía en cada fila', async () => {
  const { server, base } = await fakeList();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-guide-'));
  const asked = [];
  const catalog = createCatalog({
    file: path.join(dir, 'catalog.json'), healthFile: path.join(dir, 'health.json'), m3uUrls: [`${base}/list.m3u`],
    pluto: false, log: () => {}, idleMs: 60000,
    hasGuide: (channel) => {
      asked.push(channel.id);
      return channel.source.tvgId === 'Cine.es@SD';
    },
  });
  try {
    catalog.start();
    const rows = await until(() => {
      const r = catalog.groups().flatMap((g) => g.channels);
      return r.length === 2 && r;
    }, 20000, 'catálogo armado');
    const byName = Object.fromEntries(rows.map((r) => [r[1], r]));
    assert.equal(byName.Cine.length, 5, 'fila [id, nombre, estado, idiomas, guía]');
    assert.equal(byName.Cine[4], 1);
    assert.equal(byName['Sin id'][4], 0);
    assert.ok(asked.length >= 2);

    const all = catalog.channels();
    const cine = all.find((c) => c.name === 'Cine');
    assert.equal(cine.source.type, 'm3u');
    assert.equal(cine.source.tvgId, 'Cine.es@SD');
    assert.equal(all.find((c) => c.name === 'Sin id').source.tvgId, '');
    assert.equal(catalog.get(cine.id).source.tvgId, 'Cine.es@SD');
  } finally {
    catalog.stop();
    closeServer(server);
  }
});

test('sin hasGuide, la marca de guía es 0', async () => {
  const { server, base } = await fakeList();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-guide-'));
  const catalog = createCatalog({ file: path.join(dir, 'catalog.json'), healthFile: path.join(dir, 'health.json'), m3uUrls: [`${base}/list.m3u`], pluto: false, log: () => {}, idleMs: 60000 });
  try {
    catalog.start();
    const rows = await until(() => {
      const r = catalog.groups().flatMap((g) => g.channels);
      return r.length === 2 && r;
    }, 20000, 'catálogo armado');
    assert.ok(rows.every((r) => r[4] === 0));
  } finally {
    catalog.stop();
    closeServer(server);
  }
});
