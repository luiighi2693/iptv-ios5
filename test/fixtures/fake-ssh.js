#!/usr/bin/env node
'use strict';
// ssh falso para los tests del transcodificador remoto: anota en FAKE_SSH_LOG con qué argumentos lo
// llamaron y corre el comando remoto (el último argumento) acá mismo, con sh. El "remoto" es esta
// máquina, así que los -R no hacen falta: los puertos ya son locales.
// Como el ssh de verdad, el comando remoto recibe una entrada propia que se cierra cuando este
// proceso muere (no la del que lo lanzó): así se prueba que el ffmpeg remoto se apaga solo.
// FAKE_SSH_DOWN: un archivo con un host por línea. Un host listado no responde (sale con 255, como
// ssh sin conexión); si aparece en la lista mientras corre un comando, se corta (también 255).

const { spawn } = require('child_process');
const fs = require('fs');

const args = process.argv.slice(2);
const host = args[args.length - 2];
const isDown = () => {
  const file = process.env.FAKE_SSH_DOWN;
  return Boolean(file && fs.existsSync(file) && fs.readFileSync(file, 'utf8').split('\n').map((h) => h.trim()).includes(host));
};

if (isDown()) {
  if (process.env.FAKE_SSH_LOG) fs.appendFileSync(process.env.FAKE_SSH_LOG, JSON.stringify({ args, host, refused: true }) + '\n');
  process.stderr.write(`ssh: connect to host ${host} port 22: Connection refused\n`);
  process.exit(255);
}

// En su propio grupo de procesos: si el worker "se cae", se va todo lo que corría ahí.
const child = spawn('sh', ['-c', args[args.length - 1]], { stdio: ['pipe', 'inherit', 'inherit'], detached: true });
if (process.env.FAKE_SSH_LOG) fs.appendFileSync(process.env.FAKE_SSH_LOG, JSON.stringify({ args, host, pid: child.pid }) + '\n');
process.stdin.pipe(child.stdin);
child.stdin.on('error', () => {});
child.on('exit', (code) => process.exit(code === null ? 1 : code));
const watch = setInterval(() => {
  if (!isDown()) return;
  clearInterval(watch);
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // ya terminó
  }
  process.stderr.write(`Connection to ${host} closed by remote host.\n`);
  process.exit(255);
}, 200);
watch.unref();
