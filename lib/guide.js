'use strict';
// Programación (EPG): parseo de fechas y guías XMLTV, grilla de Pluto y consulta de próximos programas.
// Todo se normaliza a { start, stop, title, subtitle, desc } con start/stop en ms desde epoch.

const HOUR_MS = 3600_000;
const XMLTV_TIME_RE = /^\s*(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?(?:\s*([+-])(\d{2})(\d{2}))?\s*$/;
const ATTR_RE = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const LANG_ATTR_RE = /(?:^|\s)lang\s*=\s*(?:"([^"]*)"|'([^']*)')/;
// Incluye CDATA sueltos como rama para no capturar etiquetas falsas que aparezcan dentro de otros nodos.
const FIELD_RE = /<!\[CDATA\[[\s\S]*?\]\]>|<(title|sub-title|desc)(?:\s([^>]*?))?(?:\/>|>([\s\S]*?)<\/\1>)/g;
const ENTITY_RE = /&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|([a-zA-Z]+));/g;

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

// Corta la referencia de V8 al string XML completo (~40 MB) para que el GC pueda liberarlo.
const detach = (str) => (str ? Buffer.from(str).toString() : '');

// Un subtítulo igual al título (Pluto repite el nombre de la película como episodio, a veces con
// otras mayúsculas) no aporta nada.
const sameText = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();

function decodeEntities(str) {
  if (!str || !str.includes('&')) return str;
  return str.replace(ENTITY_RE, (match, dec, hex, named) => {
    if (named) return Object.hasOwn(NAMED_ENTITIES, named) ? NAMED_ENTITIES[named] : match;
    const cp = dec ? Number.parseInt(dec, 10) : Number.parseInt(hex, 16);
    return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
  });
}

function decodeText(raw) {
  if (!raw) return '';
  if (!raw.includes('<![CDATA[')) return decodeEntities(raw).trim();

  let out = '';
  let pos = 0;
  while (pos < raw.length) {
    const start = raw.indexOf('<![CDATA[', pos);
    if (start === -1) {
      out += decodeEntities(raw.slice(pos));
      break;
    }
    if (start > pos) out += decodeEntities(raw.slice(pos, start));
    const contentStart = start + 9;
    const end = raw.indexOf(']]>', contentStart);
    if (end === -1) {
      out += raw.slice(contentStart);
      break;
    }
    out += raw.slice(contentStart, end);
    pos = end + 3;
  }
  return out.trim();
}

function parseXmltvTime(value) {
  if (typeof value !== 'string') return NaN;
  const m = XMLTV_TIME_RE.exec(value);
  if (!m) return NaN;

  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const min = Number(m[5]);
  const sec = m[6] ? Number(m[6]) : 0;

  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || min > 59 || sec > 59) {
    return NaN;
  }

  let offsetMs = 0;
  if (m[7]) {
    const tzH = Number(m[8]);
    const tzM = Number(m[9]);
    if (tzH > 23 || tzM > 59) return NaN;
    const sign = m[7] === '+' ? 1 : -1;
    offsetMs = sign * (tzH * 60 + tzM) * 60_000;
  }

  const utc = Date.UTC(year, month - 1, day, hour, min, sec);
  // Evita que fechas imposibles (como 30 de febrero) se corran silenciosamente al mes siguiente.
  const check = new Date(utc);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    return NaN;
  }

  return utc - offsetMs;
}

function isTagSep(code) {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 62 || code === 47;
}

function findTagEnd(xml, from) {
  let quote = 0;
  for (let i = from; i < xml.length; i++) {
    const ch = xml.charCodeAt(i);
    // En XML '<' no puede ir dentro de atributos; si aparece antes de '>', la etiqueta está rota.
    if (ch === 60) return -1;
    if (quote) {
      if (ch === quote) quote = 0;
    } else if (ch === 34 || ch === 39) {
      quote = ch;
    } else if (ch === 62) {
      return i;
    }
  }
  return -1;
}

function insideCdata(xml, start, targetPos) {
  let i = start;
  while (i < targetPos) {
    const cStart = xml.indexOf('<![CDATA[', i);
    if (cStart === -1 || cStart >= targetPos) return false;
    const cEnd = xml.indexOf(']]>', cStart + 9);
    if (cEnd === -1 || cEnd > targetPos) return true;
    i = cEnd + 3;
  }
  return false;
}

function isSpanishAttr(attrs) {
  if (!attrs) return false;
  const m = LANG_ATTR_RE.exec(attrs);
  if (!m) return false;
  return (m[1] ?? m[2]).trim().toLowerCase().startsWith('es');
}

function extractFields(body) {
  let title = '';
  let titleEs = false;
  let subtitle = '';
  let subtitleEs = false;
  let desc = '';
  let descEs = false;

  FIELD_RE.lastIndex = 0;
  let m;
  while ((m = FIELD_RE.exec(body)) !== null) {
    const tag = m[1];
    if (!tag || m[3] === undefined) continue;

    if (tag === 'title') {
      if (titleEs) continue;
      const text = decodeText(m[3]);
      if (!text) continue;
      if (isSpanishAttr(m[2])) {
        title = text;
        titleEs = true;
      } else if (!title) {
        title = text;
      }
    } else if (tag === 'sub-title') {
      if (subtitleEs) continue;
      const text = decodeText(m[3]);
      if (!text) continue;
      if (isSpanishAttr(m[2])) {
        subtitle = text;
        subtitleEs = true;
      } else if (!subtitle) {
        subtitle = text;
      }
    } else {
      if (descEs) continue;
      const text = decodeText(m[3]);
      if (!text) continue;
      if (isSpanishAttr(m[2])) {
        desc = text;
        descEs = true;
      } else if (!desc) {
        desc = text;
      }
    }
  }

  return {
    title: detach(title),
    subtitle: subtitle && !sameText(subtitle, title) ? detach(subtitle) : '',
    desc: detach(desc),
  };
}

