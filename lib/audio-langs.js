'use strict';
// Detección y normalización de idiomas de audio: tabla PMT de segmentos MPEG-TS,
// pistas EXT-X-MEDIA de playlists HLS master, y selección de la pista preferida.

const TS_PACKET_SIZE = 188;
const SYNC_BYTE = 0x47;
// Tipos de stream de audio en la PMT (MPEG-1/2 audio, AAC ADTS/LATM, AC-3/E-AC-3 ATSC).
const AUDIO_STREAM_TYPES = new Set([0x03, 0x04, 0x0f, 0x11, 0x81, 0x87]);
// Descriptores DVB que identifican audio dentro de private data (stream_type 0x06):
// AC-3 (0x6A), E-AC-3 (0x7A), DTS (0x7B) y AAC (0x7C).
const DVB_AUDIO_TAGS = new Set([0x6a, 0x7a, 0x7b, 0x7c]);

const LANG_MAP = {
  es: 'spa',
  spa: 'spa',
  esp: 'spa',
  // No son ISO 639, pero algunas emisoras los usan para el español (visto en Studio Universal).
  esl: 'spa',
  esn: 'spa',
  en: 'eng',
  eng: 'eng',
  pt: 'por',
  por: 'por',
  fr: 'fra',
  fra: 'fra',
  fre: 'fra',
  de: 'deu',
  deu: 'deu',
  ger: 'deu',
  it: 'ita',
  ita: 'ita',
  ca: 'cat',
  cat: 'cat',
};

function normalizeLang(code) {
  if (typeof code !== 'string') return 'und';
  const base = code.trim().toLowerCase().split(/[-_]/)[0];
  if (!base || base === 'und') return 'und';
  return Object.hasOwn(LANG_MAP, base) ? LANG_MAP[base] : base;
}

// Primer byte 0x47 que tiene otro 0x47 exactamente 188 bytes después.
function findSync(buf) {
  for (let i = 0; i + TS_PACKET_SIZE < buf.length; i++) {
    if (buf[i] === SYNC_BYTE && buf[i + TS_PACKET_SIZE] === SYNC_BYTE) return i;
  }
  return -1;
}

// Reconstruye la primera sección PSI completa del PID y table_id pedidos (puede abarcar varios paquetes).
function readSection(buf, start, targetPid, tableId, minSectionLen) {
  let chunks = null;
  let have = 0;
  let need = 0;

  for (let off = start; off + TS_PACKET_SIZE <= buf.length; off += TS_PACKET_SIZE) {
    if (buf[off] !== SYNC_BYTE) continue;
    // transport_error_indicator o payload encriptado: no sirve
    if ((buf[off + 1] & 0x80) !== 0 || (buf[off + 3] & 0xc0) !== 0) continue;

    const pid = ((buf[off + 1] & 0x1f) << 8) | buf[off + 2];
    if (pid !== targetPid) continue;

    const afc = (buf[off + 3] >> 4) & 0x03;
    if ((afc & 1) === 0) continue;

    let pos = off + 4;
    const pktEnd = off + TS_PACKET_SIZE;
    if (afc & 2) {
      const afLen = buf[pos];
      pos += 1 + afLen;
      if (pos >= pktEnd) continue;
    }

    const pusi = (buf[off + 1] & 0x40) !== 0;
    if (pusi) {
      const ptr = buf[pos];
      const afterPtr = pos + 1;
      const secStart = afterPtr + ptr;
      if (secStart > pktEnd) {
        chunks = null;
        continue;
      }

      // Si veníamos juntando una sección, los bytes previos al pointer_field la completan.
      if (chunks !== null) {
        if (ptr > 0) {
          const take = Math.min(ptr, need - have);
          chunks.push(buf.subarray(afterPtr, afterPtr + take));
          have += take;
          if (have >= need) return Buffer.concat(chunks, need);
        }
        chunks = null;
      }

      if (secStart + 3 > pktEnd) continue;
      if (buf[secStart] !== tableId) continue;
      if ((buf[secStart + 1] & 0x80) === 0) continue;

      const sectionLen = ((buf[secStart + 1] & 0x0f) << 8) | buf[secStart + 2];
      if (sectionLen < minSectionLen) continue;

      const totalLen = 3 + sectionLen;
      const avail = pktEnd - secStart;
      if (avail >= totalLen) return buf.subarray(secStart, secStart + totalLen);

      chunks = [buf.subarray(secStart, pktEnd)];
      have = avail;
      need = totalLen;
    } else if (chunks !== null) {
      const take = Math.min(pktEnd - pos, need - have);
      chunks.push(buf.subarray(pos, pos + take));
      have += take;
      if (have >= need) return Buffer.concat(chunks, need);
    }
  }

  return null;
}

