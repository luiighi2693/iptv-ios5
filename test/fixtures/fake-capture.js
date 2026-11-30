#!/usr/bin/env node
'use strict';
// ffmpeg falso para grabar audio: anota sus argumentos en FAKE_CAPTURE_LOG y escribe un WAV
// chiquito en el último argumento. Con FAKE_CAPTURE_FAIL=1 sale con error sin escribir nada.
const fs = require('fs');

const args = process.argv.slice(2);
if (process.env.FAKE_CAPTURE_LOG) fs.appendFileSync(process.env.FAKE_CAPTURE_LOG, JSON.stringify(args) + '\n');
if (process.env.FAKE_CAPTURE_FAIL === '1') {
  process.stderr.write('Server returned 404 Not Found\n');
  process.exit(1);
}
fs.writeFileSync(args[args.length - 1], Buffer.from('RIFF....WAVEfmt '));
process.exit(0);
