#!/usr/bin/env node
'use strict';
// ssh falso para test/transcoder-remote.test.js: anota en FAKE_SSH_LOG con qué argumentos lo
// llamaron y corre el comando remoto (el último argumento) acá mismo, con sh. El "remoto" es esta
// máquina, así que los -R no hacen falta: los puertos ya son locales.
// Como el ssh de verdad, el comando remoto recibe una entrada propia que se cierra cuando este
// proceso muere (no la del que lo lanzó): así se prueba que el ffmpeg remoto se apaga solo.

const { spawn } = require('child_process');
const fs = require('fs');

const args = process.argv.slice(2);
const child = spawn('sh', ['-c', args[args.length - 1]], { stdio: ['pipe', 'inherit', 'inherit'] });
if (process.env.FAKE_SSH_LOG) fs.appendFileSync(process.env.FAKE_SSH_LOG, JSON.stringify({ args, pid: child.pid }) + '\n');
process.stdin.pipe(child.stdin);
child.stdin.on('error', () => {});
child.on('exit', (code) => process.exit(code === null ? 1 : code));
