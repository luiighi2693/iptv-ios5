'use strict';
// Respaldo del transcodificador remoto: con una lista de workers (TRANSCODE_REMOTE=vzla,otro) se
// usa el primero que responde; si ninguno responde, se transcodifica en este servidor, y cuando un
// worker vuelve la transcodificación pasa otra vez allá. ssh es falso (corre todo acá; un host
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

test('ningún worker responde: transcodifica acá (respaldo), y vuelve al worker cuando aparece', { timeout: 150000 }, async (t) => {
  const h = await harness(t, { hosts: ['worker-a'], down: ['worker-a'] });
  h.transcoder.touch();
  assert.equal(await h.transcoder.waitReady(60000), true, 'el respaldo nunca estuvo listo');
  assert.ok(h.localFfmpeg(), 'el respaldo es un ffmpeg en este servidor');
  assert.equal(h.runs().length, 0, 'no corrió nada en el worker caído');
  assert.equal(h.puts().length, 0);
  assert.ok(h.logs.some((l) => /respaldo/i.test(l) && /worker-a/.test(l)), h.logs.join('\n'));

  // Vuelve el worker: la transcodificación pasa allá y el ffmpeg de acá se apaga.
  h.setDown([]);
  await until(() => h.runs().length > 0, 20000, 'una corrida en el worker');
  await until(() => h.puts().some((r) => /\/index\.m3u8$/.test(r)), 40000, 'una playlist subida desde el worker');
  await until(() => !h.localFfmpeg(), 10000, 'que se apague el ffmpeg de este servidor');
  assert.ok(h.logs.some((l) => /worker-a/.test(l) && /volvi/i.test(l)), h.logs.join('\n'));
  assert.equal(await h.transcoder.waitReady(30000), true);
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

test('si el worker se cae a mitad de la sesión, sigue en este servidor sin quedar en un bucle', { timeout: 150000 }, async (t) => {
  const h = await harness(t, { hosts: ['worker-a'] });
  h.transcoder.touch();
  assert.equal(await h.transcoder.waitReady(60000), true);
  assert.equal(h.runs().length, 1);
  assert.ok(!h.localFfmpeg());

  h.setDown(['worker-a']);
  await until(() => h.localFfmpeg(), 20000, 'que el respaldo arranque en este servidor');
  const index = path.join(h.outDir, 'index.m3u8');
  const before = fs.statSync(index).mtimeMs;
  await until(() => fs.statSync(index).mtimeMs > before, 30000, 'una playlist nueva escrita por el respaldo');
  assert.equal(await h.transcoder.waitReady(30000), true);

  // Mientras el worker sigue caído no se le lanzan más corridas (sólo las pruebas, que fallan).
  const runs = h.runs().length;
  await sleep(4000);
  assert.equal(h.runs().length, runs);
  assert.ok(h.localFfmpeg());
});
