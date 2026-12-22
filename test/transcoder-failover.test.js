'use strict';
// Varios workers para el transcodificador remoto (TRANSCODE_REMOTE=vzla,otro): se usa el primero
// que responde. Si ninguno responde NO se transcodifica en este servidor (lo satura): se espera, y
// cuando un worker vuelve, arranca allá. ssh es falso (corre todo acá; un host
// "caído" se simula con FAKE_SSH_DOWN) y ffmpeg es el de verdad, contra un canal en vivo simulado.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { createTranscoder } = require('../lib/transcoder');

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const FAKE_SSH = path.join(__dirname, 'fixtures', 'fake-ssh.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(check, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(100);
  }
  throw new Error(`timeout esperando: ${label}`);
}

// Un canal de 60 s en segmentos de 2 s, generado una vez para todos los tests.
const SRC = fs.mkdtempSync(path.join(os.tmpdir(), 'failover-src-'));
const made = spawnSync(FFMPEG, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440',
  '-t', '60', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '60', '-c:a', 'aac', '-f', 'hls', '-hls_time', '2', '-hls_list_size', '0',
  path.join(SRC, 'media.m3u8')]);
const LINES = fs.readFileSync(path.join(SRC, 'media.m3u8'), 'utf8').split('\n');
const SEGMENTS = LINES.map((l, i) => (l.startsWith('#EXTINF') ? [l, LINES[i + 1]] : null)).filter(Boolean);
test.after(() => fs.rmSync(SRC, { recursive: true, force: true }));

async function harness(t, { hosts, down = [] }) {
  assert.equal(made.status, 0, String(made.stderr));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'failover-'));
  const sshLog = path.join(dir, 'ssh.jsonl');
  const downFile = path.join(dir, 'down.txt');
  const setDown = (list) => fs.writeFileSync(downFile, list.join('\n') + '\n');
  setDown(down);
  process.env.FAKE_SSH_LOG = sshLog;
  process.env.FAKE_SSH_DOWN = downFile;

  // Se sirve como en vivo: la playlist crece con el tiempo.
  const t0 = Date.now();
  const livePlaylist = () => {
    const available = Math.min(SEGMENTS.length, 3 + Math.floor((Date.now() - t0) / 2000));
    return ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:2', '#EXT-X-MEDIA-SEQUENCE:0', ...SEGMENTS.slice(0, available).flat(), ''].join('\n');
  };
  let transcoder = null;
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    let m;
    if (req.url === '/clave/live/media.m3u8') return res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' }).end(livePlaylist());
    if ((m = req.url.match(/^\/clave\/live\/(media\d+\.ts)$/))) return res.end(fs.readFileSync(path.join(SRC, m[1])));
    if ((m = req.url.match(/^\/clave\/tv-in\/([^/]+)\/([^/]+)$/))) return transcoder.receive(req, res, m[1], m[2]);
    res.writeHead(404).end();
  });
  server.keepAliveTimeout = 65000; // como server.js: ffmpeg sube por una conexión persistente
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}/clave`;
  const outDir = path.join(dir, 'out');
  const logs = [];
  transcoder = createTranscoder({
    input: `${base}/live/media.m3u8`,
    outDir,
    height: 240,
    videoKbps: 300,
    ffmpegPath: FFMPEG,
    log: (line) => logs.push(line),
    remote: { hosts, forward: '127.0.0.1:13999:127.0.0.1:3000', uploadUrl: `${base}/tv-in`, input: `${base}/live/media.m3u8`, command: FFMPEG, sshPath: FAKE_SSH, probeMs: 500 },
  });
  t.after(async () => {
    await transcoder.stop();
    server.closeAllConnections();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const calls = () => (fs.existsSync(sshLog) ? fs.readFileSync(sshLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return {
    transcoder,
    logs,
    outDir,
    setDown,
    // Corridas que arrancaron en un worker (no las pruebas "ssh host true" ni las conexiones rechazadas).
    runs: () => calls().filter((c) => c.pid && c.args[c.args.length - 1] !== 'true'),
    puts: () => requests.filter((r) => r.startsWith('PUT ')),
    // Un ffmpeg de este servidor escribe directo en outDir.
    localFfmpeg: () => spawnSync('pgrep', ['-f', path.join(outDir, 'index.m3u8')]).status === 0,
  };
}

test('ningún worker responde: no transcodifica en este servidor, y arranca en el worker cuando vuelve', { timeout: 150000 }, async (t) => {
  const h = await harness(t, { hosts: ['worker-a'], down: ['worker-a'] });
  h.transcoder.touch();
  assert.equal(await h.transcoder.waitReady(5000), false, 'sin worker no hay imagen');
  assert.ok(!h.localFfmpeg(), 'nunca un ffmpeg en este servidor');
  assert.equal(h.runs().length, 0, 'no corrió nada en el worker caído');
  const waiting = h.logs.filter((l) => /ningún worker responde/.test(l) && /worker-a/.test(l));
  assert.equal(waiting.length, 1, 'el aviso va una vez, no en cada pedido: ' + h.logs.join(' | '));

  // Vuelve el worker con alguien mirando: arranca allá sin esperar otro pedido.
  h.transcoder.touch();
  h.setDown([]);
  await until(() => h.runs().length > 0, 20000, 'una corrida en el worker');
  assert.equal(await h.transcoder.waitReady(40000), true);
  assert.ok(h.puts().some((r) => /\/index\.m3u8$/.test(r)), 'la playlist llega subida desde el worker');
  assert.ok(!h.localFfmpeg());
});

test('con varios workers usa el primero que responde, en el orden de la lista', { timeout: 120000 }, async (t) => {
  const h = await harness(t, { hosts: ['worker-a', 'worker-b'], down: ['worker-a'] });
  h.transcoder.touch();
  assert.equal(await h.transcoder.waitReady(60000), true);
  const runs = h.runs();
  assert.ok(runs.length >= 1 && runs.every((r) => r.host === 'worker-b'), JSON.stringify(runs.map((r) => r.host)));
  assert.ok(!h.localFfmpeg(), 'con un worker vivo no se transcodifica acá');
  assert.ok(h.puts().some((r) => /\/index\.m3u8$/.test(r)));
});

test('si el worker se cae a mitad de la sesión, no pasa a este servidor ni queda en un bucle, y sigue cuando vuelve', { timeout: 150000 }, async (t) => {
  const h = await harness(t, { hosts: ['worker-a'] });
  h.transcoder.touch();
  assert.equal(await h.transcoder.waitReady(60000), true);
  assert.equal(h.runs().length, 1);

  h.setDown(['worker-a']);
  await until(() => h.logs.some((l) => /ningún worker responde/.test(l)), 20000, 'el aviso de que no hay worker');
  // Mientras sigue caído: ni ffmpeg acá ni corridas nuevas allá (sólo las pruebas, que fallan).
  const runs = h.runs().length;
  for (let i = 0; i < 8; i++) {
    h.transcoder.touch();
    assert.ok(!h.localFfmpeg(), 'nunca un ffmpeg en este servidor');
    await sleep(500);
  }
  assert.equal(h.runs().length, runs);

  h.setDown([]);
  await until(() => h.runs().length > runs, 20000, 'otra corrida en el worker al volver');
  assert.ok(!h.localFfmpeg());
});
