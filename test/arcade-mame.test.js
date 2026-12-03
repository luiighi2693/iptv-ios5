'use strict';
// lib/arcade.js con el MAME de verdad (si está instalado): Pong, que no necesita ROMs, de punta a
// punta: lib/arcade.lua adentro de MAME → FIFO → ffmpeg → PNG en multipart. Lento a propósito: Pong simula
// el circuito entero y tarda en arrancar.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const express = require('express');
const { createArcade } = require('../lib/arcade');

const MAME = process.env.MAME_PATH || 'mame';
const hasMame = !spawnSync(MAME, ['-version']).error;
// Un zip vacío pero válido (sólo el registro de fin): Pong no tiene ROMs.
const EMPTY_ZIP = Buffer.concat([Buffer.from('PK\x05\x06', 'latin1'), Buffer.alloc(18)]);

test('Pong con el MAME real: encender, recibir cuadros PNG, mandar una moneda y apagar', { skip: !hasMame && 'MAME no está instalado', timeout: 120000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'arcade-mame-'));
  const dir = path.join(root, 'juegos');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'pong.zip'), EMPTY_ZIP);
  const arcade = createArcade({ dir, dataDir: path.join(root, 'data'), mamePath: MAME, ffmpegPath: process.env.FFMPEG_PATH || 'ffmpeg', log: () => {} });
  const app = express();
  app.use('/arcade', arcade.router);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  arcade.start();
  t.after(async () => {
    await arcade.stop();
    server.closeAllConnections();
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}/arcade`;

  const deadline = Date.now() + 60000;
  let pong;
  while (!(pong = (await (await fetch(`${base}/admin/files`)).json()).games.find((g) => g.file === 'pong.zip' && g.status))) {
    if (Date.now() > deadline) throw new Error('pong.zip nunca se revisó');
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.equal(pong.title, 'Pong (Rev E)');
  assert.equal(pong.status, 'unsupported'); // paddle

  const res = await fetch(`${base}/pong/start`, { method: 'POST' });
  assert.equal(res.status, 200, await res.clone().text());
  // 1552x240 sin girar: se escala a 4:3 con su alto.
  assert.deepEqual(await res.json(), { id: 'pong', vertical: false, width: 320, height: 240 });

  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const IEND = Buffer.from('IEND', 'latin1');
  const frames = await new Promise((resolve, reject) => {
    const found = [];
    let buf = Buffer.alloc(0);
    const req = http.get(`${base}/pong/stream.mjpg`, (r) => {
      r.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        let start, end;
        // Alcanza con buscar IEND: el test sólo cuenta cuadros y mira su encabezado.
        while ((start = buf.indexOf(PNG)) >= 0 && (end = buf.indexOf(IEND, start + 8)) >= 0 && end + 8 <= buf.length) {
          found.push(buf.subarray(start, end + 8));
          buf = buf.subarray(end + 8);
        }
        if (found.length >= 2) {
          req.destroy();
          resolve(found);
        }
      });
      r.on('error', () => {});
    });
    req.on('error', () => {});
    setTimeout(() => reject(new Error(`sólo llegaron ${found.length} cuadros`)), 30000);
  });
  assert.equal(frames[1].readUInt32BE(16), 320, 'ancho del PNG');
  assert.equal(frames[1].readUInt32BE(20), 240, 'alto del PNG');

  assert.equal((await fetch(`${base}/pong/input`, { method: 'POST', body: 'C=1' })).status, 204);
  assert.equal((await fetch(`${base}/pong/input`, { method: 'POST', body: 'C=0' })).status, 204);
  assert.equal((await fetch(`${base}/stop`, { method: 'POST' })).status, 204);
  assert.equal((await fetch(`${base}/pong/input`, { method: 'POST', body: 'C=1' })).status, 409);
});
