'use strict';
// Detección de idioma "de oído" con whisper.cpp para canales que no declaran pistas de audio:
// ffmpeg graba unos segundos a WAV mono de 16 kHz, whisper-cli detecta el idioma y un trabajador
// en segundo plano recorre los candidatos de a tandas y guarda lo escuchado en disco.

const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { normalizeLang } = require('./audio-langs');
const { writeAtomic } = require('./channels');

const DETECTED_RE = /auto-detected language:\s*([a-zA-Z0-9_-]+)\s*\(p\s*=\s*(\d+(?:\.\d+)?)\)/;
const WHISPER_TIMEOUT_MS = 120 * 1000;
const DAY_MS = 86400 * 1000;
const DEFAULT_RECHECK_MS = 30 * DAY_MS;
const DEFAULT_RETRY_MS = 7 * DAY_MS;
const DEFAULT_IDLE_MS = 5 * 60 * 1000;

let wavSeq = 0;

function parseDetectedLanguage(text) {
  if (typeof text !== 'string') return null;
  const m = DETECTED_RE.exec(text);
  if (!m) return null;
  const lang = normalizeLang(m[1]);
  const p = Number(m[2]);
  if (lang === 'und' || !Number.isFinite(p)) return null;
  return { lang, p };
}

function runNice(bin, args, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn('/usr/bin/nice', ['-n', '15', bin, ...args], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      return resolve({ code: -1, out: '' });
    }
    let out = '';
    let settled = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, out });
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
    }, timeoutMs);
    timer.unref();

    const onData = (chunk) => {
      if (out.length < 1024 * 1024) out += chunk.toString('utf8');
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', () => finish(-1));
    child.on('close', (code, signal) => finish(signal ? -1 : (code ?? -1)));
  });
}

function createLangDetector({
  ffmpegPath = 'ffmpeg',
  whisperPath,
  modelPath,
  sampleSeconds = 20,
  threads = 2,
  tmpDir = os.tmpdir(),
  log = console.log,
}) {
  async function detect(source) {
    if (!source || !source.url || !ffmpegPath || !whisperPath || !modelPath) return null;
    const headers = source.headers || {};
    const wav = path.join(tmpDir, `langid-${process.pid}-${++wavSeq}-${crypto.randomBytes(4).toString('hex')}.wav`);
    try {
      fs.mkdirSync(tmpDir, { recursive: true });
      const captureArgs = [
        '-hide_banner', '-loglevel', 'error', '-nostdin',
        ...(headers['user-agent'] ? ['-user_agent', String(headers['user-agent'])] : []),
        ...(headers.referer ? ['-headers', `Referer: ${headers.referer}\r\n`] : []),
        '-t', String(sampleSeconds),
        '-i', String(source.url),
        '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-y', wav,
      ];
      const cap = await runNice(ffmpegPath, captureArgs, (Number(sampleSeconds) + 40) * 1000);
      if (cap.code !== 0 || !fs.existsSync(wav)) return null;

      const whisperArgs = ['-m', modelPath, '-f', wav, '-dl', '-t', String(threads)];
      const wh = await runNice(whisperPath, whisperArgs, WHISPER_TIMEOUT_MS);
      if (wh.code !== 0) return null;
      return parseDetectedLanguage(wh.out);
    } catch (err) {
      if (log) log(`[idioma] error al detectar: ${err.message}`);
      return null;
    } finally {
      try {
        fs.rmSync(wav, { force: true });
      } catch {
        // ya no está
      }
    }
  }

  return { detect };
}

function readHeard(file) {
  if (!file) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  } catch {
    // primera vez o archivo ilegible
  }
  return {};
}

function createHearing({
  file,
  candidates,
  sourceOf,
  detect,
  minProbability = 0.6,
  // Idiomas creíbles para el catálogo (Set o null = todos). Con música o una placa fija, whisper
  // "escucha" cualquier cosa con probabilidad alta (visto: chino con 0,79 en un canal dominicano).
  accept = null,
  recheckMs = DEFAULT_RECHECK_MS,
  retryMs = DEFAULT_RETRY_MS,
  batch = 10,
  idleMs = DEFAULT_IDLE_MS,
  now = Date.now,
  log = console.log,
}) {
  const heard = readHeard(file);
  let running = false;
  let runId = 0;
  let idleTimer = null;
  let wakeIdle = null;

  function isDue(entry, ts) {
    if (!entry) return true;
    const wait = entry.lang ? recheckMs : retryMs;
    return ts - entry.at >= wait;
  }

  async function runOnce() {
    const startedRunning = running;
    const ts = now();
    const list = candidates ? candidates() : [];
    const due = [];
    const seen = new Set();
    for (const channel of list) {
      if (!channel || !channel.id || seen.has(channel.id)) continue;
      seen.add(channel.id);
      const prev = Object.hasOwn(heard, channel.id) ? heard[channel.id] : null;
      if (isDue(prev, ts)) {
        due.push(channel);
        if (due.length >= batch) break;
      }
    }

    let processed = 0;
    for (const channel of due) {
      if (startedRunning && !running) break;
      let result = null;
      try {
        const source = await sourceOf(channel);
        result = await detect(source);
      } catch (err) {
        if (log) log(`[idioma] ${channel.name || channel.id}: ${err.message}`);
        result = null;
      }
      const at = now();
      if (result && result.lang) {
        const p = Number(result.p);
        heard[channel.id] = { lang: result.lang, p: Number.isFinite(p) ? p : 0, at };
      } else {
        heard[channel.id] = { lang: null, p: 0, at };
      }
      processed++;
    }

    if (processed > 0 && file) {
      writeAtomic(file, heard, (err) => log && log('[idioma] no pude guardar:', err.message));
    }
    return processed;
  }

  function languageOf(id) {
    const entry = Object.hasOwn(heard, id) ? heard[id] : null;
    if (!entry || !entry.lang || !(entry.p >= minProbability)) return '';
    if (accept && !accept.has(entry.lang)) return '';
    return entry.lang;
  }

  function sleepIdle() {
    return new Promise((resolve) => {
      wakeIdle = resolve;
      idleTimer = setTimeout(() => {
        idleTimer = null;
        wakeIdle = null;
        resolve();
      }, idleMs);
      idleTimer.unref();
    });
  }

  function start() {
    if (running) return;
    running = true;
    const myRun = ++runId;
    (async () => {
      while (running && runId === myRun) {
        let processed = 0;
        try {
          processed = await runOnce();
        } catch (err) {
          if (log) log(`[idioma] ${err.message}`);
        }
        if (!running || runId !== myRun) break;
        if (processed === 0) await sleepIdle();
      }
    })();
  }

  function stop() {
    running = false;
    runId++;
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (wakeIdle) {
      const wake = wakeIdle;
      wakeIdle = null;
      wake();
    }
  }

  return { start, stop, runOnce, languageOf };
}

module.exports = { parseDetectedLanguage, createLangDetector, createHearing };