function parsePat(sec) {
  const crcStart = sec.length - 4;
  for (let p = 8; p + 4 <= crcStart; p += 4) {
    const programNumber = (sec[p] << 8) | sec[p + 1];
    if (programNumber === 0) continue;
    const pid = ((sec[p + 2] & 0x1f) << 8) | sec[p + 3];
    if (pid !== 0) return pid;
  }
  return null;
}

function parsePmt(sec) {
  const crcStart = sec.length - 4;
  if (crcStart < 12) return null;

  const progInfoLen = ((sec[10] & 0x0f) << 8) | sec[11];
  let pos = 12 + progInfoLen;
  if (pos > crcStart) return null;

  const langs = [];
  while (pos < crcStart) {
    if (pos + 5 > crcStart) return null;
    const streamType = sec[pos];
    const esInfoLen = ((sec[pos + 3] & 0x0f) << 8) | sec[pos + 4];
    const descEnd = pos + 5 + esInfoLen;
    if (descEnd > crcStart) return null;

    let dvbAudio = false;
    let lang = 'und';
    let d = pos + 5;
    while (d < descEnd) {
      if (d + 2 > descEnd) return null;
      const tag = sec[d];
      const len = sec[d + 1];
      const dataStart = d + 2;
      const dataEnd = dataStart + len;
      if (dataEnd > descEnd) return null;

      if (DVB_AUDIO_TAGS.has(tag)) dvbAudio = true;
      if (tag === 0x0a && len >= 3 && lang === 'und') {
        const raw = sec.toString('ascii', dataStart, dataStart + 3).replace(/\0/g, '');
        lang = normalizeLang(raw);
      }
      d = dataEnd;
    }

    if (AUDIO_STREAM_TYPES.has(streamType) || (streamType === 0x06 && dvbAudio)) {
      langs.push(lang);
    }
    pos = descEnd;
  }

  return langs;
}

function parseTsAudio(buffer) {
  if (!Buffer.isBuffer(buffer) && !(buffer instanceof Uint8Array)) return null;
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  if (buf.length < TS_PACKET_SIZE * 2) return null;

  const start = findSync(buf);
  if (start === -1) return null;

  const pat = readSection(buf, start, 0, 0x00, 9);
  if (!pat) return null;

  const pmtPid = parsePat(pat);
  if (pmtPid === null) return null;

  const pmt = readSection(buf, start, pmtPid, 0x02, 13);
  if (!pmt) return null;

  return parsePmt(pmt);
}

function renditionLanguages(masterText) {
  if (typeof masterText !== 'string' || !masterText) return [];
  const langs = [];
  for (const rawLine of masterText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('#EXT-X-MEDIA:')) continue;

    const attrs = Object.create(null);
    const body = line.slice('#EXT-X-MEDIA:'.length);
    for (const m of body.matchAll(/([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g)) {
      attrs[m[1]] = m[3] ?? m[2];
    }
    if (attrs.TYPE === 'AUDIO') {
      langs.push(normalizeLang(attrs.LANGUAGE));
    }
  }
  return langs;
}

function audioIndex(tracks, preferred) {
  if (!Array.isArray(tracks) || tracks.length === 0) return 0;
  const pref = normalizeLang(preferred);
  if (pref === 'und') return 0;
  const idx = tracks.findIndex((lang) => normalizeLang(lang) === pref);
  return idx >= 0 ? idx : 0;
}

function languageSummary(audio, renditions, preferred) {
  const all = [
    ...(Array.isArray(audio) ? audio : []),
    ...(Array.isArray(renditions) ? renditions : []),
  ];
  if (all.length === 0) return '';

  const unique = [];
  const seen = new Set();
  for (const raw of all) {
    const lang = normalizeLang(raw);
    if (lang === 'und' || seen.has(lang)) continue;
    seen.add(lang);
    unique.push(lang);
  }
  if (unique.length === 0) return 'und';

  const pref = normalizeLang(preferred);
  if (pref !== 'und' && seen.has(pref)) {
    return [pref, ...unique.filter((l) => l !== pref)].join(',');
  }
  return unique.join(',');
}

module.exports = { normalizeLang, parseTsAudio, renditionLanguages, audioIndex, languageSummary };
