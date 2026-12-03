#!/usr/bin/env node
'use strict';
// MAME falso para los tests de lib/arcade.js. Imita lo que el servidor usa del real:
//   mame -listxml <juego>                        → XML del juego (o "No matching machines", salida 5)
//   mame -rompath <dir> -verifyroms <juego>      → "romset <juego> is good" / "is bad" / "not found!"
//   mame <juego> -rompath <dir> ... -autoboot_script <lua>   (el juego va primero, como en el prototipo)
//     → hace lo que hace lib/arcade.lua: escribe "ancho alto" en ARCADE_META, manda cuadros BGRA por
//       la FIFO ARCADE_OUT (mitad izquierda roja, derecha azul, para ver hacia dónde se giran) y lee
//       los controles de ARCADE_IN.
// Anota lo que pasa, una línea por evento, en FAKE_MAME_LOG: "start <juego> <pid> <args JSON>",
// "env <ARCADE_EVERY>" e "in <contenido de ARCADE_IN>" cada vez que cambia.
// Para probar los casos raros: un zip que dice "BAD" no verifica; un zip que dice "SPLIT" necesita el
// zip del juego padre (romof); el juego "roto" verifica pero se cae al arrancar.

const fs = require('fs');
const path = require('path');

const GAMES = {
  pacman: { title: 'Pac-Man (Midway)', year: '1980', maker: 'Namco (Midway license)', rotate: 90, w: 288, h: 224, romof: 'puckman', control: '<control type="joy" player="1" ways="4"/>' },
  puckman: { title: 'PuckMan (Japan set 1)', year: '1980', maker: 'Namco', rotate: 90, w: 288, h: 224, control: '<control type="joy" player="1" ways="4"/>' },
  galaga: { title: 'Galaga (Namco rev. B)', year: '1981', maker: 'Namco', rotate: 90, w: 288, h: 224, control: '<control type="joy" player="1" buttons="1" ways="2"/>' },
  pong: { title: 'Pong (Rev E)', year: '1972', maker: 'Atari', rotate: 0, w: 1552, h: 240, control: '<control type="paddle" player="1" minimum="0" maximum="255"/>' },
  sf2: { title: 'Street Fighter II: The World Warrior (World 910522)', year: '1991', maker: 'Capcom', rotate: 0, w: 384, h: 224, control: '<control type="joy" player="1" buttons="6" ways="8"/>' },
  roto: { title: 'Juego Roto &amp; Cía', year: '1999', maker: 'Nadie', rotate: 0, w: 320, h: 240, control: '<control type="joy" player="1" buttons="1" ways="8"/>' },
  namco51: { device: true, title: 'Namco 51xx' },
  neogeo: { bios: true, title: 'Neo-Geo MV-6F', year: '1990', maker: 'SNK' },
};

const args = process.argv.slice(2);
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const logLine = (line) => process.env.FAKE_MAME_LOG && fs.appendFileSync(process.env.FAKE_MAME_LOG, line + '\n');

if (args.includes('-listxml')) {
  const name = opt('-listxml');
  const g = GAMES[name];
  if (!g) {
    process.stderr.write(`No matching machines found for '${name}'\n`);
    process.exit(5);
  }
  const attrs = `name="${name}"${g.device ? ' isdevice="yes" runnable="no"' : ''}${g.bios ? ' isbios="yes"' : ''}${g.romof ? ` cloneof="${g.romof}" romof="${g.romof}"` : ''}`;
  const body = g.device
    ? `\t\t<description>${g.title}</description>\n`
    : `\t\t<description>${g.title}</description>\n\t\t<year>${g.year}</year>\n\t\t<manufacturer>${g.maker}</manufacturer>\n` +
      `\t\t<rom name="x.bin" size="4096" crc="00000000"/>\n` +
      (g.bios ? '' : `\t\t<display tag="screen" type="raster" rotate="${g.rotate}" width="${g.w}" height="${g.h}" refresh="60.000000"/>\n` +
        `\t\t<input players="2" coins="2">\n\t\t\t${g.control}\n\t\t</input>\n`) +
      `\t\t<driver status="good" emulation="good" savestate="supported"/>\n`;
  process.stdout.write(`<?xml version="1.0"?>\n<mame build="0.289 (falso)">\n\t<machine ${attrs}>\n${body}\t</machine>\n</mame>\n`);
  process.exit(0);
}

const romFile = (name) => path.join(opt('-rompath') || '.', `${name}.zip`);
const romText = (name) => (fs.existsSync(romFile(name)) ? fs.readFileSync(romFile(name), 'latin1') : null);
function verify(name) {
  const text = romText(name);
  if (text === null) return 'missing';
  const g = GAMES[name];
  if (text.includes('BAD')) return 'bad';
  if (text.includes('SPLIT') && g && g.romof && romText(g.romof) === null) return 'bad';
  return 'good';
}

if (args.includes('-verifyroms')) {
  const name = opt('-verifyroms');
  const result = verify(name);
  if (result === 'missing') {
    process.stdout.write(`romset "${name}" not found!\n`);
    process.exit(2);
  }
  const parent = GAMES[name] && GAMES[name].romof ? ` [${GAMES[name].romof}]` : '';
  if (result === 'bad') {
    process.stdout.write(`${name.padEnd(12)}: x.bin (4096 bytes) - NOT FOUND\nromset ${name}${parent} is bad\n0 romsets found, 0 were OK.\n`);
    process.exit(2);
  }
  process.stdout.write(`romset ${name}${parent} is good\n1 romsets found, 1 were OK.\n`);
  process.exit(0);
}

// ---- Correr un juego
const name = args[0];
const g = GAMES[name];
logLine(`start ${name} ${process.pid} ${JSON.stringify(args)}`);
logLine(`env ${process.env.ARCADE_EVERY}`);
const script = opt('-autoboot_script');
if (!script || !fs.existsSync(script)) {
  process.stderr.write(`Fatal error: no encuentro el script ${script}\n`);
  process.exit(3);
}
if (!g || g.device || g.bios || verify(name) !== 'good') {
  process.stderr.write('x.bin NOT FOUND (tried in ' + name + ')\nFatal error: Required files are missing, the machine cannot be run.\n');
  process.exit(2);
}
if (name === 'roto') {
  process.stderr.write('Fatal error: el juego roto se cayó al arrancar\n');
  process.exit(1);
}

const { ARCADE_META, ARCADE_OUT, ARCADE_IN } = process.env;
fs.writeFileSync(ARCADE_META + '.tmp', `${g.w} ${g.h}\n`);
fs.renameSync(ARCADE_META + '.tmp', ARCADE_META);
const frame = Buffer.alloc(g.w * g.h * 4);
for (let y = 0; y < g.h; y++) {
  for (let x = 0; x < g.w; x++) {
    const o = (y * g.w + x) * 4;
    if (x < g.w / 2) frame.set([0, 0, 255, 255], o); // BGRA: rojo
    else frame.set([255, 0, 0, 255], o); // azul
  }
}
const out = fs.openSync(ARCADE_OUT, 'w'); // se bloquea hasta que ffmpeg abre la FIFO, como el Lua
let lastInput = null;
setInterval(() => {
  let input = '';
  try {
    input = fs.readFileSync(ARCADE_IN, 'utf8').trim();
  } catch {
    // todavía no hay archivo de controles
  }
  if (input && input !== lastInput) logLine(`in ${input}`);
  lastInput = input || lastInput;
  try {
    fs.writeSync(out, frame);
  } catch {
    process.exit(0); // ffmpeg cerró la FIFO
  }
}, 1000 / 30);