function parseXmltv(xml, options = {}) {
  const result = new Map();
  if (typeof xml !== 'string' || !xml) return result;

  const { channels, from, to } = options || {};
  const filterChannels = channels instanceof Set ? channels : null;
  if (filterChannels && filterChannels.size === 0) return result;

  const minFrom = typeof from === 'number' && !Number.isNaN(from) ? from : -Infinity;
  const maxTo = typeof to === 'number' && !Number.isNaN(to) ? to : Infinity;

  let openIdx = xml.indexOf('<programme', 0);
  while (openIdx !== -1) {
    const afterName = openIdx + 10;
    if (afterName >= xml.length) break;
    if (!isTagSep(xml.charCodeAt(afterName))) {
      openIdx = xml.indexOf('<programme', afterName);
      continue;
    }

    const tagEnd = findTagEnd(xml, afterName);
    if (tagEnd === -1) {
      openIdx = xml.indexOf('<programme', afterName);
      continue;
    }

    const selfClosing = xml.charCodeAt(tagEnd - 1) === 47;
    const bodyStart = tagEnd + 1;
    let bodyEnd = bodyStart;
    let nextOpen;

    if (selfClosing) {
      nextOpen = xml.indexOf('<programme', bodyStart);
    } else {
      const closeIdx = xml.indexOf('</programme>', bodyStart);
      if (closeIdx === -1) break;

      nextOpen = xml.indexOf('<programme', bodyStart);
      if (nextOpen !== -1 && nextOpen < closeIdx) {
        const nAfter = nextOpen + 10;
        if (nAfter < xml.length && isTagSep(xml.charCodeAt(nAfter)) && !insideCdata(xml, bodyStart, nextOpen)) {
          // El <programme> actual quedó sin cerrar; lo salteamos y seguimos desde el siguiente.
          openIdx = nextOpen;
          continue;
        }
        nextOpen = xml.indexOf('<programme', closeIdx + 12);
      }
      bodyEnd = closeIdx;
    }

    const attrStr = xml.slice(afterName, selfClosing ? tagEnd - 1 : tagEnd);
    let channel = '';
    let startRaw;
    let stopRaw;
    ATTR_RE.lastIndex = 0;
    let m;
    while ((m = ATTR_RE.exec(attrStr)) !== null) {
      const name = m[1];
      const val = m[2] ?? m[3];
      if (name === 'channel') channel = decodeEntities(val);
      else if (name === 'start') startRaw = val;
      else if (name === 'stop') stopRaw = val;
    }

    // Filtramos por canal y ventana antes de tocar el cuerpo para no gastar memoria en guías grandes.
    if (channel && (!filterChannels || filterChannels.has(channel))) {
      const start = parseXmltvTime(startRaw);
      const stop = parseXmltvTime(stopRaw);
      if (!Number.isNaN(start) && !Number.isNaN(stop) && stop > start && stop > minFrom && start < maxTo) {
        const fields = bodyEnd > bodyStart
          ? extractFields(xml.slice(bodyStart, bodyEnd))
          : { title: '', subtitle: '', desc: '' };

        let list = result.get(channel);
        if (!list) {
          list = [];
          result.set(detach(channel), list);
        }
        list.push({ start, stop, title: fields.title, subtitle: fields.subtitle, desc: fields.desc });
      }
    }

    openIdx = nextOpen;
  }

  for (const list of result.values()) {
    list.sort((a, b) => a.start - b.start);
  }
  return result;
}

function upcoming(programmes, now, options = {}) {
  if (!Array.isArray(programmes) || programmes.length === 0) return [];
  if (typeof now !== 'number' || Number.isNaN(now)) return [];

  const { hours = 12, max = 20 } = options || {};
  if (max <= 0) return [];

  const limit = now + hours * HOUR_MS;
  const out = [];
  for (const prog of programmes) {
    if (prog.start >= limit) break;
    if (prog.stop <= now) continue;
    out.push(prog);
    if (out.length >= max) break;
  }
  return out;
}

function plutoTimelines(json) {
  const result = new Map();
  if (!json || !Array.isArray(json.data)) return result;

  for (const entry of json.data) {
    if (!entry || typeof entry.channelId !== 'string' || !entry.channelId) continue;
    if (!Array.isArray(entry.timelines) || entry.timelines.length === 0) continue;

    for (const item of entry.timelines) {
      if (!item) continue;
      const start = typeof item.start === 'string' ? Date.parse(item.start) : NaN;
      const stop = typeof item.stop === 'string' ? Date.parse(item.stop) : NaN;
      if (Number.isNaN(start) || Number.isNaN(stop) || stop <= start) continue;

      const title = typeof item.title === 'string' ? item.title.trim() : '';
      const ep = item.episode && typeof item.episode === 'object' ? item.episode : null;
      const epName = ep && typeof ep.name === 'string' ? ep.name.trim() : '';
      const subtitle = epName && !sameText(epName, title) ? epName : '';
      const desc = ep && typeof ep.description === 'string' ? ep.description.trim() : '';

      let list = result.get(entry.channelId);
      if (!list) {
        list = [];
        result.set(entry.channelId, list);
      }
      list.push({ start, stop, title, subtitle, desc });
    }
  }

  for (const list of result.values()) {
    list.sort((a, b) => a.start - b.start);
  }
  return result;
}

module.exports = { parseXmltvTime, parseXmltv, upcoming, plutoTimelines };
