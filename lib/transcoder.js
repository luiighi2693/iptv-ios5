'use strict';
// Transcodificación opcional (TRANSCODE=1) para canales que el iPad 1 no decodifica
// (1080p, 60 fps, High Profile, HEVC, fMP4). ffmpeg lee del propio proxy local, así que
// hereda gratis los headers y la rotación de tokens. Arranca cuando alguien mira y se
// apaga solo después de idleMs sin pedidos: no quema CPU ni ancho de banda de gusto.

const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const MAX_SILENT_STARTS = 10; // ~40 s de reintentos: más que cualquier cortina o publicidad muda
const STALL_MS = 20000; // 5 segmentos sin novedades con ffmpeg vivo: está trabado
const START_TIMEOUT_MS = 45000;
const WATCHDOG_MS = 5000;
const KEEP_SEGMENTS_MS = 120000;
const FRESH_MS = 15000; // ffmpeg reescribe la playlist con cada segmento (4 s)
const MAX_UPLOAD_BYTES = 64 * 1024 * 1024;
const SEGMENT_WAIT_MS = 3000; // cuánto espera una playlist subida a los segmentos que nombra
const DEFAULT_PROBE_MS = 30000;
const PROBE_SSH_OPTIONS = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5'];
const SSH_OPTIONS = [
  '-o', 'BatchMode=yes',
  '-o', 'ExitOnForwardFailure=yes',
  '-o', 'ServerAliveInterval=10',
  '-o', 'ServerAliveCountMax=3',
];

