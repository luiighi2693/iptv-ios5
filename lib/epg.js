'use strict';
// Servicio de programación (EPG): cruza los tvg-id de las listas con guides.json de iptv-org
// para bajar las guías de i.mjh.nz, completa lo que falta con el grabber de iptv-org/epg (si
// está) y guarda un índice compacto en disco. Para Pluto TV consulta su API al vuelo, con caché.

const fs = require('fs');
const path = require('path');
const { parseXmltv, upcoming, plutoTimelines } = require('./guide');
const { writeAtomic } = require('./channels');

const GUIDES_URL = 'https://iptv-org.github.io/api/guides.json';
const MJH_BASE = 'https://raw.githubusercontent.com/matthuisman/i.mjh.nz/master';
const HOUR_MS = 3600 * 1000;
const GUIDES_CACHE_MS = 24 * HOUR_MS;
const GRABBER_INTERVAL_MS = 12 * HOUR_MS;
const PLUTO_CACHE_MS = 15 * 60 * 1000;
const GUIDES_TIMEOUT_MS = 30000;
const GUIDE_TIMEOUT_MS = 60000;

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildChannelsXml(candidates) {
  const lines = ['<?xml version="1.0" encoding="UTF-8"?>', '<channels>'];
  for (const c of candidates) {
    lines.push(
      `  <channel site="${escapeXml(c.site)}" site_id="${escapeXml(c.site_id)}" lang="${escapeXml(c.lang)}" xmltv_id="${escapeXml(c.tvgId)}">${escapeXml(c.name)}</channel>`
    );
  }
  lines.push('</channels>', '');
  return lines.join('\n');
}

function readIndex(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const map = new Map();
      for (const [k, v] of Object.entries(raw)) {
        if (Array.isArray(v)) map.set(k, v);
      }
      return map;
    }
  } catch {
    // primera vez o archivo ilegible
  }
  return new Map();
}

