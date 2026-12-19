'use strict';
// Transcodificar en otra máquina (TRANSCODE_REMOTE): ffmpeg corre por ssh en un worker, lee el
// canal del proxy de este puente por un túnel (-R) y sube la salida HLS por HTTP PUT, que acá se
// guarda en la misma carpeta de siempre. ssh es falso (corre el comando acá mismo) y ffmpeg es el
// de verdad, contra un canal en vivo simulado.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { createTranscoder, ffmpegArgs } = require('../lib/transcoder');

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const FAKE_SSH = path.join(__dirname, 'fixtures', 'fake-ssh.js');

async function until(check, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timeout esperando: ${label}`);
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('ffmpegArgs con upload: la salida HLS va por HTTP PUT a <upload>/…, sin temp_file', () => {
  const upload = 'http://127.0.0.1:13000/clave/tv-in/ab12';
  const args = ffmpegArgs({ input: 'http://127.0.0.1:13000/clave/live/media.m3u8', outDir: '/tmp/x', upload });
  const after = (flag) => args[args.indexOf(flag) + 1];
  assert.equal(after('-method'), 'PUT');
  // Con -http_persistent: sin él, el muxer HLS nunca termina el PUT de un segmento (sólo llegan las
  // playlists; probado con ffmpeg 9). El servidor tiene que tolerar la conexión quieta (server.js).
  assert.equal(after('-http_persistent'), '1');
  assert.equal(after('-hls_segment_filename'), `${upload}/seg_%d.ts`);
  assert.equal(args[args.length - 1], `${upload}/index.m3u8`);
  assert.doesNotMatch(after('-hls_flags'), /temp_file/, 'temp_file es para archivos locales (renombra)');
  assert.match(after('-hls_flags'), /delete_segments/);

  // Sin upload, como siempre: archivos en outDir.
  const local = ffmpegArgs({ input: 'in.m3u8', outDir: '/tmp/x' });
  assert.equal(local[local.length - 1], path.join('/tmp/x', 'index.m3u8'));
  assert.ok(!local.includes('-method'));
  assert.match(local[local.indexOf('-hls_flags') + 1], /temp_file/);
});

test('una playlist subida no se publica hasta que llegaron los segmentos que nombra (con tope)', { timeout: 60000 }, async (t) => {
  // ffmpeg sube el segmento y la playlist por conexiones distintas sin esperar la respuesta del
  // primero: si la playlist se publica antes, el iPad pide un segmento que todavía no está (404).
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'transcoder-orden-'));
  const sshLog = path.join(dir, 'ssh.jsonl');
  process.env.FAKE_SSH_LOG = sshLog;
  let transcoder = null;
  const server = http.createServer((req, res) => {
    const m = req.url.match(/^\/tv-in\/([^/]+)\/([^/]+)$/);
    if (m) return transcoder.receive(req, res, m[1], m[2]);
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const outDir = path.join(dir, 'out');
  // Un "ffmpeg" remoto que no hace nada: las subidas las hace el test.
  transcoder = createTranscoder({
    input: 'http://127.0.0.1:1/live/media.m3u8',
    outDir,
    log: () => {},
    remote: { hosts: ['worker-falso'], forward: '127.0.0.1:13999:127.0.0.1:3000', uploadUrl: `${base}/tv-in`, input: 'http://127.0.0.1:1/live/media.m3u8', command: "sh -c 'sleep 60' ffmpeg", sshPath: FAKE_SSH },
  });
  t.after(async () => {
    await transcoder.stop();
    server.closeAllConnections();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  transcoder.touch();
  const run = await until(() => {
    const text = fs.existsSync(sshLog) ? fs.readFileSync(sshLog, 'utf8') : '';
    return (text.match(/\/tv-in\/(\w+)\//) || [])[1];
  }, 10000, 'que arranque la corrida');
  const put = (file, body) => fetch(`${base}/tv-in/${run}/${file}`, { method: 'PUT', body });
  const index = path.join(outDir, 'index.m3u8');
  const playlist = '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\nseg_1.ts\n#EXTINF:4.0,\nseg_2.ts\n';

  assert.equal((await put('seg_1.ts', 'G'.repeat(188))).status, 201);
  const pending = put('index.m3u8', playlist); // seg_2 todavía no llegó
  await new Promise((r) => setTimeout(r, 400));
  assert.ok(!fs.existsSync(index), 'publicó una playlist que nombra un segmento que no está');
  assert.equal((await put('seg_2.ts', 'G'.repeat(188))).status, 201);
  assert.equal((await pending).status, 201);
  assert.equal(fs.readFileSync(index, 'utf8'), playlist);

  // Si un segmento no llega nunca, la playlist se publica igual en unos segundos: el canal no se traba.
  const started = Date.now();
  const late = playlist + '#EXTINF:4.0,\nseg_3.ts\n';
  assert.equal((await put('index.m3u8', late)).status, 201);
  assert.ok(Date.now() - started < 8000, 'tardó demasiado en rendirse');
  assert.equal(fs.readFileSync(index, 'utf8'), late);
});

test('ffmpeg en el worker por ssh: lee por el túnel, sube por PUT, sólo la corrida vigente, y se apaga con stop()', { timeout: 120000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'transcoder-remote-'));
  const sshLog = path.join(dir, 'ssh.jsonl');
  process.env.FAKE_SSH_LOG = sshLog;

  // Un canal de 40 s en segmentos de 2 s, servido como en vivo: la playlist crece con el tiempo.
  const src = path.join(dir, 'src');
  fs.mkdirSync(src);
  const made = spawnSync(FFMPEG, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440',
    '-t', '40', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '60', '-c:a', 'aac', '-f', 'hls', '-hls_time', '2', '-hls_list_size', '0',
    path.join(src, 'media.m3u8')]);
  assert.equal(made.status, 0, String(made.stderr));
  const lines = fs.readFileSync(path.join(src, 'media.m3u8'), 'utf8').split('\n');
  const segments = lines.map((l, i) => (l.startsWith('#EXTINF') ? [l, lines[i + 1]] : null)).filter(Boolean);
  const t0 = Date.now();
  const livePlaylist = () => {
    const available = Math.min(segments.length, 3 + Math.floor((Date.now() - t0) / 2000));
    return ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:2', '#EXT-X-MEDIA-SEQUENCE:0', ...segments.slice(0, available).flat(), ''].join('\n');
  };

  let transcoder = null;
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    let m;
    if (req.url === '/clave/live/media.m3u8') return res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' }).end(livePlaylist());
    if ((m = req.url.match(/^\/clave\/live\/(media\d+\.ts)$/))) return res.end(fs.readFileSync(path.join(src, m[1])));
    if ((m = req.url.match(/^\/clave\/tv-in\/([^/]+)\/([^/]+)$/))) return transcoder.receive(req, res, m[1], m[2]);
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}/clave`;
  const outDir = path.join(dir, 'out');
  transcoder = createTranscoder({
    input: `${base}/live/media.m3u8`,
    outDir,
    height: 240,
    videoKbps: 300,
    log: () => {},
    remote: { hosts: ['worker-falso'], forward: '127.0.0.1:13999:127.0.0.1:3000', uploadUrl: `${base}/tv-in`, input: `${base}/live/media.m3u8`, command: FFMPEG, sshPath: FAKE_SSH },
  });
  t.after(async () => {
    await transcoder.stop();
    server.closeAllConnections();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  transcoder.touch();
  assert.equal(await transcoder.waitReady(60000), true, 'la playlist subida por PUT nunca estuvo lista');

  // ssh: el worker, el túnel, sin preguntas (BatchMode) y sin seguir si el túnel no se pudo abrir.
  // Las llamadas que terminan en "true" son las pruebas de si el worker responde; ésta es la corrida.
  const calls = fs.readFileSync(sshLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((c) => c.args[c.args.length - 1] !== 'true');
  const { args, pid } = calls[calls.length - 1];
  assert.ok(args.includes('worker-falso'), args.join(' '));
  assert.equal(args[args.indexOf('-R') + 1], '127.0.0.1:13999:127.0.0.1:3000');
  for (const option of ['BatchMode=yes', 'ExitOnForwardFailure=yes']) assert.ok(args.includes(option), `falta -o ${option}`);
  const run = (args[args.length - 1].match(/\/tv-in\/(\w+)\//) || [])[1];
  assert.ok(run, 'el comando remoto sube a /tv-in/<corrida>/');

  // Lo que subió quedó en outDir, como si lo hubiera escrito un ffmpeg local.
  const playlist = fs.readFileSync(path.join(outDir, 'index.m3u8'), 'utf8');
  const uploaded = playlist.split('\n').filter((l) => /^seg_\d+\.ts$/.test(l));
  assert.ok(uploaded.length >= 2, playlist);
  for (const seg of uploaded) assert.equal(fs.readFileSync(path.join(outDir, seg))[0], 0x47, `${seg} no es MPEG-TS`);
  assert.ok(requests.some((r) => r === `PUT /clave/tv-in/${run}/index.m3u8`), requests.filter((r) => !r.startsWith('GET')).join(' | '));

  // Sólo la corrida vigente escribe: un ffmpeg viejo que todavía cierra no pisa el canal nuevo.
  const send = (method, url, body) => fetch(`${base}/tv-in/${url}`, { method, body });
  let res = await send('PUT', 'vieja0/index.m3u8', '#EXTM3U\n');
  assert.equal(res.status, 409);
  assert.equal(fs.readFileSync(path.join(outDir, 'index.m3u8'), 'utf8').includes('#EXTINF'), true);
  for (const bad of ['evil.sh', 'index.m3u8.tmp', '..%2Fx.ts', 'seg_x.ts']) {
    res = await send('PUT', `${run}/${bad}`, 'x');
    assert.equal(res.status, 404, bad);
  }
  assert.deepEqual(fs.readdirSync(outDir).filter((f) => !/^(index\.m3u8|seg_\d+\.ts)$/.test(f)), [], 'nada fuera de index.m3u8 y seg_N.ts');
  res = await send('DELETE', `${run}/${uploaded[0]}`);
  assert.equal(res.status, 204);
  assert.ok(!fs.existsSync(path.join(outDir, uploaded[0])));

  // stop(): se corta el ssh y, del otro lado, se apaga ffmpeg (no queda corriendo en el worker).
  await transcoder.stop();
  await until(() => !alive(pid), 10000, 'que el comando remoto termine');
  await until(() => spawnSync('pgrep', ['-f', `${base}/tv-in`]).status === 1, 10000, 'que no quede ningún ffmpeg remoto');
});
