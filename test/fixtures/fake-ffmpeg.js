#!/usr/bin/env node
'use strict';
// ffmpeg falso para los tests del transcodificador: anota sus argumentos (una línea JSON por
// arranque) en FAKE_FFMPEG_LOG. Si el input termina en FAKE_FFMPEG_NO_AUDIO_ON, se queja como
// ffmpeg cuando la pista de audio pedida no existe y sale con 234; si no, queda corriendo
// hasta que lo maten.
const fs = require('fs');

const args = process.argv.slice(2);
if (process.env.FAKE_FFMPEG_LOG) fs.appendFileSync(process.env.FAKE_FFMPEG_LOG, JSON.stringify(args) + '\n');
const input = args[args.indexOf('-i') + 1] || '';
const noAudio = process.env.FAKE_FFMPEG_NO_AUDIO_ON;
if (noAudio && input.endsWith(noAudio)) {
  const map = args.find((a, i) => args[i - 1] === '-map' && a.startsWith('0:a')) || '0:a:0';
  process.stderr.write(`Stream map '${map}' matches no streams.\nTo ignore this, add a trailing '?' to the map.\n`);
  process.exit(234);
}
setInterval(() => {}, 1000);
process.on('SIGTERM', () => process.exit(0));