function createEpg({
  dataDir,
  guidesUrl = GUIDES_URL,
  mjhBase = MJH_BASE,
  plutoGuide,
  runGrabber,
  now = Date.now,
  log = console.log,
}) {
  const epgFile = path.join(dataDir, 'epg.json');
  const base = mjhBase.replace(/\/+$/, '');
  const index = readIndex(epgFile); // tvgId → programas[]
  const grabbedIds = new Set(); // tvgId cargados por el grabber en esta sesión
  const plutoCache = new Map(); // plutoId → { list, at }
  let guides = null; // { mjh, other } filtrados de guides.json
  let guidesAt = 0;
  let lastGrabAt = null;

  async function loadGuides(wanted) {
    const ts = now();
    if (guides && ts - guidesAt < GUIDES_CACHE_MS) return guides;
    try {
      const res = await fetch(guidesUrl, { signal: AbortSignal.timeout(GUIDES_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (!Array.isArray(data)) throw new Error('guides.json inválido');
      const mjh = [];
      const other = [];
      for (const entry of data) {
        if (
          !entry ||
          !entry.channel ||
          typeof entry.site !== 'string' ||
          !entry.site ||
          typeof entry.site_id !== 'string' ||
          !entry.site_id
        ) {
          continue;
        }
        const tvgId = `${entry.channel}@${entry.feed || 'SD'}`;
        if (entry.site === 'i.mjh.nz') {
          const sep = entry.site_id.indexOf('#');
          if (sep <= 0 || sep === entry.site_id.length - 1) continue;
          mjh.push({
            tvgId,
            route: entry.site_id.slice(0, sep),
            xmlId: entry.site_id.slice(sep + 1),
          });
        } else if (wanted.has(tvgId)) {
          // De los demás sitios sólo guardamos los canales de las listas para no retener todo guides.json.
          other.push({
            tvgId,
            site: entry.site,
            site_id: entry.site_id,
            lang: typeof entry.lang === 'string' ? entry.lang : '',
          });
        }
      }
      guides = { mjh, other };
      guidesAt = ts;
    } catch (err) {
      log(`[epg] no pude bajar guides.json: ${err.message}`);
    }
    return guides;
  }

  async function refresh(channels) {
    const wanted = new Map(); // tvgId → nombre del canal
    for (const c of channels || []) {
      if (c && c.source && c.source.type === 'm3u' && c.source.tvgId && !wanted.has(c.source.tvgId)) {
        wanted.set(c.source.tvgId, c.name || '');
      }
    }
    if (!wanted.size) return;

    const loaded = await loadGuides(wanted);
    if (!loaded) return;

    const byRoute = new Map(); // ruta → Set<xmlId>, en orden de aparición
    const byTvgId = new Map(); // tvgId → entradas en orden de guides.json
    for (const entry of loaded.mjh) {
      if (!wanted.has(entry.tvgId)) continue;
      let ids = byRoute.get(entry.route);
      if (!ids) {
        ids = new Set();
        byRoute.set(entry.route, ids);
      }
      ids.add(entry.xmlId);

      let candidates = byTvgId.get(entry.tvgId);
      if (!candidates) {
        candidates = [];
        byTvgId.set(entry.tvgId, candidates);
      }
      candidates.push(entry);
    }
    if (!byRoute.size && !runGrabber) return;

    const ts = now();
    const from = ts - 3 * HOUR_MS;
    const to = ts + 36 * HOUR_MS;
    const parsedByRoute = new Map();
    const failedRoutes = new Set();

    // Bajamos de a una para que V8 libere cada XML grande antes de pedir el siguiente.
    for (const [route, xmlIds] of byRoute) {
      try {
        const res = await fetch(`${base}/${route}.xml`, { signal: AbortSignal.timeout(GUIDE_TIMEOUT_MS) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const xml = await res.text();
        parsedByRoute.set(route, parseXmltv(xml, { channels: xmlIds, from, to }));
      } catch (err) {
        failedRoutes.add(route);
        log(`[epg] no pude bajar ${route}: ${err.message}`);
      }
    }

    const mjhCovered = new Set();
    if (parsedByRoute.size > 0) {
      for (const [tvgId, candidates] of byTvgId) {
        let winner = null;
        let hadFailure = false;
        for (const { route, xmlId } of candidates) {
          if (failedRoutes.has(route)) {
            hadFailure = true;
            continue;
          }
          const parsed = parsedByRoute.get(route);
          const list = parsed && parsed.get(xmlId);
          if (list && list.length > 0) {
            winner = list;
            break;
          }
        }
        if (winner) {
          index.set(tvgId, winner);
          mjhCovered.add(tvgId);
          grabbedIds.delete(tvgId);
        } else if (!hadFailure && !grabbedIds.has(tvgId)) {
          index.delete(tvgId);
        } else if (hadFailure && index.has(tvgId) && !grabbedIds.has(tvgId)) {
          mjhCovered.add(tvgId);
        }
      }
    } else if (failedRoutes.size > 0) {
      // Si fallaron todas las rutas de i.mjh.nz, respetamos lo que ya cubría para no pisarlo.
      for (const tvgId of byTvgId.keys()) {
        if (index.has(tvgId) && !grabbedIds.has(tvgId)) mjhCovered.add(tvgId);
      }
    }

    let grabbedUpdated = false;
    if (runGrabber) {
      const firstOther = new Map();
      for (const entry of loaded.other) {
        if (!firstOther.has(entry.tvgId)) firstOther.set(entry.tvgId, entry);
      }
      const grabCandidates = [];
      for (const [tvgId, name] of wanted) {
        if (mjhCovered.has(tvgId)) continue;
        const entry = firstOther.get(tvgId);
        if (entry) grabCandidates.push({ tvgId, name, site: entry.site, site_id: entry.site_id, lang: entry.lang });
      }

      if (grabCandidates.length > 0 && (lastGrabAt === null || ts - lastGrabAt >= GRABBER_INTERVAL_MS)) {
        // Se cuenta antes de correr para no reintentar en cada refresh si el grabber falla.
        lastGrabAt = ts;
        const channelsFile = path.join(dataDir, 'epg-channels.xml');
        const outputFile = path.join(dataDir, 'epg-grabbed.xml');
        try {
          fs.mkdirSync(dataDir, { recursive: true });
          fs.writeFileSync(channelsFile, buildChannelsXml(grabCandidates));
          await runGrabber(channelsFile, outputFile);
          const xml = fs.readFileSync(outputFile, 'utf8');
          const candidateIds = new Set(grabCandidates.map((c) => c.tvgId));
          const parsed = parseXmltv(xml, { channels: candidateIds, from, to });
          for (const [tvgId, list] of parsed) {
            if (mjhCovered.has(tvgId) || !list.length) continue;
            index.set(tvgId, list);
            grabbedIds.add(tvgId);
          }
          grabbedUpdated = true;
        } catch (err) {
          log(`[epg] grabber falló: ${err.message}`);
        }
      }
    }

    if (!parsedByRoute.size && !grabbedUpdated) return;

    for (const tvgId of index.keys()) {
      if (!wanted.has(tvgId)) {
        index.delete(tvgId);
        grabbedIds.delete(tvgId);
      }
    }

    try {
      writeAtomic(epgFile, Object.fromEntries(index), (err) => log('[epg] no pude guardar:', err.message));
    } catch (err) {
      log('[epg] no pude guardar:', err.message);
    }
    log(`[epg] ${index.size} canales con guía (${parsedByRoute.size}/${byRoute.size} de i.mjh.nz, ${grabbedIds.size} del grabber)`);
  }

  function has(channel) {
    if (!channel || !channel.source) return false;
    const { source } = channel;
    if (source.type === 'pluto') return Boolean(source.plutoId);
    if (source.type === 'm3u' && source.tvgId) {
      return upcoming(index.get(source.tvgId), now(), { hours: 12, max: 1 }).length > 0;
    }
    return false;
  }

  async function programmes(channel) {
    if (!channel || !channel.source) return [];
    const { source } = channel;
    if (source.type === 'pluto' && source.plutoId) {
      if (!plutoGuide) return [];
      const ts = now();
      const cached = plutoCache.get(source.plutoId);
      if (cached && ts - cached.at < PLUTO_CACHE_MS) {
        return upcoming(cached.list, ts, { hours: 12, max: 20 });
      }
      try {
        const json = await plutoGuide(source.plutoId);
        const list = plutoTimelines(json).get(source.plutoId) || [];
        plutoCache.set(source.plutoId, { list, at: now() });
        return upcoming(list, now(), { hours: 12, max: 20 });
      } catch (err) {
        log(`[epg] Pluto ${source.plutoId}: ${err.message}`);
        return [];
      }
    }
    if (source.type === 'm3u' && source.tvgId) {
      return upcoming(index.get(source.tvgId), now(), { hours: 12, max: 20 });
    }
    return [];
  }

  return { refresh, has, programmes };
}

module.exports = { createEpg };