function createTranscoder({ input, audioInput = null, outDir, height = 480, videoKbps = 1200, idleMs = 60000, ffmpegPath = 'ffmpeg', remote = null, hasInput = () => true, audioTrack = null, log = console.log, stallMs = STALL_MS, startTimeoutMs = START_TIMEOUT_MS, watchdogMs = WATCHDOG_MS, freshMs = FRESH_MS }) {
  const playlist = path.join(outDir, 'index.m3u8');
  const remoteHosts = remote && Array.isArray(remote.hosts) ? remote.hosts.filter(Boolean) : [];
  const hasRemote = remoteHosts.length > 0;
  const sshPath = (hasRemote && remote.sshPath) || 'ssh';
  const workers = hasRemote
    ? remoteHosts.map((host) => ({ host, up: true, okStreak: 0, probing: false, gen: 0 }))
    : [];
  const killed = new WeakSet();
  let proc = null;
  let dying = null; // el ffmpeg del canal anterior, mientras termina de cerrar
  let currentRun = null; // corrida vigente en modo remoto: sólo ella puede escribir en outDir
  let activeRestart = null; // reinicio inmediato del proceso vigente (p. ej. volver al worker)
  let missing = false;
  let lastTouch = 0;
  let idleTimer = null;
  let restartTimer = null;
  let keepOutput = false; // el próximo arranque es un reinicio del mismo canal

  // ffmpeg decide qué pistas hay en los primeros segundos: si arranca en un clip mudo, toda la
  // sesión sale muda aunque el audio vuelva. Por eso el audio es obligatorio (si falta, ffmpeg
  // falla y reintentamos en unos segundos, cuando el clip mudo ya pasó). Después de
  // MAX_SILENT_STARTS intentos así asumimos que el canal no tiene audio y seguimos sin él.
  let silentStarts = 0;

  // Hay canales (FOX Sports en Pluto) cuya variante trae sólo video: el audio va en una pista
  // aparte que lista la master. Si la variante sale sin audio, se prueba con audioInput (la
  // master) y se sigue con ella hasta el próximo cambio de canal.
  let separateAudio = false;

  // Tras un cambio de pistas se arranca en el último segmento: el live normal arranca 3 antes
  // del borde, todavía con la pista vieja, y volvería a ver el cambio en un loop de reinicios.
  let fromLiveEdge = false;

  function args(run) {
    const raw = audioTrack ? audioTrack(separateAudio) : 0;
    const audioIndex = Number.isInteger(raw) && raw >= 0 ? raw : 0;
    const srcInput = run ? remote.input || input : input;
    const srcAudioInput = run ? remote.audioInput ?? null : audioInput;
    return ffmpegArgs({
      input: separateAudio && srcAudioInput ? srcAudioInput : srcInput,
      outDir, height, videoKbps,
      requireAudio: silentStarts < MAX_SILENT_STARTS,
      audioIndex,
      liveStartIndex: fromLiveEdge ? -1 : null,
      upload: run ? `${remote.uploadUrl}/${run}` : null,
    });
  }

  function wanted() {
    return Date.now() - lastTouch < idleMs;
  }

  function lastSegment() {
    try {
      return fs.readFileSync(playlist, 'utf8').trim().split('\n').pop();
    } catch {
      return null;
    }
  }

  // En un reinicio del mismo canal se conservan los segmentos recientes: el iPad sigue con la
  // playlist anterior hasta que la corrida nueva escriba la suya (numeración por epoch más
  // discont_start: le llega un salto hacia adelante, no una playlist que desaparece).
  function prepareOutput(keep) {
    if (!keep) fs.rmSync(outDir, { recursive: true, force: true });
    fs.mkdirSync(outDir, { recursive: true });
    if (!keep) return;
    const cutoff = Date.now() - KEEP_SEGMENTS_MS;
    for (const name of fs.readdirSync(outDir)) {
      const file = path.join(outDir, name);
      try {
        if (fs.statSync(file).mtimeMs < cutoff) fs.unlinkSync(file);
      } catch {
        // ya no está
      }
    }
  }

  function terminate(child) {
    killed.add(child);
    child.kill('SIGTERM');
    setTimeout(() => child.exitCode === null && child.signalCode === null && child.kill('SIGKILL'), 5000).unref();
  }

  function probeHost(worker) {
    if (worker.probing) return;
    worker.probing = true;
    const gen = worker.gen;
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      worker.probing = false;
      if (gen !== worker.gen) return;
      if (ok) {
        worker.up = true;
        worker.okStreak++;
        if (worker.okStreak >= 2 && proc && !currentRun && wanted() && activeRestart) {
          activeRestart(`[ffmpeg] ${worker.host} volvió: paso la transcodificación allá`, true);
        }
      } else {
        worker.up = false;
        worker.okStreak = 0;
      }
    };
    const p = spawn(sshPath, [...PROBE_SSH_OPTIONS, worker.host, 'true'], { stdio: 'ignore' });
    p.on('error', () => finish(false));
    p.on('exit', (code) => finish(code === 0));
  }

  function probeAll() {
    for (const worker of workers) probeHost(worker);
  }

  function start() {
    if (proc || dying || missing || !hasInput()) return;
    clearTimeout(restartTimer);
    prepareOutput(keepOutput);
    keepOutput = false;
    const worker = hasRemote ? workers.find((w) => w.up) || null : null;
    const run = worker ? crypto.randomBytes(4).toString('hex') : null;
    currentRun = run;
    if (worker) {
      log(`[ffmpeg] arrancando transcodificación en ${worker.host}`);
    } else if (hasRemote) {
      log(`[ffmpeg] ningún worker responde (${remoteHosts.join(', ')}): transcodifico en este servidor (respaldo)`);
    } else {
      log('[ffmpeg] arrancando transcodificación');
    }

    const bin = worker ? sshPath : ffmpegPath;
    const child = worker
      ? spawn(
          bin,
          [...SSH_OPTIONS, '-R', remote.forward, worker.host, remoteScript(remote.command || 'ffmpeg', args(run))],
          { stdio: ['pipe', 'ignore', 'pipe'] }
        )
      : spawn(ffmpegPath, args(null), { stdio: ['ignore', 'ignore', 'pipe'] });
    if (child.stdin) child.stdin.on('error', () => {});
    proc = child;
    fromLiveEdge = false;
    const currentAudioInput = run ? remote.audioInput ?? null : audioInput;
    let noAudio = false;
    let restartDelay = 3000; // tras una caída: no martillar una fuente rota

    // Reinicio buscado (trabado, pistas nuevas, vuelta al worker): sin esperar, el iPad ya está sin video.
    // Llega una vez por pista nueva (video y audio), pero se reinicia una sola vez.
    function restartNow(reason, raw = false) {
      if (proc !== child || restartDelay === 0) return;
      clearInterval(watchdog);
      restartDelay = 0;
      log(raw ? reason : `[ffmpeg] ${reason}: lo reinicio`);
      terminate(child);
    }
    activeRestart = restartNow;

    // ffmpeg puede quedar vivo sin producir nada (se atrasó y perdió la ventana en vivo, o el
    // stream cambió de pista en un corte): sin esto el iPad repite el último tramo para siempre.
    const startedWith = lastSegment();
    let progress = { segment: startedWith, at: Date.now() };
    const watchdog = setInterval(() => {
      if (proc !== child) return;
      const segment = lastSegment();
      if (segment !== progress.segment) return void (progress = { segment, at: Date.now() });
      const producing = segment !== startedWith;
      const limit = producing ? stallMs : startTimeoutMs;
      if (Date.now() - progress.at < limit) return;
      restartNow(`está trabado (${Math.round(limit / 1000)} s sin ${producing ? 'segmentos nuevos' : 'producir video'})`);
    }, watchdogMs);
    const stderr = repeatCollapser((line) => {
      // El error de "sin audio" son varias líneas crípticas: lo resumimos al salir.
      if (/matches no streams/.test(line)) noAudio = true;
      // En los cambios de programa Pluto manda el video (o el audio) en una pista nueva. ffmpeg
      // no toma pistas que aparecen después de arrancar: la mapeada deja de recibir datos y la
      // salida se congela para siempre. Un ffmpeg nuevo arranca ya con las pistas actuales.
      if (/New (video|audio) stream with index/.test(line) && proc === child) {
        fromLiveEdge = true;
        restartNow('la fuente cambió de pistas (cambio de programa)');
      }
      // El del canal anterior, mientras cierra, ya lee la fuente nueva y se queja: ruido.
      if (!noAudio && child !== dying) log('[ffmpeg] ' + line);
    });
    child.stderr.on('data', (chunk) => stderr.write(chunk.toString()));
    child.on('close', () => {
      stderr.end();
      if (!noAudio || child === dying) return;
      if (currentAudioInput && !separateAudio) {
        separateAudio = true;
        return log('[ffmpeg] la variante viene sin audio: pruebo con la pista de audio aparte de la master');
      }
      silentStarts++;
      log(
        silentStarts < MAX_SILENT_STARTS
          ? `[ffmpeg] la fuente está sin audio ahora (cortina o publicidad muda): reintento (${silentStarts}/${MAX_SILENT_STARTS})`
          : '[ffmpeg] la fuente sigue sin audio: arranco igual, sin audio'
      );
    });
    child.on('error', (err) => {
      clearInterval(watchdog);
      if (proc === child) {
        proc = null;
        currentRun = null;
        activeRestart = null;
      }
      if (err.code === 'ENOENT') {
        missing = true;
        log(
          worker
            ? `[ffmpeg] no encontré "${bin}": instalá ssh`
            : `[ffmpeg] no encontré "${ffmpegPath}": instalalo o definí FFMPEG_PATH`
        );
      } else {
        log('[ffmpeg] ' + err.message);
      }
    });
    child.on('exit', (code, signal) => {
      clearInterval(watchdog);
      if (child === dying) {
        dying = null;
        if (wanted()) start();
        return;
      }
      if (proc === child) {
        proc = null;
        currentRun = null;
        activeRestart = null;
      }
      if (worker && code === 255 && !killed.has(child)) {
        worker.up = false;
        worker.okStreak = 0;
        worker.gen++;
      }
      if (lastSegment() !== startedWith) silentStarts = 0; // esta corrida llegó a producir video
      log(`[ffmpeg] terminó (${signal || code})`);
      if (wanted()) {
        keepOutput = true;
        restartTimer = setTimeout(start, restartDelay);
      }
    });
  }

  // Cambio de canal: el ffmpeg actual está leyendo la fuente vieja. Al recibir SIGTERM escribe
  // su playlist final, así que no se borra nada acá: lo borra start() antes de lanzar el nuevo,
  // y mientras tanto waitReady no lee (proc es null). Nadie recibe segmentos del canal anterior.
  function reset() {
    clearTimeout(restartTimer);
    silentStarts = 0;
    separateAudio = false;
    keepOutput = false;
    currentRun = null;
    activeRestart = null;
    if (!proc) return;
    dying = proc;
    proc = null;
    terminate(dying);
  }

  // Llegó el enlace de una fuente nueva: si alguien está mirando, arrancar ya.
  function kick() {
    if (wanted()) start();
  }

  // Se resuelve cuando ffmpeg terminó: uno trabado ignora el SIGTERM y, si el servidor sale
  // antes del SIGKILL, queda huérfano leyendo del puente que arranque después.
  function stop() {
    lastTouch = 0;
    clearTimeout(idleTimer);
    clearTimeout(restartTimer);
    currentRun = null;
    activeRestart = null;
    const victim = proc;
    if (!victim) return Promise.resolve();
    return new Promise((resolve) => {
      victim.once('exit', resolve);
      terminate(victim);
    });
  }

  function touch() {
    lastTouch = Date.now();
    start();
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      log('[ffmpeg] nadie mirando, apago');
      stop();
    }, idleMs);
  }

  // El reproductor de iOS necesita varios segmentos para arrancar un live: retenemos el
  // primer pedido hasta que ffmpeg haya escrito al menos dos, en vez de devolver 404.
  // Una playlist que no se reescribe hace rato es de un ffmpeg trabado (o del anterior a un
  // reinicio): tampoco se sirve. Si no, la página, al reconectar por imagen congelada,
  // vuelve a reproducir los mismos tramos una y otra vez.
  async function waitReady(timeoutMs = 25000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && !missing) {
      try {
        if (proc) {
          const [text, stat] = await Promise.all([fs.promises.readFile(playlist, 'utf8'), fs.promises.stat(playlist)]);
          if (Date.now() - stat.mtimeMs < freshMs && (text.match(/#EXTINF/g) || []).length >= 2) return true;
        }
      } catch {
        // todavía no existe
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    return false;
  }

  // ffmpeg sube el segmento y la playlist que lo nombra por conexiones distintas, sin esperar la
  // respuesta del primero: si la playlist se publicara antes, el iPad pediría un segmento que
  // todavía se está escribiendo (404). Se espera a que estén todos, con tope: si uno no llega
  // nunca, mejor publicar igual que trabar el canal.
  async function segmentsArrived(playlistFile) {
    const names = (await fs.promises.readFile(playlistFile, 'utf8')).match(/^seg_\d+\.ts$/gm) || [];
    const deadline = Date.now() + SEGMENT_WAIT_MS;
    while (names.some((name) => !fs.existsSync(path.join(outDir, name))) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  // Recibe los archivos HLS que sube el ffmpeg remoto (PUT/POST) y los DELETE de segmentos
  // viejos. Escribe a un temporal y renombra para que el iPad nunca lea una playlist a medias.
  function receive(req, res, run, file) {
    if (!currentRun || run !== currentRun) {
      req.resume();
      res.writeHead(409).end();
      return;
    }
    if (typeof file !== 'string' || !/^(index\.m3u8|seg_\d+\.ts)$/.test(file)) {
      req.resume();
      res.writeHead(404).end();
      return;
    }
    const target = path.join(outDir, file);
    if (req.method === 'DELETE') {
      req.resume();
      fs.promises.unlink(target)
        .catch((err) => {
          if (err.code !== 'ENOENT') throw err;
        })
        .then(
          () => {
            if (!res.writableEnded && !res.destroyed) res.writeHead(204).end();
          },
          () => {
            if (!res.writableEnded && !res.destroyed) res.writeHead(500).end();
          }
        );
      return;
    }
    if (req.method !== 'PUT' && req.method !== 'POST') {
      req.resume();
      res.writeHead(405).end();
      return;
    }

    const contentLength = Number(req.headers['content-length']);
    if (Number.isFinite(contentLength) && contentLength > MAX_UPLOAD_BYTES) {
      req.resume();
      res.writeHead(413).end();
      return;
    }

    const tmp = path.join(outDir, `.${file}.${crypto.randomBytes(4).toString('hex')}.tmp`);
    const out = fs.createWriteStream(tmp);
    let received = 0;
    let settled = false;

    const fail = (status) => {
      if (settled) return;
      settled = true;
      req.resume();
      const finish = () => {
        fs.promises.unlink(tmp).catch(() => {}).finally(() => {
          if (status && !res.writableEnded && !res.destroyed) res.writeHead(status).end();
        });
      };
      if (out.closed) finish();
      else {
        out.once('close', finish);
        out.destroy();
      }
    };

    req.on('data', (chunk) => {
      if (settled) return;
      received += chunk.length;
      if (received > MAX_UPLOAD_BYTES) return fail(413);
      if (!out.write(chunk)) req.pause();
    });
    out.on('drain', () => {
      if (!settled) req.resume();
    });
    req.on('end', () => {
      if (!settled) out.end();
    });
    req.on('error', () => fail(0));
    req.on('close', () => {
      if (!req.complete) fail(0);
    });
    out.on('error', () => fail(500));
    out.on('finish', () => {
      if (settled) return;
      if (run !== currentRun) return fail(409);
      settled = true;
      const publish = file === 'index.m3u8' ? segmentsArrived(tmp) : Promise.resolve();
      // Mientras esperaba pudo cambiar de canal: una playlist vieja no se publica (va por el 500).
      const move = () => publish.then(() => {
        if (run !== currentRun) throw new Error('corrida vieja');
        return fs.promises.rename(tmp, target);
      }).then(
        () => {
          if (!res.writableEnded && !res.destroyed) res.writeHead(201).end();
        },
        () => fs.promises.unlink(tmp).catch(() => {}).finally(() => {
          if (!res.writableEnded && !res.destroyed) res.writeHead(500).end();
        })
      );
      if (out.closed) move();
      else out.once('close', move);
    });
  }

  if (hasRemote) {
    probeAll();
    setInterval(probeAll, remote.probeMs || DEFAULT_PROBE_MS).unref();
  }

  return {
    outDir,
    touch,
    stop,
    reset,
    kick,
    waitReady,
    receive,
    get running() {
      return proc !== null;
    },
  };
}

function shellQuote(arg) {
  return `'${String(arg).replace(/'/g, "'\\''")}'`;
}

// Al cortar el ssh de acá se cierra su stdin en el worker: cat termina y mata a ffmpeg (o a
// docker run, que le pasa la señal al contenedor). Si ffmpeg termina solo, sale con su código.
function remoteScript(command, args) {
  const quoted = args.map(shellQuote).join(' ');
  return [
    'exec 3<&0',
    `${command} ${quoted} </dev/null &`,
    'pid=$!',
    '{ cat <&3 >/dev/null 2>&1; kill $pid 2>/dev/null; } &',
    'watcher=$!',
    'wait $pid; status=$?',
    'kill $watcher 2>/dev/null',
    'exit $status',
  ].join('\n');
}

// En un corte de publicidad ffmpeg repite los mismos avisos por cada paquete (miles de líneas
// en segundos, a veces alternando dos). Cada tipo se muestra una vez por minuto, con cuántas
// veces se repitió desde la anterior. El "tipo" ignora números, direcciones y el prefijo
// [aist#…]/[vist#…], que alterna entre pistas.
function repeatCollapser(emit, windowMs = 60000) {
  let pending = '';
  const seen = new Map(); // tipo → { at, repeats }

  function line(text) {
    const trimmed = text.trim();
    if (!trimmed || /^\[[^\]]*\]$/.test(trimmed)) return; // prefijo suelto partido en otro chunk
    const kind = trimmed.replace(/^\[[^\]]*\]\s*/, '').replace(/0x[0-9a-f]+|-?\d+/gi, '#');
    if (kind === 'Last message repeated # times') return; // el resumen de ffmpeg: ya contamos nosotros
    const now = Date.now();
    const prev = seen.get(kind);
    if (prev && now - prev.at < windowMs) return void prev.repeats++;
    emit(prev && prev.repeats ? `${trimmed} (y ${prev.repeats} veces más en el último minuto)` : trimmed);
    seen.set(kind, { at: now, repeats: 0 });
    if (seen.size > 200) for (const [k, v] of seen) if (now - v.at >= windowMs) seen.delete(k);
  }

  return {
    write(chunk) {
      const lines = (pending + chunk).split('\n');
      pending = lines.pop();
      lines.forEach(line);
    },
    end() {
      if (pending) line(pending);
      pending = '';
      const repeats = [...seen.values()].reduce((sum, v) => sum + v.repeats, 0);
      if (repeats) emit(`(${repeats} avisos repetidos sin mostrar)`);
      seen.clear();
    },
  };
}

// Aparte de createTranscoder para poder probarlos contra streams de prueba.
function ffmpegArgs({ input, outDir, height = 480, videoKbps = 1200, requireAudio = false, audioIndex = 0, liveStartIndex = null, upload = null, extra = [] }) {
  const dest = (name) => (upload ? `${upload}/${name}` : path.join(outDir, name));
  const hlsFlags = 'delete_segments+omit_endlist+discont_start' + (upload ? '' : '+temp_file');
  return [
    '-hide_banner', '-loglevel', 'warning',
    ...(liveStartIndex === null ? [] : ['-live_start_index', String(liveStartIndex)]),
    '-i', input,
    '-map', '0:v:0', '-map', `0:a:${audioIndex}${requireAudio ? '' : '?'}`,
    // Baseline 3.1 + yuv420p: lo único que el decodificador del A4 acepta sin dudar.
    '-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'baseline', '-level', '3.1', '-pix_fmt', 'yuv420p',
    '-vf', `scale=-2:'min(${height},ih)'`, '-fpsmax', '30',
    '-b:v', `${videoKbps}k`, '-maxrate', `${Math.round(videoKbps * 1.2)}k`, '-bufsize', `${videoKbps * 2}k`,
    '-g', '60', '-keyint_min', '60', '-sc_threshold', '0',
    // async=1 rellena con silencio los clips mudos que meten en el medio (cortinas, publicidad):
    // sin eso queda un hueco de audio que desincroniza o traba al reproductor.
    '-af', 'aresample=async=1',
    '-c:a', 'aac', '-b:a', '96k', '-ac', '2', '-ar', '44100',
    ...extra,
    // -http_persistent es obligatorio: sin él, el muxer HLS nunca termina el PUT de un segmento
    // (sólo llegan las playlists). Con él, la conexión queda quieta mientras ffmpeg espera la próxima
    // ráfaga de la fuente: el servidor que recibe necesita un keepAliveTimeout mayor (server.js).
    ...(upload ? ['-method', 'PUT', '-http_persistent', '1'] : []),
    '-f', 'hls', '-hls_time', '4', '-hls_list_size', '6',
    // epoch + discont_start: si ffmpeg se reinicia, la numeración sigue creciendo y el
    // iPad recibe una discontinuidad en vez de una playlist que "vuelve atrás".
    '-hls_flags', hlsFlags,
    '-hls_start_number_source', 'epoch',
    '-hls_segment_filename', dest('seg_%d.ts'),
    dest('index.m3u8'),
  ];
}

module.exports = { createTranscoder, ffmpegArgs };
