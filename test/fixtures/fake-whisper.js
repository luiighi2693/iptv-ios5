#!/usr/bin/env node
'use strict';
// whisper-cli falso: anota sus argumentos en FAKE_WHISPER_LOG y, según FAKE_WHISPER_SAYS,
// imprime la línea de idioma detectado como whisper.cpp (por stderr) o no detecta nada.
const fs = require('fs');

const args = process.argv.slice(2);
if (process.env.FAKE_WHISPER_LOG) fs.appendFileSync(process.env.FAKE_WHISPER_LOG, JSON.stringify(args) + '\n');
const wav = args[args.indexOf('-f') + 1];
if (!wav || !fs.existsSync(wav)) {
  process.stderr.write('error: input file not found\n');
  process.exit(2);
}
const says = process.env.FAKE_WHISPER_SAYS || '';
process.stderr.write('whisper_init_from_file_with_params_no_state: loading model from \'x\'\n');
if (says) process.stderr.write(`whisper_full_with_state: auto-detected language: ${says}\n`);
process.exit(0);
